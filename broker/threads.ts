// Thread / message handlers.
//
// /post-to-node persists a CC reply and bumps node status. /submit-answer is
// the user-side counterpart: it inserts a pending message and BLOCKS the
// HTTP response until the receiving CC actually polls (or until the timeout
// elapses). Mark-read endpoints flip read_at on existing thread items and
// fan out a sidebar-refresh so the unread dot updates everywhere.

import {
  type Board,
  ALL_NODE_STATUSES,
  isValidNodeStatus,
} from "../shared/types.ts";
import {
  bumpStatusToDiscussing,
  db,
  insertPending,
  insertThread,
  markCliInjectDelivered,
  markDelivered,
  markPendingViaTimer,
  markPushedStmt,
  resetDeliveredForRepushStmt,
  resweepUnackedStmt,
  recomputeBoardStatus,
  revertBoardFromPaused,
  selectBoard,
  selectPending,
  selectPendingCliInjects,
  setPendingThreadItem,
  updateNodeStatus,
} from "./db.ts";
import { broadcast, broadcastToAll } from "./ws.ts";
import { linkMessageToIssues, validateIssueIds } from "./issues.ts";
import { issueOfChatNode } from "./issue-chat.ts";
import { getCliVerbosity } from "./cli-verbosity.ts";
import { onBoardSettled, onNodeSettled } from "./checklist.ts";
import { SUBMIT_DELIVERY_TIMEOUT_MS } from "./config.ts";
import { buildNodePath } from "./helpers.ts";
import {
  applyAwaiting,
  broadcastAwaitingChanged,
  derivedNodeStatus,
  openAwaitingIds,
  parseAwaitingInput,
  syncAwaitingNodeStatus,
} from "./awaiting.ts";
import { ensureBoardLogNode } from "./structure-log.ts";
import { markWorkingFromUserSubmit } from "./activity.ts";
import { watchCliInjectAck } from "./sessions.ts";

// Same helper as broker/nodes.ts — node status mutations may flip the
// parent board's auto-rollup, broadcast lets the sidebar follow. Returns
// { from, to } when the board actually moved so the HTTP response can
// report the transition back to the MCP tool caller.
//
// This is the single choke point BOTH post paths (handlePostToNode for a CC
// reply, handleSubmitAnswer for a user reply) funnel through after inserting
// their thread_item, so it also owns the board-level "resurface a shelved
// board" revert: a 'paused' board was manually shelved, and a fresh post means
// it's live again — unfreeze it and pull it to 'discussing' BEFORE recomputing
// so it rejoins the sidebar's active group. Node-level analog:
// bumpStatusToDiscussing. NOTE: nodes.ts has its OWN copy of this helper
// WITHOUT the revert — a bare node-status change must NOT resurface a shelved
// board; only an actual post does. Exported for /notify-session
// (broker/external-notify.ts), which is a third kind of post.
export function syncBoardStatus(
  boardId: string,
): { from: string; to: string } | null {
  const before = db
    .prepare("SELECT status FROM boards WHERE id = ?")
    .get(boardId) as { status: string } | null;
  if (before?.status === "paused") revertBoardFromPaused.run(boardId);
  const next = recomputeBoardStatus(boardId);
  if (!next) return null;
  broadcast(boardId, { type: "board-status-update", status: next });
  if (before && before.status !== next) {
    if (next === "settled") onBoardSettled(boardId);
    return { from: before.status, to: next };
  }
  return null;
}

