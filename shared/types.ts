// Shared types between broker, MCP server, and frontend.

export type NodeKind = "concern" | "item";
export type NodeStatus =
  | "pending"
  | "discussing"
  | "resolved"
  | "agreed"
  | "adopted"
  | "rejected"
  | "needs-reply"
  | "working"
  | "done";
// "external" = an automated relay posted via /notify-session (NOT the user).
export type ThreadSource = "user" | "cc" | "system" | "external";

// --- Node status classification ---
//
// Two disjoint groups make up the full NodeStatus enum. They are referenced
// by the board-level rollup (discussing vs settled) and by stat counters, so
// keeping them defined as named constants prevents the membership lists from
// drifting between broker, frontend, and any future SQL.
//
// Edit here when introducing a new NodeStatus value: decide which group the
// new value belongs to and add it; every consumer picks up the change
// automatically.

// "Still in motion" — the topic is not yet decided either way. needs-reply
// counts because the assistant is explicitly asking for input.
// working = an agent is working on this node (set and cleared by the agent).
export const IN_PROGRESS_NODE_STATUSES: readonly NodeStatus[] = [
  "pending",
  "discussing",
  "working",
  "needs-reply",
];

// "Decided" — a verdict has landed (one option chosen, an option rejected,
// the topic resolved as moot, the action item completed, or consensus
// reached). rejected counts because "we've decided NOT to do X" is also a
// decision and removes the node from the open-questions list.
export const SETTLED_NODE_STATUSES: readonly NodeStatus[] = [
  "adopted",
  "agreed",
  "rejected",
  "resolved",
  "done",
];

export function isSettledNodeStatus(s: NodeStatus | string): boolean {
  return (SETTLED_NODE_STATUSES as readonly string[]).includes(s);
}

// The full valid enum. Writers validate against this so a garbage status from a
// confused caller can't be stored verbatim (it would otherwise render as a
// nonsense badge on the node card).
export const ALL_NODE_STATUSES: readonly NodeStatus[] = [
  ...IN_PROGRESS_NODE_STATUSES,
  ...SETTLED_NODE_STATUSES,
];

export function isValidNodeStatus(s: string): s is NodeStatus {
  return (ALL_NODE_STATUSES as readonly string[]).includes(s);
}

// CC-supplied input shapes (used by create_board / add_concern / add_item).

export interface NodeInput {
  id?: string;
  title: string;
  context?: string;
  items?: NodeInput[];
}

export interface BoardStructure {
  title: string;
  concerns: NodeInput[];
}

// Persisted shapes.

export interface Board {
  id: string;
  title: string;
  session_id: string;
  created_at: string;
  closed: number;
  archived?: number;
  is_default?: number;
  status?: BoardStatus;
  // 1 (default) = board status auto-derives from node rollup; 0 = frozen
  // (user/CC-controlled) so a status-tracking board doesn't auto-settle.
  auto_status_sync?: number;
}

export interface Node {
  board_id: string;
  id: string;
  parent_id: string | null;
  kind: NodeKind;
  title: string;
  context: string;
  status: NodeStatus;
  position: number;
  created_at: string;
  // 1 = auto-created "Board log" concern or the "Structure changes" item
  // beneath it. Frontends should render these with a localized title and
  // hide structural-mutation affordances (delete / drag-reorder / etc).
  is_log?: number;
  // 1 = a decision-checklist node: a normal node that ALSO carries a
  // checklist_items array (decisions tracked toward implementation). The
  // UI renders the items read-only; they're mutated only via CC tools.
  is_checklist?: number;
  // Populated by the broker only for is_checklist nodes — the tracked
  // decisions, ordered by position. Absent on ordinary nodes.
  checklist_items?: ChecklistItem[];
}

export type ChecklistItemStatus =
  | "pending"
  | "in-progress"
  | "done"
  | "dropped";

// A checklist source points at the lowest-level place a decision was made.
// node ids aren't globally unique, so board_id is stored alongside to resolve
// them (and to let the UI build a link directly).
export type ChecklistSourceKind = "board" | "node" | "message";

// A short preview of what a source points at, resolved by getBoardView so the
// UI can show the cited content (not just a link). Fields are filled per kind:
// board → title; node → title + text(=context); message → text(=body) + source
// (who said it). board_title gives the surrounding board for node / message.
export interface ChecklistSourcePreview {
  title?: string;
  text?: string;
  source?: ThreadSource;
  board_title?: string;
  missing?: boolean; // the referenced entity no longer exists
}

