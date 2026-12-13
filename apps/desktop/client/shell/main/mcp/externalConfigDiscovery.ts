import { lstat, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ExternalMcpConfigSource } from '@closure/shared-contracts';

const MAX_EXTERNAL_MCP_CONFIG_BYTES = 1024 * 1024;
const MAX_SERVERS_PER_SOURCE = 128;

export interface ExternalMcpDiscoveryDeps {
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly readFileUtf8?: (filePath: string) => Promise<string>;
  readonly statFile?: (
    filePath: string,
  ) => Promise<{ isFile: boolean; isSymbolicLink: boolean; size: number } | null>;
}

interface CandidateConfigLocation {
  readonly sourceId: string;
  readonly label: string;
  readonly configPath: string;
}

function getCandidateLocations(
  platform: NodeJS.Platform,
  homeDir: string,
  env: NodeJS.ProcessEnv,
): CandidateConfigLocation[] {
  const join = platform === 'win32' ? path.win32.join : path.posix.join;
  if (platform === 'darwin') {
    return [
      {
        sourceId: 'claude-desktop',
        label: 'Claude Desktop',
        configPath: join(
          homeDir,
          'Library',
          'Application Support',
          'Claude',
          'claude_desktop_config.json',
        ),
      },
      {
        sourceId: 'cursor',
        label: 'Cursor',
        configPath: join(homeDir, '.cursor', 'mcp.json'),
      },
      {
        sourceId: 'windsurf',
        label: 'Windsurf',
        configPath: join(homeDir, '.codeium', 'windsurf', 'mcp_config.json'),
      },
    ];
  }
  if (platform === 'win32') {
    const appData = env.APPDATA?.trim() || join(homeDir, 'AppData', 'Roaming');
    return [
      {
        sourceId: 'claude-desktop',
        label: 'Claude Desktop',
        configPath: join(appData, 'Claude', 'claude_desktop_config.json'),
      },
      {
        sourceId: 'cursor',
        label: 'Cursor',
        configPath: join(homeDir, '.cursor', 'mcp.json'),
      },
      {
        sourceId: 'windsurf',
        label: 'Windsurf',
        configPath: join(homeDir, '.codeium', 'windsurf', 'mcp_config.json'),
      },
    ];
  }
  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || join(homeDir, '.config');
  return [
    {
      sourceId: 'claude-desktop',
      label: 'Claude Desktop',
      configPath: join(xdgConfig, 'Claude', 'claude_desktop_config.json'),
    },
    {
      sourceId: 'cursor',
      label: 'Cursor',
      configPath: join(homeDir, '.cursor', 'mcp.json'),
    },
    {
      sourceId: 'windsurf',
      label: 'Windsurf',
      configPath: join(homeDir, '.codeium', 'windsurf', 'mcp_config.json'),
    },
  ];
}

/**
 * Strips any credentials, query tokens, or fragments from an external MCP URL
 * so third-party secrets never cross IPC boundaries.
 */
export function sanitizeExternalMcpUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 1024 || /[\0\r\n]/.test(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    // Strip userinfo, query string (may contain ?token=... or ?api_key=...), and hash
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return undefined;
  }
}

/**
 * Extracts only the executable command token (never args or env values) so
 * CLI secrets passed via `--api-key=...` or `env` never leak through IPC.
 */
function sanitizeCommandOnly(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512 || /[\0\r\n]/.test(trimmed)) return undefined;
  return trimmed;
}

/**
 * Strictly redacts an external MCP server's `env` map to key names only
 * (zero plaintext values ever retained or serialized).
 */
export function redactExternalMcpEnvKeys(rawEnv: unknown): string[] {
  if (!rawEnv || typeof rawEnv !== 'object' || Array.isArray(rawEnv)) return [];
  return Object.keys(rawEnv as Record<string, unknown>)
    .filter((k) => k.length > 0 && k.length <= 128 && !/[\0\r\n]/.test(k))
    .slice(0, 64);
}

function classifyTransport(
  entry: Record<string, unknown>,
  command: string | undefined,
  url: string | undefined,
): 'stdio' | 'sse' | 'streamable-http' | 'unknown' {
  const rawType =
    typeof entry.type === 'string'
      ? entry.type.trim().toLowerCase()
      : typeof entry.transport === 'string'
        ? entry.transport.trim().toLowerCase()
        : '';
  if (rawType === 'stdio') return 'stdio';
  if (rawType === 'sse') return 'sse';
  if (rawType === 'streamable-http' || rawType === 'http' || rawType === 'streamablehttp') {
    return 'streamable-http';
  }
  if (command) return 'stdio';
  if (url) {
    return /\/sse(?:\/|$)/i.test(url) ? 'sse' : 'streamable-http';
  }
  return 'unknown';
}

