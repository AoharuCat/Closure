import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DeepInquiryDetailResult } from '@closure/shared-contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { formatDeepInquiryReadOutput } from '../main/ipc/toolHandlers/deepInquiryReadFormatter';
import {
  createAntigravityAcpMcpHttp,
  formatAcpToolMetadataForModel,
} from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpMcpHttp';
import {
  ACP_MCP_TOTAL_TEXT_BUDGET_BYTES,
  buildBoundedAcpMcpToolContent,
} from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpMcpPayloadGuard';

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const d = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function buildHugeDetail(projectDir: string): DeepInquiryDetailResult {
  const narrativeChunks = Array.from(
    { length: 220 },
    (_, i) =>
      `第${i + 1}段：这是长篇深度推演故事圣经体正文段落，包含角色动机、世界规则与因果推进分析。${i === 40 ? '<!-- ADULT_ONLY -->隐藏成人段落哨兵_NARRATIVE<!-- /ADULT_ONLY -->' : ''}`,
  );
  const auditChunks = Array.from(
    { length: 90 },
    (_, i) =>
      `考据条目${i + 1}：严谨时间线与证据链核对记录。${i === 12 ? '<!-- ADULT_ONLY -->隐藏成人段落哨兵_AUDIT<!-- /ADULT_ONLY -->' : ''}`,
  );
  const candidates = Array.from({ length: 50 }, (_, i) => ({
    candidateId: `cand-${i + 1}`,
    title: `候选提案 ${i + 1}`,
    summary: `提案 ${i + 1} 的完整修改摘要，说明受影响章节与设定细节。${i === 25 ? '<!-- ADULT_ONLY -->隐藏成人段落哨兵_CAND<!-- /ADULT_ONLY -->' : ''}`,
    creativeField: 'outline_v2',
    targetKind: 'outline_v2',
    status: 'pending',
    selected: false,
  }));
  const contradictions = Array.from({ length: 10 }, (_, i) => ({
    contradictionId: `con-${i + 1}`,
    category: 'timeline',
    title: `矛盾张力条目 ${i + 1}`,
    recommendedDisposition: 'resolve_in_next_chapter',
  }));
  const options = Array.from({ length: 8 }, (_, i) => ({
    optionId: `opt-${i + 1}`,
    title: `分歧路线 ${i + 1}`,
    summary: `路线 ${i + 1} 的核心取舍与长线影响`,
    recommended: i === 0,
  }));

  const archiveDir = path.join(projectDir, 'research', 'huge-inquiry-slug');
  mkdirSync(archiveDir, { recursive: true });
  writeFileSync(path.join(archiveDir, 'REPORT.md'), '# 归档报告', 'utf8');

  return {
    ok: true,
    run: {
      runId: 'inq-huge-run-01',
      projectPath: projectDir,
      slug: 'huge-inquiry-slug',
      mode: 'research',
      title: '超大推演报告压力测试',
      rootQuestion: '如何收束多线伏笔',
      genrePreset: 'xianxia',
      scalePreset: 'standard',
      status: 'completed',
      currentPhase: 'completed',
      dualLoopRound: 2,
      activeSistersCount: 0,
      unreadResults: 0,
      pendingAuthorDecisionCount: 0,
      tokensSettled: 12000,
      unlimitedCeiling: false,
      leaseHealth: 'healthy',
      artifactDirRelPath: 'research/huge-inquiry-slug',
      createdAtMs: 1_700_000_000_000,
      updatedAtMs: 1_700_000_010_000,
    } as unknown as DeepInquiryDetailResult['run'],
    nodes: [
      {
        nodeId: 'node-alpha',
        runId: 'inq-huge-run-01',
        kind: 'plan',
        depth: 0,
        status: 'completed',
        title: '核心主线节点',
        question: '主线如何推进？',
        coveredByCardIds: ['card-alpha'],
        summaryExcerpt: '主线节点摘要',
        updatedAtMs: 1_700_000_005_000,
      },
      {
        nodeId: 'node-beta',
        runId: 'inq-huge-run-01',
        kind: 'fork_branch',
        depth: 1,
        status: 'completed',
        title: '支线伏笔节点',
        question: '支线如何回收？',
        coveredByCardIds: ['card-beta'],
        summaryExcerpt: '支线节点摘要',
        updatedAtMs: 1_700_000_006_000,
      },
    ] as DeepInquiryDetailResult['nodes'],
    edges: [],
    cards: [
      {
        cardId: 'card-alpha',
        runId: 'inq-huge-run-01',
        nodeId: 'node-alpha',
        sisterId: 'sister-1',
        sisterPersona: '剧情架构师',
        question: '主线如何推进？',
        status: 'completed',
        sealedBodyMarkdown:
          '主线实证正文<!-- ADULT_ONLY -->隐藏成人段落哨兵_BRANCH<!-- /ADULT_ONLY -->保留公开句。',
        updatedAtMs: 1_700_000_005_000,
      },
      {
        cardId: 'card-beta',
        runId: 'inq-huge-run-01',
        nodeId: 'node-beta',
        sisterId: 'sister-2',
        sisterPersona: '世界观考据',
        question: '支线如何回收？',
        status: 'completed',
        sealedBodyMarkdown: '支线专属实证结论。',
        updatedAtMs: 1_700_000_006_000,
      },
    ] as DeepInquiryDetailResult['cards'],
    contradictions: contradictions as unknown as DeepInquiryDetailResult['contradictions'],
    divergenceOptions: options as unknown as DeepInquiryDetailResult['divergenceOptions'],
    consultations: [],
    steerReceipts: [],
    sources: [],
    narrativeReportMarkdown: narrativeChunks.join('\n'),
    auditReportMarkdown: auditChunks.join('\n'),
    applyPlanCandidateCount: candidates.length,
    applyPlanCandidates: candidates as unknown as DeepInquiryDetailResult['applyPlanCandidates'],
  };
}