export function handlePostToNode(body: any) {
  // Schema-level invariant (same posture as set_node_status on concerns):
  // concerns are category headers and don't render threads in the UI.
  // A post landing on a concern would be stranded — visible in the DB but
  // unreachable through the UI, and it would inflate the sidebar's unread
  // dot on a board the user can't possibly clear. Reject early.
  const target = db
    .prepare("SELECT kind, is_checklist FROM nodes WHERE board_id = ? AND id = ?")
    .get(body.board_id, body.node_id) as
    | { kind: string; is_checklist: number }
    | null;
  if (!target) {
    return { ok: false, error: "node not found" };
  }
  if (target.kind === "concern") {
    return {
      ok: false,
      error:
        "post_to_node target must be an item — concerns are category headers and don't render threads in the UI. Pick a child item, or add one with add_item.",
    };
  }
  // Same posture as concerns: a checklist node renders ONLY its checklist
  // items (no thread), so a post here would be invisible in the UI yet still
  // inflate the unread dot the user can never clear — and the CC would look
  // like it "sent a message and got no reply". Reject early. (Record decisions
  // with record_decision; converse on a different, normal node.)
  if (target.is_checklist) {
    return {
      ok: false,
      error:
        "post_to_node target is a checklist node — it shows only its checklist items, not a thread, so a reply here would be invisible to the user. Post to a different node instead; to add a checklist line use record_decision.",
    };
  }

  // Clear THIS (board, node) from the unanswered set — but ONLY when the post
  // carries an actual reply message. A status-only post_to_node (empty message)
  // must NOT count as answering the user: the per-node nag clears a node only on
  // a real reply. Other tools (set_node_status, record_decision, …) don't go
  // through here, so they never clear it either. A cross-node reply leaves the
  // original node flagged; that's intentional — the CC clears it via
  // reset_unanswered_posts if the reply elsewhere was the right move. Clearing
  // also resets the nag streak so a later submission re-arms the nag even if a
  // prior backlog had hit the MAX_NAG_STREAK cap.
  const ownerRow = db
    .prepare("SELECT session_id FROM boards WHERE id = ?")
    .get(body.board_id) as { session_id: string } | null;
  const hasMessage =
    typeof body.message === "string" && body.message.trim().length > 0;
  if (ownerRow && hasMessage) {
    db.run(
      "DELETE FROM unanswered_nodes WHERE session_id = ? AND board_id = ? AND node_id = ?",
      [ownerRow.session_id, body.board_id, body.node_id],
    );
    db.run(
      "UPDATE sessions SET unanswered_nag_streak = 0, unanswered_nag_count = 0, unanswered_nag_sig = '' WHERE id = ?",
      [ownerRow.session_id],
    );
  }

  // Reject a garbage status BEFORE posting so it can't be stored (a confused
  // caller once wrote status="namzn", which then rendered as a nonsense badge).
  // The MCP schema's enum is advisory — it doesn't reliably block bad values —
  // so the broker is the real guard.
  if (body.status && !isValidNodeStatus(body.status)) {
    return {
      ok: false,
      error: `invalid node status "${body.status}" (allowed: ${ALL_NODE_STATUSES.join(", ")})`,
    };
  }

  // Same posture as the status check: reject BEFORE writing, so the post either
  // lands with all of its links or not at all. A bad id costs one retry; a
  // silently dropped one loses the link for good and tells nobody.
  const links = validateIssueIds(body.issue_ids);
  if (!links.ok) return { ok: false, error: links.error };
  // Awaiting mark (broker/awaiting.ts): validated up front like the rest.
  // "needs-reply" is no longer set by hand — it follows from a message that
  // awaits the user's answer, so the two can't disagree.
  const awaiting = parseAwaitingInput(body, body.board_id);
  if (!awaiting.ok) return { ok: false, error: awaiting.error };
  if (body.status === "needs-reply" && awaiting.awaits !== true) {
    return {
      ok: false,
      error:
        'status "needs-reply" is no longer set by hand: pass awaits_reply=true on the message that asks the user something, and the node shows needs-reply until that message is resolved.',
    };
  }
  // Posting on an issue's own thread implies the link (see handlePollMessages
  // for the user-side counterpart). Union rather than replace: a reply here can
  // still be about a second issue, and that link is the caller's to add.
  const chatIssue = issueOfChatNode(body.board_id, body.node_id);
  const linkIds =
    chatIssue && !links.ids.includes(chatIssue)
      ? [...links.ids, chatIssue]
      : links.ids;

  // 1. CC message goes in first so it appears before any status_change in
  //    the timeline. Keep its row id — returned as message_id so the caller
  //    can reference this exact post later (e.g. as a checklist source).
  const inserted = insertThread.run(
    body.board_id,
    body.node_id,
    "cc",
    body.message,
    new Date().toISOString(),
  );
  const messageId = Number(inserted.lastInsertRowid);
  // Link in the same call that posts. A second round-trip ("now link it") is a
  // place the link can be forgotten, and forgetting is the whole failure mode
  // this feature exists to fight.
  linkMessageToIssues(messageId, linkIds);
  const resolvedElsewhere = applyAwaiting(messageId, awaiting);

  // 2. Status update + transition log (only when the status actually changed).
  // A node holding awaiting-marked messages derives needs-reply from them.
  let statusChanged = false;
  const curRow = db
    .prepare("SELECT status FROM nodes WHERE board_id = ? AND id = ?")
    .get(body.board_id, body.node_id) as { status: string } | null;
  const effectiveStatus = derivedNodeStatus(
    body.board_id,
    body.node_id,
    body.status,
    curRow?.status,
  );
  if (effectiveStatus) {
    const oldStatus = curRow?.status;
    if (oldStatus !== effectiveStatus) {
      updateNodeStatus.run(effectiveStatus, body.board_id, body.node_id);
      insertThread.run(
        body.board_id,
        body.node_id,
        "system",
        `status_change:${oldStatus ?? "(unset)"}:${effectiveStatus}`,
        new Date().toISOString(),
      );
      statusChanged = true;
    }
  } else {
    // Backwards-compat fallback for clients that haven't picked up the new
    // required-status schema (shouldn't happen post-CC-restart).
    bumpStatusToDiscussing.run(body.board_id, body.node_id);
  }

  broadcast(body.board_id, {
    type: "thread-update",
    node_id: body.node_id,
    source: "cc",
  });
  if (statusChanged) {
    broadcast(body.board_id, {
      type: "status-update",
      node_id: body.node_id,
      status: effectiveStatus,
    });
    // Per-node checklist nudge (no-op unless the board has a checklist node).
    onNodeSettled(body.board_id, body.node_id, effectiveStatus!);
  }
  // Messages this post resolved on OTHER nodes: their node status may change.
  for (const loc of resolvedElsewhere) {
    if (loc.board_id === body.board_id && loc.node_id === body.node_id) continue;
    syncAwaitingNodeStatus(loc.board_id, loc.node_id);
    broadcast(loc.board_id, { type: "thread-update", node_id: loc.node_id, source: "cc" });
  }
  if (awaiting.awaits === true || resolvedElsewhere.length > 0) {
    broadcastAwaitingChanged();
  }
  const boardChange = syncBoardStatus(body.board_id);
  return boardChange
    ? { ok: true, message_id: messageId, board_status_changed: boardChange }
    : { ok: true, message_id: messageId };
}

