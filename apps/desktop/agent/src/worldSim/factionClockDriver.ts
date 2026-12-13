import {
  applyCustomTableMutation,
  evaluateSafeAssertion,
  evaluateSafeFormula,
  extractFormulaDependencies,
  factionWorldClockSchema,
  worldSimAtlasOverlaySchema,
  worldSimPatchSchema,
  type CustomTableOpInput,
  type CustomTableRow,
  type CustomWorldTableDef,
  type FactionWorldClock,
  type WorldSimAtlasOverlay,
  type WorldSimAutonomyMode,
  type WorldSimPatch,
} from '@closure/shared-contracts';
import type { AtlasWorkspace } from '@closure/shared-contracts/atlas';
import type { CausalRippleSeed } from './causalRipplePropagator';

// ── Wave 9A 驱动二：势力与宏观环境时钟（FactionWorldClockDriver）──
//
// 纯代码确定性宏观推演：
// - 100% 复用 `@closure/shared-contracts` 既有 AST 零 eval 算术引擎
//   （`evaluateSafeFormula` / `evaluateSafeAssertion` / `applyCustomTableMutation`）；
// - 所有自定义系统表增量统一标记 `source: 'world_sim_v2'` 供 SQLite 事务回滚；
// - 跨阶段后仅写 `WorldSimAtlasOverlay`，绝不触碰作者手绘 Atlas 底图。

export interface WorldSimCustomTableSnapshot {
  tableId: string;
  def: CustomWorldTableDef;
  rows: CustomTableRow[];
}

export interface ProposedCustomTableMutation {
  mutationId: string;
  tableId: string;
  ops: CustomTableOpInput[];
  source: 'world_sim_v2';
  reason: string;
  relatedClockId?: string;
  storyTime?: number;
  episodeId?: string;
}

export interface RunFactionClockDriverInput {
  projectId: string;
  simTickId: string;
  autonomyMode: WorldSimAutonomyMode;
  storyTimeDeltaDays: number;
  currentStoryTimeDays: number;
  currentStoryTime?: number;
  asOfEpisodeId?: string;
  factionClocks: readonly FactionWorldClock[];
  customTables?: readonly WorldSimCustomTableSnapshot[];
  atlasWorkspace?: AtlasWorkspace | null;
  nowIso?: () => string;
  createId?: (prefix: string) => string;
}

export interface FactionClockTickDiagnostic {
  clockId: string;
  advancedSegments: number;
  triggeredAssertions: string[];
  formulaErrors: string[];
  skippedReason?: string;
}

export interface RunFactionClockDriverResult {
  updatedClocks: FactionWorldClock[];
  customTableMutations: ProposedCustomTableMutation[];
  patches: WorldSimPatch[];
  atlasOverlays: WorldSimAtlasOverlay[];
  rippleSeeds: CausalRippleSeed[];
  diagnostics: FactionClockTickDiagnostic[];
}

const DELTA_VAR_NAMES = new Set(['dt', 'deltaDays', 'delta_days', 'storyTimeDeltaDays']);
const MAX_FORMULA_ITERATIONS = 365;

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function isClockPausedOrIgnored(
  clock: FactionWorldClock,
  asOfEpisodeId?: string,
): string | undefined {
  if (clock.status !== 'active') return `status:${clock.status}`;
  if (clock.authorOverride === 'ignored') return 'authorOverride:ignored';
  if (clock.authorOverride === 'paused') return 'authorOverride:paused';
  if (clock.authorOverride === 'deferred') {
    if (!clock.deferredUntilEpisodeId || clock.deferredUntilEpisodeId !== asOfEpisodeId) {
      return 'authorOverride:deferred';
    }
  }
  return undefined;
}

function evaluateTickFormulaForDelta(
  expr: string,
  rowValues: Readonly<Record<string, unknown>>,
  columnKey: string,
  deltaDays: number,
  clock: FactionWorldClock,
): number {
  const deps = extractFormulaDependencies(expr);
  const usesDeltaVar = deps.some((d) => DELTA_VAR_NAMES.has(d));

  const buildVars = (values: Readonly<Record<string, unknown>>, dt: number) => ({
    ...values,
    dt,
    deltaDays: dt,
    delta_days: dt,
    storyTimeDeltaDays: dt,
    segmentsFilled: clock.segmentsFilled,
    segmentsTotal: clock.segmentsTotal,
  });

  if (usesDeltaVar) {
    return round4(evaluateSafeFormula(expr, buildVars(rowValues, deltaDays)));
  }

  // 公式为逐日迭代形式（如 `max(0, grain - garrison * 2)`）：按 Δt 逐日迭代，保留小数日线性插值
  const safeDelta = Math.max(0, deltaDays);
  const wholeDays = Math.min(MAX_FORMULA_ITERATIONS, Math.floor(safeDelta));
  const fractionalDay = safeDelta - Math.floor(safeDelta);

  const working: Record<string, unknown> = { ...rowValues };
  for (let i = 0; i < wholeDays; i++) {
    working[columnKey] = evaluateSafeFormula(expr, buildVars(working, 1));
  }
  if (fractionalDay > 0 && wholeDays < MAX_FORMULA_ITERATIONS) {
    const prev = typeof working[columnKey] === 'number' ? (working[columnKey] as number) : 0;
    const oneMore = evaluateSafeFormula(expr, buildVars(working, 1));
    working[columnKey] = prev + (oneMore - prev) * fractionalDay;
  }

  const finalVal = working[columnKey];
  if (typeof finalVal !== 'number' || !Number.isFinite(finalVal)) {
    throw new Error(`公式 '${expr}' 对列 '${columnKey}' 未产出有效有限数值`);
  }
  return round4(finalVal);
}

