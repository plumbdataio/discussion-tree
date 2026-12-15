// Node-level handlers: structural mods (add / update / move / reorder /
// delete) and status changes. Most structural mods consult isDefaultBoard()
// and refuse to touch the locked default conversation board — the exception
// is /update-node, which is intentionally allowed (title/context edits
// don't change shape; the i18n-driven seed override means renames just shift
// what the user sees in their language).

import {
  type NodeInput,
  ALL_NODE_STATUSES,
  isValidNodeStatus,
} from "../shared/types.ts";
import {
  db,
  insertNode,
  insertThread,
  recomputeBoardStatus,
  updateNodeStatus,
} from "./db.ts";
import { broadcast } from "./ws.ts";
import { onBoardSettled, onNodeSettled } from "./checklist.ts";
import {
  DEFAULT_BOARD_LOCKED_ERROR,
  isDefaultBoard,
} from "./default-board.ts";

// Helper for structural-mutation handlers: returns true and a friendly
// error response when the target is a board-log node. The log concern +
// log item are auto-created by getBoardView and must persist for the
// life of the board so the audit trail stays intact.
const BOARD_LOG_LOCKED_ERROR = "errors.board_log_protected";
function isLogNode(boardId: string, nodeId: string): boolean {
  const row = db
    .prepare("SELECT is_log FROM nodes WHERE board_id = ? AND id = ?")
    .get(boardId, nodeId) as { is_log: number } | undefined;
  return row?.is_log === 1;
}
import { generateId, insertNodesRecursive, maxChildPos } from "./helpers.ts";
import { openAwaitingIds } from "./awaiting.ts";

// Helper: any node-structure / node-status mutation may flip the parent
// board's auto-rollup status (discussing ↔ settled). Run after every such
// mutation; the broadcast lets the sidebar refresh its per-board status
// pill / per-session summary chips in real time.
//
// Returns { from, to } when the rollup actually moved the board, so the
// HTTP handler can surface the transition back to the MCP tool caller (the
// LLM otherwise only learns about it via the UI-only WebSocket broadcast).
function syncBoardStatus(
  boardId: string,
): { from: string; to: string } | null {
  const before = db
    .prepare("SELECT status FROM boards WHERE id = ?")
    .get(boardId) as { status: string } | null;
  const next = recomputeBoardStatus(boardId);
  if (!next) return null;
  broadcast(boardId, { type: "board-status-update", status: next });
  if (before && before.status !== next) {
    // A board carrying a checklist node just landed on a verdict — nudge the
    // owner to reconcile the checklist + leave a memory pointer.
    if (next === "settled") onBoardSettled(boardId);
    return { from: before.status, to: next };
  }
  return null;
}

// Fold a syncBoardStatus() result into a handler response object.
function withBoardStatusChange<T extends object>(
  base: T,
  change: { from: string; to: string } | null,
): T & { board_status_changed?: { from: string; to: string } } {
  return change ? { ...base, board_status_changed: change } : base;
}

export function handleAddConcern(body: any) {
  if (isDefaultBoard(body.board_id)) {
    return { ok: false, error: DEFAULT_BOARD_LOCKED_ERROR };
  }
  // Validate before touching `concern.id` — a missing / malformed `concern`
  // (e.g. a caller that passed title/items flat instead of nested) otherwise
  // throws "undefined is not an object (evaluating 'concern.id')" and surfaces
  // as an opaque 500. Return a clean, actionable error instead.
  const concern = body.concern as NodeInput | undefined;
  if (
    !concern ||
    typeof concern !== "object" ||
    typeof concern.title !== "string" ||
    !concern.title.trim()
  ) {
    return {
      ok: false,
      error:
        "add_concern requires a `concern` object with a non-empty `title` (shape: { title, context?, items? }).",
    };
  }
  const id = concern.id || generateId("c");
  const pos = maxChildPos(body.board_id, null) + 1;
  insertNode.run(
    body.board_id,
    id,
    null,
    "concern",
    concern.title,
    concern.context ?? "",
    "pending",
    pos,
    new Date().toISOString(),
  );
  if (concern.items?.length) {
    insertNodesRecursive(body.board_id, id, "item", concern.items);
  }
  broadcast(body.board_id, { type: "structure-update" });
  const change = syncBoardStatus(body.board_id);
  return withBoardStatusChange({ ok: true, node_id: id }, change);
}

