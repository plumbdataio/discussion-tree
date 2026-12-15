import React, { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { usePreviewModalLock } from "../utils/previewModalLock.ts";
import { WidthResizeHandles } from "./WidthResizeHandles.tsx";
import { THREAD_PREVIEW_WIDTH_KEY } from "../utils/resizableWidth.ts";

// @reusable-ui PreviewModal — USE WHEN: showing something enlarged over the
//   page (a node's whole thread, one message, a concern, the timeline, a map
//   node, a checklist, …). INSTEAD OF hand-rolling the backdrop + panel + close
//   button + Escape handling. It also gives every preview the same draggable
//   width (WidthResizeHandles, one width shared by all previews) and pauses the
//   board's auto-read behind it (usePreviewModalLock) — features that were
//   forgotten whenever a preview was written by hand. Put the content
//   (header, scroll area, composer, …) in `children`; add a surface class via
//   `className` (it is appended to `modal-content`).
//
// Escape closes only the TOPMOST open preview, so a dialog opened from inside
// another (checklist → its sources) closes on its own.

const openStack: number[] = [];
let nextId = 1;

export function PreviewModal({
  onClose,
  className = "",
  resizable = true,
  ariaLabel,
  children,
}: {
  onClose: () => void;
  className?: string;
  // false for a small dialog that should keep its own fixed width.
  resizable?: boolean;
  ariaLabel?: string;
  children?: React.ReactNode;
}) {
  const { t } = useTranslation();
  usePreviewModalLock();
  const idRef = useRef(0);
  if (idRef.current === 0) idRef.current = nextId++;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const id = idRef.current;
    openStack.push(id);
    const handler = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (openStack[openStack.length - 1] !== id) return;
      onCloseRef.current();
    };
    document.addEventListener("keydown", handler);
    return () => {
      document.removeEventListener("keydown", handler);
      const i = openStack.lastIndexOf(id);
      if (i >= 0) openStack.splice(i, 1);
    };
  }, []);

  // Portal into document.body so ancestor stacking contexts / layout
  // containment (.board-container's container-type captures position:fixed
  // descendants) can't trap the backdrop inside a sub-area of the page.
  return createPortal(
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className={`modal-content ${className}`.trim()}
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}
        onClick={(e) => e.stopPropagation()}
      >
        {resizable && <WidthResizeHandles storageKey={THREAD_PREVIEW_WIDTH_KEY} />}
        <button
          className="modal-close"
          onClick={onClose}
          aria-label={t("modal.close")}
          title={t("modal.close")}
        >
          <X size={18} strokeWidth={1.75} />
        </button>
        {children}
      </div>
    </div>,
    document.body,
  );
}
