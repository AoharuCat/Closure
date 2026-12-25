import { describe, expect, it } from 'vitest';
import { queryAppHelp } from '../main/help/appHelp';
import { queryAppHelpHandler } from '../main/ipc/toolHandlers/appHelpHandlers';

// Load the real shared-cleanup module during collection without opening a database.
await import('@closure/storage-engine/db');

describe('bundled application help', () => {
  it('reads the actual bilingual UI guide and returns version, provenance and a real settings route', () => {
    const result = queryAppHelp({ sectionId: 'resources', query: 'MinerU', limit: 8 });
    expect(result.entries.length).toBeGreaterThan(0);
    expect(new Set(result.entries.map((row) => row.locale))).toEqual(new Set(['en-US', 'zh-CN']));
    for (const row of result.entries) {
      expect(row).toMatchObject({
        appVersion: '0.5.0',
        contentVersion: '2026-11-06.1',
        route: 'settings:research:doc-parser',
      });
      expect(row.provenance.source).toContain(`/i18n/${row.locale}/guide.yaml`);
    }
  });
  it('runs the readonly handler without project data and does not invent help for unmatched queries', async () => {
    const result = await queryAppHelpHandler({
      params: { query: 'no-such-feature-123' },
      projectDir: '',
      sessionId: '',
      abort: new AbortController().signal,
    });
    expect(JSON.parse(result.output)).toEqual({
      kind: 'application-help',
      entries: [],
      hasMore: false,
    });
    expect(result.metadata).toBeUndefined();
    expect(result.effectEvidence).toBeUndefined();
  });
  it('rejects attempts to provide a project path or execute a help route', async () => {
    await expect(
      queryAppHelpHandler({
        params: { projectPath: 'private', execute: true },
        projectDir: '',
        sessionId: '',
        abort: new AbortController().signal,
      }),
    ).rejects.toThrow();
  });
});
