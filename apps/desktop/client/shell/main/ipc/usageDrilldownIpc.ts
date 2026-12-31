import { z } from 'zod';
import type {
  UsageChapterBreakdown,
  UsageDrilldownResponse,
  UsageDrilldownWindow,
  UsageProjectBreakdown,
  UsageCacheStatusSummary,
} from '@closure/shared-contracts';
import {
  usageByChapterSince,
  usageByProjectSince,
  usageCacheStatusSummarySince,
} from '@closure/storage-engine/db/llmUsageLedgerRepository';
import { listProjects } from '@closure/storage-engine/db/projectRepository';
import {
  createDomainActionRegistrar,
  type DomainActionRegistrar,
  type DomainActionRegistrarDefaults,
} from '../security/domainAction';
import { localMidnightMs, localMonthStartMs, usageWindowBoundaries } from './usageIpc';

const USAGE_DRILLDOWN_CHANNEL = 'usage:drilldown' as const;

const usageDrilldownInputSchema = z
  .object({
    window: z.enum(['today', 'last7d', 'month', 'all']).default('last7d'),
    projectId: z.string().trim().min(1).max(200).optional(),
  })
  .strict();

export type UsageDrilldownHandlerInput = z.infer<typeof usageDrilldownInputSchema>;

export interface UsageDrilldownDeps {
  readonly now?: () => number;
  readonly queryCacheSummary?: (
    sinceMs: number | null,
    projectId?: string,
  ) => UsageCacheStatusSummary;
  readonly queryByProject?: (sinceMs: number) => UsageProjectBreakdown[];
  readonly queryByChapter?: (projectId: string, sinceMs: number) => UsageChapterBreakdown[];
  readonly listProjectNames?: () => ReadonlyMap<string, string>;
}

export interface RegisterUsageDrilldownIpcOptions {
  readonly registrarDefaults?: DomainActionRegistrarDefaults;
  readonly deps?: UsageDrilldownDeps;
}

export function resolveDrilldownSinceMs(
  window: UsageDrilldownWindow,
  nowMs: number,
): number | null {
  switch (window) {
    case 'today':
      return localMidnightMs(nowMs);
    case 'last7d':
      return usageWindowBoundaries(nowMs).last7d;
    case 'month':
      return localMonthStartMs(nowMs);
    case 'all':
      return null;
  }
}

function readRegisteredProjectNames(): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  try {
    for (const rec of listProjects()) {
      const id = rec.projectId?.trim();
      const name = rec.name?.trim();
      if (id && name) map.set(id, name);
    }
  } catch {
    // Graceful fallback when project registry DB is unavailable in tests or early boot.
  }
  return map;
}

/** Never leak local filesystem paths when falling back from an unregistered projectId. */
export function resolveSafeProjectLabel(
  projectId: string | null,
  nameMap: ReadonlyMap<string, string>,
): string {
  if (!projectId || !projectId.trim()) return '';
  const trimmed = projectId.trim();
  const known = nameMap.get(trimmed);
  if (known) return known;
  const tail = trimmed
    .split(/[\\/]/)
    .map((part) => part.trim())
    .filter(Boolean)
    .pop();
  return (tail || trimmed).slice(0, 48);
}

export function buildUsageDrilldown(
  rawInput: UsageDrilldownHandlerInput,
  deps: UsageDrilldownDeps = {},
): UsageDrilldownResponse {
  const input = usageDrilldownInputSchema.parse(rawInput);
  const nowMs = (deps.now ?? Date.now)();
  const sinceMs = resolveDrilldownSinceMs(input.window, nowMs);
  const querySince = sinceMs ?? 0;

  const queryCache = deps.queryCacheSummary ?? usageCacheStatusSummarySince;
  const queryProjects = deps.queryByProject ?? usageByProjectSince;
  const queryChapters = deps.queryByChapter ?? usageByChapterSince;
  const nameMap = (deps.listProjectNames ?? readRegisteredProjectNames)();

  const cacheSummary = queryCache(sinceMs, input.projectId);
  const projects = queryProjects(querySince).map((row) => ({
    ...row,
    projectLabel: resolveSafeProjectLabel(row.projectId, nameMap),
  }));
  const chapters = input.projectId ? queryChapters(input.projectId, querySince) : [];

  return {
    window: input.window,
    ...(input.projectId ? { projectId: input.projectId } : {}),
    cacheSummary,
    projects,
    chapters,
  };
}

export function registerUsageDrilldownIpc(
  options: RegisterUsageDrilldownIpcOptions = {},
): DomainActionRegistrar {
  const registrar = createDomainActionRegistrar({
    frame: 'main',
    auth: 'frame-only',
    redactDto: true,
    ...options.registrarDefaults,
  });

  registrar.action<[UsageDrilldownHandlerInput], UsageDrilldownResponse>({
    channel: USAGE_DRILLDOWN_CHANNEL,
    schema: usageDrilldownInputSchema,
    sandboxWrite: 'allow',
    pathScope: 'none',
    projectLock: false,
    handler: (_ctx, input) => buildUsageDrilldown(input, options.deps),
  });

  return registrar;
}
