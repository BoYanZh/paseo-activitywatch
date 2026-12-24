import fs from "node:fs";
import path from "node:path";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";

export interface TimelineEntryLike {
  turnId?: string;
  item: AgentTimelineItem;
}

export interface DetectedFile {
  file: string;
  language: string | null;
}

const CODE_EXTENSION_LANGUAGES: Readonly<Record<string, string>> = {
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".tsx": "typescriptreact",
  ".js": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".jsx": "javascriptreact",
  ".py": "python",
  ".pyi": "python",
  ".rs": "rust",
  ".go": "go",
  ".java": "java",
  ".kt": "kotlin",
  ".kts": "kotlin",
  ".cs": "csharp",
  ".cpp": "cpp",
  ".cc": "cpp",
  ".cxx": "cpp",
  ".hpp": "cpp",
  ".hh": "cpp",
  ".c": "c",
  ".h": "c",
  ".rb": "ruby",
  ".php": "php",
  ".swift": "swift",
  ".scala": "scala",
  ".lua": "lua",
  ".zig": "zig",
  ".ex": "elixir",
  ".exs": "elixir",
  ".hs": "haskell",
  ".ml": "ocaml",
  ".mli": "ocaml",
  ".sh": "shellscript",
  ".bash": "shellscript",
  ".zsh": "shellscript",
  ".fish": "fish",
  ".ps1": "powershell",
  ".psm1": "powershell",
  ".bat": "bat",
  ".cmd": "bat",
  ".sql": "sql",
  ".vue": "vue",
  ".svelte": "svelte",
  ".astro": "astro",
  ".html": "html",
  ".htm": "html",
  ".css": "css",
  ".scss": "scss",
  ".sass": "sass",
  ".less": "less",
  ".graphql": "graphql",
  ".gql": "graphql",
  ".proto": "protobuf",
  ".tf": "terraform",
  ".r": "r",
  ".dart": "dart",
  ".ipynb": "jupyter",
};

const SECONDARY_EXTENSION_LANGUAGES: Readonly<Record<string, string>> = {
  ".md": "markdown",
  ".mdx": "mdx",
  ".json": "json",
  ".jsonc": "jsonc",
  ".yaml": "yaml",
  ".yml": "yaml",
  ".toml": "toml",
  ".xml": "xml",
  ".ini": "ini",
  ".env": "dotenv",
  ".csv": "csv",
  ".txt": "plaintext",
};

const FILENAME_LANGUAGES: Readonly<Record<string, string>> = {
  dockerfile: "dockerfile",
  makefile: "makefile",
  "cmakelists.txt": "cmake",
  justfile: "just",
  "cargo.toml": "toml",
  "pyproject.toml": "toml",
  "package.json": "json",
  "tsconfig.json": "jsonc",
};

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "out",
  "target",
  ".venv",
  "venv",
  "__pycache__",
  ".ruff_cache",
  ".pytest_cache",
  ".mypy_cache",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  "vendor",
  "coverage",
  "bin",
  "obj",
]);

const WORKSPACE_SCAN_MAX_DEPTH = 3;
const WORKSPACE_SCAN_MAX_FILES = 300;
const WORKSPACE_LANG_CACHE_TTL_MS = 5 * 60_000;
const FILE_PATH_KEYS = ["filePath", "file_path", "TargetFile", "path", "file", "notebook_path"];
const IGNORED_SHELL_EXTENSIONS = new Set([".log", ".tmp", ".bak", ".lock"]);

const SHELL_WRITE_PATTERNS: readonly RegExp[] = [
  /\b(?:Set-Content|Add-Content|Out-File)\b(?:\s+-(?:LiteralPath|Path|FilePath))?\s+(?:"([^"]+)"|'([^']+)'|([^\s;|&'"()]+))/gi,
  /\bPath\(\s*(?:"([^"]+)"|'([^']+)')\s*\)/g,
  /\bopen\(\s*(?:"([^"]+)"|'([^']+)')\s*,\s*["'][wa]/g,
  /\bsed\s+-i(?:\S*)\s+(?:'[^']*'|"[^"]*"|\S+)\s+(?:"([^"]+)"|'([^']+)'|([^\s;|&'"()]+))/g,
  /\btee(?:\s+-a)?\s+(?:"([^"]+)"|'([^']+)'|([^\s;|&'"()]+))/g,
  /(?:^|[\s;|&])>{1,2}\s*(?:"([^"]+)"|'([^']+)'|([^\s;|&'"()]+))/g,
];

