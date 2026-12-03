import { navigate } from "./router.ts";
import { setPendingJump } from "./pendingJump.ts";

export {
  consumePendingJump,
  getPendingJump,
  subscribePendingJump,
} from "./pendingJump.ts";

// Triggered by the anchor list / timeline / checklist when the user picks a
// message. SPA navigates to the target board (same-board navigation is a
// no-op, which is fine because BoardApp re-runs the jump effect every time the
// pending entry changes).
export function jumpToAnchor(boardId: string, threadItemId: number) {
  setPendingJump({ boardId, threadItemId });
  navigate(`/board/${boardId}`);
}
