import { describe, expect, it } from 'vitest';
import {
  DEEP_READING_CHANNELS,
  DEEP_READING_DOC_SOURCES,
  DEEP_READING_TOOL_IDS,
  SHADOW_BRANCH_FORBIDDEN_TOOLS,
  deepInquiryProposalPayloadSchema,
  deepReadingDocCandidateSchema,
  deepReadingListDocsInputSchema,
  deepReadingListDocsResultSchema,
  deepReadingReadToolInputSchema,
  deepReadingSessionSummarySchema,
  deepReadingStartInputSchema,
  deepReadingStartToolInputSchema,
  deepReadingSyncToChatInputSchema,
  deepReadingSyncToChatResultSchema,
  desktopIpcSchema,
} from '../src';

describe('Deep Reading Chat-First shared contracts', () => {
  it('validates DEEP_READING_CHANNELS, tool IDs, shadow branch guards, sourceSessionId, and proposal docIds', () => {
    expect(DEEP_READING_CHANNELS).toEqual({
      listReadingDocs: 'deep-inquiry:list-reading-docs',
      syncReadingTurnToChat: 'deep-inquiry:sync-reading-turn-to-chat',
    });
    for (const channel of Object.values(DEEP_READING_CHANNELS)) {
      expect(desktopIpcSchema.safeParse({ channel }).success).toBe(true);
    }
    expect(DEEP_READING_TOOL_IDS).toEqual(['deep_reading_start', 'deep_reading_read']);
    for (const toolId of DEEP_READING_TOOL_IDS) {
      expect((SHADOW_BRANCH_FORBIDDEN_TOOLS as readonly string[]).includes(toolId)).toBe(true);
    }

    expect(
      deepReadingStartInputSchema.parse({
        projectPath: 'c:/projects/novel',
        docIds: ['inbox:brief'],
        sourceSessionId: 'leader-session-01',
      }).sourceSessionId,
    ).toBe('leader-session-01');

    expect(
      deepReadingSessionSummarySchema.parse({
        sessionId: 'read-1',
        projectPath: 'c:/projects/novel',
        slug: '20261227-read',
        title: '共读《brief.pdf》',
        docIds: ['inbox:brief'],
        status: 'active',
        turnCount: 1,
        artifactDirRelPath: 'reading/20261227-read',
        sourceSessionId: 'leader-session-01',
        createdAtMs: 1000,
        updatedAtMs: 2000,
      }).sourceSessionId,
    ).toBe('leader-session-01');

    const proposalWithDocs = deepInquiryProposalPayloadSchema.parse({
      proposalId: 'prop-read-1',
      title: '共读《北境考据.pdf》',
      reasonSummary: '文档较长，适合逐页核验引文与拆解要点',
      rootQuestion: '提炼北境盐政制度与主角线索关联',
      scenarioId: 'deep-read',
      genrePreset: 'auto',
      estimatedMinutes: 3,
      suggestedSisters: 1,
      docIds: ['inbox/北境考据.pdf', 'mat:salt-law'],
    });
    expect(proposalWithDocs.docIds).toEqual(['inbox/北境考据.pdf', 'mat:salt-law']);
    expect(
      deepInquiryProposalPayloadSchema.safeParse({
        ...proposalWithDocs,
        docIds: Array.from({ length: 13 }, (_, i) => `doc-${i}`),
      }).success,
    ).toBe(false);
  });

  it('validates listReadingDocs, syncReadingTurnToChat, and deep_reading_{start,read} tool schemas', () => {
    expect(DEEP_READING_DOC_SOURCES).toEqual([
      'project_material',
      'global_material',
      'inbox',
      'research',
      'reference',
      'mineru',
    ]);
    expect(deepReadingListDocsInputSchema.parse({ projectPath: 'c:/p' }).projectPath).toBe('c:/p');
    const candidate = deepReadingDocCandidateSchema.parse({
      docId: 'inbox:brief',
      title: 'brief.pdf',
      relPath: 'inbox/brief.md',
      source: 'inbox',
      pageCount: 12,
      hasPhysicalPages: true,
      updatedAtMs: 1700000000000,
    });
    expect(
      deepReadingListDocsResultSchema.parse({ ok: true, docs: [candidate] }).docs,
    ).toHaveLength(1);

    expect(
      deepReadingSyncToChatInputSchema.parse({
        projectPath: 'c:/p',
        sessionId: 'read-1',
        turnId: 'rturn-1',
        sourceSessionId: 'leader-1',
      }).turnId,
    ).toBe('rturn-1');
    expect(
      deepReadingSyncToChatResultSchema.parse({
        ok: true,
        notified: true,
        targetSessionId: 'leader-1',
      }).notified,
    ).toBe(true);

    expect(
      deepReadingStartToolInputSchema.parse({
        docIds: ['inbox/report.pdf'],
        initialAction: 'overview',
      }).docIds,
    ).toEqual(['inbox/report.pdf']);
    expect(deepReadingStartToolInputSchema.safeParse({ docIds: [] }).success).toBe(false);
    expect(
      deepReadingStartToolInputSchema.safeParse({
        docIds: Array.from({ length: 9 }, (_, i) => `d${i}`),
      }).success,
    ).toBe(false);

    expect(
      deepReadingReadToolInputSchema.parse({
        sessionId: 'read-1',
        turnId: 'rturn-1',
        offsetChar: 0,
        maxChars: 3200,
      }).maxChars,
    ).toBe(3200);
    expect(deepReadingReadToolInputSchema.parse({})).toEqual({});
    expect(
      deepReadingReadToolInputSchema.safeParse({ sessionId: 'read-1', maxChars: 100 }).success,
    ).toBe(false);
  });
});
