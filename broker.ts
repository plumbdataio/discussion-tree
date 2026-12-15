#!/usr/bin/env bun
/**
 * discussion-tree broker daemon — entry point.
 *
 * Singleton HTTP + WebSocket server backed by SQLite. Each handler module
 * under ./broker/ exports its own `routes` table; this file just merges
 * them, wires Bun.serve, and runs periodic maintenance. Auto-launched by
 * the MCP server when no broker is already listening.
 */

// MUST be first: runs the single-broker guard before any module below opens the
// SQLite file, so a duplicate broker (a thundering-herd respawn during an
// outage) exits before it can contend on the DB. See broker/singleton-guard.ts.
import "./broker/singleton-guard.ts";
import indexHtml from "./web/index.html";
import {
  DB_PATH,
  HOME_DIR,
  PORT,
  PUBLIC_URL,
  STALE_SESSION_SWEEP_MS,
  UPLOADS_DIR,
} from "./broker/config.ts";
import {
  routes as activityRoutes,
  startActivityWatchdog,
} from "./broker/activity.ts";
import { routes as boardsRoutes } from "./broker/boards.ts";
import { routes as checklistRoutes } from "./broker/checklist.ts";
import { routes as favoritesRoutes } from "./broker/favorites.ts";
import {
  routes as awaitingRoutes,
  handleListAwaiting,
} from "./broker/awaiting.ts";
import { routes as feedbackRoutes } from "./broker/feedback.ts";
import { routes as globalBannerRoutes } from "./broker/global-banner.ts";
import {
  routes as backupHealthRoutes,
  startBackupHealthPoller,
} from "./broker/backup-health.ts";
import { routes as mapRoutes, getMapView } from "./broker/maps.ts";
import {
  routes as diagramsRoutes,
  getDiagramView,
} from "./broker/diagrams.ts";
import { routes as mapChecklistRoutes } from "./broker/map-checklist.ts";
import { getBoardThreadDelta, getBoardView } from "./broker/helpers.ts";
import { compressedAsset, jsonResponse } from "./broker/compress.ts";
import { routes as issuesRoutes } from "./broker/issues.ts";
import { routes as issueChatRoutes } from "./broker/issue-chat-routes.ts";
import { routes as nodesRoutes } from "./broker/nodes.ts";
import {
  initCliVerbosity,
  routes as cliVerbosityRoutes,
} from "./broker/cli-verbosity.ts";
import {
  initTmuxIntegration,
  routes as tmuxIntegrationRoutes,
} from "./broker/tmux-integration.ts";
import { initPower, routes as powerRoutes } from "./broker/power.ts";
import { routes as readsRoutes } from "./broker/reads.ts";
import { WEB_BUILD_ID } from "./broker/web-build-id.ts";
import {
  ensureWebDist,
  keepWebDistAlive,
  resolveDistAsset,
} from "./broker/web-dist.ts";
import { routes as contextUsageRoutes } from "./broker/context-usage.ts";
import { routes as sessionModelRoutes } from "./broker/session-model.ts";
import {
  cleanStaleSessions,
  handleListSessions,
  routes as sessionsRoutes,
} from "./broker/sessions.ts";
import {
  routes as threadsRoutes,
  resweepUnackedMessages,
  purgeOldDeliveredMessages,
} from "./broker/threads.ts";
import { routes as externalNotifyRoutes } from "./broker/external-notify.ts";
import {
  resolveFullSizeUpload,
  routes as uploadsRoutes,
} from "./broker/uploads.ts";
import { routes as spawnRoutes } from "./broker/spawn.ts";
import {
  routes as scheduledMessagesRoutes,
  fireDueScheduledMessages,
} from "./broker/scheduled-messages.ts";
import { subscribe, unsubscribe } from "./broker/ws.ts";

// --- Periodic maintenance ---

