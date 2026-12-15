import React from "react";
import { Maximize2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { ThreadItem } from "../../shared/types.ts";
import { MDView } from "./MDView.tsx";
import { renderSystemMessage } from "./SystemMessage.tsx";
import { formatThreadTimestamp } from "../utils/format.ts";
import { useFavorited } from "../utils/favorites.ts";
import { isUnreadThreadItem } from "../utils/threadSource.ts";
import { SenderName } from "./SenderName.tsx";
import { MessageActions } from "./MessageActions.tsx";
import { AwaitingBadge, awaitingRowClass } from "./AwaitingBadge.tsx";

// One rendered .thread-msg row, factored out and memoized so a parent
// re-render (e.g. every textarea keystroke updating draft state) doesn't
// reconcile N message DOM trees. Without this, on long threads typing
// each character forced React to walk every <div className="thread-msg">
// even though MDView itself was already memoized — the wrapper markup
// (Maximize2 button, who/timestamp span) still re-rendered.
//
// boardId / nodeId / sessionId are required when anchor (= "favorite")
// toggling is enabled. The BoardStructureRequestModal renders log-node
// threads where pinning makes no sense — it passes `enableAnchor={false}`
// instead of plumbing a fake session_id.
function ThreadMessageImpl({
  item,
  boardId,
  nodeId,
  sessionId,
  enableAnchor = true,
  compact = false,
  onExpand,
}: {
  item: ThreadItem;
  boardId?: string;
  nodeId?: string;
  sessionId?: string;
  enableAnchor?: boolean;
  // Map node cards are tight on space: hide the timestamp + expand button +
  // anchor so the bubble is just who-label + markdown body (per the map v1
  // "no bookmark / no timestamp / no status" requirement). Defaults off, so
  // every existing board call site is unchanged.
  compact?: boolean;
  onExpand: (item: ThreadItem) => void;
}) {
  const { t } = useTranslation();
  // Hook order: must run on every render, including the system-message
  // early-return branch. Subscribing on system rows is harmless — they
  // can't be pinned and the comparator skips re-renders anyway.
  const isPinned = useFavorited(item.id);

  if (item.source === "system") {
    // A cli_command marker (e.g. "cli_command:/compact") renders as a distinct
    // pale-green "system command" chip rather than the muted status-change line.
    const isCommand = item.text.startsWith("cli_command:");
    return (
      <div
        className={`thread-msg from-system${isCommand ? " is-command" : ""}`}
      >
        {renderSystemMessage(item.text)}
      </div>
    );
  }

  const isUnread = isUnreadThreadItem(item);

  return (
    <div
      className={`thread-msg from-${item.source}${isUnread ? " unread" : ""}${isPinned ? " is-pinned" : ""}${awaitingRowClass(item)}`}
      data-unread-id={isUnread ? item.id : undefined}
      data-thread-item-id={item.id}
    >
      {/* Floated right in DOM order: expand (rightmost), link, leaf. Expand
          stays even in compact mode — the map card is small, so being able
          to pop a message out to read it in full is especially useful. */}
      <button
        className="msg-expand"
        title={t("item_card.expand_message")}
        onClick={() => onExpand(item)}
      >
        <Maximize2 size={12} strokeWidth={1.75} />
      </button>
      {!compact && (
        <MessageActions
          threadItemId={item.id}
          boardId={boardId}
          nodeId={nodeId}
          sessionId={sessionId}
          showAnchor={enableAnchor}
        />
      )}
      <span className="who">
        <SenderName source={item.source} label={item.sender_label} />
        {!compact && (
          <span className="thread-msg-time" title={item.created_at}>
            {formatThreadTimestamp(item.created_at)}
          </span>
        )}
        <AwaitingBadge item={item} />
      </span>
      <MDView text={item.text} />
    </div>
  );
}

// Custom comparator: skip re-render unless the message's content,
// read state, source, or anchor-context props actually changed. The
// parent passes a stable onExpand (memoized via useCallback in
// callers), so comparing it by reference is safe.
//
// We intentionally don't include the pinned bool in the comparator —
// useFavorited subscribes to the store directly so a pin/unpin
// triggers React's normal hook re-render without needing the parent
// to feed a new prop.
// Whether two versions of a thread item render identically. Shared with
// ThreadRows' chunk comparator, so a broker update that hands over fresh item
// objects with unchanged content re-renders neither a row nor its chunk.
export function sameRenderedThreadItem(a: ThreadItem, b: ThreadItem): boolean {
  return (
    a.id === b.id &&
    a.text === b.text &&
    a.read_at === b.read_at &&
    a.source === b.source &&
    a.sender_label === b.sender_label &&
    a.created_at === b.created_at &&
    (a.awaiting ?? null) === (b.awaiting ?? null)
  );
}

export const ThreadMessage = React.memo(
  ThreadMessageImpl,
  (prev, next) =>
    sameRenderedThreadItem(prev.item, next.item) &&
    prev.boardId === next.boardId &&
    prev.nodeId === next.nodeId &&
    prev.sessionId === next.sessionId &&
    prev.enableAnchor === next.enableAnchor &&
    prev.compact === next.compact &&
    prev.onExpand === next.onExpand,
);