const SHELL_READ_PATTERNS: readonly RegExp[] = [
  /\b(?:Get-Content|gc|cat|head|tail|bat|less|nl)\b(?:\s+-(?:LiteralPath|Path|FilePath|n|c|First|Last|Skip|Tail|TotalCount)\s+\S+)*\s+(?:"([^"]+)"|'([^']+)'|([^\s;|&'"()]+))/gi,
];

const GIT_DIFF_STAT_LINE_RE = /^\s*([^\s|][^|]*?)\s+\|\s+\d+\s+[+-]+\s*$/gm;

interface CachedLanguage {
  language: string;
  expiresAt: number;
}

const workspaceLanguageCache = new Map<string, CachedLanguage>();

export function detectLanguageForFile(filePath: string): string | null {
  const base = path.basename(filePath).toLowerCase();
  const byName = FILENAME_LANGUAGES[base];
  if (byName) return byName;

  const ext = path.extname(base);
  if (!ext) return null;

  return CODE_EXTENSION_LANGUAGES[ext] ?? SECONDARY_EXTENSION_LANGUAGES[ext] ?? null;
}

export function detectWorkspaceLanguage(rootDir: string): string {
  const key = path.resolve(rootDir);
  const cached = workspaceLanguageCache.get(key);
  const now = Date.now();
  if (cached && cached.expiresAt > now) {
    return cached.language;
  }

  const language = scanWorkspaceLanguage(key);
  workspaceLanguageCache.set(key, {
    language,
    expiresAt: now + WORKSPACE_LANG_CACHE_TTL_MS,
  });
  return language;
}

function scanWorkspaceLanguage(rootDir: string): string {
  const codeCounts = new Map<string, number>();
  const secondaryCounts = new Map<string, number>();
  const queue: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }];
  let scannedFiles = 0;

  while (queue.length > 0 && scannedFiles < WORKSPACE_SCAN_MAX_FILES) {
    const current = queue.shift()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (scannedFiles >= WORKSPACE_SCAN_MAX_FILES) break;

      if (entry.isDirectory()) {
        if (current.depth < WORKSPACE_SCAN_MAX_DEPTH && !IGNORED_DIRS.has(entry.name)) {
          queue.push({ dir: path.join(current.dir, entry.name), depth: current.depth + 1 });
        }
        continue;
      }

      if (!entry.isFile()) continue;
      scannedFiles += 1;

      const lower = entry.name.toLowerCase();
      const ext = path.extname(lower);
      const codeLang = CODE_EXTENSION_LANGUAGES[ext];
      if (codeLang) {
        codeCounts.set(codeLang, (codeCounts.get(codeLang) ?? 0) + 1);
        continue;
      }

      const secLang = FILENAME_LANGUAGES[lower] ?? SECONDARY_EXTENSION_LANGUAGES[ext];
      if (secLang) {
        secondaryCounts.set(secLang, (secondaryCounts.get(secLang) ?? 0) + 1);
      }
    }
  }

  return pickTopKey(codeCounts) ?? pickTopKey(secondaryCounts) ?? "unknown";
}

function pickTopKey(counts: Map<string, number>): string | null {
  let bestKey: string | null = null;
  let bestCount = 0;
  for (const [key, count] of counts) {
    if (count > bestCount) {
      bestKey = key;
      bestCount = count;
    }
  }
  return bestKey;
}