cleanStaleSessions();
setInterval(cleanStaleSessions, STALE_SESSION_SWEEP_MS);
// Timer-send: deliver any scheduled message whose fire_at has passed. A short
// interval keeps firing within ~15s of the requested time (fine for the
// "send tonight" use case) without polling the DB hard.
const SCHEDULED_FIRE_INTERVAL_MS = 15_000;
fireDueScheduledMessages();
setInterval(fireDueScheduledMessages, SCHEDULED_FIRE_INTERVAL_MS);
// Delivery resilience (Option A): re-queue any message that drained but was
// never acked by CC past the grace window, so a silently-lost channel push
// (memory pressure) gets re-delivered instead of vanishing. Gated per-session on
// the poller being ack-capable, so old pollers are untouched.
const UNACKED_RESWEEP_INTERVAL_MS = 20_000;
setInterval(() => {
  const n = resweepUnackedMessages();
  if (n > 0) console.error(`[resweep] re-queued ${n} unacked message(s)`);
}, UNACKED_RESWEEP_INTERVAL_MS);
// Retire finished queue rows. Hourly rather than on an interval tied to
// delivery: nothing depends on it being prompt, and the point is only to stop
// the queue growing without bound (see purgeOldDeliveredMessages). Runs once at
// startup so a broker that is restarted daily still converges.
const PENDING_PURGE_INTERVAL_MS = 3_600_000;
const runPendingPurge = () => {
  const { deleted, unacked } = purgeOldDeliveredMessages();
  if (deleted > 0) {
    console.error(
      `[purge] removed ${deleted} finished queue row(s)` +
        (unacked > 0 ? ` — ${unacked} had never been acked by CC` : ""),
    );
  }
};
runPendingPurge();
setInterval(runPendingPurge, PENDING_PURGE_INTERVAL_MS);
startActivityWatchdog();
initPower();
initCliVerbosity();
initTmuxIntegration();
// Surface a failed / overdue DB backup (reads <home>/backup-status.json).
startBackupHealthPoller(HOME_DIR);

// --- POST route registry ---
//
// Merge each module's routes into a single path-to-handler map. The fetch
// handler dispatches to whichever entry matches `url.pathname`. Adding a
// new endpoint is now a one-line change inside the relevant module — no
// touch on this file required.

type RouteHandler = (body: any) => unknown | Promise<unknown>;

const POST_ROUTES: Record<string, RouteHandler> = {
  ...sessionsRoutes,
  ...boardsRoutes,
  ...checklistRoutes,
  ...nodesRoutes,
  ...threadsRoutes,
  // /notify-session is called by non-browser relay scripts. It IS in
  // ORIGIN_GUARDED_PATHS below: relays send no Origin header (allowed), while a
  // cross-site page in the user's browser could otherwise inject agent input.
  ...externalNotifyRoutes,
  ...activityRoutes,
  ...uploadsRoutes,
  ...feedbackRoutes,
  ...powerRoutes,
  ...cliVerbosityRoutes,
  ...tmuxIntegrationRoutes,
  ...readsRoutes,
  ...contextUsageRoutes,
  ...sessionModelRoutes,
  ...favoritesRoutes,
  ...awaitingRoutes,
  ...globalBannerRoutes,
  ...backupHealthRoutes,
  ...mapRoutes,
  ...mapChecklistRoutes,
  ...diagramsRoutes,
  ...scheduledMessagesRoutes,
  ...spawnRoutes,
  ...issuesRoutes,
  ...issueChatRoutes,
};

// Routes that drive tmux (spawn a session, or inject a command into a live CC
// pane) — i.e. they can cause code execution on the host. They get a same-origin
// check below. Plain data routes are intentionally not guarded (no auth on the
// broker by design); these are the ones where a CSRF would be more than data
// tampering. /notify-session is guarded too: it feeds text straight to an agent,
// and its legitimate callers (local relay scripts) send no Origin header.
const ORIGIN_GUARDED_PATHS = new Set([
  "/spawn-config",
  "/spawn-session",
  "/cli-send",
  "/notify-session",
]);

