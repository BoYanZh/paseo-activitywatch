import path from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginHookAgent } from "@getpaseo/plugin/server";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { ActivityWatchClient, type EditorActivityData } from "./server/activitywatch";
import {
  clearLanguageCache,
  detectWorkspaceLanguage,
  extractLatestFileFromTimeline,
  sanitizeLabel,
} from "./server/language";

const HEARTBEAT_INTERVAL_MS = 20_000;
const HEARTBEAT_PULSETIME_SECONDS = 45;
const METADATA_CACHE_TTL_MS = 60_000;

interface WorkspaceInfo {
  project: string;
  name: string | null;
  rootPath: string;
}

interface ActiveAgentState {
  agentId: string;
  workspaceId: string | null;
  cwd: string;
  provider: string;
  title: string | null;
  lastActiveAt: number;
  data: EditorActivityData;
}

interface LastKnownFile {
  file: string;
  language: string | null;
}

export default function contribute(server: PluginServerContext) {
  const aw = new ActivityWatchClient();
  const activeAgents = new Map<string, ActiveAgentState>();
  const lastFileByAgent = new Map<string, LastKnownFile>();
  const workspaceCache = new Map<string, WorkspaceInfo>();
  let projectRoots: Array<{ name: string; rootPath: string }> = [];
  let metadataCacheExpiresAt = 0;
  let timer: ReturnType<typeof setInterval> | null = null;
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

  async function buildActivityData(
    paseo: PaseoApi,
    agent: PluginHookAgent,
  ): Promise<{ data: EditorActivityData; rootPath: string }> {
    const info = await resolveWorkspaceInfo(paseo, agent.workspaceId, agent.cwd);
    const rootPath = info.rootPath || agent.cwd;
    const lastKnown = lastFileByAgent.get(agent.id);

    const file =
      lastKnown?.file ||
      sanitizeLabel(info.name || agent.title || `${info.project}-${agent.provider}`, info.project);
    const language = lastKnown?.language || (rootPath ? detectWorkspaceLanguage(rootPath) : "unknown");

    return {
      data: {
        file,
        project: info.project,
        language,
      },
      rootPath,
    };
  }

  function ensureTimer(): void {
    if (disposed || timer) return;
    timer = setInterval(() => {
      void flushMostRecentHeartbeat();
    }, HEARTBEAT_INTERVAL_MS);
    timer.unref?.();
  }

  function stopTimerIfIdle(): void {
    if (activeAgents.size === 0 && timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  async function flushMostRecentHeartbeat(): Promise<void> {
    if (disposed || activeAgents.size === 0) {
      stopTimerIfIdle();
      return;
    }

    let latest: ActiveAgentState | null = null;
    for (const state of activeAgents.values()) {
      if (!latest || state.lastActiveAt > latest.lastActiveAt) {
        latest = state;
      }
    }
    if (!latest) return;

    await aw.sendHeartbeat(latest.data, HEARTBEAT_PULSETIME_SECONDS);
  }

  async function markAgentActive(paseo: PaseoApi, agent: PluginHookAgent): Promise<void> {
    if (disposed || agent.background) return;

    const { data } = await buildActivityData(paseo, agent);
    activeAgents.set(agent.id, {
      agentId: agent.id,
      workspaceId: agent.workspaceId,
      cwd: agent.cwd,
      provider: agent.provider,
      title: agent.title,
      lastActiveAt: Date.now(),
      data,
    });

    ensureTimer();
    await aw.sendHeartbeat(data, HEARTBEAT_PULSETIME_SECONDS);
  }

  function invalidateMetadata(): void {
    metadataCacheExpiresAt = 0;
  }

  const cleanups = [
    server.addHook("agent.turn.before", async ({ agent }, { paseo }) => {
      await markAgentActive(paseo, agent);
    }),

    server.addHook("agent.permission.before", async ({ agent }, { paseo }) => {
      await markAgentActive(paseo, agent);
    }),

    server.addHook("agent.turn.after", async ({ agent, turnId }, { paseo }) => {
      if (disposed || agent.background) return;

      const info = await resolveWorkspaceInfo(paseo, agent.workspaceId, agent.cwd);
      const rootPath = info.rootPath || agent.cwd;

      try {
        const timeline = await paseo.agents.ref(agent.id).timeline.refetch({
          direction: "tail",
          limit: 1,
          wholeTurns: true,
        });
        const detected = extractLatestFileFromTimeline(timeline.entries, turnId, rootPath);
        if (detected) {
          lastFileByAgent.set(agent.id, detected);
        }
      } catch {
        // Turn timeline may already be closed or unavailable; fall back to cached/workspace data.
      }

      const { data } = await buildActivityData(paseo, agent);
      await aw.sendHeartbeat(data, HEARTBEAT_PULSETIME_SECONDS);

      activeAgents.delete(agent.id);
      stopTimerIfIdle();
    }),

    server.addHook("agent.close.after", async ({ agent }) => {
      activeAgents.delete(agent.id);
      lastFileByAgent.delete(agent.id);
      stopTimerIfIdle();
    }),

    server.addHook("agent.archive.after", async ({ agent }) => {
      activeAgents.delete(agent.id);
      lastFileByAgent.delete(agent.id);
      stopTimerIfIdle();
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
    // Retried lazily on the next heartbeat when ActivityWatch becomes reachable.
  });

  return () => {
    disposed = true;
    for (const stop of cleanups) stop();
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    activeAgents.clear();
    lastFileByAgent.clear();
    workspaceCache.clear();
    clearLanguageCache();
  };
}

function fallbackProjectName(dirPath: string): string {
  const base = path.basename(dirPath.replace(/[\\/]+$/, ""));
  return base || "paseo";
}
