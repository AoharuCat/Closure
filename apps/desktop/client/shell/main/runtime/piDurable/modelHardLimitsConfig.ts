// ── D5 run-budget（§5f.1）：VALIDATED 硬限额的普通生产配置消费点 ──
//
// root 已批的「provider-contract / 普通注册模型设置」最小落地：项目作用域
// `<project>/.closure/model-hard-limits.json`
// `{ "schemaVersion": 1, "models": { "<keyId>": { "contextWindow": <int>,
//    "maxOutputTokens": <int>, "provenance": "<非空 trusted 来源标识>",
//    "version": 1 } } }`——main-process 只读消费（renderer 无写路径；normal
// App/manual author 配置是 root 的独立资格门）。逐条经**既有**唯一写者
// `GatewayModelsHandle.setModelHardLimits` 登记（其形状/provenance/version
// 校验即权威——本模块不做第二套真值判断）；坏条目跳过 + warn（与 leaf C
// 「invalid registrations ignored」同语义），不阻断其余条目与 host 打开。
// 缺文件 ⇒ 零登记（目录估计值 regime 保持）——在证据矩阵中明确限定为
// 「不可用作 normal budget 装配」，不冒充可用配置。每次 host 打开读一次
// （host 每项目常驻；配置变更在下次 host 打开生效——与 mcp.json 装载同窗）。

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import type { GatewayModelsHandle, GatewayModelHardLimits } from './modelsGateway';

interface HardLimitsFileShape {
  schemaVersion?: unknown;
  models?: unknown;
}

export interface ModelHardLimitsConfigResult {
  /** 配置文件存在且被读取（true 不代表任何条目有效——见 registered/invalid）。 */
  readonly present: boolean;
  /** 通过 setModelHardLimits 实际登记的 keyId 数（modelId 维度同键共享条目形状）。 */
  readonly registeredKeys: readonly string[];
  /** 形态不符被跳过的条目（keyId + 原因；不吐文件内容）。 */
  readonly invalid: readonly { readonly keyId: string; readonly reason: string }[];
}

/**
 * 读取并登记项目作用域硬限额配置。log 只记路径与计数（不吐条目内容）。
 * 只在 host 装配点（dialogueHostRegistry.ensureHost，main-process trusted）调用。
 */
export function applyModelHardLimitsConfig(
  projectPath: string,
  gateway: Pick<GatewayModelsHandle, 'setModelHardLimits'>,
  log: (message: string) => void,
): ModelHardLimitsConfigResult {
  const configPath = join(projectPath, WORKSPACE_DIRECTORY_NAME, 'model-hard-limits.json');
  let text: string;
  try {
    text = readFileSync(configPath, 'utf-8');
  } catch {
    return { present: false, registeredKeys: [], invalid: [] }; // ENOENT 等 = 未配置
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    log(
      `model hard-limits config ${configPath} is not parseable JSON; no hard limits registered (estimates regime retained)`,
    );
    return { present: true, registeredKeys: [], invalid: [] };
  }
  const shape = parsed as HardLimitsFileShape | null;
  if (shape === null || typeof shape !== 'object' || Array.isArray(shape)) {
    log(
      `model hard-limits config ${configPath} has invalid top-level shape; no hard limits registered`,
    );
    return { present: true, registeredKeys: [], invalid: [] };
  }
  if (shape.schemaVersion !== 1) {
    log(`model hard-limits config ${configPath} schemaVersion !== 1; no hard limits registered`);
    return { present: true, registeredKeys: [], invalid: [] };
  }
  const models = shape.models;
  if (typeof models !== 'object' || models === null || Array.isArray(models)) {
    log(
      `model hard-limits config ${configPath} models is not an object; no hard limits registered`,
    );
    return { present: true, registeredKeys: [], invalid: [] };
  }
  const registeredKeys: string[] = [];
  const invalid: Array<{ keyId: string; reason: string }> = [];
  // per-keyId 条目：该 key 下所有 modelId 共享同一硬限额声明（条目形状经
  // setModelHardLimits 的 (keyId, modelId) 注册面逐 model 落地——modelId 集在
  // ensureModel 时可知，此处按 catalog 重建语义交由 setModelHardLimits 处理：
  // 它对受影响 provider 的全部现存条目整体重建，未注册 modelId 在后续
  // ensureModel 时经 hardLimitsOf 取到已登记值）。modelId 维度 = 条目内可选
  // `models: { [modelId]: entry }` 细分，缺省整 key 共享。
  for (const [keyId, entry] of Object.entries(models as Record<string, unknown>)) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      invalid.push({ keyId, reason: 'entry is not an object' });
      continue;
    }
    const perModel = (entry as { models?: unknown }).models;
    if (perModel !== undefined) {
      if (typeof perModel !== 'object' || perModel === null || Array.isArray(perModel)) {
        invalid.push({ keyId, reason: 'models override is not an object' });
        continue;
      }
      let anyRegistered = false;
      for (const [modelId, sub] of Object.entries(perModel as Record<string, unknown>)) {
        const limits = parseHardLimitsEntry(sub);
        if (limits === undefined) {
          invalid.push({ keyId, reason: `model ${modelId} entry invalid` });
          continue;
        }
        gateway.setModelHardLimits(keyId, modelId, limits);
        anyRegistered = true;
      }
      if (anyRegistered) registeredKeys.push(keyId);
      continue;
    }
    const limits = parseHardLimitsEntry(entry);
    if (limits === undefined) {
      invalid.push({ keyId, reason: 'entry missing/invalid hard limits fields' });
      continue;
    }
    gateway.setModelHardLimits(keyId, '*', limits);
    registeredKeys.push(keyId);
  }
  log(
    `model hard-limits config ${configPath}: registered ${registeredKeys.length} key(s)` +
      (invalid.length > 0 ? `, skipped ${invalid.length} invalid entr(y/ies)` : ''),
  );
  return { present: true, registeredKeys, invalid };
}

function parseHardLimitsEntry(entry: unknown): GatewayModelHardLimits | undefined {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return undefined;
  const e = entry as {
    contextWindow?: unknown;
    maxOutputTokens?: unknown;
    provenance?: unknown;
    version?: unknown;
  };
  if (
    typeof e.contextWindow !== 'number' ||
    !Number.isInteger(e.contextWindow) ||
    e.contextWindow <= 0 ||
    typeof e.maxOutputTokens !== 'number' ||
    !Number.isInteger(e.maxOutputTokens) ||
    e.maxOutputTokens <= 0 ||
    typeof e.provenance !== 'string' ||
    e.provenance === '' ||
    e.version !== 1
  ) {
    return undefined;
  }
  return {
    contextWindow: e.contextWindow,
    maxOutputTokens: e.maxOutputTokens,
    provenance: e.provenance,
    version: 1,
  };
}
