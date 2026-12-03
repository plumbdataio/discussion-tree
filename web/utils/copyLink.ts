import { showToast } from "../components/Toast.tsx";

// Copy an in-app path (from pendingJump's nodeLinkPath / messageLinkPath) as a
// full URL, so it also works pasted into an address bar or handed to an agent.
export async function copyAppLink(
  path: string,
  t: (key: string) => string,
): Promise<void> {
  try {
    await navigator.clipboard.writeText(window.location.origin + path);
    showToast(t("deep_link.copied"));
  } catch {
    showToast(t("deep_link.copy_failed"), "error");
  }
}