export interface ChecklistItemSource {
  id: number;
  item_id: number;
  board_id: string;
  kind: ChecklistSourceKind;
  // boards.id (kind=board) | nodes.id (kind=node) | thread_items.id as a
  // string (kind=message).
  ref_id: string;
  position: number;
  created_at: string;
  // Attached by getBoardView (read-side only; not stored).
  preview?: ChecklistSourcePreview;
}

export interface ChecklistItem {
  id: number;
  board_id: string;
  node_id: string;
  summary: string;
  status: ChecklistItemStatus;
  // Required when status === "dropped" (enforced at the tool layer).
  drop_reason?: string | null;
  // Legacy single-node shorthand. Superseded by `sources`; still written for
  // backward compat and backfilled into sources as kind=node.
  source_node_id?: string | null;
  // Structured citations of where the decision was made (0..N). Attached by
  // getBoardView for is_checklist nodes.
  sources?: ChecklistItemSource[];
  position: number;
  created_at: string;
}

export interface ThreadItem {
  id: number;
  board_id: string;
  node_id: string;
  source: ThreadSource;
  text: string;
  created_at: string;
  read_at?: string | null;
  // source="external" only: the relay's sanitized label (e.g. "sentry-relay").
  sender_label?: string | null;
  // CC messages only: does it wait on the user's answer? null/absent = no mark
  // (a report, or posted before the mark existed). See broker/awaiting.ts.
  awaiting?: AwaitingState | null;
  awaiting_resolved_at?: string | null;
}

export type AwaitingState = "open" | "answered";

// --- Maps (divergent-discussion mind-map) ---
//
// A map is the divergence-phase surface that feeds a board (the convergence /
// decision phase). It's a general graph — nodes connect 1-to-many /
// many-to-many or stay isolated, and relations are drawn as explicit edges.
// Node content (title + context) mirrors a dt node so the same card renders
// it; a node's thread lives in thread_items keyed by board_id = map_id.

// kind is the at-a-glance type cue (drawn as the card's border colour).
// "research" is the AI's own node (where it drops what it looked up).
// "selection" is reserved (the choose-an-option node) — surfaces later when
// the converge/synthesize phase is built.
export type MapNodeKind =
  | "question"
  | "idea"
  | "research"
  | "note"
  | "selection";

export interface Map {
  id: string;
  session_id: string;
  title: string;
  created_at: string;
  archived?: number;
  deleted_at?: string | null;
}

export interface MapNode {
  map_id: string;
  id: string;
  title: string;
  context: string;
  kind: MapNodeKind;
  x: number;
  y: number;
  // Optional persisted size (the user can resize a card; null = card default).
  w?: number | null;
  h?: number | null;
  created_at: string;
  deleted_at?: string | null;
  // 1 = a checklist node: it carries a checklist_items array (reused via
  // board_id = map_id) and renders read-only items instead of a thread.
  is_checklist?: number;
  // Populated by getMapView only for is_checklist map nodes. Absent otherwise.
  checklist_items?: ChecklistItem[];
  // getMapView only: true when the checklist changed since the user last
  // viewed the node (node-level unread, the checklist analogue of an unread
  // thread message). Drives the canvas unread cue + the sidebar map badge.
  checklist_unread?: boolean;
  // Monotonic change counter (bumped on create / item add / item update). The
  // client echoes the version it observed back when marking read, so a change
  // that arrives after render isn't marked read unseen.
  checklist_version?: number;
}

export interface MapEdge {
  map_id: string;
  id: string;
  from_id: string;
  to_id: string;
  created_at: string;
  deleted_at?: string | null;
}

// A user-drawn grouping rectangle that sits BEHIND the nodes/edges. Purely
// visual (it doesn't own the nodes it covers); the AI never creates or moves
// these. color is a free-form string (a hex value) so a colour picker can be
// added later; "" means the default neutral frame.
export interface MapFrame {
  map_id: string;
  id: string;
  title: string;
  color: string;
  x: number;
  y: number;
  w: number;
  h: number;
  // Label font size in flow-coordinate px (user-draggable). null = default base.
  title_size?: number | null;
  created_at?: string;
  deleted_at?: string | null;
}

