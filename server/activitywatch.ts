import os from "node:os";

export interface EditorActivityData {
  file: string;
  project: string;
  language: string;
}

export interface ActivityWatchClientOptions {
  baseUrl?: string;
  clientName?: string;
  eventType?: string;
  timeoutMs?: number;
}

const DEFAULT_BASE_URL = "http://127.0.0.1:5600";
const DEFAULT_CLIENT_NAME = "aw-watcher-paseo";
const DEFAULT_EVENT_TYPE = "app.editor.activity";
const DEFAULT_TIMEOUT_MS = 3000;
const ERROR_LOG_COOLDOWN_MS = 60_000;

export class ActivityWatchClient {
  private readonly baseUrl: string;
  private readonly clientName: string;
  private readonly eventType: string;
  private readonly timeoutMs: number;
  private bucketId: string | null = null;
  private bucketReady = false;
  private lastErrorLogAt = 0;

  constructor(options: ActivityWatchClientOptions = {}) {
    const rawUrl = options.baseUrl ?? process.env.ACTIVITYWATCH_URL ?? DEFAULT_BASE_URL;
    this.baseUrl = rawUrl.replace(/\/+$/, "");
    this.clientName = options.clientName ?? DEFAULT_CLIENT_NAME;
    this.eventType = options.eventType ?? DEFAULT_EVENT_TYPE;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  getBucketId(): string | null {
    return this.bucketId;
  }

  async ensureBucket(): Promise<string | null> {
    if (this.bucketReady && this.bucketId) {
      return this.bucketId;
    }

    const hostname = await this.resolveHostname();
    const bucketId = `${this.clientName}_${hostname}`;

    const res = await fetch(`${this.baseUrl}/api/0/buckets/${encodeURIComponent(bucketId)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client: this.clientName,
        type: this.eventType,
        hostname,
      }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (res.status === 200 || res.status === 201 || res.status === 304) {
      this.bucketId = bucketId;
      this.bucketReady = true;
      this.lastErrorLogAt = 0;
      return bucketId;
    }

    throw new Error(`create bucket ${bucketId} returned HTTP ${res.status}`);
  }

  async sendHeartbeat(
    data: EditorActivityData,
    pulsetimeSeconds: number,
    timestamp = new Date(),
  ): Promise<boolean> {
    try {
      let bucketId = await this.ensureBucket();
      if (!bucketId) return false;

      const url = `${this.baseUrl}/api/0/buckets/${encodeURIComponent(bucketId)}/heartbeat?pulsetime=${encodeURIComponent(String(pulsetimeSeconds))}`;
      const body = JSON.stringify({
        timestamp: timestamp.toISOString(),
        duration: 0,
        data,
      });

      let res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (res.status === 404) {
        this.bucketReady = false;
        bucketId = await this.ensureBucket();
        if (!bucketId) return false;
        const retryUrl = `${this.baseUrl}/api/0/buckets/${encodeURIComponent(bucketId)}/heartbeat?pulsetime=${encodeURIComponent(String(pulsetimeSeconds))}`;
        res = await fetch(retryUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      }

      if (!res.ok) {
        throw new Error(`heartbeat HTTP ${res.status}`);
      }

      this.lastErrorLogAt = 0;
      return true;
    } catch (error) {
      this.bucketReady = false;
      this.logErrorThrottled(error);
      return false;
    }
  }

  private async resolveHostname(): Promise<string> {
    try {
      const res = await fetch(`${this.baseUrl}/api/0/info`, {
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (res.ok) {
        const info = (await res.json()) as { hostname?: unknown };
        if (typeof info.hostname === "string" && info.hostname.trim().length > 0) {
          return info.hostname.trim();
        }
      }
    } catch {
      // Fall back to OS hostname when /api/0/info is unavailable or malformed.
    }
    return os.hostname() || "unknown";
  }

  private logErrorThrottled(error: unknown): void {
    const now = Date.now();
    if (now - this.lastErrorLogAt < ERROR_LOG_COOLDOWN_MS) {
      return;
    }
    this.lastErrorLogAt = now;
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[paseo-activitywatch] ${message}`);
  }
}
