import { z } from 'zod';
import {
  sceneAgendaSubtextItemSchema,
  undercurrentCollisionItemSchema,
  WORLD_SIM_SCENE_AGENDA_SUBTEXTS_MAX_CHARS,
  WORLD_SIM_UNDERCURRENT_COLLISIONS_MAX_CHARS,
} from './world-sim-v2';
import {
  containsEpistemicAdultSignal,
  ensembleEpistemicPartitionSchema,
  EPISTEMIC_PARTITION_DEFAULT_MAX_CHARS,
  renderPartitionMarkdown,
} from './epistemic-partition';

/** 写前世界与局势推演门、必查清单与确定性配额装配契约（空工程遵循 Omission over Stub 省略）。 */

export const REQUIRED_TOOL_CHECK_KINDS = ['atlas', 'world', 'cognition', 'promise'] as const;

export const requiredToolCheckSpecSchema = z.enum(REQUIRED_TOOL_CHECK_KINDS);
export type RequiredToolCheckSpec = z.infer<typeof requiredToolCheckSpecSchema>;

export const preflightStaleWarningSourceSchema = z.enum([
  'world-slice',
  'generation-stale',
  'field-stale',
  'degraded-query',
  'readonly-replay',
]);
export type PreflightStaleWarningSource = z.infer<typeof preflightStaleWarningSourceSchema>;

export const preflightStaleWarningSchema = z.object({
  episodeId: z.string().min(1).optional(),
  chapterId: z.string().min(1).optional(),
  code: z.string().min(1),
  message: z.string().min(1),
  source: preflightStaleWarningSourceSchema.optional(),
});
export type PreflightStaleWarning = z.infer<typeof preflightStaleWarningSchema>;

export const worldSimulationSheetSchema = z.object({
  onStageCharacters: z.array(z.string().min(1)).min(1).optional(),
  spatialBoundaries: z.array(z.string().min(1)).min(1).optional(),
  cognitionIsolation: z.array(z.string().min(1)).min(1).optional(),
  promiseAndTabooLines: z.array(z.string().min(1)).min(1).optional(),
  staleOrRippleAlerts: z.array(z.string().min(1)).min(1).optional(),
  degradedWarnings: z.array(z.string().min(1)).min(1).optional(),
  /** Wave 9A：预计撞击本章的幕后暗流碰撞（二态 .min(1).optional()，预算 ≤ 900 字）。 */
  undercurrentCollisions: z.array(undercurrentCollisionItemSchema).min(1).optional(),
  /** Wave 9A：在场 S/A 活棋手明暗潜台词卡（二态 .min(1).optional()，预算 ≤ 1200 字）。 */
  sceneAgendaSubtexts: z.array(sceneAgendaSubtextItemSchema).min(1).optional(),
  /** Wave 9A：命中本章场景的戏剧错位提示（二态 .min(1).optional()）。 */
  dramaticMisalignmentHits: z.array(z.string().min(1)).min(1).optional(),
  /** 客观世界事实已替代但角色认知滞后的过时提示（二态 .min(1).optional()）。 */
  outdatedNpcAwareness: z.array(z.string().min(1)).min(1).optional(),
  /** 多角色同台公/私认知分舱结果（无数据时省略）。 */
  epistemicPartition: ensembleEpistemicPartitionSchema.optional(),
  summaryText: z.string().min(1),
});
export type WorldSimulationSheet = z.infer<typeof worldSimulationSheetSchema>;

/** 确定性预装块字符配额上限（分层保尾配额：与 Wave 6B / 金字塔锚点对齐，防止下游二次硬裁回小配额吞块）。 */
export const PRELOAD_BLOCK_CHAR_QUOTAS = {
  atlas: 1600,
  timeHorizon: 1000,
  episodeAnchors: 4600,
  staticOverviewAnchors: 1600,
  curves: 1800,
  canonAndTerms: 4800,
  namingContext: 600,
  feedbackAndMemory: 1800,
  worldSnapshotDigest: 1600,
  cognitionDigest: 1200,
  presenceDigest: 800,
  worldSimulationSheet: 3200,
  undercurrentCollisions: WORLD_SIM_UNDERCURRENT_COLLISIONS_MAX_CHARS,
  sceneAgendaSubtexts: WORLD_SIM_SCENE_AGENDA_SUBTEXTS_MAX_CHARS,
  epistemicPartition: EPISTEMIC_PARTITION_DEFAULT_MAX_CHARS,
} as const;