// Same-origin guard for the tmux routes: those can exec on the host, so reject a
// request whose browser Origin doesn't match where the broker is served from.
// A cross-site CSRF carries the attacker's Origin (rejected); the dt UI's own
// requests are same-origin (allowed). A missing Origin (non-browser client /
// top-level navigation) is allowed. The allow-list is derived mechanically from
// the request Host + the broker's own URL — no user configuration.
function sameOriginOk(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return true;
  let originHost: string;
  try {
    originHost = new URL(origin).host;
  } catch {
    return false;
  }
  const allowed = new Set<string>([`localhost:${PORT}`, `127.0.0.1:${PORT}`]);
  const host = req.headers.get("host");
  if (host) allowed.add(host);
  try {
    allowed.add(new URL(PUBLIC_URL).host);
  } catch {
    /* ignore */
  }
  return allowed.has(originHost);
}

// --- HTTP + WebSocket server ---

// DISCUSSION_TREE_BIND lets you expose the broker to other devices
// (e.g. via Tailscale Serve from a different LAN host) without
// touching code. Default stays 127.0.0.1 so the safe path is the
// default. Anything else means "no auth, anyone who can reach this
// port can drive every MCP tool" — warn loudly so it's not done
// accidentally.
const BIND_HOST = process.env.DISCUSSION_TREE_BIND ?? "127.0.0.1";
if (BIND_HOST !== "127.0.0.1" && BIND_HOST !== "localhost") {
  console.error(
    `[discussion-tree broker] WARNING: binding to ${BIND_HOST} — the broker has NO authentication, anything that can reach this port can read/write boards. Make sure only trusted hosts can reach it (Tailscale ACL / firewall).`,
  );
}

// Hot module reloading is OFF by default, which is the opposite of what a dev
// server usually wants — because this is not one. The broker serves the app the
// user works in all day, and Bun's HMR client reloads their page every time a
// file under web/ is touched. With an agent editing that directory, the page
// they are reading reloads under them repeatedly — reported 2026-07-29 as
// happening too often to get any work done.
//
// Nothing is lost by default: a web/ change already needs a broker restart to
// be picked up in practice, so the reload was pure interruption. Set DT_HMR=1
// when you are the only one looking at the page and want live reloads back.
const HMR = process.env.DT_HMR === "1";
// Serve a PRODUCTION build by default. dt is a real all-day deployment, not a
// dev server: the development build ships React's dev runtime, whose DevTools
// backrefs (_debugOwner etc.) pin unmounted fiber trees — a measured ~250MB of
// retained detached DOM after visiting a heavy board (2026-08-10). Production
// mode (minified, NODE_ENV=production, React's prod runtime) drops that and is
// lighter/faster overall. Opt back into a dev build (warnings + optional HMR)
// with DT_DEV=1 only while actually developing against the UI.
const DEV = process.env.DT_DEV === "1";

// Production serves a frontend prebuilt by a short-lived child process instead
// of letting Bun bundle the HTML import in-process: the in-process bundler
// keeps ~350 MB of working memory for the life of the broker (measured
// 2026-09-27; see broker/web-dist.ts). If the prebuild fails for any reason we
// fall back to the in-process path so the UI never goes down. DT_WEB_PREBUILD=0
// forces the fallback (escape hatch, and for A/B memory measurements).
let webDistDir: string | null = null;
if (DEV) {
  console.error(
    `[discussion-tree broker] web: dev mode, in-process bundling (hmr=${HMR})`,
  );
} else if (process.env.DT_WEB_PREBUILD === "0") {
  console.error(
    `[discussion-tree broker] web: prebuild disabled (DT_WEB_PREBUILD=0), in-process bundling`,
  );
} else {
  const t0 = performance.now();
  const dist = ensureWebDist();
  if (dist.ok) {
    webDistDir = dist.dir;
    keepWebDistAlive(dist.dir);
    console.error(
      `[discussion-tree broker] web: prebuilt dist ${dist.dir} (${dist.built ? `built in ${Math.round(performance.now() - t0)}ms` : "cached"})`,
    );
  } else {
    console.error(
      `[discussion-tree broker] WARNING: web prebuild FAILED, falling back to in-process bundling (costs ~350MB resident): ${dist.error}`,
    );
  }
}

