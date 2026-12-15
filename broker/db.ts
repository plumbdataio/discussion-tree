// Database setup, schema, migrations, and prepared-statement cache.
//
// The DB lives behind a single module-level handle reused by every handler.
// Migrations are written as `ALTER TABLE ... ADD COLUMN` wrapped in try/catch:
// SQLite errors with "duplicate column name" the second time, which is fine —
// each ALTER is essentially a one-shot side effect we want to be idempotent
// across broker restarts.

import { Database } from "bun:sqlite";
import {
  AUTO_BOARD_STATUSES,
  isSettledNodeStatus,
  type BoardStatus,
  type NodeStatus,
  type ThreadSource,
} from "../shared/types.ts";
import { DB_PATH } from "./config.ts";

export const db = new Database(DB_PATH);
db.run("PRAGMA journal_mode = WAL");
db.run("PRAGMA busy_timeout = 3000");
db.run("PRAGMA foreign_keys = ON");

// --- Schema ---

db.run(`
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    pid INTEGER NOT NULL,
    cwd TEXT NOT NULL,
    registered_at TEXT NOT NULL,
    last_seen TEXT NOT NULL,
    alive INTEGER NOT NULL DEFAULT 1
  )
`);

// Migration helper: silently ignore duplicate-column errors so re-running on
// an already-migrated DB is a no-op.
function safeAlter(sql: string) {
  try {
    db.run(sql);
  } catch {
    /* column already exists — fine */
  }
}

safeAlter("ALTER TABLE sessions ADD COLUMN alive INTEGER NOT NULL DEFAULT 1");
safeAlter("ALTER TABLE sessions ADD COLUMN cc_session_id TEXT");
safeAlter("ALTER TABLE sessions ADD COLUMN name TEXT");
// Set to an ISO timestamp when a turn ends with an API error (the StopFailure
// hook fires) — i.e. Claude Code is stuck / stopped, not working. Surfaces a
// prominent warning in the sidebar + header so the user doesn't have to watch
// the CLI to notice a stall. Cleared the instant the session shows life again
// (next tool use, normal Stop, or SessionStart re-attach).
safeAlter("ALTER TABLE sessions ADD COLUMN stalled_at TEXT");
// WHY the stall happened (a StallReason from broker/stall-reason.ts), once known:
// set from the StopFailure hook's own error info on receipt, or by the
// auto-continue timer's classification. NULL = not stalled or not yet known.
// Lives and dies with stalled_at (every statement below writes both), so the
// login-required banner (sessions stalled with 'login') survives a broker
// restart and clears exactly when the stall does.
safeAlter("ALTER TABLE sessions ADD COLUMN stall_reason TEXT");
export const setSessionStalledStmt = db.prepare(
  "UPDATE sessions SET stalled_at = ?, stall_reason = ? WHERE id = ?",
);
export const setSessionStallReasonStmt = db.prepare(
  "UPDATE sessions SET stall_reason = ? WHERE id = ? AND stalled_at IS NOT NULL",
);
// AND stalled_at IS NOT NULL so `changes` is 0 when nothing was actually
// cleared — lets callers skip a redundant broadcast.
export const clearSessionStalledStmt = db.prepare(
  "UPDATE sessions SET stalled_at = NULL, stall_reason = NULL WHERE id = ? AND stalled_at IS NOT NULL",
);
// Time-guarded clear: only wipe a stall recorded BEFORE the moment a channel
// push provably resolved (used by /channel-pushed). A push that reached CC is
// proof it was alive at that instant, so any older stall is stale and clears;
// a NEWER stall (recorded after the push, e.g. the pushed turn then failed) is
// a fresh problem a delayed ack must NOT wipe. changes === 0 when the current
// stall is newer than the push, or there's nothing stalled.
export const clearSessionStalledBeforeStmt = db.prepare(
  "UPDATE sessions SET stalled_at = NULL, stall_reason = NULL WHERE id = ? AND stalled_at IS NOT NULL AND stalled_at < ?",
);
// Set to an ISO timestamp while Claude Code is compacting its context (the
// PreCompact hook fires) and cleared once it resumes (the post-compact
// SessionStart hook, or the next tool heartbeat / re-attach as a self-heal).
// Compaction runs no tools, so the normal "working" badge would time out mid-
// compact and read as idle — this dedicated flag drives a distinct "compacting"
// badge in the sidebar + header so the user knows the session is busy, not
// stuck. Benign-by-design (unlike stalled_at, which marks an error stop).
safeAlter("ALTER TABLE sessions ADD COLUMN compacting_at TEXT");
export const setSessionCompactingStmt = db.prepare(
  "UPDATE sessions SET compacting_at = ? WHERE id = ?",
);
// AND compacting_at IS NOT NULL so `changes` is 0 when nothing was actually
// cleared — lets callers skip a redundant broadcast.
export const clearSessionCompactingStmt = db.prepare(
  "UPDATE sessions SET compacting_at = NULL WHERE id = ? AND compacting_at IS NOT NULL",
);
// The PID of the Claude Code process that owns this session — i.e. the dt MCP
// server's own process.ppid, captured at register. This is the ONE id another
// MCP server living under the SAME CC (e.g. claude-peers) also knows about its
// own parent, so it lets such a sibling mark this session "working" without
// knowing dt's internal cc_session_id (see /heartbeat-cc-pid). Unique among
// alive sessions (live PIDs aren't reused).
safeAlter("ALTER TABLE sessions ADD COLUMN cc_pid INTEGER");
// Running on ANOTHER machine and talking to this broker over the network. Only
// liveness cares: cleanStaleSessions asks the OS about a pid, which for a remote
// session either finds nothing (sweeping away a session that is alive, after
// which the user cannot send it anything) or finds an unrelated local process
// (a dead session that never leaves). Remote rows are judged by heartbeat.
//
// Declared HERE, above the statements that filter on it: bun:sqlite compiles a
// prepared statement immediately, so one written before the ALTER throws
// "no such column" at import and the broker never starts.
safeAlter("ALTER TABLE sessions ADD COLUMN is_remote INTEGER NOT NULL DEFAULT 0");
export const setSessionCcPid = db.prepare(
  "UPDATE sessions SET cc_pid = ? WHERE id = ?",
);
// Remote sessions are excluded for the same reason their pid cannot be used for
// liveness: the number identifies a process on ANOTHER machine's table, so it
// can collide with an unrelated local CC. The caller is a sibling MCP server
// under the same CC, which by definition runs on the same machine as the
// session it means — so a remote row is never the right answer here, and
// matching one would light the "working" spinner on somebody else's session.
export const selectAliveSessionByCcPid = db.prepare(
  "SELECT id FROM sessions WHERE cc_pid = ? AND alive = 1 AND COALESCE(is_remote, 0) = 0 ORDER BY last_seen DESC LIMIT 1",
);

