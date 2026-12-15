// "Awaiting the user's answer" — a mark on a CC message, shared by every
// surface that holds messages (board nodes, issue conversations — which are
// ordinary boards —, map nodes / map chat, diagram chat). They all store their
// messages in thread_items, so the mark lives there and this module is the one
// place that sets, clears, lists and derives from it.
//
// Why per message (decided with the user, dt board bd_vlap7p27, 2026-12-15):
// the node-level "needs-reply" status said THAT a node waited on the user, not
// WHICH message, and with dozens of threads the user had to reread each one.
//
//   thread_items.awaiting: NULL = no mark (a report, or a message posted before
//     the mark existed) / 'open' = asks the user something / 'answered'.
//   - The agent-facing tools REQUIRE the choice on every new post
//     (awaits_reply: true|false, server/tools.ts). The column stays nullable so
//     old rows need no backfill (the user chose not to backfill).
//   - 'open' -> 'answered' only by: a later CC post naming it in `resolves`
//     (answered elsewhere, or re-asked in a new message), or the user pressing
//     "resolved" in the UI. The user merely replying does NOT clear it.
//   - A board node that holds at least one marked message gets its
//     "needs-reply" status DERIVED from the marks (any open -> needs-reply,
//     none open -> back to discussing). Nodes with no marked message keep the
//     old hand-set status. Setting needs-reply by hand is no longer allowed:
//     the mark is the single source, so the two can't disagree.

import { db, insertThread, updateNodeStatus } from "./db.ts";
import { broadcast, broadcastToAll } from "./ws.ts";
// Cycle with threads.ts (which imports this module); only used at call time.
import { syncBoardStatus } from "./threads.ts";

export type AwaitingParse =
  | { ok: true; awaits: boolean | null; resolves: number[] }
  | { ok: false; error: string };

// The session that owns a message surface: a board, a map or a diagram.
export function ownerSessionOf(surfaceId: string): string | null {
  for (const table of ["boards", "maps", "diagrams"]) {
    const row = db
      .prepare(`SELECT session_id FROM ${table} WHERE id = ?`)
      .get(surfaceId) as { session_id: string } | null;
    if (row) return row.session_id;
  }
  return null;
}

// Validate the two awaiting inputs of a CC post. `awaits_reply` is optional
// HERE (internal callers and old tests post without it); the MCP tools make
// it required. `resolves` names earlier OPEN messages of the same session.
export function parseAwaitingInput(
  body: { awaits_reply?: unknown; resolves?: unknown },
  surfaceId: string,
): AwaitingParse {
  const a = body?.awaits_reply;
  if (a !== undefined && a !== null && typeof a !== "boolean") {
    return { ok: false, error: "awaits_reply must be true or false" };
  }
  const r = body?.resolves;
  if (r === undefined || r === null) {
    return { ok: true, awaits: typeof a === "boolean" ? a : null, resolves: [] };
  }
  if (!Array.isArray(r)) {
    return { ok: false, error: "resolves must be an array of message ids" };
  }
  const owner = ownerSessionOf(surfaceId);
  const ids: number[] = [];
  for (const v of r) {
    const id = Number(v);
    if (!Number.isInteger(id) || id <= 0) {
      return { ok: false, error: `resolves: "${v}" is not a message id` };
    }
    const row = db
      .prepare("SELECT board_id, awaiting FROM thread_items WHERE id = ?")
      .get(id) as { board_id: string; awaiting: string | null } | null;
    if (!row) return { ok: false, error: `resolves: message ${id} not found` };
    if (row.awaiting !== "open") {
      return {
        ok: false,
        error: `resolves: message ${id} is not awaiting an answer (state: ${row.awaiting ?? "unmarked"})`,
      };
    }
    if (owner && ownerSessionOf(row.board_id) !== owner) {
      return {
        ok: false,
        error: `resolves: message ${id} belongs to another session`,
      };
    }
    if (!ids.includes(id)) ids.push(id);
  }
  return { ok: true, awaits: typeof a === "boolean" ? a : null, resolves: ids };
}

type Loc = { board_id: string; node_id: string };

function locOf(id: number): Loc | null {
  return db
    .prepare("SELECT board_id, node_id FROM thread_items WHERE id = ?")
    .get(id) as Loc | null;
}

