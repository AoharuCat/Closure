import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  collectAssetCardAliases,
  isConditionalFeedbackRuleExpiredByTtl,
  type AssetCard,
  type ConditionalFeedbackRule,
  type ConditionalFeedbackTtl,
  type WritingRulesConfig,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { logger } from '../logger';
import { isShowcaseSandboxPath } from '../runtime/drawVariants';
import { compileConditionalFeedbackFromRun } from './conditionalFeedbackCompiler';

export interface SettleConditionalFeedbackTtlInput {
  readonly projectPath?: string | null;
  readonly artifacts?: Record<string, unknown>;
  readonly episodeId?: string | null;
  readonly chapterId?: string | null;
  readonly matchedRuleIds?: readonly string[];
  readonly reviewArtifact?: unknown;
  readonly oocFlaggedCharacters?: readonly string[];
}

export interface SettleConditionalFeedbackTtlResult {
  readonly updatedRuleIds: readonly string[];
  readonly disabledRuleIds: readonly string[];
  readonly persistedToDisk: boolean;
  readonly skippedSandbox: boolean;
}

const TTL_SETTLED_EPISODES_FIELD = 'conditionalFeedbackTtlSettledEpisodes';
const TTL_SETTLED_ARTIFACT_KEY = 'conditional_feedback_ttl_settled_episodes';
const MAX_TRACKED_SETTLED_EPISODES = 64;
const OOC_SUBCLASS_RE = /\booc\b|characterization\.(tone|style|persona)|persona/i;
const OOC_EXPLANATION_RE = /\booc\b|人设偏离|性格崩坏|人设崩|人物走形/i;
const ASCII_TOKEN_RE = /^[a-z0-9_-]+$/i;
const TARGET_SINGLE_KEYS = [
  'characterId',
  'character',
  'actorId',
  'entityId',
  'subject',
  'subjectId',
  'target',
] as const;
const TARGET_LIST_KEYS = ['characterIds', 'actorIds', 'targets'] as const;
const ARTIFACT_RULE_KEYS = ['writing_rules', 'writing_rules_config', 'writingRules'] as const;

interface ExtractedOocFinding {
  readonly targets: readonly string[];
  readonly explanation: string;
}

const asRec = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

const strOf = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function isReliableReviewArtifact(reviewArtifact: unknown): boolean {
  const rec = asRec(reviewArtifact);
  if (!rec) return false;
  if (rec.degraded === true || rec.error === true || rec.skipped === true || rec.ok === false) {
    return false;
  }
  const status = strOf(rec.status)?.toLowerCase();
  if (status && /^(error|failed|degraded|skipped|aborted)$/.test(status)) return false;
  if (Array.isArray(rec.dimensions) && rec.dimensions.length > 0) {
    const dims = rec.dimensions.map(asRec).filter((d): d is Record<string, unknown> => Boolean(d));
    const consistency = dims.find(
      (d) =>
        (strOf(d.id) ?? strOf(d.name) ?? strOf(d.dimension) ?? '').toLowerCase() === 'consistency',
    );
    if (
      consistency &&
      (consistency.degraded === true || consistency.error === true || consistency.skipped === true)
    ) {
      return false;
    }
    if (dims.length > 0 && dims.every((d) => d.degraded === true || d.skipped === true))
      return false;
  }
  return true;
}

function collectFindingTargets(f: Record<string, unknown>): string[] {
  const out = new Set<string>();
  for (const key of TARGET_SINGLE_KEYS) {
    const s = strOf(f[key]);
    if (s) out.add(s.toLowerCase());
  }
  for (const key of TARGET_LIST_KEYS) {
    const arr = f[key];
    if (!Array.isArray(arr)) continue;
    for (const item of arr) {
      const s = strOf(item);
      if (s) out.add(s.toLowerCase());
    }
  }
  return [...out];
}