// History of args the user has sent with a WebUI CLI command (e.g. the /compact
// prompt). The default arg is empty, so the user picks from past entries
// instead of a baked-in personal default. Deduplicated by (command, args): a
// re-send just bumps last_used_at so identical prompts collapse to one row.
db.run(`
  CREATE TABLE IF NOT EXISTS cli_command_history (
    command TEXT NOT NULL,
    args TEXT NOT NULL,
    last_used_at TEXT NOT NULL,
    PRIMARY KEY (command, args)
  )
`);
export const upsertCliHistory = db.prepare(
  `INSERT INTO cli_command_history (command, args, last_used_at) VALUES (?, ?, ?)
   ON CONFLICT(command, args) DO UPDATE SET last_used_at = excluded.last_used_at`,
);
export const selectCliHistory = db.prepare(
  `SELECT args, last_used_at FROM cli_command_history
   WHERE command = ? AND args != '' ORDER BY last_used_at DESC LIMIT 50`,
);
// Distinct commands the user has sent before (newest first), so the WebUI can
// offer them in an editable command dropdown.
export const selectCliCommands = db.prepare(
  `SELECT command, MAX(last_used_at) AS last_used_at FROM cli_command_history
   GROUP BY command ORDER BY last_used_at DESC LIMIT 50`,
);

// Last reported context-window free % per broker session_id. Persisted (not
// just in memory) so a broker restart — which happens often during deploys —
// doesn't blank every session's meter until each one re-reports on its next
// tool call. set_at is kept so a stale value can be dimmed by the UI.
db.run(`
  CREATE TABLE IF NOT EXISTS context_usage (
    session_id TEXT PRIMARY KEY,
    remaining_pct REAL NOT NULL,
    set_at TEXT NOT NULL
  )
`);
export const upsertContextUsage = db.prepare(
  `INSERT INTO context_usage (session_id, remaining_pct, set_at) VALUES (?, ?, ?)
   ON CONFLICT(session_id) DO UPDATE SET
     remaining_pct = excluded.remaining_pct, set_at = excluded.set_at`,
);
export const selectAllContextUsage = db.prepare(
  `SELECT session_id, remaining_pct, set_at FROM context_usage`,
);
export const deleteContextUsage = db.prepare(
  `DELETE FROM context_usage WHERE session_id = ?`,
);

// Native 5h / 7d subscription-usage limits, as delivered by Claude Code's
// statusLine command (rate_limits.{five_hour,seven_day}) and forwarded by
// scripts/cc-context-report-hook.ts to /report-usage-limits. Each window's two
// fields are nullable: they arrive only after the first API response, only on
// Pro/Max plans, and a window's fields drop out after it resets. Stored per
// broker session_id (mirroring context_usage). `account` = the reporting
// session's subscription key (accountKey in the hook: the login's org + account
// ids, else the config dir) — different logins are different
// subscriptions with independent limits, so the numbers are per-account (NOT
// machine-global): the getter combines only rows that share an account. Old
// rows (reported before the account field existed) carry NULL. Persisted so a
// broker restart doesn't blank the chip until the next tool call re-reports.
db.run(`
  CREATE TABLE IF NOT EXISTS usage_limits (
    session_id TEXT PRIMARY KEY,
    five_hour_pct REAL,
    five_hour_resets_at INTEGER,
    seven_day_pct REAL,
    seven_day_resets_at INTEGER,
    account TEXT,
    set_at TEXT NOT NULL
  )
`);
// Additive migration for installs whose usage_limits table predates the account
// column. Declared BEFORE the prepared statements below because bun:sqlite
// compiles a prepared statement immediately — one that names `account` would
// throw "no such column" at import on an un-migrated DB and the broker would
// never start.
safeAlter("ALTER TABLE usage_limits ADD COLUMN account TEXT");
// Optional extra usage windows (JSON array of {label, pct, resets_at}), see
// broker/extra-usage.ts. NULL = the report carried no `extra` field.
safeAlter("ALTER TABLE usage_limits ADD COLUMN extra_json TEXT");
export const upsertUsageLimits = db.prepare(
  `INSERT INTO usage_limits
     (session_id, five_hour_pct, five_hour_resets_at, seven_day_pct, seven_day_resets_at, account, extra_json, set_at)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?)
   ON CONFLICT(session_id) DO UPDATE SET
     five_hour_pct = excluded.five_hour_pct,
     five_hour_resets_at = excluded.five_hour_resets_at,
     seven_day_pct = excluded.seven_day_pct,
     seven_day_resets_at = excluded.seven_day_resets_at,
     account = excluded.account,
     extra_json = excluded.extra_json,
     set_at = excluded.set_at`,
);
export const selectAllUsageLimits = db.prepare(
  `SELECT session_id, five_hour_pct, five_hour_resets_at, seven_day_pct, seven_day_resets_at, account, extra_json, set_at
     FROM usage_limits`,
);
export const deleteUsageLimits = db.prepare(
  `DELETE FROM usage_limits WHERE session_id = ?`,
);
// Counter of user UI submissions that haven't been matched by a CC
// post_to_node yet. Incremented when a user_input_relay is delivered to CC,
// decremented when CC posts back into any node on a board owned by this
// session. The Stop hook reads this on idle and warns the user if the CC
// finished its turn while leaving submissions unanswered (e.g. CC replied
// in the CLI only, forgetting to mirror via post_to_node). The contract is
// best-effort — combined posts and cross-node replies can desync; the
// reset_unanswered_posts MCP tool and the /reset-unanswered endpoint exist
// for that case.
safeAlter(
  "ALTER TABLE sessions ADD COLUMN unanswered_user_posts INTEGER NOT NULL DEFAULT 0",
);
// The Stop hook blocks on EVERY stop while unanswered_user_posts>0 (not once per
// chain). To keep a stuck/broken CC from infinite-looping on the block, the
// broker tracks how many consecutive stops have hit the SAME count without it
// changing (nag_streak): after MAX_NAG_STREAK it tells the hook to give up and
// let the turn end so the user can intervene. nag_count remembers the count we
// were streaking on, so a new delivery (count up) or a post (count to 0) resets
// the streak and re-arms the nag. See handleGetUnansweredPosts.
safeAlter(
  "ALTER TABLE sessions ADD COLUMN unanswered_nag_streak INTEGER NOT NULL DEFAULT 0",
);
safeAlter(
  "ALTER TABLE sessions ADD COLUMN unanswered_nag_count INTEGER NOT NULL DEFAULT 0",
);
// Fingerprint of the unanswered-node SET we last streaked on (sorted
// "board:node" keys joined). The hang-safety streak keys on this, not on the
// set SIZE — otherwise a churn that preserves the count (answer one node while a
// new one arrives) would keep the give-up flag stuck and never re-nag the fresh
// node. Any membership change flips the fingerprint and re-arms the nag.
safeAlter(
  "ALTER TABLE sessions ADD COLUMN unanswered_nag_sig TEXT NOT NULL DEFAULT ''",
);
// Per-node unanswered tracking (supersedes the coarse unanswered_user_posts
// integer for the Stop-hook nag). One row per (session, board, node) that has a
// delivered UI submission the CC hasn't replied to with a non-empty post_to_node
// message yet. A submission upserts its row; a post_to_node carrying a non-empty
// message to that node deletes it (a status-only post does NOT clear it). This
// lets the nag say WHICH nodes are unanswered instead of just a count, and lets
// the CC legitimately reply on a different node (it then clears the original via
// reset_unanswered_posts, the documented "intentional, yield anyway" escape).
db.run(
  `CREATE TABLE IF NOT EXISTS unanswered_nodes (
    session_id TEXT NOT NULL,
    board_id TEXT NOT NULL,
    node_id TEXT NOT NULL,
    node_path TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (session_id, board_id, node_id)
  )`,
);
// Which surface the unanswered submission came from. The nag names the tool the
// CC must reply WITH, and that differs per surface (post_to_node on a board,
// post_diagram_chat on a diagram) — telling the CC to post_to_node a diagram
// would send it chasing a node that doesn't exist. 'board' covers every
// pre-existing row, which is what they were.
safeAlter(
  "ALTER TABLE unanswered_nodes ADD COLUMN surface TEXT NOT NULL DEFAULT 'board'",
);
// The tmux pane id ($TMUX_PANE, e.g. "%3") + socket (first field of $TMUX) of
// the Claude Code process, captured at attach time from the MCP server's own
// env (it runs inside the same pane as CC). Present only when CC was launched
// inside tmux; null otherwise. Lets the broker inject a TUI command (e.g.
// /compact) the user triggers from the WebUI — channels can only carry user
// messages, not slash commands. Overwritten on every attach so a relaunch in a
// fresh pane stays correct.
safeAlter("ALTER TABLE sessions ADD COLUMN tmux_pane TEXT");
safeAlter("ALTER TABLE sessions ADD COLUMN tmux_socket TEXT");
export const setSessionTmux = db.prepare(
  "UPDATE sessions SET tmux_pane = ?, tmux_socket = ? WHERE id = ?",
);
// alive = 1 ONLY: a soft-deleted session's saved pane may now sit at a shell
// prompt (Claude exited), where pasting "/compact <args>" would be run by the
// shell. Never inject into a dead session. is_remote rides along: the broker
// runs `tmux send-keys` on ITS OWN machine, so it can only reach a co-located
// CC's pane. A remote session's tmux lives on another machine, so cli-send
// ENQUEUES for it (see cli_injects) instead of injecting locally. is_remote is
// already set at /register from the MCP's remote flag (BROKER_URL not on
// localhost).
export const selectSessionTmux = db.prepare(
  "SELECT tmux_pane, tmux_socket, is_remote FROM sessions WHERE id = ? AND alive = 1",
);