// The whole-map general chat lives under this synthetic node_id (mirrors how
// board structure-requests use "__board__"). Every other thread is keyed by a
// real map_nodes.id.
export const MAP_GENERAL_NODE = "__general__";

export interface MapView {
  map: Map;
  nodes: MapNode[];
  edges: MapEdge[];
  // User-drawn grouping rectangles rendered behind the nodes/edges.
  frames?: MapFrame[];
  // node_id -> thread items. The map-wide chat is under MAP_GENERAL_NODE.
  threads: Record<string, ThreadItem[]>;
  activity?: Activity | null;
  owner_alive?: boolean;
  // Owning CC stopped on an API error — drives the header stall warning.
  owner_stalled?: boolean;
  // Owning CC is compacting its context — drives the header "compacting" badge.
  owner_compacting?: boolean;
  owner_session_name?: string | null;
  owner_context_usage?: { remaining_pct: number; set_at: string } | null;
  owner_bg_task_count?: number;
  // The owning CC was launched inside tmux (a pane was captured), so the WebUI
  // can inject a TUI command (e.g. /compact) via /cli-send. Drives the header
  // command-send button's enabled/disabled state.
  owner_can_cli_send?: boolean;
}

// Lightweight sidebar entry (mirrors BoardListItem).
export interface MapListItem {
  id: string;
  title: string;
  archived?: number;
  node_count: number;
  unread_count?: number;
}

// Lightweight sidebar entry for a mermaid diagram (mirrors MapListItem).
// unread_count = unseen CC replies in the diagram's chat, same semantics as
// boards/maps, so the sidebar can raise the same unread badge.
export interface DiagramListItem {
  id: string;
  title: string;
  unread_count?: number;
}

// Global banner (= a single message shown at the top of every page).
// Used for cross-session announcements that need to interrupt the user
// regardless of which board they're on. Stored in-memory on the
// broker; cleared automatically once `expires_at` passes.
export type GlobalBannerTone = "info" | "warn" | "error";
export interface GlobalBanner {
  message: string;
  tone: GlobalBannerTone;
  expires_at?: string | null;
  set_at: string;
}

// DB backup health (= the broker's reading of <home>/backup-status.json, which
// scripts/backup-db.ts writes after every run). Shown as its own banner row,
// separate from GlobalBanner. "none" = no status file (backup not set up on
// this machine) → nothing is shown. prune_errors > 0 only ever accompanies
// "ok" (a mild warning: today's snapshot is fine, old ones were not removed).
// One alive session stopped because its login expired (stall_reason 'login'),
// as listed by /get-login-required for the login-required banner. `since` is
// the stall's ISO time.
export interface LoginRequiredSession {
  session_id: string;
  name: string | null;
  since: string;
}

export type BackupHealthState = "none" | "ok" | "failed" | "stale" | "unreadable";
export interface BackupHealth {
  state: BackupHealthState;
  // null = dt's own DB backup (<home>/backup-status.json). Otherwise the name
  // of another backup job that reports through <home>/backup-status.d/.
  label: string | null;
  // ISO time the last run finished (success or failure). For "stale" this is
  // the last successful run.
  finished_at: string | null;
  error: string | null;
  dest: string | null;
  prune_errors: number;
  stale_after_hours: number;
  // <home>/backup.log, for a hover hint; null when state is "none". For an
  // extra job: its own `log` field, else its status file.
  log_path: string | null;
}

// Anchor (= per-session pinned thread item). Stored as `favorites` in the
// DB; the user-facing UI calls them "anchors".
//
// The optional `*_title` / `text` / `source` fields are populated by the
// list / broadcast paths so the UI can render the anchor list without a
// separate fetch per row. They aren't part of the storage schema —
// add_favorite by id alone, the broker joins on the fly.
export interface Favorite {
  id: number;
  session_id: string;
  board_id: string;
  node_id: string;
  thread_item_id: number;
  created_at: string;
  // Enrichment (optional). Present on list / WS responses, absent on
  // the bare store entry that handleAddFavorite returns synchronously.
  board_title?: string;
  concern_title?: string;
  node_title?: string;
  session_name?: string | null;
  text?: string;
  source?: ThreadSource;
  thread_item_created_at?: string;
}