/** 纯代码有界截断：保留完整前缀并追加省略标记，绝不超出 maxChars。 */
export function truncateCompactText(text: string, maxChars: number): string {
  const normalized = text.trim();
  if (!normalized || maxChars <= 0) return '';
  if (normalized.length <= maxChars) return normalized;
  if (maxChars <= 1) return normalized.slice(0, maxChars);
  return `${normalized.slice(0, maxChars - 1).trimEnd()}…`;
}

/**
 * 先保必需尾块、再截弹性前文的纯代码合并器：
 * - 当 `headText + protectedTailBlocks` 未超限时原样拼接；
 * - 超限时优先保证所有非空 `protectedTailBlocks` 不被弹性前文挤出裁空，仅裁切 `headText`；
 * - 若受保护尾块自身合计超限，则在尾块内部按剩余上限有序收敛，绝不超出 `maxChars`。
 */
export function composeWithProtectedTail(
  headText: string,
  protectedTailBlocks: readonly (string | undefined | null)[],
  maxChars: number,
): string {
  if (maxChars <= 0) return '';
  const head = headText.trim();
  const tails = protectedTailBlocks
    .map((b) => (typeof b === 'string' ? b.trim() : ''))
    .filter((b) => b.length > 0);
  if (tails.length === 0) return truncateCompactText(head, maxChars);

  const tailJoined = tails.join('\n');
  if (!head) return truncateCompactText(tailJoined, maxChars);

  const combined = `${head}\n${tailJoined}`;
  if (combined.length <= maxChars) return combined;

  // 若受保护尾块留出至少 120 字前文空间，完整保留尾块、只裁前文。
  const headBudget = maxChars - tailJoined.length - 1;
  if (headBudget >= 120) {
    return `${truncateCompactText(head, headBudget)}\n${tailJoined}`;
  }

  // 若尾块本身极长但仍小于 maxChars，按剩余空间留前缀或纯保尾块。
  if (tailJoined.length < maxChars - 24) {
    return `${truncateCompactText(head, maxChars - tailJoined.length - 1)}\n${tailJoined}`;
  }

  // 尾块自身超出 maxChars：按每块保底均摊，确保每个受保护尾块都可见。
  const perTailFloor = Math.max(40, Math.floor((maxChars - (tails.length - 1)) / tails.length));
  const boundedTails = tails.map((t) => truncateCompactText(t, perTailFloor));
  return truncateCompactText(boundedTails.join('\n'), maxChars);
}

export interface PriorityTextSection {
  text: string;
  priority: 'critical' | 'normal';
  /** 超限时该段尽量争取的保底字符数（高优段生效）。 */
  minBudget?: number;
}

/**
 * 分级配额文本装配器（用于 `worldSimulationSheet.summaryText` / `atlas` / `feedbackAndMemory`）：
 * - 全量合计未超 `maxChars` 时原样输出；
 * - 超限时优先保障 `priority === 'critical'` 段落（禁忌红线、空间迷雾、到期伏笔、历史扣分、暗流/潜台词）
 *   不被靠前的冗长 `normal` 段落挤出裁空，保持原段落顺序且总长严守 `<= maxChars`。
 */