// cli_injects: a queue of slash-commands to inject into a REMOTE session's tmux.
// The broker can't reach a remote CC's tmux (different machine), so instead of
// running send-keys locally it enqueues here; the CC's MCP server drains this on
// its poll and runs send-keys on its OWN pane. `delivered` flips at drain (not
// on the MCP's ack) because re-running /compact is worse than a rare miss, so a
// lost inject is NOT re-delivered.
db.run(`
  CREATE TABLE IF NOT EXISTS cli_injects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    command TEXT NOT NULL,
    args TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    delivered INTEGER NOT NULL DEFAULT 0
  )
`);
// The MCP's ack of a delivered inject: whether the tmux send actually worked
// and why not. Before this the ack's outcome was discarded, so a failed send
// looked identical to a successful one (delivered=1 either way). ok stays NULL
// until an ack arrives; acked_at NULL after delivery = the session never
// confirmed (the broker's timeout notice keys off this).
safeAlter("ALTER TABLE cli_injects ADD COLUMN ok INTEGER");
safeAlter("ALTER TABLE cli_injects ADD COLUMN error TEXT");
safeAlter("ALTER TABLE cli_injects ADD COLUMN acked_at TEXT");
export const insertCliInject = db.prepare(
  "INSERT INTO cli_injects (session_id, command, args, created_at) VALUES (?, ?, ?, ?)",
);
export const selectPendingCliInjects = db.prepare(
  "SELECT id, command, args FROM cli_injects WHERE session_id = ? AND delivered = 0 ORDER BY id",
);
export const markCliInjectDelivered = db.prepare(
  "UPDATE cli_injects SET delivered = 1 WHERE id = ?",
);
export const selectCliInject = db.prepare(
  "SELECT session_id, command, acked_at FROM cli_injects WHERE id = ?",
);
export const markCliInjectAcked = db.prepare(
  "UPDATE cli_injects SET ok = ?, error = ?, acked_at = ? WHERE id = ?",
);

// running_subagents: which Task-worker subagents are currently running under a
// session, so the sidebar can show a per-session "subagent running" indicator.
// A subagent's tool calls fire the SAME PreToolUse hook as the parent (same
// session_id / transcript_path), but their stdin JSON carries an `agent_id`
// (the parent's own tool calls do not). The tool-activity hook routes those to
// /heartbeat-subagent, which UPSERTs a row here keyed by (session_id, agent_id)
// — session_id is the broker session id (resolved from cc_session_id, same as
// the working spinner / bg-tasks), not the CC id. agent_id is STABLE across
// every tool call of one subagent (measured 2026-08-28: it does NOT rotate), so
// the same subagent maps to the same row for its whole life.
//
// ONLY subagents whose PreToolUse stdin carries a NON-EMPTY agent_type are
// tracked here. The harness also spawns tiny transient "helper" subagents whose
// stdin agent_type is EMPTY; they make 1-2 quick tool calls, then vanish and
// NEVER get a SubagentStop — so if they were registered they would linger
// forever and inflate the count. handleHeartbeatSubagent gates them out at the
// source (empty agent_type → not upserted), so a row here is always a real,
// long-lived subagent that reliably gets a SubagentStop.
//
// last_seen is refreshed on every tool call; stopped flips to 1 when the
// SubagentStop hook fires (or the user clears it). A subagent counts as running
// while stopped=0 — there is NO time-based expiry: real subagents legitimately
// run 30+ minutes and can go a long time between tool calls, so any staleness
// timeout would drop a genuinely-running one. Removal is by SubagentStop
// (reliable for real subagents) plus the manual clear escape hatch (for the
// rare missed stop). Rows under a dead/soft-deleted session are simply never
// shown (the sidebar only lists alive sessions), so no time-based cleanup is
// needed. Ephemeral runtime state (not conversation data), so unlike the rest
// of this file it is mutated with UPDATEs on the stopped flag rather than kept
// append-only forever.
db.run(`
  CREATE TABLE IF NOT EXISTS running_subagents (
    session_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    last_seen TEXT NOT NULL,
    stopped INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (session_id, agent_id)
  )
`);
db.run(
  "CREATE INDEX IF NOT EXISTS idx_running_subagents_session ON running_subagents(session_id, stopped)",
);
// A tool heartbeat proves the subagent is running: refresh last_seen and clear
// any stopped flag (so a subagent that heartbeats again after an all-stop /
// clear correctly re-counts as running).
export const upsertRunningSubagent = db.prepare(
  `INSERT INTO running_subagents (session_id, agent_id, last_seen, stopped)
   VALUES (?, ?, ?, 0)
   ON CONFLICT(session_id, agent_id)
   DO UPDATE SET last_seen = excluded.last_seen, stopped = 0`,
);
// SubagentStop with a known agent_id — drop exactly that one.
export const stopRunningSubagent = db.prepare(
  "UPDATE running_subagents SET stopped = 1 WHERE session_id = ? AND agent_id = ? AND stopped = 0",
);
// SubagentStop without an agent_id, and the manual clear escape hatch — drop
// every still-running subagent for the session at once.
export const stopAllRunningSubagentsForSession = db.prepare(
  "UPDATE running_subagents SET stopped = 1 WHERE session_id = ? AND stopped = 0",
);
// Count currently-running subagents = distinct agent_id (the PK guarantees one
// row each) that are not stopped. NO time bound: a real subagent stays counted
// from its first heartbeat until SubagentStop / manual clear, however long it
// runs or however long between its tool calls.
export const countRunningSubagentsForSession = db.prepare(
  "SELECT COUNT(*) AS cnt FROM running_subagents WHERE session_id = ? AND stopped = 0",
);

