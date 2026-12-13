import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildSkillCatalog, setBundledSkillsRoots } from '../src/skill/catalog';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';
import { setTaskSlotResolver } from '../src/runtime/taskModelRouting';
import { createWorkflowRuntime } from '../src/runtime/workflow';
import { clearColdStartSkillDedupOnCompaction } from '../src/runtime/workflow/coldStartRouting';
import { appendSessionStateNote } from '../src/runtime/workflow/sessionStateNote';
import { BUNDLED_SKILLS_ROOT } from './methodology-seed-test-utils';
import { rmBestEffort } from './rmBestEffort';

describe('cold-start static skill deduplication across session_state_note turns', () => {
  let projectPath = '';

  beforeEach(() => {
    if (!existsSync(BUNDLED_SKILLS_ROOT)) {
      throw new Error(`bundled skills root not found at "${BUNDLED_SKILLS_ROOT}"`);
    }
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'closure-cold-start-dedup-'));
    setBundledSkillsRoots([BUNDLED_SKILLS_ROOT]);
    registry.__clearForTest();
    registerBuiltinTools();
    setTaskSlotResolver(() => ({ keyId: 'k-test', modelId: 'm-test' }));
    writeFileSync(
      path.join(projectPath, 'project.yaml'),
      JSON.stringify({
        meta: { name: '深谋远虑去重测试书' },
        creative_preferences: {
          outline_depth: 'chapter',
          arc_timing: 'upfront',
          world_depth: 'upfront',
          character_depth: 'full',
        },
      }),
      'utf-8',
    );
  });

  afterEach(async () => {
    setBundledSkillsRoots([]);
    setTaskSlotResolver(null);
    const { closeDb } = await import('../src/agent/persistence');
    closeDb(projectPath);
    rmBestEffort(projectPath);
    vi.restoreAllMocks();
  });

  it('injects static cold-start-thorough SKILL.md only once when dynamic radar changes by 1 line, skips identical turns, and re-injects on compaction reset or new session', async () => {
    const catalog = await buildSkillCatalog(projectPath);
    const runtime = createWorkflowRuntime({});
    const session = runtime.createSession({
      agentName: 'writer',
      projectPath,
      mode: 'execution',
      creationMode: false,
    });
    const noopGenerate = vi.fn() as unknown as Parameters<typeof appendSessionStateNote>[2];

    // Turn 1: fresh session -> injects full static cold-start-thorough SKILL.md once
    await appendSessionStateNote(session, catalog, noopGenerate, undefined, false, {
      signal: new AbortController().signal,
      hindsightOpinionsBlock: 'RADAR_LINE_V1: 第一轮动态状态',
    });
    const notesAfterTurn1 = session.messages.filter((m) => m.kind === 'session_state_note');
    expect(notesAfterTurn1).toHaveLength(1);
    const turn1Bytes = Buffer.byteLength(notesAfterTurn1[0]!.content, 'utf8');
    expect(turn1Bytes).toBeGreaterThan(7_000);
    expect(notesAfterTurn1[0]!.content).toContain('<cold_start_guide skill="cold-start-thorough"');
    expect(notesAfterTurn1[0]!.content).toContain('主动向前推演 2–4 个沿不同轴分叉的具体方向');
    expect(session.contextState?.lastInjectedColdStartSkillHash).toBeTruthy();

    // Turn 1b: identical radar -> zero duplicate append
    await appendSessionStateNote(session, catalog, noopGenerate, undefined, false, {
      signal: new AbortController().signal,
      hindsightOpinionsBlock: 'RADAR_LINE_V1: 第一轮动态状态',
    });
    expect(session.messages.filter((m) => m.kind === 'session_state_note')).toHaveLength(1);

    // Turn 2: dynamic radar changes by 1 line -> appends compact note WITHOUT repeating static skill body
    await appendSessionStateNote(session, catalog, noopGenerate, undefined, false, {
      signal: new AbortController().signal,
      hindsightOpinionsBlock: 'RADAR_LINE_V2: 第二轮动态状态（仅变 1 行）',
    });
    const notesAfterTurn2 = session.messages.filter((m) => m.kind === 'session_state_note');
    expect(notesAfterTurn2).toHaveLength(2);
    const turn2Note = notesAfterTurn2[1]!.content;
    const turn2Bytes = Buffer.byteLength(turn2Note, 'utf8');
    expect(turn2Note).toContain('RADAR_LINE_V2: 第二轮动态状态（仅变 1 行）');
    expect(turn2Note).toContain('当前开书工作档位引导 · 深谋远虑（skill: cold-start-thorough）');
    expect(turn2Note).toContain('本指南静态全文已于本会话前文完整注入');
    expect(turn2Note).not.toContain('<cold_start_guide');
    expect(turn2Note).not.toContain('主动向前推演 2–4 个沿不同轴分叉的具体方向');
    expect(turn1Bytes - turn2Bytes).toBeGreaterThan(4_500);

    // Turn 3 after compaction reset -> clears dedup hash and re-injects full static skill once
    expect(clearColdStartSkillDedupOnCompaction(session)).toBe(true);
    await appendSessionStateNote(session, catalog, noopGenerate, undefined, false, {
      signal: new AbortController().signal,
      hindsightOpinionsBlock: 'RADAR_LINE_V2: 第二轮动态状态（仅变 1 行）',
    });
    const notesAfterCompaction = session.messages.filter((m) => m.kind === 'session_state_note');
    expect(notesAfterCompaction).toHaveLength(3);
    expect(notesAfterCompaction[2]!.content).toContain(
      '<cold_start_guide skill="cold-start-thorough"',
    );
    expect(notesAfterCompaction[2]!.content).toContain('主动向前推演 2–4 个沿不同轴分叉的具体方向');

    // New session -> starts fresh and injects full static skill once
    const freshSession = runtime.createSession({
      agentName: 'writer',
      projectPath,
      mode: 'execution',
      creationMode: false,
    });
    await appendSessionStateNote(freshSession, catalog, noopGenerate, undefined, false, {
      signal: new AbortController().signal,
      hindsightOpinionsBlock: 'RADAR_LINE_FRESH',
    });
    const freshNotes = freshSession.messages.filter((m) => m.kind === 'session_state_note');
    expect(freshNotes).toHaveLength(1);
    expect(freshNotes[0]!.content).toContain('<cold_start_guide skill="cold-start-thorough"');
    expect(freshNotes[0]!.content).toContain('主动向前推演 2–4 个沿不同轴分叉的具体方向');
  });

  it('re-injects full cold-start guide when prior guide note was evicted from session.messages (compaction fallback)', async () => {
    const catalog = await buildSkillCatalog(projectPath);
    const runtime = createWorkflowRuntime({});
    const session = runtime.createSession({
      agentName: 'writer',
      projectPath,
      mode: 'execution',
      creationMode: false,
    });
    const noopGenerate = vi.fn() as unknown as Parameters<typeof appendSessionStateNote>[2];

    await appendSessionStateNote(session, catalog, noopGenerate, undefined, false, {
      signal: new AbortController().signal,
      hindsightOpinionsBlock: 'RADAR_A',
    });
    expect(session.messages.filter((m) => m.kind === 'session_state_note')).toHaveLength(1);

    // Simulate compaction evicting older messages even if hash wasn't cleared explicitly
    session.messages.splice(0, session.messages.length);
    await appendSessionStateNote(session, catalog, noopGenerate, undefined, false, {
      signal: new AbortController().signal,
      hindsightOpinionsBlock: 'RADAR_A',
    });
    const notesAfterEviction = session.messages.filter((m) => m.kind === 'session_state_note');
    expect(notesAfterEviction).toHaveLength(1);
    expect(notesAfterEviction[0]!.content).toContain(
      '<cold_start_guide skill="cold-start-thorough"',
    );
  });
});
