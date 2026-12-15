// Inbound message poll loop. Drains the broker's pending_messages queue for
// our session and forwards each message to Claude Code via the experimental
// `notifications/claude/channel` MCP capability. Each user UI submission
// arrives here and is pushed to CC as a single channel message.

import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type {
  CliInject,
  CliVerbosity,
  PollMessagesResponse,
} from "../shared/types.ts";
import {
  injectIntoPane,
  ownTmuxPaneFromEnv,
} from "../shared/tmux-inject.ts";
import { brokerFetch } from "./broker-client.ts";
import { BROKER_FETCH_TIMEOUT_MS, BROKER_URL } from "./config.ts";
import { log } from "./log.ts";
import { logFailureLine } from "../shared/failure-log.ts";
import { gapSince } from "./message-gap.ts";
import { getSessionId } from "./state.ts";
import { rewriteUploadPaths } from "./upload-paths.ts";
import {
  EXTERNAL_NOTIFY_KIND,
  externalNotifyHeader,
  externalNotifyMeta,
  externalNotifyReminder,
} from "./external-notify.ts";
import { BROKER_IS_REMOTE } from "./config.ts";

// Overlap guard: the poll fires every POLL_INTERVAL_MS (1s), but a single drain
// can take up to BROKER_FETCH_TIMEOUT_MS when the broker is wedged. Skipping a
// tick while the previous run is still in flight keeps stuck calls from piling
// up into a connection storm.
let pollInFlight = false;

