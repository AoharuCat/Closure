import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  RUNTIME_INCIDENT_ITEM_MAX_CHARS,
  RUNTIME_INCIDENT_MAX_SUMMARY_ITEMS,
  RUNTIME_INCIDENT_SUMMARY_MAX_BYTES,
  type ProviderCircuitHealthSnapshot,
  type RuntimeIncidentActionKind,
  type RuntimeIncidentAutoResumeState,
  type RuntimeIncidentCategory,
  type RuntimeIncidentInput,
  type RuntimeIncidentRecord,
  type RuntimeIncidentSubsystem,
  type RuntimeIncidentSummarySnapshot,
  type RuntimeIncidentTier,
} from '@closure/shared-contracts';
import { stripRestrictedTextBlocks } from '@closure/shell-core/core/restrictedBlockSanitizer';
import { assertNoSecretLeakInDto } from '@closure/shell-core/security/strictSecretVault';
import {
  classifyProviderFailureCategory,
  isSuppressedRuntimeIncident,
  redactIncidentSecrets,
} from '@closure/shell-core/observability/incidentSink';

export { classifyProviderFailureCategory, isSuppressedRuntimeIncident, redactIncidentSecrets };

const GLOBAL_KEY = '__global__';
const MAX_PER_PROJECT = 50;
const DEGRADED_SUBS = new Set('vector-index,reranker,web-search,backup'.split(','));
const PROJECT_BACKGROUND_SUBSYSTEMS = new Set<string>([
  'deep-inquiry',
  'deep-inquiry-branch',
  'chapter-chain',
  'chapter-chain-resume',
  'bg-agent',
  'bg-task',
  'decon',
  'deep-read',
]);
const IMMEDIATE_OPEN = new Set(
  'auth,quota,credits-exhausted,account-disabled,verification-required,network'.split(','),
);
const TIER_RANK: Record<RuntimeIncidentTier, number> = { D: 4, B: 3, A: 2, C: 1 };

export interface RuntimeIncidentInboxOptions {
  readonly now?: () => number;
  readonly dedupeWindowMs?: number;
  readonly degradedDedupeWindowMs?: number;
  readonly circuitWindowMs?: number;
  readonly circuitCooldownMs?: number;
  readonly transientFailureThreshold?: number;
}

export interface ProviderOutcomeSignal {
  readonly success: boolean;
  readonly errorKind?: string;
  readonly errorMessage?: string;
  readonly internalCompactionHandoff?: boolean;
  readonly timestampMs?: number;
}

type CircuitState = {
  open: boolean;
  reason?: RuntimeIncidentCategory;
  consecutiveFailures: number;
  windowStartMs?: number;
  openedAtMs?: number;
  lastFailureAtMs?: number;
  lastSuccessAtMs?: number;
};

