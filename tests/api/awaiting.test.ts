import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import {
  startBroker,
  post,
  get,
  registerSession,
  attachCC,
  type BrokerHandle,
} from "../harness/broker-harness.ts";

// "Awaiting the user's answer" marks (broker/awaiting.ts): set on a CC post,
// resolved by a later post (`resolves`) or by the user, listed across the
// session, and driving the node's needs-reply status.

let broker: BrokerHandle;
let sessionId: string;

beforeAll(async () => {
  broker = await startBroker();
  sessionId = await registerSession(broker.url);
  await attachCC(broker.url, sessionId);
});
afterAll(async () => {
  await broker.kill();
});

async function newBoard(suffix: string, items: string[] = ["a", "b"]) {
  const r = await post<{ board_id: string }>(`${broker.url}/create-board`, {
    session_id: sessionId,
    structure: {
      title: `Awaiting-${suffix}`,
      concerns: [{ id: "c", title: "C", items: items.map((id) => ({ id, title: id })) }],
    },
  });
  return r.json.board_id;
}

async function say(
  board: string,
  node: string,
  message: string,
  extra: Record<string, unknown> = {},
) {
  return post<{ ok: boolean; message_id: number; error?: string }>(
    `${broker.url}/post-to-node`,
    { issue_ids: [], board_id: board, node_id: node, message, status: "discussing", ...extra },
  );
}

async function view(board: string) {
  return (await get<any>(`${broker.url}/api/board/${board}`)).json;
}
const statusOf = async (board: string, node: string) =>
  (await view(board)).nodes.find((n: any) => n.id === node).status;
const list = async (includeClosed = false) =>
  (
    await get<{ ok: boolean; items: any[] }>(
      `${broker.url}/api/awaiting?session_id=${sessionId}${includeClosed ? "&include_closed=1" : ""}`,
    )
  ).json.items;

describe("awaiting marks", () => {
  test("a report stays unmarked; a question is open and sets needs-reply", async () => {
    const b = await newBoard("basic");
    const r1 = await say(b, "a", "done", { awaits_reply: false });
    const r2 = await say(b, "a", "which one?", { awaits_reply: true });
    const v = await view(b);
    const byId = Object.fromEntries(v.threads.a.map((t: any) => [t.id, t]));
    expect(byId[r1.json.message_id].awaiting).toBeNull();
    expect(byId[r2.json.message_id].awaiting).toBe("open");
    expect(await statusOf(b, "a")).toBe("needs-reply");
    expect((await list()).map((x) => x.id)).toContain(r2.json.message_id);
  });

  test("resolving from ANOTHER node clears the mark and the first node's needs-reply", async () => {
    const b = await newBoard("cross");
    const q = await say(b, "a", "question?", { awaits_reply: true });
    expect(await statusOf(b, "a")).toBe("needs-reply");
    await say(b, "b", "answered over here", {
      awaits_reply: false,
      resolves: [q.json.message_id],
    });
    const item = (await view(b)).threads.a.find((t: any) => t.id === q.json.message_id);
    expect(item.awaiting).toBe("answered");
    expect(await statusOf(b, "a")).toBe("discussing");
    expect((await list()).map((x) => x.id)).not.toContain(q.json.message_id);
  });

  test("a re-asked question: the old one resolves, the new one stays open", async () => {
    const b = await newBoard("reask");
    const q1 = await say(b, "a", "first try?", { awaits_reply: true });
    const q2 = await say(b, "a", "clearer question?", {
      awaits_reply: true,
      resolves: [q1.json.message_id],
    });
    const ids = (await list()).map((x) => x.id);
    expect(ids).toContain(q2.json.message_id);
    expect(ids).not.toContain(q1.json.message_id);
    expect(await statusOf(b, "a")).toBe("needs-reply");
  });

  test("the user can mark a question resolved from the UI", async () => {
    const b = await newBoard("user");
    const q = await say(b, "a", "ok?", { awaits_reply: true });
    const r = await post<{ ok: boolean; changed: boolean }>(
      `${broker.url}/resolve-awaiting`,
      { thread_item_id: q.json.message_id },
    );
    expect(r.json).toEqual({ ok: true, changed: true });
    expect(await statusOf(b, "a")).toBe("discussing");
  });

  test("needs-reply is never set by hand", async () => {
    const b = await newBoard("hand");
    const r1 = await post<{ ok: boolean; error?: string }>(`${broker.url}/set-node-status`, {
      board_id: b,
      node_id: "a",
      status: "needs-reply",
    });
    expect(r1.json.ok).toBe(false);
    const r2 = await say(b, "a", "flag", { status: "needs-reply", awaits_reply: false });
    expect(r2.json.ok).toBe(false);
  });

  test("a node with an open question refuses another status until it is resolved", async () => {
    const b = await newBoard("block");
    await say(b, "a", "q?", { awaits_reply: true });
    const r = await post<{ ok: boolean; error?: string }>(`${broker.url}/set-node-status`, {
      board_id: b,
      node_id: "a",
      status: "agreed",
    });
    expect(r.json.ok).toBe(false);
    expect(r.json.error).toContain("awaiting");
  });

  test("bad resolves are rejected before anything is written", async () => {
    const b = await newBoard("bad");
    const report = await say(b, "a", "report", { awaits_reply: false });
    const before = (await view(b)).threads.a.length;
    const r = await say(b, "a", "x", { awaits_reply: false, resolves: [report.json.message_id] });
    expect(r.json.ok).toBe(false);
    const r2 = await say(b, "a", "x", { awaits_reply: "yes" });
    expect(r2.json.ok).toBe(false);
    expect((await view(b)).threads.a.length).toBe(before);
  });

  test("the list leaves closed boards out unless asked", async () => {
    const b = await newBoard("closed");
    const q = await say(b, "a", "still open?", { awaits_reply: true });
    await post(`${broker.url}/set-board-status`, { board_id: b, status: "completed" });
    expect((await list()).map((x) => x.id)).not.toContain(q.json.message_id);
    expect((await list(true)).map((x) => x.id)).toContain(q.json.message_id);
  });

  test("the board delta carries awaiting states of existing rows", async () => {
    const b = await newBoard("delta");
    const q = await say(b, "a", "q?", { awaits_reply: true });
    await post(`${broker.url}/resolve-awaiting`, { thread_item_id: q.json.message_id });
    const d = (await get<any>(`${broker.url}/api/board/${b}/threads?after=${q.json.message_id}`)).json;
    expect(d.awaiting_states[String(q.json.message_id)]).toBe("answered");
  });
});