db.run(`
  CREATE TABLE IF NOT EXISTS boards (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    session_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    closed INTEGER NOT NULL DEFAULT 0,
    archived INTEGER NOT NULL DEFAULT 0
  )
`);
safeAlter(
  "ALTER TABLE boards ADD COLUMN archived INTEGER NOT NULL DEFAULT 0",
);
// Board-level status. "discussing" / "settled" are auto-derived from the
// constituent nodes by recomputeBoardStatus (see below). The lifecycle
// statuses "completed" / "withdrawn" / "paused" are set explicitly by the
// user / LLM via set_board_status and are NOT touched by auto-recompute.
//
// The legacy default value 'active' (pre-rename) is rewritten to either
// 'discussing' or 'settled' by the startup migration further down, based on
// the same node-rollup logic.
safeAlter(
  "ALTER TABLE boards ADD COLUMN status TEXT NOT NULL DEFAULT 'discussing'",
);
// Each cc_session_id gets at most one default board, auto-created on
// attach_cc_session — used as the casual conversation surface (1 fixed node).
safeAlter(
  "ALTER TABLE boards ADD COLUMN is_default INTEGER NOT NULL DEFAULT 0",
);
// RETIRED 2026-07-29. This once flagged the single hidden board that held every
// issue's conversation; the redesign gives each issue an ORDINARY board instead
// (issues.chat_board_id / chat_node_id), and the migration in broker/issues.ts
// sets every row back to 0. The column is kept, not dropped — a DROP COLUMN is a
// risk with no upside here, and nothing reads it anymore.
safeAlter(
  "ALTER TABLE boards ADD COLUMN is_issue_chat INTEGER NOT NULL DEFAULT 0",
);
// Per-board opt-out of the automatic board-status rollup (recomputeBoardStatus).
// On (default 1) the board status auto-derives from its item nodes
// (discussing → settled → completed). Off (0) freezes the status at whatever the
// user/CC set it to — for status-tracking boards where every node hitting "done"
// shouldn't flip the board to settled and hide it behind the sidebar filter.
safeAlter(
  "ALTER TABLE boards ADD COLUMN auto_status_sync INTEGER NOT NULL DEFAULT 1",
);

db.run(`
  CREATE TABLE IF NOT EXISTS nodes (
    board_id TEXT NOT NULL,
    id TEXT NOT NULL,
    parent_id TEXT,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    context TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    position INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    PRIMARY KEY (board_id, id)
  )
`);
// Soft-delete preserves thread history when a node is "deleted".
safeAlter("ALTER TABLE nodes ADD COLUMN deleted_at TEXT");
// Marks the special "Board log" concern + its "Structure changes" item
// that auto-record every board-structure-change request. These nodes
// must never be deletable / movable / reorderable by the user or by
// Claude, because the rest of the system assumes they're always there.
safeAlter("ALTER TABLE nodes ADD COLUMN is_log INTEGER NOT NULL DEFAULT 0");
// Marks a node as a decision-checklist node: a normal node (title /
// context / thread / status all work as usual) that ALSO carries a list
// of checklist_items — the decision-tracking property. Rendered read-only
// in the UI; items are mutated only through CC tools.
safeAlter(
  "ALTER TABLE nodes ADD COLUMN is_checklist INTEGER NOT NULL DEFAULT 0",
);

db.run(`
  CREATE TABLE IF NOT EXISTS thread_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    board_id TEXT NOT NULL,
    node_id TEXT NOT NULL,
    source TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at TEXT NOT NULL
  )
`);
// read_at: NULL = unread, ISO timestamp = read. Backfill historical CC posts
// as read on first migration so users aren't drowned in legacy unreads.
try {
  db.run("ALTER TABLE thread_items ADD COLUMN read_at TEXT");
  db.run(
    "UPDATE thread_items SET read_at = created_at WHERE read_at IS NULL",
  );
} catch {
  /* column already exists — fine */
}
// Who sent a source='external' item: the sanitized label an automated relay
// passed to /notify-session (e.g. "sentry-relay"). NULL for every other source.
// thread_items has no metadata column, so the label gets its own.
safeAlter("ALTER TABLE thread_items ADD COLUMN sender_label TEXT");
// "Awaiting the user's answer" mark on a CC message (broker/awaiting.ts):
// NULL = no mark (a report, or posted before the mark existed), 'open' = the
// message asks the user something, 'answered' = resolved by a later CC post or
// by the user in the UI. Nullable on purpose: the agent-facing tools require
// the choice for every NEW post, old rows simply stay unmarked.
safeAlter("ALTER TABLE thread_items ADD COLUMN awaiting TEXT");
safeAlter("ALTER TABLE thread_items ADD COLUMN awaiting_resolved_at TEXT");
safeAlter("ALTER TABLE thread_items ADD COLUMN awaiting_resolved_by TEXT");
// The status a node goes back to once its awaiting questions are all resolved
// (needs-reply outranks it meanwhile — e.g. "working"). broker/awaiting.ts.
safeAlter("ALTER TABLE nodes ADD COLUMN awaiting_base_status TEXT");

db.run(`
  CREATE TABLE IF NOT EXISTS pending_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    board_id TEXT NOT NULL,
    node_id TEXT NOT NULL,
    node_path TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at TEXT NOT NULL,
    delivered INTEGER NOT NULL DEFAULT 0,
    kind TEXT DEFAULT 'user_input_relay'
  )
`);
safeAlter(
  "ALTER TABLE pending_messages ADD COLUMN kind TEXT DEFAULT 'user_input_relay'",
);
// /submit-answer marks pending messages cancelled when the receiver doesn't
// ack within the timeout — so /poll-messages skips stale rows the user has
// likely retried by hand.
safeAlter(
  "ALTER TABLE pending_messages ADD COLUMN cancelled INTEGER NOT NULL DEFAULT 0",
);
// For user_input_relay, /poll-messages materializes the user's reply into its
// node thread AT delivery and stamps the new thread_items.id here, so the
// channel push can surface it to CC as message_id (lets a reply reference the
// exact human message). NULL for structure-requests / plain notes.
safeAlter("ALTER TABLE pending_messages ADD COLUMN thread_item_id INTEGER");
// Option B re-delivery: the row is marked delivered at DRAIN, before the
// channel push is attempted, so a push that throws would otherwise be lost
// (selectPending only re-drains delivered=0). On a thrown push the broker
// resets delivered=0 to retry on the next poll; `requeued` records that so the
// submit-timeout cancel leaves a mid-retry message alone (see handleSubmitAnswer
// + handleDeliveryFailed).
safeAlter(
  "ALTER TABLE pending_messages ADD COLUMN requeued INTEGER NOT NULL DEFAULT 0",
);
// Set when a scheduled "timer send" fires this message rather than the user
// sending it live. The per-CC poller appends a footer note so the receiving CC
// knows the user is likely away and shouldn't block on confirmation. Default 0
// so ordinary live submissions are untouched.
safeAlter(
  "ALTER TABLE pending_messages ADD COLUMN via_timer INTEGER NOT NULL DEFAULT 0",
);
// Per-message delivery ACK (Option A resilience). The poller stamps this once
// its channel push to CC RESOLVES for this row. delivered=1 is still set at
// DRAIN (before the push), so a push that is SILENTLY lost — process stalled /
// OOM-killed under memory pressure, no thrown error, so Option B (which only
// fires on a THROWN push) never runs — would otherwise leave the row
// delivered=1 forever and never reach CC. A broker sweep re-queues rows that
// stayed delivered=1 with pushed_at NULL past a grace window (resweepUnackedStmt).
safeAlter("ALTER TABLE pending_messages ADD COLUMN pushed_at TEXT");
// When this session last finished compacting. Written by /session-compacting-done
// and read by the link-review ritual, which defaults to "everything since then".
safeAlter("ALTER TABLE sessions ADD COLUMN last_compact_at TEXT");

