import { readFileSync } from 'node:fs';
import path from 'node:path';
import * as yaml from 'yaml';
import {
  type CraftHit,
  type EntryHit,
  type EvalCase,
  type EvalCaseScore,
} from '@closure/shared-contracts';
import {
  EVAL_DEFAULT_K,
  evalSetFromCases,
  scoreEvalCases,
} from '@closure/shared-contracts/agent-tools';
import { searchCraft } from '../../main/db/closureCraftRetrieval';
import type { RetrievalDeps } from '../../main/db/closureRetrieval';
import { getLogger } from '@closure/shell-core/logger';
import { listEvalYamlFiles } from './evalYamlFiles';

// ── E10.2b W6.2（task 09-05）：craft 金标 eval runner——复用 8.3 EvalCase/scoreEvalCases ──

/** craft 金标评估集目录惯例名（`~/.orison/craft-kb/evals/` 的尾段；runner 显式收目录路径）。 */
export const CRAFT_EVAL_DIR_NAME = 'evals';

/**
 * 目录递归深度帽（CR-2b-30）：evalDir = 第 0 层，子目录下探至多 4 层——第 4 层子目录内的
 * yaml 仍收录，第 5 层不再下探。
 */
const CRAFT_EVAL_MAX_DEPTH = 4;

/** 单 case 的 craft 检索参数（yaml `craft_type` / `tags` 键；两者皆可省）。 */
export interface CraftEvalRetrievalParams {
  craftType?: string;
  tags?: readonly string[];
}

/**
 * 从 **raw yaml 根对象**提取 per-case craft 检索参数（id → {craftType, tags}）。
 */
export function craftEvalParamsFromRaw(raw: unknown): Map<string, CraftEvalRetrievalParams> {
  const out = new Map<string, CraftEvalRetrievalParams>();
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const rawCases = (raw as { cases?: unknown }).cases;
  if (!Array.isArray(rawCases)) return out;
  for (const element of rawCases) {
    if (element === null || typeof element !== 'object' || Array.isArray(element)) continue;
    const o = element as Record<string, unknown>;
    if (typeof o.id !== 'string') continue;
    const id = o.id.trim();
    if (!id || out.has(id)) continue;
    const params: CraftEvalRetrievalParams = {};
    if (typeof o.craft_type === 'string' && o.craft_type.trim()) {
      params.craftType = o.craft_type.trim();
    }
    if (Array.isArray(o.tags)) {
      const tags = o.tags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0);
      if (tags.length > 0) params.tags = tags;
    }
    if (params.craftType !== undefined || params.tags !== undefined) {
      out.set(id, params);
    }
  }
  return out;
}

/** 一个评估文件的容错解析产物：cases（shared 容错单源）+ craft 参数（raw 提取）。 */
export interface ParsedCraftEvalFile {
  cases: EvalCase[];
  params: Map<string, CraftEvalRetrievalParams>;
  skipped: number;
}

/**
 * 解析一个 craft 评估集 yaml 文本：BOM 剥离 + js-yaml load → cases 走 shared `evalSetFromCases`
 * + 参数走 `craftEvalParamsFromRaw`。整文件级坏（yaml 语法错）→ null。
 */
export function parseCraftEvalYaml(text: string): ParsedCraftEvalFile | null {
  const stripped = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  let raw: unknown;
  try {
    raw = yaml.parse(stripped);
  } catch {
    return null;
  }
  const { cases, skipped } = evalSetFromCases(raw);
  return { cases, params: craftEvalParamsFromRaw(raw), skipped };
}

/**
 * 递归枚举 evalDir 下的 `*.yaml` / `*.yml`（深度优先 + 全路径排序，确定性；子目录下探至多
 * {@link CRAFT_EVAL_MAX_DEPTH} 层、symlink 不跟随——CR-2b-30）。
 */