function extractOocFindings(reviewArtifact: unknown): ExtractedOocFinding[] {
  const rec = asRec(reviewArtifact);
  if (!rec) return [];
  const rawFindings: unknown[] = [];
  if (Array.isArray(rec.findings)) rawFindings.push(...rec.findings);
  if (Array.isArray(rec.dimensions)) {
    for (const dim of rec.dimensions) {
      const dimRec = asRec(dim);
      if (Array.isArray(dimRec?.findings)) rawFindings.push(...dimRec.findings);
    }
  }
  const findings: ExtractedOocFinding[] = [];
  for (const item of rawFindings) {
    const f = asRec(item);
    if (!f || strOf(f.severity)?.toLowerCase() === 'info') continue;
    const subClass = strOf(f.subClass) ?? '';
    const explanation = strOf(f.explanation) ?? '';
    if (OOC_SUBCLASS_RE.test(subClass) || OOC_EXPLANATION_RE.test(explanation)) {
      findings.push({ targets: collectFindingTargets(f), explanation: explanation.toLowerCase() });
    }
  }
  return findings;
}

function matchesTokenInExplanation(explanation: string, token: string): boolean {
  if (!explanation || token.length < 2) return false;
  if (ASCII_TOKEN_RE.test(token)) {
    return new RegExp(`(?<![a-z0-9_])${escapeRegExp(token)}(?![a-z0-9_])`, 'i').test(explanation);
  }
  return explanation.includes(token);
}

function buildCharacterAliasIndex(
  artifacts?: Readonly<Record<string, unknown>>,
): Map<string, string[]> {
  const index = new Map<string, string[]>();
  if (!artifacts) return index;
  const snapshot = asRec(artifacts['native_chapter_project_snapshot']);
  const rawCards = Array.isArray(artifacts['asset_cards'])
    ? artifacts['asset_cards']
    : Array.isArray(snapshot?.asset_cards)
      ? snapshot.asset_cards
      : [];
  for (const item of rawCards) {
    const card = asRec(item);
    const id = strOf(card?.id);
    if (!id) continue;
    const tokens = new Set<string>([id.toLowerCase()]);
    const addStr = (v: unknown) => {
      const s = strOf(v);
      if (s) tokens.add(s.toLowerCase());
    };
    addStr(card?.name);
    if (Array.isArray(card?.aliases)) card.aliases.forEach(addStr);
    const basics = asRec(card?.basics);
    if (Array.isArray(basics?.aliases)) basics.aliases.forEach(addStr);
    for (const alias of collectAssetCardAliases(card as unknown as AssetCard)) addStr(alias);
    index.set(id.toLowerCase(), [...tokens]);
  }
  return index;
}

function buildEpisodeOrderIndex(
  artifacts?: Readonly<Record<string, unknown>>,
): Map<string, number> {
  const order = new Map<string, number>();
  const outlines = artifacts?.['episode_outlines'];
  if (!Array.isArray(outlines)) return order;
  outlines.forEach((entry, fallbackIdx) => {
    const rec = asRec(entry);
    const id = strOf(rec?.id)?.toLowerCase();
    if (!id) return;
    const idx =
      typeof rec?.index === 'number' && Number.isFinite(rec.index) ? rec.index : fallbackIdx;
    order.set(id, idx);
  });
  return order;
}

function readSettledMap(raw: unknown): Record<string, string[]> {
  const rec = asRec(raw);
  if (!rec) return {};
  const out: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (!Array.isArray(v)) continue;
    const ids = v.map(strOf).filter((s): s is string => Boolean(s));
    if (ids.length > 0) out[k.toLowerCase()] = Array.from(new Set(ids));
  }
  return out;
}

