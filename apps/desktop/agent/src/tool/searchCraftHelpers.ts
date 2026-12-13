import { readFile } from 'node:fs/promises';
import path from 'node:path';
import * as yaml from 'yaml';
import type { ToolResult } from '../types';

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export async function readPinnedCraftGuideIdsFromProject(
  projectPath: string | undefined,
): Promise<string[]> {
  if (!projectPath || !projectPath.trim()) return [];
  try {
    const raw = await readFile(path.join(projectPath, 'project.yaml'), 'utf-8');
    const parsed = asPlainObject(yaml.parse(raw.replace(/^\uFEFF/, '')));
    const prefs = asPlainObject(parsed?.creative_preferences);
    const rawIds = prefs?.pinnedCraftGuideIds;
    if (!Array.isArray(rawIds)) return [];
    return Array.from(
      new Set(
        rawIds
          .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
          .map((v) => v.trim()),
      ),
    ).slice(0, 12);
  } catch {
    return [];
  }
}

function matchesPinnedCraftId(
  pinnedNormSet: ReadonlySet<string>,
  candidates: readonly (string | undefined)[],
): boolean {
  for (const raw of candidates) {
    if (!raw || !raw.trim()) continue;
    const norm = raw.trim().toLowerCase().replace(/\.md$/i, '');
    if (pinnedNormSet.has(norm)) return true;
    const tail = norm.split('/').pop();
    if (tail && pinnedNormSet.has(tail)) return true;
  }
  return false;
}

