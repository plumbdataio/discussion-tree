// Cross-component channel for "when this board has loaded, bring X into view":
// a message (threadItemId) or a node's card (nodeId). Set by the bookmark /
// timeline / checklist jumps (anchorJump.ts) and by a deep link
// (/board/<id>?msg=<n> or ?node=<id>); BoardApp consumes it once the target is
// on the page.
//
// Module-level state rather than the URL: the router contract is paths only,
// so the query of a deep link is read here and stripped from the address.
// No imports, so both router.ts and anchorJump.ts can use it without a cycle.

export type PendingJump = {
  boardId: string;
  threadItemId?: number;
  nodeId?: string;
};

let pending: PendingJump | null = null;
const listeners = new Set<() => void>();

function notify() {
  for (const l of listeners) l();
}

export function subscribePendingJump(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

export function getPendingJump(): PendingJump | null {
  return pending;
}

export function setPendingJump(j: PendingJump) {
  pending = j;
  notify();
}

// Consume the pending jump if it's for the given board.
export function consumePendingJump(boardId: string): PendingJump | null {
  if (pending && pending.boardId === boardId) {
    const j = pending;
    pending = null;
    notify();
    return j;
  }
  return null;
}

const BOARD_PATH_RE = /^\/board\/([^/?#]+)$/;

// Deep links: /board/<board>?node=<node id> and /board/<board>?msg=<message
// id>. When `href` is one, record the jump and return the bare board path to
// navigate to; otherwise return `href` unchanged. Unknown query keys are left
// in place (nothing else uses a query today, so they are simply ignored).
export function takeDeepLink(href: string): string {
  const q = href.indexOf("?");
  if (q < 0) return href;
  const path = href.slice(0, q);
  const m = BOARD_PATH_RE.exec(path);
  if (!m) return href;
  const params = new URLSearchParams(href.slice(q + 1).split("#")[0]);
  const node = params.get("node");
  const msg = Number(params.get("msg"));
  const boardId = decodeURIComponent(m[1]!);
  if (params.has("msg") && Number.isInteger(msg) && msg > 0) {
    setPendingJump({ boardId, threadItemId: msg, nodeId: node ?? undefined });
    return path;
  }
  if (node) {
    setPendingJump({ boardId, nodeId: node });
    return path;
  }
  return href;
}

// Path forms of the deep links, for "copy link" and for agents (the onboard
// guide documents the same shapes).
export function nodeLinkPath(boardId: string, nodeId: string): string {
  return `/board/${boardId}?node=${encodeURIComponent(nodeId)}`;
}

export function messageLinkPath(boardId: string, threadItemId: number): string {
  return `/board/${boardId}?msg=${threadItemId}`;
}
