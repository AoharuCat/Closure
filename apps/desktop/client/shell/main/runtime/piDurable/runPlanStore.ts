import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import type { PiBudgetUnits } from '@closure/shared-contracts';
import { parseBudgetUnits } from './multiUnitBudget';
// ── D5 run-budget（§5e.4）：ordinary run-plan 的 trusted 宿主侧文件 store ──
//
// 生产装配的真实计划配置面：`<project>/<WORKSPACE_DIRECTORY_NAME>/run-budget-plans.json`
// `{ "schema": 1, "plans": { "<planId>": { "ceilingTokens": <finite positive int>, "multiUnitLimits"?: <PiBudgetUnits> } } }`。
// multiUnitLimits 仅是显式硬帽；缺席保持 observational，不从 ceilingTokens 推导。
// renderer 无写路径（文件不经任何 IPC 写口；normal App/manual author 配置是 root
// 的独立资格门）；resolve 每次 fresh 读盘——配置变更在下一轮声明生效，无进程内
// 缓存漂移面。缺文件/坏 JSON/形状不合法 ⇒ 该 planId unresolvable（fail-closed
// typed 拒 run-budget-plan-unresolvable，零 I/O 无 legacy paid 重发）——与
// cap-unconfigured（store 已配置但无该 plan）区分可检视。零 renderer authority：
// producer 载荷只携带 planId 引用。

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface RunBudgetPlan {
  readonly ceilingTokens: number;
  /** Explicit caps only. Scope identities are minted by the original native host. */
  readonly multiUnitLimits?: PiBudgetUnits;
}

export interface RunBudgetPlanStore {
  resolve(planId: string): RunBudgetPlan | undefined;
  /**
   * §5f.1：normal 普通 producer 的 trusted 缺省计划选择——同一文件的 additive
   * 顶层 `defaultPlanId`（string）。缺文件/无键/非 string/schema≠1 ⇒ undefined
   * （未配置 = 普通 turn 不声明，standalone 语义；不是「已配置但失败」）。每次
   * fresh 读盘（与 resolve 同语义，无缓存漂移）。renderer 无写路径。
   */
  resolveDefaultPlanId(): { readonly planId: string } | undefined;
}

/** Genuine main author intake only. Existing policy, including invalid policy, is never replaced. */
export function prepareNativeAuthorRunPlan(
  projectPath: string,
  store: RunBudgetPlanStore,
): { readonly planId: string } {
  const path = join(projectPath, WORKSPACE_DIRECTORY_NAME, 'run-budget-plans.json');
  try {
    readFileSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    mkdirSync(join(projectPath, WORKSPACE_DIRECTORY_NAME), { recursive: true });
    try {
      writeFileSync(
        path,
        JSON.stringify(
          {
            schema: 1,
            defaultPlanId: 'ordinary-default-v1',
            plans: { 'ordinary-default-v1': { ceilingTokens: 8_000_000 } },
          },
          null,
          2,
        ) + '\n',
        { encoding: 'utf8', flag: 'wx' },
      );
    } catch (creationError) {
      if ((creationError as NodeJS.ErrnoException).code !== 'EEXIST') throw creationError;
    }
  }
  const selected = store.resolveDefaultPlanId();
  if (selected === undefined || store.resolve(selected.planId) === undefined)
    throw new Error('native-operation-plan-unresolvable');
  return selected;
}

interface PlanFileShape {
  schema?: unknown;
  plans?: unknown;
  defaultPlanId?: unknown;
}

const isFinitePositiveInt = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value > 0 &&
  value <= Number.MAX_SAFE_INTEGER;

/** Shared boundary for file plans, native intake and persisted operation snapshots. */
export function parseRunBudgetPlan(value: unknown): RunBudgetPlan | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const entry = value as Record<string, unknown>;
  if (!isFinitePositiveInt(entry.ceilingTokens)) return undefined;
  if (entry.multiUnitLimits === undefined) return { ceilingTokens: entry.ceilingTokens };
  const limits = parseBudgetUnits(entry.multiUnitLimits);
  if (limits === undefined || Object.keys(limits).length === 0) return undefined;
  return { ceilingTokens: entry.ceilingTokens, multiUnitLimits: limits };
}

/**
 * Pure helper computing a legacy ceilingTokens plan's effective token ceiling
 * after an explicit positive token addition (P0-5).
 */
export function applyLegacyTokenCeilingAddition(
  plan: RunBudgetPlan,
  addedTokens: number,
): RunBudgetPlan {
  if (!isFinitePositiveInt(addedTokens)) throw new Error('native-enhanced-budget-addition-invalid');
  const nextCeiling = plan.ceilingTokens + addedTokens;
  if (!Number.isSafeInteger(nextCeiling))
    throw new Error('native-enhanced-budget-addition-overflow');
  return {
    ...plan,
    ceilingTokens: nextCeiling,
    ...(plan.multiUnitLimits?.tokens !== undefined
      ? {
          multiUnitLimits: {
            ...plan.multiUnitLimits,
            tokens: plan.multiUnitLimits.tokens + addedTokens,
          },
        }
      : {}),
  };
}

/**
 * 构造项目作用域的文件 plan store。log 仅在文件存在但不可解析时 warn 一次路径
 * （不吐文件内容）；ENOENT 是合法的 cap-unconfigured 形态，静默。
 */
export function createFileRunBudgetPlanStore(
  projectPath: string,
  log: (message: string) => void,
): RunBudgetPlanStore {
  const plansPath = join(projectPath, WORKSPACE_DIRECTORY_NAME, 'run-budget-plans.json');
  let warnedUnparseable = false;
  const readPlanFile = (): PlanFileShape | undefined => {
    let text: string;
    try {
      // Admission stays synchronous; each resolution observes the current file.
      text = readFileSync(plansPath, 'utf-8');
    } catch {
      return undefined;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      if (!warnedUnparseable) {
        warnedUnparseable = true;
        log(
          `run-budget plan store ${plansPath} is not parseable JSON; all plan declarations will be refused as unresolvable`,
        );
      }
      return undefined;
    }
    const shape = parsed as PlanFileShape | null;
    if (shape === null || typeof shape !== 'object' || Array.isArray(shape)) return undefined;
    if (shape.schema !== 1) return undefined;
    return shape;
  };
  return {
    resolve(planId: string): RunBudgetPlan | undefined {
      if (typeof planId !== 'string' || planId === '') return undefined;
      const shape = readPlanFile();
      if (shape === undefined) return undefined;
      const plans = shape.plans;
      if (typeof plans !== 'object' || plans === null || Array.isArray(plans)) return undefined;
      return parseRunBudgetPlan((plans as Record<string, unknown>)[planId]);
    },
    resolveDefaultPlanId(): { readonly planId: string } | undefined {
      const shape = readPlanFile();
      if (shape === undefined) return undefined;
      const planId = shape.defaultPlanId;
      if (typeof planId !== 'string' || planId === '') return undefined;
      return { planId };
    },
  };
}