export function listCraftEvalFiles(evalDir: string): string[] {
  return listEvalYamlFiles(evalDir, {
    maxDepth: CRAFT_EVAL_MAX_DEPTH,
    followSymlinks: false,
    onReadDirError: (dir, err) => {
      getLogger().warn(
        { err: err instanceof Error ? err.message : String(err), dir },
        'craft eval: cannot read eval directory - skipping',
      );
    },
  });
}

/**
 * 把一条 craft 检索命中映射成 scoreEvalCases 消费的 EntryHit。
 */
export function craftHitToEntryHit(hit: CraftHit): EntryHit {
  return {
    entryId: hit.craftId,
    projectId: '',
    entryType: hit.craftType,
    sourceKind: hit.sourceKind,
    name: hit.name,
    bodyText: hit.bodyText,
    visibility: 'known',
    score: hit.score,
    ...(hit.ftsRank !== undefined ? { ftsRank: hit.ftsRank } : {}),
    ...(hit.vecDistance !== undefined ? { vecDistance: hit.vecDistance } : {}),
    ...(hit.rerankScore !== undefined ? { rerankScore: hit.rerankScore } : {}),
    ...(hit.summaryText !== undefined ? { summaryText: hit.summaryText } : {}),
    ...(hit.vectorKind !== undefined ? { vectorKind: hit.vectorKind } : {}),
  };
}

/** craft 检索命中轻量摘要（per-case 诊断——miss 时看最近返回的是什么）。 */
export interface CraftEvalHitDigest {
  craftId: string;
  name: string;
  craftType: string;
  sourceKind: string;
  score: number;
}

/** 单 case 报告明细（EvalCaseScore + 查询/参数回显 + top 命中摘要）。 */
export interface CraftEvalCaseDetail extends EvalCaseScore {
  query: string;
  note?: string;
  craftType?: string;
  tags?: string[];
  topHits: CraftEvalHitDigest[];
}

/** 一次 craft 评估运行的结构化结果（caller 渲染用；日志摘要由 runner 自己打）。 */
export interface CraftEvalRunDetails {
  k: number;
  files: string[];
  caseCount: number;
  skippedCases: number;
  skippedFiles: number;
  recallAtK: number;
  mrr: number;
  perCase: CraftEvalCaseDetail[];
}

/** 评估报告：跑过 / 「未建评估集」（graceful 非错误）。 */
export type CraftEvalReport =
  | { ok: true; ran: true; run: CraftEvalRunDetails }
  | {
      ok: true;
      ran: false;
      reason: 'no-eval-set';
      filesFound: number;
      skippedCases: number;
      skippedFiles: number;
    };

function digest(hit: EntryHit): CraftEvalHitDigest {
  return {
    craftId: hit.entryId,
    name: hit.name,
    craftType: hit.entryType,
    sourceKind: hit.sourceKind,
    score: hit.score,
  };
}

/**
 * 跑一次 craft 金标评估：扫 evalDir 下 `*.yaml` → 逐 case `searchCraft` → `craftHitToEntryHit`
 * → `scoreEvalCases` 打 recall@k / MRR → 结构化报告。
 */
