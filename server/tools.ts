// MCP tool definitions and the call-tool dispatcher.
//
// Each tool is a thin wrapper that:
//   1. Validates session is registered (ensureSession).
//   2. Forwards args to a broker HTTP endpoint via brokerFetch.
//   3. Wraps the response into the MCP textResult shape Claude Code expects.
//
// Definitions and handlers live in the same file because they're 1:1
// coupled — the schema describes what the args look like, and the handler
// just unpacks them and POSTs to the broker.

import { ALL_NODE_STATUSES } from "../shared/types.ts";
import type { CreateBoardResponse } from "../shared/types.ts";
import { brokerFetch, fetchImage } from "./broker-client.ts";
import { ONBOARD_GUIDE } from "./onboard-guide.ts";
import { ensureSession, getSessionId } from "./state.ts";

// Node statuses an agent may set: every status except needs-reply, which is
// derived from awaiting marks (broker/awaiting.ts). Derived from the shared
// taxonomy so a new status reaches every tool's enum at once.
const AGENT_SETTABLE_STATUSES = ALL_NODE_STATUSES.filter(
  (s) => s !== "needs-reply",
);

// "Awaiting the user's answer" inputs, shared by every tool that posts a CC
// message (post_to_node, post_to_map_node, post_to_issue, post_diagram_chat).
// Defined once so the four can't drift. See broker/awaiting.ts.
const AWAITING_PROPS = {
  awaits_reply: {
    type: "boolean" as const,
    description:
      "REQUIRED. true when this message asks the user something or needs their decision (it is shown as awaiting their answer, listed in their awaiting list, and its node shows needs-reply until resolved); false for a report that needs nothing from them. Decide every time — this is how the user finds what is waiting on them across many threads.",
  },
  resolves: {
    type: "array" as const,
    items: { type: "integer" as const },
    description:
      "message_ids of YOUR earlier messages (awaits_reply=true) that this post settles: their question was answered (here or on another node), or you are re-asking it in this message. They stop being listed as awaiting. Omit when none.",
  },
};

const AWAITS_REPLY_GUIDE =
  "awaits_reply is required on every post (your loaded tool schema may predate it — pass it anyway). " +
  "awaits_reply=true ONLY when this message asks the user a question or needs their decision before you can go on; it is then listed in their awaiting list and its node shows needs-reply until you resolve it. " +
  "awaits_reply=false for reports, progress, and optional offers (\"tell me if you want X\") — most posts. " +
  "When a later post settles an earlier awaiting message (answered, or re-asked in a new message), pass resolves=[that message_id]. " +
  "needs-reply is never set by hand (status=needs-reply is refused): it follows from awaits_reply=true.";

// The MCP-side requirement (the broker accepts a missing awaits_reply so old
// internal callers keep working; agents must always choose).
function awaitingArgs(
  a: { awaits_reply?: unknown; resolves?: unknown },
): { awaits_reply: boolean; resolves?: unknown } | { error: string } {
  if (typeof a.awaits_reply !== "boolean") {
    // This text is often the ONLY place an agent learns the rule: Claude Code
    // keeps serving the tool schema it loaded first (observed 2026-12-15 —
    // ToolSearch after /reload-plugins still returned the old post_to_node
    // without awaits_reply), so the guidance must travel in the error itself.
    return {
      error: AWAITS_REPLY_GUIDE,
    };
  }
  return { awaits_reply: a.awaits_reply, resolves: a.resolves };
}