function mergeSettledMap(
  base: Record<string, string[]>,
  episodeTokens: ReadonlySet<string>,
  settledRuleIds: readonly string[],
): Record<string, string[]> {
  if (episodeTokens.size === 0 || settledRuleIds.length === 0) return base;
  const next: Record<string, string[]> = { ...base };
  for (const ep of episodeTokens) {
    next[ep] = Array.from(new Set([...(next[ep] ?? []), ...settledRuleIds]));
  }
  const keys = Object.keys(next);
  if (keys.length <= MAX_TRACKED_SETTLED_EPISODES) return next;
  return Object.fromEntries(keys.slice(-MAX_TRACKED_SETTLED_EPISODES).map((k) => [k, next[k]!]));
}

function isRuleExpiredByEpisode(
  expiresAfterEpisodeId: string | undefined,
  episodeTokens: ReadonlySet<string>,
  episodeOrder: ReadonlyMap<string, number>,
): boolean {
  const expId = strOf(expiresAfterEpisodeId)?.toLowerCase();
  if (!expId) return false;
  if (episodeTokens.has(expId)) return true;
  const expIdx = episodeOrder.get(expId);
  if (expIdx === undefined) return false;
  for (const tok of episodeTokens) {
    const curIdx = episodeOrder.get(tok);
    if (curIdx !== undefined && curIdx >= expIdx) return true;
  }
  return false;
}

function advanceRulesWithTtl(params: {
  rules: readonly ConditionalFeedbackRule[];
  matchedIds: ReadonlySet<string>;
  alreadySettledIds: ReadonlySet<string>;
  oocFindings: readonly ExtractedOocFinding[];
  oocFlaggedSet: ReadonlySet<string>;
  reviewReliable: boolean;
  aliasIndex: ReadonlyMap<string, readonly string[]>;
  episodeTokens: ReadonlySet<string>;
  episodeOrder: ReadonlyMap<string, number>;
}): { nextRules: ConditionalFeedbackRule[]; updated: string[]; disabled: string[] } {
  const {
    rules,
    matchedIds,
    alreadySettledIds,
    oocFindings,
    oocFlaggedSet,
    reviewReliable,
    aliasIndex,
    episodeTokens,
    episodeOrder,
  } = params;
  const updated: string[] = [];
  const disabled: string[] = [];
  const nextRules = rules.map((rule) => {
    if (!rule?.enabled || !rule.ttl || alreadySettledIds.has(rule.id)) return rule;
    const ttl = rule.ttl;
    const expiredByEpisode = isRuleExpiredByEpisode(
      ttl.expiresAfterEpisodeId,
      episodeTokens,
      episodeOrder,
    );
    if (!matchedIds.has(rule.id)) {
      if (!expiredByEpisode) return rule;
      updated.push(rule.id);
      disabled.push(rule.id);
      return { ...rule, enabled: false };
    }

    const ruleChars = (rule.condition?.characterIds ?? [])
      .map((c) => c.trim().toLowerCase())
      .filter(Boolean);
    let hasOocForRule = false;
    if (ruleChars.length > 0) {
      const expanded = Array.from(new Set(ruleChars.flatMap((id) => aliasIndex.get(id) ?? [id])));
      const expandedSet = new Set(expanded);
      hasOocForRule =
        expanded.some((tok) => oocFlaggedSet.has(tok)) ||
        oocFindings.some((f) =>
          f.targets.length > 0
            ? f.targets.some((t) => expandedSet.has(t))
            : expanded.some((tok) => matchesTokenInExplanation(f.explanation, tok)),
        );
    } else {
      hasOocForRule = oocFlaggedSet.size > 0 || oocFindings.length > 0;
    }

    const nextTtl: {
      remainingChapters?: number;
      expiresAfterEpisodeId?: string;
      autoDisableOnCleanPasses?: number;
      cleanPassStreak?: number;
      sourceKind?: ConditionalFeedbackTtl['sourceKind'];
    } = { ...ttl };
    if (typeof ttl.remainingChapters === 'number' && Number.isFinite(ttl.remainingChapters)) {
      nextTtl.remainingChapters = Math.max(0, Math.trunc(ttl.remainingChapters) - 1);
    }
    if (hasOocForRule) {
      if (
        typeof ttl.autoDisableOnCleanPasses === 'number' ||
        typeof ttl.cleanPassStreak === 'number'
      ) {
        nextTtl.cleanPassStreak = 0;
      }
    } else if (
      reviewReliable &&
      typeof ttl.autoDisableOnCleanPasses === 'number' &&
      Number.isFinite(ttl.autoDisableOnCleanPasses) &&
      ttl.autoDisableOnCleanPasses > 0
    ) {
      const prev =
        typeof ttl.cleanPassStreak === 'number' && Number.isFinite(ttl.cleanPassStreak)
          ? Math.max(0, Math.trunc(ttl.cleanPassStreak))
          : 0;
      nextTtl.cleanPassStreak = prev + 1;
    }

    const shouldDisable = expiredByEpisode || isConditionalFeedbackRuleExpiredByTtl(nextTtl);
    updated.push(rule.id);
    if (shouldDisable) disabled.push(rule.id);
    return { ...rule, enabled: shouldDisable ? false : rule.enabled, ttl: nextTtl };
  });
  return { nextRules, updated, disabled };
}