export async function runCraftEval(
  evalDir: string,
  opts: { k?: number; topHitsShown?: number } = {},
  deps?: RetrievalDeps,
): Promise<CraftEvalReport> {
  const k = opts.k ?? EVAL_DEFAULT_K;
  const topHitsShown = opts.topHitsShown ?? 3;

  const files = listCraftEvalFiles(evalDir);
  const cases: EvalCase[] = [];
  const paramsById = new Map<string, CraftEvalRetrievalParams>();
  const usedFiles: string[] = [];
  const seenIds = new Set<string>();
  let skippedCases = 0;
  let skippedFiles = 0;
  for (const filePath of files) {
    let text: string | null = null;
    try {
      text = readFileSync(filePath, 'utf-8');
    } catch (err) {
      getLogger().warn(
        { err: err instanceof Error ? err.message : String(err), filePath },
        'craft eval: cannot read eval file - skipping file',
      );
    }
    const parsed = text === null ? null : parseCraftEvalYaml(text);
    if (parsed === null) {
      skippedFiles += 1;
      getLogger().warn({ filePath }, 'craft eval: eval file is not valid yaml - skipping file');
      continue;
    }
    skippedCases += parsed.skipped;
    let suppliedAny = false;
    for (const evalCase of parsed.cases) {
      if (seenIds.has(evalCase.id)) {
        skippedCases += 1;
        getLogger().warn(
          { caseId: evalCase.id, filePath },
          'craft eval: duplicate case id across files - keeping the first, skipping this one',
        );
        continue;
      }
      seenIds.add(evalCase.id);
      cases.push(evalCase);
      const p = parsed.params.get(evalCase.id);
      if (p !== undefined) paramsById.set(evalCase.id, p);
      if (!suppliedAny) {
        suppliedAny = true;
        usedFiles.push(path.relative(evalDir, filePath));
      }
    }
  }

  if (cases.length === 0) {
    getLogger().info(
      `[craft-eval] 未建评估集：${evalDir} 下没有可用 case（找到 ${files.length} 个文件，` +
        `坏条目 ${skippedCases}、坏文件 ${skippedFiles}）。建一个 golden.yaml` +
        `（写法照抄 craftRetrievalEval.ts 注释里的完整示例）再跑。`,
    );
    return {
      ok: true,
      ran: false,
      reason: 'no-eval-set',
      filesFound: files.length,
      skippedCases,
      skippedFiles,
    };
  }

  const hitsByQuery = new Map<string, EntryHit[]>();
  for (const evalCase of cases) {
    const p = paramsById.get(evalCase.id);
    const hits = await searchCraft(
      evalCase.query,
      {
        k,
        ...(p?.craftType !== undefined ? { craftType: p.craftType } : {}),
        ...(p?.tags !== undefined ? { tags: p.tags } : {}),
      },
      deps,
    );
    hitsByQuery.set(evalCase.id, hits.map(craftHitToEntryHit));
  }

  const summary = scoreEvalCases(cases, hitsByQuery, k);
  const perCase: CraftEvalCaseDetail[] = cases.map((evalCase, i) => {
    const score = summary.perCase[i]!;
    const p = paramsById.get(evalCase.id);
    return {
      ...score,
      query: evalCase.query,
      ...(evalCase.note !== undefined ? { note: evalCase.note } : {}),
      ...(p?.craftType !== undefined ? { craftType: p.craftType } : {}),
      ...(p?.tags !== undefined ? { tags: [...p.tags] } : {}),
      topHits: (hitsByQuery.get(evalCase.id) ?? []).slice(0, topHitsShown).map(digest),
    };
  });

  getLogger().info(
    `[craft-eval] ${cases.length} cases（${usedFiles.length} 个文件，跳过坏条目 ${skippedCases}、` +
      `坏文件 ${skippedFiles}）：recall@${k}=${(summary.recallAtK * 100).toFixed(1)}%, ` +
      `MRR=${summary.mrr.toFixed(3)}`,
  );
  for (const detail of perCase) {
    const paramsEcho =
      detail.tags !== undefined || detail.craftType !== undefined
        ? `（${[detail.craftType, detail.tags?.join('/')].filter(Boolean).join(' · ')}）`
        : '';
    if (detail.hit) {
      getLogger().info(
        `[craft-eval]   [hit] rank ${detail.firstRank} · ${detail.caseId}「${detail.query}」${paramsEcho}`,
      );
    } else {
      const first = detail.topHits[0];
      const nearest =
        first === undefined ? '无任何结果' : `最近一条：${first.name}（${first.craftType}）`;
      getLogger().info(
        `[craft-eval]   [miss] ${detail.caseId}「${detail.query}」${paramsEcho} → ${nearest}`,
      );
    }
  }

  return {
    ok: true,
    ran: true,
    run: {
      k,
      files: usedFiles,
      caseCount: cases.length,
      skippedCases,
      skippedFiles,
      recallAtK: summary.recallAtK,
      mrr: summary.mrr,
      perCase,
    },
  };
}
