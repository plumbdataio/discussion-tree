import React from "react";
import { PreviewModal } from "./PreviewModal.tsx";
import { useTranslation } from "react-i18next";
import { MDView } from "./MDView.tsx";
import { SenderName } from "./SenderName.tsx";
import { MessageActions } from "./MessageActions.tsx";

export function MessageModal({
  text,
  source,
  senderLabel,
  onClose,
  threadItemId,
  boardId,
  nodeId,
  sessionId,
}: {
  text: string;
  source: string;
  // source="external" only: the relay's name.
  senderLabel?: string | null;
  onClose: () => void;
  // When given, the header offers copy-link and the bookmark leaf for this
  // message (MessageActions).
  threadItemId?: number;
  boardId?: string;
  nodeId?: string;
  sessionId?: string;
}) {
  const { t } = useTranslation();
  // Pause the board thread's auto-read behind this preview.

  const who =
    source === "user" || source === "cc" || source === "external" ? (
      <SenderName source={source} label={senderLabel} />
    ) : source === "system" ? (
      "system"
    ) : (
      source
    );

  return (
    <PreviewModal onClose={onClose} className={`modal-source-${source}`}>
        <div className="modal-who-row">
          <div className="modal-who">{who}</div>
          {threadItemId != null && source !== "system" && (
            <span className="modal-msg-actions">
              <MessageActions
                threadItemId={threadItemId}
                boardId={boardId}
                nodeId={nodeId}
                sessionId={sessionId}
              />
            </span>
          )}
        </div>
        <MDView className="modal-body" text={text} />
    </PreviewModal>
  );
}
