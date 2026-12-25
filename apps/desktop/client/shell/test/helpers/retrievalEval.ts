import { readFileSync } from 'node:fs';
import path from 'node:path';
import * as yaml from 'yaml';
import { type EntryHit, type EvalCase, type EvalCaseScore } from '@closure/shared-contracts';
import {
  EVAL_DEFAULT_K,
  evalSetFromCases,
  scoreEvalCases,
} from '@closure/shared-contracts/agent-tools';
import { searchClosure, type RetrievalDeps } from '../../main/db/closureRetrieval';
import { getLogger } from '@closure/shell-core/logger';
import { listEvalYamlFiles } from './evalYamlFiles';

// ── Story 8.3 S8（G 块）：fiction eval runner（design §6b）──

/** 评估集目录名（per-project `evals/`，随稿自然进 iso-git 版本管理）。 */
export const EVAL_DIR_NAME = 'evals';

/**
 * 解析一个评估集 yaml 文本：BOM 容忍 + js-yaml load + shared `evalSetFromCases`。
 * 整文件级坏（yaml 语法错）→ null。
 */
export function evalSetFromYaml(text: string): { cases: EvalCase[]; skipped: number } | null {
  const stripped = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  try {
    return evalSetFromCases(yaml.parse(stripped));
  } catch {
    return null;
  }
}

/**
 * 递归枚举 `<projectDir>/evals/` 下的 `*.yaml` / `*.yml`（深度优先 + 全路径排序，确定性）。
 */
export function listEvalFiles(projectDir: string): string[] {
  return listEvalYamlFiles(path.join(projectDir, EVAL_DIR_NAME), {
    followSymlinks: true,
    onReadDirError: (dir, err) => {
      getLogger().warn(
        { err: err instanceof Error ? err.message : String(err), dir },
        'retrieval eval: cannot read evals directory - skipping',
      );
    },
  });
}

/** 检索命中轻量摘要（per-case 诊断用）。 */
export interface EvalHitDigest {
  entryId: string;
  name: string;
  entryType: string;
  sourceKind: string;
  chapterId?: string;
  score: number;
}

/** 单 case 报告明细（EvalCaseScore + 查询回显 + top 命中摘要）。 */
export interface RetrievalEvalCaseDetail extends EvalCaseScore {
  query: string;
  note?: string;
  topHits: EvalHitDigest[];
}

/** 一次评估运行的结构化结果。 */
export interface RetrievalEvalRunDetails {
  k: number;
  files: string[];
  caseCount: number;
  skippedCases: number;
  skippedFiles: number;
  recallAtK: number;
  mrr: number;
  perCase: RetrievalEvalCaseDetail[];
}

/** 评估报告：跑过（run 明细）或「未建评估集」（graceful 非错误）。 */
export type RetrievalEvalReport =
  | { ok: true; ran: true; run: RetrievalEvalRunDetails }
  | {
      ok: true;
      ran: false;
      reason: 'no-eval-set';
      filesFound: number;
      skippedCases: number;
      skippedFiles: number;
    };

function digest(hit: EntryHit): EvalHitDigest {
  return {
    entryId: hit.entryId,
    name: hit.name,
    entryType: hit.entryType,
    sourceKind: hit.sourceKind,
    ...(hit.chapterId !== undefined ? { chapterId: hit.chapterId } : {}),
    score: hit.score,
  };
}

/**
 * 跑一次检索评估：扫 `evals/*.yaml` → 逐 case `searchClosure` → `scoreEvalCases` → 结构化报告。
 */
export async function runRetrievalEval(
  projectId: string,
  projectDir: string,
  opts: { k?: number; topHitsShown?: number } = {},
  deps?: RetrievalDeps,
): Promise<RetrievalEvalReport> {
  const k = opts.k ?? EVAL_DEFAULT_K;
  const topHitsShown = opts.topHitsShown ?? 3;

  const files = listEvalFiles(projectDir);
  const cases: EvalCase[] = [];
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
        'retrieval eval: cannot read eval file - skipping file',
      );
    }
    const parsed = text === null ? null : evalSetFromYaml(text);
    if (parsed === null) {
      skippedFiles += 1;
      getLogger().warn({ filePath }, 'retrieval eval: eval file is not valid yaml - skipping file');
      continue;
    }
    skippedCases += parsed.skipped;
    let suppliedAny = false;
    for (const evalCase of parsed.cases) {
      if (seenIds.has(evalCase.id)) {
        skippedCases += 1;
        getLogger().warn(
          { caseId: evalCase.id, filePath },
          'retrieval eval: duplicate case id across files - keeping the first, skipping this one',
        );
        continue;
      }
      seenIds.add(evalCase.id);
      cases.push(evalCase);
      if (!suppliedAny) {
        suppliedAny = true;
        usedFiles.push(path.relative(projectDir, filePath));
      }
    }
  }

  if (cases.length === 0) {
    console.log(
      `[retrieval-eval] 未建评估集：${path.join(projectDir, EVAL_DIR_NAME)} 下没有可用 case` +
        `（找到 ${files.length} 个文件，坏条目 ${skippedCases}、坏文件 ${skippedFiles}）。` +
        `建一个 evals/retrieval.yaml（写法照抄 shared-contracts retrieval-eval.ts 注释里的完整示例）再跑。`,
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
    hitsByQuery.set(evalCase.id, await searchClosure(projectId, evalCase.query, { k }, deps));
  }
  const summary = scoreEvalCases(cases, hitsByQuery, k);
  const perCase: RetrievalEvalCaseDetail[] = cases.map((evalCase, i) => {
    const score = summary.perCase[i]!;
    return {
      ...score,
      query: evalCase.query,
      ...(evalCase.note !== undefined ? { note: evalCase.note } : {}),
      topHits: (hitsByQuery.get(evalCase.id) ?? []).slice(0, topHitsShown).map(digest),
    };
  });

  console.log(
    `[retrieval-eval] ${cases.length} cases（${usedFiles.length} 个文件，跳过坏条目 ${skippedCases}、坏文件 ${skippedFiles}）：` +
      `recall@${k}=${(summary.recallAtK * 100).toFixed(1)}%, MRR=${summary.mrr.toFixed(3)}`,
  );
  for (const detail of perCase) {
    if (detail.hit) {
      console.log(
        `[retrieval-eval]   [hit] rank ${detail.firstRank} · ${detail.caseId}「${detail.query}」` +
          (detail.spanBonus === true ? '（段级区间加分）' : ''),
      );
    } else {
      const first = detail.topHits[0];
      const nearest =
        first === undefined ? '无任何结果' : `最近一条：${first.name}（${first.entryType}）`;
      console.log(`[retrieval-eval]   [miss] ${detail.caseId}「${detail.query}」→ ${nearest}`);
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