// Foreign-key indexes for the core tables. These were missing entirely — every
// table above had only its PRIMARY KEY — and the omission is invisible until
// the data grows, because SQLite just scans instead.
//
// What it cost (measured 2026-07-28 on a 25 MB db: 19,910 thread_items / 1,754
// nodes / 155 boards / 332 sessions): ONE /api/sessions took ~4.2s, almost all
// of it re-scanning thread_items once per board inside a correlated subquery,
// and again per board for the unread counts. The sidebar polls that endpoint
// every 10s in every open tab, and Bun.serve is single-threaded — so the event
// loop was saturated by the poll alone and every other request, including the
// page itself, timed out. From outside it looked like a network fault; a
// `sample` of the process showed 100% of samples parked inside sqlite3_step.
// With these indexes the same call is ~0.01s (400x) for +1.7 MB of db.
//
// The lesson worth keeping: a missing index does not fail, it just gets slower
// until it crosses the poll interval and then everything stops at once.
for (const sql of [
  // Read on almost every request: thread bodies, unread counts, "does this
  // board have any messages".
  "CREATE INDEX IF NOT EXISTS idx_thread_items_board ON thread_items(board_id)",
  "CREATE INDEX IF NOT EXISTS idx_thread_items_board_node ON thread_items(board_id, node_id)",
  "CREATE INDEX IF NOT EXISTS idx_nodes_board ON nodes(board_id)",
  // Session -> its surfaces, walked for every row of the sidebar.
  "CREATE INDEX IF NOT EXISTS idx_boards_session ON boards(session_id)",
  // maps / diagrams get the same treatment next to their own definitions —
  // those tables do not exist yet at this point in the file.
  // The undelivered-message queue, scanned per session on every poll.
  "CREATE INDEX IF NOT EXISTS idx_pending_session ON pending_messages(session_id, delivered)",
]) {
  db.run(sql);
}

// Anchors (= per-session pinned thread items). The "favorites" name is the
// implementation-level term; user-facing UI calls these "anchors".
// Scoped to a session_id so multiple sessions don't see each other's pins;
// attach_cc_session carries them across CC restarts via the same reclaim
// path that handles boards / pending_messages.
//
// UNIQUE (session_id, thread_item_id) prevents the same message from being
// pinned twice in the same session — the UI treats the Anchor icon as a
// toggle so any double-tap would otherwise produce a duplicate row.
db.run(`
  CREATE TABLE IF NOT EXISTS favorites (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    board_id TEXT NOT NULL,
    node_id TEXT NOT NULL,
    thread_item_id INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (session_id, thread_item_id)
  )
`);
db.run(
  `CREATE INDEX IF NOT EXISTS favorites_by_session ON favorites(session_id, created_at DESC)`,
);
db.run(
  `CREATE INDEX IF NOT EXISTS favorites_by_thread_item ON favorites(thread_item_id)`,
);

// Decision-checklist items. Each row is one decision tracked under a node
// flagged is_checklist=1. status ∈ pending | in-progress | done | dropped;
// drop_reason is required (enforced at the tool layer) when status='dropped'.
// source_node_id optionally links back to the node where the decision was
// made. Mutated only through CC tools (record_decision / update_decision) —
// the UI renders these read-only.
db.run(`
  CREATE TABLE IF NOT EXISTS checklist_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    board_id TEXT NOT NULL,
    node_id TEXT NOT NULL,
    summary TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    drop_reason TEXT,
    source_node_id TEXT,
    position INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  )
`);
db.run(
  `CREATE INDEX IF NOT EXISTS checklist_items_by_node ON checklist_items(board_id, node_id, position)`,
);

// Sources for a checklist item — where the decision was actually made. One row
// per reference, so a single item can cite several places (a general-board
// chat, a node, a specific message). Each ref is one lowest-level pointer:
//   kind='board'   → ref_id = boards.id        (board_id = that same board)
//   kind='node'    → ref_id = nodes.id         (board_id = that node's board)
//   kind='message' → ref_id = thread_items.id  (board_id = that message's board)
// board_id is resolved + stored at insert so the UI can build a link without
// re-deriving it. Supersedes the single checklist_items.source_node_id
// shorthand (kept for backward compat and backfilled just below).
db.run(`
  CREATE TABLE IF NOT EXISTS checklist_item_sources (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id INTEGER NOT NULL,
    board_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    ref_id TEXT NOT NULL,
    position INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  )
`);
db.run(
  `CREATE INDEX IF NOT EXISTS checklist_item_sources_by_item ON checklist_item_sources(item_id, position)`,
);
// One-time backfill: turn every legacy source_node_id into a node source row.
// Idempotent — skips items that already have any source row — so it's safe to
// run on every boot.
db.run(`
  INSERT INTO checklist_item_sources (item_id, board_id, kind, ref_id, position, created_at)
  SELECT ci.id, ci.board_id, 'node', ci.source_node_id, 0, ci.created_at
  FROM checklist_items ci
  WHERE ci.source_node_id IS NOT NULL AND ci.source_node_id != ''
    AND NOT EXISTS (
      SELECT 1 FROM checklist_item_sources s WHERE s.item_id = ci.id
    )
`);