export function handleAddItem(body: any) {
  if (isDefaultBoard(body.board_id)) {
    return { ok: false, error: DEFAULT_BOARD_LOCKED_ERROR };
  }
  // Same guard as add_concern: validate before touching `item.id` so a
  // missing / malformed `item` returns a clean error rather than a 500.
  const item = body.item as NodeInput | undefined;
  if (
    !item ||
    typeof item !== "object" ||
    typeof item.title !== "string" ||
    !item.title.trim()
  ) {
    return {
      ok: false,
      error:
        "add_item requires an `item` object with a non-empty `title` (shape: { title, context? }).",
    };
  }
  if (Array.isArray(item.items) && item.items.length > 0) {
    return {
      ok: false,
      error:
        "Sub-items are not supported. Pass only top-level items under a concern.",
    };
  }
  const id = item.id || generateId("i");
  const parentId = body.concern_id;
  const pos = maxChildPos(body.board_id, parentId) + 1;
  insertNode.run(
    body.board_id,
    id,
    parentId,
    "item",
    item.title,
    item.context ?? "",
    "pending",
    pos,
    new Date().toISOString(),
  );
  broadcast(body.board_id, { type: "structure-update" });
  const change = syncBoardStatus(body.board_id);
  return withBoardStatusChange({ ok: true, node_id: id }, change);
}

export function handleUpdateNode(body: any) {
  // Title / context / kind edit. At least one field must be provided.
  // Intentionally NOT locked on the default board — see top-of-file comment.
  const sets: string[] = [];
  const params: any[] = [];
  if (typeof body.title === "string") {
    sets.push("title = ?");
    params.push(body.title);
  }
  if (typeof body.context === "string") {
    sets.push("context = ?");
    params.push(body.context);
  }
  if (typeof body.kind === "string") {
    if (body.kind !== "concern" && body.kind !== "item") {
      return { ok: false, error: "kind must be 'concern' or 'item'" };
    }
    sets.push("kind = ?");
    params.push(body.kind);
  }
  if (sets.length === 0) {
    return {
      ok: false,
      error: "Nothing to update — pass title / context / kind",
    };
  }
  // Demoting an item to a concern via update? Reset its status back to the
  // default 'pending' so the schema invariant holds (concerns must have
  // status='pending'). Setter handled by the same UPDATE statement.
  if (body.kind === "concern") {
    sets.push("status = ?");
    params.push("pending");
  }
  params.push(body.board_id, body.node_id);
  db.run(
    `UPDATE nodes SET ${sets.join(", ")} WHERE board_id = ? AND id = ?`,
    params,
  );
  broadcast(body.board_id, {
    type: "structure-update",
    node_id: body.node_id,
  });
  return { ok: true };
}

