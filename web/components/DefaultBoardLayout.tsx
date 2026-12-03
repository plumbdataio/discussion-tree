import React, { memo, useCallback, useMemo, useRef, useState } from "react";
import { ScheduledPinned } from "./ScheduledPinned.tsx";
import { confirmBeforeSend } from "../utils/timerConfirm.ts";
import { useTranslation } from "react-i18next";
import type { BoardView, Node, ThreadItem } from "../../shared/types.ts";
import { MDView } from "./MDView.tsx";
import { MessageModal } from "./MessageModal.tsx";
import { ScrollToBottomButton } from "./ScrollToBottomButton.tsx";
import { ThreadComposer } from "./ThreadComposer.tsx";
import { ThreadRows } from "./ThreadRows.tsx";
import { useMarkReadOnVisible } from "../utils/useMarkReadOnVisible.ts";
import { useAnyPreviewModalOpen } from "../utils/previewModalLock.ts";
import { useSettings } from "../utils/settings.ts";
import { useSnapToBottom } from "../utils/useSnapToBottom.ts";
import { useDetachOnUnmount } from "../utils/useDetachOnUnmount.ts";
import { isUnreadThreadItem } from "../utils/threadSource.ts";

// Default conversation board: a single fixed item, no concern column / no
// items-row chrome. The whole main pane becomes one tall thread with a
// textarea pinned at the bottom — closer to a chat UI than a board.
//
// Memoized: BoardApp re-renders on every live activity / header event, and
// all of this component's props are stable across those, so it only renders
// when the board data (or owner liveness) actually changed. There is no
// flash prop on purpose — the single thread has no flash styling.
export const DefaultBoardLayout = memo(function DefaultBoardLayout({
  data,
  ownerAlive,
  onSubmit,
  ownerSessionId,
}: {
  data: BoardView;
  ownerAlive: boolean;
  onSubmit: (nodeId: string, text: string) => Promise<void>;
  // Owner session_id of this default board — forwarded to ThreadMessage
  // for Anchor toggling.
  ownerSessionId: string;
}) {
  const { t } = useTranslation();
  // Default boards are seeded with a single root concern + a single item under
  // it. We surface the item — its thread is the conversation log.
  const item = data.nodes.find(
    (n) => n.kind === "item" && n.parent_id !== null,
  ) as Node | undefined;
  const node = item ?? data.nodes[0];
  if (!node)
    return <div className="empty">{t("board.conversation_node_missing")}</div>;

  const myThread: ThreadItem[] = data.threads[node.id] ?? [];
  // Pending timer sends for this node, pinned below the thread until they fire.
  const scheduledForNode = ((data as any).scheduled ?? []).filter(
    (m: any) => m.node_id === node.id,
  );

  // The draft lives in ThreadComposer, so a keystroke re-renders only the
  // composer — never this component or its 1000s-of-rows thread.
  const [tentativeText, setTentativeText] = useState<string | null>(null);
  const [expandedMsg, setExpandedMsg] = useState<ThreadItem | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const threadRef = useRef<HTMLDivElement>(null);
  const rowsRef = useRef<HTMLDivElement>(null);
  // Cut the thousands of rows loose on unmount so a composer textarea that
  // Chrome's autofill keeps a reference to cannot keep them alive.
  useDetachOnUnmount(rowsRef);

  // Pause auto-read while a preview modal (e.g. an expanded message) occludes
  // the thread behind it.
  const previewOpen = useAnyPreviewModalOpen();
  useMarkReadOnVisible(rootRef, myThread, !previewOpen);

  const [settings] = useSettings();
  const hasUnread = myThread.some((t) => isUnreadThreadItem(t));
  const showManualReadButton = !settings.autoReadEnabled && hasUnread;
  // Memoized so the memoized ThreadComposer gets the same element while the
  // thread is unchanged.
  const manualReadButton = useMemo(() => {
    if (!showManualReadButton) return null;
    const markNodeRead = () => {
      const ids = myThread
        .filter((t) => isUnreadThreadItem(t))
        .map((t) => t.id);
      if (ids.length === 0) return;
      fetch("/mark-thread-items-read", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ thread_item_ids: ids }),
      }).catch(() => {
        /* network blip — UI stays unread */
      });
    };
    return (
      <button
        type="button"
        className="mark-node-read"
        title={t("item_card.mark_read_default_title")}
        onClick={markNodeRead}
      >
        {t("item_card.mark_read_button")}
      </button>
    );
  }, [showManualReadButton, myThread, t]);

  // Snap to the bottom on mount and when the user starts their own
  // post (tentativeText flip). Following incoming messages while at
  // the bottom, and staying put when scrolled up, is handled by
  // column-reverse in CSS — no JS follow loop needed.
  useSnapToBottom(threadRef, {
    reversed: true,
    deps: [tentativeText],
    followCount: myThread.length,
  });

  // Confirm a live send while this session has an armed pending timer send
  // (once — showing the confirm disarms it).
  // Stable callbacks: the composer is memoized, so new closures on every
  // render would re-render it for nothing.
  const timerConfirmArmed = !!(data as any).owner_timer_confirm_armed;
  const ownerScheduledCount: number = (data as any).owner_scheduled_count ?? 0;
  const confirmSend = useCallback(
    () =>
      confirmBeforeSend(
        timerConfirmArmed,
        data.board.session_id,
        ownerScheduledCount,
      ),
    [timerConfirmArmed, data.board.session_id, ownerScheduledCount],
  );
  const nodeId = node.id;
  const sendToNode = useCallback(
    (text: string) => onSubmit(nodeId, text),
    [onSubmit, nodeId],
  );

  // Stable identity so the memoized thread rows skip reconciliation when this
  // component re-renders (sending, a pending timer send, …).
  const openExpandedMsg = useCallback((it: ThreadItem) => {
    setExpandedMsg(it);
  }, []);

  return (
    <div
      ref={rootRef}
      className="default-board"
    >
      {/* No welcome banner above the thread: it only repeated what the board
          is for and cost a row of height. The running message count lives in
          the page header next to the title (BoardApp). */}
      {/* Outer scroller = column-reverse with ONE child (.thread-rows), a
          normal top-to-bottom column. With a single child, column-reverse
          still puts the scroll origin at the visual bottom (the browser
          keeps the bottom in view without any JS), while the rows inside
          are in natural order: oldest → newest → pending timer-send preview
          → tentative. DOM order == visual order, so a drag selection across
          messages and the copied text both run top-to-bottom. (Rendering
          the rows directly under column-reverse in newest-first order made
          selection follow the reversed DOM — dragging from an older message
          to a newer one selected the wrong span.) */}
      <div className="default-board-thread" ref={threadRef}>
        <div className="thread-rows" ref={rowsRef}>
          {/* Natural order: the oldest rows come first. Deep history is
              grouped into content-visibility chunks; the live edge at the
              bottom renders normally (see ThreadRows). gapPx mirrors the
              `.default-board-thread > .thread-rows` gap. */}
          <ThreadRows
            items={myThread}
            rowsRef={rowsRef}
            gapPx={8}
            boardId={data.board.id}
            nodeId={node.id}
            sessionId={ownerSessionId}
            onExpand={openExpandedMsg}
          />
          {/* In-flow at the visual bottom, co-located with tentativeText: the
              pending timer-send preview scrolls with the thread and its
              height is bounded by this scroll container, so a tall (image /
              long-text) scheduled message can no longer squeeze the thread
              to nothing or push the input row off-screen — which is what
              happened when it was a pinned sibling outside the scroll
              container. */}
          <ScheduledPinned scheduled={scheduledForNode} />
          {tentativeText && (
            <div className="thread-msg from-user pending">
              <span className="who">
                {t("item_card.you")} <span className="loading-spinner" />{" "}
                {t("item_card.sending")}
              </span>
              <MDView text={tentativeText} />
            </div>
          )}
        </div>
      </div>
      {/* Floating ▼ goes OUTSIDE the thread because the thread is
          column-reverse — making it a thread child would either put it
          at the top of the visible column or fight the flex order.
          Positioned by the `.scroll-to-bottom.is-reversed` rule
          relative to .default-board (which is position: relative). */}
      <ScrollToBottomButton
        scrollRef={threadRef}
        reversed
        itemCount={myThread.length}
      />

      <ThreadComposer
        className="default-board-input"
        draftBoardId={data.board.id}
        timerBoardId={data.board.id}
        nodeId={node.id}
        ownerAlive={ownerAlive}
        placeholder={
          ownerAlive
            ? t("item_card.input_placeholder_default")
            : t("item_card.input_disabled")
        }
        confirmSend={confirmSend}
        onSend={sendToNode}
        onTentative={setTentativeText}
        extraActions={manualReadButton}
      />

      {expandedMsg && (
        <MessageModal
          text={expandedMsg.text}
          source={expandedMsg.source}
          senderLabel={expandedMsg.sender_label}
          onClose={() => setExpandedMsg(null)}
          threadItemId={expandedMsg.id}
          boardId={data.board.id}
          nodeId={node.id}
          sessionId={ownerSessionId}
        />
      )}
    </div>
  );
});
