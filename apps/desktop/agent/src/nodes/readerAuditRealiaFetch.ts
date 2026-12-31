import { logger } from '../logger';
import { registry } from '../tool/registry';
import type { NativeTurnReference } from '../types';

const REALIA_CHUNK_MAX_CHARS = 1_200;
const REALIA_CHUNK_STEP_CHARS = 1_000;
const REALIA_MAX_WINDOWS = 6;
const REALIA_FETCH_TIMEOUT_MS = 10_000;
const REALIA_REFS_MAX_CHARS = 12_000;
const REALIA_FETCH_K = 8;
const REALIA_FETCH_CONCURRENCY = 2;

function buildRealiaSlidingWindows(draftText: string): string[] {
  if (draftText.trim().length === 0) return [];
  if (draftText.length <= REALIA_CHUNK_MAX_CHARS) return [draftText];
  const allSlices: string[] = [];
  for (let start = 0; start < draftText.length; start += REALIA_CHUNK_STEP_CHARS) {
    const slice = draftText.slice(start, start + REALIA_CHUNK_MAX_CHARS);
    if (slice.trim().length > 0) allSlices.push(slice);
    if (start + REALIA_CHUNK_MAX_CHARS >= draftText.length) break;
  }
  if (allSlices.length <= REALIA_MAX_WINDOWS) return allSlices;
  const sampled: string[] = [];
  const usedIdx = new Set<number>();
  for (let i = 0; i < REALIA_MAX_WINDOWS; i++) {
    const idx = Math.round((i * (allSlices.length - 1)) / (REALIA_MAX_WINDOWS - 1));
    if (!usedIdx.has(idx)) {
      usedIdx.add(idx);
      sampled.push(allSlices[idx]!);
    }
  }
  return sampled;
}

interface RealiaMergedEntry {
  key: string;
  score: number;
  text: string;
}