// SPA entry: the prebuilt index.html when available, else the HTML import.
const spaRoute = webDistDir
  ? (() => {
      const indexPath = `${webDistDir}/index.html`;
      return () =>
        new Response(Bun.file(indexPath), {
          headers: {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-cache",
          },
        });
    })()
  : indexHtml;

// Layer 2 backstop for the anti-swarm fix. singleton-guard.ts already turns
// away a broker that finds a HEALTHY one via /health, but that leaves the
// cold-start race: several launchers all see /health down, all get past the
// guard, all reach here — and only ONE can bind the port (Bun rejects a 2nd
// bind on :PORT; there is no reusePort). Whoever loses that bind has already
// opened the DB and started the maintenance timers above, so if its throw goes
// uncaught the process does NOT exit — it lingers as a stuck `bun` process, and
// a whole herd of them piles up. Catch the bind failure and exit(0) CLEANLY so a
// race loser can never linger. The Layer 1 launch lock in server/broker-client
// makes this rare; this guarantees it can never swarm even if the lock is
// bypassed (fs hiccup, or a spawn from a path that doesn't take the lock).
let server!: ReturnType<typeof Bun.serve>;
try {
  server = Bun.serve({
  port: PORT,
  hostname: BIND_HOST,
  development: DEV ? { hmr: HMR } : false,
  routes: {
    "/": spaRoute,
    "/board/:id": spaRoute,
    "/session/:id": spaRoute,
    "/map/:id": spaRoute,
    "/diagram/:id": spaRoute,
  },
  async fetch(req, server) {
    const url = new URL(req.url);
    const path = url.pathname;

    // WebSocket upgrade for /ws/<board_id>.
    if (path.startsWith("/ws/")) {
      const boardId = path.slice("/ws/".length);
      const ok = server.upgrade(req, { data: { boardId } });
      if (ok) return undefined as any;
      return new Response("Upgrade failed", { status: 400 });
    }

    if (path === "/health") {
      return Response.json({ status: "ok" });
    }

    // Web app manifest — display:standalone is what makes the home-screen
    // icon open in its own single-instance window (no duplicate Safari tabs).
    if (req.method === "GET" && path === "/manifest.webmanifest") {
      return new Response(
        JSON.stringify({
          name: "discussion-tree",
          short_name: "dt",
          start_url: "/",
          scope: "/",
          display: "standalone",
          background_color: "#ffffff",
          theme_color: "#a855f7",
        }),
        { headers: { "content-type": "application/manifest+json" } },
      );
    }

    // Incremental thread fetch: /api/board/<id>/threads?after=<thread_item_id>
    // [&node=<node_id>] — only what changed since the client's newest item
    // (see getBoardThreadDelta). Matched before the full-view route below,
    // which would otherwise read "<id>/threads" as the board id.
    if (
      req.method === "GET" &&
      path.startsWith("/api/board/") &&
      path.endsWith("/threads")
    ) {
      const id = path.slice("/api/board/".length, -"/threads".length);
      const after = Number(url.searchParams.get("after") ?? "0");
      const node = url.searchParams.get("node");
      const delta = getBoardThreadDelta(id, after, node);
      if (!delta) return Response.json({ error: "Not found" }, { status: 404 });
      return jsonResponse(req, delta);
    }

    if (req.method === "GET" && path.startsWith("/api/board/")) {
      const id = path.slice("/api/board/".length);
      const view = getBoardView(id);
      if (!view) return Response.json({ error: "Not found" }, { status: 404 });
      return jsonResponse(req, view);
    }

    if (req.method === "GET" && path === "/api/sessions") {
      return jsonResponse(req, handleListSessions());
    }

    // Messages awaiting the user's answer, across one session's surfaces.
    if (req.method === "GET" && path === "/api/awaiting") {
      return jsonResponse(req, handleListAwaiting(url));
    }


    // Divergent-discussion map read API — the map view (/map/:id, served by
    // the SPA above) fetches this and subscribes to /ws/<map_id> for updates.
    if (req.method === "GET" && path.startsWith("/api/map/")) {
      const id = path.slice("/api/map/".length);
      const view = getMapView(id);
      if (!view) return Response.json({ error: "Not found" }, { status: 404 });
      return jsonResponse(req, view);
    }

    if (req.method === "GET" && path.startsWith("/api/diagram/")) {
      const id = path.slice("/api/diagram/".length);
      const view = getDiagramView(id);
      if (!view) return Response.json({ error: "Not found" }, { status: 404 });
      return jsonResponse(req, view);
    }

    if (req.method === "GET" && path.startsWith("/uploads/")) {
      // Serve uploaded images. WHATWG-URL has already collapsed any `..`
      // segments before we get here, but the explicit checks below still
      // defend against pathological raw clients.
      const rel = path.slice("/uploads/".length);
      if (rel.includes("..") || rel.startsWith("/")) {
        return new Response("Forbidden", { status: 403 });
      }
      const file = Bun.file(`${UPLOADS_DIR}/${rel}`);
      if (!(await file.exists())) {
        return new Response("Not found", { status: 404 });
      }
      // ?full=1 is the "open full size" link on an inline image: go to the
      // kept original (pre-downscale / pre-HEIC-conversion) when there is one
      // this browser can show — see broker/uploads.ts.
      if (url.searchParams.has("full")) {
        const orig = resolveFullSizeUpload(rel, req.headers.get("user-agent"));
        if (orig) return Response.redirect(orig, 302);
      }
      return new Response(file);
    }

    if (req.method === "POST") {
      let body: any;
      try {
        body = await req.json();
      } catch {
        return Response.json({ error: "invalid json" }, { status: 400 });
      }
      const handler = POST_ROUTES[path];
      if (!handler) {
        return Response.json({ error: "not found" }, { status: 404 });
      }
      if (ORIGIN_GUARDED_PATHS.has(path) && !sameOriginOk(req)) {
        return Response.json(
          { error: "forbidden (cross-origin)" },
          { status: 403 },
        );
      }
      try {
        return jsonResponse(req, await handler(body));
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return Response.json({ error: msg }, { status: 500 });
      }
    }

    // Prebuilt frontend assets (index-<hash>.js / .css). Checked last, just
    // before the catch-all, so it can never shadow a broker route; it only
    // matches top-level files that actually exist in the dist dir. The names
    // are content-hashed, so they are safe to cache forever.
    if (webDistDir && req.method === "GET") {
      const asset = resolveDistAsset(webDistDir, path);
      if (asset) {
        return compressedAsset(req, asset, {
          "cache-control": "public, max-age=31536000, immutable",
        });
      }
    }

    return new Response("discussion-tree broker", { status: 200 });
  },
  websocket: {
    open(ws) {
      const { boardId } = ws.data as { boardId: string };
      subscribe(boardId, ws);
      // Tell the client which frontend this process serves. It remembers the
      // first value it sees; a reconnect carrying a DIFFERENT one means its own
      // bundle is stale (see broker/web-build-id.ts). Sent on open rather than
      // fetched, so it costs nothing and cannot be forgotten.
      try {
        ws.send(JSON.stringify({ type: "hello", build_id: WEB_BUILD_ID }));
      } catch {
        /* socket died between accept and first send — nothing to do */
      }
    },
    close(ws) {
      const { boardId } = ws.data as { boardId: string };
      unsubscribe(boardId, ws);
    },
    message() {
      // No inbound WS messages used.
    },
  },
  });
} catch (e) {
  // Match loosely on the message: Bun surfaces a busy port as a plain Error
  // ("Failed to start server. Is port <n> in use?"), not a typed EADDRINUSE, so
  // check both spellings. Anything else is a real startup failure — re-throw it
  // rather than masking it behind a clean exit.
  const msg = e instanceof Error ? e.message : String(e);
  if (/in use|EADDRINUSE/i.test(msg)) {
    console.error(
      `[broker] :${PORT} already owned by another broker; exiting`,
    );
    process.exit(0);
  }
  throw e;
}

console.error(
  `[discussion-tree broker] listening on http://127.0.0.1:${server.port}`,
);
console.error(
  `[discussion-tree broker] state: ${HOME_DIR} · db: ${DB_PATH} · public: ${PUBLIC_URL}`,
);