export async function handleSubmitAnswer(body: any): Promise<
  | { ok: true; board_status_changed?: { from: string; to: string } }
  | { ok: false; error: string; reason: "no_recipient" | "timeout" }
> {
  const board = selectBoard.get(body.board_id) as Board | null;
  if (!board) {
    return { ok: false, error: "Board not found", reason: "no_recipient" };
  }

  // Reachability gate: the owning session must be alive AND attached to a CC
  // session_id (i.e. an MCP server is supposed to be polling for it).
  const owner = db
    .prepare("SELECT alive, cc_session_id FROM sessions WHERE id = ?")
    .get(board.session_id) as
    | { alive: number; cc_session_id: string | null }
    | null;
  if (!owner || owner.alive !== 1 || !owner.cc_session_id) {
    return {
      ok: false,
      error: "errors.no_recipient", // i18n key — frontend translates
      reason: "no_recipient",
    };
  }

  // Two flavors of submission share this endpoint:
  //   - user_input_relay (default): a reply targeted at a specific node, gets
  //     mirrored into that node's thread on delivery.
  //   - board_structure_request: a free-text instruction to restructure the
  //     board (add concerns/items, edit, rename). No specific node is
  //     targeted; the broker uses a synthetic node_id and skips the thread
  //     mirror so the request doesn't leave an orphan thread item.
  const kind: "user_input_relay" | "board_structure_request" =
    body.kind === "board_structure_request"
      ? "board_structure_request"
      : "user_input_relay";
  const isStructureRequest = kind === "board_structure_request";

  const now = new Date().toISOString();
  const nodeId = isStructureRequest ? "__board__" : body.node_id;
  const path = isStructureRequest
    ? board.title
    : buildNodePath(body.board_id, body.node_id);
  const insertResult = insertPending.run(
    board.session_id,
    body.board_id,
    nodeId,
    path,
    body.text,
    now,
    kind,
  );
  const pendingId = Number(insertResult.lastInsertRowid);

  // A scheduled timer send (not a live submission) — flag the row so the
  // poller appends a "user is likely away, don't block on confirmation" note.
  if (body.via_timer) {
    markPendingViaTimer.run(pendingId);
  }

  // Immediate "working" feedback: the user just sent something, show the
  // badge now rather than waiting for the CC's first PreToolUse hook.
  markWorkingFromUserSubmit(board.session_id);

  // Poll until /poll-messages flips delivered=1, or we time out.
  const deadline = Date.now() + SUBMIT_DELIVERY_TIMEOUT_MS;
  const checkDelivered = db.prepare(
    "SELECT delivered, thread_item_id FROM pending_messages WHERE id = ?",
  );
  while (Date.now() < deadline) {
    const row = checkDelivered.get(pendingId) as
      | { delivered: number; thread_item_id: number | null }
      | null;
    if (row?.delivered === 1) {
      // `delivered` flips when the poller DRAINS this row, which happens before
      // its channel notification to CC is actually attempted — so the stall is
      // NOT cleared here (that would wipe the ⚠️ even if the push then throws and
      // CC never gets the "continue"). The poller clears it via /channel-pushed
      // only once the notification write resolves. See handleChannelPushed.
      // Record this (board, node) as having a delivered, unreplied submission
      // for the Stop-hook nag — node-targeted submissions here; a structure
      // request is tracked separately below, on its real log node (its
      // synthetic "__board__" id isn't a node). Per-node so the nag names the
      // node and a status-only / cross-node post doesn't falsely clear it.
      // Upsert dedups a re-submission to the same node; keep the ORIGINAL
      // created_at so the longest-waiting node stays first in the nag.
      if (!isStructureRequest) {
        db.run(
          `INSERT INTO unanswered_nodes (session_id, board_id, node_id, node_path, created_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(session_id, board_id, node_id)
           DO UPDATE SET node_path = excluded.node_path`,
          [board.session_id, body.board_id, nodeId, path, now],
        );
      }

      // board_structure_request: no node-level mirror or status bump on
      // any user content node, but we DO append the raw request text to
      // the per-board structure-change log so the user has an audit
      // trail of "what was asked + (later) what was done". The CC is
      // expected to append its own summary post on the same log node
      // after applying the changes — see server/instructions.ts.
      if (isStructureRequest) {
        const log = ensureBoardLogNode(body.board_id);
        if (log) {
          insertThread.run(body.board_id, log.nodeId, "user", body.text, now);
          // Track the structure request as unanswered ON the LOG node (a real
          // node, unlike the synthetic "__board__"): the CC is expected to
          // reply to a structure request with a summary post_to_node to this
          // same log node, which then clears the nag like any other node reply.
          db.run(
            `INSERT INTO unanswered_nodes (session_id, board_id, node_id, node_path, created_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(session_id, board_id, node_id)
             DO UPDATE SET node_path = excluded.node_path`,
            [
              board.session_id,
              body.board_id,
              log.nodeId,
              buildNodePath(body.board_id, log.nodeId),
              now,
            ],
          );
          broadcast(body.board_id, {
            type: "thread-update",
            node_id: log.nodeId,
            source: "user",
          });
          // A structure request IS a fresh user post on the board (it lands on
          // the log node), so it resurfaces a shelved ('paused') board too.
          // syncBoardStatus owns the revert + the board-status broadcast.
          syncBoardStatus(body.board_id);
        }
        return { ok: true };
      }
      // Delivered: handlePollMessages already materialized the user's reply
      // into the thread at the delivery moment (so its id could ride the
      // channel push as message_id). Fallback-insert only if that somehow
      // didn't happen. Either way we broadcast below so every connected
      // client (incl. the submitter) sees the real message.
      if (row.thread_item_id == null) {
        insertThread.run(body.board_id, body.node_id, "user", body.text, now);
      }
      // A user reply pulls the node back into 'discussing' from 'pending' or
      // 'needs-reply'. Capture the old status first so we can log the
      // transition + broadcast a status-update (otherwise the sidebar's
      // needs-reply badge wouldn't clear until the next poll).
      const before = db
        .prepare("SELECT status FROM nodes WHERE board_id = ? AND id = ?")
        .get(body.board_id, body.node_id) as { status: string } | null;
      const bump = bumpStatusToDiscussing.run(body.board_id, body.node_id);
      const nodeStatusChanged = bump.changes > 0;
      if (nodeStatusChanged && before) {
        insertThread.run(
          body.board_id,
          body.node_id,
          "system",
          `status_change:${before.status}:discussing`,
          now,
        );
      }
      broadcast(body.board_id, {
        type: "thread-update",
        node_id: body.node_id,
        source: "user",
      });
      if (nodeStatusChanged) {
        broadcast(body.board_id, {
          type: "status-update",
          node_id: body.node_id,
          status: "discussing",
        });
        broadcast(body.board_id, {
          type: "thread-update",
          node_id: body.node_id,
          source: "system",
        });
      }
      const boardChange = syncBoardStatus(body.board_id);
      return boardChange
        ? { ok: true, board_status_changed: boardChange }
        : { ok: true };
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  // Timeout: mark cancelled so a late MCP poll won't deliver a stale message
  // the user has likely retried by hand. Guard on delivered=0 so a delivery
  // that landed at the buzzer (poll ran, thread item + message_id created) is
  // not clobbered. AND requeued=0 so a message mid-retry (Option B: pushed,
  // threw, reset to delivered=0) is NOT cancelled — it WAS delivered once and is
  // being re-pushed, so cancelling it would re-introduce the silent loss. No
  // thread-item cleanup: a never-delivered timeout left none behind, and a
  // requeued one keeps its already-materialized item for the retry.
  db.prepare(
    "UPDATE pending_messages SET cancelled = 1 WHERE id = ? AND delivered = 0 AND requeued = 0",
  ).run(pendingId);
  // If the cancel was a no-op (changes === 0) the delivery won the race at the
  // buzzer, but we still don't clear the stall here: a drained row only means
  // the poller has the message, not that its channel push to CC succeeded. The
  // poller clears the stall via /channel-pushed once the notification resolves
  // (handleChannelPushed) — so a push that throws keeps the honest ⚠️.
  return {
    ok: false,
    error: "errors.delivery_timeout",
    reason: "timeout",
  };
}

export function handlePollMessages(body: any) {
  const messages = selectPending.all(body.session_id) as any[];
  for (const m of messages) {
    const kind = m.kind ?? "user_input_relay";
    // Materialize a user reply into its node's thread AT delivery and capture
    // the new thread_items.id, so it can ride this poll's channel push as
    // message_id (lets CC reference the exact human message). Only
    // user_input_relay: structure-requests mirror onto the board log node in
    // handleSubmitAnswer, and checklist/feedback notes are plain notes with no
    // thread item. handleSubmitAnswer, on seeing delivered=1, broadcasts and
    // bumps node status off this same row (and falls back to inserting the
    // thread item if for any reason this didn't run).
    // map_chat is the map equivalent: board_id holds the map_id, node_id is a
    // map node id (or MAP_GENERAL_NODE). It rides the same thread_items table,
    // so materializing here gives its reply a message_id on the channel push.
    // Guard on thread_item_id == null so a RE-DRAIN (Option B: a prior push
    // threw and reset delivered=0) reuses the existing thread item instead of
    // inserting a duplicate user message into the UI thread.
    if (
      (kind === "user_input_relay" || kind === "map_chat") &&
      m.node_id &&
      m.thread_item_id == null
    ) {
      const r = insertThread.run(
        m.board_id,
        m.node_id,
        "user",
        m.text,
        m.created_at,
      );
      m.thread_item_id = Number(r.lastInsertRowid);
      setPendingThreadItem.run(m.thread_item_id, m.id);
      // A message written on an issue's own thread belongs to that issue by
      // construction, so link it here rather than relying on anyone to say so.
      // This is the one place the user's own messages can be linked without
      // asking them to — everywhere else it takes CC noticing after the fact.
      const chatIssue = issueOfChatNode(m.board_id, m.node_id);
      if (chatIssue) linkMessageToIssues(m.thread_item_id, [chatIssue]);
    }
    // The agent's still-open questions on this node ride along, so the
    // channel note can ask it to resolve them once the user has answered.
    if ((kind === "user_input_relay" || kind === "map_chat") && m.node_id) {
      m.open_awaiting_ids = openAwaitingIds(m.board_id, m.node_id);
    }
    markDelivered.run(m.id);
  }
  // Drain any queued cli-inject commands for this session (remote cli-send): the
  // MCP runs them on its own pane. Mark delivered at drain (not on the MCP's
  // ack) — re-running /compact is worse than a rare miss, so a lost inject is
  // not re-delivered.
  const cli_injects = selectPendingCliInjects.all(body.session_id) as {
    id: number;
    command: string;
    args: string;
  }[];
  for (const inj of cli_injects) {
    markCliInjectDelivered.run(inj.id);
    watchCliInjectAck(inj.id);
  }
  // Ride the current CLI-verbosity pref along with the drain so the poller can
  // inject the matching footer reminder without a second round-trip.
  return { messages, cli_verbosity: getCliVerbosity(), cli_injects };
}

// Option B re-delivery: the per-CC poller calls this when a channel push to CC
// THROWS (transport hiccup / CC restarting). The row was marked delivered at
// drain, before the push, so without this the message would be silently lost
// (selectPending only re-drains delivered=0). Reset delivered=0 + flag requeued
// so the next poll re-pushes it and the submit-timeout cancel leaves it alone.
// Idempotent; unknown id / already-cancelled is a no-op. Does NOT cover a
// SILENT drop (CC resolves then discards a bad payload — no throw, undetectable
// here; mitigated by sending valid payloads, e.g. the string-only channel meta).
export function handleDeliveryFailed(body: { message_id?: number }): {
  ok: boolean;
} {
  if (typeof body.message_id !== "number") return { ok: false };
  resetDeliveredForRepushStmt.run(body.message_id);
  return { ok: true };
}

// Option A ACK: the per-CC poller calls this once its channel push to CC for
// this row RESOLVES (bytes on the pipe). Stamps pushed_at so the resweep leaves
// the row alone. A push that is SILENTLY lost never reaches this call, so
// pushed_at stays NULL and resweepUnackedMessages re-delivers it. Idempotent.
export function handleMessageAcked(body: { message_id?: number }): {
  ok: boolean;
} {
  if (typeof body.message_id !== "number") return { ok: false };
  markPushedStmt.run(new Date().toISOString(), body.message_id);
  return { ok: true };
}

// Grace before a drained-but-unacked row is considered lost. Must exceed the
// submit-delivery timeout + a poll cycle so it never fights a slow-but-fine
// delivery — only genuinely-lost pushes age past it. Env-overridable (0 allowed)
// so a test can make rows eligible immediately.
const UNACKED_RESWEEP_GRACE_MS = (() => {
  const v = Number(process.env.DT_UNACKED_RESWEEP_GRACE_MS);
  return Number.isFinite(v) && v >= 0 ? v : 60_000;
})();

// Re-queue rows that drained (delivered=1) but were never acked (pushed_at NULL)
// past the grace window, so a SILENTLY-lost channel push (process stalled /
// OOM-killed under memory pressure — no throw, so Option B never fired) gets
// re-delivered on the next poll. Gated inside the SQL on the session having
// acked at least once, so a poller too old to ack is never swept (else every
// message would re-deliver forever). Runs on a broker interval. Returns the
// number re-queued for logging.
export function resweepUnackedMessages(): number {
  const cutoff = new Date(Date.now() - UNACKED_RESWEEP_GRACE_MS).toISOString();
  const res = resweepUnackedStmt.run(cutoff);
  return res.changes;
}

// Manual trigger for the resweep (the broker also runs it on an interval) — used
// by ops and tests to run it on demand.
export function handleResweepUnacked(): { ok: boolean; requeued: number } {
  return { ok: true, requeued: resweepUnackedMessages() };
}

// How long a finished row is kept before the purge takes it. Anything past this
// is provably dead (see purgeOldDeliveredMessages), so the window only buys a
// debugging trail. Env-overridable, and 0 is allowed so a test can make rows
// eligible immediately.
const PENDING_RETENTION_DAYS = (() => {
  const v = Number(process.env.DT_PENDING_RETENTION_DAYS);
  return Number.isFinite(v) && v >= 0 ? v : 7;
})();

// pending_messages is a DELIVERY QUEUE, not an archive: `text` is a copy made
// for delivery, and the message itself lives in thread_items. Nothing ever read
// finished rows, so they simply accumulated — 6,583 of them by 2026-07-28,
// going back three months, which is also what made a missing index expensive.
//
// "Delivered means deletable" is NOT true, which is why this is time-based:
//   - handleSubmitAnswer polls the row BY ID for a few seconds after delivery,
//     waiting for delivered=1 and the materialized thread_item_id.
//   - delivered=1 with pushed_at NULL is a resweep candidate: the push may have
//     been silently lost and is re-queued within UNACKED_RESWEEP_GRACE_MS.
//   - delivered=0 is still queued and must never be touched.
// Past the retention window all three are settled: the browser is long gone,
// and the resweep (every 20s) has either re-queued the row or will never do so
// because its session can't ack. The unacked count is logged separately, since
// those are messages that never reached CC and their disappearance is worth
// seeing rather than inferring.
export function purgeOldDeliveredMessages(): {
  deleted: number;
  unacked: number;
} {
  const cutoff = new Date(
    Date.now() - PENDING_RETENTION_DAYS * 86_400_000,
  ).toISOString();
  const unacked = (
    db
      .prepare(
        `SELECT COUNT(*) AS c FROM pending_messages
          WHERE created_at < ? AND delivered = 1 AND pushed_at IS NULL AND cancelled = 0`,
      )
      .get(cutoff) as { c: number }
  ).c;
  const res = db.run(
    `DELETE FROM pending_messages
      WHERE created_at < ? AND (delivered = 1 OR cancelled = 1)`,
    [cutoff],
  );
  return { deleted: res.changes, unacked };
}

// Manual trigger, for ops and tests.
export function handlePurgePending(): {
  ok: boolean;
  deleted: number;
  unacked: number;
} {
  return { ok: true, ...purgeOldDeliveredMessages() };
}

function broadcastUnreadAll() {
  // Tell every connected client to refetch the sidebar — unread counts may
  // have shifted on a board they're not currently viewing.
  broadcastToAll({ type: "sidebar-refresh" });
}

export function handleMarkThreadItemsRead(body: {
  thread_item_ids?: number[];
}): { ok: boolean; marked?: number } {
  const ids = body.thread_item_ids;
  if (!Array.isArray(ids) || ids.length === 0) return { ok: true, marked: 0 };
  const now = new Date().toISOString();
  const placeholders = ids.map(() => "?").join(",");
  // Only set read_at on rows where it's still NULL — re-marking is a no-op.
  const result = db.run(
    `UPDATE thread_items SET read_at = ? WHERE read_at IS NULL AND id IN (${placeholders})`,
    [now, ...ids],
  );
  // Fan out per affected board so its sidebar dot recalculates. Also refresh
  // every other tab via broadcastUnreadAll().
  const boards = db
    .prepare(
      `SELECT DISTINCT board_id FROM thread_items WHERE id IN (${placeholders})`,
    )
    .all(...ids) as { board_id: string }[];
  for (const b of boards) {
    broadcast(b.board_id, { type: "unread-update" });
    broadcastUnreadAll();
  }
  return { ok: true, marked: result.changes };
}

export function handleMarkBoardRead(body: { board_id?: string }): {
  ok: boolean;
  marked?: number;
} {
  if (!body.board_id) return { ok: false };
  const now = new Date().toISOString();
  const result = db.run(
    "UPDATE thread_items SET read_at = ? WHERE board_id = ? AND read_at IS NULL",
    [now, body.board_id],
  );
  broadcast(body.board_id, { type: "unread-update" });
  broadcastUnreadAll();
  return { ok: true, marked: result.changes };
}

export const routes = {
  "/post-to-node": handlePostToNode,
  "/submit-answer": handleSubmitAnswer,
  "/poll-messages": handlePollMessages,
  "/delivery-failed": handleDeliveryFailed,
  "/message-acked": handleMessageAcked,
  "/resweep-unacked": handleResweepUnacked,
  "/purge-pending": handlePurgePending,
  "/mark-thread-items-read": handleMarkThreadItemsRead,
  "/mark-board-read": handleMarkBoardRead,
};
