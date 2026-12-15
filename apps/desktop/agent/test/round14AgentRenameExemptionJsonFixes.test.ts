import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  executeEntityRename,
  previewEntityRename,
  undoEntityRename,
} from '../src/runtime/entityRenameEngine';
import { enforceToolPairIntegrity, extractExemptMessages } from '../src/context/exemption';
import { compactWithSummarization } from '../src/context/summarizer';
import { compactConversationHardCut } from '../src/context/contextManager';
import { extractJson } from '../src/nodes/extract-json';
import type { SessionMessage } from '../src/types';
import { rmBestEffort } from './rmBestEffort';

describe('Round 14 · P1 entityRenameEngine protects YAML frontmatter in chapters/**/*.md', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmBestEffort(tempDirs.pop()!);
    }
  });

  it('preserves chapter YAML frontmatter verbatim (including keys/status/rating_scope/title) even when renaming to YAML-special characters and reports accurate file line numbers', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'closure-r14-rename-'));
    tempDirs.push(dir);
    mkdirSync(path.join(dir, 'chapters'), { recursive: true });

    writeFileSync(
      path.join(dir, 'project.yaml'),
      [
        'meta:',
        '  version: 1',
        'asset_cards:',
        '  - id: char-lin',
        '    type: character',
        '    name: 林',
        '  - id: char-peer',
        '    type: character',
        '    name: 沈渊',
        '    aliases:',
        '      - 林师兄',
      ].join('\n'),
      'utf8',
    );

    const chapterOriginal = [
      '---',
      'order: 1',
      'title: 林的初遇',
      'status: draft',
      'content_rating: all_ages',
      'rating_scope: adult_only',
      'owner_id: 林',
      '---',
      '# 第一章 林',
      '林推开木门，看见林师兄站在阶前。',
      '林没有回头。',
    ].join('\n');
    writeFileSync(path.join(dir, 'chapters', 'ch-0001.md'), chapterOriginal, 'utf8');

    const frontmatterOnlyChapter = [
      '---',
      'order: 2',
      'title: 林的背影',
      'status: draft',
      '---',
      '# 第二章',
      '街巷空无一人，只有林师兄经过。',
    ].join('\n');
    writeFileSync(path.join(dir, 'chapters', 'ch-0002.md'), frontmatterOnlyChapter, 'utf8');

    // Rename to a string containing YAML-hostile characters (`:` and `#`) to prove frontmatter cannot be corrupted
    const newName = '陆: 沉#1';
    const preview = await previewEntityRename({
      projectPath: dir,
      target: { entityId: 'char-lin' },
      requestedName: newName,
      allowAdult: true,
    });

    expect(preview.blockers).toEqual([]);
    // Only ch-0001.md body has 3 unprotected occurrences; ch-0002.md only has frontmatter + protected alias 林师兄
    expect(preview.chapterReplacementCount).toBe(3);
    expect(preview.chapterMatches).toHaveLength(1);
    expect(preview.chapterMatches[0]?.filePath).toBe('chapters/ch-0001.md');
    // Frontmatter occupies lines 1..8, so body lines are 9, 10, 11!
    expect(preview.chapterMatches[0]?.locations.map((loc) => loc.line)).toEqual([9, 10, 11]);

    const execRes = await executeEntityRename({
      projectPath: dir,
      target: { entityId: 'char-lin' },
      newName,
      expectedBaselineHash: preview.baselineHash,
      permissionMode: 'execution',
      allowAdult: true,
    });
    expect(execRes.ok).toBe(true);
    expect(execRes.chapterReplacements).toBe(3);

    const updatedCh1 = readFileSync(path.join(dir, 'chapters', 'ch-0001.md'), 'utf8');
    const expectedFrontmatter = [
      '---',
      'order: 1',
      'title: 林的初遇',
      'status: draft',
      'content_rating: all_ages',
      'rating_scope: adult_only',
      'owner_id: 林',
      '---',
    ].join('\n');
    expect(updatedCh1.startsWith(`${expectedFrontmatter}\n`)).toBe(true);
    expect(updatedCh1).toContain(
      `# 第一章 ${newName}\n${newName}推开木门，看见林师兄站在阶前。\n${newName}没有回头。`,
    );
    // ch-0002.md untouched
    expect(readFileSync(path.join(dir, 'chapters', 'ch-0002.md'), 'utf8')).toBe(
      frontmatterOnlyChapter,
    );

    // Undo cleanly restores original chapter
    const undoRes = await undoEntityRename({
      patch: execRes.undoPatch,
      permissionMode: 'execution',
    });
    expect(undoRes.ok).toBe(true);
    expect(readFileSync(path.join(dir, 'chapters', 'ch-0001.md'), 'utf8')).toBe(chapterOriginal);
  });

  it('never mutates YAML metadata keywords like status: draft when an ASCII entity matches a frontmatter value', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'closure-r14-ascii-fm-'));
    tempDirs.push(dir);
    mkdirSync(path.join(dir, 'chapters'), { recursive: true });

    writeFileSync(
      path.join(dir, 'project.yaml'),
      ['asset_cards:', '  - id: prop-draft', '    type: prop', '    name: draft'].join('\n'),
      'utf8',
    );
    writeFileSync(
      path.join(dir, 'chapters', 'ch-0001.md'),
      '---\norder: 1\nstatus: draft\n---\nHe picked up the draft from the desk.\n',
      'utf8',
    );

    const preview = await previewEntityRename({
      projectPath: dir,
      target: { entityId: 'prop-draft' },
      requestedName: 'scroll',
    });
    expect(preview.chapterReplacementCount).toBe(1);
    const execRes = await executeEntityRename({
      projectPath: dir,
      target: { entityId: 'prop-draft' },
      newName: 'scroll',
      expectedBaselineHash: preview.baselineHash,
      permissionMode: 'execution',
    });
    expect(execRes.ok).toBe(true);
    expect(readFileSync(path.join(dir, 'chapters', 'ch-0001.md'), 'utf8')).toBe(
      '---\norder: 1\nstatus: draft\n---\nHe picked up the scroll from the desk.\n',
    );
  });

  it('does NOT misclassify leading blank lines + horizontal rules (---) or prose/invalid YAML between --- as frontmatter', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'closure-r14-hr-prose-'));
    tempDirs.push(dir);
    mkdirSync(path.join(dir, 'chapters'), { recursive: true });

    writeFileSync(
      path.join(dir, 'project.yaml'),
      ['asset_cards:', '  - id: char-lin', '    type: character', '    name: 林渊'].join('\n'),
      'utf8',
    );

    // Case 1: leading blank line before `---` horizontal rule wrapping first scene
    writeFileSync(
      path.join(dir, 'chapters', 'ch-0001.md'),
      '\n---\norder: 1\n林渊独自坐在窗前。\n---\n林渊起身离去。\n',
      'utf8',
    );
    // Case 2: offset-0 `---` wrapping plain scalar prose (NOT a YAML mapping)
    writeFileSync(
      path.join(dir, 'chapters', 'ch-0002.md'),
      '---\n林渊在雨夜中缓步前行。\n---\n林渊推开铁门。\n',
      'utf8',
    );
    // Case 3: offset-0 `---` wrapping invalid YAML syntax
    writeFileSync(
      path.join(dir, 'chapters', 'ch-0003.md'),
      '---\n: invalid: [yaml\n林渊低声念出暗号。\n---\n林渊转身。\n',
      'utf8',
    );

    // Case 4: UTF-8 BOM + valid YAML mapping frontmatter is still protected verbatim
    writeFileSync(
      path.join(dir, 'chapters', 'ch-0004.md'),
      '\uFEFF---\norder: 4\ntitle: 林渊的试炼\n---\n林渊迈步向前。\n',
      'utf8',
    );
    // Case 5: Empty frontmatter (`---\n---`) is still treated as valid frontmatter
    writeFileSync(path.join(dir, 'chapters', 'ch-0005.md'), '---\n---\n林渊停下脚步。\n', 'utf8');

    const preview = await previewEntityRename({
      projectPath: dir,
      target: { entityId: 'char-lin' },
      requestedName: '沈砚',
    });
    expect(preview.blockers).toEqual([]);
    // 2 + 2 + 2 (ch1..ch3 not frontmatter) + 1 (ch4 body only, frontmatter title untouched) + 1 (ch5 body) = 8
    expect(preview.chapterReplacementCount).toBe(8);

    const execRes = await executeEntityRename({
      projectPath: dir,
      target: { entityId: 'char-lin' },
      newName: '沈砚',
      expectedBaselineHash: preview.baselineHash,
      permissionMode: 'execution',
    });
    expect(execRes.ok).toBe(true);
    expect(readFileSync(path.join(dir, 'chapters', 'ch-0001.md'), 'utf8')).toContain(
      '沈砚独自坐在窗前。',
    );
    expect(readFileSync(path.join(dir, 'chapters', 'ch-0001.md'), 'utf8')).toContain(
      '沈砚起身离去。',
    );
    expect(readFileSync(path.join(dir, 'chapters', 'ch-0002.md'), 'utf8')).toBe(
      '---\n沈砚在雨夜中缓步前行。\n---\n沈砚推开铁门。\n',
    );
    expect(readFileSync(path.join(dir, 'chapters', 'ch-0003.md'), 'utf8')).toContain(
      '沈砚低声念出暗号。',
    );
    expect(readFileSync(path.join(dir, 'chapters', 'ch-0003.md'), 'utf8')).toContain('沈砚转身。');
    expect(readFileSync(path.join(dir, 'chapters', 'ch-0004.md'), 'utf8')).toBe(
      '\uFEFF---\norder: 4\ntitle: 林渊的试炼\n---\n沈砚迈步向前。\n',
    );
    expect(readFileSync(path.join(dir, 'chapters', 'ch-0005.md'), 'utf8')).toBe(
      '---\n---\n沈砚停下脚步。\n',
    );
  });
});