export function handleSetNodeStatus(body: any) {
  // Reject a status the enum doesn't know. The MCP tool schema's enum is only
  // advisory (a confused caller once got status="namzn" stored, rendering as a
  // nonsense badge), so the broker validates for real.
  if (typeof body.status !== "string" || !isValidNodeStatus(body.status)) {
    return {
      ok: false,
      error: `invalid node status "${body.status}" (allowed: ${ALL_NODE_STATUSES.join(", ")})`,
    };
  }
  const cur = db
    .prepare("SELECT status, kind FROM nodes WHERE board_id = ? AND id = ?")
    .get(body.board_id, body.node_id) as
    | { status: string; kind: string }
    | null;
  const oldStatus = cur?.status;

  // Schema-level invariant: concerns are category headers, not discussion
  // points. Their status is meaningless to the rollup (which looks at items
  // only) and meaningless to the user (no badge is rendered for concerns).
  // Reject any attempt to mutate it so a misbehaving caller can't drift
  // concern.status away from 'pending'. The startup migration in db.ts
  // pins existing rows back to 'pending'.
  if (cur?.kind === "concern") {
    return {
      ok: false,
      error: "concern.status is fixed — only item statuses are mutable",
    };
  }

  // needs-reply follows from messages awaiting the user's answer
  // (broker/awaiting.ts) and is never set by hand; a node that still holds an
  // open one stays needs-reply until those messages are resolved.
  if (body.status === "needs-reply") {
    return {
      ok: false,
      error:
        'status "needs-reply" is not set by hand: post the question with post_to_node(awaits_reply=true) and the node shows needs-reply until that message is resolved.',
    };
  }
  const open = openAwaitingIds(body.board_id, body.node_id);
  if (open.length > 0) {
    return {
      ok: false,
      error: `this node still has message(s) awaiting the user's answer (${open.join(", ")}). Resolve them first — post_to_node(..., resolves=[${open.join(", ")}]) — then set the status.`,
    };
  }

  updateNodeStatus.run(body.status, body.board_id, body.node_id);

  // Log the transition as a system thread entry only when the status
  // actually changed — re-applying the same status is a no-op.
  let changed = false;
  if (oldStatus && oldStatus !== body.status) {
    changed = true;
    insertThread.run(
      body.board_id,
      body.node_id,
      "system",
      `status_change:${oldStatus}:${body.status}`,
      new Date().toISOString(),
    );
  }

  broadcast(body.board_id, {
    type: "status-update",
    node_id: body.node_id,
    status: body.status,
  });
  if (changed) {
    broadcast(body.board_id, {
      type: "thread-update",
      node_id: body.node_id,
      source: "system",
    });
    // Per-node checklist nudge (no-op unless the board has a checklist node
    // and the new status is a verdict).
    onNodeSettled(body.board_id, body.node_id, body.status);
  }
  const boardChange = syncBoardStatus(body.board_id);
  return withBoardStatusChange({ ok: true }, boardChange);
}

export function handleDeleteNode(body: { board_id: string; node_id: string }) {
  if (isDefaultBoard(body.board_id)) {
    return { ok: false, error: DEFAULT_BOARD_LOCKED_ERROR };
  }
  if (isLogNode(body.board_id, body.node_id)) {
    return { ok: false, error: BOARD_LOG_LOCKED_ERROR };
  }
  // Soft-delete: set deleted_at on the node and all descendants. Thread items
  // and pending messages are preserved (conversation history is permanent).
  const now = new Date().toISOString();
  const targetId = body.node_id;
  const boardId = body.board_id;

  const exists = db
    .prepare(
      "SELECT id FROM nodes WHERE board_id = ? AND id = ? AND deleted_at IS NULL",
    )
    .get(boardId, targetId) as { id: string } | null;
  if (!exists) return { ok: false, error: "node not found" };

  const allRows = db
    .prepare(
      "SELECT id, parent_id FROM nodes WHERE board_id = ? AND deleted_at IS NULL",
    )
    .all(boardId) as { id: string; parent_id: string | null }[];
  const childrenOf = new Map<string | null, string[]>();
  for (const r of allRows) {
    const list = childrenOf.get(r.parent_id) ?? [];
    list.push(r.id);
    childrenOf.set(r.parent_id, list);
  }
  const toDelete = new Set<string>();
  const stack = [targetId];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (toDelete.has(id)) continue;
    toDelete.add(id);
    for (const c of childrenOf.get(id) ?? []) stack.push(c);
  }

  const placeholders = Array.from(toDelete).map(() => "?").join(",");
  db.run(
    `UPDATE nodes SET deleted_at = ? WHERE board_id = ? AND id IN (${placeholders})`,
    [now, boardId, ...toDelete],
  );
  broadcast(boardId, {
    type: "structure-update",
    deleted: Array.from(toDelete),
  });
  const change = syncBoardStatus(boardId);
  return withBoardStatusChange(
    { ok: true, deleted_count: toDelete.size },
    change,
  );
}

