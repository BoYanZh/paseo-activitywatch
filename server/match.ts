export type Row = { timestamp: string; duration: number; data: Record<string, string> };
export type Identity = { host: string; serverId: string; project: string; agent: string };
export type Directory = Map<string, Identity | null>;
export const start = (e: Row) => Date.parse(e.timestamp);
export const end = (e: Row) => start(e) + Math.round(e.duration * 1000);

export function identify(index: Directory, title: string, id: Identity) {
  const key = title.trim();
  if (key) index.set(key, index.has(key) ? null : id);
}

export function intervals(windows: Row[], afk: Row[], from: number, to: number, index: Directory) {
  const events = [];
  let cursor = from;
  const byTime = (a: Row, b: Row) => start(a) - start(b);
  for (const w of windows.slice().sort(byTime)) {
    if (!/^paseo(?:\.exe)?$/i.test(w.data.app)) continue;
    const id = index.get(w.data.title?.trim());
    for (const a of afk.slice().sort(byTime)) {
      if (a.data.status !== "not-afk") continue;
      const left = Math.max(cursor, start(w), start(a));
      const right = Math.min(to, end(w), end(a));
      if (right <= left) continue;
      events.push({ left, right, data: id ?? {
        host: "unknown", project: "unknown", agent: "", serverId: "",
        reason: id === null ? "ambiguous" : "unmatched",
      } });
      cursor = right;
    }
  }
  return events;
}
