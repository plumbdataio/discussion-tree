import "./happydom.ts";
import { describe, test, expect } from "bun:test";
import "../../web/i18n.ts";
import { createRoot } from "react-dom/client";
import { createElement, act } from "react";
import { PreviewModal } from "../../web/components/PreviewModal.tsx";

// PreviewModal is the one shell every enlarged view uses; these pin the parts
// that used to be hand-rolled (and forgotten) per surface.
async function mount(el: ReturnType<typeof createElement>) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(el));
  return async () => {
    await act(async () => root.unmount());
    host.remove();
  };
}

function press(key: string) {
  document.dispatchEvent(new KeyboardEvent("keydown", { key }));
}

describe("PreviewModal", () => {
  test("has the width handles by default, none when resizable=false", async () => {
    const un1 = await mount(
      createElement(PreviewModal, { onClose: () => {}, className: "a" }, "x"),
    );
    expect(document.querySelectorAll(".modal-content.a .width-resize-handle").length).toBe(2);
    await un1();
    const un2 = await mount(
      createElement(PreviewModal, { onClose: () => {}, className: "b", resizable: false }, "x"),
    );
    expect(document.querySelector(".modal-content.b")).toBeTruthy();
    expect(document.querySelectorAll(".modal-content.b .width-resize-handle").length).toBe(0);
    await un2();
  });

  test("the close button and a backdrop click call onClose", async () => {
    let closed = 0;
    const un = await mount(
      createElement(PreviewModal, { onClose: () => closed++, className: "c" }, "x"),
    );
    await act(async () => {
      (document.querySelector(".modal-content.c .modal-close") as HTMLElement).click();
    });
    await act(async () => {
      (document.querySelector(".modal-backdrop") as HTMLElement).click();
    });
    expect(closed).toBe(2);
    await un();
  });

  test("Escape closes only the topmost of two stacked previews", async () => {
    const closed: string[] = [];
    const un = await mount(
      createElement(
        "div",
        null,
        createElement(PreviewModal, { onClose: () => closed.push("outer") }, "o"),
        createElement(PreviewModal, { onClose: () => closed.push("inner") }, "i"),
      ),
    );
    await act(async () => press("Escape"));
    expect(closed).toEqual(["inner"]);
    await un();
  });
});
