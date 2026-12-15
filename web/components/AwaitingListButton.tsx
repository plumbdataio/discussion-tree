import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { PreviewModal } from "./PreviewModal.tsx";
import { navigate } from "../utils/router.ts";
import { messageLinkPath } from "../utils/pendingJump.ts";
import { formatThreadTimestamp } from "../utils/format.ts";

type Item = {
  id: number;
  surface: "board" | "map" | "diagram";
  board_id: string;
  board_title: string;
  node_id: string;
  node_title: string | null;
  text: string;
  created_at: string;
};

async function load(sessionId: string, includeClosed: boolean): Promise<Item[]> {
  const r = await fetch(
    `/api/awaiting?session_id=${encodeURIComponent(sessionId)}${includeClosed ? "&include_closed=1" : ""}`,
  );
  const j = (await r.json()) as { ok?: boolean; items?: Item[] };
  if (!j.ok) throw new Error("load failed");
  return j.items ?? [];
}

function hrefOf(it: Item): string {
  if (it.surface === "map") return `/map/${it.board_id}`;
  if (it.surface === "diagram") return `/diagram/${it.board_id}`;
  return messageLinkPath(it.board_id, it.id);
}

// Header chip "N awaiting" for one session + the list of every message of that
// session still awaiting the user's answer, across boards / maps / diagrams.
// Closed boards (completed / withdrawn / paused) are left out unless asked.
// `refreshKey` changes whenever something that can change the list happened
// (a board delta, an awaiting-update broadcast).
export function AwaitingListButton({
  sessionId,
  refreshKey,
}: {
  sessionId: string | null | undefined;
  refreshKey: unknown;
}) {
  const { t } = useTranslation();
  const [count, setCount] = useState(0);
  const [open, setOpen] = useState(false);
  const [includeClosed, setIncludeClosed] = useState(false);
  const [items, setItems] = useState<Item[] | null>(null);

  useEffect(() => {
    if (!sessionId) return;
    let alive = true;
    load(sessionId, false)
      .then((xs) => alive && setCount(xs.length))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [sessionId, refreshKey]);

  useEffect(() => {
    if (!open || !sessionId) return;
    let alive = true;
    load(sessionId, includeClosed)
      .then((xs) => alive && setItems(xs))
      .catch(() => alive && setItems([]));
    return () => {
      alive = false;
    };
  }, [open, includeClosed, sessionId, refreshKey]);

  if (!sessionId || (count === 0 && !open)) return null;
  return (
    <>
      <button
        type="button"
        className="awaiting-count"
        title={t("awaiting.list_title")}
        onClick={() => setOpen(true)}
      >
        {t("header.awaiting_count_button", { count })}
      </button>
      {open && (
        <PreviewModal
          onClose={() => setOpen(false)}
          className="node-modal awaiting-list-modal"
          ariaLabel={t("awaiting.list_title")}
        >
          <div className="node-modal-header">
            <h2 className="node-modal-title">{t("awaiting.list_title")}</h2>
            <label className="awaiting-list-controls">
              <input
                type="checkbox"
                checked={includeClosed}
                onChange={(e) => setIncludeClosed(e.target.checked)}
              />
              {t("awaiting.include_closed")}
            </label>
          </div>
          <div className="node-modal-scroll">
            {items && items.length === 0 && (
              <p className="timeline-empty">{t("awaiting.empty")}</p>
            )}
            {(items ?? []).map((it) => (
              <button
                type="button"
                key={it.id}
                className="awaiting-list-item"
                onClick={() => {
                  setOpen(false);
                  navigate(hrefOf(it));
                }}
              >
                <div className="awaiting-list-where">
                  {it.board_title}
                  {it.node_title ? ` › ${it.node_title}` : ""}
                  {" · "}
                  {formatThreadTimestamp(it.created_at)}
                </div>
                <div className="awaiting-list-text">{it.text}</div>
              </button>
            ))}
          </div>
        </PreviewModal>
      )}
    </>
  );
}
