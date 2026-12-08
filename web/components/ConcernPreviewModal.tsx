import React from "react";
import { PreviewModal } from "./PreviewModal.tsx";
import { useTranslation } from "react-i18next";
import type { Node } from "../../shared/types.ts";
import { MDView } from "./MDView.tsx";

// Read-only enlarged view of a concern (title + context only — child nodes
// are intentionally omitted; concerns are category headers and their value as
// an "expand" target is the long-form context, not the items underneath).
export function ConcernPreviewModal({
  concern,
  onClose,
}: {
  concern: Node;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  // Pause the board cards' auto-read while this preview occludes them.


  return (
    <PreviewModal onClose={onClose} className="node-modal concern-preview-modal">
        <div className="node-modal-header">
          <h2 className="node-modal-title">{concern.title}</h2>
        </div>
        <div className="node-modal-scroll">
          {concern.context ? (
            <MDView className="node-modal-context" text={concern.context} />
          ) : (
            <div className="empty" style={{ padding: 12 }}>
              {t("concern_card.no_context")}
            </div>
          )}
        </div>
    </PreviewModal>
  );
}