export function composePrioritySections(
  sections: readonly PriorityTextSection[],
  maxChars: number,
): string {
  if (maxChars <= 0) return '';
  const valid = sections
    .map((s) => ({ ...s, text: s.text.trim() }))
    .filter((s) => s.text.length > 0);
  if (valid.length === 0) return '';

  const rawJoined = valid.map((s) => s.text).join('\n');
  if (rawJoined.length <= maxChars) return rawJoined;

  const separatorChars = Math.max(0, valid.length - 1);
  const usableBudget = Math.max(1, maxChars - separatorChars);

  const criticalIndices: number[] = [];
  const normalIndices: number[] = [];
  valid.forEach((s, idx) => {
    if (s.priority === 'critical') criticalIndices.push(idx);
    else normalIndices.push(idx);
  });

  const allocations = new Array<number>(valid.length).fill(0);
  let remaining = usableBudget;

  // 第一阶段：分配 critical 段落预算
  if (criticalIndices.length > 0) {
    const criticalTotalRaw = criticalIndices.reduce((sum, idx) => sum + valid[idx]!.text.length, 0);
    // 若同时存在 normal 段落，为 normal 段落留出合理下限（不超过总预算 35%）
    const normalReserve =
      normalIndices.length > 0
        ? Math.min(
            normalIndices.reduce((sum, idx) => sum + valid[idx]!.text.length, 0),
            Math.floor(usableBudget * 0.35),
          )
        : 0;
    const criticalPool = Math.max(usableBudget - normalReserve, Math.floor(usableBudget * 0.65));

    if (criticalTotalRaw <= criticalPool) {
      for (const idx of criticalIndices) {
        allocations[idx] = valid[idx]!.text.length;
        remaining -= allocations[idx]!;
      }
    } else {
      // 超出 criticalPool：先给每段保底 minBudget（按比例缩放防超额），再按剩余需求比例分摊
      const desiredFloors = criticalIndices.map((idx) =>
        Math.min(valid[idx]!.text.length, valid[idx]!.minBudget ?? 220),
      );
      const floorSum = desiredFloors.reduce((a, b) => a + b, 0);
      const floorScale = floorSum > criticalPool ? criticalPool / floorSum : 1;
      let poolLeft = criticalPool;
      criticalIndices.forEach((idx, i) => {
        const grant = Math.min(
          valid[idx]!.text.length,
          Math.max(32, Math.floor(desiredFloors[i]! * floorScale)),
        );
        allocations[idx] = grant;
        poolLeft -= grant;
      });
      if (poolLeft > 0) {
        const extraNeeds = criticalIndices.map((idx) =>
          Math.max(0, valid[idx]!.text.length - allocations[idx]!),
        );
        const extraNeedSum = extraNeeds.reduce((a, b) => a + b, 0);
        if (extraNeedSum > 0) {
          criticalIndices.forEach((idx, i) => {
            const share = Math.min(
              extraNeeds[i]!,
              Math.floor((poolLeft * extraNeeds[i]!) / extraNeedSum),
            );
            allocations[idx] = allocations[idx]! + share;
          });
        }
      }
      const criticalUsed = criticalIndices.reduce((sum, idx) => sum + allocations[idx]!, 0);
      remaining = Math.max(0, usableBudget - criticalUsed);
    }
  }

  // 第二阶段：分配 normal 段落预算
  if (normalIndices.length > 0 && remaining > 0) {
    const normalTotalRaw = normalIndices.reduce((sum, idx) => sum + valid[idx]!.text.length, 0);
    if (normalTotalRaw <= remaining) {
      for (const idx of normalIndices) {
        allocations[idx] = valid[idx]!.text.length;
        remaining -= allocations[idx]!;
      }
    } else {
      const perNormalFloor = Math.min(180, Math.floor(remaining / normalIndices.length));
      let poolLeft = remaining;
      for (const idx of normalIndices) {
        const grant = Math.min(valid[idx]!.text.length, Math.max(24, perNormalFloor));
        allocations[idx] = grant;
        poolLeft -= grant;
      }
      if (poolLeft > 0) {
        const extraNeeds = normalIndices.map((idx) =>
          Math.max(0, valid[idx]!.text.length - allocations[idx]!),
        );
        const extraNeedSum = extraNeeds.reduce((a, b) => a + b, 0);
        if (extraNeedSum > 0) {
          normalIndices.forEach((idx, i) => {
            const share = Math.min(
              extraNeeds[i]!,
              Math.floor((poolLeft * extraNeeds[i]!) / extraNeedSum),
            );
            allocations[idx] = allocations[idx]! + share;
          });
        }
      }
    }
  }

  const rendered = valid
    .map((s, idx) => truncateCompactText(s.text, allocations[idx]!))
    .filter((part) => part.length > 0);
  return truncateCompactText(rendered.join('\n'), maxChars);
}

export interface FormatWorldSimulationSheetOptions {
  /** 是否允许透出成人轨条目；默认 Fail-Closed (`false`)，剥离含 `adult_only` 信号行。 */
  readonly allowAdult?: boolean;
  /** `epistemicPartition` / `outdatedNpcAwareness` 兜底补挂字符总预算（默认 1400）。 */
  readonly maxEpistemicChars?: number;
}