export function applyPinnedCraftGuideBoost(
  result: ToolResult,
  pinnedIds: readonly string[],
  mode: 'craft' | 'catalog',
): ToolResult {
  if (pinnedIds.length === 0 || result.metadata?.ok === false) return result;
  const pinnedNormSet = new Set(
    pinnedIds.map((id) => id.trim().toLowerCase().replace(/\.md$/i, '')).filter(Boolean),
  );
  if (pinnedNormSet.size === 0) return result;

  if (mode === 'catalog') {
    const metaDocs = Array.isArray(result.metadata?.docs)
      ? (result.metadata.docs as Array<Record<string, unknown>>)
      : undefined;
    let reorderedDocs = metaDocs;
    let boostedCount = 0;
    if (metaDocs && metaDocs.length > 0) {
      const pinnedDocs: Array<Record<string, unknown>> = [];
      const otherDocs: Array<Record<string, unknown>> = [];
      for (const d of metaDocs) {
        const matched = matchesPinnedCraftId(pinnedNormSet, [
          typeof d.docId === 'string' ? d.docId : undefined,
          typeof d.slug === 'string' ? d.slug : undefined,
        ]);
        if (matched) {
          pinnedDocs.push({ ...d, pinned: true });
          boostedCount += 1;
        } else {
          otherDocs.push(d);
        }
      }
      reorderedDocs = [...pinnedDocs, ...otherDocs];
    }

    const lines = result.output.split('\n');
    const firstBulletIdx = lines.findIndex((l) => /^\s*-\s+/.test(l));
    let nextOutput = result.output;
    if (firstBulletIdx >= 0) {
      let lastBulletIdx = firstBulletIdx;
      while (lastBulletIdx + 1 < lines.length && /^\s*-\s+/.test(lines[lastBulletIdx + 1]!)) {
        lastBulletIdx += 1;
      }
      const bulletLines = lines.slice(firstBulletIdx, lastBulletIdx + 1);
      const pinnedLines: string[] = [];
      const otherLines: string[] = [];
      for (const line of bulletLines) {
        const backticks = Array.from(line.matchAll(/`([^`]+)`/g)).map((m) => m[1]);
        const lineLower = line.toLowerCase();
        const isHit =
          matchesPinnedCraftId(pinnedNormSet, backticks) ||
          [...pinnedNormSet].some((pid) => lineLower.includes(pid));
        if (isHit) {
          const tagged = line.includes('[已钉选]')
            ? line
            : line.replace(/^(\s*-\s+)/, '$1[已钉选] ');
          pinnedLines.push(tagged);
        } else {
          otherLines.push(line);
        }
      }
      if (pinnedLines.length > 0) {
        boostedCount = Math.max(boostedCount, pinnedLines.length);
        nextOutput = [
          ...lines.slice(0, firstBulletIdx),
          ...pinnedLines,
          ...otherLines,
          ...lines.slice(lastBulletIdx + 1),
        ].join('\n');
      }
    }
    if (boostedCount === 0) {
      const note = `> [已钉选] 本项目优先手艺指南：${pinnedIds.map((id) => `\`${id}\``).join('、')}`;
      nextOutput = `${note}\n\n${nextOutput}`;
    }
    return {
      ...result,
      output: nextOutput,
      metadata: {
        ...result.metadata,
        ...(reorderedDocs ? { docs: reorderedDocs } : {}),
        pinnedCraftGuideIds: [...pinnedIds],
        pinnedBoostCount: boostedCount,
      },
    };
  }

  // mode === 'craft'
  const metaHits = Array.isArray(result.metadata?.hits)
    ? (result.metadata.hits as Array<Record<string, unknown>>)
    : undefined;
  let reorderedHits = metaHits;
  let boostedCount = 0;
  const pinnedHitIndices = new Set<number>();
  if (metaHits && metaHits.length > 0) {
    const pinnedHits: Array<Record<string, unknown>> = [];
    const otherHits: Array<Record<string, unknown>> = [];
    metaHits.forEach((h, idx) => {
      const matched = matchesPinnedCraftId(pinnedNormSet, [
        typeof h.craftId === 'string' ? h.craftId : undefined,
        typeof h.docId === 'string' ? h.docId : undefined,
        typeof h.slug === 'string' ? h.slug : undefined,
        typeof h.name === 'string' ? h.name : undefined,
        typeof h.title === 'string' ? h.title : undefined,
      ]);
      if (matched) {
        pinnedHitIndices.add(idx);
        pinnedHits.push({ ...h, pinned: true });
        boostedCount += 1;
      } else {
        otherHits.push(h);
      }
    });
    reorderedHits = [...pinnedHits, ...otherHits];
  }

  const rawOutput = result.output.trim();
  const hasHeadingBlocks = /^###\s/m.test(rawOutput);
  const blocks = rawOutput && hasHeadingBlocks ? rawOutput.split(/\n\n(?=###\s)/) : [];
  let nextOutput = result.output;
  if (blocks.length > 0) {
    const pinnedBlocks: string[] = [];
    const otherBlocks: string[] = [];
    blocks.forEach((block, idx) => {
      const lower = block.toLowerCase();
      const matched =
        (metaHits && blocks.length === metaHits.length && pinnedHitIndices.has(idx)) ||
        [...pinnedNormSet].some((pid) => lower.includes(pid));
      if (matched) {
        const tagged = block.includes('[已钉选]')
          ? block
          : block.startsWith('### ')
            ? block.replace(/^###\s+/, '### [已钉选] ')
            : `[已钉选] ${block}`;
        pinnedBlocks.push(tagged);
      } else {
        otherBlocks.push(block);
      }
    });
    if (pinnedBlocks.length > 0) {
      boostedCount = Math.max(boostedCount, pinnedBlocks.length);
      nextOutput = [...pinnedBlocks, ...otherBlocks].join('\n\n');
    }
  } else if (rawOutput) {
    const lines = result.output.split('\n');
    const listItemRe = /^(\s*(?:\d+\.\s+|-\s+))/;
    const firstItemIdx = lines.findIndex((l) => listItemRe.test(l));
    if (firstItemIdx >= 0) {
      let lastItemIdx = firstItemIdx;
      while (lastItemIdx + 1 < lines.length && listItemRe.test(lines[lastItemIdx + 1]!)) {
        lastItemIdx += 1;
      }
      const itemLines = lines.slice(firstItemIdx, lastItemIdx + 1);
      const pinnedLines: string[] = [];
      const otherLines: string[] = [];
      itemLines.forEach((line, idx) => {
        const lower = line.toLowerCase();
        const matched =
          (metaHits && itemLines.length === metaHits.length && pinnedHitIndices.has(idx)) ||
          [...pinnedNormSet].some((pid) => lower.includes(pid));
        if (matched) {
          const tagged = line.includes('[已钉选]') ? line : line.replace(listItemRe, '$1[已钉选] ');
          pinnedLines.push(tagged);
        } else {
          otherLines.push(line);
        }
      });
      if (pinnedLines.length > 0) {
        boostedCount = Math.max(boostedCount, pinnedLines.length);
        nextOutput = [
          ...lines.slice(0, firstItemIdx),
          ...pinnedLines,
          ...otherLines,
          ...lines.slice(lastItemIdx + 1),
        ].join('\n');
      }
    }
  }
  if (boostedCount === 0 && rawOutput) {
    const note = `> [已钉选] 本项目优先手艺指南：${pinnedIds.map((id) => `\`${id}\``).join('、')}（可用 \`search_craft(mode="read")\` 直读全文）`;
    nextOutput = `${note}\n\n${nextOutput}`;
  }
  return {
    ...result,
    output: nextOutput,
    metadata: {
      ...result.metadata,
      ...(reorderedHits ? { hits: reorderedHits } : {}),
      pinnedCraftGuideIds: [...pinnedIds],
      pinnedBoostCount: boostedCount,
    },
  };
}