async function defaultStatFile(
  filePath: string,
): Promise<{ isFile: boolean; isSymbolicLink: boolean; size: number } | null> {
  try {
    const info = await lstat(filePath);
    return {
      isFile: info.isFile(),
      isSymbolicLink: info.isSymbolicLink(),
      size: info.size,
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * 100% read-only discovery of external MCP client configurations (Claude Desktop,
 * Cursor, Windsurf). Strictly strips/omits all `env` values, command args, and
 * URL credentials/query parameters so third-party secrets never cross IPC.
 */
export async function discoverExternalMcpConfigs(
  deps: ExternalMcpDiscoveryDeps = {},
): Promise<ExternalMcpConfigSource[]> {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const homeDir = deps.homeDir ?? env.HOME ?? os.homedir();
  const statFn = deps.statFile ?? defaultStatFile;
  const readFn = deps.readFileUtf8 ?? ((filePath: string) => readFile(filePath, 'utf8'));

  const locations = getCandidateLocations(platform, homeDir, env);
  const results: ExternalMcpConfigSource[] = [];

  for (const loc of locations) {
    let stat: { isFile: boolean; isSymbolicLink: boolean; size: number } | null;
    try {
      stat = await statFn(loc.configPath);
    } catch {
      results.push({
        sourceId: loc.sourceId,
        label: loc.label,
        configPath: loc.configPath,
        exists: false,
        serverCount: 0,
        serverNames: [],
        error: 'stat-failed',
      });
      continue;
    }

    if (!stat) {
      results.push({
        sourceId: loc.sourceId,
        label: loc.label,
        configPath: loc.configPath,
        exists: false,
        serverCount: 0,
        serverNames: [],
      });
      continue;
    }

    if (stat.isSymbolicLink || !stat.isFile || stat.size > MAX_EXTERNAL_MCP_CONFIG_BYTES) {
      results.push({
        sourceId: loc.sourceId,
        label: loc.label,
        configPath: loc.configPath,
        exists: true,
        serverCount: 0,
        serverNames: [],
        error: stat.isSymbolicLink
          ? 'symlink-refused'
          : stat.size > MAX_EXTERNAL_MCP_CONFIG_BYTES
            ? 'file-too-large'
            : 'not-a-file',
      });
      continue;
    }

    let parsed: unknown;
    try {
      const raw = await readFn(loc.configPath);
      parsed = JSON.parse(raw);
    } catch {
      results.push({
        sourceId: loc.sourceId,
        label: loc.label,
        configPath: loc.configPath,
        exists: true,
        serverCount: 0,
        serverNames: [],
        error: 'invalid-json',
      });
      continue;
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      results.push({
        sourceId: loc.sourceId,
        label: loc.label,
        configPath: loc.configPath,
        exists: true,
        serverCount: 0,
        serverNames: [],
        error: 'invalid-config-shape',
      });
      continue;
    }

    const root = parsed as Record<string, unknown>;
    const rawServers = root.mcpServers;
    if (!rawServers || typeof rawServers !== 'object' || Array.isArray(rawServers)) {
      results.push({
        sourceId: loc.sourceId,
        label: loc.label,
        configPath: loc.configPath,
        exists: true,
        serverCount: 0,
        serverNames: [],
        servers: [],
      });
      continue;
    }

    const servers: NonNullable<ExternalMcpConfigSource['servers']> = [];
    const serverNames: string[] = [];
    for (const [name, rawEntry] of Object.entries(rawServers as Record<string, unknown>)) {
      if (servers.length >= MAX_SERVERS_PER_SOURCE) break;
      const cleanName = name.trim();
      if (!cleanName || cleanName.length > 256 || /[\0\r\n]/.test(cleanName)) continue;
      if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue;
      const entry = rawEntry as Record<string, unknown>;
      // Explicitly consume env keys only (never copy values anywhere)
      void redactExternalMcpEnvKeys(entry.env);
      const command = sanitizeCommandOnly(entry.command);
      const url = sanitizeExternalMcpUrl(entry.url ?? entry.serverUrl);
      const transport = classifyTransport(entry, command, url);
      serverNames.push(cleanName);
      servers.push({
        name: cleanName,
        transport,
        ...(command !== undefined ? { command } : {}),
        ...(url !== undefined ? { url } : {}),
      });
    }

    results.push({
      sourceId: loc.sourceId,
      label: loc.label,
      configPath: loc.configPath,
      exists: true,
      serverCount: servers.length,
      serverNames,
      servers,
    });
  }

  return results;
}
