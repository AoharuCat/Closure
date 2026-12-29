/** Shared pure-memory pathology guards for main Agent dialogue & Shell DeepInquiry loops (zero DB). */

export interface RepeatedToolCallGuardConfig {
  readonly warnThreshold?: number;
  readonly haltThreshold?: number;
}
export interface RepeatedToolCallVerdict {
  readonly status: 'ok' | 'warn' | 'halt_tool';
  readonly count: number;
  readonly signature: string;
  readonly toolName: string;
  readonly message?: string;
}
export interface TextRepetitionGuardConfig {
  readonly similarityThreshold?: number;
  readonly consecutiveThreshold?: number;
  readonly minChars?: number;
  readonly minBigrams?: number;
}
export interface TextRepetitionVerdict {
  readonly status: 'ok' | 'repetition_detected';
  readonly similarity: number;
  readonly consecutiveHits: number;
  readonly reason?: 'inter_turn' | 'intra_text';
  readonly message?: string;
}
export interface FinalizationReserveConfig {
  readonly softRatio?: number;
  readonly hardRatio?: number;
}
export interface FinalizationReserveUsage {
  readonly usedSteps?: number;
  readonly maxSteps?: number;
  readonly usedTokens?: number;
  readonly maxTokens?: number;
}
export interface FinalizationReserveVerdict {
  readonly phase: 'normal' | 'soft_warn' | 'hard_finalize';
  readonly ratio: number;
  readonly dimension: 'steps' | 'tokens' | 'none';
  readonly shouldForceFinalize: boolean;
  readonly instruction?: string;
}
export interface NoProgressGuardConfig {
  readonly maxStallRounds?: number;
}
export interface NoProgressRoundSignal {
  readonly hasNewArtifacts?: boolean;
  readonly hasNewToolOutcome?: boolean;
  readonly hasStateTransition?: boolean;
  readonly stateFingerprint?: string;
  /** Optional turn/epoch grouping key so parallel calls in the same turn add at most +1 stall round. */
  readonly epochKey?: string;
}
export interface NoProgressVerdict {
  readonly status: 'progressing' | 'idle' | 'stalled';
  readonly stallRounds: number;
  readonly maxStallRounds: number;
  readonly message?: string;
}
export interface AgentPathologyGuardsConfig {
  readonly repeatedToolCall?: RepeatedToolCallGuardConfig;
  readonly textRepetition?: TextRepetitionGuardConfig;
  readonly finalizationReserve?: FinalizationReserveConfig;
  readonly noProgress?: NoProgressGuardConfig;
}
export interface AgentPathologyGuards {
  readonly repeatedToolCall: RepeatedToolCallGuard;
  readonly textRepetition: TextRepetitionGuard;
  readonly finalizationReserve: FinalizationReserve;
  readonly noProgress: NoProgressGuard;
  reset(): void;
}
export function stableCanonicalJson(value: unknown, seen = new WeakSet<object>()): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'undefined';
  if (seen.has(value)) return '"[Circular]"';
  seen.add(value);
  try {
    if (Array.isArray(value))
      return `[${value.map((v) => stableCanonicalJson(v, seen)).join(',')}]`;
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableCanonicalJson(v, seen)}`).join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

function extractBilingualBigrams(text: string): Set<string> {
  const bigrams = new Set<string>();
  const norm = text.normalize('NFKC').toLowerCase();
  for (const m of norm.matchAll(/[\u3400-\u9fff\uf900-\ufaff]{2,}/g)) {
    for (let i = 0; i < m[0].length - 1; i += 1) bigrams.add(`c:${m[0][i]}${m[0][i + 1]}`);
  }
  const words = norm.match(/[a-z0-9_]+/g) ?? [];
  for (let i = 0; i < words.length - 1; i += 1) bigrams.add(`w:${words[i]} ${words[i + 1]}`);
  return bigrams;
}

function jaccardSets(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let hit = 0;
  for (const item of small) if (large.has(item)) hit += 1;
  return hit / (a.size + b.size - hit);
}

export function computeBilingualBigramJaccard(a: string, b: string): number {
  return jaccardSets(extractBilingualBigrams(a), extractBilingualBigrams(b));
}

export class RepeatedToolCallGuard {
  private readonly warnThreshold: number;
  private readonly haltThreshold: number;
  private lastSignature: string | null = null;
  private consecutiveCount = 0;

  constructor(config?: RepeatedToolCallGuardConfig) {
    this.warnThreshold = Math.max(2, Math.trunc(config?.warnThreshold ?? 3));
    this.haltThreshold = Math.max(this.warnThreshold + 1, Math.trunc(config?.haltThreshold ?? 6));
  }

  record(toolName: string, args: unknown): RepeatedToolCallVerdict {
    const signature = `${toolName}::${stableCanonicalJson(args ?? {})}`;
    if (signature === this.lastSignature) this.consecutiveCount += 1;
    else {
      this.lastSignature = signature;
      this.consecutiveCount = 1;
    }
    if (this.consecutiveCount >= this.haltThreshold) {
      return {
        status: 'halt_tool',
        count: this.consecutiveCount,
        signature,
        toolName,
        message: `[pathology:repeated-tool-halt] 工具 "${toolName}" 已连续 ${this.consecutiveCount} 次以相同参数调用，已熔断该重复调用。请换用其他参数/策略或基于已有信息直接收敛。`,
      };
    }
    if (this.consecutiveCount >= this.warnThreshold) {
      return {
        status: 'warn',
        count: this.consecutiveCount,
        signature,
        toolName,
        message: `[pathology:repeated-tool-warn] 工具 "${toolName}" 已连续 ${this.consecutiveCount} 次以相同参数调用，请检查参数或换用其他方法，避免无效死循环。`,
      };
    }
    return { status: 'ok', count: this.consecutiveCount, signature, toolName };
  }

  reset(): void {
    this.lastSignature = null;
    this.consecutiveCount = 0;
  }
}

export class TextRepetitionGuard {
  private readonly similarityThreshold: number;
  private readonly consecutiveThreshold: number;
  private readonly minChars: number;
  private readonly minBigrams: number;
  private prevBigrams: Set<string> | null = null;
  private consecutiveHits = 0;

  constructor(config?: TextRepetitionGuardConfig) {
    this.similarityThreshold = config?.similarityThreshold ?? 0.82;
    this.consecutiveThreshold = Math.max(1, Math.trunc(config?.consecutiveThreshold ?? 2));
    this.minChars = Math.max(20, Math.trunc(config?.minChars ?? 60));
    this.minBigrams = Math.max(4, Math.trunc(config?.minBigrams ?? 12));
  }
  check(text: string): TextRepetitionVerdict {
    const trimmed = text.trim();
    if (trimmed.length < this.minChars) {
      this.prevBigrams = null;
      this.consecutiveHits = 0;
      return { status: 'ok', similarity: 0, consecutiveHits: 0 };
    }
    const intra = this.detectIntraTextLoop(trimmed);
    if (intra) return intra;
    const bigrams = extractBilingualBigrams(trimmed);
    if (bigrams.size < this.minBigrams) {
      this.prevBigrams = bigrams;
      this.consecutiveHits = 0;
      return { status: 'ok', similarity: 0, consecutiveHits: 0 };
    }
    const similarity = this.prevBigrams ? jaccardSets(this.prevBigrams, bigrams) : 0;
    this.prevBigrams = bigrams;
    this.consecutiveHits = similarity >= this.similarityThreshold ? this.consecutiveHits + 1 : 0;
    if (this.consecutiveHits >= this.consecutiveThreshold) {
      return {
        status: 'repetition_detected',
        similarity,
        consecutiveHits: this.consecutiveHits,
        reason: 'inter_turn',
        message: `[pathology:text-repetition] 检测到连续 ${this.consecutiveHits} 次高相似复读输出（Jaccard=${similarity.toFixed(2)}），请停止重复并立即收敛总结。`,
      };
    }
    return { status: 'ok', similarity, consecutiveHits: this.consecutiveHits };
  }

  private detectIntraTextLoop(text: string): TextRepetitionVerdict | null {
    const blocks = text
      .split(/\n{2,}/)
      .map((b) => b.trim())
      .filter((b) => b.length >= this.minChars);
    if (blocks.length < this.consecutiveThreshold + 1) return null;
    let streak = 0,
      maxSim = 0;
    let prev: Set<string> | null = null;
    for (const block of blocks) {
      const cur = extractBilingualBigrams(block);
      if (cur.size < this.minBigrams) {
        prev = null;
        streak = 0;
        continue;
      }
      if (prev) {
        const sim = jaccardSets(prev, cur);
        if (sim >= this.similarityThreshold) {
          streak += 1;
          maxSim = Math.max(maxSim, sim);
          if (streak >= this.consecutiveThreshold) {
            return {
              status: 'repetition_detected',
              similarity: maxSim,
              consecutiveHits: streak,
              reason: 'intra_text',
              message: `[pathology:text-repetition] 检测到单次回复内部连续 ${streak + 1} 段高度复读（Jaccard=${maxSim.toFixed(2)}），已触发防复读止损。`,
            };
          }
        } else streak = 0;
      }
      prev = cur;
    }
    return null;
  }

  reset(): void {
    this.prevBigrams = null;
    this.consecutiveHits = 0;
  }
}

export class FinalizationReserve {
  private readonly softRatio: number;
  private readonly hardRatio: number;
  private lastPhase: FinalizationReserveVerdict['phase'] = 'normal';

  constructor(config?: FinalizationReserveConfig) {
    this.softRatio = config?.softRatio ?? 0.8;
    this.hardRatio = Math.max(this.softRatio + 0.02, config?.hardRatio ?? 0.92);
  }

  evaluate(usage: FinalizationReserveUsage): FinalizationReserveVerdict {
    const stepR =
      usage.maxSteps && usage.maxSteps > 0
        ? Math.max(0, (usage.usedSteps ?? 0) / usage.maxSteps)
        : 0;
    const tokR =
      usage.maxTokens && usage.maxTokens > 0
        ? Math.max(0, (usage.usedTokens ?? 0) / usage.maxTokens)
        : 0;
    const ratio = Math.max(stepR, tokR);
    const dimension: FinalizationReserveVerdict['dimension'] =
      ratio === 0 ? 'none' : tokR > stepR ? 'tokens' : 'steps';
    const pct = Math.min(100, Math.round(ratio * 100));
    const unit = dimension === 'tokens' ? 'Token 预算' : '执行步数';
    if (ratio >= this.hardRatio) {
      return {
        phase: 'hard_finalize',
        ratio,
        dimension,
        shouldForceFinalize: true,
        instruction: `[finalization:hard] 当前${unit}已达 ${pct}%，请立即停止探索新分支，马上整理现有证据并输出最终结论。`,
      };
    }
    if (ratio >= this.softRatio) {
      return {
        phase: 'soft_warn',
        ratio,
        dimension,
        shouldForceFinalize: false,
        instruction: `[finalization:soft] 当前${unit}已达 ${pct}%，请开始收拢未决问题并准备收尾汇报，避免预算耗尽无结论。`,
      };
    }
    return { phase: 'normal', ratio, dimension, shouldForceFinalize: false };
  }

  observe(
    usage: FinalizationReserveUsage,
  ): FinalizationReserveVerdict & { readonly newlyEntered: boolean } {
    const verdict = this.evaluate(usage);
    const rank = { normal: 0, soft_warn: 1, hard_finalize: 2 } as const;
    const newlyEntered = rank[verdict.phase] > rank[this.lastPhase];
    if (newlyEntered) this.lastPhase = verdict.phase;
    return { ...verdict, newlyEntered };
  }

  reset(): void {
    this.lastPhase = 'normal';
  }

  get currentPhase(): FinalizationReserveVerdict['phase'] {
    return this.lastPhase;
  }
}

export class NoProgressGuard {
  private readonly maxStallRounds: number;
  private stallRounds = 0;
  private lastFingerprint: string | null = null;
  private lastStallEpochKey: string | null = null;
  private lastProgressEpochKey: string | null = null;

  constructor(config?: NoProgressGuardConfig) {
    this.maxStallRounds = Math.max(1, Math.trunc(config?.maxStallRounds ?? 3));
  }

  recordRound(signal: NoProgressRoundSignal): NoProgressVerdict {
    const epochKey =
      typeof signal.epochKey === 'string' && signal.epochKey.trim().length > 0
        ? signal.epochKey.trim()
        : undefined;
    const fpChanged =
      signal.stateFingerprint !== undefined && signal.stateFingerprint !== this.lastFingerprint;
    if (signal.stateFingerprint !== undefined) this.lastFingerprint = signal.stateFingerprint;
    if (
      signal.hasNewArtifacts ||
      signal.hasNewToolOutcome ||
      signal.hasStateTransition ||
      fpChanged
    ) {
      this.stallRounds = 0;
      this.lastStallEpochKey = null;
      this.lastProgressEpochKey = epochKey ?? null;
      return { status: 'progressing', stallRounds: 0, maxStallRounds: this.maxStallRounds };
    }
    if (epochKey !== undefined && epochKey === this.lastProgressEpochKey) {
      return { status: 'progressing', stallRounds: 0, maxStallRounds: this.maxStallRounds };
    }
    if (epochKey !== undefined && epochKey === this.lastStallEpochKey) {
      return this.buildNoProgressVerdict();
    }
    this.stallRounds += 1;
    this.lastStallEpochKey = epochKey ?? null;
    return this.buildNoProgressVerdict();
  }

  private buildNoProgressVerdict(): NoProgressVerdict {
    if (this.stallRounds >= this.maxStallRounds) {
      return {
        status: 'stalled',
        stallRounds: this.stallRounds,
        maxStallRounds: this.maxStallRounds,
        message: `[pathology:no-progress] 已连续 ${this.stallRounds} 轮无新产物、无新工具成果且无状态跃迁，已触发早停以防空转，请向作者汇报当前进展或卡点。`,
      };
    }
    return { status: 'idle', stallRounds: this.stallRounds, maxStallRounds: this.maxStallRounds };
  }

  reset(): void {
    this.stallRounds = 0;
    this.lastFingerprint = null;
    this.lastStallEpochKey = null;
    this.lastProgressEpochKey = null;
  }
}

export function createAgentPathologyGuards(
  config?: AgentPathologyGuardsConfig,
): AgentPathologyGuards {
  const repeatedToolCall = new RepeatedToolCallGuard(config?.repeatedToolCall);
  const textRepetition = new TextRepetitionGuard(config?.textRepetition);
  const finalizationReserve = new FinalizationReserve(config?.finalizationReserve);
  const noProgress = new NoProgressGuard(config?.noProgress);
  return {
    repeatedToolCall,
    textRepetition,
    finalizationReserve,
    noProgress,
    reset(): void {
      repeatedToolCall.reset();
      textRepetition.reset();
      finalizationReserve.reset();
      noProgress.reset();
    },
  };
}
