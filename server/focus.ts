import type { PluginHookContext, PluginServerContext } from "@getpaseo/plugin/server";
import { focus } from "../shared/focus";
import { ActivityWatchClient } from "./activitywatch";
import { identify, intervals, end, type Directory, type Row } from "./match";

type PaseoApi = PluginHookContext["paseo"];

async function directory(api: PaseoApi) {
  const { self, hosts } = await api.hosts.list();
  const index: Directory = new Map();
  const online = hosts.filter(h => h.status === "online" && h.serverId);
  const targets = [self, ...online];
  const results = await Promise.allSettled(targets.map(async h => {
    const serverId = h.serverId!;
    const host = h.label || serverId;
    const client = serverId === self.serverId ? api : await api.hosts.client(serverId);
    try {
      const projects = new Map((await client.workspaces.list()).entries.map(w =>
        [w.id, w.projectCustomName || w.projectDisplayName]));
      let cursor: string | undefined;
      do {
        const page = await client.agents.list({ page: { limit: 100, cursor } });
        for (const { agent } of page.entries) {
          if (!agent.title || agent.background || agent.archivedAt) continue;
          const project = projects.get(agent.workspaceId || "") || agent.cwd.split(/[\\/]/).pop() || "unknown";
          identify(index, agent.title, { host, serverId, project, agent: agent.id });
        }
        cursor = page.pageInfo.nextCursor || undefined;
      } while (cursor);
    } finally {
      if (client !== api) await client.dispose();
    }
  }));
  results.forEach((result, i) => {
    if (result.status === "rejected") console.warn("Focus host unavailable:", targets[i].label);
  });
  if (results.every(r => r.status === "rejected")) throw new Error("No host available");
  return index;
}

const name = "aw-watcher-paseo-focus";
const base = (process.env.ACTIVITYWATCH_URL || "http://127.0.0.1:5600").replace(/\/+$/, "");
async function recent(bucket: string, limit = 200): Promise<Row[]> {
  const res = await fetch(base + "/api/0/buckets/" + encodeURIComponent(bucket) + "/events?limit=" + limit,
    { signal: AbortSignal.timeout(4000) });
  if (!res.ok) throw new Error("ActivityWatch " + res.status);
  return res.json() as Promise<Row[]>;
}

export function watchFocus(server: PluginServerContext) {
  const sink = new ActivityWatchClient({ clientName: name, eventType: "paseo.focus" });
  const clients = new Set<PaseoApi>();
  let busy = false;
  let stopped = false;
  let index: Directory = new Map();
  let expires = 0;
  let cursor = Date.now() - 300000;
  let restored = false;
  let nextWarning = 0;
  async function tick() {
    const api = clients.values().next().value;
    if (!api || busy || stopped) return;
    busy = true;
    try {
      const bucket = await sink.ensureBucket();
      if (!bucket) return;
      if (!restored) {
        const [last] = await recent(bucket, 1);
        if (last) cursor = Math.max(cursor, end(last));
        restored = true;
      }
      const suffix = bucket.slice(name.length);
      const [windows, afk] = await Promise.all([
        recent("aw-watcher-window" + suffix), recent("aw-watcher-afk" + suffix),
      ]);
      if (!windows.length || !afk.length) return;
      // Wait for the AFK watcher to finalize idle transitions.
      const until = Math.min(Date.now() - 190000, end(windows[0]), end(afk[0]));
      const from = Math.max(cursor, until - 300000);
      if (!expires || (Date.now() >= expires && intervals(windows, afk, from, until, index).length)) {
        index = await directory(api);
        if (!expires) {
          const counts = new Map<string, number>();
          for (const id of index.values()) if (id) counts.set(id.host, (counts.get(id.host) || 0) + 1);
          console.info("Paseo focus indexed:", JSON.stringify(Object.fromEntries(counts)));
        }
        expires = Date.now() + 60000;
      }
      if (until <= cursor) return;
      for (const e of intervals(windows, afk, from, until, index)) {
        if (stopped || !clients.has(api)) return;
        if (!await sink.sendEvent(e.data, new Date(e.left), (e.right - e.left) / 1000)) return;
        cursor = e.right;
      }
      cursor = until;
    } catch (err) {
      if (Date.now() >= nextWarning) {
        console.warn("Paseo focus:", err instanceof Error ? err.message : "unavailable");
        nextWarning = Date.now() + 60000;
      }
    } finally { busy = false; }
  }
  server.handle(focus, (_, { paseo }) => {
    clients.add(paseo);
    void tick();
    return () => { clients.delete(paseo); };
  });
  const timer = setInterval(() => void tick(), 15000);
  return () => { stopped = true; clearInterval(timer); clients.clear(); };
}