// --- Maps (divergent-discussion mind-map) ---
//
// A "map" is the divergence-phase counterpart to a "board" (the convergence /
// decision phase). Deliberately a SEPARATE domain from boards/nodes so the two
// terminologies stay cleanly split (a map is a general graph: 1-to-many /
// many-to-many / isolated nodes, edges drawn explicitly), while the message
// layer is REUSED: a map node's thread lives in thread_items keyed by
// board_id = map_id, node_id = map_nodes.id (or "__general__" for the map-wide
// chat). thread_items rows for a map never collide with board stats because no
// `boards` row carries a map_id. Node delete is LOGICAL (deleted_at) so the
// node's messages / edges never dangle.
db.run(`
  CREATE TABLE IF NOT EXISTS maps (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    title TEXT NOT NULL,
    created_at TEXT NOT NULL,
    archived INTEGER NOT NULL DEFAULT 0,
    deleted_at TEXT
  )
`);
// Walked once per session to build the sidebar (see the index block above for
// what a missing foreign-key index cost here).
db.run("CREATE INDEX IF NOT EXISTS idx_maps_session ON maps(session_id)");
// Map nodes carry their own free-form position (x/y) and optional persisted
// size (w/h) because the layout is spatial + stable (no auto-relayout — the
// place the user drags a node to is remembered). kind ∈ question | idea |
// research | note (selection reserved). title + context mirror a dt node so
// the same card components render it.
db.run(`
  CREATE TABLE IF NOT EXISTS map_nodes (
    map_id TEXT NOT NULL,
    id TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    context TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'idea',
    x REAL NOT NULL DEFAULT 0,
    y REAL NOT NULL DEFAULT 0,
    w REAL,
    h REAL,
    created_at TEXT NOT NULL,
    deleted_at TEXT,
    PRIMARY KEY (map_id, id)
  )
`);
db.run(
  `CREATE INDEX IF NOT EXISTS map_nodes_by_map ON map_nodes(map_id)`,
);
// A map node can be flagged as a checklist node — the same mechanism a board
// node uses (is_checklist=1). It then renders its checklist_items (reused via
// board_id = map_id, node_id = map node id) read-only INSTEAD of a
// conversation thread. Mutated only through the map checklist tools.
safeAlter(
  "ALTER TABLE map_nodes ADD COLUMN is_checklist INTEGER NOT NULL DEFAULT 0",
);
// Unread tracking for checklist map nodes (a checklist node has no thread, so
// the per-message read_at mechanism doesn't apply). A monotonic version counter
// (NOT a timestamp — ms-resolution timestamps collide when a read and a change
// land in the same millisecond): checklist_version is bumped whenever the node
// becomes a checklist or an item is added/changed; checklist_read_version is
// set to the current version when the user dwells on the node (same visible
// rule as a thread). Unread = version > read_version.
safeAlter(
  "ALTER TABLE map_nodes ADD COLUMN checklist_version INTEGER NOT NULL DEFAULT 0",
);
safeAlter(
  "ALTER TABLE map_nodes ADD COLUMN checklist_read_version INTEGER NOT NULL DEFAULT 0",
);
export const setMapNodeChecklist = db.prepare(
  `UPDATE map_nodes SET is_checklist = ? WHERE map_id = ? AND id = ? AND deleted_at IS NULL`,
);
export const bumpMapChecklistVersion = db.prepare(
  `UPDATE map_nodes SET checklist_version = checklist_version + 1 WHERE map_id = ? AND id = ?`,
);
// Advance read_version only to the version the CLIENT actually observed (never
// past it — a change that landed after the client rendered stays unread — and
// never backwards). The caller passes the observed version twice.
export const setMapChecklistRead = db.prepare(
  `UPDATE map_nodes SET checklist_read_version = ?
     WHERE map_id = ? AND id = ? AND checklist_read_version < ?`,
);
// Directed edges. Both the human (drawing in the UI) and the AI (connect tool)
// create these; delete is logical so an edge whose endpoint node was logically
// deleted can still be reasoned about. from_id/to_id reference map_nodes.id.
db.run(`
  CREATE TABLE IF NOT EXISTS map_edges (
    map_id TEXT NOT NULL,
    id TEXT NOT NULL,
    from_id TEXT NOT NULL,
    to_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    deleted_at TEXT,
    PRIMARY KEY (map_id, id)
  )
`);
db.run(
  `CREATE INDEX IF NOT EXISTS map_edges_by_map ON map_edges(map_id)`,
);

// Grouping frames — purely-visual labelled rectangles the USER draws BEHIND the
// nodes/edges to group them (the AI never touches these, same as node layout).
// color is a free-form string (a hex value) so a colour picker can be added
// later without a schema change; the UI offers presets for now. Soft-deleted so
// it can ride the same Cmd+Z undo path as nodes/edges.
db.run(`
  CREATE TABLE IF NOT EXISTS map_frames (
    map_id TEXT NOT NULL,
    id TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    color TEXT NOT NULL DEFAULT '',
    x REAL NOT NULL DEFAULT 0,
    y REAL NOT NULL DEFAULT 0,
    w REAL NOT NULL DEFAULT 240,
    h REAL NOT NULL DEFAULT 160,
    created_at TEXT NOT NULL,
    deleted_at TEXT,
    PRIMARY KEY (map_id, id)
  )
`);
db.run(
  `CREATE INDEX IF NOT EXISTS map_frames_by_map ON map_frames(map_id)`,
);
// The label's font size, in flow-coordinate px (the user drags the label corner
// to scale it so it stays readable when zoomed out). NULL = the default base
// size, applied by the frontend.
safeAlter("ALTER TABLE map_frames ADD COLUMN title_size REAL");

// --- Prepared statements ---
//
// IMPORTANT: there are intentionally NO DELETE FROM statements anywhere.
// All "remove" operations preserve the underlying conversation/thread data:
//   - sessions: soft-deleted via alive=0 (cleanStaleSessions / handleUnregister)
//   - boards:   archived=1 or status=completed (UPDATE, never DELETE)
//   - nodes:    deleted_at timestamp
//   - thread_items / pending_messages: never deleted, only flagged
// Past discussions are a permanent asset.

export const insertSession = db.prepare(
  `INSERT INTO sessions (id, pid, cwd, registered_at, last_seen) VALUES (?, ?, ?, ?, ?)`,
);
export const updateSessionSeen = db.prepare(
  `UPDATE sessions SET last_seen = ? WHERE id = ?`,
);
export const insertBoard = db.prepare(
  `INSERT INTO boards (id, title, session_id, created_at) VALUES (?, ?, ?, ?)`,
);
export const closeBoardStmt = db.prepare(
  `UPDATE boards SET closed = 1 WHERE id = ?`,
);
export const selectBoard = db.prepare(`SELECT * FROM boards WHERE id = ?`);