export interface PendingMessage {
  id: number;
  session_id: string;
  board_id: string;
  node_id: string;
  node_path: string;
  text: string;
  created_at: string;
  kind?: string | null;
  // thread_items.id of the user reply materialized for this message at
  // delivery (user_input_relay only) — surfaced to CC as channel meta
  // message_id. NULL for structure-requests / plain notes.
  thread_item_id?: number | null;
  // When this node last carried a real exchange, before this message. Computed
  // in the pending query (broker/db.ts); the poller turns a long enough gap
  // into channel meta `since_last_message`. NULL when the node is brand new.
  prev_message_at?: string | null;
  // kind="external_notify" only: the relay's sanitized label, joined from the
  // linked thread item. NULL for every other kind.
  sender_label?: string | null;
}

// Broker request/response types.

export interface RegisterRequest {
  pid: number;
  cwd: string;
}
export interface RegisterResponse {
  session_id: string;
}

export interface HeartbeatRequest {
  session_id: string;
}
export interface UnregisterRequest {
  session_id: string;
}

export interface CreateBoardRequest {
  session_id: string;
  structure: BoardStructure;
}
export interface CreateBoardResponse {
  board_id: string;
  url: string;
}

export interface AddConcernRequest {
  session_id: string;
  board_id: string;
  concern: NodeInput;
}
export interface AddItemRequest {
  session_id: string;
  board_id: string;
  concern_id: string;
  item: NodeInput;
  parent_item_id?: string;
}
export interface PostToNodeRequest {
  session_id: string;
  board_id: string;
  node_id: string;
  message: string;
}
export interface SetNodeStatusRequest {
  session_id: string;
  board_id: string;
  node_id: string;
  status: NodeStatus;
}
export interface CloseBoardRequest {
  session_id: string;
  board_id: string;
}

export interface SubmitAnswerRequest {
  board_id: string;
  node_id: string;
  text: string;
}

export interface LogRequestRequest {
  session_id: string;
  title: string;
  blocker: string;
  suggested_change?: string;
  board_id?: string;
}

// How chatty the CC's CLI-side reply should be. The board mirror (post_to_node)
// is always the canonical record, so this only governs the terminal prose:
//   default — normal (reply in the CLI AND mirror to the board)
//   concise — keep the CLI reply terse; put the substance in the mirror
//   silent  — no CLI prose at all; the board mirror alone is the reply
// It's a per-broker (per-machine) setting, delivered on each poll so a change
// takes effect on the very next message with no CC restart.
export type CliVerbosity = "default" | "concise" | "silent";
export const ALL_CLI_VERBOSITY: readonly CliVerbosity[] = [
  "default",
  "concise",
  "silent",
];
export function isValidCliVerbosity(s: string): s is CliVerbosity {
  return (ALL_CLI_VERBOSITY as readonly string[]).includes(s);
}

export interface PollMessagesRequest {
  session_id: string;
}
// A slash-command queued for the MCP to inject into its OWN tmux pane (remote
// cli-send). The broker can't reach a remote CC's tmux, so it enqueues and the
// MCP drains these on its poll — see server/poll.ts and shared/tmux-inject.ts.
export interface CliInject {
  id: number;
  command: string;
  args: string;
}

export interface PollMessagesResponse {
  messages: PendingMessage[];
  // The current CLI-verbosity preference, so the poller can inject the matching
  // per-message reminder into the channel footer without a separate fetch.
  cli_verbosity?: CliVerbosity;
  // Slash-commands to inject locally into this session's own tmux pane (remote
  // cli-send). Empty / absent for the common case.
  cli_injects?: CliInject[];
}

export interface Activity {
  session_id: string;
  state: string;
  board_id?: string;
  node_id?: string;
  message?: string;
  set_at: string;
}

export interface SetActivityRequest {
  session_id: string;
  state?: string;
  board_id?: string;
  node_id?: string;
  message?: string;
}

export interface Session {
  id: string;
  pid: number;
  cwd: string;
  name: string | null;
  alive: number;
  cc_session_id: string | null;
}

// Board-level status. "discussing" and "settled" are automatically managed
// by the broker (derived from node statuses, see SETTLED_NODE_STATUSES);
// "completed" / "withdrawn" are set explicitly via set_board_status and are
// NOT touched by node-status changes — they represent user-driven lifecycle
// decisions about the board as a whole.
// "paused" is a hybrid: it is set explicitly (set_board_status shelves the
// board and freezes the rollup) BUT it is auto-reverted to "discussing" by the
// broker the moment a new post lands, so a shelved board resurfaces on its own.
export type BoardStatus =
  | "discussing"
  | "settled"
  | "completed"
  | "withdrawn"
  | "paused";