// Record the mark on a just-inserted message and resolve the named ones.
// Returns the (surface, node) pairs whose resolved messages live elsewhere, so
// the caller can re-derive their node status too.
export function applyAwaiting(
  messageId: number,
  parsed: { awaits: boolean | null; resolves: number[] },
): Loc[] {
  if (parsed.awaits === true) {
    db.run("UPDATE thread_items SET awaiting = 'open' WHERE id = ?", [messageId]);
  }
  return resolveMessages(parsed.resolves, "cc");
}

function resolveMessages(ids: number[], by: "cc" | "user"): Loc[] {
  const touched: Loc[] = [];
  const now = new Date().toISOString();
  for (const id of ids) {
    db.run(
      "UPDATE thread_items SET awaiting = 'answered', awaiting_resolved_at = ?, awaiting_resolved_by = ? WHERE id = ? AND awaiting = 'open'",
      [now, by, id],
    );
    const loc = locOf(id);
    if (
      loc &&
      !touched.some((t) => t.board_id === loc.board_id && t.node_id === loc.node_id)
    ) {
      touched.push(loc);
    }
  }
  return touched;
}

function counts(boardId: string, nodeId: string): { marked: number; open: number } {
  return db
    .prepare(
      "SELECT COUNT(awaiting) AS marked, COALESCE(SUM(awaiting = 'open'), 0) AS open FROM thread_items WHERE board_id = ? AND node_id = ?",
    )
    .get(boardId, nodeId) as { marked: number; open: number };
}

// The status a board node should end up in after a post, given the status the
// caller asked for. Unmarked nodes keep the requested status (old behaviour).
export function derivedNodeStatus(
  boardId: string,
  nodeId: string,
  requested: string | undefined,
  current: string | undefined,
): string | undefined {
  const c = counts(boardId, nodeId);
  if (c.marked === 0) return requested;
  if (c.open > 0) return "needs-reply";
  // Nothing open any more: a needs-reply (requested, or left over) drops back
  // to discussing; otherwise the caller's choice stands (undefined = keep the
  // caller's own default handling).
  if (requested === undefined) {
    return current === "needs-reply" ? "discussing" : undefined;
  }
  return requested === "needs-reply" ? "discussing" : requested;
}

// Re-derive a board node's status outside a post (a message on it was
// resolved from elsewhere, or by the user). No-op for map / diagram nodes,
// which have no node status, and for unmarked nodes.
export function syncAwaitingNodeStatus(boardId: string, nodeId: string): void {
  const cur = db
    .prepare("SELECT status FROM nodes WHERE board_id = ? AND id = ?")
    .get(boardId, nodeId) as { status: string } | null;
  if (!cur) return;
  const next = derivedNodeStatus(boardId, nodeId, undefined, cur.status);
  if (!next || next === cur.status) return;
  updateNodeStatus.run(next, boardId, nodeId);
  insertThread.run(
    boardId,
    nodeId,
    "system",
    `status_change:${cur.status}:${next}`,
    new Date().toISOString(),
  );
  broadcast(boardId, { type: "status-update", node_id: nodeId, status: next });
  syncBoardStatus(boardId);
}

// Ids of the OPEN marked messages on one node (for the channel note that
// reminds the agent to resolve them when the user replies there).
export function openAwaitingIds(boardId: string, nodeId: string): number[] {
  return (
    db
      .prepare(
        "SELECT id FROM thread_items WHERE board_id = ? AND node_id = ? AND awaiting = 'open' ORDER BY id",
      )
      .all(boardId, nodeId) as { id: number }[]
  ).map((r) => r.id);
}

// POST /resolve-awaiting { thread_item_id } — the user marks a message
// answered from the UI.
export function handleResolveAwaiting(body: { thread_item_id?: unknown }) {
  const id = Number(body?.thread_item_id);
  if (!Number.isInteger(id) || id <= 0) {
    return { ok: false, error: "thread_item_id required" };
  }
  const row = db
    .prepare("SELECT board_id, node_id, awaiting FROM thread_items WHERE id = ?")
    .get(id) as (Loc & { awaiting: string | null }) | null;
  if (!row) return { ok: false, error: "message not found" };
  if (row.awaiting !== "open") return { ok: true, changed: false };
  resolveMessages([id], "user");
  syncAwaitingNodeStatus(row.board_id, row.node_id);
  broadcast(row.board_id, { type: "thread-update", node_id: row.node_id, source: "system" });
  broadcastAwaitingChanged();
  return { ok: true, changed: true };
}