export function handleMoveNode(body: {
  board_id: string;
  node_id: string;
  new_parent_id?: string | null;
}) {
  if (isDefaultBoard(body.board_id)) {
    return { ok: false, error: DEFAULT_BOARD_LOCKED_ERROR };
  }
  if (isLogNode(body.board_id, body.node_id)) {
    return { ok: false, error: BOARD_LOG_LOCKED_ERROR };
  }
  const boardId = body.board_id;
  const nodeId = body.node_id;
  const newParent = body.new_parent_id ?? null;

  if (newParent === nodeId) {
    return { ok: false, error: "cannot move node under itself" };
  }

  const node = db
    .prepare(
      "SELECT id FROM nodes WHERE board_id = ? AND id = ? AND deleted_at IS NULL",
    )
    .get(boardId, nodeId) as { id: string } | null;
  if (!node) return { ok: false, error: "node not found" };

  if (newParent !== null) {
    const parent = db
      .prepare(
        "SELECT id FROM nodes WHERE board_id = ? AND id = ? AND deleted_at IS NULL",
      )
      .get(boardId, newParent) as { id: string } | null;
    if (!parent) return { ok: false, error: "new_parent_id not found" };

    // Cycle check: walk up from newParent — must not hit nodeId.
    let cursor: string | null = newParent;
    const visited = new Set<string>();
    while (cursor) {
      if (cursor === nodeId) {
        return { ok: false, error: "would create cycle" };
      }
      if (visited.has(cursor)) break;
      visited.add(cursor);
      const row = db
        .prepare("SELECT parent_id FROM nodes WHERE board_id = ? AND id = ?")
        .get(boardId, cursor) as { parent_id: string | null } | null;
      cursor = row?.parent_id ?? null;
    }
  }

  // Append at end of new sibling group.
  const maxRow = db
    .prepare(
      newParent === null
        ? "SELECT MAX(position) AS max_pos FROM nodes WHERE board_id = ? AND parent_id IS NULL"
        : "SELECT MAX(position) AS max_pos FROM nodes WHERE board_id = ? AND parent_id = ?",
    )
    .get(...(newParent === null ? [boardId] : [boardId, newParent])) as
    | { max_pos: number | null }
    | null;
  const newPos = (maxRow?.max_pos ?? -1) + 1;

  db.run(
    "UPDATE nodes SET parent_id = ?, position = ? WHERE board_id = ? AND id = ?",
    [newParent, newPos, boardId, nodeId],
  );
  broadcast(boardId, { type: "structure-update", moved: nodeId });
  return { ok: true };
}

export function handleReorderNode(body: {
  board_id: string;
  node_id: string;
  new_position: number;
}) {
  if (isDefaultBoard(body.board_id)) {
    return { ok: false, error: DEFAULT_BOARD_LOCKED_ERROR };
  }
  if (isLogNode(body.board_id, body.node_id)) {
    return { ok: false, error: BOARD_LOG_LOCKED_ERROR };
  }
  const boardId = body.board_id;
  const nodeId = body.node_id;
  const want = body.new_position;

  const me = db
    .prepare(
      "SELECT parent_id, position FROM nodes WHERE board_id = ? AND id = ? AND deleted_at IS NULL",
    )
    .get(boardId, nodeId) as { parent_id: string | null; position: number } | null;
  if (!me) return { ok: false, error: "node not found" };

  const siblings = db
    .prepare(
      me.parent_id === null
        ? "SELECT id FROM nodes WHERE board_id = ? AND parent_id IS NULL AND deleted_at IS NULL ORDER BY position"
        : "SELECT id FROM nodes WHERE board_id = ? AND parent_id = ? AND deleted_at IS NULL ORDER BY position",
    )
    .all(...(me.parent_id === null ? [boardId] : [boardId, me.parent_id])) as
    { id: string }[];

  const ids = siblings.map((s) => s.id).filter((id) => id !== nodeId);
  const clamped = Math.max(0, Math.min(want, ids.length));
  ids.splice(clamped, 0, nodeId);

  const tx = db.transaction(() => {
    for (let i = 0; i < ids.length; i++) {
      db.run(
        "UPDATE nodes SET position = ? WHERE board_id = ? AND id = ?",
        [i, boardId, ids[i]],
      );
    }
  });
  tx();

  broadcast(boardId, { type: "structure-update", reordered: nodeId });
  return { ok: true, position: clamped };
}

export const routes = {
  "/add-concern": handleAddConcern,
  "/add-item": handleAddItem,
  "/update-node": handleUpdateNode,
  "/set-node-status": handleSetNodeStatus,
  "/delete-node": handleDeleteNode,
  "/move-node": handleMoveNode,
  "/reorder-node": handleReorderNode,
};
