import path from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { ActivityWatchClient, type EditorActivityData } from "./server/activitywatch";
import {
  clearLanguageCache,
  detectWorkspaceLanguage,
  extractLatestFileFromTimeline,
  sanitizeLabel,
} from "./server/language";

const METADATA_CACHE_TTL_MS = 60_000;

interface WorkspaceInfo {
  project: string;
  name: string | null;
  rootPath: string;
}

interface ActiveTurn {
  startedAtMs: number;
}

export default function contribute(server: PluginServerContext) {
  const aw = new ActivityWatchClient();
  const activeTurns = new Map<string, ActiveTurn>();
  const workspaceCache = new Map<string, WorkspaceInfo>();
  let projectRoots: Array<{ name: string; rootPath: string }> = [];
  let metadataCacheExpiresAt = 0;
  let lastRecordedEndMs = 0;
  let disposed = false;

  async function refreshMetadata(paseo: PaseoApi, force = false): Promise<void> {
    const now = Date.now();
    if (!force && now < metadataCacheExpiresAt && workspaceCache.size > 0) {
      return;
    }

    try {
      const [projectsRes, workspacesRes] = await Promise.all([
        paseo.projects.list(),
        paseo.workspaces.list(),
      ]);

      const nextProjectRoots: Array<{ name: string; rootPath: string }> = [];
      for (const proj of projectsRes.projects) {
        const name = (proj.projectCustomName || proj.projectDisplayName || "").trim();
        if (name && proj.projectRootPath) {
          nextProjectRoots.push({ name, rootPath: path.resolve(proj.projectRootPath) });
        }
      }
      // Match longest root path first for nested project directories.
      nextProjectRoots.sort((a, b) => b.rootPath.length - a.rootPath.length);
      projectRoots = nextProjectRoots;

      workspaceCache.clear();
      for (const ws of workspacesRes.entries) {
        const rootPath = ws.workspaceDirectory || ws.projectRootPath || "";
        const project =
          (ws.projectCustomName || ws.projectDisplayName || "").trim() ||
          fallbackProjectName(ws.projectRootPath || rootPath);
        workspaceCache.set(ws.id, {
          project,
          name: ws.name ?? null,
          rootPath: rootPath ? path.resolve(rootPath) : "",
        });
      }

      metadataCacheExpiresAt = now + METADATA_CACHE_TTL_MS;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[paseo-activitywatch] metadata refresh failed: ${message}`);
    }
  }

  function resolveProjectFromCwd(cwd: string): WorkspaceInfo {
    const resolved = path.resolve(cwd);
    const lowerResolved = resolved.toLowerCase();
    for (const proj of projectRoots) {
      const lowerRoot = proj.rootPath.toLowerCase();
      if (
        lowerResolved === lowerRoot ||
        lowerResolved.startsWith(lowerRoot + path.sep.toLowerCase())
      ) {
        return { project: proj.name, name: null, rootPath: proj.rootPath };
      }
    }
    return { project: fallbackProjectName(resolved), name: null, rootPath: resolved };
  }

  async function resolveWorkspaceInfo(
    paseo: PaseoApi,
    workspaceId: string | null,
    cwd: string,
  ): Promise<WorkspaceInfo> {
    await refreshMetadata(paseo);
    if (workspaceId) {
      const hit = workspaceCache.get(workspaceId);
      if (hit) return hit;

      await refreshMetadata(paseo, true);
      const retry = workspaceCache.get(workspaceId);
      if (retry) return retry;
    }

    return resolveProjectFromCwd(cwd);
  }

  function invalidateMetadata(): void {
    metadataCacheExpiresAt = 0;
  }

  const cleanups = [
    server.addHook("agent.turn.before", async ({ agent }) => {
      if (disposed || agent.background) return;
      activeTurns.set(agent.id, { startedAtMs: Date.now() });
    }),

    server.addHook("agent.turn.after", async ({ agent, turnId }, { paseo }) => {
      if (disposed || agent.background) return;

      const endedAtMs = Date.now();
      const turn = activeTurns.get(agent.id);
      activeTurns.delete(agent.id);
      if (!turn) return;

      // Trim any overlap with an already-recorded turn so parallel turns do not double-count.
      const effectiveStartMs = Math.max(turn.startedAtMs, lastRecordedEndMs);
      if (endedAtMs <= effectiveStartMs) return;

      const info = await resolveWorkspaceInfo(paseo, agent.workspaceId, agent.cwd);
      const rootPath = info.rootPath || agent.cwd;

      let touchedFile: { file: string; language: string | null } | null = null;
      try {
        const timeline = await paseo.agents.ref(agent.id).timeline.refetch({
          direction: "tail",
          limit: 1,
          wholeTurns: true,
        });
        touchedFile = extractLatestFileFromTimeline(timeline.entries, turnId, rootPath);
      } catch {
        // Turn timeline may already be closed or unavailable; fall back to workspace metadata.
      }

      const data: EditorActivityData = {
        file:
          touchedFile?.file ||
          sanitizeLabel(info.name || agent.title || `${info.project}-${agent.provider}`, info.project),
        project: info.project,
        language: touchedFile?.language || (rootPath ? detectWorkspaceLanguage(rootPath) : "unknown"),
      };

      const sent = await aw.sendEvent(
        data,
        new Date(effectiveStartMs),
        (endedAtMs - effectiveStartMs) / 1000,
      );
      if (sent && endedAtMs > lastRecordedEndMs) {
        lastRecordedEndMs = endedAtMs;
      }
    }),

    server.addHook("agent.close.after", async ({ agent }) => {
      activeTurns.delete(agent.id);
    }),

    server.addHook("agent.archive.after", async ({ agent }) => {
      activeTurns.delete(agent.id);
    }),

    server.addHook("workspace.create.after", async () => {
      invalidateMetadata();
    }),

    server.addHook("workspace.archive.after", async () => {
      invalidateMetadata();
    }),
  ];

  // Ensure the ActivityWatch bucket exists at startup so the Editor tab recognizes it right away.
  void aw.ensureBucket().catch(() => {
    // Retried lazily on the next event when ActivityWatch becomes reachable.
  });

  return () => {
    disposed = true;
    for (const stop of cleanups) stop();
    activeTurns.clear();
    workspaceCache.clear();
    clearLanguageCache();
  };
}

function fallbackProjectName(dirPath: string): string {
  const base = path.basename(dirPath.replace(/[\\/]+$/, ""));
  return base || "paseo";
}