export function normalizeDisplayFile(filePath: string, rootDir: string | null): string {
  let trimmed = filePath.trim();
  if (!trimmed) return "";

  if (trimmed.startsWith("file://")) {
    try {
      trimmed = decodeURIComponent(trimmed.replace(/^file:\/\//i, ""));
    } catch {
      trimmed = trimmed.replace(/^file:\/\//i, "");
    }
  }

  // Strip a leading slash on Windows drive paths such as "/C:/path/to/file".
  if (/^\/[a-zA-Z]:[\\/]/.test(trimmed)) {
    trimmed = trimmed.slice(1);
  }

  if (rootDir && path.isAbsolute(trimmed)) {
    const rel = path.relative(rootDir, trimmed);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      return rel.replace(/\\/g, "/");
    }
  }

  return trimmed.replace(/\\/g, "/");
}

export function extractLatestFileFromTimeline(
  entries: readonly TimelineEntryLike[],
  turnId: string | null,
  rootDir: string | null,
): DetectedFile | null {
  const hasAnyTurnId = entries.some((entry) => Boolean(entry.turnId));
  const relevant =
    turnId && hasAnyTurnId ? entries.filter((entry) => entry.turnId === turnId) : entries;
  let latestWrite: DetectedFile | null = null;
  let latestRead: DetectedFile | null = null;

  for (const entry of relevant) {
    const item = entry.item;
    if (item.type !== "tool_call") continue;

    const extracted = extractToolCallFile(item.detail);
    if (!extracted) continue;

    const display = normalizeDisplayFile(extracted.filePath, rootDir);
    if (!display) continue;

    const detected: DetectedFile = {
      file: display,
      language: detectLanguageForFile(extracted.filePath),
    };

    if (extracted.isWrite) {
      latestWrite = detected;
    } else {
      latestRead = detected;
    }
  }

  return latestWrite ?? latestRead;
}

function extractToolCallFile(
  detail: AgentTimelineItem extends { detail?: infer D } ? D : unknown,
): { filePath: string; isWrite: boolean } | null {
  if (!detail || typeof detail !== "object") return null;
  const record = detail as Record<string, unknown>;
  const type = record.type;

  if ((type === "edit" || type === "write") && typeof record.filePath === "string") {
    return { filePath: record.filePath, isWrite: true };
  }
  if (type === "read" && typeof record.filePath === "string") {
    return { filePath: record.filePath, isWrite: false };
  }
  if (type === "shell") {
    const command = typeof record.command === "string" ? record.command : "";
    const output = typeof record.output === "string" ? record.output : "";
    return extractFileFromShell(command, output);
  }
  if (type === "unknown" && record.input && typeof record.input === "object") {
    const input = record.input as Record<string, unknown>;
    for (const key of FILE_PATH_KEYS) {
      const val = input[key];
      if (typeof val === "string" && looksLikeFilePath(val)) {
        return { filePath: val, isWrite: false };
      }
    }
  }

  return null;
}

function extractFileFromShell(
  command: string,
  output: string,
): { filePath: string; isWrite: boolean } | null {
  const fromWrite = findLastShellMatch(command, SHELL_WRITE_PATTERNS);
  if (fromWrite) {
    return { filePath: fromWrite, isWrite: true };
  }

  const fromDiffStat = findLastGitDiffStatFile(output);
  if (fromDiffStat) {
    return { filePath: fromDiffStat, isWrite: true };
  }

  const fromRead = findLastShellMatch(command, SHELL_READ_PATTERNS);
  if (fromRead) {
    return { filePath: fromRead, isWrite: false };
  }

  return null;
}

function findLastShellMatch(text: string, patterns: readonly RegExp[]): string | null {
  if (!text) return null;
  let last: string | null = null;
  let lastIndex = -1;

  for (const pattern of patterns) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      const raw = match[1] ?? match[2] ?? match[3] ?? "";
      const candidate = cleanShellCandidate(raw);
      if (candidate && match.index >= lastIndex) {
        last = candidate;
        lastIndex = match.index;
      }
    }
  }

  return last;
}

function findLastGitDiffStatFile(output: string): string | null {
  if (!output) return null;
  let last: string | null = null;
  GIT_DIFF_STAT_LINE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = GIT_DIFF_STAT_LINE_RE.exec(output)) !== null) {
    const candidate = cleanShellCandidate(match[1] ?? "");
    if (candidate) {
      last = candidate;
    }
  }
  return last;
}

function cleanShellCandidate(raw: string): string | null {
  const cleaned = raw.trim().replace(/^["']|["']$/g, "").replace(/[),;]+$/, "");
  if (!cleaned || cleaned.startsWith("-") || cleaned.startsWith("$")) return null;
  if (/^[a-z]+:\/\//i.test(cleaned) && !/^file:\/\//i.test(cleaned)) return null;
  if (/[*?\n\r<>|]/.test(cleaned)) return null;
  if (!looksLikeFilePath(cleaned)) return null;

  const ext = path.extname(cleaned).toLowerCase();
  if (IGNORED_SHELL_EXTENSIONS.has(ext)) return null;
  if (!detectLanguageForFile(cleaned)) return null;

  return cleaned;
}

function looksLikeFilePath(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 260 || trimmed.includes("\n")) return false;
  return Boolean(path.extname(trimmed)) || trimmed.includes("/") || trimmed.includes("\\");
}

export function clearLanguageCache(): void {
  workspaceLanguageCache.clear();
}