function mergeRealiaWindowResults(
  windowResults: Array<{ output: string; metadata?: Record<string, unknown> }>,
): string {
  const entries = new Map<string, RealiaMergedEntry>();
  for (const res of windowResults) {
    const hits = Array.isArray(res.metadata?.hits)
      ? (res.metadata!.hits as Array<Record<string, unknown>>)
      : undefined;
    if (hits && hits.length > 0) {
      const sections = res.output
        .split(/(?=^##\s)/m)
        .map((s) => s.trim())
        .filter((s) => s.startsWith('## '));
      for (let i = 0; i < hits.length; i++) {
        const hit = hits[i]!;
        const rawKey = hit.docId ?? hit.craftId ?? hit.id ?? hit.title ?? sections[i] ?? `hit-${i}`;
        const key = String(rawKey);
        const score = typeof hit.score === 'number' && Number.isFinite(hit.score) ? hit.score : 0;
        const text =
          sections[i] ??
          (typeof hit.snippet === 'string'
            ? hit.snippet
            : typeof hit.title === 'string'
              ? `## ${hit.title}`
              : res.output.trim());
        if (!text) continue;
        const prev = entries.get(key);
        if (!prev || score > prev.score) {
          entries.set(key, { key, score, text });
        }
      }
    } else {
      const sections = res.output
        .split(/(?=^##\s)/m)
        .map((s) => s.trim())
        .filter(Boolean);
      const blocks = sections.length > 0 ? sections : [res.output.trim()];
      for (const block of blocks) {
        if (!block) continue;
        const firstLine = block.split('\n')[0]?.trim() || block.slice(0, 80);
        if (!entries.has(firstLine)) {
          entries.set(firstLine, { key: firstLine, score: 0, text: block });
        }
      }
    }
  }
  if (entries.size === 0) return '';
  const merged = [...entries.values()]
    .sort((a, b) => b.score - a.score)
    .map((e) => e.text)
    .join('\n\n');
  if (merged.length > REALIA_REFS_MAX_CHARS) {
    return `${merged.slice(0, REALIA_REFS_MAX_CHARS)}\n（对照材料超长已截断）`;
  }
  return merged;
}

export async function fetchRealiaRefsForAudit(
  projectPath: string,
  draftText: string,
  nodeId: string,
  options?: {
    signal?: AbortSignal;
    nativeTurnReference?: NativeTurnReference;
    sessionId?: string;
    timeoutMs?: number;
  },
): Promise<string> {
  const windows = buildRealiaSlidingWindows(draftText);
  if (windows.length === 0) return '';
  const tool = registry.get('query_craft');
  if (!tool) {
    logger.warn(
      { nodeId },
      'reader-audit: query_craft not registered → realiaRefs degrade to empty（authenticity 无对照材料，按内知识判）',
    );
    return '';
  }
  const timeoutMs = Math.max(10, options?.timeoutMs ?? REALIA_FETCH_TIMEOUT_MS);
  try {
    const resultsByIndex: Array<
      { output: string; metadata?: Record<string, unknown> } | undefined
    > = new Array(windows.length);
    const deadlineMs = Date.now() + timeoutMs;
    let nextIdx = 0;
    let timedOutCount = 0;
    const concurrency = Math.min(REALIA_FETCH_CONCURRENCY, windows.length);
    const runWorker = async (): Promise<void> => {
      while (true) {
        if (options?.signal?.aborted) break;
        const remainingMs = deadlineMs - Date.now();
        if (remainingMs <= 0) {
          timedOutCount += Math.max(0, windows.length - nextIdx);
          nextIdx = windows.length;
          break;
        }
        const idx = nextIdx++;
        if (idx >= windows.length) return;
        const windowController = new AbortController();
        const onParentAbort = () => windowController.abort(options?.signal?.reason);
        if (options?.signal) {
          if (options.signal.aborted) windowController.abort(options.signal.reason);
          else options.signal.addEventListener('abort', onParentAbort, { once: true });
        }
        const windowTimedOut = Symbol('query-craft-window-timeout');
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeoutPromise = new Promise<typeof windowTimedOut>((resolve) => {
          timer = setTimeout(() => {
            windowController.abort();
            resolve(windowTimedOut);
          }, remainingMs);
        });
        const queryPromise = tool.execute(
          { query: windows[idx]!, k: REALIA_FETCH_K },
          {
            projectPath,
            sessionId: options?.sessionId ?? '',
            abort: windowController.signal,
            ...(options?.nativeTurnReference
              ? { nativeTurnReference: options.nativeTurnReference }
              : {}),
          },
        );
        void queryPromise.catch(() => undefined);
        const raced = await Promise.race([
          queryPromise.then(
            (value) => ({ ok: true as const, value }),
            (err) => ({ ok: false as const, err }),
          ),
          timeoutPromise,
        ]).finally(() => {
          if (timer !== undefined) clearTimeout(timer);
          options?.signal?.removeEventListener('abort', onParentAbort);
        });
        if (raced === windowTimedOut) {
          timedOutCount += 1;
          continue;
        }
        if (!raced.ok) {
          if (!windowController.signal.aborted && !options?.signal?.aborted) {
            logger.warn(
              {
                nodeId,
                projectPath,
                windowIndex: idx,
                err: raced.err instanceof Error ? raced.err.message : String(raced.err),
              },
              'reader-audit: query_craft threw for window → skipping errored window',
            );
          }
          continue;
        }
        const result = raced.value as { output?: unknown; metadata?: unknown };
        const meta = result.metadata as
          | { count?: unknown; error?: unknown; hits?: unknown }
          | undefined;
        if (meta && typeof meta.error === 'string') {
          logger.warn(
            { nodeId, projectPath, err: meta.error },
            'reader-audit: query_craft handler failed for window → skipping errored window',
          );
          continue;
        }
        if (typeof meta?.count !== 'number' || meta.count <= 0) continue;
        if (typeof result.output !== 'string' || result.output.trim().length === 0) {
          logger.warn(
            { nodeId, projectPath },
            'reader-audit: query_craft output malformed (non-string/blank despite count>0) → realiaRefs degrade to empty',
          );
          continue;
        }
        resultsByIndex[idx] = { output: result.output, metadata: meta as Record<string, unknown> };
      }
    };
    await Promise.all(Array.from({ length: concurrency }, () => runWorker()));
    const validResults = resultsByIndex.filter(
      (entry): entry is { output: string; metadata?: Record<string, unknown> } =>
        entry !== undefined,
    );
    if (timedOutCount > 0) {
      logger.warn(
        {
          nodeId,
          projectPath,
          timeoutMs,
          completedWindows: validResults.length,
          totalWindows: windows.length,
        },
        validResults.length > 0
          ? 'reader-audit: query_craft 部分窗口超时 → 保留已完成窗口命中'
          : 'reader-audit: query_craft 索引超时 → realiaRefs degrade to empty（悬挂 IPC 不卡死链节点）',
      );
    }
    return mergeRealiaWindowResults(validResults);
  } catch (err) {
    logger.warn(
      { nodeId, projectPath, err: err instanceof Error ? err.message : String(err) },
      'reader-audit: query_craft threw → realiaRefs degrade to empty',
    );
    return '';
  }
}