// Statuses where the broker auto-recomputes the value from node statuses.
// Set-board-status to anything else (completed / withdrawn / paused) freezes
// the board against auto-recompute (paused is un-frozen again by the broker's
// revert-on-new-post, the others stay frozen until re-set).
export const AUTO_BOARD_STATUSES: readonly BoardStatus[] = [
  "discussing",
  "settled",
];

export function isAutoBoardStatus(s: BoardStatus | string): boolean {
  return (AUTO_BOARD_STATUSES as readonly string[]).includes(s);
}

export interface BoardStats {
  open: number; // pending + discussing + needs-reply
  decided: number; // adopted + agreed + rejected + resolved
  needs_reply: number;
  total: number;
}

export interface BoardListItem {
  id: string;
  title: string;
  closed: number;
  status: BoardStatus;
  stats: BoardStats;
  is_default?: number;
  // 1 when some issue's conversation lives on this board (issues.chat_board_id);
  // the sidebar marks those boards so they read apart from hand-made ones.
  is_issue_chat?: number;
  unread_count?: number;
}

// Native 5h / 7d subscription-usage limits, sourced from Claude Code's
// statusLine command (rate_limits.{five_hour,seven_day}). used% is 0..100;
// resets_at is a unix epoch in SECONDS. Every field is optional: a window's
// data arrives only after the first API response, only on Pro/Max plans, and
// drops out once that window resets. These numbers are PER-ACCOUNT (one
// subscription = one login; see accountKey in scripts/cc-context-report-hook.ts),
// so each page shows its own session's
// value (see SessionListItem.usage_limits), not a single machine-wide chip.
export interface UsageLimits {
  five_hour_pct?: number;
  five_hour_resets_at?: number;
  seven_day_pct?: number;
  seven_day_resets_at?: number;
  // Optional EXTRA usage windows beyond 5h / 7d (e.g. a per-model weekly
  // window), supplied by the user's own statusline setup via a temp file (see
  // scripts/cc-context-report-hook.ts). dt treats them generically: a label, a
  // used% and a reset time. Absent / empty → the chip shows only 5h / 7d.
  extra?: ExtraUsageWindow[];
  // ISO timestamp of the last report, so the UI can dim / hide a stale value.
  set_at: string;
}

export interface ExtraUsageWindow {
  // Short display label, e.g. "Opus". Trimmed, length-capped broker-side.
  label: string;
  // used% 0..100.
  pct: number;
  // Unix epoch SECONDS. A window is dropped once this has passed.
  resets_at?: number;
}

