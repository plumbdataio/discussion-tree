import React from "react";
import { useTranslation } from "react-i18next";
import type { ThreadItem } from "../../shared/types.ts";

// @reusable-ui AwaitingBadge — USE WHEN: rendering a thread message anywhere
//   (thread row, node preview, map preview). Shows "awaiting answer" on a
//   message whose awaiting mark is open and a grey "answered" once the agent
//   resolved it; renders nothing for unmarked messages. Place it right after
//   the message's timestamp. INSTEAD OF reading item.awaiting by hand. Pair it
//   with awaitingRowClass() on the row for the pale awaiting background.
//   Only the agent resolves a question (post ... resolves=[id]); there is
//   deliberately no "mark resolved" button (the user's choice, 2026-12-15).

export function awaitingRowClass(item: Pick<ThreadItem, "awaiting">): string {
  return item.awaiting === "open" ? " awaiting-open" : "";
}

export function AwaitingBadge({ item }: { item: Pick<ThreadItem, "awaiting"> }) {
  const { t } = useTranslation();
  if (item.awaiting === "answered") {
    return (
      <span className="awaiting-badge is-answered">{t("awaiting.answered")}</span>
    );
  }
  if (item.awaiting !== "open") return null;
  return <span className="awaiting-badge is-open">{t("awaiting.open")}</span>;
}