export function settleConditionalFeedbackTtlAfterChapterSync(
  input: SettleConditionalFeedbackTtlInput,
): SettleConditionalFeedbackTtlResult {
  const { projectPath, artifacts, episodeId, chapterId } = input;
  const emptyRes = (skippedSandbox = false): SettleConditionalFeedbackTtlResult => ({
    updatedRuleIds: [],
    disabledRuleIds: [],
    persistedToDisk: false,
    skippedSandbox,
  });
  if (projectPath && isShowcaseSandboxPath(projectPath)) return emptyRes(true);

  const rulesPath = projectPath?.trim() ? resolve(projectPath, 'settings/writing-rules.json') : '';
  let diskRaw: Record<string, unknown> | null = null;
  if (rulesPath && existsSync(rulesPath)) {
    try {
      diskRaw = asRec(JSON.parse(readFileSync(rulesPath, 'utf-8')) as unknown) ?? null;
    } catch {
      diskRaw = null;
    }
  }
  const diskHasRules = Boolean(diskRaw && Array.isArray(diskRaw.conditionalFeedbackRules));
  const memRulesRec = artifacts
    ? asRec(
        artifacts['writing_rules'] ??
          artifacts['writing_rules_config'] ??
          artifacts['writingRules'],
      )
    : undefined;

  const matchedIds = new Set<string>();
  if (Array.isArray(input.matchedRuleIds)) {
    for (const id of input.matchedRuleIds) {
      const t = strOf(id);
      if (t) matchedIds.add(t);
    }
  } else if (artifacts) {
    const rulesForMatch = (diskHasRules ? diskRaw : (memRulesRec ?? diskRaw)) as
      | WritingRulesConfig
      | undefined;
    for (const scope of ['write', 'review', 'revise'] as const) {
      const compiled = compileConditionalFeedbackFromRun({
        artifacts,
        applyTo: scope,
        projectPath,
        rulesConfig: rulesForMatch,
        chapterId,
        episodeId,
        includeEphemeralNote: false,
      });
      for (const r of compiled.matchedRules) {
        if (r.ttl) matchedIds.add(r.id);
      }
    }
  }

  const episodeTokens = new Set<string>(
    [strOf(episodeId)?.toLowerCase(), strOf(chapterId)?.toLowerCase()].filter((v): v is string =>
      Boolean(v),
    ),
  );
  if (matchedIds.size === 0 && episodeTokens.size === 0) return emptyRes(false);

  const alreadySettledIds = new Set<string>();
  const collectSettled = (rawMap: unknown) => {
    const map = readSettledMap(rawMap);
    for (const tok of episodeTokens) {
      for (const id of map[tok] ?? []) alreadySettledIds.add(id);
    }
  };
  collectSettled(diskRaw?.[TTL_SETTLED_EPISODES_FIELD]);
  collectSettled(artifacts?.[TTL_SETTLED_ARTIFACT_KEY]);
  for (const k of ARTIFACT_RULE_KEYS)
    collectSettled(asRec(artifacts?.[k])?.[TTL_SETTLED_EPISODES_FIELD]);

  const shared = {
    matchedIds,
    alreadySettledIds,
    oocFindings: extractOocFindings(input.reviewArtifact),
    oocFlaggedSet: new Set(
      (input.oocFlaggedCharacters ?? []).map((c) => c.trim().toLowerCase()).filter(Boolean),
    ),
    reviewReliable: isReliableReviewArtifact(input.reviewArtifact),
    aliasIndex: buildCharacterAliasIndex(artifacts),
    episodeTokens,
    episodeOrder: buildEpisodeOrderIndex(artifacts),
  };

  let persistedToDisk = false;
  const updatedAll = new Set<string>();
  const disabledAll = new Set<string>();

  if (diskHasRules && diskRaw && rulesPath) {
    const diskRes = advanceRulesWithTtl({
      ...shared,
      rules: diskRaw.conditionalFeedbackRules as ConditionalFeedbackRule[],
    });
    if (diskRes.updated.length > 0) {
      try {
        const nextSettled = mergeSettledMap(
          readSettledMap(diskRaw[TTL_SETTLED_EPISODES_FIELD]),
          episodeTokens,
          diskRes.updated,
        );
        const nextDisk = {
          ...diskRaw,
          conditionalFeedbackRules: diskRes.nextRules,
          ...(Object.keys(nextSettled).length > 0
            ? { [TTL_SETTLED_EPISODES_FIELD]: nextSettled }
            : {}),
        };
        atomicWriteFileSync(rulesPath, `${JSON.stringify(nextDisk, null, 2)}\n`, 'utf-8');
        persistedToDisk = true;
        for (const id of diskRes.updated) updatedAll.add(id);
        for (const id of diskRes.disabled) disabledAll.add(id);
      } catch (err) {
        logger.warn(
          { rulesPath, episodeId, err: err instanceof Error ? err.message : String(err) },
          'settleConditionalFeedbackTtl: atomicWriteFileSync failed',
        );
        return emptyRes(false);
      }
    }
  }

  for (const k of ARTIFACT_RULE_KEYS) {
    const rec = asRec(artifacts?.[k]);
    if (!rec || !Array.isArray(rec.conditionalFeedbackRules)) continue;
    const res = advanceRulesWithTtl({
      ...shared,
      rules: rec.conditionalFeedbackRules as ConditionalFeedbackRule[],
    });
    if (res.updated.length > 0) {
      const nextSettled = mergeSettledMap(
        readSettledMap(rec[TTL_SETTLED_EPISODES_FIELD]),
        episodeTokens,
        res.updated,
      );
      artifacts![k] = {
        ...rec,
        conditionalFeedbackRules: res.nextRules,
        ...(Object.keys(nextSettled).length > 0
          ? { [TTL_SETTLED_EPISODES_FIELD]: nextSettled }
          : {}),
      };
      for (const id of res.updated) updatedAll.add(id);
      for (const id of res.disabled) disabledAll.add(id);
    }
  }

  if (artifacts && updatedAll.size > 0 && episodeTokens.size > 0) {
    artifacts[TTL_SETTLED_ARTIFACT_KEY] = mergeSettledMap(
      readSettledMap(artifacts[TTL_SETTLED_ARTIFACT_KEY]),
      episodeTokens,
      [...updatedAll],
    );
  }

  return {
    updatedRuleIds: [...updatedAll],
    disabledRuleIds: [...disabledAll],
    persistedToDisk,
    skippedSandbox: false,
  };
}