// After a CC post on a map / diagram (no node status of their own): record
// the mark, re-derive the status of board nodes whose messages it resolved,
// and tell the awaiting views to refetch.
export function afterAwaitingPost(
  messageId: number,
  parsed: { awaits: boolean | null; resolves: number[] },
): void {
  const touched = applyAwaiting(messageId, parsed);
  for (const loc of touched) {
    syncAwaitingNodeStatus(loc.board_id, loc.node_id);
    broadcast(loc.board_id, { type: "thread-update", node_id: loc.node_id, source: "cc" });
  }
  if (parsed.awaits === true || touched.length > 0) broadcastAwaitingChanged();
}

// Everyone showing an "awaiting" count refetches it.
export function broadcastAwaitingChanged(): void {
  broadcastToAll({ type: "awaiting-update" });
}

// Boards in these states are "closed" for the list's default view.
const CLOSED_BOARD_STATUSES = ["completed", "withdrawn", "paused"];

export type AwaitingListItem = {
  id: number;
  surface: "board" | "map" | "diagram";
  board_id: string;
  board_title: string;
  node_id: string;
  node_title: string | null;
  text: string;
  created_at: string;
};

// GET /api/awaiting?session_id=…&include_closed=1 — every OPEN marked message
// of one session, across its boards, maps and diagrams, oldest first.
export function listAwaiting(
  sessionId: string,
  includeClosed: boolean,
): AwaitingListItem[] {
  const closedList = CLOSED_BOARD_STATUSES.map((s) => `'${s}'`).join(",");
  const boardFilter = includeClosed
    ? ""
    : ` AND b.closed = 0 AND b.archived = 0 AND b.status NOT IN (${closedList})`;
  const boards = db
    .prepare(
      `SELECT t.id, 'board' AS surface, t.board_id, b.title AS board_title, t.node_id,
              n.title AS node_title, t.text, t.created_at
         FROM thread_items t
         JOIN boards b ON b.id = t.board_id
         LEFT JOIN nodes n ON n.board_id = t.board_id AND n.id = t.node_id
        WHERE t.awaiting = 'open' AND b.session_id = ?${boardFilter}`,
    )
    .all(sessionId) as AwaitingListItem[];
  const mapFilter = includeClosed ? "" : " AND m.archived = 0";
  const maps = db
    .prepare(
      `SELECT t.id, 'map' AS surface, t.board_id, m.title AS board_title, t.node_id,
              mn.title AS node_title, t.text, t.created_at
         FROM thread_items t
         JOIN maps m ON m.id = t.board_id
         LEFT JOIN map_nodes mn ON mn.map_id = t.board_id AND mn.id = t.node_id
        WHERE t.awaiting = 'open' AND m.session_id = ? AND m.deleted_at IS NULL${mapFilter}`,
    )
    .all(sessionId) as AwaitingListItem[];
  const diagFilter = includeClosed ? "" : " AND d.archived = 0";
  const diagrams = db
    .prepare(
      `SELECT t.id, 'diagram' AS surface, t.board_id, d.title AS board_title, t.node_id,
              NULL AS node_title, t.text, t.created_at
         FROM thread_items t
         JOIN diagrams d ON d.id = t.board_id
        WHERE t.awaiting = 'open' AND d.session_id = ?${diagFilter}`,
    )
    .all(sessionId) as AwaitingListItem[];
  return [...boards, ...maps, ...diagrams].sort((a, b) => a.id - b.id);
}

export function handleListAwaiting(url: URL) {
  const sessionId = url.searchParams.get("session_id") ?? "";
  if (!sessionId) return { ok: false, error: "session_id required" };
  const includeClosed = url.searchParams.get("include_closed") === "1";
  return { ok: true, items: listAwaiting(sessionId, includeClosed) };
}

export const routes = {
  "/resolve-awaiting": handleResolveAwaiting,
};