export const TOOLS = [
  {
    name: "onboard",
    description:
      "Read this FIRST before doing any discussion-tree work — the full guide to boards, issues, maps, diagrams, and channel messages, plus how to work well here. The delivered server instructions are only a bootstrap (the client truncates them), so this tool returns the real manual. No arguments; call it once per session and read what it returns before creating anything or replying to a channel message.",
    inputSchema: {
      type: "object" as const,
      properties: {},
    },
  },
  {
    name: "create_board",
    description:
      "Create a discussion board with concerns and items as a JSON tree. Returns the URL to share with the user. BE PROACTIVE: when 2+ distinct decision points / design choices / open questions arise in one exchange, default to OFFERING a structured board (with proposed concerns/items) rather than burying parallel discussions in a single CLI thread — and when the user has clearly opted into using dt for the current work, just CREATE it and share the URL without a 'shall I?' round-trip. Boards are cheap and reversible (close_board), so an unused one costs far less than serial CLI discussion; the WAITING RULE's caution about heavy changes does NOT apply to board creation. STRUCTURE RULE (critical): a CONCERN is a category header with NO reply thread — the user cannot answer it. Every question / option / decision you want a reply on MUST be an ITEM under a concern (items are the only nodes with a reply thread). Never write the discussion into a concern and leave it without items — the user would see a header with nothing to answer. Every concern needs at least one item. TITLE STYLE: short titles (<40 chars), one consistent grammar across siblings, no redundant board/concern prefix on child items — see NODE / CONCERN TITLE FORMATTING in the onboard guide.",
    inputSchema: {
      type: "object" as const,
      properties: {
        structure: {
          type: "object" as const,
          description:
            "Board structure with top-level title and concerns array. Each concern holds items — the repliable discussion units. The tree is exactly 2 levels (concern -> items); items do NOT nest further.",
          properties: {
            title: {
              type: "string" as const,
              description: "Board title (overall topic of discussion)",
            },
            concerns: {
              type: "array" as const,
              description: "Top-level concern nodes = category headers (NOT repliable; they only group the items)",
              items: {
                type: "object" as const,
                properties: {
                  id: { type: "string" as const, description: "Optional stable ID" },
                  title: { type: "string" as const },
                  context: { type: "string" as const, description: "Optional SHORT scope note for the category — never the discussion itself (that goes in the items)" },
                  items: {
                    type: "array" as const,
                    description: "Discussion items hanging below this concern — the repliable units. Every concern needs at least one.",
                  },
                },
                required: ["title"],
              },
            },
          },
          required: ["title", "concerns"],
        },
      },
      required: ["structure"],
    },
  },
  {
    name: "add_concern",
    description:
      "Add a top-level concern (a CATEGORY HEADER — not repliable) to an existing board, together with its items. A concern only groups items; the user can only reply on ITEMS, so always give the concern at least one item (put every question / decision in an item, never in the concern itself). NOTE: the default conversation board (the auto-created 'Conversation' board, one per cc_session_id) has a FIXED structure of one concern + one item; add_concern / add_item / move_node / reorder_node / delete_node all REJECT it. If a user message on the default board needs structured option-evaluation, create_board a NEW board for it instead of trying to grow the default board. TITLE STYLE: short (<40 chars), no redundant board/concern prefix, match sibling grammar — see NODE / CONCERN TITLE FORMATTING in the onboard guide.",
    inputSchema: {
      type: "object" as const,
      properties: {
        board_id: { type: "string" as const },
        concern: {
          type: "object" as const,
          properties: {
            id: { type: "string" as const },
            title: { type: "string" as const },
            context: { type: "string" as const },
            items: { type: "array" as const },
          },
          required: ["title"],
        },
      },
      required: ["board_id", "concern"],
    },
  },
  {
    name: "add_item",
    description:
      "Add a DISCUSSION item under a concern. Boards are intentionally 2-level (concern → items) — sub-items are not supported. If a topic feels like it needs a sub-item, either split it into its own concern or restructure with update_node / move_node. NOT FOR CHECKLISTS: if you're making a checklist / task list / to-do (lines you'll check off), do NOT add a concern full of items as fake checkboxes — add ONE node and mark_checklist_node it, then add lines via record_decision. NOTE: the default conversation board has a FIXED structure of one concern + one item; add_item rejects it (along with add_concern / move_node / reorder_node / delete_node). For structured option-evaluation derived from a default-board conversation, create_board a NEW board instead of growing the default board. TITLE STYLE: short (<40 chars), drop board/concern prefix, match sibling grammar — see NODE / CONCERN TITLE FORMATTING in the onboard guide.",
    inputSchema: {
      type: "object" as const,
      properties: {
        board_id: { type: "string" as const },
        concern_id: {
          type: "string" as const,
          description: "ID of the parent concern.",
        },
        item: {
          type: "object" as const,
          properties: {
            id: { type: "string" as const },
            title: { type: "string" as const },
            context: { type: "string" as const },
          },
          required: ["title"],
        },
      },
      required: ["board_id", "concern_id", "item"],
    },
  },
  {
    name: "post_to_node",
    description:
      "Post your reply to a node's UI thread AND set the node's status in one call. node_id MUST point to an ITEM — the broker REJECTS a post targeting a concern (concerns are category headers with no thread; the post would be stranded). To post under a concern, pick one of its items or add one with add_item. The status parameter is REQUIRED — it represents where this node stands AFTER your post, forcing you to make the status decision explicit each time you respond. Use 'discussing' for ongoing back-and-forth without a decision yet; 'adopted' / 'rejected' / 'agreed' / 'resolved' to mark a decision; 'working' while you work on this node (set it when you start, and choose the next status yourself on a later post — the user posting does not clear it). 'needs-reply' is NOT set by hand: pass awaits_reply=true on a message that asks the user something and the node shows needs-reply until that message is resolved (resolves=[…] on a later post). The broker inserts the message first, then logs the status transition (if changed), so the timeline reads naturally: message → status change. ISSUE IDS: an issue id written in a backtick code span (iss_...) becomes a clickable link in the UI that opens that issue — so whenever a message is about a specific issue (filing it, changing its state, discussing it) write the id as a code span, not the title alone, and keep its exact form; reformatting breaks the link. IMAGES YOU RECEIVE: when the relayed message text contains a line like \"[image] /Users/.../uploads/<board>/img_xxx.png\", use the Read tool on that path BEFORE you reply (Read handles PNG/JPG natively) — the image is part of the user's answer, so don't reply without looking at it.",
    inputSchema: {
      type: "object" as const,
      properties: {
        board_id: { type: "string" as const },
        node_id: { type: "string" as const },
        message: { type: "string" as const },
        status: {
          type: "string" as const,
          enum: [...AGENT_SETTABLE_STATUSES],
          description:
            "Status the node should be in AFTER this post. 'discussing' if ongoing without decision; 'adopted'/'rejected'/'agreed'/'resolved' for decisions. (needs-reply follows from awaits_reply.)",
        },
        issue_ids: {
          type: "array" as const,
          items: { type: "string" as const },
          description:
            "Issues this message belongs to (from list_issues). REQUIRED — pass [] when it genuinely belongs to none, but decide rather than defaulting: this is what makes an issue's conversation readable as one timeline across boards. A message covering two issues gets both ids.",
        },
        ...AWAITING_PROPS,
      },
      required: ["board_id", "node_id", "message", "status", "issue_ids", "awaits_reply"],
    },
  },
  {
    name: "update_node",
    description:
      "Update title / context / kind of an existing node. Use for typo fixes, evolving descriptions, or converting concern↔item when the structure was misjudged at creation. At least one of title / context / kind must be provided. The UI broadcasts a structure-update so clients refetch. Does NOT modify thread messages or status — for those use post_to_node / set_node_status. TITLE STYLE on rename: check sibling titles and match their grammar — see NODE / CONCERN TITLE FORMATTING in the onboard guide.",
    inputSchema: {
      type: "object" as const,
      properties: {
        board_id: { type: "string" as const },
        node_id: { type: "string" as const },
        title: {
          type: "string" as const,
          description: "New title (optional — pass only if changing)",
        },
        context: {
          type: "string" as const,
          description: "New context/description (optional — pass only if changing). Markdown is supported.",
        },
        kind: {
          type: "string" as const,
          enum: ["concern", "item"],
          description: "Convert concern↔item. Optional — only pass if changing the node's kind.",
        },
      },
      required: ["board_id", "node_id"],
    },
  },
  {
    name: "delete_node",
    description:
      "Soft-delete a node (and its descendants) — sets a deleted_at timestamp, hiding the subtree from the UI but preserving thread history. Use when a node became obsolete (e.g. an option was rejected and the user no longer wants to see it) or the structure was misjudged. Conversation in the deleted nodes can still be recovered via SQL by clearing deleted_at. Prefer this over leaving a long-rejected node visible.",
    inputSchema: {
      type: "object" as const,
      properties: {
        board_id: { type: "string" as const },
        node_id: { type: "string" as const },
      },
      required: ["board_id", "node_id"],
    },
  },
  {
    name: "move_node",
    description:
      "Reparent a node within the same board. Pass `new_parent_id` to attach under a different parent, or omit / pass null to make the node a top-level concern. Cycle prevention: cannot move a node under itself or its own descendants. The node keeps its kind / title / status / thread; only its parent_id and position change (it's appended at the end of the new sibling group). Use when the structure was misjudged and a sub-topic actually belongs elsewhere.",
    inputSchema: {
      type: "object" as const,
      properties: {
        board_id: { type: "string" as const },
        node_id: { type: "string" as const },
        new_parent_id: {
          type: ["string", "null"] as any,
          description: "Target parent node id. Pass null or omit to make this node a top-level concern.",
        },
      },
      required: ["board_id", "node_id"],
    },
  },
  {
    name: "reorder_node",
    description:
      "Change a node's order within its current sibling group. `new_position` is 0-based and clamped to the valid range. Use to bring an important option to the front, or to reorder concerns by priority. Only affects siblings under the same parent — for moving across parents use move_node.",
    inputSchema: {
      type: "object" as const,
      properties: {
        board_id: { type: "string" as const },
        node_id: { type: "string" as const },
        new_position: {
          type: "integer" as const,
          minimum: 0,
        },
      },
      required: ["board_id", "node_id", "new_position"],
    },
  },
  {
    name: "set_node_status",
    description:
      "Update a node's status. Status is an ITEM-level concept: mark items when their decision lands. CONCERNS (category headers) do NOT carry a meaningful status — concern.status is FROZEN at 'pending' and set_node_status on a concern node is REJECTED, so don't try to mutate it; the board's discussing/settled rollup looks only at item statuses. Status values capture different stages depending on the board's goal (option-decision board / Q&A board / agreement-building / etc): 'pending' (not started), 'discussing' (in progress), 'resolved' (handled, generic done), 'agreed' (consensus reached on this point), 'adopted' (this option was chosen as THE alternative), 'rejected' (this option was NOT chosen / dismissed; node greyed out in UI), 'done' (TODO-style completion — useful for feature-tracker boards where each item is a deliverable), 'working' (you are working on this node right now — set it when you start; only you change it again). 'needs-reply' is not set here: it follows from a message posted with awaits_reply=true, and a node holding such an open message refuses other statuses until it is resolved.",
    inputSchema: {
      type: "object" as const,
      properties: {
        board_id: { type: "string" as const },
        node_id: { type: "string" as const },
        status: {
          type: "string" as const,
          enum: [...AGENT_SETTABLE_STATUSES],
        },
      },
      required: ["board_id", "node_id", "status"],
    },
  },
  {
    name: "set_session_name",
    description:
      "Set a human-readable name for the current Claude Code session, visible in the UI sidebar so the user can distinguish multiple parallel CC sessions. Call this once near the start of a session, ideally with a short topic name (e.g. discussion-tree development / wyndoc API design / etc). Without this the sidebar shows the session by its broker id, which is opaque.",
    inputSchema: {
      type: "object" as const,
      properties: {
        name: {
          type: "string" as const,
          description:
            "A short human-readable name for this session (1 to 5 words is ideal). Shown next to the list of this session's boards in the sidebar.",
        },
      },
      required: ["name"],
    },
  },
  {
    name: "attach_cc_session",
    description:
      "FALLBACK ONLY — the MCP server normally attaches itself automatically (via SessionStart hook hint + startup retries + heartbeat self-healing). Call this tool ONLY after the server channel-notifies you that automatic attach failed and explicitly asks you to attach manually. Passing the cc_session_id (UUID, visible in the channel notification or your SessionStart hook context) binds the broker session and reclaims boards / pending messages from prior dead MCP sessions with the same cc_session_id.",
    inputSchema: {
      type: "object" as const,
      properties: {
        cc_session_id: {
          type: "string" as const,
          description:
            "Your Claude Code session_id (UUID format, e.g. 6ed58d45-25d4-49d6-a0d3-cacef73bdf44) from the SessionStart hook context",
        },
      },
      required: ["cc_session_id"],
    },
  },
  {
    name: "attach_to_board",
    description:
      "Take over a board's ownership for the current Claude Code session. Use this when a previous CC session created the board and you want this current session to receive the user's submitted answers (channel push). Auto-attach by cwd-match also happens at register time, so you usually don't need to call this explicitly — but you can if the cwd-match heuristic missed.",
    inputSchema: {
      type: "object" as const,
      properties: {
        board_id: { type: "string" as const },
      },
      required: ["board_id"],
    },
  },
  {
    name: "set_board_status",
    description:
      "Set the BOARD-level status. Two of the five values are AUTO-managed by the broker (recomputed from item-node statuses on every mutation) and should not normally be set by hand: 'discussing' (some item nodes still in-progress) and 'settled' (every item node landed in a settled status — adopted / agreed / rejected / resolved / done). The remaining three are EXPLICIT lifecycle decisions you declare by hand: 'completed' (purpose fulfilled / work done, even if some nodes remain in pending because the work proceeded outside the board), 'withdrawn' (proposal abandoned / no longer pursued), and 'paused' (temporarily on hold: hidden from the sidebar's active view to cut clutter, its status frozen so node changes don't flip it back, but it AUTO-RESURFACES to 'discussing' the moment any new post — yours or the user's — lands on it). 'completed' and 'withdrawn' the broker leaves alone once set; 'paused' snoozes a board that's alive but not currently active and un-shelves itself on the next post. Use this tool to declare completed / withdrawn / paused; let the broker handle discussing ↔ settled on its own. Legacy value 'active' is accepted and normalized to 'discussing' for backwards compatibility.",
    inputSchema: {
      type: "object" as const,
      properties: {
        board_id: { type: "string" as const },
        status: {
          type: "string" as const,
          enum: [
            "discussing",
            "settled",
            "completed",
            "withdrawn",
            "paused",
            "active",
          ],
        },
      },
      required: ["board_id", "status"],
    },
  },
  {
    name: "close_board",
    description:
      "Mark a board as closed when discussion is complete. Does not delete it.",
    inputSchema: {
      type: "object" as const,
      properties: {
        board_id: { type: "string" as const },
      },
      required: ["board_id"],
    },
  },
  {
    name: "set_activity",
    description:
      "Mark a 'blocked' state — you are waiting on the user's explicit OK before a heavy change. Set BEFORE asking, clear (empty state) right after the OK lands. Generic 'CC is working' badge is auto-emitted by a PreToolUse hook on every tool call, so do NOT use this tool for posting/editing/running/thinking states — only for waits.",
    inputSchema: {
      type: "object" as const,
      properties: {
        state: {
          type: "string" as const,
          description:
            "Activity type. Practically only 'blocked' is intended — waiting on user OK before a heavy change. Omit / pass empty to clear once the wait ends. Generic 'working' state is set automatically by the PreToolUse hook; you do not need to set it here.",
        },
        board_id: {
          type: "string" as const,
          description:
            "Board the activity is bound to. Required when node_id is set.",
        },
        node_id: {
          type: "string" as const,
          description:
            "Node within the board the activity is bound to. When set, the badge appears on that specific node card. When omitted, the badge appears in the global header (for cross-cutting work not tied to a single node).",
        },
        message: {
          type: "string" as const,
          description:
            "Brief human-readable description of what you are doing, e.g., 'editing frontend.tsx', 'awaiting OK before broker restart'. Shown next to the blink.",
        },
      },
      required: [],
    },
  },
  {
    name: "list_boards",
    description:
      "List boards visible to this Claude Code session. Use this when the user references a past discussion ('what did we decide about X?', 'check the previous board') or when you need to recall an earlier decision without re-asking. Returns a lightweight summary per board (id, title, status, concern/item counts, last activity, owning session name) — NOT the full thread; follow up with get_board to load the actual content of a specific board. Default scope is this_session (only boards owned by your own CC session); pass scope='all' to also see boards owned by OTHER alive CC sessions on this machine — useful when collaborating across parallel CC sessions, but more expensive in context.",
    inputSchema: {
      type: "object" as const,
      properties: {
        scope: {
          type: "string" as const,
          enum: ["this_session", "all"],
          description:
            "Default 'this_session'. Use 'all' to include alive sibling sessions.",
        },
      },
    },
  },
  {
    name: "get_board",
    description:
      "Load a single board's full structure (concerns + items) and recent thread for each node. Use this AFTER list_boards or search_boards to pull a specific past discussion back into context. By default each node's thread is truncated to the most recent 20 items (older content tends to be summarized in later posts anyway, and full threads can be huge). Pass max_items_per_node=-1 to retrieve everything, or node_ids=['x','y'] to scope the read to specific nodes (cheapest option when you only care about one decision's history). thread_truncated[node_id] in the response tells you the FULL count when truncation happened, so you can decide whether to re-load with -1.",
    inputSchema: {
      type: "object" as const,
      properties: {
        board_id: { type: "string" as const },
        max_items_per_node: {
          type: "number" as const,
          description:
            "Default 20 (most recent items per node). Pass -1 for no limit.",
        },
        node_ids: {
          type: "array" as const,
          items: { type: "string" as const },
          description:
            "Restrict the thread payload to these nodes only (the structure list still includes every node). Useful when only one decision is relevant.",
        },
      },
      required: ["board_id"],
    },
  },
  {
    name: "search_boards",
    description:
      "Full-text-style search across boards visible to this Claude Code session. Matches board titles, node titles + context (markdown), and thread message bodies. Returns up to ~25 matches with snippets and the location (board_id / node_id / thread_item_id). Use this when the user asks about a past discussion but you don't know which board it lives on, or when looking for any past mention of a topic. Default scope is this_session; pass scope='all' to include sibling sessions' boards.",
    inputSchema: {
      type: "object" as const,
      properties: {
        query: { type: "string" as const },
        scope: {
          type: "string" as const,
          enum: ["this_session", "all"],
        },
        limit: {
          type: "number" as const,
          description: "Max matches (default 25, capped at 100).",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "reset_unanswered_posts",
    description:
      "Clear THIS session's entire unanswered-node set at once. The Stop hook tracks PER-NODE which user submissions you haven't replied to; a post_to_node carrying a real message clears only the node it targets (a status-only post clears nothing). Use this to yield when you've handled the outstanding submissions some OTHER way — you replied on a different node, or the user told you not to mirror this turn. No arguments — it always targets the current session.",
    inputSchema: {
      type: "object" as const,
      properties: {},
    },
  },
  {
    name: "report_bg_task_done",
    description:
      "Optional fast-path to clear a background Bash task's BG marker immediately rather than waiting for the Stop hook (which auto-clears completed tasks from the transcript at every turn end). When you see a `<task-notification>` with `<status>completed</status>`, pass its `<tool-use-id>` (the `toolu_…` value — NOT the short `<task-id>`). The broker registered each BG task under that tool_use_id, so the short task-id will not match. Bundling several ids in one call is fine. Forgetting is no longer fatal — the Stop hook is the safety net.",
    inputSchema: {
      type: "object" as const,
      properties: {
        task_ids: {
          type: "array" as const,
          items: { type: "string" as const },
          description:
            "The `<tool-use-id>` (toolu_…) values from completed `<task-notification>` blocks — NOT the short `<task-id>`. Pass them as-is; the broker matches by exact string against the tool_use_id it registered.",
        },
      },
      required: ["task_ids"],
    },
  },
  {
    name: "clear_bg_tasks",
    description:
      "Reset the background-task counter for your session to zero. Use this as a fallback when the BG marker in the UI shows a stale count — e.g. you missed some `<task-notification status=\"completed\">` messages so report_bg_task_done never cleared them, but you are now confident none of your background Bash tasks are still running. Unlike report_bg_task_done (which clears specific task-ids), this clears ALL of them at once. The user can also clear it themselves by clicking the BG marker chip in the UI.",
    inputSchema: {
      type: "object" as const,
      properties: {},
    },
  },
  {
    name: "request_improvement",
    description:
      "Submit a concrete friction point about discussion-tree-mcp itself to the user's review queue (REQUESTS.md). Use this when you wanted to express something the current tools/UI did not support — a missing node kind, an unsupported workflow, a rendering gap. The user reviews accumulated requests and decides which to implement. Be specific about the actual situation; do not speculate.",
    inputSchema: {
      type: "object" as const,
      properties: {
        title: {
          type: "string" as const,
          description: "Short summary of the friction (under ~80 chars)",
        },
        blocker: {
          type: "string" as const,
          description:
            "Concrete situation: what you were trying to do for the user, and what the current API/UI did not let you express",
        },
        suggested_change: {
          type: "string" as const,
          description: "Optional: what change would unblock you?",
        },
        board_id: {
          type: "string" as const,
          description: "Optional: board ID where the friction was encountered",
        },
      },
      required: ["title", "blocker"],
    },
  },
  {
    name: "record_decision",
    description:
      "Append a decision to a decision-checklist node as a new checklist item (status=pending). Use this whenever a node settles to a verdict (adopted / agreed / resolved / rejected): capture the decision as a short, verifiable acceptance-criterion-style line (\"X must hold. Context: …\") so the board accumulates an implementation checklist for later verification. The target node_id MUST be a node already flagged as a checklist node (is_checklist=1) — checklist nodes are NOT auto-created. Cite where the decision was made via `sources` (preferred): an array of lowest-level pointers, each {kind, id} where kind is board | node | message. A message id is a thread_items.id — get one from post_to_node's returned message_id (your own post) or a received channel message's meta.message_id (a human reply). For a node ref, board is optional — it is auto-resolved when the node id is unique across all boards, and only required (board:\"bd_…\") when that id exists on more than one board. (source_node_id is the legacy single-node shorthand, still accepted.)",
    inputSchema: {
      type: "object" as const,
      properties: {
        board_id: {
          type: "string" as const,
          description: "Board that contains the checklist node.",
        },
        node_id: {
          type: "string" as const,
          description: "The is_checklist node to append the decision to.",
        },
        summary: {
          type: "string" as const,
          description:
            "The decision as a verifiable acceptance-criterion line (2-3 sentences: what to check + why).",
        },
        sources: {
          type: "array" as const,
          description:
            "Where this decision was made: lowest-level references only. Each item is {kind, id} with kind = board | node | message (board=boards.id, node=nodes.id, message=thread_items.id). For node refs, board is optional (auto-resolved when the id is unique across boards; required only on collision).",
          items: {
            type: "object" as const,
            properties: {
              kind: { type: "string" as const },
              id: { type: "string" as const },
              board: { type: "string" as const },
            },
            required: ["kind", "id"],
          },
        },
        source_node_id: {
          type: "string" as const,
          description:
            "Legacy shorthand for sources=[{kind:'node', id}] — the node where this decision was made.",
        },
      },
      required: ["board_id", "node_id", "summary"],
    },
  },
  {
    name: "update_decision",
    description:
      "Update a checklist item: change its status, edit the summary, and/or set a drop reason. status is one of pending / in-progress / done / dropped. status=dropped REQUIRES a non-empty drop_reason (the broker rejects the call otherwise); moving off dropped clears the reason. The checklist UI is read-only, so this tool is the only way to change an item.",
    inputSchema: {
      type: "object" as const,
      properties: {
        item_id: {
          type: "number" as const,
          description: "The checklist item id to update.",
        },
        status: {
          type: "string" as const,
          description: "New status: pending | in-progress | done | dropped.",
        },
        summary: {
          type: "string" as const,
          description: "Optional: replacement summary text.",
        },
        drop_reason: {
          type: "string" as const,
          description:
            "Required when status=dropped: why the decision was abandoned.",
        },
      },
      required: ["item_id"],
    },
  },
  {
    name: "mark_checklist_node",
    description:
      "Flag an existing node as a CHECKLIST node (is_checklist=1) so record_decision can append items to it. THIS is how you make a checklist of ANY kind — settled decisions, task steps, work phases, a plain to-do — so do NOT hand-build a checklist as a concern with checkbox-styled item children; that isn't a real, trackable checklist. Checklist nodes are ordinary nodes (created with add_item) that you deliberately turn into a checklist — never auto-created. Place it leftmost under its concern by convention. Pass is_checklist=false to turn it back into a normal node.",
    inputSchema: {
      type: "object" as const,
      properties: {
        board_id: {
          type: "string" as const,
          description: "Board containing the node.",
        },
        node_id: {
          type: "string" as const,
          description: "The node to flag as a checklist node.",
        },
        is_checklist: {
          type: "boolean" as const,
          description: "Default true. Pass false to unflag.",
        },
      },
      required: ["board_id", "node_id"],
    },
  },

  // --- Maps (divergent-discussion mind-map) ---
  // A map is the DIVERGENCE-phase surface that precedes a board (the
  // convergence / decision phase). It's a general graph: nodes connect
  // 1-to-many / many-to-many or stay isolated, and relations are explicit
  // edges. YOU build the content (create nodes with title + context, draw
  // edges); the HUMAN owns layout (drag) + association (drawing edges) in the
  // UI. Their drags / edge-draws are SILENT (pull model) — re-read with
  // get_map before you act on structure. Only chat (general + per-node)
  // arrives over the channel (kind=map_chat).
  {
    name: "create_map",
    description:
      "Create a divergent-discussion MAP — a free-form graph for the exploration phase BEFORE a decision is structured into a board. Use when the user wants to think out loud across branching, not-yet-settled topics (the user usually asks; you can also offer one when a discussion is clearly diverging). Returns a URL. Maps are NOT auto-created. You grow the map by adding nodes / edges; the user arranges layout and draws links in the UI.",
    inputSchema: {
      type: "object" as const,
      properties: {
        title: { type: "string" as const, description: "Short map title." },
        nodes: {
          type: "array" as const,
          description:
            "Optional seed nodes. Each: { title, context?, kind?, parent? } — parent is another seed node's id to auto-draw a branch.",
          items: {
            type: "object" as const,
            properties: {
              id: { type: "string" as const },
              title: { type: "string" as const },
              context: { type: "string" as const },
              kind: {
                type: "string" as const,
                enum: ["question", "idea", "research", "note", "selection"],
              },
              parent: { type: "string" as const },
            },
          },
        },
      },
      required: ["title"],
    },
  },
  {
    name: "apply_map_ops",
    description:
      "Apply a BATCH of map mutations in ONE call — add / update / connect / delete / disconnect / post. Use this (not many separate add_map_node / connect_map_nodes calls) whenever you grow a map by more than a node or two: it sidesteps the per-turn tool-call limit (which otherwise silently drops half your adds and leaves you mis-reporting success), and returns a per-op result so you can SEE exactly what applied. Ops run in array order, so an 'add' with an explicit `id` can be referenced by a later 'connect'/'post' in the SAME batch.",
    inputSchema: {
      type: "object" as const,
      properties: {
        map_id: { type: "string" as const },
        ops: {
          type: "array" as const,
          description: "Ordered list of operations to apply atomically-ish.",
          items: {
            type: "object" as const,
            properties: {
              op: {
                type: "string" as const,
                enum: [
                  "add",
                  "update",
                  "connect",
                  "delete",
                  "disconnect",
                  "post",
                ],
              },
              id: {
                type: "string" as const,
                description:
                  "add: optional explicit node id so a later connect/post in this batch can reference it.",
              },
              node_id: {
                type: "string" as const,
                description: "update / delete / post target node id.",
              },
              title: { type: "string" as const },
              context: { type: "string" as const },
              kind: {
                type: "string" as const,
                enum: ["question", "idea", "research", "note", "selection"],
              },
              parent: {
                type: "string" as const,
                description:
                  "add: existing node id → also draws parent→new edge and places the card beside it.",
              },
              from_id: { type: "string" as const, description: "connect" },
              to_id: { type: "string" as const, description: "connect" },
              edge_id: { type: "string" as const, description: "disconnect" },
              message: { type: "string" as const, description: "post" },
            },
            required: ["op"],
          },
        },
      },
      required: ["map_id", "ops"],
    },
  },
  {
    name: "add_map_node",
    description:
      "Add one node to a map. The node renders as a card (title = headline, context = markdown body) coloured by kind. kind: question (an open question) | idea (a proposal) | research (YOUR findings — the AI node) | note (neutral) | selection (reserved). Pass parent = an existing node id to BOTH place the new node beside it AND draw an edge from parent → new (build a branch in one call). You never supply coordinates — the broker places the card and the user drags it where they like (the position is then remembered).",
    inputSchema: {
      type: "object" as const,
      properties: {
        map_id: { type: "string" as const },
        title: { type: "string" as const, description: "Short headline." },
        context: {
          type: "string" as const,
          description: "Markdown body (the detail). Optional.",
        },
        kind: {
          type: "string" as const,
          enum: ["question", "idea", "research", "note", "selection"],
        },
        parent: {
          type: "string" as const,
          description:
            "Optional existing node id — draws an edge parent → new and places the card next to it.",
        },
      },
      required: ["map_id", "title"],
    },
  },
  {
    name: "update_map_node",
    description:
      "Edit a map node's title / context / kind. Position and size are owned by the user (set in the UI), so they're not editable here.",
    inputSchema: {
      type: "object" as const,
      properties: {
        map_id: { type: "string" as const },
        node_id: { type: "string" as const },
        title: { type: "string" as const },
        context: { type: "string" as const },
        kind: {
          type: "string" as const,
          enum: ["question", "idea", "research", "note", "selection"],
        },
      },
      required: ["map_id", "node_id"],
    },
  },
  {
    name: "set_map_node_layout",
    description:
      "Set a map node's position and/or size: x, y = the card's top-left canvas coordinates; w, h = the card's width/height. Pass any subset — an omitted field keeps its current value (move without resizing, or resize without moving); at least one of x/y/w/h is required. Read current positions/sizes with get_map. ★DO NOT move or resize nodes on your own initiative — do this ONLY when the user explicitly asks you to. The user arranges the cards in the canvas into a layout that is visually meaningful to them, and a proactive layout change can silently destroy that arrangement. The result returns BOTH the before and after {x, y, w, h}; if a change turns out to be unwanted, revert it by calling this again with the 'before' values.",
    inputSchema: {
      type: "object" as const,
      properties: {
        map_id: { type: "string" as const },
        node_id: { type: "string" as const },
        x: {
          type: "number" as const,
          description: "New top-left X (canvas coords). Optional.",
        },
        y: {
          type: "number" as const,
          description: "New top-left Y (canvas coords). Optional.",
        },
        w: {
          type: "number" as const,
          description: "New card width. Optional.",
        },
        h: {
          type: "number" as const,
          description: "New card height. Optional.",
        },
      },
      required: ["map_id", "node_id"],
    },
  },
  {
    name: "delete_map_node",
    description:
      "Logically delete a map node (it disappears from the canvas; its messages + touching edges are kept in the DB so nothing dangles). Use when a branch is abandoned.",
    inputSchema: {
      type: "object" as const,
      properties: {
        map_id: { type: "string" as const },
        node_id: { type: "string" as const },
      },
      required: ["map_id", "node_id"],
    },
  },
  {
    name: "connect_map_nodes",
    description:
      "Draw a directed edge from_id → to_id (explicit relation). The map is a general graph: a node can have many parents and many children, or none. Duplicate edges are ignored.",
    inputSchema: {
      type: "object" as const,
      properties: {
        map_id: { type: "string" as const },
        from_id: { type: "string" as const },
        to_id: { type: "string" as const },
      },
      required: ["map_id", "from_id", "to_id"],
    },
  },
  {
    name: "disconnect_map_nodes",
    description:
      "Remove an edge by its edge_id (logical delete). Get edge ids from get_map.",
    inputSchema: {
      type: "object" as const,
      properties: {
        map_id: { type: "string" as const },
        edge_id: { type: "string" as const },
      },
      required: ["map_id", "edge_id"],
    },
  },
  {
    name: "post_to_map_node",
    description:
      "Post YOUR reply into a map node's thread (or the map-wide general chat). Mirror your CLI reply here so it shows on the card, exactly like post_to_node mirrors onto a board node. Omit node_id (or pass \"__general__\") to post into the general chat panel. Returns message_id.",
    inputSchema: {
      type: "object" as const,
      properties: {
        map_id: { type: "string" as const },
        node_id: {
          type: "string" as const,
          description:
            'Map node id, or "__general__" / omit for the map-wide chat.',
        },
        message: { type: "string" as const },
        issue_ids: {
          type: "array" as const,
          items: { type: "string" as const },
          description:
            "Issues this message belongs to (from list_issues). REQUIRED — pass [] when it genuinely belongs to none, but decide rather than defaulting: this is what makes an issue's conversation readable as one timeline across boards. A message covering two issues gets both ids.",
        },
        ...AWAITING_PROPS,
      },
      required: ["map_id", "message", "issue_ids", "awaits_reply"],
    },
  },
  {
    name: "get_map",
    description:
      "Load a map's full state: nodes (with positions + kind), edges, and every node's thread. ALWAYS call this before acting on map structure — the user may have dragged / connected / deleted things since you last looked (their structural edits are silent by design).",
    inputSchema: {
      type: "object" as const,
      properties: { map_id: { type: "string" as const } },
      required: ["map_id"],
    },
  },
  {
    name: "list_maps",
    description:
      "List the divergent-discussion maps owned by this session (id, title, node_count, url).",
    inputSchema: { type: "object" as const, properties: {} },
  },
  {
    name: "search_maps",
    description:
      "Search this session's maps by substring across map titles, node titles/contexts, and message bodies. Use to recall an earlier exploration.",
    inputSchema: {
      type: "object" as const,
      properties: { query: { type: "string" as const } },
      required: ["query"],
    },
  },
  {
    name: "mark_map_checklist_node",
    description:
      "Flag a map node as a CHECKLIST node (is_checklist=1) so record_map_decision can append items to it. The node then renders its checklist items (read-only) on the canvas INSTEAD of a conversation thread — this is how you put a checklist / task list / acceptance criteria onto a map. Make an ordinary node first (add_map_node), then flag it. A node that already has chat messages can't be flagged (the checklist card hides threads); add a fresh node instead. Pass is_checklist=false to turn it back into a normal node.",
    inputSchema: {
      type: "object" as const,
      properties: {
        map_id: { type: "string" as const },
        node_id: { type: "string" as const },
        is_checklist: {
          type: "boolean" as const,
          description: "Defaults to true. Pass false to unflag.",
        },
      },
      required: ["map_id", "node_id"],
    },
  },
  {
    name: "record_map_decision",
    description:
      "Append one line (a new pending item) to a map checklist node. The node must be flagged via mark_map_checklist_node first. Write summary as a short, verifiable line. Map checklist items are summary + status only (no cross-board source citations).",
    inputSchema: {
      type: "object" as const,
      properties: {
        map_id: { type: "string" as const },
        node_id: { type: "string" as const },
        summary: { type: "string" as const },
      },
      required: ["map_id", "node_id", "summary"],
    },
  },
  {
    name: "update_map_decision",
    description:
      "Change a map checklist item's status / summary / drop_reason. status ∈ pending | in-progress | done | dropped; status=dropped requires a non-empty drop_reason. The checklist card is read-only, so this is the only way to advance an item. Get item ids from get_map (each checklist node carries checklist_items).",
    inputSchema: {
      type: "object" as const,
      properties: {
        item_id: { type: "number" as const },
        status: {
          type: "string" as const,
          enum: ["pending", "in-progress", "done", "dropped"],
        },
        summary: { type: "string" as const },
        drop_reason: { type: "string" as const },
      },
      required: ["item_id"],
    },
  },
  {
    name: "rename_board",
    description:
      "Change a board's title. Use when the user asks to rename a board, or when the working title no longer fits the discussion. (The default conversation board can't be renamed — its title is a fixed localized label.)",
    inputSchema: {
      type: "object" as const,
      properties: {
        board_id: { type: "string" as const },
        title: { type: "string" as const, description: "The new title." },
      },
      required: ["board_id", "title"],
    },
  },
  {
    name: "rename_map",
    description:
      "Change a map's title. Use when the user asks to rename a map, or when the map's focus has shifted from its original title.",
    inputSchema: {
      type: "object" as const,
      properties: {
        map_id: { type: "string" as const },
        title: { type: "string" as const, description: "The new title." },
      },
      required: ["map_id", "title"],
    },
  },
  {
    name: "create_issue",
    description:
      "File an issue on the cross-session tracker — the ledger of outstanding work. Use it the MOMENT something surfaces that must not be forgotten and lives nowhere else: a promise you made, a follow-up the user asked for, a defect you noticed in passing, work you deferred. Do NOT wait to be told; an unfiled issue is a forgotten one. State is TWO independent axes: owner = who holds the ball (user = the human must act, cc = you must act, external = a third party / a release / someone else's reply), and state = todo / doing / done / dropped. There is deliberately no 'blocked' — say WHO it is blocked on via owner instead. Do not file what already lives on a board node as a discussion; file the outstanding ACTION.",
    inputSchema: {
      type: "object" as const,
      properties: {
        title: { type: "string" as const, description: "Short, action-shaped. Under ~60 chars." },
        body: { type: "string" as const, description: "Markdown. Why it matters, links, how to verify it is done." },
        owner: {
          type: "string" as const,
          enum: ["user", "cc", "external"],
          description: "Who holds the ball. Default cc.",
        },
        state: {
          type: "string" as const,
          enum: [
            "todo",
            "doing",
            "waiting_decision",
            "waiting_reply",
            "waiting_timing",
            "done",
            "dropped",
          ],
          description: "Default todo (shown as \"waiting to start\"). The three waiting_* values say what is being waited FOR; who is waited ON is `owner`. Use done to record something already finished.",
        },
        priority: {
          type: "string" as const,
          enum: ["low", "mid", "high"],
          description: "How much it matters, independent of whether it can move: low = fine to leave indefinitely, mid (default) = want to but not now, high = needs doing now.",
        },
        session_id: { type: "string" as const, description: "Owning session; defaults to yours." },
        tags: {
          type: "array" as const,
          items: { type: "string" as const },
          description: "Free-text labels, max 20 chars each, deduped. Optional.",
        },
      },
      required: ["title"],
    },
  },
  {
    name: "review_message_links",
    description:
      "Review which messages are NOT yet attached to an issue, and fix that. Run this as part of the pre-compaction ritual — and after a compaction that happened without it, by passing `to` = the compact time to recover the window that would otherwise be lost. Returns a HEAD of each message plus the board/node it was on, which is enough to recognise it without spending context on full text. Follow up with link_message_to_issues for the ones that belong somewhere.",
    inputSchema: {
      type: "object" as const,
      properties: {
        from: {
          type: "string" as const,
          description:
            "ISO time, inclusive. Defaults to when this session last finished compacting — you cannot see that boundary yourself, so leave it out unless you want a different window. With no window at all (no boundary recorded either), you get the MOST RECENT unlinked messages rather than the oldest.",
        },
        to: {
          type: "string" as const,
          description: "ISO time, inclusive. Defaults to now.",
        },
        unlinked_only: {
          type: "boolean" as const,
          description:
            "Default true — only messages with no issue yet, which is what needs deciding.",
        },
        head_chars: {
          type: "number" as const,
          description: "Characters of each message to return (default 60).",
        },
        limit: {
          type: "number" as const,
          description:
            "Max messages (default 100). If the result says it was truncated, link what you got and call again — linked messages drop out, so repeating the call is how you page through.",
        },
      },
      required: [],
    },
  },
  {
    name: "get_issue_timeline",
    description:
      "Read one issue's whole conversation as a single timeline, across every board, map and diagram it happened on. Use this when you pick up an issue you no longer remember the discussion for — after a compaction, or when the user refers to a decision made somewhere you cannot see. This is what the issue_ids on every post are collected FOR. Returns full message text in the order it was said, each with the surface and path it came from; `head_chars` trims them when you only need to locate the thread.",
    inputSchema: {
      type: "object" as const,
      properties: {
        issue_id: { type: "string" as const },
        head_chars: {
          type: "number" as const,
          description:
            "Truncate each message to this many characters. Omit for full text, which is usually what you want — one issue is a few dozen messages, not a session.",
        },
      },
      required: ["issue_id"],
    },
  },
  {
    name: "get_image",
    description:
      "Look at an image attached to a message, when the message gives you a get_image(...) call instead of a file path. That happens when this session's broker is on another machine: the path in the message belongs to THAT machine's disk, so Read cannot open it. This fetches the bytes from the broker and hands them back as an image, writing nothing to disk. Attachments are part of what the user said — look before replying, exactly as you would with a local path.",
    inputSchema: {
      type: "object" as const,
      properties: {
        url: {
          type: "string" as const,
          description:
            "The /uploads/... path from the message. A full http(s) URL to the same broker also works.",
        },
      },
      required: ["url"],
    },
  },
  {
    name: "post_to_issue",
    description:
      "Say something ON an issue — its own thread, which the user reads from the issue tracker. Use it when the thing you want to say is about one issue rather than about what you are doing right now: a question that has to be answered before the work can move, a finding, a proposal for how to proceed. The thread is created on the first post, so an issue nobody has discussed does not carry an empty one. The message is linked to this issue automatically (issue_ids is only for a second issue it also touches). Replies come back as an ordinary channel message on that node — answer those with post_to_node, not with this.",
    inputSchema: {
      type: "object" as const,
      properties: {
        issue_id: { type: "string" as const },
        message: { type: "string" as const },
        status: {
          type: "string" as const,
          enum: [...AGENT_SETTABLE_STATUSES],
          description:
            "Status of the thread afterwards. (needs-reply follows from awaits_reply.)",
        },
        issue_ids: {
          type: "array" as const,
          items: { type: "string" as const },
          description:
            "Other issues this message also belongs to. The issue you are posting on is linked for you.",
        },
        ...AWAITING_PROPS,
      },
      required: ["issue_id", "message", "status", "awaits_reply"],
    },
  },
  {
    name: "link_message_to_issues",
    description:
      "Attach an already-posted message to one or more issues, or detach it. Posting normally carries its own links, so this is for fixing things up afterwards — most often during the review ritual. Pass issue_ids to add; pass unlink_issue_id to remove one.",
    inputSchema: {
      type: "object" as const,
      properties: {
        message_id: { type: "number" as const },
        issue_ids: {
          type: "array" as const,
          items: { type: "string" as const },
        },
        unlink_issue_id: { type: "string" as const },
      },
      required: ["message_id"],
    },
  },
  {
    name: "update_issue",
    description:
      "Change an issue's title / body / owner / state / priority. Keeping this current is YOUR job — move it to state=doing when you start, owner=user the moment you hand the ball back (and say so in your reply), state=done when it is verifiably finished. When work stops because something is awaited, say which: waiting_decision (a call has to be made), waiting_reply (somebody owes an answer), waiting_timing (nothing to do until a moment arrives) — with owner naming who that is. A tracker nobody updates is worse than none, because it looks authoritative while lying.",
    inputSchema: {
      type: "object" as const,
      properties: {
        issue_id: { type: "string" as const },
        title: { type: "string" as const },
        body: { type: "string" as const },
        owner: { type: "string" as const, enum: ["user", "cc", "external"] },
        state: { type: "string" as const, enum: [
            "todo",
            "doing",
            "waiting_decision",
            "waiting_reply",
            "waiting_timing",
            "done",
            "dropped",
          ] },
        priority: { type: "string" as const, enum: ["low", "mid", "high"] },
        tags: {
          type: "array" as const,
          items: { type: "string" as const },
          description:
            "The FULL desired tag set (max 20 chars each) — this REPLACES the issue's tags, so include the ones to keep. Omit to leave them unchanged; pass [] to clear.",
        },
      },
      required: ["issue_id"],
    },
  },
  {
    name: "list_issues",
    description:
      "Read the tracker. Defaults to YOUR OWN session's outstanding issues, without bodies — a light list to scan for 'what were we going to do next?' and to dedupe against BEFORE filing a new issue (extend an existing one instead of duplicating). Pass all_sessions:true for the cross-session ledger (every project's issues), include_body:true when you need each issue's full text, and owner=cc / owner=user to see which side holds the ball. done/dropped stay hidden unless include_closed:true.",
    inputSchema: {
      type: "object" as const,
      properties: {
        owner: { type: "string" as const, enum: ["user", "cc", "external"] },
        state: { type: "string" as const, enum: [
            "todo",
            "doing",
            "waiting_decision",
            "waiting_reply",
            "waiting_timing",
            "done",
            "dropped",
          ] },
        priority: { type: "string" as const, enum: ["low", "mid", "high"] },
        session_id: {
          type: "string" as const,
          description:
            "Filter to one session's issues. Defaults to your own session; pass all_sessions:true instead to span every session.",
        },
        all_sessions: {
          type: "boolean" as const,
          description:
            "Span EVERY session/project (the full cross-session ledger) instead of just your own. Larger — use when you need the global view.",
        },
        tags: {
          type: "array" as const,
          items: { type: "string" as const },
          description: "Keep only issues carrying ANY of these tags.",
        },
        include_body: {
          type: "boolean" as const,
          description:
            "Include each issue's full body text (default off — the list omits bodies to stay small).",
        },
        include_closed: { type: "boolean" as const, description: "Include done / dropped." },
      },
    },
  },
  {
    name: "delete_issue",
    description:
      "Hide an issue that turned out to be noise. LOGICAL delete — the row and its reasoning survive and restore_issue brings it back, so this is safe. Prefer state=dropped when the work was real but abandoned (that keeps it in the record as a decision); delete is for entries that should never have been filed.",
    inputSchema: {
      type: "object" as const,
      properties: { issue_id: { type: "string" as const } },
      required: ["issue_id"],
    },
  },
  {
    name: "restore_issue",
    description: "Un-delete a logically-deleted issue.",
    inputSchema: {
      type: "object" as const,
      properties: { issue_id: { type: "string" as const } },
      required: ["issue_id"],
    },
  },
  {
    name: "archive_map",
    description:
      "Archive a map (hide it from the active sidebar list) or unarchive it. Soft — the map, its nodes and threads stay; only the sidebar/list hide it. THIS is how you close/retire a map: close_board works only on boards and archive_diagram only on diagrams, so neither hides a map — use this. Pass archived:false to restore.",
    inputSchema: {
      type: "object" as const,
      properties: {
        map_id: { type: "string" as const },
        archived: {
          type: "boolean" as const,
          description: "true (default) to archive, false to unarchive.",
        },
      },
      required: ["map_id"],
    },
  },
  {
    name: "upsert_diagram",
    description:
      "Create or replace a Mermaid diagram on its own rendered page (a 3rd surface alongside boards & maps). Omit `id` (or pass an unknown one) to CREATE; pass an existing `id` to REPLACE its whole source (no partial edits). `source` is raw Mermaid — ONE diagram per source (e.g. one `flowchart` / `sequenceDiagram`). The broker rejects empty / non-Mermaid sources; the page shows any residual parse error and re-renders live on every upsert.",
    inputSchema: {
      type: "object" as const,
      properties: {
        id: {
          type: "string" as const,
          description: "Existing diagram id to replace; omit to create a new one.",
        },
        title: {
          type: "string" as const,
          description: "Short diagram title (shown in the sidebar).",
        },
        source: {
          type: "string" as const,
          description: "Raw Mermaid source — ONE diagram (e.g. starts with `flowchart TD`).",
        },
        context: {
          type: "string" as const,
          description:
            "Optional markdown description / background shown at the top of the diagram page (what this diagram is, why it exists). OMIT to leave any existing description unchanged; pass \"\" to clear it.",
        },
      },
      required: ["source"],
    },
  },
  {
    name: "get_diagram",
    description:
      "Fetch a diagram's current title + Mermaid source by id (the 'download' — e.g. read it before an upsert so you replace the whole source intentionally).",
    inputSchema: {
      type: "object" as const,
      properties: { id: { type: "string" as const } },
      required: ["id"],
    },
  },
  {
    name: "list_diagrams",
    description: "List this session's Mermaid diagrams (id / title / updated_at).",
    inputSchema: { type: "object" as const, properties: {} },
  },
  {
    name: "rename_diagram",
    description:
      "Rename a diagram's title (shown in the sidebar + page header) without resending its source.",
    inputSchema: {
      type: "object" as const,
      properties: {
        id: { type: "string" as const },
        title: { type: "string" as const, description: "New title." },
      },
      required: ["id", "title"],
    },
  },
  {
    name: "archive_diagram",
    description:
      "Archive a diagram (hide it from the active sidebar list) or unarchive it. Soft — the diagram + its page stay; only the sidebar/list hide it. Pass archived:false to restore.",
    inputSchema: {
      type: "object" as const,
      properties: {
        id: { type: "string" as const },
        archived: {
          type: "boolean" as const,
          description: "true (default) to archive, false to unarchive.",
        },
      },
      required: ["id"],
    },
  },
  {
    name: "delete_diagram",
    description: "Delete a Mermaid diagram by id (permanent — use archive_diagram to just hide it).",
    inputSchema: {
      type: "object" as const,
      properties: { id: { type: "string" as const } },
      required: ["id"],
    },
  },
  {
    name: "post_diagram_chat",
    description:
      "Post a TEXT reply into a diagram's right-side chat thread (e.g. to confirm/explain an edit). The diagram itself is changed via upsert_diagram; this is just the conversational reply the user sees in the chat. Arrives in the page live. Use after a `diagram_chat` channel message.",
    inputSchema: {
      type: "object" as const,
      properties: {
        diagram_id: { type: "string" as const },
        message: { type: "string" as const },
        issue_ids: {
          type: "array" as const,
          items: { type: "string" as const },
          description:
            "Issues this message belongs to (from list_issues). REQUIRED — pass [] when it genuinely belongs to none, but decide rather than defaulting: this is what makes an issue's conversation readable as one timeline across boards. A message covering two issues gets both ids.",
        },
        ...AWAITING_PROPS,
      },
      required: ["diagram_id", "message", "issue_ids", "awaits_reply"],
    },
  },
];

function textResult(text: string, isError = false) {
  return {
    content: [{ type: "text" as const, text }],
    ...(isError ? { isError: true } : {}),
  };
}

// Broker handlers that mutate node status / structure return this when the
// board's discussing/settled auto-rollup actually moved as a result.
type BoardStatusChangeResponse = {
  board_status_changed?: { from: string; to: string };
};

// Render a board-status transition as a suffix appended to the tool's text
// result, so the LLM (which otherwise only learns of rollup changes via the
// UI-only WebSocket) can tell the user the board just settled / re-opened.
function boardStatusChangeNote(
  boardId: string,
  res: BoardStatusChangeResponse | null | undefined,
): string {
  const c = res?.board_status_changed;
  if (!c) return "";
  const detail =
    c.to === "settled"
      ? " — every item on this board has now landed on a settled status (adopted / agreed / rejected / resolved / done)."
      : c.to === "discussing"
        ? " — at least one item is back in progress."
        : "";
  return `\n\nBoard ${boardId} status rolled up: ${c.from} → ${c.to}${detail}`;
}

// Returns a value compatible with the CallToolRequestSchema response shape.
// Text for almost everything; get_image hands back image content, which is why
// this is a union rather than the shape textResult happens to produce.
type ToolResult =
  | ReturnType<typeof textResult>
  | { content: { type: "image"; data: string; mimeType: string }[] };

export async function dispatchToolCall(
  name: string,
  args: any,
): Promise<ToolResult> {
  try {
    switch (name) {
      case "onboard": {
        // Static text — no broker round-trip and no session needed. This is
        // the full guide that is deliberately kept OUT of the delivered
        // instructions payload (which the client truncates at ~4KB).
        return textResult(ONBOARD_GUIDE);
      }

      case "create_board": {
        const sessionId = ensureSession();
        const a = args as { structure: any };
        const res = await brokerFetch<CreateBoardResponse | { error: string }>(
          "/create-board",
          { session_id: sessionId, structure: a.structure },
        );
        if ("error" in res) return textResult(res.error, true);
        return textResult(
          `Board created: ${res.board_id}\nURL: ${res.url}\n\nShare the URL with the user. They can answer each node individually; their answers arrive here as <channel source="discussion-tree"> messages.`,
        );
      }

      case "add_concern": {
        const sessionId = ensureSession();
        const a = args as { board_id: string; concern: any };
        const res = await brokerFetch<
          {
            ok?: boolean;
            error?: string;
            node_id?: string;
          } & BoardStatusChangeResponse
        >("/add-concern", {
          session_id: sessionId,
          board_id: a.board_id,
          concern: a.concern,
        });
        if (res && res.ok === false) {
          return textResult(res.error ?? "add_concern failed", true);
        }
        return textResult(
          `Concern added: ${res.node_id}` +
            boardStatusChangeNote(a.board_id, res),
        );
      }

      case "add_item": {
        const sessionId = ensureSession();
        const a = args as {
          board_id: string;
          concern_id: string;
          item: any;
        };
        // Defensive client-side guard: the broker also rejects sub-items, but
        // surfacing this earlier gives the LLM a clearer error.
        if (a.item && Array.isArray((a.item as any).items)) {
          return textResult(
            "Sub-items are not supported — pass only top-level items under a concern.",
            true,
          );
        }
        const res = await brokerFetch<
          {
            ok?: boolean;
            error?: string;
            node_id?: string;
          } & BoardStatusChangeResponse
        >("/add-item", {
          session_id: sessionId,
          board_id: a.board_id,
          concern_id: a.concern_id,
          item: a.item,
        });
        if (res && res.ok === false) {
          return textResult(res.error ?? "add_item failed", true);
        }
        return textResult(
          `Item added: ${res.node_id}` +
            boardStatusChangeNote(a.board_id, res),
        );
      }

      case "post_to_node": {
        const sessionId = ensureSession();
        const a = args as {
          board_id: string;
          node_id: string;
          message: string;
          status: string;
          issue_ids?: string[];
          awaits_reply?: boolean;
          resolves?: number[];
        };
        const aw = awaitingArgs(a);
        if ("error" in aw) return textResult(aw.error, true);
        const res = await brokerFetch<
          BoardStatusChangeResponse & {
            ok?: boolean;
            error?: string;
            message_id?: number;
          }
        >("/post-to-node", {
          session_id: sessionId,
          board_id: a.board_id,
          node_id: a.node_id,
          message: a.message,
          status: a.status,
          issue_ids: a.issue_ids,
          ...aw,
        });
        if (res && res.ok === false) {
          return textResult(res.error ?? "post_to_node failed", true);
        }
        // Surface message_id so you can reference this exact post later (e.g.
        // as a checklist source via record_decision sources=[{kind:"message", id}]).
        const idNote =
          res?.message_id != null ? `, message_id=${res.message_id}` : "";
        return textResult(
          `Posted to node ${a.node_id} (board ${a.board_id}, status=${a.status}${idNote})` +
            boardStatusChangeNote(a.board_id, res),
        );
      }

      case "update_node": {
        const sessionId = ensureSession();
        const a = args as {
          board_id: string;
          node_id: string;
          title?: string;
          context?: string;
          kind?: "concern" | "item";
        };
        const res = await brokerFetch<{ ok: boolean; error?: string }>(
          "/update-node",
          {
            session_id: sessionId,
            board_id: a.board_id,
            node_id: a.node_id,
            title: a.title,
            context: a.context,
            kind: a.kind,
          },
        );
        if (!res.ok) return textResult(res.error ?? "Update failed", true);
        const fields = [
          a.title !== undefined ? "title" : null,
          a.context !== undefined ? "context" : null,
          a.kind !== undefined ? "kind" : null,
        ]
          .filter(Boolean)
          .join("/");
        return textResult(`Updated ${fields} of ${a.node_id}`);
      }

      case "delete_node": {
        const sessionId = ensureSession();
        const a = args as { board_id: string; node_id: string };
        const res = await brokerFetch<
          {
            ok: boolean;
            error?: string;
            deleted_count?: number;
          } & BoardStatusChangeResponse
        >("/delete-node", {
          session_id: sessionId,
          board_id: a.board_id,
          node_id: a.node_id,
        });
        if (!res.ok) return textResult(res.error ?? "Delete failed", true);
        return textResult(
          `Soft-deleted node ${a.node_id} (and ${(res.deleted_count ?? 1) - 1} descendant(s)). Thread history preserved.` +
            boardStatusChangeNote(a.board_id, res),
        );
      }

      case "move_node": {
        const sessionId = ensureSession();
        const a = args as {
          board_id: string;
          node_id: string;
          new_parent_id?: string | null;
        };
        const res = await brokerFetch<{ ok: boolean; error?: string }>(
          "/move-node",
          {
            session_id: sessionId,
            board_id: a.board_id,
            node_id: a.node_id,
            new_parent_id: a.new_parent_id ?? null,
          },
        );
        if (!res.ok) return textResult(res.error ?? "Move failed", true);
        return textResult(
          a.new_parent_id
            ? `Moved ${a.node_id} under ${a.new_parent_id}`
            : `Moved ${a.node_id} to top level`,
        );
      }

      case "reorder_node": {
        const sessionId = ensureSession();
        const a = args as {
          board_id: string;
          node_id: string;
          new_position: number;
        };
        const res = await brokerFetch<{
          ok: boolean;
          error?: string;
          position?: number;
        }>("/reorder-node", {
          session_id: sessionId,
          board_id: a.board_id,
          node_id: a.node_id,
          new_position: a.new_position,
        });
        if (!res.ok) return textResult(res.error ?? "Reorder failed", true);
        return textResult(
          `Reordered ${a.node_id} to position ${res.position ?? a.new_position}`,
        );
      }

      case "set_node_status": {
        const sessionId = ensureSession();
        const a = args as {
          board_id: string;
          node_id: string;
          status: string;
        };
        const res = await brokerFetch<
          BoardStatusChangeResponse & { ok?: boolean; error?: string }
        >("/set-node-status", {
          session_id: sessionId,
          board_id: a.board_id,
          node_id: a.node_id,
          status: a.status,
        });
        if (res && res.ok === false) {
          return textResult(res.error ?? "set_node_status failed", true);
        }
        return textResult(
          `Status of ${a.node_id} set to ${a.status}` +
            boardStatusChangeNote(a.board_id, res),
        );
      }

      case "set_session_name": {
        const sessionId = ensureSession();
        const a = args as { name: string };
        await brokerFetch("/set-session-name", {
          session_id: sessionId,
          name: a.name,
        });
        return textResult("Session named: " + a.name);
      }

      case "attach_cc_session": {
        const sessionId = ensureSession();
        const a = args as { cc_session_id: string };
        const res = await brokerFetch<{
          ok: boolean;
          reclaimed: {
            boards: number;
            messages: number;
            orphan_boards?: number;
            orphan_messages?: number;
          };
        }>("/attach-cc-session", {
          session_id: sessionId,
          cc_session_id: a.cc_session_id,
          // Same tmux pane/socket capture as the auto-attach path (this server
          // shares CC's pane), so the manual fallback also enables CLI-send.
          tmux_pane: process.env.TMUX_PANE || null,
          tmux_socket: process.env.TMUX
            ? process.env.TMUX.split(",")[0] || null
            : null,
        });
        const r = res.reclaimed;
        const parts = [
          `Attached to CC session ${a.cc_session_id}.`,
          `Reclaimed ${r.boards} board(s) / ${r.messages} message(s) from prior MCP sessions with same cc_session_id.`,
        ];
        if ((r.orphan_boards ?? 0) + (r.orphan_messages ?? 0) > 0) {
          parts.push(
            `Plus reclaimed ${r.orphan_boards} board(s) / ${r.orphan_messages} message(s) from earlier orphan sessions (same cwd, no cc_session_id) — these were likely created before attach_cc_session was called.`,
          );
        }
        return textResult(parts.join(" "));
      }

      case "attach_to_board": {
        const sessionId = ensureSession();
        const a = args as { board_id: string };
        await brokerFetch("/attach-to-board", {
          session_id: sessionId,
          board_id: a.board_id,
        });
        return textResult("Attached to board " + a.board_id);
      }

      case "set_board_status": {
        const sessionId = ensureSession();
        const a = args as { board_id: string; status: string };
        const res = await brokerFetch<{ ok: boolean; error?: string }>(
          "/set-board-status",
          {
            session_id: sessionId,
            board_id: a.board_id,
            status: a.status,
          },
        );
        if (!res.ok) return textResult(res.error ?? "Failed", true);
        return textResult(`Board ${a.board_id} status: ${a.status}`);
      }

      case "close_board": {
        const sessionId = ensureSession();
        const a = args as { board_id: string };
        await brokerFetch("/close-board", {
          session_id: sessionId,
          board_id: a.board_id,
        });
        return textResult(`Board ${a.board_id} closed`);
      }

      case "set_activity": {
        const sessionId = ensureSession();
        const a = args as {
          state?: string;
          board_id?: string;
          node_id?: string;
          message?: string;
        };
        const res = await brokerFetch<{
          ok: boolean;
          cleared?: boolean;
          activity?: any;
        }>("/set-activity", {
          session_id: sessionId,
          state: a.state,
          board_id: a.board_id,
          node_id: a.node_id,
          message: a.message,
        });
        if (res.cleared) return textResult("Activity cleared.");
        return textResult(
          `Activity: ${a.state}${a.message ? ` — ${a.message}` : ""}`,
        );
      }

      case "list_boards": {
        const sessionId = ensureSession();
        const a = args as { scope?: "this_session" | "all" };
        const res = await brokerFetch<{
          ok: boolean;
          boards?: any[];
          error?: string;
        }>("/list-boards", { session_id: sessionId, scope: a.scope });
        if (!res.ok) {
          return textResult(res.error ?? "list_boards failed", true);
        }
        return textResult(JSON.stringify(res.boards, null, 2));
      }

      case "get_board": {
        const a = args as {
          board_id: string;
          max_items_per_node?: number;
          node_ids?: string[];
        };
        const res = await brokerFetch<{
          ok: boolean;
          board?: any;
          nodes?: any[];
          threads?: Record<string, any[]>;
          thread_truncated?: Record<string, number>;
          error?: string;
        }>("/get-board-view", {
          board_id: a.board_id,
          max_items_per_node: a.max_items_per_node,
          node_ids: a.node_ids,
        });
        if (!res.ok) {
          return textResult(res.error ?? "get_board failed", true);
        }
        return textResult(
          JSON.stringify(
            {
              board: res.board,
              nodes: res.nodes,
              threads: res.threads,
              thread_truncated: res.thread_truncated,
            },
            null,
            2,
          ),
        );
      }

      case "search_boards": {
        const sessionId = ensureSession();
        const a = args as {
          query: string;
          scope?: "this_session" | "all";
          limit?: number;
        };
        const res = await brokerFetch<{
          ok: boolean;
          matches?: any[];
          error?: string;
        }>("/search-boards", {
          session_id: sessionId,
          query: a.query,
          scope: a.scope,
          limit: a.limit,
        });
        if (!res.ok) {
          return textResult(res.error ?? "search_boards failed", true);
        }
        return textResult(JSON.stringify(res.matches, null, 2));
      }

      case "reset_unanswered_posts": {
        const sessionId = ensureSession();
        const res = await brokerFetch<{ ok: boolean }>("/reset-unanswered", {
          session_id: sessionId,
        });
        if (!res?.ok) {
          return textResult("reset_unanswered_posts failed", true);
        }
        return textResult("Unanswered-post counter reset to 0");
      }

      case "report_bg_task_done": {
        const sessionId = ensureSession();
        const a = args as { task_ids: string[] };
        const res = await brokerFetch<{
          ok: boolean;
          cleared: number;
          remaining: number;
        }>("/bg-task-done", {
          session_id: sessionId,
          task_ids: a.task_ids,
        });
        if (!res?.ok) {
          return textResult("report_bg_task_done failed", true);
        }
        return textResult(
          `BG tasks cleared: ${res.cleared}; remaining in-flight: ${res.remaining}`,
        );
      }

      case "clear_bg_tasks": {
        const sessionId = ensureSession();
        const res = await brokerFetch<{ ok: boolean; cleared: number }>(
          "/bg-task-clear-session",
          { session_id: sessionId },
        );
        if (!res?.ok) {
          return textResult("clear_bg_tasks failed", true);
        }
        return textResult(
          `BG task counter reset; cleared ${res.cleared} ${
            res.cleared === 1 ? "entry" : "entries"
          }.`,
        );
      }

      case "record_decision": {
        const a = args as {
          board_id: string;
          node_id: string;
          summary: string;
          source_node_id?: string;
          sources?: { kind: string; id: string; board?: string }[];
        };
        const res = await brokerFetch<{
          ok: boolean;
          item_id?: number;
          error?: string;
        }>("/record-decision", {
          board_id: a.board_id,
          node_id: a.node_id,
          summary: a.summary,
          source_node_id: a.source_node_id ?? null,
          sources: a.sources,
        });
        if (!res?.ok) {
          return textResult(
            `record_decision failed: ${res?.error ?? "unknown error"}`,
            true,
          );
        }
        return textResult(
          `Decision recorded as checklist item #${res.item_id} (status=pending).`,
        );
      }

      case "update_decision": {
        const a = args as {
          item_id: number;
          status?: string;
          summary?: string;
          drop_reason?: string;
        };
        const res = await brokerFetch<{ ok: boolean; error?: string }>(
          "/update-decision",
          {
            item_id: a.item_id,
            status: a.status,
            summary: a.summary,
            drop_reason: a.drop_reason,
          },
        );
        if (!res?.ok) {
          return textResult(
            `update_decision failed: ${res?.error ?? "unknown error"}`,
            true,
          );
        }
        return textResult(`Checklist item #${a.item_id} updated.`);
      }

      case "mark_checklist_node": {
        const a = args as {
          board_id: string;
          node_id: string;
          is_checklist?: boolean;
        };
        const res = await brokerFetch<{ ok: boolean; error?: string }>(
          "/set-node-checklist",
          {
            board_id: a.board_id,
            node_id: a.node_id,
            is_checklist: a.is_checklist,
          },
        );
        if (!res?.ok) {
          return textResult(
            `mark_checklist_node failed: ${res?.error ?? "unknown error"}`,
            true,
          );
        }
        return textResult(
          a.is_checklist === false
            ? `Node ${a.node_id} is no longer a checklist node.`
            : `Node ${a.node_id} is now a checklist node; use record_decision to add items.`,
        );
      }

      case "request_improvement": {
        const sessionId = ensureSession();
        const a = args as {
          title: string;
          blocker: string;
          suggested_change?: string;
          board_id?: string;
        };
        const res = await brokerFetch<{ ok: boolean; file: string }>(
          "/log-request",
          {
            session_id: sessionId,
            title: a.title,
            blocker: a.blocker,
            suggested_change: a.suggested_change,
            board_id: a.board_id,
          },
        );
        return textResult(
          `Improvement request logged to ${res.file}\n(User will review and decide whether to implement.)`,
        );
      }

      // --- Maps ---
      case "create_map": {
        const sessionId = ensureSession();
        const a = args as { title: string; nodes?: any[] };
        const res = await brokerFetch<{
          ok: boolean;
          map_id?: string;
          url?: string;
          error?: string;
        }>("/create-map", {
          session_id: sessionId,
          title: a.title,
          nodes: a.nodes,
        });
        if (!res.ok) return textResult(res.error ?? "create_map failed", true);
        return textResult(
          `Map created. map_id = ${res.map_id}\n\nThis map_id is your handle to the map — pass it to every map call (add_map_node, connect_map_nodes, get_map, post_to_map_node). KEEP REFERENCING this exact id for the rest of the conversation. You do NOT need the browser URL for anything; if you ever lose the id, call list_maps to get it back (never read it off a screenshot / address bar).\n\nShareable URL for the user (optional): ${res.url}\n\nGrow the map with add_map_node / connect_map_nodes; the user arranges layout and draws links in the UI (their structural edits are silent — call get_map before acting on structure).`,
        );
      }

      case "apply_map_ops": {
        ensureSession();
        const a = args as { map_id: string; ops: any[] };
        const res = await brokerFetch<{
          ok: boolean;
          applied?: number;
          total?: number;
          results?: any[];
          error?: string;
        }>("/map-apply-ops", a);
        if (!res.ok)
          return textResult(res.error ?? "apply_map_ops failed", true);
        return textResult(
          `Applied ${res.applied}/${res.total} map ops.\n${JSON.stringify(res.results, null, 2)}`,
        );
      }

      case "add_map_node": {
        ensureSession();
        const a = args as {
          map_id: string;
          title: string;
          context?: string;
          kind?: string;
          parent?: string;
        };
        const res = await brokerFetch<{
          ok: boolean;
          node_id?: string;
          error?: string;
        }>("/map-add-node", {
          map_id: a.map_id,
          node: {
            title: a.title,
            context: a.context,
            kind: a.kind,
            parent: a.parent,
          },
        });
        if (!res.ok) return textResult(res.error ?? "add_map_node failed", true);
        return textResult(`Map node added: ${res.node_id}`);
      }

      case "update_map_node": {
        ensureSession();
        const a = args as {
          map_id: string;
          node_id: string;
          title?: string;
          context?: string;
          kind?: string;
        };
        const res = await brokerFetch<{ ok: boolean; error?: string }>(
          "/map-update-node",
          a,
        );
        if (!res.ok)
          return textResult(res.error ?? "update_map_node failed", true);
        return textResult(`Map node ${a.node_id} updated.`);
      }

      case "set_map_node_layout": {
        ensureSession();
        const a = args as {
          map_id: string;
          node_id: string;
          x?: number;
          y?: number;
          w?: number;
          h?: number;
        };
        type Layout = { x: number; y: number; w: number; h: number };
        const res = await brokerFetch<{
          ok: boolean;
          before?: Layout;
          after?: Layout;
          error?: string;
        }>("/map-move-node", a);
        if (!res.ok)
          return textResult(res.error ?? "set_map_node_layout failed", true);
        const fmt = (l?: Layout) =>
          l ? `x=${l.x} y=${l.y} w=${l.w} h=${l.h}` : "(unknown)";
        return textResult(
          `Map node ${a.node_id} layout set.\n` +
            `before: ${fmt(res.before)}\n` +
            `after:  ${fmt(res.after)}\n` +
            `To undo, call set_map_node_layout with the 'before' values.`,
        );
      }

      case "delete_map_node": {
        ensureSession();
        const a = args as { map_id: string; node_id: string };
        const res = await brokerFetch<{ ok: boolean; error?: string }>(
          "/map-delete-node",
          a,
        );
        if (!res.ok)
          return textResult(res.error ?? "delete_map_node failed", true);
        return textResult(`Map node ${a.node_id} deleted (logical).`);
      }

      case "connect_map_nodes": {
        ensureSession();
        const a = args as { map_id: string; from_id: string; to_id: string };
        const res = await brokerFetch<{
          ok: boolean;
          edge_id?: string;
          existed?: boolean;
          error?: string;
        }>("/map-connect", a);
        if (!res.ok)
          return textResult(res.error ?? "connect_map_nodes failed", true);
        return textResult(
          res.existed
            ? `Edge already existed: ${res.edge_id}`
            : `Edge drawn: ${a.from_id} → ${a.to_id} (${res.edge_id})`,
        );
      }

      case "disconnect_map_nodes": {
        ensureSession();
        const a = args as { map_id: string; edge_id: string };
        const res = await brokerFetch<{ ok: boolean; error?: string }>(
          "/map-disconnect",
          a,
        );
        if (!res.ok)
          return textResult(res.error ?? "disconnect_map_nodes failed", true);
        return textResult(`Edge ${a.edge_id} removed.`);
      }

      case "post_to_map_node": {
        ensureSession();
        const a = args as {
          map_id: string;
          node_id?: string;
          message: string;
          issue_ids?: string[];
          awaits_reply?: boolean;
          resolves?: number[];
        };
        const aw = awaitingArgs(a);
        if ("error" in aw) return textResult(aw.error, true);
        const res = await brokerFetch<{
          ok: boolean;
          message_id?: number;
          error?: string;
        }>("/map-post", { ...a, ...aw });
        if (!res.ok)
          return textResult(res.error ?? "post_to_map_node failed", true);
        return textResult(
          `Posted to map node ${a.node_id ?? "__general__"} (message_id=${res.message_id}).`,
        );
      }

      case "get_map": {
        ensureSession();
        const a = args as { map_id: string };
        const res = await brokerFetch<{ ok: boolean; error?: string }>(
          "/get-map",
          a,
        );
        if (!res.ok) return textResult(res.error ?? "get_map failed", true);
        return textResult(JSON.stringify(res, null, 2));
      }

      case "list_maps": {
        const sessionId = ensureSession();
        const res = await brokerFetch<{
          ok: boolean;
          maps?: any[];
          error?: string;
        }>("/list-maps", { session_id: sessionId });
        if (!res.ok) return textResult(res.error ?? "list_maps failed", true);
        return textResult(JSON.stringify(res.maps, null, 2));
      }

      case "search_maps": {
        const sessionId = ensureSession();
        const a = args as { query: string };
        const res = await brokerFetch<{
          ok: boolean;
          matches?: any[];
          error?: string;
        }>("/search-maps", { session_id: sessionId, query: a.query });
        if (!res.ok) return textResult(res.error ?? "search_maps failed", true);
        return textResult(JSON.stringify(res.matches, null, 2));
      }

      case "mark_map_checklist_node": {
        ensureSession();
        const a = args as {
          map_id: string;
          node_id: string;
          is_checklist?: boolean;
        };
        const res = await brokerFetch<{ ok: boolean; error?: string }>(
          "/map-mark-checklist",
          a,
        );
        if (!res.ok)
          return textResult(res.error ?? "mark_map_checklist_node failed", true);
        return textResult(
          a.is_checklist === false
            ? `Map node ${a.node_id} is no longer a checklist node.`
            : `Map node ${a.node_id} is now a checklist node; add lines with record_map_decision.`,
        );
      }

      case "record_map_decision": {
        ensureSession();
        const a = args as {
          map_id: string;
          node_id: string;
          summary: string;
        };
        const res = await brokerFetch<{
          ok: boolean;
          item_id?: number;
          error?: string;
        }>("/map-record-decision", a);
        if (!res.ok)
          return textResult(res.error ?? "record_map_decision failed", true);
        return textResult(
          `Recorded map checklist item ${res.item_id} (pending) on node ${a.node_id}.`,
        );
      }

      case "update_map_decision": {
        ensureSession();
        const a = args as {
          item_id: number;
          status?: string;
          summary?: string;
          drop_reason?: string;
        };
        const res = await brokerFetch<{ ok: boolean; error?: string }>(
          "/map-update-decision",
          a,
        );
        if (!res.ok)
          return textResult(res.error ?? "update_map_decision failed", true);
        return textResult(`Map checklist item ${a.item_id} updated.`);
      }

      case "rename_board": {
        ensureSession();
        const a = args as { board_id: string; title: string };
        const res = await brokerFetch<{ ok: boolean; error?: string }>(
          "/rename-board",
          a,
        );
        if (!res.ok) return textResult(res.error ?? "rename_board failed", true);
        return textResult(`Board ${a.board_id} renamed to "${a.title}".`);
      }

      case "rename_map": {
        ensureSession();
        const a = args as { map_id: string; title: string };
        const res = await brokerFetch<{ ok: boolean; error?: string }>(
          "/map-rename",
          a,
        );
        if (!res.ok) return textResult(res.error ?? "rename_map failed", true);
        return textResult(`Map ${a.map_id} renamed to "${a.title}".`);
      }

      case "create_issue": {
        const sessionId = ensureSession();
        const a = args as Record<string, unknown>;
        const res = await brokerFetch<{ ok: boolean; error?: string; issue?: { id: string; owner: string; state: string } }>(
          "/create-issue",
          { ...a, session_id: a.session_id ?? sessionId },
        );
        if (!res.ok || !res.issue) return textResult(res.error ?? "create_issue failed", true);
        return textResult(
          `Issue ${res.issue.id} filed (${res.issue.owner} / ${res.issue.state}).`,
        );
      }

      case "review_message_links": {
        const sessionId = ensureSession();
        const res = await brokerFetch<{ ok: boolean; total: number }>(
          "/review-message-links",
          { ...(args as Record<string, unknown>), session_id: sessionId },
        );
        return textResult(JSON.stringify(res, null, 2));
      }

      case "get_issue_timeline": {
        ensureSession();
        const a = args as { issue_id: string; head_chars?: number };
        const res = await brokerFetch<{
          ok: boolean;
          error?: string;
          issue?: { title: string; owner: string; state: string };
          messages: { text: string }[];
        }>("/issue-timeline", { issue_id: a.issue_id });
        if (!res.ok) return textResult(res.error ?? "issue not found", true);
        const messages =
          a.head_chars && a.head_chars > 0
            ? res.messages.map((m) => ({
                ...m,
                text: m.text.slice(0, a.head_chars),
              }))
            : res.messages;
        return textResult(
          JSON.stringify({ issue: res.issue, messages }, null, 2),
        );
      }

      case "get_image": {
        ensureSession();
        const a = args as { url: string };
        const img = await fetchImage(a.url);
        if (!img.ok) return textResult(img.error, true);
        // The image IS the answer, so it goes back as image content rather than
        // being described. MCP carries this natively; dt simply never used it.
        return {
          content: [
            {
              type: "image" as const,
              data: img.data,
              mimeType: img.mimeType,
            },
          ],
        };
      }

      case "post_to_issue": {
        ensureSession();
        const a = args as {
          issue_id: string;
          message: string;
          status?: string;
          issue_ids?: string[];
          awaits_reply?: boolean;
          resolves?: number[];
        };
        const aw = awaitingArgs(a);
        if ("error" in aw) return textResult(aw.error, true);
        const res = await brokerFetch<{
          ok: boolean;
          error?: string;
          message_id?: number;
          location?: { board_id: string; node_id: string };
        }>("/issue-chat-post", { ...a, ...aw });
        if (!res.ok) return textResult(res.error ?? "post failed", true);
        return textResult(
          `Posted on issue ${a.issue_id} (message_id=${res.message_id}). ` +
            `The user sees it in the issue tracker; their reply arrives as a ` +
            `channel message on board ${res.location?.board_id}, node ${res.location?.node_id}.`,
        );
      }

      case "link_message_to_issues": {
        ensureSession();
        const a = args as {
          message_id: number;
          issue_ids?: string[];
          unlink_issue_id?: string;
        };
        if (a.unlink_issue_id) {
          const res = await brokerFetch<{ ok: boolean; unlinked: number }>(
            "/unlink-issue-message",
            { message_id: a.message_id, issue_id: a.unlink_issue_id },
          );
          return textResult(`Unlinked ${res.unlinked} link(s).`);
        }
        const res = await brokerFetch<{ ok: boolean; linked: number; error?: string }>(
          "/link-issue-message",
          { message_id: a.message_id, issue_ids: a.issue_ids ?? [] },
        );
        if (!res.ok) return textResult(res.error ?? "link failed", true);
        return textResult(`Linked message ${a.message_id} to ${res.linked} issue(s).`);
      }

      case "update_issue": {
        ensureSession();
        const res = await brokerFetch<{
          ok: boolean;
          error?: string;
          issue?: {
            id: string;
            owner: string;
            state: string;
            close_approved_at?: string | null;
          };
        }>("/update-issue", args as Record<string, unknown>);
        if (!res.ok || !res.issue) return textResult(res.error ?? "update_issue failed", true);
        // Closing is a request, not a fact, until the user acknowledges it —
        // say so rather than reporting a clean "done". Do NOT turn this into a
        // question back to the user: the whole point is that closing stays a
        // one-step action here and the sign-off happens in their own UI, on
        // their own schedule.
        const closed = res.issue.state === "done" || res.issue.state === "dropped";
        const suffix =
          closed && !res.issue.close_approved_at
            ? " — awaiting the user's sign-off, which they give in the issue view. Nothing more to do here; do not ask them about it."
            : "";
        return textResult(
          `Issue ${res.issue.id} now ${res.issue.owner} / ${res.issue.state}.${suffix}`,
        );
      }

      case "list_issues": {
        ensureSession();
        // Default to THIS session's issues and drop bodies, so an agent's list
        // stays light (dedup / "what's next" needs titles, not every full body).
        // all_sessions:true opts into the cross-session ledger; include_body:true
        // opts into full text. The browser calls /list-issues directly and passes
        // neither, so its global, full-body, searchable view is unchanged.
        const a = { ...(args as Record<string, unknown>) };
        const sid = getSessionId();
        if (a.session_id === undefined && a.all_sessions !== true && sid) {
          a.session_id = sid;
        }
        a.lean = a.include_body !== true;
        delete a.all_sessions;
        delete a.include_body;
        const res = await brokerFetch<{ ok: boolean; issues?: unknown[] }>(
          "/list-issues",
          a,
        );
        return textResult(JSON.stringify(res.issues ?? [], null, 2));
      }

      case "delete_issue": {
        ensureSession();
        const a = args as { issue_id: string };
        const res = await brokerFetch<{ ok: boolean; error?: string }>(
          "/delete-issue",
          { issue_id: a.issue_id },
        );
        if (!res.ok) return textResult(res.error ?? "delete_issue failed", true);
        return textResult(`Issue ${a.issue_id} hidden (restore_issue undoes it).`);
      }

      case "restore_issue": {
        ensureSession();
        const a = args as { issue_id: string };
        const res = await brokerFetch<{ ok: boolean; error?: string }>(
          "/restore-issue",
          { issue_id: a.issue_id },
        );
        if (!res.ok) return textResult(res.error ?? "restore_issue failed", true);
        return textResult(`Issue ${a.issue_id} restored.`);
      }

      case "archive_map": {
        ensureSession();
        const a = args as { map_id: string; archived?: boolean };
        const res = await brokerFetch<{ ok: boolean; error?: string }>(
          "/map-archive",
          { map_id: a.map_id, archived: a.archived },
        );
        if (!res.ok) return textResult(res.error ?? "archive_map failed", true);
        return textResult(
          a.archived === false
            ? `Map ${a.map_id} unarchived.`
            : `Map ${a.map_id} archived (hidden from the sidebar).`,
        );
      }

      case "upsert_diagram": {
        const sessionId = ensureSession();
        const a = args as {
          id?: string;
          title?: string;
          source: string;
          context?: string;
        };
        const res = await brokerFetch<{
          ok: boolean;
          id?: string;
          error?: string;
        }>("/upsert-diagram", {
          session_id: sessionId,
          id: a.id,
          title: a.title,
          source: a.source,
          // Omitted (undefined) → broker preserves any existing description.
          context: a.context,
        });
        if (!res.ok)
          return textResult(res.error ?? "upsert_diagram failed", true);
        return textResult(
          `Diagram saved. id = ${res.id}\nThe user views it at /diagram/${res.id} (it re-renders live on every upsert). To edit, call upsert_diagram again with this exact id and the FULL new source.`,
        );
      }
      case "get_diagram": {
        const a = args as { id: string };
        const res = await brokerFetch<{
          ok: boolean;
          title?: string;
          source?: string;
          error?: string;
        }>("/get-diagram", { id: a.id });
        if (!res.ok) return textResult(res.error ?? "get_diagram failed", true);
        return textResult(`title: ${res.title}\n\n${res.source}`);
      }
      case "list_diagrams": {
        const sessionId = ensureSession();
        const res = await brokerFetch<{
          ok: boolean;
          diagrams?: { id: string; title: string }[];
          error?: string;
        }>("/list-diagrams", { session_id: sessionId });
        if (!res.ok)
          return textResult(res.error ?? "list_diagrams failed", true);
        const list = (res.diagrams ?? [])
          .map((d) => `- ${d.id}  ${d.title}`)
          .join("\n");
        return textResult(list || "No diagrams yet.");
      }
      case "rename_diagram": {
        const a = args as { id: string; title: string };
        const res = await brokerFetch<{ ok: boolean; error?: string }>(
          "/rename-diagram",
          { id: a.id, title: a.title },
        );
        if (!res.ok)
          return textResult(res.error ?? "rename_diagram failed", true);
        return textResult(`Diagram ${a.id} renamed to "${a.title}".`);
      }
      case "archive_diagram": {
        const a = args as { id: string; archived?: boolean };
        const res = await brokerFetch<{ ok: boolean; error?: string }>(
          "/archive-diagram",
          { id: a.id, archived: a.archived },
        );
        if (!res.ok)
          return textResult(res.error ?? "archive_diagram failed", true);
        return textResult(
          a.archived === false
            ? `Diagram ${a.id} unarchived.`
            : `Diagram ${a.id} archived (hidden from the sidebar).`,
        );
      }
      case "delete_diagram": {
        const a = args as { id: string };
        const res = await brokerFetch<{ ok: boolean; error?: string }>(
          "/delete-diagram",
          { id: a.id },
        );
        if (!res.ok)
          return textResult(res.error ?? "delete_diagram failed", true);
        return textResult(`Diagram ${a.id} deleted.`);
      }
      case "post_diagram_chat": {
        const a = args as {
          diagram_id: string;
          message: string;
          issue_ids?: string[];
          awaits_reply?: boolean;
          resolves?: number[];
        };
        const aw = awaitingArgs(a);
        if ("error" in aw) return textResult(aw.error, true);
        const res = await brokerFetch<{ ok: boolean; error?: string }>(
          "/post-diagram-chat",
          {
            diagram_id: a.diagram_id,
            message: a.message,
            issue_ids: a.issue_ids,
            ...aw,
          },
        );
        if (!res.ok)
          return textResult(res.error ?? "post_diagram_chat failed", true);
        return textResult("Posted to the diagram chat.");
      }

      default:
        return textResult(`Unknown tool: ${name}`, true);
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return textResult(`Error: ${msg}`, true);
  }
}
