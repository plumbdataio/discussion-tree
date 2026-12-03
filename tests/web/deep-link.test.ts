import "./happydom.ts";
import { describe, test, expect, beforeEach } from "bun:test";
import {
  consumePendingJump,
  getPendingJump,
  messageLinkPath,
  nodeLinkPath,
  takeDeepLink,
} from "../../web/utils/pendingJump.ts";
import { navigate, takeInitialDeepLink } from "../../web/utils/router.ts";

function clear() {
  const j = getPendingJump();
  if (j) consumePendingJump(j.boardId);
}

describe("deep links to a node / message", () => {
  beforeEach(() => {
    clear();
    window.history.replaceState(null, "", "/");
  });

  test("a node link records the jump and returns the bare board path", () => {
    expect(takeDeepLink("/board/bd_1?node=n_2")).toBe("/board/bd_1");
    expect(getPendingJump()).toEqual({ boardId: "bd_1", nodeId: "n_2" });
  });

  test("a message link records the message id", () => {
    expect(takeDeepLink("/board/bd_1?msg=48561")).toBe("/board/bd_1");
    expect(getPendingJump()).toEqual({
      boardId: "bd_1",
      threadItemId: 48561,
      nodeId: undefined,
    });
  });

  test("anything else is returned untouched and records nothing", () => {
    expect(takeDeepLink("/board/bd_1")).toBe("/board/bd_1");
    expect(takeDeepLink("/board/bd_1?msg=abc")).toBe("/board/bd_1?msg=abc");
    expect(takeDeepLink("/map/mp_1?node=x")).toBe("/map/mp_1?node=x");
    expect(getPendingJump()).toBeNull();
  });

  test("the link builders round-trip, including ids that need escaping", () => {
    expect(takeDeepLink(nodeLinkPath("bd_1", "a b&c"))).toBe("/board/bd_1");
    expect(getPendingJump()?.nodeId).toBe("a b&c");
    clear();
    expect(takeDeepLink(messageLinkPath("bd_1", 7))).toBe("/board/bd_1");
    expect(getPendingJump()?.threadItemId).toBe(7);
  });

  test("navigate() to a deep link lands on the bare path with the jump set", () => {
    navigate("/board/bd_9?node=main");
    expect(window.location.pathname).toBe("/board/bd_9");
    expect(window.location.search).toBe("");
    expect(getPendingJump()).toEqual({ boardId: "bd_9", nodeId: "main" });
  });

  test("a deep link opened from outside is read and stripped from the address", () => {
    window.history.replaceState(null, "", "/board/bd_3?msg=12");
    takeInitialDeepLink();
    expect(window.location.pathname).toBe("/board/bd_3");
    expect(window.location.search).toBe("");
    expect(getPendingJump()?.threadItemId).toBe(12);
  });
});