export function normalizeIncidentProjectKey(projectPath?: string): string {
  const trimmed = projectPath?.trim();
  if (!trimmed) return GLOBAL_KEY;
  const resolved = path.resolve(trimmed);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function sanitizeIncidentText(
  raw: string,
  opts: { stripAdultOnly: boolean; maxChars?: number; fallback?: string },
): string {
  const txt = stripRestrictedTextBlocks(redactIncidentSecrets(raw ?? ''), {
    stripAuthorOnly: true,
    stripAdultOnly: opts.stripAdultOnly,
  })
    .replace(/\s+/g, ' ')
    .trim();
  if (!txt) return opts.fallback ?? '';
  const max = opts.maxChars;
  return max && txt.length > max ? `${txt.slice(0, Math.max(1, max - 1)).trimEnd()}…` : txt;
}

export function sanitizeIncidentFields(
  raw: { title: string; summary: string; artifactProgress?: string },
  stripAdultOnly: boolean,
  summaryFallback?: string,
): { title: string; summary: string; artifactProgress?: string } {
  const title = sanitizeIncidentText(raw.title, {
    stripAdultOnly,
    maxChars: 200,
    fallback: '运行时任务异常',
  });
  const summary = sanitizeIncidentText(raw.summary, {
    stripAdultOnly,
    maxChars: 560,
    fallback: summaryFallback ?? title,
  });
  const prog = raw.artifactProgress
    ? sanitizeIncidentText(raw.artifactProgress, { stripAdultOnly, maxChars: 200 }) || undefined
    : undefined;
  return prog ? { title, summary, artifactProgress: prog } : { title, summary };
}

export function assertSafeIncidentPayload<T>(payload: T): boolean {
  try {
    assertNoSecretLeakInDto(payload);
    return true;
  } catch {
    return false;
  }
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const limit = Math.max(0, maxBytes - 3);
  let out = '';
  let used = 0;
  for (const ch of text) {
    const b = Buffer.byteLength(ch, 'utf8');
    if (used + b > limit) break;
    out += ch;
    used += b;
  }
  return `${out}…`;
}

function formatSummaryLine(x: RuntimeIncidentRecord, currentSessionId?: string): string {
  const occ = x.occurrences > 1 ? ` ×${x.occurrences}` : '';
  const tag =
    x.autoResumeState === 'retrying'
      ? ' [已自动续跑1次]'
      : x.autoResumeState === 'exhausted'
        ? ' [自动续跑已达上限]'
        : '';
  const originTag =
    currentSessionId && x.sessionId && x.sessionId !== currentSessionId
      ? ` [原会话:${x.sessionId.slice(0, 8)}]`
      : '';
  const raw = `${x.title}：${x.summary}${x.artifactProgress ? `（进度：${x.artifactProgress}）` : ''}`;
  const lim = RUNTIME_INCIDENT_ITEM_MAX_CHARS;
  const body = raw.length > lim ? `${raw.slice(0, lim - 1).trimEnd()}…` : raw;
  return `- [${x.tier}|${x.subsystem}${occ}]${tag}${originTag} ${body}`;
}

export class RuntimeIncidentInbox {
  private readonly cfg: Required<RuntimeIncidentInboxOptions>;
  private readonly buckets = new Map<string, RuntimeIncidentRecord[]>();
  private circuit: CircuitState = { open: false, consecutiveFailures: 0 };

  constructor(opts: RuntimeIncidentInboxOptions = {}) {
    this.cfg = {
      now: opts.now ?? (() => Date.now()),
      dedupeWindowMs: opts.dedupeWindowMs ?? 5 * 60_000,
      degradedDedupeWindowMs: opts.degradedDedupeWindowMs ?? 10 * 60_000,
      circuitWindowMs: opts.circuitWindowMs ?? 60_000,
      circuitCooldownMs: opts.circuitCooldownMs ?? 60_000,
      transientFailureThreshold: opts.transientFailureThreshold ?? 3,
    };
  }

  recordProviderOutcome(signal: ProviderOutcomeSignal): ProviderCircuitHealthSnapshot {
    const ts = signal.timestampMs ?? this.cfg.now();
    const c = this.circuit;
    if (signal.success) {
      this.circuit = { open: false, consecutiveFailures: 0, lastSuccessAtMs: ts };
      if (c.lastFailureAtMs !== undefined) this.circuit.lastFailureAtMs = c.lastFailureAtMs;
      return this.getProviderCircuitHealth(ts);
    }
    const cat = classifyProviderFailureCategory(
      signal.errorKind,
      signal.errorMessage,
      signal.internalCompactionHandoff,
    );
    if (!cat) return this.getProviderCircuitHealth(ts);
    const inWin = c.windowStartMs !== undefined && ts - c.windowStartMs <= this.cfg.circuitWindowMs;
    c.consecutiveFailures = inWin ? c.consecutiveFailures + 1 : 1;
    c.windowStartMs = inWin ? c.windowStartMs : ts;
    c.lastFailureAtMs = ts;
    const trip =
      IMMEDIATE_OPEN.has(cat) || c.consecutiveFailures >= this.cfg.transientFailureThreshold;
    c.open = trip || this.isProviderCircuitOpen(ts);
    c.reason = trip ? cat : (c.reason ?? cat);
    if (trip) c.openedAtMs = ts;
    return this.getProviderCircuitHealth(ts);
  }

  isProviderCircuitOpen(nowMs = this.cfg.now()): boolean {
    const c = this.circuit;
    if (!c.open) return false;
    if (c.openedAtMs !== undefined && nowMs - c.openedAtMs >= this.cfg.circuitCooldownMs) {
      c.open = false;
      c.consecutiveFailures = 0;
      return false;
    }
    return true;
  }

  getProviderCircuitHealth(nowMs = this.cfg.now()): ProviderCircuitHealthSnapshot {
    const open = this.isProviderCircuitOpen(nowMs);
    const { reason, consecutiveFailures, openedAtMs, lastFailureAtMs, lastSuccessAtMs } =
      this.circuit;
    return {
      open,
      consecutiveFailures,
      ...(reason ? { reason } : {}),
      ...(openedAtMs !== undefined ? { openedAtMs } : {}),
      ...(lastFailureAtMs !== undefined ? { lastFailureAtMs } : {}),
      ...(lastSuccessAtMs !== undefined ? { lastSuccessAtMs } : {}),
    };
  }

  resetProviderCircuit(): void {
    this.circuit = { open: false, consecutiveFailures: 0 };
  }

  recordIncident(
    input: RuntimeIncidentInput,
    tier: RuntimeIncidentTier,
    actions: readonly RuntimeIncidentActionKind[] = [],
  ): { record?: RuntimeIncidentRecord; deduplicated: boolean; suppressed: boolean } {
    if (isSuppressedRuntimeIncident(input)) return { deduplicated: false, suppressed: true };
    const ts = input.createdAtMs ?? this.cfg.now();
    const pKey = normalizeIncidentProjectKey(input.projectPath);
    const tok = input.runId?.trim() || input.taskId?.trim() || input.errorCode?.trim();
    const dKey =
      input.dedupeKey?.trim() ||
      `${input.subsystem}:${input.category}:${tok || input.title.trim().slice(0, 64)}`;
    const winMs = DEGRADED_SUBS.has(input.subsystem)
      ? this.cfg.degradedDedupeWindowMs
      : this.cfg.dedupeWindowMs;
    const clean = sanitizeIncidentFields(input, input.adultRestricted !== true);

    let bucket = this.buckets.get(pKey);
    if (!bucket) this.buckets.set(pKey, (bucket = []));
    const prev = bucket.find(
      (x) =>
        x.dedupeKey === dKey &&
        x.sessionId === input.sessionId &&
        x.status !== 'dismissed' &&
        ts - x.lastSeenAtMs <= winMs,
    );
    if (prev) {
      Object.assign(prev, clean, { occurrences: prev.occurrences + 1, lastSeenAtMs: ts });
      if (TIER_RANK[tier] > TIER_RANK[prev.tier]) prev.tier = tier;
      if (actions.length > 0) prev.actions = [...actions];
      if ((input.autoResumeCount ?? 0) > prev.autoResumeCount)
        prev.autoResumeCount = input.autoResumeCount!;
      if (input.adultRestricted) prev.adultRestricted = true;
      if (prev.status === 'reported') prev.status = 'pending';
      return { record: { ...prev }, deduplicated: true, suppressed: false };
    }

    const sev =
      input.severity ??
      (tier === 'C' || (tier === 'D' && input.category === 'sandbox') ? 'warning' : 'error');
    const rec: RuntimeIncidentRecord = {
      incidentId: `inc-${randomUUID().slice(0, 12)}`,
      dedupeKey: dKey,
      subsystem: input.subsystem,
      category: input.category,
      tier,
      severity: sev,
      status: 'pending',
      ...clean,
      occurrences: 1,
      firstSeenAtMs: ts,
      lastSeenAtMs: ts,
      autoResumeCount: input.autoResumeCount ?? 0,
      autoResumeState: 'none',
      adultRestricted: input.adultRestricted === true,
      actions: [...actions],
    };
    if (input.projectPath?.trim()) rec.projectPath = path.resolve(input.projectPath.trim());
    if (input.sessionId?.trim()) rec.sessionId = input.sessionId.trim();
    if (input.errorCode?.trim()) rec.errorCode = input.errorCode.trim().slice(0, 120);
    if (input.runId?.trim()) rec.runId = input.runId.trim();
    if (input.taskId?.trim()) rec.taskId = input.taskId.trim();

    bucket.push(rec);
    while (bucket.length > MAX_PER_PROJECT) {
      const idx = bucket.findIndex((x) => x.status === 'dismissed' || x.status === 'reported');
      bucket.splice(idx >= 0 ? idx : 0, 1);
    }
    return { record: { ...rec }, deduplicated: false, suppressed: false };
  }

  listIncidents(
    projectPath?: string,
    opts: {
      allowAdult?: boolean;
      includeClosed?: boolean;
      sessionId?: string;
      includeProjectBackgroundSubsystems?: boolean;
    } = {},
  ): RuntimeIncidentRecord[] {
    const allowAdult = opts.allowAdult === true;
    const includeProjectBg = opts.includeProjectBackgroundSubsystems !== false;
    const keys = new Set([normalizeIncidentProjectKey(projectPath)]);
    if (projectPath?.trim()) keys.add(GLOBAL_KEY);
    const out: RuntimeIncidentRecord[] = [];
    for (const key of keys) {
      for (const item of this.buckets.get(key) ?? []) {
        if (!allowAdult && item.adultRestricted) continue;
        if (opts.sessionId && item.sessionId && item.sessionId !== opts.sessionId) {
          if (!includeProjectBg || !PROJECT_BACKGROUND_SUBSYSTEMS.has(item.subsystem)) continue;
        }
        if (!opts.includeClosed && (item.status === 'reported' || item.status === 'dismissed'))
          continue;
        const { artifactProgress: _drop, ...rest } = item;
        out.push({
          ...rest,
          ...sanitizeIncidentFields(item, !allowAdult),
          actions: [...item.actions],
        });
      }
    }
    return out.sort(
      (a, b) => TIER_RANK[b.tier] - TIER_RANK[a.tier] || b.lastSeenAtMs - a.lastSeenAtMs,
    );
  }

  getPendingSummaryForSession(
    projectPath: string,
    sessionId?: string,
    opts: { allowAdult?: boolean; maxBytes?: number } = {},
  ): RuntimeIncidentSummarySnapshot {
    const maxBytes = opts.maxBytes ?? RUNTIME_INCIDENT_SUMMARY_MAX_BYTES;
    const items = this.listIncidents(projectPath, {
      sessionId,
      allowAdult: opts.allowAdult === true,
    });
    if (items.length === 0) {
      return {
        incidentIds: [],
        markdown: '',
        byteLength: 0,
        totalPendingCount: 0,
        omittedCount: 0,
      };
    }
    const header = '【运行时异常简报（Incident Inbox）】';
    const lines = [header];
    const ids: string[] = [];
    for (let i = 0; i < Math.min(items.length, RUNTIME_INCIDENT_MAX_SUMMARY_ITEMS); i += 1) {
      const item = items[i]!;
      const line = formatSummaryLine(item, sessionId);
      const rem = items.length - (i + 1);
      const resv = rem > 0 ? `\n（其余 ${rem} 条已省略）` : '';
      if (Buffer.byteLength(`${lines.join('\n')}\n${line}${resv}`, 'utf8') <= maxBytes) {
        lines.push(line);
        ids.push(item.incidentId);
      } else if (ids.length === 0) {
        const avail = Math.max(32, maxBytes - Buffer.byteLength(`${header}\n${resv}`, 'utf8'));
        lines.push(truncateUtf8(line, avail));
        ids.push(item.incidentId);
        break;
      } else break;
    }
    const omittedCount = items.length - ids.length;
    if (omittedCount > 0) {
      const footer = `（其余 ${omittedCount} 条已省略）`;
      if (Buffer.byteLength(`${lines.join('\n')}\n${footer}`, 'utf8') <= maxBytes)
        lines.push(footer);
    }
    const markdown = truncateUtf8(lines.join('\n'), maxBytes);
    const byteLength = Buffer.byteLength(markdown, 'utf8');
    return {
      incidentIds: ids,
      markdown,
      byteLength,
      totalPendingCount: items.length,
      omittedCount,
    };
  }

  markIncidentsReported(projectPath: string | undefined, ids: readonly string[]): number {
    return this.setStatus(projectPath, ids, 'reported', 'reportedAtMs');
  }
  markIncidentsSurfacedLocally(projectPath: string | undefined, ids: readonly string[]): number {
    return this.setStatus(projectPath, ids, 'surfaced_locally', 'surfacedLocallyAtMs');
  }
  dismissIncident(projectPath: string | undefined, incidentId: string): boolean {
    return this.setStatus(projectPath, [incidentId], 'dismissed', 'dismissedAtMs') > 0;
  }

  markIncidentAutoResume(
    projectPath: string | undefined,
    incidentId: string,
    state: RuntimeIncidentAutoResumeState,
    count?: number,
  ): RuntimeIncidentRecord | undefined {
    for (const key of new Set([normalizeIncidentProjectKey(projectPath), GLOBAL_KEY])) {
      const x = (this.buckets.get(key) ?? []).find((r) => r.incidentId === incidentId);
      if (!x) continue;
      x.autoResumeState = state;
      if (count !== undefined) x.autoResumeCount = count;
      if (state === 'retrying') x.status = 'retrying';
      else if (x.status === 'retrying') x.status = 'pending';
      return { ...x };
    }
    return undefined;
  }

  clearProjectIncidents(projectPath: string): void {
    this.buckets.delete(normalizeIncidentProjectKey(projectPath));
  }

  resetRunAutoResumeCount(
    projectPath: string | undefined,
    subsystem: RuntimeIncidentSubsystem,
    targetId: string,
  ): number {
    const keys = projectPath?.trim()
      ? [normalizeIncidentProjectKey(projectPath), GLOBAL_KEY]
      : [...this.buckets.keys()];
    const ts = this.cfg.now();
    let n = 0;
    for (const k of keys) {
      for (const item of this.buckets.get(k) ?? []) {
        if (item.subsystem !== subsystem) continue;
        if (item.runId !== targetId && item.taskId !== targetId && item.dedupeKey !== targetId) {
          continue;
        }
        item.autoResumeCount = 0;
        item.autoResumeState = 'none';
        if (item.status !== 'dismissed') {
          item.status = 'dismissed';
          item.dismissedAtMs = ts;
        }
        n += 1;
      }
    }
    return n;
  }
  resetForTests(): void {
    this.buckets.clear();
    this.resetProviderCircuit();
  }

  private setStatus(
    projectPath: string | undefined,
    ids: readonly string[],
    status: 'reported' | 'surfaced_locally' | 'dismissed',
    tsField: 'reportedAtMs' | 'surfacedLocallyAtMs' | 'dismissedAtMs',
  ): number {
    if (ids.length === 0) return 0;
    const set = new Set(ids);
    const keys = projectPath?.trim()
      ? [normalizeIncidentProjectKey(projectPath), GLOBAL_KEY]
      : [...this.buckets.keys()];
    const ts = this.cfg.now();
    let n = 0;
    for (const k of keys) {
      for (const item of this.buckets.get(k) ?? []) {
        if (!set.has(item.incidentId)) continue;
        item.status = status;
        item[tsField] = ts;
        n += 1;
      }
    }
    return n;
  }
}

let sharedInbox: RuntimeIncidentInbox | undefined;
export const createRuntimeIncidentInbox = (opts?: RuntimeIncidentInboxOptions) =>
  new RuntimeIncidentInbox(opts);
export const getRuntimeIncidentInbox = (): RuntimeIncidentInbox =>
  (sharedInbox ??= new RuntimeIncidentInbox());