export const insertNode = db.prepare(
  `INSERT INTO nodes (board_id, id, parent_id, kind, title, context, status, position, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
);
export const updateNodeStatus = db.prepare(
  `UPDATE nodes SET status = ? WHERE board_id = ? AND id = ?`,
);
// A user posting into a node means it's actively being worked again, so
// pull it back into 'discussing'. Covers both 'pending' (never started)
// and 'needs-reply' (was flagged for the user — their reply clears that
// flag). Other statuses (adopted / rejected / etc) are deliberate verdicts
// and are left alone. `changes` on the result tells the caller whether a
// transition actually happened, so it can log it / broadcast it.
export const bumpStatusToDiscussing = db.prepare(
  `UPDATE nodes SET status = 'discussing' WHERE board_id = ? AND id = ? AND status IN ('pending', 'needs-reply')`,
);
// Board-level analog of bumpStatusToDiscussing: a new post on a SHELVED board
// resurfaces it. 'paused' is a manual set (set_board_status shelved the board),
// so any fresh activity means the board is live again — pull it back to
// 'discussing' AND re-enable the auto-rollup so the status resumes deriving
// from node states. Guarded on status='paused' so it is a no-op for every other
// board. Invoked from threads.ts on the post paths.
export const revertBoardFromPaused = db.prepare(
  `UPDATE boards SET status = 'discussing', auto_status_sync = 1 WHERE id = ? AND status = 'paused'`,
);
export const selectNodesByBoard = db.prepare(
  `SELECT * FROM nodes WHERE board_id = ? AND deleted_at IS NULL ORDER BY position`,
);
export const selectChecklistItemsByNode = db.prepare(
  `SELECT * FROM checklist_items WHERE board_id = ? AND node_id = ? ORDER BY position ASC, id ASC`,
);
export const insertChecklistSource = db.prepare(
  `INSERT INTO checklist_item_sources (item_id, board_id, kind, ref_id, position, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
);
export const selectChecklistSourcesByItem = db.prepare(
  `SELECT * FROM checklist_item_sources WHERE item_id = ? ORDER BY position ASC, id ASC`,
);
export const selectMaxPosRoot = db.prepare(
  `SELECT MAX(position) AS max_pos FROM nodes WHERE board_id = ? AND parent_id IS NULL`,
);
export const selectMaxPosChild = db.prepare(
  `SELECT MAX(position) AS max_pos FROM nodes WHERE board_id = ? AND parent_id = ?`,
);

const insertThreadRaw = db.prepare(
  `INSERT INTO thread_items (board_id, node_id, source, text, created_at, read_at) VALUES (?, ?, ?, ?, ?, ?)`,
);

// Hides the read_at policy: user / system messages start out read (the user
// just sent them / they're auto-noise); only CC messages start unread so the
// user gets notified.
export function insertThreadItem(
  boardId: string,
  nodeId: string,
  source: ThreadSource | "system",
  text: string,
  createdAt: string,
) {
  const readAt = source === "cc" ? null : createdAt;
  return insertThreadRaw.run(boardId, nodeId, source, text, createdAt, readAt);
}

// Backwards-compat shim — keeps the old `insertThread.run(...)` call sites
// untouched as we migrate other handlers over.
export const insertThread = {
  run: (
    boardId: string,
    nodeId: string,
    source: string,
    text: string,
    createdAt: string,
  ) =>
    insertThreadItem(
      boardId,
      nodeId,
      source as ThreadSource | "system",
      text,
      createdAt,
    ),
};

// An automated external notice (/notify-session). Starts UNREAD like a CC post:
// the user only watches the dt UI, so it must raise the unread dot. Kept apart
// from insertThreadItem so that helper's signature stays untouched.
const insertExternalThreadRaw = db.prepare(
  `INSERT INTO thread_items (board_id, node_id, source, text, created_at, read_at, sender_label) VALUES (?, ?, 'external', ?, ?, NULL, ?)`,
);
export function insertExternalThreadItem(
  boardId: string,
  nodeId: string,
  text: string,
  createdAt: string,
  senderLabel: string,
) {
  return insertExternalThreadRaw.run(
    boardId,
    nodeId,
    text,
    createdAt,
    senderLabel,
  );
}

export const selectThreadsByBoard = db.prepare(
  `SELECT * FROM thread_items WHERE board_id = ? ORDER BY id`,
);

// Favorites (= anchors). Insert uses INSERT OR IGNORE so the UNIQUE
// constraint on (session_id, thread_item_id) is a no-op when the user
// re-pins something already pinned; the UI treats the Anchor icon as a
// toggle so handleAddFavorite needs to be idempotent.
export const insertFavorite = db.prepare(
  `INSERT OR IGNORE INTO favorites (session_id, board_id, node_id, thread_item_id, created_at) VALUES (?, ?, ?, ?, ?)`,
);
export const removeFavoriteByThreadItem = db.prepare(
  `DELETE FROM favorites WHERE session_id = ? AND thread_item_id = ?`,
);
export const selectFavoritesBySession = db.prepare(
  `SELECT id, session_id, board_id, node_id, thread_item_id, created_at FROM favorites WHERE session_id = ? ORDER BY created_at DESC, id DESC`,
);
// Used by the frontend to know which messages render with the "anchored"
// shadow; cheap because it's keyed off the session and is small per session.
export const selectFavoriteThreadItemIdsBySession = db.prepare(
  `SELECT thread_item_id FROM favorites WHERE session_id = ?`,
);

export const insertPending = db.prepare(
  `INSERT INTO pending_messages (session_id, board_id, node_id, node_path, text, created_at, kind) VALUES (?, ?, ?, ?, ?, ?, ?)`,
);
// prev_message_at = when this node last had a real exchange, before this
// message. CC has no clock and does not read timestamps on its own, so a long
// silence is invisible to it — it answers a message from three hours ago with
// the context of three hours ago. The poller turns this into a `since_last
// _message` only when the gap is big enough to matter (server/poll.ts); the
// value is computed here because the row history lives here.
//
// Scoped to the same node on purpose: "how long since we last spoke HERE" is
// what decides whether the surrounding thread needs re-reading, whereas a
// board-wide or session-wide gap says nothing about this conversation. Covered
// by idx_thread_items_board_node.
export const selectPending = db.prepare(
  `SELECT pm.*,
          (SELECT MAX(t.created_at) FROM thread_items t
            WHERE t.board_id = pm.board_id
              AND t.node_id = pm.node_id
              AND t.source IN ('user', 'cc')
              AND (pm.thread_item_id IS NULL OR t.id < pm.thread_item_id)
          ) AS prev_message_at,
          -- external_notify only: the relay's label, read off its linked thread
          -- item so the poller can name the sender. NULL for every other kind.
          (SELECT ti.sender_label FROM thread_items ti
            WHERE ti.id = pm.thread_item_id) AS sender_label
     FROM pending_messages pm
    WHERE pm.session_id = ? AND pm.delivered = 0 AND pm.cancelled = 0
    ORDER BY pm.created_at`,
);
export const markDelivered = db.prepare(
  `UPDATE pending_messages SET delivered = 1 WHERE id = ?`,
);
// Option A: the poller stamps pushed_at once its channel push RESOLVES for this
// row (proof the notification bytes hit the pipe). Missing = never confirmed.
export const markPushedStmt = db.prepare(
  `UPDATE pending_messages SET pushed_at = ? WHERE id = ?`,
);
// Re-queue rows drained (delivered=1) but never acked (pushed_at NULL) past the
// grace cutoff, so a SILENTLY-lost push gets re-delivered. Gated on the session
// having acked >=1 message (EXISTS ...): an OLD poller that doesn't ack never
// sets pushed_at, so without this gate the sweep would re-deliver ALL of its
// messages (a duplicate storm). requeued=1 protects the row from the submit-
// timeout cancel; the materialized thread_item is reused (thread_item_id guard),
// so the re-push never duplicates the message in the UI.
export const resweepUnackedStmt = db.prepare(
  `UPDATE pending_messages SET delivered = 0, requeued = 1
   WHERE delivered = 1 AND pushed_at IS NULL AND cancelled = 0 AND created_at < ?
     AND EXISTS (SELECT 1 FROM pending_messages p2
                 WHERE p2.session_id = pending_messages.session_id
                   AND p2.pushed_at IS NOT NULL)`,
);
// Flag a pending row as delivered by a scheduled timer (see scheduled-messages
// fireDueScheduledMessages). Kept separate from insertPending so its signature —
// and its other callers (checklist notes) — stay untouched.
export const markPendingViaTimer = db.prepare(
  `UPDATE pending_messages SET via_timer = 1 WHERE id = ?`,
);
// Re-queue a message whose channel push threw: clear delivered so it re-drains,
// and flag requeued so the submit-timeout cancel can't drop it mid-retry. The
// cancelled=0 guard never resurrects a message the user already abandoned.
export const resetDeliveredForRepushStmt = db.prepare(
  `UPDATE pending_messages SET delivered = 0, requeued = 1 WHERE id = ? AND cancelled = 0`,
);
// Links a pending message to the thread_items row created for it at delivery
// (see handlePollMessages), so message_id can ride the channel push.
export const setPendingThreadItem = db.prepare(
  `UPDATE pending_messages SET thread_item_id = ? WHERE id = ?`,
);

// --- Map prepared statements ---
export const insertMap = db.prepare(
  `INSERT INTO maps (id, session_id, title, created_at) VALUES (?, ?, ?, ?)`,
);
export const selectMap = db.prepare(
  `SELECT * FROM maps WHERE id = ? AND deleted_at IS NULL`,
);
export const selectMapsBySession = db.prepare(
  `SELECT * FROM maps WHERE session_id = ? AND deleted_at IS NULL ORDER BY created_at`,
);
export const renameMap = db.prepare(
  `UPDATE maps SET title = ? WHERE id = ?`,
);
export const archiveMapStmt = db.prepare(
  `UPDATE maps SET archived = ? WHERE id = ?`,
);
export const insertMapNode = db.prepare(
  `INSERT INTO map_nodes (map_id, id, title, context, kind, x, y, w, h, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
);
export const selectMapNode = db.prepare(
  `SELECT * FROM map_nodes WHERE map_id = ? AND id = ? AND deleted_at IS NULL`,
);
export const selectMapNodesByMap = db.prepare(
  `SELECT * FROM map_nodes WHERE map_id = ? AND deleted_at IS NULL ORDER BY created_at`,
);
export const updateMapNodeContent = db.prepare(
  `UPDATE map_nodes SET title = ?, context = ?, kind = ? WHERE map_id = ? AND id = ?`,
);
export const updateMapNodePos = db.prepare(
  `UPDATE map_nodes SET x = ?, y = ?, w = ?, h = ? WHERE map_id = ? AND id = ?`,
);
export const softDeleteMapNode = db.prepare(
  `UPDATE map_nodes SET deleted_at = ? WHERE map_id = ? AND id = ?`,
);
export const insertMapEdge = db.prepare(
  `INSERT INTO map_edges (map_id, id, from_id, to_id, created_at) VALUES (?, ?, ?, ?, ?)`,
);
export const selectMapEdgesByMap = db.prepare(
  `SELECT * FROM map_edges WHERE map_id = ? AND deleted_at IS NULL ORDER BY created_at`,
);
export const selectMapEdgeByPair = db.prepare(
  `SELECT * FROM map_edges WHERE map_id = ? AND from_id = ? AND to_id = ? AND deleted_at IS NULL`,
);
export const softDeleteMapEdge = db.prepare(
  `UPDATE map_edges SET deleted_at = ? WHERE map_id = ? AND id = ?`,
);
// Undo for an accidental delete: clear deleted_at so the node/edge is live
// again. Because delete is logical, the row (and its messages) was never gone
// — restoring is just flipping the tombstone back off.
export const restoreMapNode = db.prepare(
  `UPDATE map_nodes SET deleted_at = NULL WHERE map_id = ? AND id = ?`,
);
export const restoreMapEdge = db.prepare(
  `UPDATE map_edges SET deleted_at = NULL WHERE map_id = ? AND id = ?`,
);

// Grouping frames (user-owned visual rectangles). Same soft-delete + restore
// shape as nodes/edges.
export const insertMapFrame = db.prepare(
  `INSERT INTO map_frames (map_id, id, title, color, x, y, w, h, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
);
export const selectMapFramesByMap = db.prepare(
  `SELECT * FROM map_frames WHERE map_id = ? AND deleted_at IS NULL ORDER BY created_at`,
);
export const updateMapFrame = db.prepare(
  `UPDATE map_frames SET title = ?, color = ?, x = ?, y = ?, w = ?, h = ?, title_size = ? WHERE map_id = ? AND id = ?`,
);
export const softDeleteMapFrame = db.prepare(
  `UPDATE map_frames SET deleted_at = ? WHERE map_id = ? AND id = ?`,
);
export const restoreMapFrame = db.prepare(
  `UPDATE map_frames SET deleted_at = NULL WHERE map_id = ? AND id = ?`,
);

// --- Board status auto-rollup ---
//
// "discussing" and "settled" are derived from the constituent nodes; the
// broker recomputes them on every node-status / structure mutation.
// "completed" / "withdrawn" / "paused" are explicit user/LLM lifecycle
// decisions and are NOT touched here — once a board is marked completed
// the auto-rollup leaves it alone.
//
// The legacy value 'active' (pre-rename) is treated as "auto-managed" for
// the migration path so the startup loop below can rewrite it without a
// special case at every call site.

export function recomputeBoardStatus(boardId: string): BoardStatus | null {
  const cur = db
    .prepare("SELECT status, auto_status_sync FROM boards WHERE id = ?")
    .get(boardId) as { status: string; auto_status_sync: number } | null;
  if (!cur) return null;
  // Per-board opt-out: when auto status sync is off, the board status is fully
  // user/CC-controlled — never auto-roll it up. Return it as-is so callers see
  // "no change" (before === next) and skip the transition side effects.
  if (cur.auto_status_sync === 0) return cur.status as BoardStatus;
  const isAuto = (AUTO_BOARD_STATUSES as readonly string[]).includes(cur.status);
  const isLegacyActive = cur.status === "active";
  if (!isAuto && !isLegacyActive) return cur.status as BoardStatus;

  // Only ITEM nodes feed the rollup. Concerns are category headers, not
  // discussion points themselves — their `status` field defaults to
  // 'pending' and most users never touch it, which would otherwise pin the
  // board at 'discussing' forever even when every item underneath has
  // landed on a verdict.
  const nodes = db
    .prepare(
      // is_log items are the auto-created "Structure changes" log node;
      // they're not part of the user's actual decision space, so they
      // shouldn't influence board-status rollup.
      "SELECT status FROM nodes WHERE board_id = ? AND kind = 'item' AND deleted_at IS NULL AND is_log = 0",
    )
    .all(boardId) as { status: string }[];
  let target: BoardStatus;
  if (nodes.length === 0) {
    // No items: empty / concern-only board. Treat as still in discussion.
    target = "discussing";
  } else {
    const allSettled = nodes.every((n) =>
      isSettledNodeStatus(n.status as NodeStatus),
    );
    target = allSettled ? "settled" : "discussing";
  }
  // Promote a settled board to "completed" once its checklist is fully
  // resolved — every checklist item done or dropped. Auto-derived like
  // settled, but "completed" is NOT in AUTO_BOARD_STATUSES, so the next
  // recompute returns early at the guard above: it promotes once and then
  // freezes (no auto-demote even if an item later reopens). A board with no
  // checklist node, or an empty checklist, never auto-completes.
  if (target === "settled") {
    const checklistNode = db
      .prepare(
        "SELECT id FROM nodes WHERE board_id = ? AND is_checklist = 1 AND deleted_at IS NULL LIMIT 1",
      )
      .get(boardId) as { id: string } | undefined;
    if (checklistNode) {
      const clItems = db
        .prepare("SELECT status FROM checklist_items WHERE board_id = ?")
        .all(boardId) as { status: string }[];
      if (
        clItems.length > 0 &&
        clItems.every((i) => i.status === "done" || i.status === "dropped")
      ) {
        target = "completed";
      }
    }
  }
  if (cur.status !== target) {
    db.run("UPDATE boards SET status = ? WHERE id = ?", [target, boardId]);
  }
  return target;
}

// One-shot migrations on broker startup:
//   1. Rewrite every legacy 'active' row using the recompute logic so
//      existing installs converge to the new `discussing` / `settled`
//      taxonomy without manual SQL.
//   2. Re-run recompute over every currently-auto-managed row too
//      (`discussing` / `settled`) so changes in the recompute rules
//      themselves (e.g. items-only judgement) propagate to data that
//      hasn't been mutated since the last broker boot.
//   3. Pin every concern node's status back to the default 'pending'.
//      Concerns are category headers — their status is ignored by the
//      rollup, never shown in the UI, and a stray non-default value
//      would drift the schema invariant the broker now enforces at
//      every set_node_status / update_node mutation.
{
  const targets = db
    .query(
      "SELECT id FROM boards WHERE status IN ('active', 'discussing', 'settled')",
    )
    .all() as { id: string }[];
  for (const b of targets) recomputeBoardStatus(b.id);
  db.run(
    "UPDATE nodes SET status = 'pending' WHERE kind = 'concern' AND status != 'pending'",
  );
}