describe('Screenshot Issue 2: ACP MCP output capping & deep_inquiry_read pagination', () => {
  it('bounds a 40KB+ CJK tool reply safely under 16,000 UTF-8 bytes over live ACP MCP HTTP with continuation guidance', async () => {
    const hugeCjk = `${'这是一段很长的中文深度推演输出内容用于模拟超长工具返回。'.repeat(550)}\n尾行标记`;
    expect(Buffer.byteLength(hugeCjk, 'utf8')).toBeGreaterThan(40_000);
    const largeMeta = {
      ok: true,
      inquiryRunId: 'inq-huge-run-01',
      section: 'narrative',
      blob: 'x'.repeat(6000),
    };

    const directBlocks = buildBoundedAcpMcpToolContent(
      'deep_inquiry_read',
      hugeCjk,
      formatAcpToolMetadataForModel(largeMeta),
      largeMeta,
    );
    const directBytes = directBlocks.reduce((sum, b) => sum + Buffer.byteLength(b.text, 'utf8'), 0);
    expect(directBytes).toBeLessThanOrEqual(ACP_MCP_TOTAL_TEXT_BUDGET_BYTES);
    expect(directBytes).toBeLessThan(16_000);
    expect(directBlocks[0]!.text).toContain('ACP MCP 响应超长已安全截断');
    expect(directBlocks[0]!.text).toContain('offsetChar=');
    expect(directBlocks[0]!.text).toContain('切勿猜测 .closure/');

    // End-to-end over real createAntigravityAcpMcpHttp server
    const token = 'test-token-acp-cap';
    const srv = await createAntigravityAcpMcpHttp({
      token,
      tools: [
        {
          name: 'deep_inquiry_read',
          description: 'Read deep inquiry',
          inputSchema: { type: 'object', properties: { runId: { type: 'string' } } },
        },
      ],
      assertCurrent: async () => undefined,
      dispatch: async () => ({
        ok: true,
        output: hugeCjk,
        metadata: largeMeta,
      }),
      onError: (err) => {
        throw err;
      },
    });
    try {
      const res = await fetch(srv.serverUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'deep_inquiry_read', arguments: { runId: 'inq-huge-run-01' } },
        }),
      });
      expect(res.status).toBe(200);
      const bodyText = await res.text();
      const jsonLine = bodyText.startsWith('{')
        ? bodyText
        : (bodyText
            .split('\n')
            .find((l) => l.startsWith('data:'))
            ?.slice(5)
            .trim() ?? bodyText);
      const rpc = JSON.parse(jsonLine) as {
        result: { content: Array<{ type: string; text: string }> };
      };
      const totalWireTextBytes = rpc.result.content.reduce(
        (sum, item) => sum + Buffer.byteLength(item.text, 'utf8'),
        0,
      );
      expect(totalWireTextBytes).toBeLessThan(16_000);
      expect(rpc.result.content[0]!.text).toContain('offsetChar=');
    } finally {
      await srv.close();
    }
  });

  it('keeps default deep_inquiry_read summary compact (<9.5KB UTF-8), paginates all sections cleanly, and enforces dual-track redaction across sections', () => {
    const projectDir = makeTmp('closure-di-read-');
    const detail = buildHugeDetail(projectDir);
    const noopConflict = () => '';

    // 1. Default summary on huge 200KB-scale fixture stays strictly under 9,500 UTF-8 bytes
    const summary = formatDeepInquiryReadOutput({
      projectDir,
      detail,
      includeApplyPlanCandidates: true,
      allowAdult: false,
      formatConflictLine: noopConflict,
    });
    expect(Buffer.byteLength(summary.output, 'utf8')).toBeLessThanOrEqual(9_500);
    expect(summary.paginationMeta.section).toBe('summary');
    expect(summary.output).toContain('research/huge-inquiry-slug/REPORT.md');
    expect(summary.output).toContain('section');
    expect(summary.output).toContain('cand-1');
    expect(summary.output).not.toContain('隐藏成人段落哨兵');

    // 2. Paginate narrative, audit, and candidates to completion with zero adult leaks
    for (const section of ['narrative', 'audit', 'candidates'] as const) {
      let offset = 0;
      let pages = 0;
      let collected = '';
      while (pages < 40) {
        const page = formatDeepInquiryReadOutput({
          projectDir,
          detail,
          includeApplyPlanCandidates: true,
          allowAdult: false,
          section,
          offsetChar: offset,
          maxChars: 1200,
          formatConflictLine: noopConflict,
        });
        expect(Buffer.byteLength(page.output, 'utf8')).toBeLessThan(12_000);
        expect(page.output).not.toContain('隐藏成人段落哨兵');
        expect(page.paginationMeta.section).toBe(section);
        expect(page.paginationMeta.offsetChar).toBe(offset);
        collected += page.output;
        pages += 1;
        if (!page.paginationMeta.hasMore) break;
        expect(page.paginationMeta.nextOffsetChar).toBeGreaterThan(offset);
        offset = page.paginationMeta.nextOffsetChar!;
      }
      expect(pages).toBeGreaterThan(1);
      if (section === 'narrative') expect(collected).toContain('第220段');
      if (section === 'audit') expect(collected).toContain('考据条目90');
      if (section === 'candidates') expect(collected).toContain('cand-50');
    }

    // 3. Branch section respects branchId filter & strips adult blocks under !allowAdult while keeping them under allowAdult
    const branchPub = formatDeepInquiryReadOutput({
      projectDir,
      detail,
      includeApplyPlanCandidates: true,
      allowAdult: false,
      section: 'branch',
      branchId: 'card-alpha',
      formatConflictLine: noopConflict,
    });
    expect(branchPub.output).toContain('主线实证正文');
    expect(branchPub.output).toContain('保留公开句');
    expect(branchPub.output).not.toContain('隐藏成人段落哨兵_BRANCH');
    expect(branchPub.output).not.toContain('支线专属实证结论');

    const branchAdult = formatDeepInquiryReadOutput({
      projectDir,
      detail,
      includeApplyPlanCandidates: true,
      allowAdult: true,
      section: 'branch',
      branchId: 'card-alpha',
      formatConflictLine: noopConflict,
    });
    expect(branchAdult.output).toContain('隐藏成人段落哨兵_BRANCH');
  });
});
