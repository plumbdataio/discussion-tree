import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import type { ThreadItem } from "../../shared/types.ts";
import { showToast } from "./Toast.tsx";

// @reusable-ui AwaitingBadge — USE WHEN: rendering a thread message anywhere
//   (thread row, node preview, map preview). Shows "awaiting your answer" with
//   a "mark resolved" button on a message whose awaiting mark is open, and a
//   grey "answered" once resolved; renders nothing for unmarked messages.
//   INSTEAD OF reading item.awaiting by hand. Pair it with the row class from
//   awaitingRowClass() so the message gets the pale awaiting background.

export function awaitingRowClass(item: Pick<ThreadItem, "awaiting">): string {
  return item.awaiting === "open" ? " awaiting-open" : "";
}

export function AwaitingBadge({
  item,
}: {
  item: Pick<ThreadItem, "id" | "awaiting">;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  if (item.awaiting === "answered") {
    return (
      <div className="awaiting-row">
        <span className="awaiting-badge is-answered">{t("awaiting.answered")}</span>
      </div>
    );
  }
  if (item.awaiting !== "open") return null;
  const resolve = async () => {
    setBusy(true);
    try {
      const r = await fetch("/resolve-awaiting", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ thread_item_id: item.id }),
      });
      const j = (await r.json()) as { ok?: boolean };
      if (!j.ok) throw new Error("resolve failed");
    } catch {
      showToast(t("awaiting.resolve_failed"), "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="awaiting-row">
      <span className="awaiting-badge is-open">{t("awaiting.open")}</span>
      <button
        type="button"
        className="awaiting-resolve"
        disabled={busy}
        title={t("awaiting.resolve_title")}
        onClick={resolve}
      >
        {t("awaiting.resolve")}
      </button>
    </div>
  );
}