function findAffectedConnections(
  atlasWorkspace: AtlasWorkspace | null | undefined,
  affectedNodeIds: readonly string[],
): string[] {
  if (!atlasWorkspace || affectedNodeIds.length === 0) return [];
  const nodeSet = new Set(affectedNodeIds);
  const matched: string[] = [];
  for (const conn of Object.values(atlasWorkspace.connections)) {
    if (conn.adoption !== 'adopted' && conn.adoption !== 'story_change') continue;
    const touchesFrom = nodeSet.has(conn.from.objectId);
    const touchesTo = conn.destination.kind === 'object' && nodeSet.has(conn.destination.objectId);
    if (touchesFrom || touchesTo) {
      matched.push(conn.connectionId);
    }
  }
  return matched.sort();
}

/**
 * 驱动二核心入口：按 Δt 扣减绑定自定义系统表指标，校验 AST 阈值断言并推进宏观时钟。
 */
export function runFactionClockDriver(
  input: RunFactionClockDriverInput,
): RunFactionClockDriverResult {
  if (input.autonomyMode === 'passive_ledger') {
    return {
      updatedClocks: [],
      customTableMutations: [],
      patches: [],
      atlasOverlays: [],
      rippleSeeds: [],
      diagnostics: [],
    };
  }

  const nowIso = input.nowIso ?? (() => new Date().toISOString());
  const timestamp = nowIso();
  let seq = 0;
  const createId = input.createId ?? ((prefix: string) => `${prefix}_${input.simTickId}_${++seq}`);

  // 工作副本，确保同一 tick 中多个时钟共享同一系统表时连续生效，同时不污染外部输入对象
  const workingTables = new Map<string, { def: CustomWorldTableDef; rows: CustomTableRow[] }>();
  for (const tbl of input.customTables ?? []) {
    workingTables.set(tbl.tableId, {
      def: structuredClone(tbl.def),
      rows: structuredClone(tbl.rows),
    });
  }

  const updatedClocks: FactionWorldClock[] = [];
  const customTableMutations: ProposedCustomTableMutation[] = [];
  const patches: WorldSimPatch[] = [];
  const atlasOverlays: WorldSimAtlasOverlay[] = [];
  const rippleSeeds: CausalRippleSeed[] = [];
  const diagnostics: FactionClockTickDiagnostic[] = [];

  for (const clock of input.factionClocks) {
    const skippedReason = isClockPausedOrIgnored(clock, input.asOfEpisodeId);
    if (skippedReason) {
      diagnostics.push({
        clockId: clock.clockId,
        advancedSegments: 0,
        triggeredAssertions: [],
        formulaErrors: [],
        skippedReason,
      });
      continue;
    }

    const formulaErrors: string[] = [];
    const triggeredAssertions: string[] = [];
    const hasBindings =
      Array.isArray(clock.customTableBindings) && clock.customTableBindings.length > 0;
    let hasAnyTriggerAssertion = false;

    if (hasBindings) {
      for (const binding of clock.customTableBindings!) {
        const table = workingTables.get(binding.tableId);
        if (!table) {
          formulaErrors.push(`未找到绑定系统表 '${binding.tableId}'`);
          continue;
        }
        const row = table.rows.find((r) => r.rowKey === binding.rowKey);
        if (!row) {
          formulaErrors.push(`系统表 '${binding.tableId}' 中未找到行 '${binding.rowKey}'`);
          continue;
        }

        const opsForBinding: CustomTableOpInput[] = [];

        // 1. 冷却列按 Δt 自动递减
        if (input.storyTimeDeltaDays > 0) {
          const hasCooldownCols = table.def.columns.some(
            (c) =>
              c.type === 'cooldown_timer' &&
              typeof row.values[c.key] === 'number' &&
              (row.values[c.key] as number) > 0,
          );
          if (hasCooldownCols) {
            opsForBinding.push({
              op: 'tick_cooldown',
              rowKey: binding.rowKey,
              steps: input.storyTimeDeltaDays,
              reason: `宏观时钟「${clock.title}」时间步进 Δt=${input.storyTimeDeltaDays}天`,
            });
          }
        }

        // 2. AST 安全公式扣减/演算绑定列
        if (binding.tickFormulaExpr && input.storyTimeDeltaDays > 0) {
          try {
            const nextVal = evaluateTickFormulaForDelta(
              binding.tickFormulaExpr,
              row.values,
              binding.columnKey,
              input.storyTimeDeltaDays,
              clock,
            );
            opsForBinding.push({
              op: 'set',
              rowKey: binding.rowKey,
              column: binding.columnKey,
              value: nextVal,
              reason: `宏观时钟「${clock.title}」AST 公式演进（Δt=${input.storyTimeDeltaDays}天）`,
            });
          } catch (err) {
            formulaErrors.push(
              `公式 '${binding.tickFormulaExpr}' 求值失败：${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }

        // 3. 沙盒 dry-run 预演，获取变更后值（若违背不变量仍交由 Step 1 Auditor 精确拦截记账）
        let rowValuesForAssertion: Record<string, unknown> = { ...row.values };
        if (opsForBinding.length > 0) {
          const dryResult = applyCustomTableMutation(table.def, table.rows, opsForBinding, {
            dryRun: true,
            episodeId: input.asOfEpisodeId,
            storyTime: input.currentStoryTime,
          });
          customTableMutations.push({
            mutationId: createId('ctm'),
            tableId: binding.tableId,
            ops: opsForBinding,
            source: 'world_sim_v2',
            reason: `宏观时钟「${clock.title}」联动系统表更新`,
            relatedClockId: clock.clockId,
            ...(input.currentStoryTime !== undefined ? { storyTime: input.currentStoryTime } : {}),
            ...(input.asOfEpisodeId ? { episodeId: input.asOfEpisodeId } : {}),
          });
          if (dryResult.ok) {
            table.def = dryResult.def;
            table.rows = dryResult.rows;
            const updatedRow = dryResult.rows.find((r) => r.rowKey === binding.rowKey);
            if (updatedRow) {
              rowValuesForAssertion = { ...updatedRow.values };
            }
          }
        }

        // 4. AST 安全断言校验阈值触发
        if (binding.triggerAssertionExpr) {
          hasAnyTriggerAssertion = true;
          try {
            const hit = evaluateSafeAssertion(binding.triggerAssertionExpr, {
              ...rowValuesForAssertion,
              dt: input.storyTimeDeltaDays,
              deltaDays: input.storyTimeDeltaDays,
              delta_days: input.storyTimeDeltaDays,
              storyTimeDeltaDays: input.storyTimeDeltaDays,
              segmentsFilled: clock.segmentsFilled,
              segmentsTotal: clock.segmentsTotal,
            });
            if (hit) {
              triggeredAssertions.push(binding.triggerAssertionExpr);
            }
          } catch (err) {
            formulaErrors.push(
              `断言 '${binding.triggerAssertionExpr}' 求值失败：${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      }
    }

    // 决定推进格数
    let advanceBy = 0;
    if (hasAnyTriggerAssertion) {
      if (triggeredAssertions.length > 0) {
        advanceBy =
          input.autonomyMode === 'sandbox_emergent' && triggeredAssertions.length >= 2 ? 2 : 1;
      }
    } else if (input.storyTimeDeltaDays >= 1) {
      // 无阈值断言的纯倒计时时钟（如秘境开启/灾潮倒计时）按时间步进推进 1 格
      advanceBy = 1;
    }

    if (advanceBy <= 0) {
      diagnostics.push({
        clockId: clock.clockId,
        advancedSegments: 0,
        triggeredAssertions,
        formulaErrors,
      });
      continue;
    }

    const nextFilled = Math.min(clock.segmentsTotal, clock.segmentsFilled + advanceBy);
    const actualAdvance = nextFilled - clock.segmentsFilled;
    const isNowTriggered = nextFilled >= clock.segmentsTotal;

    const nextClock = factionWorldClockSchema.parse({
      ...clock,
      segmentsFilled: nextFilled,
      status: isNowTriggered ? 'triggered' : 'active',
      lastSimTickId: input.simTickId,
      updatedAt: timestamp,
    });
    updatedClocks.push(nextClock);

    diagnostics.push({
      clockId: clock.clockId,
      advancedSegments: actualAdvance,
      triggeredAssertions,
      formulaErrors,
    });

    // 生成宏观势力轴暗流补丁（绝不写 closure_world_patch）
    patches.push(
      worldSimPatchSchema.parse({
        simPatchId: createId('sp_fac'),
        projectId: input.projectId,
        simTickId: input.simTickId,
        subjectId: clock.ownerFactionId ?? clock.clockId,
        axis: 'factional',
        fieldKey: `/macro_clock/${clock.clockId}`,
        value: {
          title: clock.title,
          category: clock.category,
          segmentsFilled: nextFilled,
          segmentsTotal: clock.segmentsTotal,
          stageLabel: clock.stageLabel,
          status: nextClock.status,
          effectSummary: clock.nextStageEffectSummary,
        },
        summary: `宏观时钟「${clock.title}」推进至 ${nextFilled}/${clock.segmentsTotal}（${clock.stageLabel}）：${clock.nextStageEffectSummary}`,
        storyTimeDays: input.currentStoryTimeDays,
        ...(input.currentStoryTime !== undefined ? { storyTime: input.currentStoryTime } : {}),
        ...(input.asOfEpisodeId ? { asOfEpisodeId: input.asOfEpisodeId } : {}),
        status: 'active',
        createdAt: timestamp,
      }),
    );

    // 仅写 Atlas 暗流叠层（绝不触碰作者底图）
    const affectedNodes = clock.affectedAtlasNodeIds ?? [];
    const pressureLevel = Math.min(100, Math.round((nextFilled / clock.segmentsTotal) * 100));
    for (const nodeId of affectedNodes) {
      atlasOverlays.push(
        worldSimAtlasOverlaySchema.parse({
          overlayId: createId('aov_fac'),
          projectId: input.projectId,
          simTickId: input.simTickId,
          kind: 'faction_control',
          atlasNodeId: nodeId,
          ...(clock.ownerFactionId ? { controlFactionId: clock.ownerFactionId } : {}),
          pressureLevel,
          label: `${clock.title} (${nextFilled}/${clock.segmentsTotal})`,
          status: 'active',
          updatedAt: timestamp,
        }),
      );
    }

    // 战线/围城/灾潮达到高压力或满格时，在暗流叠层标注通道受阻倍率
    if (
      (clock.category === 'war_front' ||
        clock.category === 'siege_attrition' ||
        clock.category === 'disaster_tide') &&
      pressureLevel >= 75 &&
      affectedNodes.length > 0
    ) {
      const affectedConnections = findAffectedConnections(input.atlasWorkspace, affectedNodes);
      const routeCondition = isNowTriggered ? 'besieged_closed' : 'slowed';
      const durationMultiplier = isNowTriggered ? 2.5 : 1.5;
      if (affectedConnections.length > 0) {
        for (const connId of affectedConnections) {
          atlasOverlays.push(
            worldSimAtlasOverlaySchema.parse({
              overlayId: createId('aov_blk'),
              projectId: input.projectId,
              simTickId: input.simTickId,
              kind: 'route_blockade',
              atlasConnectionId: connId,
              routeCondition,
              durationMultiplier,
              pressureLevel,
              label: `${clock.title}引发通行受阻`,
              status: 'active',
              updatedAt: timestamp,
            }),
          );
        }
      } else {
        atlasOverlays.push(
          worldSimAtlasOverlaySchema.parse({
            overlayId: createId('aov_blk'),
            projectId: input.projectId,
            simTickId: input.simTickId,
            kind: 'route_blockade',
            atlasNodeId: affectedNodes[0],
            routeCondition,
            durationMultiplier,
            pressureLevel,
            label: `${clock.title}引发局部封锁`,
            status: 'active',
            updatedAt: timestamp,
          }),
        );
      }
    }

    // 激发宏观延迟因果涟漪
    rippleSeeds.push({
      originNodeId: affectedNodes[0],
      originEventSummary: `宏观局势演变：${clock.title}（${nextFilled}/${clock.segmentsTotal}）— ${clock.nextStageEffectSummary}`,
      magnitude: isNowTriggered ? 'world_shaking' : 'faction_wide',
      channelKind:
        clock.category === 'market_economy'
          ? 'merchant_rumor'
          : clock.category === 'war_front' || clock.category === 'siege_attrition'
            ? 'express_courier'
            : 'merchant_rumor',
      departStoryTimeDays: input.currentStoryTimeDays,
      expectedConsequenceKind:
        clock.category === 'market_economy'
          ? 'price_spike'
          : clock.category === 'war_front' || clock.category === 'siege_attrition'
            ? 'delayed_reinforcement'
            : 'power_vacuum',
      consequenceSummary: clock.nextStageEffectSummary,
    });
  }

  return {
    updatedClocks,
    customTableMutations,
    patches,
    atlasOverlays,
    rippleSeeds,
    diagnostics,
  };
}