describe('Round 14 · P1 exemption.ts adjacency-based pairing with historical colliding google_call_0', () => {
  it('extractExemptMessages pairs critical tool ONLY with its immediately adjacent assistant turn, never colliding turns', () => {
    const messages: SessionMessage[] = [
      {
        id: 'a1-skill',
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'google_call_0', name: 'skill', arguments: '{}' }],
        createdAt: 1,
      },
      {
        id: 't1-skill',
        role: 'tool',
        content: 'methodology',
        toolResults: [{ toolCallId: 'google_call_0', toolName: 'skill', output: 'methodology' }],
        retention: 'critical',
        createdAt: 2,
      },
      { id: 'u2', role: 'user', content: '查第一章', createdAt: 3 },
      {
        id: 'a2-read',
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'google_call_0', name: 'read_chapters', arguments: '{}' }],
        createdAt: 4,
      },
      {
        id: 't2-read',
        role: 'tool',
        content: 'ch1',
        toolResults: [{ toolCallId: 'google_call_0', toolName: 'read_chapters', output: 'ch1' }],
        retention: 'compressible',
        createdAt: 5,
      },
    ];

    const { exempt, rest } = extractExemptMessages(messages);
    expect(exempt.map((m) => m.id)).toEqual(['a1-skill', 't1-skill']);
    expect(rest.map((m) => m.id)).toEqual(['u2', 'a2-read', 't2-read']);
  });

  it('enforceToolPairIntegrity evicts non-adjacent orphan assistant/tool and prevents detached results from hijacking earlier colliding calls', () => {
    // 1. Orphan a2(google_call_0) between valid (a1, t1) and valid (a3, t3) all sharing google_call_0
    const orphanMiddleAssistant: SessionMessage[] = [
      {
        id: 'a1',
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'google_call_0', name: 'skill', arguments: '{}' }],
        createdAt: 1,
      },
      {
        id: 't1',
        role: 'tool',
        content: 's',
        toolResults: [{ toolCallId: 'google_call_0', toolName: 'skill', output: 's' }],
        retention: 'critical',
        createdAt: 2,
      },
      {
        id: 'a2-orphan',
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'google_call_0', name: 'read_chapters', arguments: '{}' }],
        createdAt: 3,
      },
      { id: 'u3', role: 'user', content: '继续', createdAt: 4 },
      {
        id: 'a3',
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'google_call_0', name: 'inspect_plot', arguments: '{}' }],
        createdAt: 5,
      },
      {
        id: 't3',
        role: 'tool',
        content: 'p',
        toolResults: [{ toolCallId: 'google_call_0', toolName: 'inspect_plot', output: 'p' }],
        createdAt: 6,
      },
    ];
    const r1 = enforceToolPairIntegrity(orphanMiddleAssistant);
    expect(r1.evicted.map((m) => m.id)).toEqual(['a2-orphan']);
    expect(r1.retained.map((m) => m.id)).toEqual(['a1', 't1', 'u3', 'a3', 't3']);

    // 2. Orphan t_late(google_call_0) after user turn must NOT match earlier a1(google_call_0)
    const orphanLateTool: SessionMessage[] = [
      {
        id: 'a1',
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'google_call_0', name: 'skill', arguments: '{}' }],
        createdAt: 1,
      },
      {
        id: 't1',
        role: 'tool',
        content: 's',
        toolResults: [{ toolCallId: 'google_call_0', toolName: 'skill', output: 's' }],
        createdAt: 2,
      },
      { id: 'u2', role: 'user', content: 'next', createdAt: 3 },
      {
        id: 't-late-orphan',
        role: 'tool',
        content: 'x',
        toolResults: [{ toolCallId: 'google_call_0', toolName: 'read_chapters', output: 'x' }],
        createdAt: 4,
      },
    ];
    const r2 = enforceToolPairIntegrity(orphanLateTool);
    expect(r2.evicted.map((m) => m.id)).toEqual(['t-late-orphan']);
    expect(r2.retained.map((m) => m.id)).toEqual(['a1', 't1', 'u2']);

    // 3. Incomplete a2(google_call_0, google_call_1) with only t2_c0(google_call_0) immediately after valid (a1, t1):
    //    BOTH a2 and t2_c0 MUST be evicted atomically so t2_c0 never latches onto a1 as a duplicate response!
    const adjacentIncompleteBlock: SessionMessage[] = [
      {
        id: 'a1',
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'google_call_0', name: 'skill', arguments: '{}' }],
        createdAt: 1,
      },
      {
        id: 't1',
        role: 'tool',
        content: 's',
        toolResults: [{ toolCallId: 'google_call_0', toolName: 'skill', output: 's' }],
        createdAt: 2,
      },
      {
        id: 'a2-incomplete',
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'google_call_0', name: 'read_chapters', arguments: '{}' },
          { id: 'google_call_1', name: 'inspect_plot', arguments: '{}' },
        ],
        createdAt: 3,
      },
      {
        id: 't2-partial',
        role: 'tool',
        content: 'c0',
        toolResults: [{ toolCallId: 'google_call_0', toolName: 'read_chapters', output: 'c0' }],
        createdAt: 4,
      },
    ];
    const r3 = enforceToolPairIntegrity(adjacentIncompleteBlock);
    expect(r3.evicted.map((m) => m.id)).toEqual(['a2-incomplete', 't2-partial']);
    expect(r3.retained.map((m) => m.id)).toEqual(['a1', 't1']);

    // 4. Duplicate tool_result for same callId in one block -> second duplicate evicted
    const dupResult: SessionMessage[] = [
      {
        id: 'a1',
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'google_call_0', name: 'skill', arguments: '{}' }],
        createdAt: 1,
      },
      {
        id: 't1',
        role: 'tool',
        content: 's',
        toolResults: [{ toolCallId: 'google_call_0', toolName: 'skill', output: 's' }],
        createdAt: 2,
      },
      {
        id: 't1-dup',
        role: 'tool',
        content: 'dup',
        toolResults: [{ toolCallId: 'google_call_0', toolName: 'skill', output: 'dup' }],
        createdAt: 3,
      },
    ];
    const r4 = enforceToolPairIntegrity(dupResult);
    expect(r4.evicted.map((m) => m.id)).toEqual(['t1-dup']);
    expect(r4.retained.map((m) => m.id)).toEqual(['a1', 't1']);
  });

  it('compactWithSummarization & compactConversationHardCut leave zero orphan tool_use on historical colliding google_call_0 sessions', async () => {
    const history: SessionMessage[] = [
      {
        id: 'a1-skill',
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'google_call_0', name: 'skill', arguments: '{}' }],
        createdAt: 1,
      },
      {
        id: 't1-skill',
        role: 'tool',
        content: 'METHODOLOGY',
        toolResults: [{ toolCallId: 'google_call_0', toolName: 'skill', output: 'METHODOLOGY' }],
        retention: 'critical',
        createdAt: 2,
      },
      { id: 'u2', role: 'user', content: '读取第1章', createdAt: 3 },
      {
        id: 'a2-read',
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'google_call_0', name: 'read_chapters', arguments: '{}' }],
        createdAt: 4,
      },
      {
        id: 't2-read',
        role: 'tool',
        content: 'ch1-body',
        toolResults: [
          { toolCallId: 'google_call_0', toolName: 'read_chapters', output: 'ch1-body' },
        ],
        retention: 'compressible',
        createdAt: 5,
      },
      { id: 'a2-reply', role: 'assistant', content: '已读取', createdAt: 6 },
      { id: 'u3', role: 'user', content: '检查大纲', createdAt: 7 },
      {
        id: 'a3-plot',
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'google_call_0', name: 'inspect_plot', arguments: '{}' }],
        createdAt: 8,
      },
      {
        id: 't3-plot',
        role: 'tool',
        content: 'plot-ok',
        toolResults: [{ toolCallId: 'google_call_0', toolName: 'inspect_plot', output: 'plot-ok' }],
        retention: 'normal',
        createdAt: 9,
      },
      { id: 'a3-reply', role: 'assistant', content: '大纲已核对', createdAt: 10 },
    ];

    const summarized = await compactWithSummarization(history, {
      preserveRecent: 4,
      generate: vi.fn(async () => ({ content: '## Summary\n- read ch1' })),
      abort: new AbortController().signal,
    });
    expect(summarized.retainedMessages.map((m) => m.id)).toEqual([
      'a1-skill',
      't1-skill',
      'u3',
      'a3-plot',
      't3-plot',
      'a3-reply',
    ]);

    const hardCut = compactConversationHardCut({
      messages: history,
      contextWindowTokens: 32_000,
      preserveLast: 4,
    });
    expect(hardCut.messages.map((m) => m.id)).toEqual([
      'a1-skill',
      't1-skill',
      'u3',
      'a3-plot',
      't3-plot',
      'a3-reply',
    ]);
  });
});