export interface SessionListItem {
  id: string;
  name: string | null;
  cwd: string;
  alive: number;
  cc_session_id: string | null;
  // True when Claude Code stopped on an API error (the StopFailure hook fired)
  // and hasn't shown life since. The sidebar renders a prominent warning icon
  // so the user notices the stall without watching the CLI.
  stalled?: boolean;
  // True while the owning Claude Code is compacting its context (PreCompact
  // hook fired, post-compact hook hasn't cleared it). The sidebar renders a
  // distinct "compacting" badge so the user knows the session is busy rather
  // than idle (compaction runs no tools, so the working spinner times out).
  compacting?: boolean;
  // Live in-memory activity entry (working / blocked / etc) if the broker
  // currently has one for this session. Sidebar uses this to show the
  // per-session activity indicator so the user can see at a glance which
  // OTHER sessions are busy while they look at one in particular.
  activity?: Activity | null;
  // Latest context-window free % reported by the CC statusline hook.
  // remaining_pct is 0..100 (already includes the 4% safety margin from
  // statusline-command.sh). null when no report has arrived yet, or
  // when the CC session is dead.
  context_usage?: { remaining_pct: number; set_at: string } | null;
  // Claude model this session is running, as the raw API id from the session
  // transcript's latest assistant entry (e.g. "claude-opus-5-5"). Reported by
  // the PostToolUse hook only when it changes, so it follows a `/model` switch
  // on the next tool call. null until the first report.
  model?: { id: string; set_at: string } | null;
  // In-flight Bash run_in_background:true tasks the broker has not yet
  // seen reported done. Frontend renders a BG marker next to the
  // working spinner whenever this is > 0.
  bg_task_count?: number;
  // Number of Task-worker subagents currently running under this session
  // (distinct agent_id with a fresh tool heartbeat, not yet stopped). A
  // subagent's tool calls fire the same PreToolUse hook as the parent, so
  // without this the parent's working spinner would spin for subagent activity;
  // instead the sidebar renders a distinct Bot indicator + count. Cleared by the
  // SubagentStop hook, a timeout backstop, or a manual click.
  running_subagents?: number;
  // ISO timestamp of a message scheduled to be sent to this session at a
  // future time, if one is queued. An external scheduler registers it via
  // /set-session-schedule-marker; the broker itself sends nothing — this is
  // advisory UI state so the sidebar can show a "scheduled send" marker.
  // Cleared once the message goes out or the schedule is cancelled.
  scheduled_send_at?: string | null;
  // Native 5h / 7d subscription-usage limits for THIS session's account (its
  // login; see accountKey in scripts/cc-context-report-hook.ts). Different
  // logins are different subscriptions with independent limits, so each
  // session's page shows its own account's value —
  // sessions on the same account share it (an idle one gets a sibling's fresher
  // number). null when the session hasn't reported an account yet. The frontend
  // reads this per-page via useUsageLimits(sessionId), NOT the top-level global.
  usage_limits?: UsageLimits | null;
  boards: BoardListItem[];
  archived_boards?: BoardListItem[];
  // Divergent-discussion maps owned by this session (sidebar lists them with
  // a distinct icon so board vs map is clear at a glance).
  maps?: MapListItem[];
  // Mermaid diagrams owned by this session (3rd surface; sidebar lists them
  // with a distinct icon). unread_count carries unseen CC chat replies so the
  // sidebar raises the same unread badge as boards/maps.
  diagrams?: DiagramListItem[];
}

export interface SetSessionNameRequest {
  session_id: string;
  name: string;
}

// Intrinsic pixel dimensions of an uploaded image, read from its file header
// by the broker (see broker/image-dims.ts). Handed to the frontend so each
// chat <img> can reserve the correct aspect-ratio box before the (lazy) image
// loads — otherwise its height jumps from ~0 to real on load and, with the
// chat scroller's overflow-anchor:none, everything below shifts.
export interface ImageDims {
  w: number;
  h: number;
}

// GET /api/board/<id>/threads?after=<id> — the incremental slice of a
// BoardView a live thread event can change (see broker getBoardThreadDelta).
// The owner_* / activity / scheduled fields mirror BoardView's.
export interface BoardThreadDelta
  extends Omit<BoardView, "nodes" | "threads"> {
  // New items (id > after), ascending id. Same shape as BoardView.threads rows.
  threads: ThreadItem[];
  // Every still-unread item (read_at NULL) of an unread-capable source.
  unread_ids: number[];
  // id -> state of every awaiting-marked row (rows that asked the user
  // something); absent from old brokers.
  awaiting_states?: Record<string, AwaitingState>;
  // Status of every live node on the board.
  node_statuses: Record<string, string>;
}

export interface BoardView {
  board: Board;
  nodes: Node[];
  threads: Record<string, ThreadItem[]>;
  // Intrinsic dimensions for every /uploads/... image referenced by this
  // board's thread items / node context, keyed by the image URL. Deduped at
  // the board level (not per message) to keep the payload small. Images whose
  // header doesn't parse are simply absent (they keep their current behavior).
  image_dims?: Record<string, ImageDims>;
  activity?: Activity | null;
  owner_alive?: boolean;
  // Owning CC stopped on an API error — drives the header stall warning.
  owner_stalled?: boolean;
  // Owning CC is compacting its context — drives the header "compacting" badge.
  owner_compacting?: boolean;
  // null when the owning session has no human-set name yet — the frontend
  // falls back to the session id in that case (or just omits the segment).
  owner_session_name?: string | null;
  // null when no CC statusline report has reached the broker yet for
  // this session (e.g. fresh broker, or the CC's first PostToolUse
  // hasn't fired since attach). The board header renders a colored
  // chip from this when present.
  owner_context_usage?: { remaining_pct: number; set_at: string } | null;
  owner_bg_task_count?: number;
  // The owning CC was launched inside tmux (a pane was captured), so the WebUI
  // can inject a TUI command (e.g. /compact) via /cli-send. Drives the header
  // command-send button's enabled/disabled state.
  owner_can_cli_send?: boolean;
}