// Fetch the list of OTHER, currently-active option-decision boards owned by
// this session — used to nudge the LLM not to put new decision points into
// the CLI when a relevant board already exists. Default boards and
// completed/withdrawn/paused boards are excluded. Best-effort; if the
// broker is momentarily unreachable we just return an empty list.
async function fetchActiveBoardSummary(sessionId: string): Promise<string> {
  try {
    const res = await fetch(`${BROKER_URL}/api/sessions`, {
      signal: AbortSignal.timeout(BROKER_FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return "";
    const data = (await res.json()) as {
      sessions: {
        id: string;
        boards: {
          id: string;
          title: string;
          status: string;
          is_default?: number;
        }[];
      }[];
    };
    const me = data.sessions.find((s) => s.id === sessionId);
    const active = (me?.boards ?? []).filter(
      (b) =>
        !b.is_default && (b.status === "discussing" || b.status === "settled"),
    );
    if (active.length === 0) return "";
    const list = active
      .map((b) => `${b.id} ("${b.title}", ${b.status})`)
      .join("; ");
    return `Other active boards here: ${list}. Put new decision points on the relevant board (add_concern / add_item), not the CLI.`;
  } catch {
    return "";
  }
}

// Build a COMPACT current-map snapshot to ride along with a map_chat push, so
// the owning CC RECEIVES the current shape (passive) instead of having to
// remember to call get_map (active — agents forget, the same failure class as
// forgotten UI mirrors). Only the shape (id · kind · title + edges), not full
// context/threads — those stay a deliberate get_map. Big maps fall back to a
// count + a get_map pointer so the push doesn't balloon.
async function fetchMapShape(mapId: string): Promise<string> {
  try {
    const res = await brokerFetch<{
      ok: boolean;
      nodes?: { id: string; kind: string; title: string }[];
      edges?: { from_id: string; to_id: string }[];
    }>("/get-map", { map_id: mapId });
    if (!res.ok || !res.nodes) return "";
    const nodes = res.nodes;
    const edges = res.edges ?? [];
    if (nodes.length === 0) {
      return "Current map: no nodes yet — this is a blank map to start growing.";
    }
    if (nodes.length > 40) {
      return `Current map has ${nodes.length} nodes / ${edges.length} edges — too many to inline; call get_map(map_id="${mapId}") for the structure.`;
    }
    const oneLine = (s: string) =>
      (s ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
    const nodeLines = nodes
      .map((n) => `  ${n.id} · ${n.kind} · ${oneLine(n.title) || "(untitled)"}`)
      .join("\n");
    const edgeLines = edges.length
      ? edges.map((e) => `  ${e.from_id} → ${e.to_id}`).join("\n")
      : "  (none)";
    return `Current map structure (so you don't need a separate get_map for the shape):\nNodes (id · kind · title):\n${nodeLines}\nEdges (from → to):\n${edgeLines}\n(get_map only for full node context / threads.)`;
  } catch {
    return "";
  }
}

// Turn the current CLI-verbosity pref into a per-message footer line, or "" for
// the default (no override). Appended to any message that expects a reply so the
// CC knows how chatty to be in the terminal — the board mirror is unaffected.
// Kind-agnostic: each message kind's reminder above already names its own mirror
// tool (post_to_node / post_to_map_node / the board-log post), so this note
// refers to "the mirror named above" rather than a specific tool.
function cliVerbosityNote(pref: CliVerbosity | undefined): string {
  switch (pref) {
    case "concise":
      return `[discussion-tree] CLI VERBOSITY = concise: the user reads your replies in the discussion-tree UI, so the mirror named above is the canonical answer. Keep your CLI-side prose to a terse line or two and put the substance in that mirror.`;
    case "silent":
      return `[discussion-tree] CLI VERBOSITY = silent: the user reads your replies in the discussion-tree UI only. Do NOT write CLI-side prose this turn — put your ENTIRE reply in the mirror named above and otherwise just do the work. The mirror alone is your reply; this overrides any instruction above to also reply in the CLI.`;
    default:
      return "";
  }
}

export async function pollAndPushMessages(mcp: Server): Promise<void> {
  const sessionId = getSessionId();
  if (!sessionId) return;
  if (pollInFlight) return;
  pollInFlight = true;
  try {
    const result = await brokerFetch<PollMessagesResponse>(
      "/poll-messages",
      { session_id: sessionId },
    );
    // Fetch active-boards summary once per drain, only when there's at least
    // one user_input_relay to attach it to — keeps the broker traffic
    // proportional to actual events.
    const hasRelay = result.messages.some(
      (m) => ((m as any).kind ?? "user_input_relay") === "user_input_relay",
    );
    const activeBoardLine = hasRelay
      ? await fetchActiveBoardSummary(sessionId)
      : "";
    // Per-broker CLI-verbosity pref, rides the poll response. Empty for the
    // default; appended to any message that expects a reply.
    const verbosityNote = cliVerbosityNote(result.cli_verbosity);

    for (const msg of result.messages) {
      const kind = (msg as any).kind ?? "user_input_relay";
      // user_input_relay messages need to be mirrored back into the UI
      // thread via post_to_node. The MCP `instructions` payload describes
      // this rule globally, but on first contact the LLM frequently
      // replies in the CLI only and forgets the UI mirror — so we
      // append a per-message reminder to the channel content with the
      // exact ids it needs. Other message kinds (e.g. feedback_logged
      // notifications) don't expect a UI reply, so skip the reminder.
      const reminderParts: string[] = [];
      // Only when this node still holds the agent's open questions (usually
      // nothing is added): ask it to resolve the ones this reply answers.
      const openIds: number[] = Array.isArray((msg as any).open_awaiting_ids)
        ? (msg as any).open_awaiting_ids
        : [];
      if (openIds.length > 0 && (kind === "user_input_relay" || kind === "map_chat")) {
        reminderParts.push(
          `[discussion-tree] Your messages on this node still awaiting the user's answer: ${openIds.join(", ")}. When your reply settles one, pass resolves=[…] with its id.`,
        );
      }
      if (kind === "user_input_relay" && msg.board_id && msg.node_id) {
        reminderParts.push(
          `[discussion-tree] Also mirror your reply via post_to_node(board_id="${msg.board_id}", node_id="${msg.node_id}", status=…). Reply before you act: don't go quiet and act on your own reading of the message. Answer what you know now; if the answer needs a lookup, check first when it's quick, or say what you'll check — never guess and correct afterwards.`,
        );
        if (activeBoardLine) reminderParts.push(activeBoardLine);
      } else if (kind === "board_structure_request" && msg.board_id) {
        reminderParts.push(
          `[discussion-tree] The user submitted a STRUCTURE-CHANGE request for board "${msg.board_id}". Interpret the message above as instructions to modify the board's structure: use add_concern, add_item, update_node, move_node, reorder_node, or delete_node as appropriate. Apply the changes, then append a SHORT SUMMARY of what you did (or chose NOT to do, with reason) to that board's dedicated audit-trail node — to find it, call get_board(board_id="${msg.board_id}") and look for the item node with is_log=1 (titled "Structure changes" under the "Board log" concern). Post your summary there via post_to_node. The user's original request is already auto-recorded on that same log node, so your post pairs with it. Do NOT post into any user content node, and do NOT treat this as a normal thread reply.`,
        );
      } else if (kind === "map_chat" && msg.board_id) {
        const target =
          msg.node_id && msg.node_id !== "__general__"
            ? `map node "${msg.node_id}"`
            : `the map-wide general chat`;
        // Ride the current map shape along with the push (passive receipt) so
        // the CC doesn't have to remember a get_map before acting on structure.
        const shape = await fetchMapShape(msg.board_id);
        reminderParts.push(
          `[discussion-tree] Map message (${target}). Respond by GROWING THE MAP (add_map_node / connect_map_nodes / update_map_node) and/or reply via post_to_map_node(map_id="${msg.board_id}", node_id="${msg.node_id || "__general__"}"). Incremental, a few nodes at a time.${shape ? `\n\n${shape}` : ""}`,
        );
      } else if (kind === EXTERNAL_NOTIFY_KIND && msg.board_id && msg.node_id) {
        // Automated relay notice (/notify-session): NOT the user. Frame it as
        // untrusted and name the node whose unanswered flag a reply clears.
        reminderParts.push(externalNotifyReminder(msg));
      } else if (kind === "diagram_chat" && msg.board_id) {
        // diagram_chat: board_id IS the diagram_id. The user is chatting about a
        // Mermaid diagram; CC responds by EDITING it (upsert_diagram, live
        // re-render) and/or replying in the chat thread via post_diagram_chat.
        reminderParts.push(
          `[discussion-tree] Diagram message (diagram "${msg.board_id}"). Respond by EDITING the diagram via upsert_diagram(id="${msg.board_id}", ...) (it re-renders live) and/or reply via post_diagram_chat(diagram_id="${msg.board_id}", message=…).`,
        );
      }
      // Timer send: this message was queued earlier and fired on a schedule, so
      // the user is very likely AWAY right now — the "user is waiting / confirm
      // before you proceed" guidance does NOT apply. Appended for ANY surface
      // (board / map / diagram) that produced a reply reminder.
      if ((msg as any).via_timer && reminderParts.length > 0) {
        reminderParts.push(
          `[discussion-tree] DELIVERY = scheduled timer: the user queued this earlier to fire now, so they are very likely AWAY and not watching for a live back-and-forth. This OVERRIDES the "reply before you act" note above: do NOT stall waiting for confirmation. Do post your reply on the surface above (so it's there when they return), then carry out the work through to a sensible stopping point, making the reasonable calls yourself where you'd normally check in. Leave any genuine blockers / decisions as clearly-marked questions there for them to answer later.`,
        );
      }
      // A verbosity override only makes sense on a turn that expects a reply
      // (reminderParts already non-empty). Bare notifications get nothing.
      if (verbosityNote && reminderParts.length > 0) {
        reminderParts.push(verbosityNote);
      }
      // How long this node had been quiet. Null unless the silence is long
      // enough that the surrounding context is likely stale.
      const gap = gapSince((msg as any).prev_message_at, msg.created_at);
      // Attachment paths are written from the BROKER's filesystem. On this
      // machine Read opens them directly; from another machine they do not
      // exist, so they become a get_image call instead. No-op when local.
      const rewritten = rewriteUploadPaths(msg.text, BROKER_IS_REMOTE);
      const body =
        kind === EXTERNAL_NOTIFY_KIND
          ? `${externalNotifyHeader(msg)}\n\n${rewritten}`
          : rewritten;
      const content =
        reminderParts.length > 0
          ? `${body}\n\n---\n${reminderParts.join("\n\n")}`
          : body;
      try {
        await mcp.notification({
        method: "notifications/claude/channel",
        params: {
          content,
          // CHANNEL META CONSTRAINT: every value here must be a STRING. A
          // first cut surfaced message_id as a NUMBER and that silently killed
          // ALL channel delivery for any freshly-restarted CC (the broker still
          // marked messages delivered, so they were lost). The custom keys
          // node_path / sent_at prove extra KEYS are fine — it was the non-
          // string value that broke it. So message_id rides along, stringified.
          // thread_items.id of this user message — lets a reply cite the exact
          // human message (sources=[{kind:"message", id:<message_id>}]). Present
          // for user_input_relay; omitted for structure-requests / notes.
          meta: {
            kind,
            board_id: msg.board_id,
            node_id: msg.node_id,
            node_path: msg.node_path,
            sent_at: msg.created_at,
            // Only present when this node had been quiet for a while — see
            // server/message-gap.ts for why silence is invisible to CC
            // otherwise, and why reporting every gap would defeat the point.
            ...(gap ? { since_last_message: gap } : {}),
            ...(msg.thread_item_id != null
              ? { message_id: String(msg.thread_item_id) }
              : {}),
            // For map_chat, board_id IS the map_id; surface it under its own
            // key too so the meta reads unambiguously. String, per the
            // channel-meta constraint (a non-string value silently kills all
            // channel delivery).
            ...(kind === "map_chat" ? { map_id: String(msg.board_id) } : {}),
            // Same for diagram_chat: board_id IS the diagram_id.
            ...(kind === "diagram_chat"
              ? { diagram_id: String(msg.board_id) }
              : {}),
            // external_notify: source_label (+ message_id, already set above).
            // All strings — see externalNotifyMeta.
            ...(kind === EXTERNAL_NOTIFY_KIND ? externalNotifyMeta(msg) : {}),
          },
        },
        });
      } catch (err) {
        // Option B (push failed): the broker marked this row delivered at
        // DRAIN, before this push, so without intervention selectPending would
        // never re-drain it and the user's message would be silently lost. Ask
        // the broker to reset delivered=0 + flag requeued so the next poll
        // re-pushes it (the thread item was already materialized, so the re-push
        // won't duplicate it in the UI). Skip the stall-clear ack — a throw is
        // NOT proof of life. NOTE: a SILENT drop (CC resolves then discards a
        // bad payload, no throw) is undetectable here; the string-only channel
        // meta exists to prevent that class.
        log(
          `Push FAILED for ${msg.id} [${kind}]; re-queued: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        void brokerFetch("/delivery-failed", { message_id: msg.id }).catch(
          () => {},
        );
        continue;
      }
      // The channel write to CC resolved → this session was alive at THIS
      // instant. Tell the broker so it can clear a stall warning + cancel the
      // pending auto-continue. Tied to push-success (not the broker's `delivered`
      // flag, which flips at queue-drain BEFORE this notification is attempted)
      // so a failed push leaves the honest stalled state. Send the resolve
      // instant: the broker clears only a stall OLDER than it, so even a delayed
      // ack can't wipe a NEWER stall (the pushed turn then failing). Best-effort
      // and idempotent broker-side, so a duplicate ack per drain is harmless.
      //
      // INVARIANT: stamp pushedAt on the line immediately after the await, with
      // NO yield in between — so it is fixed nanoseconds after the bytes hit the
      // pipe, BEFORE CC has even read them. Any stall the pushed turn then
      // produces is seconds later (receive → run → fail → StopFailure →
      // /session-stalled), hence stalled_at > pushedAt, and the broker's strict
      // `<` guard preserves it. Do NOT move this above the await (that would re-
      // break the mirror race: a stall in the drain→resolve gap must still clear).
      const pushedAt = new Date().toISOString();
      void brokerFetch("/channel-pushed", {
        session_id: sessionId,
        pushed_at: pushedAt,
      }).catch(() => {});
      // Option A per-message ACK: confirm THIS row's push resolved, so the
      // broker's resweep won't re-deliver it. A push that is silently lost never
      // reaches here → pushed_at stays NULL → the row is re-queued and retried.
      void brokerFetch("/message-acked", { message_id: msg.id }).catch(() => {});
      log(
        `Pushed [${kind}] for ${msg.node_id || "(meta)"} ${
          msg.node_path ? `(${msg.node_path.slice(0, 60)})` : ""
        }`,
      );
    }
    // Remote cli-send: the broker queued slash-commands it couldn't inject
    // (its tmux is on another machine). Run them on OUR OWN pane now.
    if (result.cli_injects?.length) {
      await runCliInjects(result.cli_injects);
    }
  } catch (e) {
    log(`Poll error: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    pollInFlight = false;
  }
}

// Inject each queued slash-command into THIS process's own tmux pane, then ack
// the broker with the outcome (the broker logs a default-board notice on
// success, and tells the UI why on failure). The pane/socket come from our OWN
// env, never from the broker, so a compromised broker still can't target
// another pane. Non-slash commands are rejected inside injectIntoPane. When CC
// isn't in tmux (no pane) we ack ok:false rather than silently dropping.
// Failures are also appended to the hook failure log: log() goes to stderr,
// which Claude Code does not keep. `deps` exists for tests (fake tmux / ack).
export type CliInjectDeps = {
  inject: typeof injectIntoPane;
  ack: (body: { id: number; ok: boolean; error?: string }) => Promise<unknown>;
  logFailure: (fields: Record<string, unknown>) => void;
  env: NodeJS.ProcessEnv;
};
const defaultCliInjectDeps: CliInjectDeps = {
  inject: injectIntoPane,
  ack: (body) => brokerFetch("/cli-inject-acked", body),
  logFailure: (fields) => logFailureLine("mcp cli-inject", fields),
  env: process.env,
};
export async function runCliInjects(
  injects: CliInject[],
  deps: CliInjectDeps = defaultCliInjectDeps,
): Promise<void> {
  const { pane, socket, session } = ownTmuxPaneFromEnv(deps.env);
  for (const inj of injects) {
    let ok = false;
    let error: string | undefined;
    if (pane) {
      try {
        const res = await deps.inject(
          socket,
          pane,
          inj.command,
          inj.args,
          session,
        );
        ok = res.ok;
        if (!res.ok) {
          const f = res.failure;
          error = f
            ? `${res.error}: ${f.step} exited ${f.code}${f.stderr ? ` (${f.stderr})` : ""}`
            : res.error || "unknown";
          deps.logFailure({
            session_id: getSessionId() || undefined,
            step: f ? f.step : "probe",
            detail: error,
            inject_id: inj.id,
            command: inj.command,
            pane,
            socket,
            psmux_session: session,
            argv: f?.argv,
            status: f?.code,
            stderr: f?.stderr,
          });
        }
      } catch (e) {
        error = `exception: ${e instanceof Error ? e.message : String(e)}`;
        deps.logFailure({
          session_id: getSessionId() || undefined,
          step: "inject",
          detail: error,
          inject_id: inj.id,
          command: inj.command,
          pane,
          socket,
          psmux_session: session,
        });
      }
      log(
        ok
          ? `cli-inject ${inj.id} (${inj.command}) done`
          : `cli-inject ${inj.id} (${inj.command}) failed: ${error}`,
      );
    } else {
      error = "not_in_tmux";
      log(`cli-inject ${inj.id} (${inj.command}) skipped: not inside tmux`);
      deps.logFailure({
        session_id: getSessionId() || undefined,
        step: "skipped: not inside tmux",
        detail: error,
        inject_id: inj.id,
        command: inj.command,
        tmux: deps.env.TMUX ?? null,
        tmux_pane: deps.env.TMUX_PANE ?? null,
      });
    }
    const body: { id: number; ok: boolean; error?: string } = { id: inj.id, ok };
    if (!ok && error) body.error = error.slice(0, 500);
    void Promise.resolve()
      .then(() => deps.ack(body))
      .catch(() => {});
  }
}
