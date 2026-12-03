import React from "react";
import { Leaf, Link2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { showToast } from "./Toast.tsx";
import { toggleFavorite, useFavorited } from "../utils/favorites.ts";
import { messageLinkPath } from "../utils/pendingJump.ts";
import { copyAppLink } from "../utils/copyLink.ts";
import { BD_ID_RE } from "../utils/issues.ts";

// @reusable-ui MessageActions — USE WHEN a surface shows one thread message
// and should offer "copy link" + bookmark (leaf) for it, INSTEAD OF wiring
// the two buttons by hand (keeps the order and behaviour the same in the
// thread row, the node preview and the single-message preview).
//
// DOM order is link, then leaf: in a thread row both float right, so the link
// sits right of the leaf (and left of the expand button rendered before them).
// Modal headers lay them out with `.modal-msg-actions`, which keeps the same
// visual order. The leaf needs sessionId/nodeId; without them only the link
// shows. The link is offered only for board messages (maps and diagrams have
// no deep link yet, and their ids would make a /board/ link that leads nowhere).
export function MessageActions({
  threadItemId,
  boardId,
  nodeId,
  sessionId,
  showAnchor = true,
}: {
  threadItemId: number;
  boardId?: string;
  nodeId?: string;
  sessionId?: string;
  showAnchor?: boolean;
}) {
  const { t } = useTranslation();
  const isPinned = useFavorited(threadItemId);
  const canPin = showAnchor && !!(boardId && nodeId && sessionId);

  const handleAnchor = async () => {
    if (!canPin) return;
    try {
      const { added } = await toggleFavorite({
        sessionId: sessionId!,
        boardId: boardId!,
        nodeId: nodeId!,
        threadItemId,
      });
      showToast(added ? t("anchor.added") : t("anchor.removed"));
    } catch {
      showToast(t("anchor.failed"), "error");
    }
  };

  return (
    <>
      {boardId && BD_ID_RE.test(boardId) && (
        <button
          className="msg-link"
          title={t("deep_link.copy_message")}
          onClick={() => copyAppLink(messageLinkPath(boardId, threadItemId), t)}
        >
          <Link2 size={12} strokeWidth={1.75} />
        </button>
      )}
      {canPin && (
        <button
          className={`msg-anchor${isPinned ? " is-on" : ""}`}
          title={isPinned ? t("anchor.remove_title") : t("anchor.add_title")}
          aria-pressed={isPinned}
          onClick={handleAnchor}
        >
          <Leaf size={18} strokeWidth={isPinned ? 2.5 : 1.75} />
        </button>
      )}
    </>
  );
}
