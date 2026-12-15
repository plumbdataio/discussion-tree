import React, { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, Clock, Cog, ScrollText, Shrink, Wand2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { showToast } from "./Toast.tsx";
import { AwaitingListButton } from "./AwaitingListButton.tsx";
import type {
  Activity,
  BoardThreadDelta,
  BoardView,
} from "../../shared/types.ts";
import { ActivityBadge } from "./ActivityBadge.tsx";
import { AppLayout } from "./AppShell.tsx";
import { BoardStructureRequestModal } from "./BoardStructureRequestModal.tsx";
import { CliCommandButton } from "./CliCommandButton.tsx";
import { ContextMeter } from "./ContextMeter.tsx";
import { UsageLimitsChip } from "./UsageLimitsChip.tsx";
import { ModelChip } from "./ModelChip.tsx";
import { useUsageLimits } from "../utils/usageLimits.ts";
import { useSessionModel } from "../utils/sessionModel.ts";
import { ConcernColumn } from "./ConcernColumn.tsx";
import { DefaultBoardLayout } from "./DefaultBoardLayout.tsx";
import {
  applyFavoriteAdded,
  applyFavoriteRemoved,
  loadFavoritesForSession,
} from "../utils/favorites.ts";
import {
  consumePendingJump,
  getPendingJump,
  jumpToAnchor,
  subscribePendingJump,
} from "../utils/anchorJump.ts";
import { NodeStatusFilterButton } from "./NodeStatusFilterButton.tsx";
import { TimelineModal } from "./TimelineModal.tsx";
import { buildTimelineEntries } from "../utils/timeline.ts";
import { BoardSettingsPanel } from "./BoardSettingsPanel.tsx";
import { BoardNavButtons } from "./BoardNavButtons.tsx";
import {
  isNodeVisible,
  isNodeVisibleWithUnread,
  useNodeStatusFilter,
  useNodeUnreadOverride,
} from "../utils/nodeStatusFilter.ts";
import { postSubmitAnswer } from "../utils/api.ts";
import { maxThreadItemId, mergeBoardDelta } from "../utils/boardDelta.ts";
import { readBoardCache, scheduleBoardCacheWrite } from "../utils/boardCache.ts";
import { setImageDims } from "../utils/imageDims.ts";
import { useLiveSocket } from "../utils/liveSocket.ts";
import { openScheduledList } from "../utils/scheduledList.ts";
import { translateError } from "../utils/errors.ts";
import { buildTree } from "../utils/tree.ts";
import { useDocumentTitle } from "../utils/useDocumentTitle.ts";
import { boardTitle } from "../utils/boardTitle.ts";
import { isUnreadThreadItem, countsAsUnreadSource } from "../utils/threadSource.ts";

// boardId is passed as a prop (not read from the URL internally) so this
// component does NOT need a `key` to re-mount on navigation. All data
// effects below depend on boardId, so they re-run on a prop change while
// the component instance — and the Sidebar / header it renders — stays
// mounted. Re-mounting was what caused the full-page white flash on board
// switches.
export function BoardApp({ boardId }: { boardId: string | null }) {
  const { t } = useTranslation();
  // Bumped by the awaiting-update broadcast so the header's awaiting count
  // refetches (that list spans the session's other boards too).
  const [awaitingTick, setAwaitingTick] = useState(0);
  const [data, setData] = useState<BoardView | null>(null);
  // Per-account 5h/7d usage for THIS board's owner session (its subscription),
  // fed by the Sidebar's poll via the shared per-session store. null until the
  // board loads / the owner has reported.
  const usageLimits = useUsageLimits(data?.board.session_id ?? null);
  const sessionModel = useSessionModel(data?.board.session_id ?? null);
  const [error, setError] = useState<string | null>(null);
  const [flashingNodes, setFlashingNodes] = useState<Set<string>>(new Set());
  const [activitiesBySession, setActivitiesBySession] = useState<
    Record<string, Activity | null>
  >({});
  const [structureRequestOpen, setStructureRequestOpen] = useState(false);
  const [timelineOpen, setTimelineOpen] = useState(false);
  // Tracks whether the (mobile) horizontally-scrolling header has content
  // hidden to either side. Drives the faint left/right arrow affordances
  // injected via CSS `::before` / `::after`. Re-evaluated on scroll, on
  // header resize, and on every data fetch (chip set can change).
  const [headerCanLeft, setHeaderCanLeft] = useState(false);
  const [headerCanRight, setHeaderCanRight] = useState(false);
  const headerRef = useRef<HTMLElement | null>(null);
  // Flash timers for CC-authored updates. Held in a ref (not effect-local) so
  // the WS message handler can schedule them while a single unmount effect
  // clears them — no setState into a torn-down tree.
  const flashTimers = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  // Per-status node filter — read here so the hook order is stable
  // across the early-return branches below. The downstream filtering
  // happens after `data` is known to be present. Keyed by boardId so
  // each board keeps its own filter (boardId is the URL board id, the
  // same value the BoardSettingsPanel filter below is keyed on).
  const [nodeStatusFilter] = useNodeStatusFilter(boardId ?? "");
  // "Show unread even if the status filter would hide it" toggle + a STICKY set
  // of the nodes that toggle has revealed. Once a filtered-out node is shown for
  // having unread, it stays shown even after the unread clears — otherwise
  // reading it would make it vanish out from under the user mid-view. The set is
  // reset only on board change or when the toggle flips (not on every read-clear)
  // so the visible list is stable while the user is looking at it.
  const [unreadOverride] = useNodeUnreadOverride(boardId ?? "");
  const unreadStickyRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    unreadStickyRef.current = new Set();
  }, [boardId, unreadOverride]);
  useEffect(() => {
    if (!unreadOverride || !data) return;
    const sticky = unreadStickyRef.current;
    for (const n of data.nodes) {
      if (n.kind !== "item") continue;
      if (isNodeVisible(n.status, nodeStatusFilter)) continue;
      const hasUnread = (data.threads[n.id] ?? []).some(
        (it) => isUnreadThreadItem(it),
      );
      if (hasUnread) sticky.add(n.id);
    }
  }, [data, unreadOverride, nodeStatusFilter]);

  // Always holds the board id currently in the URL. A fetch (or WS-nudged
  // refetch) started for board A can resolve AFTER the user has navigated to
  // board B — on a busy board this races constantly, and a late A-response
  // that calls setData would clobber B's data, leaving the user stuck viewing
  // A under B's URL (the exact "jumped to a different board" bug). Guarding
  // every setData in fetchBoard on `boardIdRef.current === boardId` drops those
  // stale responses. Updated on every render so it never lags the URL.
  const boardIdRef = useRef(boardId);
  boardIdRef.current = boardId;
  // The view the incremental path merges into. Mirrors `data`, but is also
  // written synchronously by commitView so back-to-back deltas each build on
  // the previous merge rather than on a not-yet-rendered state.
  const dataRef = useRef<BoardView | null>(data);
  dataRef.current = data;
  // Bumped whenever a full fetch starts. A delta that was requested before a
  // full fetch began is dropped: the full view is at least as new.
  const fullGenRef = useRef(0);

  const fetchBoard = useCallback(async () => {
    if (!boardId) return;
    fullGenRef.current++;
    try {
      const res = await fetch(`/api/board/${boardId}`);
      // Navigated away while the request was in flight — drop the response.
      if (boardIdRef.current !== boardId) return;
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        setError(translateError(t, j, `HTTP ${res.status}`));
        return;
      }
      const view = (await res.json()) as BoardView;
      if (boardIdRef.current !== boardId) return;
      // Populate the image-dims store BEFORE setData so the <img> renderers
      // have each uploaded image's aspect box on the very first paint of the
      // new data (see web/utils/imageDims.ts).
      setImageDims(view.image_dims);
      dataRef.current = view;
      setData(view);
      // Persist for next cold start (iOS tab eviction / hard reload).
      // Coalesced: see scheduleBoardCacheWrite.
      scheduleBoardCacheWrite(boardId, view);
    } catch (e) {
      if (boardIdRef.current !== boardId) return;
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [boardId, t]);

  // Incremental refresh for live thread / status / read-state / owner-state
  // events: fetch only what changed since the newest item held and merge it in
  // (web/utils/boardDelta.ts). A full /api/board/<id> is MBs on a big board —
  // re-downloading it per post was what made a post take ~30s on 4G. Single
  // flight: events arriving while one is in flight collapse into one rerun.
  // Falls back to fetchBoard when the view is missing / for another board, the
  // delta mentions an unknown node (structure changed), or the request fails.
  const deltaInFlightRef = useRef<Promise<void> | null>(null);
  const deltaAgainRef = useRef(false);
  const syncDelta = useCallback((): Promise<void> => {
    if (!boardId) return Promise.resolve();
    if (deltaInFlightRef.current) {
      deltaAgainRef.current = true;
      return deltaInFlightRef.current;
    }
    const run = async () => {
      do {
        deltaAgainRef.current = false;
        const view = dataRef.current;
        if (!view || view.board.id !== boardId) {
          void fetchBoard();
          return;
        }
        const after = maxThreadItemId(view);
        const gen = fullGenRef.current;
        let delta: BoardThreadDelta;
        try {
          const res = await fetch(
            `/api/board/${boardId}/threads?after=${after}`,
          );
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          delta = (await res.json()) as BoardThreadDelta;
        } catch {
          if (boardIdRef.current === boardId) void fetchBoard();
          return;
        }
        if (boardIdRef.current !== boardId) return;
        if (gen !== fullGenRef.current) continue; // a full fetch superseded it
        const latest = dataRef.current;
        if (!latest || latest.board.id !== boardId) return;
        const merged = mergeBoardDelta(latest, delta, after);
        if (!merged) {
          void fetchBoard();
          return;
        }
        // Nothing changed (mergeBoardDelta handed back the same view): no
        // re-render, no cache write.
        if (merged === latest) continue;
        setImageDims(delta.image_dims);
        dataRef.current = merged;
        setData(merged);
        scheduleBoardCacheWrite(boardId, merged);
      } while (deltaAgainRef.current);
    };
    const p = run().finally(() => {
      deltaInFlightRef.current = null;
    });
    deltaInFlightRef.current = p;
    return p;
  }, [boardId, fetchBoard]);

  useEffect(() => {
    if (!boardId) {
      setError(t("errors.not_found"));
      return;
    }
    // Clear a previous board's error so it can't linger over the new one.
    setError(null);
    // A delta still in flight belongs to the previous board (it drops its own
    // result); don't let it swallow this board's first delta request.
    deltaInFlightRef.current = null;
    deltaAgainRef.current = false;
    // Stale-while-revalidate: render the cached snapshot immediately so
    // a reloaded tab has something on screen before the network round-
    // trip completes, then overwrite once the fresh fetch lands. On a board
    // SWITCH, `prev` still holds the PREVIOUS board's data, so prefer the new
    // board's cache instead of keeping it — otherwise the old board renders
    // under the new URL until the fetch resolves.
    let cancelled = false;
    readBoardCache(boardId).then((cached) => {
      if (cancelled || !cached) return;
      // The cached snapshot carries its own image_dims (it's a BoardView) —
      // feed them too so a cold-start render reserves image boxes as well.
      setImageDims(cached.image_dims);
      setData((prev) => (prev && prev.board.id === boardId ? prev : cached));
    });
    fetchBoard();
    return () => {
      cancelled = true;
    };
  }, [boardId, fetchBoard, t]);

  // Load the anchor (favorites) set for the board owner the moment we
  // know who owns it. The ThreadMessage rows subscribe to the store so
  // any cached pins show up the instant they render.
  useEffect(() => {
    const sid = data?.board?.session_id;
    if (!sid) return;
    loadFavoritesForSession(sid, true);
  }, [data?.board?.session_id]);

  // Timers for the jump node-flash (see the pulse in the consume effect
  // below). Held in a ref so a board switch / unmount clears them without
  // leaking a setState into a torn-down tree — same discipline as the WS
  // incoming-message flash above.
  const jumpFlashTimers = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  useEffect(() => {
    const timers = jumpFlashTimers.current;
    return () => {
      for (const h of timers) clearTimeout(h);
      timers.clear();
    };
  }, []);

  // Port of the map's timeline focus-flash: after a jump lands on a message,
  // pulse the FRAME of the node that holds it so the user can see which card
  // it lives in. Reuses the board's existing `.item-card.flashing` pulse (the
  // same glow a new CC message triggers). Used for BOTH the timeline modal and
  // the anchor (bookmark) list, since both funnel through the consume effect.
  const flashNode = useCallback((nodeId: string) => {
    setFlashingNodes((prev) => {
      const next = new Set(prev);
      next.add(nodeId);
      return next;
    });
    const handle = setTimeout(() => {
      jumpFlashTimers.current.delete(handle);
      setFlashingNodes((prev) => {
        const next = new Set(prev);
        next.delete(nodeId);
        return next;
      });
    }, 1600);
    jumpFlashTimers.current.add(handle);
  }, []);

  // Consume any pending anchor jump targeting this board: scroll the matching
  // thread item into view, pulse-highlight the message, and flash the frame of
  // the node it belongs to. Runs whenever the board's data changes (= initial
  // load, hot board switch) and whenever the jump channel notifies (= same-board
  // click in the timeline / bookmark modal).
  //
  // The jump is consumed only once its target is actually on the page. Taking
  // it upfront looked equivalent and wasn't: arriving from another board, this
  // effect re-runs the moment boardId changes while `data` still holds the
  // PREVIOUS board, so the jump was consumed against a page that could not
  // contain it and was gone by the time the right thread rendered. Leaving it
  // pending lets the data-arrival run of this effect pick it up.
  useEffect(() => {
    if (!boardId || !data) return;
    const tryConsume = () => {
      const pendingJump = getPendingJump();
      if (!pendingJump || pendingJump.boardId !== boardId) return;
      const tid = pendingJump.threadItemId;
      const targetNode = pendingJump.nodeId;
      // Two rAFs so the layout has had a chance to settle: data →
      // render → paint → measure.
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          if (tid == null) {
            // Node deep link: bring the node's card into view and flash it.
            // The default board has no per-node cards; there the board itself
            // is the target, so opening it is all there is to do.
            if (!targetNode) return;
            const card = document.querySelector(
              `.item-card[data-node-id="${CSS.escape(targetNode)}"]`,
            ) as HTMLElement | null;
            consumePendingJump(boardId);
            if (!card) {
              // Not on the page: filtered out by the status filter, or a
              // node id that does not exist on this board.
              if (!data.board.is_default) showToast(t("deep_link.node_hidden"));
              return;
            }
            card.scrollIntoView({
              behavior: "instant",
              inline: "center",
              block: "nearest",
            });
            flashNode(targetNode);
            return;
          }
          const el = document.querySelector(
            `[data-thread-item-id="${tid}"]`,
          ) as HTMLElement | null;
          if (!el) return;
          consumePendingJump(boardId);
          // Instant jump (no smooth animation) — a long thread made the smooth
          // scroll take ~1s and feel like waiting. The highlight still marks it.
          el.scrollIntoView({ behavior: "instant", block: "center" });
          el.classList.add("highlight-jump");
          setTimeout(() => {
            el.classList.remove("highlight-jump");
          }, 2000);
          // Flash the enclosing node card too (concern boards only — the
          // default board's single thread has no per-node card to frame).
          const card = el.closest("[data-node-id]") as HTMLElement | null;
          const nodeId = card?.getAttribute("data-node-id");
          if (nodeId) flashNode(nodeId);
        });
      });
    };
    tryConsume();
    return subscribePendingJump(tryConsume);
  }, [boardId, data, flashNode, t]);

  // Initial board position: when a CONCERN board first opens, bring the most
  // relevant node into horizontal view — the node holding the OLDEST unread CC
  // message if anything is unread (the first thing to read), otherwise the node
  // holding the LATEST message. Fires ONCE per board open (a ref guards against
  // WS data updates re-yanking the view) and never for the default board or the
  // structure-change log node. It positions the COLUMN only — deliberately not
  // the thread inside the card, since a hidden mid-thread scroll reads as "why
  // isn't this at the bottom?".
  const initialPositionedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!boardId || !data) return;
    if (data.board.id !== boardId) return; // wait for THIS board's data
    if (initialPositionedRef.current === boardId) return; // once per open
    initialPositionedRef.current = boardId;
    // A deep link / bookmark jump decides the position instead.
    if (getPendingJump()?.boardId === boardId) return;
    if (data.board.is_default) return; // default board keeps its own behavior

    // The structure-change log node(s) are not a discussion topic — exclude.
    const logNodeIds = new Set(
      data.nodes.filter((n) => n.is_log === 1).map((n) => n.id),
    );
    // Only consider nodes whose card is actually rendered — that respects the
    // status filter (filtered-out nodes have no card), so we never target a node
    // the user can't see and then silently no-op. (Effects run after commit, so
    // the cards for THIS data are already in the DOM here.)
    const renderedNodeIds = new Set(
      Array.from(
        document.querySelectorAll(".board-container .item-card[data-node-id]"),
      ).map((el) => el.getAttribute("data-node-id")),
    );
    // created_at is an ISO string, so lexicographic compare = chronological.
    let oldestUnread: { nodeId: string; at: string } | null = null;
    let latest: { nodeId: string; at: string } | null = null;
    for (const [nodeId, items] of Object.entries(data.threads)) {
      if (logNodeIds.has(nodeId) || !renderedNodeIds.has(nodeId)) continue;
      for (const it of items) {
        if (!latest || it.created_at > latest.at) {
          latest = { nodeId, at: it.created_at };
        }
        if (isUnreadThreadItem(it)) {
          if (!oldestUnread || it.created_at < oldestUnread.at) {
            oldestUnread = { nodeId, at: it.created_at };
          }
        }
      }
    }
    const targetNodeId = (oldestUnread ?? latest)?.nodeId;
    if (!targetNodeId) return;

    // Center the target column horizontally, no vertical move, no animation.
    // (Center, not left edge: the eye lands at the viewport centre on a jump, so
    // a left-edge target forces a gaze shift, and centring also keeps the
    // neighbouring columns visible so the node's relation to them reads.)
    // A heavy board keeps reflowing after first paint (late markdown / image
    // loads in earlier columns shift the target), so re-assert each frame until
    // the position stops moving or ~800ms passes — and bail the instant the user
    // scrolls so we never fight them for the viewport.
    const sel = `.item-card[data-node-id="${CSS.escape(targetNodeId)}"]`;
    let aborted = false;
    const stop = () => {
      aborted = true;
    };
    const scroller = document.querySelector(".board-container");
    scroller?.addEventListener("wheel", stop, { passive: true });
    scroller?.addEventListener("touchstart", stop, { passive: true });
    window.addEventListener("keydown", stop);
    const cleanup = () => {
      scroller?.removeEventListener("wheel", stop);
      scroller?.removeEventListener("touchstart", stop);
      window.removeEventListener("keydown", stop);
    };
    const startedAt = performance.now();
    let lastLeft = NaN;
    let stableFrames = 0;
    let rafId = 0;
    const settle = () => {
      if (aborted) return cleanup();
      const card = document.querySelector(sel) as HTMLElement | null;
      if (!card || !document.querySelector(".board-container")) return cleanup();
      card.scrollIntoView({
        behavior: "instant",
        inline: "center",
        block: "nearest",
      });
      const left = card.getBoundingClientRect().left;
      stableFrames = Math.abs(left - lastLeft) < 1 ? stableFrames + 1 : 0;
      lastLeft = left;
      if (stableFrames < 2 && performance.now() - startedAt < 800) {
        rafId = requestAnimationFrame(settle);
      } else {
        cleanup();
      }
    };
    rafId = requestAnimationFrame(() => {
      rafId = requestAnimationFrame(settle);
    });
    // Deterministic teardown: React runs this on unmount, board switch, AND a
    // same-board data refresh (the `data` dep). The first two are the point —
    // kill the rAF chain + drop listeners so a stale board's loop can't run
    // against the next board and the window keydown listener can't leak. A
    // same-board refresh mid-settle also stops the loop early; that's fine — the
    // target is already placed and the next invocation short-circuits at the ref
    // guard (no re-position, no duplicate loop).
    return () => {
      aborted = true;
      cancelAnimationFrame(rafId);
      cleanup();
    };
  }, [boardId, data]);

  // Browser-tab breadcrumb title so external trackers (Clockify auto-tracker,
  // tab strip, history) get something more useful than the bare app name.
  // Shared hook — same format on every page.
  useDocumentTitle([
    data?.owner_session_name,
    data ? boardTitle(data.board, t) : undefined,
  ]);

  // Clear any pending flash timer on unmount / board switch so a fired timer
  // can't push state into a torn-down tree.
  useEffect(
    () => () => {
      for (const h of flashTimers.current) clearTimeout(h);
      flashTimers.current.clear();
    },
    [],
  );

  // Live feed for this board. useLiveSocket owns the whole socket lifecycle:
  // backoff reconnection, the Page Lifecycle freeze/resume dance, and a resync
  // on every (re)connect. That last part is the point — a board page has NO
  // polling fallback, so a socket that died silently used to leave the UI
  // frozen on stale data until the user reloaded by hand.
  const handleWsMessage = useCallback(
    (msg: any) => {
      if (msg) {
        if (
          msg.type === "thread-update" &&
          countsAsUnreadSource(msg.source) &&
          typeof msg.node_id === "string" &&
          // The default board's single thread has no flash styling; setting
          // the state there only re-rendered the board twice per CC post.
          !dataRef.current?.board.is_default
        ) {
          const id: string = msg.node_id;
          setFlashingNodes((prev) => {
            const next = new Set(prev);
            next.add(id);
            return next;
          });
          const handle = setTimeout(() => {
            flashTimers.current.delete(handle);
            setFlashingNodes((prev) => {
              const next = new Set(prev);
              next.delete(id);
              return next;
            });
          }, 1500);
          flashTimers.current.add(handle);
        }
        if (
          msg.type === "thread-update" ||
          msg.type === "status-update" ||
          msg.type === "unread-update" ||
          msg.type === "board-status-update" ||
          msg.type === "scheduled-messages-update"
        ) {
          // New messages, node / board status, read state and pending timer
          // sends are all in the incremental delta — no full board download.
          void syncDelta();
          return;
        } else if (msg.type === "awaiting-update") {
          setAwaitingTick((n) => n + 1);
        } else if (msg.type === "activity") {
          const sid: string = msg.session_id;
          setActivitiesBySession((prev) => ({
            ...prev,
            [sid]: msg.activity ?? null,
          }));
          // NOTE: the sidebar's pd-activity-update is dispatched SOLELY by
          // GlobalBanner now (its always-on socket covers every page). Forwarding
          // here too would mean two independent sockets feeding the same event —
          // ordering is only guaranteed within one socket, so a quick
          // working→clear could land out of order and strand the spinner.
          return; // activity events don't affect board data
        } else if (msg.type === "sidebar-refresh") {
          // The sidebar refetch for this (and for the stall / compacting /
          // bg-task / schedule-marker updates below) is nudged by GlobalBanner,
          // whose socket is open on every page. Dispatching it here as well
          // made every such event fetch /api/sessions twice.
          return;
        } else if (msg.type === "session-stall-update") {
          // A session stalled on an API error (StopFailure) or recovered: the
          // header's owner_stalled chip rides on the delta.
          void syncDelta();
          return;
        } else if (msg.type === "session-compacting-update") {
          // A session started or finished compacting its context: the header's
          // owner_compacting chip rides on the delta.
          void syncDelta();
          return;
        } else if (msg.type === "bg-tasks-update") {
          // The board header shows owner_bg_task_count — otherwise clearing
          // the counter leaves the header chip stale until a manual reload.
          // The count is an owner field of the incremental delta.
          void syncDelta();
          return;
        } else if (msg.type === "session-reattached") {
          // Owner liveness / cli-send capability may have changed — both are
          // owner fields of the delta.
          void syncDelta();
          return;
        } else if (
          msg.type === "subagent-update" ||
          msg.type === "global-banner-update" ||
          msg.type === "backup-health-update"
        ) {
          // Broadcast to every socket but carried by nothing in the board
          // view (GlobalBanner / the sidebar own them). These used to fall
          // through to a full board refetch on every open board.
          return;
        } else if (msg.type === "schedule-marker-update") {
          // A scheduled-send marker was set or cleared — it rides on the
          // sidebar's /api/sessions payload (scheduled_send_at), which
          // GlobalBanner nudges. No board-level data depends on it.
          return;
        } else if (msg.type === "favorite-added" && msg.favorite) {
          // Update the local anchor store; don't trigger a board re-fetch.
          applyFavoriteAdded(msg.favorite);
          return;
        } else if (
          msg.type === "favorite-removed" &&
          typeof msg.thread_item_id === "number"
        ) {
          applyFavoriteRemoved(msg.thread_item_id);
          return;
        }
      }
      // Structural or unknown events (node add / delete / move / edit, board
      // closed / owner changed, …): the full view.
      fetchBoard();
    },
    [fetchBoard, syncDelta],
  );

  const wsConnected = useLiveSocket({
    channel: boardId,
    onResync: fetchBoard,
    onMessage: handleWsMessage,
  });

  // Watch the header for "is there content out of view?" so the CSS-level
  // arrow affordances only show when there's actually somewhere to flick.
  // Reruns when the board data changes — chips (activity / context-meter /
  // structure-request button) come and go with the data.
  useEffect(() => {
    const el = headerRef.current;
    if (!el) return;
    const check = () => {
      const left = el.scrollLeft > 1;
      const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
      setHeaderCanLeft((prev) => (prev === left ? prev : left));
      setHeaderCanRight((prev) => (prev === right ? prev : right));
    };
    check();
    el.addEventListener("scroll", check, { passive: true });
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => {
      el.removeEventListener("scroll", check);
      ro.disconnect();
    };
  }, [data]);

  const handleSubmit = useCallback(
    async (nodeId: string, text: string) => {
      if (!boardId) throw new Error("no board");
      const res = await postSubmitAnswer(boardId, nodeId, text);
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        // Translate broker-side i18n error codes via t() so the user sees the
        // failure reason in their preferred language.
        throw new Error(translateError(t, j, `HTTP ${res.status}`));
      }
      // Pull the delivered message in BEFORE resolving: the composer drops its
      // tentative "sending" bubble when this promise settles, so the real
      // item should already be on screen by then (no gap, no duplicate). The
      // WS thread-update usually got there first; this is then a no-op delta.
      await syncDelta();
    },
    [boardId, syncDelta, t]
  );

  if (error) {
    return (
      <AppLayout
        header={
          <header className="header">
            <span className="breadcrumb">{t("header.back_to_session")}</span>
          </header>
        }
      >
        <div className="error">{error}</div>
      </AppLayout>
    );
  }
  // `data` can momentarily belong to the PREVIOUS board right after a switch
  // (state lags the boardId prop by a render, and an in-flight refetch may not
  // have landed yet). Never render a mismatched board — show the loading shell
  // until THIS board's data arrives. This is the last line of defense behind
  // the fetchBoard staleness guard against "content shows a different board
  // than the URL".
  if (!data || data.board.id !== boardId) {
    // Render the same header shell as the loaded board — only the main pane
    // shows "loading" — so a navigation doesn't blank it. (The sidebar itself
    // is persistent in AppShell and never reloads on navigation.)
    return (
      <AppLayout
        header={
          <header className="header">
            <span className="breadcrumb">{t("header.back_to_session")}</span>
            <h1>{t("sidebar.loading")}</h1>
          </header>
        }
      >
        <div className="map-missing">{t("sidebar.loading")}</div>
      </AppLayout>
    );
  }

  const childrenByParent = buildTree(data.nodes);
  // Hide the per-board structure-change log concern from the main
  // concerns row — its content lives inside the
  // BoardStructureRequestModal instead, so it shouldn't add noise to
  // the user's actual discussion topics.
  const concerns = (childrenByParent.get(null) ?? []).filter(
    (c) => c.is_log !== 1,
  );

  // Per-status node filter (header dropdown). Walk the children map
  // and drop items whose status the user has unchecked. Concerns are
  // never filtered out individually — the rule is "hide a concern only
  // when every item under it has been filtered away" so an empty
  // concern with no items at all stays visible.
  //
  // (nodeStatusFilter hook was hoisted to the top of the component
  // alongside the other hooks; reading it here is a plain object
  // access.)
  const filteredChildrenByParent = (() => {
    const next = new Map<string | null, typeof concerns>();
    for (const [parent, kids] of childrenByParent) {
      next.set(
        parent,
        kids.filter((n) => {
          if (n.kind !== "item") return true;
          const hasUnread = (data.threads[n.id] ?? []).some(
            (it) => isUnreadThreadItem(it),
          );
          return isNodeVisibleWithUnread(
            n.status,
            nodeStatusFilter,
            unreadOverride,
            hasUnread,
            unreadStickyRef.current.has(n.id),
          );
        }),
      );
    }
    return next;
  })();
  const visibleConcerns = concerns.filter((c) => {
    const kids = childrenByParent.get(c.id) ?? [];
    if (kids.length === 0) return true; // empty concern: keep visible
    return (filteredChildrenByParent.get(c.id) ?? []).length > 0;
  });
  // Count unread Claude responses in the structure-change log so the
  // modal trigger can advertise that there's something new to read.
  const logItem = data.nodes.find(
    (n) => n.is_log === 1 && n.kind === "item",
  );
  const logUnreadCount = logItem
    ? (data.threads[logItem.id] ?? []).filter(
        (it) => isUnreadThreadItem(it),
      ).length
    : 0;
  const ownerAlive = data.owner_alive !== false; // default to true if undefined (legacy)

  // Pick the activity belonging to this board's owning session, falling back to
  // the board view's initial value if the WS hasn't delivered one yet.
  const ownerSessionId = data.board.session_id;
  const sessionActivity = activitiesBySession[ownerSessionId];
  const activeActivity: Activity | null =
    sessionActivity !== undefined ? sessionActivity : data.activity ?? null;
  const isRelevant =
    !!activeActivity &&
    (!activeActivity.board_id || activeActivity.board_id === data.board.id);
  const headerActivity =
    isRelevant && !activeActivity!.node_id ? activeActivity : null;
  const nodeActivity =
    isRelevant && activeActivity!.node_id ? activeActivity : null;

  return (
    <AppLayout
      header={
        <header
          ref={headerRef}
          className={
            "header" +
            (headerCanLeft ? " can-scroll-left" : "") +
            (headerCanRight ? " can-scroll-right" : "")
          }
        >
        <a
          className="breadcrumb"
          href={"/session/" + data.board.session_id}
        >
          {t("header.back_to_session")}
        </a>
        <h1>
          {boardTitle(data.board, t)}
        </h1>
        {/* The default board is one flat thread with no timeline modal, so its
            running message count sits beside the title. Real messages only —
            system rows (status changes etc.) are not counted. */}
        {Boolean(data.board.is_default) && (
          <span className="header-message-count">
            {t("default_board.message_count", {
              count: Object.values(data.threads).reduce(
                (n, items) =>
                  n + items.filter((it) => it.source !== "system").length,
                0,
              ),
            })}
          </span>
        )}
        {Boolean(data.board.closed) && (
          <span className="closed-badge" title={t("header.board_meta_closed")}>
            {t("header.board_meta_closed")}
          </span>
        )}
        <ContextMeter usage={data.owner_context_usage} prefix="Context: " />
        {/* Account-global 5h/7d usage, just right of Context (matches the old
            statusline userscript's spot). */}
        <UsageLimitsChip limits={usageLimits} />
        <ModelChip model={sessionModel} />
        {!ownerAlive && (
          <span
            className="owner-warning"
            title={t("header.owner_warning_title")}
          >
            {t("header.owner_warning")}
          </span>
        )}
        {data.owner_stalled && (
          <span
            className="header-stall-warning"
            title={t("header.stalled_title")}
          >
            <AlertTriangle size={15} strokeWidth={2.5} />
            <span>{t("header.stalled")}</span>
          </span>
        )}
        {data.owner_compacting && !data.owner_stalled && (
          <span
            className="header-compacting-badge"
            title={t("header.compacting_title")}
          >
            <Shrink size={15} strokeWidth={2.5} />
            <span>{t("header.compacting")}</span>
          </span>
        )}
        {/* Working / activity badge sits at the right end of the LEFT
            (display) cluster. The action buttons live in .header-right,
            which is right-anchored (margin-left:auto). So when Working or
            the BG marker appears/disappears, only the gap between the two
            groups resizes — the buttons never shift left-then-right. */}
        {headerActivity && (
          <ActivityBadge activity={headerActivity} clearable />
        )}
        <div className="header-right">
          {/* "Mark all read" unread indicator lives FIRST in this
              right-anchored cluster (.header-right has margin-left:auto, so it
              grows leftward): inserting at the front extends the row LEFT and
              leaves every action button to its right pinned in place, so its
              appear/disappear never shifts what the user is reaching for. */}
          <AwaitingListButton
            sessionId={ownerSessionId}
            refreshKey={`${awaitingTick}:${data.board.id}`}
          />
          {(() => {
            const unread = Object.values(data.threads)
              .flat()
              .filter((it) => isUnreadThreadItem(it)).length;
            if (unread === 0) return null;
            return (
              <button
                type="button"
                className="mark-all-read"
                title={t("header.unread_count_title", { count: unread })}
                onClick={() => {
                  if (
                    !window.confirm(
                      t("header.unread_confirm", { count: unread }),
                    )
                  )
                    return;
                  fetch("/mark-board-read", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ board_id: data.board.id }),
                  })
                    .then(() => syncDelta())
                    .catch(() => alert(t("header.mark_all_read_failed")));
                }}
              >
                {t("header.unread_count_button", { count: unread })}
              </button>
            );
          })()}
          <CliCommandButton
            sessionId={ownerSessionId}
            canCliSend={!!data.owner_can_cli_send}
            busy={
              activeActivity?.state === "working" ||
              activeActivity?.state === "blocked"
            }
          />
          {/* The default board is one flat thread, so a chronological
              "all comments" view is identical to the normal view — only
              concern boards (messages scattered across nodes) benefit. */}
          {!data.board.is_default && (
            <button
              type="button"
              className="board-timeline-btn"
              title={t("timeline.button")}
              aria-label={t("timeline.button")}
              onClick={() => setTimelineOpen(true)}
            >
              <ScrollText size={14} strokeWidth={1.9} />
            </button>
          )}
          {/* Cross-session reservations list — opens the same global modal the
              sidebar clock does. Always available so the user can review/cancel
              timer sends from anywhere. */}
          <button
            type="button"
            className="board-timeline-btn board-scheduled-btn"
            title={t("timer.list_title")}
            aria-label={t("timer.list_title")}
            onClick={() => openScheduledList()}
          >
            <Clock size={14} strokeWidth={1.9} />
          </button>
          {(data.owner_bg_task_count ?? 0) > 0 && (
            <button
              type="button"
              className="header-bg-indicator"
              title={`background tasks: ${data.owner_bg_task_count} — click to clear`}
              aria-label={`clear ${data.owner_bg_task_count} background task marker(s)`}
              onClick={() => {
                fetch("/bg-task-clear-session", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ session_id: data.board.session_id }),
                }).catch(() => {
                  /* best-effort; the WS broadcast updates the count */
                });
              }}
            >
              <Cog size={14} strokeWidth={2.25} />
              <span className="header-bg-count">{data.owner_bg_task_count}</span>
            </button>
          )}
          {!data.board.is_default && (
            <NodeStatusFilterButton boardId={boardId ?? ""} />
          )}
          {!data.board.is_default && (
            <BoardSettingsPanel
              boardId={boardId ?? ""}
              autoStatusSync={data.board.auto_status_sync !== 0}
            />
          )}
          {!data.board.is_default && (
            <button
              type="button"
              className={
                "board-request-trigger" +
                (logUnreadCount > 0 ? " has-unread" : "")
              }
              onClick={() => setStructureRequestOpen(true)}
              title={t("structure_request.trigger_title")}
              aria-label={t("structure_request.trigger_title")}
            >
              <Wand2 size={14} strokeWidth={1.75} />
              <span>{t("structure_request.trigger_label")}</span>
              {logUnreadCount > 0 && <span className="unread-dot" />}
            </button>
          )}
          <span className="ws-status">
            <span className={`ws-dot ${wsConnected ? "connected" : ""}`} />
            {wsConnected ? t("header.live") : t("header.offline")}
          </span>
        </div>
        </header>
      }
    >
        <div className="board-main">
        {((data as any).owner_scheduled_count ?? 0) > 0 && (
          <div className="scheduled-banner">
            {t("timer.banner", {
              count: (data as any).owner_scheduled_count,
            })}
          </div>
        )}
        <div className="board-container">
          {data.board.is_default ? (
            // key={data.board.id} forces a fresh mount whenever the
            // user navigates between default boards (e.g. pd ↔ zc
            // general). Without it, React keeps the same
            // DefaultBoardLayout instance across the nav and its
            // mount-time scroll snap never re-runs, leaving the user
            // staring at the top of the new board's thread.
            <DefaultBoardLayout
              key={data.board.id}
              data={data}
              ownerAlive={ownerAlive}
              onSubmit={handleSubmit}
              ownerSessionId={ownerSessionId}
            />
          ) : (
            <>
              <div className="concerns-row">
                {visibleConcerns.map((c) => (
                  <ConcernColumn
                    key={c.id}
                    concern={c}
                    childrenByParent={filteredChildrenByParent}
                    threads={data.threads}
                    flashingNodes={flashingNodes}
                    activity={nodeActivity}
                    ownerAlive={ownerAlive}
                    ownerSessionId={ownerSessionId}
                    scheduled={(data as any).scheduled ?? []}
                    ownerConfirmArmed={!!(data as any).owner_timer_confirm_armed}
                    onSubmit={handleSubmit}
                  />
                ))}
              </div>
              <BoardNavButtons boardId={boardId ?? ""} dataVersion={data} />
            </>
          )}
        </div>
        </div>
      {structureRequestOpen && boardId && (
        <BoardStructureRequestModal
          boardId={boardId}
          boardView={data}
          onClose={() => setStructureRequestOpen(false)}
        />
      )}
      {timelineOpen && (
        <TimelineModal
          entries={buildTimelineEntries(data.threads, (nodeId) => {
            const n = data.nodes.find((x) => x.id === nodeId);
            return n
              ? { title: n.title || t("timeline.untitled"), kind: n.kind }
              : null;
          })}
          onJump={(_nodeId, itemId) => {
            // The board scrolls to a message by id (same channel the anchor
            // list uses); the consume effect handles the scroll + the node
            // frame flash, so the node id isn't needed here.
            setTimelineOpen(false);
            jumpToAnchor(data.board.id, itemId);
          }}
          onClose={() => setTimelineOpen(false)}
        />
      )}
    </AppLayout>
  );
}