function buildEpistemicRevisionSupplements(
  sheet: Partial<WorldSimulationSheet>,
  base: string,
  options?: FormatWorldSimulationSheetOptions,
): string[] {
  const allow = options?.allowAdult === true;
  const budget = Math.max(0, options?.maxEpistemicChars ?? EPISTEMIC_PARTITION_DEFAULT_MAX_CHARS);
  if (budget <= 0) return [];
  const ok = (v: unknown) => allow || !containsEpistemicAdultSignal(v);
  const out: string[] = [];
  const part = sheet.epistemicPartition;
  if (part && typeof part === 'object') {
    const rm = typeof part.renderedMarkdown === 'string' ? part.renderedMarkdown.trim() : '';
    const hasStruct = Boolean(part.sharedSceneFacts?.length || part.privateBlocks?.length);
    if (hasStruct && (!rm || !base.includes(rm))) {
      const missS = (part.sharedSceneFacts ?? []).filter(
        (sf) => sf?.summary?.trim() && ok(sf.summary) && !base.includes(sf.summary.trim()),
      );
      const missP = (part.privateBlocks ?? []).flatMap((b) => {
        if (!b?.characterName?.trim() || !ok(b.characterName)) return [];
        const keep = (xs?: readonly string[]) =>
          (xs ?? []).filter(
            (x) => typeof x === 'string' && x.trim() && ok(x) && !base.includes(x.trim()),
          );
        const exclusiveKnown = keep(b.exclusiveKnown);
        const privateMisbeliefs = keep(b.privateMisbeliefs);
        const outdatedLag = (b.outdatedLag ?? []).filter(
          (l) =>
            l &&
            ok([l.subjectKey, l.predicate, l.staleBeliefValue, l.currentWorldValue]) &&
            !(base.includes(l.staleBeliefValue) && base.includes(l.currentWorldValue)),
        );
        const conflictRumors = (b.conflictRumors ?? []).filter((r) => {
          if (!r || !ok([r.factPath, r.claimedValue, r.summary])) return false;
          const v =
            typeof r.claimedValue === 'string'
              ? r.claimedValue.trim()
              : String(r.claimedValue ?? '');
          const lbl =
            r.factPath.replace(/^\/+(?:knows|believes|suspects|misunderstands)\//, '') ||
            r.factPath;
          return Boolean(v) && !(base.includes(lbl) && base.includes(v));
        });
        return exclusiveKnown.length ||
          privateMisbeliefs.length ||
          outdatedLag.length ||
          conflictRumors.length
          ? [{ ...b, exclusiveKnown, privateMisbeliefs, outdatedLag, conflictRumors }]
          : [];
      });
      const md = renderPartitionMarkdown(missS, missP, new Map(), budget);
      if (md) out.push(md);
    } else if (!hasStruct && rm && !base.includes(rm)) {
      const raw = rm
        .split(/\r?\n/)
        .filter((l) => ok(l) && !/<\/?private_cognition\b/i.test(l))
        .join('\n')
        .trim();
      if (raw) out.push(truncateCompactText(raw, budget));
    }
  }
  const used = out.join('\n').length;
  const rem = budget - used - (used > 0 ? 1 : 0);
  if (
    rem > 24 &&
    Array.isArray(sheet.outdatedNpcAwareness) &&
    sheet.outdatedNpcAwareness.length > 0
  ) {
    const cov = `${base}\n${out.join('\n')}`;
    const lags = part?.privateBlocks?.flatMap((b) => b.outdatedLag ?? []) ?? [];
    const lines: string[] = [];
    const hdr = '【角色认知滞后预警】';
    for (const raw of sheet.outdatedNpcAwareness) {
      const t = typeof raw === 'string' ? raw.trim() : '';
      if (!t || !ok(t) || cov.includes(t)) continue;
      if (
        lags.some(
          (l) =>
            t.includes(l.staleBeliefValue) &&
            t.includes(l.currentWorldValue) &&
            cov.includes(l.staleBeliefValue) &&
            cov.includes(l.currentWorldValue),
        )
      )
        continue;
      const cand = `- ${t}`;
      if (`${hdr}\n${[...lines, cand].join('\n')}`.length <= rem) lines.push(cand);
    }
    if (lines.length) out.push(`${hdr}\n${lines.join('\n')}`);
  }
  return out;
}

/**
 * 为改稿链路（`revision-optimizer-node` / `writer-node`）安全渲染 `WorldSimulationSheet` 文本：
 * 以 `summaryText` 为主干，并兜底校验高危结构化段（`epistemicPartition` / `outdatedNpcAwareness` /
 * `promiseAndTabooLines` / `undercurrentCollisions` / `sceneAgendaSubtexts`），避免手工构造或截断
 * `summaryText` 时改稿致盲。
 */
export function formatWorldSimulationSheetForRevision(
  sheet: Partial<WorldSimulationSheet> | undefined | null,
  options?: FormatWorldSimulationSheetOptions,
): string {
  if (!sheet || typeof sheet !== 'object') return '';
  const base = typeof sheet.summaryText === 'string' ? sheet.summaryText.trim() : '';
  const supplements: string[] = [];
  supplements.push(...buildEpistemicRevisionSupplements(sheet, base, options));

  if (Array.isArray(sheet.promiseAndTabooLines) && sheet.promiseAndTabooLines.length > 0) {
    const missing = sheet.promiseAndTabooLines.filter(
      (line) => typeof line === 'string' && line.trim().length > 0 && !base.includes(line.trim()),
    );
    if (missing.length > 0) {
      supplements.push(`【到期伏笔与禁忌红线】\n${missing.map((l) => `- ${l}`).join('\n')}`);
    }
  }
  if (Array.isArray(sheet.undercurrentCollisions) && sheet.undercurrentCollisions.length > 0) {
    const missing = sheet.undercurrentCollisions.filter(
      (c) =>
        c &&
        typeof c.whatIsHappeningOffstage === 'string' &&
        !base.includes(c.whatIsHappeningOffstage.slice(0, 18)),
    );
    if (missing.length > 0) {
      supplements.push(
        `【幕后暗流与将抵涟漪（可选碰撞钩子）】\n${missing
          .map(
            (c) =>
              `- [${c.sourceLabel}] ${c.whatIsHappeningOffstage}（交汇：${c.howItMayCollideWithScene}）`,
          )
          .join('\n')}`,
      );
    }
  }
  if (Array.isArray(sheet.sceneAgendaSubtexts) && sheet.sceneAgendaSubtexts.length > 0) {
    const missing = sheet.sceneAgendaSubtexts.filter(
      (s) =>
        s && typeof s.privateScheme === 'string' && !base.includes(s.privateScheme.slice(0, 18)),
    );
    if (missing.length > 0) {
      supplements.push(
        `【在场活棋手明暗潜台词】\n${missing
          .map(
            (s) =>
              `- ${s.actorName}(${s.tier}) 明面=${s.publicStance} | 暗算=${s.privateScheme}${
                s.dramaticMisalignmentCue ? ` | 戏剧错位=${s.dramaticMisalignmentCue}` : ''
              }`,
          )
          .join('\n')}`,
      );
    }
  }

  if (!base && supplements.length === 0) return '';
  if (supplements.length === 0) return base;
  return base ? `${base}\n${supplements.join('\n')}` : supplements.join('\n');
}

/**
 * 单源统一收集资产卡全部别名/马甲称谓（对齐 `assetCardTerms.ts`）：
 * 同时覆盖 `basics.aliases`、`basics.shortName`、`identity.aliases`、顶层 `aliases`、
 * `masqueradeIdentities`（及 `identity`/`basics`/`details` 嵌套马甲）与 `details` 常见昵称字段，
 * 根除 `basics.aliases` vs `identity.aliases` 双源漂移导致的重卡与断链。
 */
export function collectAssetCardAliases(card: unknown): string[] {
  if (!card || typeof card !== 'object' || Array.isArray(card)) return [];
  const rec = card as Record<string, unknown>;
  const out = new Set<string>();

  const addStr = (val: unknown): void => {
    if (typeof val !== 'string') return;
    const trimmed = val.trim();
    if (trimmed.length > 0) out.add(trimmed);
  };
  const addStrArray = (val: unknown): void => {
    if (!Array.isArray(val)) return;
    for (const item of val) addStr(item);
  };
  const addMasquerades = (val: unknown): void => {
    if (!Array.isArray(val)) return;
    for (const item of val) {
      if (typeof item === 'string') {
        addStr(item);
        continue;
      }
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const entry = item as Record<string, unknown>;
      for (const key of [
        'alias',
        'name',
        'title',
        'label',
        'personaName',
        'codename',
        'coverIdentity',
      ]) {
        addStr(entry[key]);
      }
      addStrArray(entry.aliases);
    }
  };

  addStrArray(rec.aliases);
  addMasquerades(rec.masqueradeIdentities);

  if (rec.basics && typeof rec.basics === 'object' && !Array.isArray(rec.basics)) {
    const basics = rec.basics as Record<string, unknown>;
    addStrArray(basics.aliases);
    addStr(basics.shortName);
    addMasquerades(basics.masqueradeIdentities);
  }
  if (rec.identity && typeof rec.identity === 'object' && !Array.isArray(rec.identity)) {
    const identity = rec.identity as Record<string, unknown>;
    addStrArray(identity.aliases);
    addMasquerades(identity.masqueradeIdentities);
  }
  if (rec.details && typeof rec.details === 'object' && !Array.isArray(rec.details)) {
    const details = rec.details as Record<string, unknown>;
    addStrArray(details.aliases);
    addStr(details.courtesyName);
    addStr(details.nickname);
    addMasquerades(details.masqueradeIdentities);
  }

  return [...out];
}