describe('Round 14 · P2 extractJson scans all markdown fences with JSON validation', () => {
  it('skips non-JSON leading ```text``` fence and hits later ```json``` fence', () => {
    const content = [
      '先看一个非 JSON 示例：',
      '```text',
      '示例：这里不是 JSON',
      '```',
      '最终评审结论：',
      '```json',
      '{"verdict":"pass","score":92}',
      '```',
    ].join('\n');
    expect(JSON.parse(extractJson(content))).toEqual({ verdict: 'pass', score: 92 });
  });

  it('prefers ```json``` / ```jsonc``` fence over earlier non-json fence even when earlier fence contains valid JSON', () => {
    const content = [
      '```text',
      '{"verdict":"example_only"}',
      '```',
      '```jsonc',
      '{"verdict":"pass","authoritative":true}',
      '```',
    ].join('\n');
    expect(JSON.parse(extractJson(content))).toEqual({ verdict: 'pass', authoritative: true });
  });

  it('accepts valid JSON array in a later untagged fence after skipping invalid fences', () => {
    const content = [
      '```markdown',
      '# 标题',
      '```',
      '```',
      '[{"id":"p1","ok":true},{"id":"p2","ok":false}]',
      '```',
    ].join('\n');
    expect(JSON.parse(extractJson(content))).toEqual([
      { id: 'p1', ok: true },
      { id: 'p2', ok: false },
    ]);
  });

  it('skips broken first ```json``` fence and extracts valid JSON from second ```json``` fence', () => {
    const content = [
      '```json',
      '{broken: not json}',
      '```',
      '```json',
      '{"verdict":"second_valid"}',
      '```',
    ].join('\n');
    expect(JSON.parse(extractJson(content))).toEqual({ verdict: 'second_valid' });
  });

  it('falls back to balanced JSON extraction in prose when all fenced blocks are non-JSON', () => {
    const content = [
      '```text',
      '示例段落，非 JSON',
      '```',
      '结论如下：{"verdict":"pass","source":"prose-fallback"}。',
    ].join('\n');
    expect(JSON.parse(extractJson(content))).toEqual({ verdict: 'pass', source: 'prose-fallback' });
  });

  it('handles DashScope "{}{...}" prefix with nested object cleanly without returning empty "{}"', () => {
    const content = '```json\n{}{"title":"第二章","meta":{"nested":true}}\n```';
    expect(JSON.parse(extractJson(content))).toEqual({ title: '第二章', meta: { nested: true } });
  });
});
