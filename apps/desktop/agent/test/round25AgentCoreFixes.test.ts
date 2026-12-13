import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as yaml from 'yaml';
import type { WorkbenchAuthority } from '@closure/shared-contracts';
import {
  createSession,
  evictSession,
  getSession,
  getSessionCapabilityMode,
  updateSessionPermissionMode,
} from '../src/agent/session';
import { compactConversation } from '../src/context/compaction';
import { executeEntityRename, previewEntityRename } from '../src/runtime/entityRenameEngine';
import { createWorkflowRuntime } from '../src/runtime/workflow';
import { savePreAuditUncutSnapshot } from '../src/writing-rules/auditRescue';

const tempDirs: string[] = [];
const createdSessionIds: string[] = [];

afterEach(() => {
  while (createdSessionIds.length > 0) {
    evictSession(createdSessionIds.pop()!);
  }
  while (tempDirs.length > 0) {
    try {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup on Windows
    }
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe('Round 25 [Micro P1-2]: entityRenameEngine scans canonical outline_v2 with legacy outline fallback', () => {
  it('rewrites all free-text fields in outline_v2 while preserving IDs/refs/enums and dual-track boundaries', async () => {
    const dir = makeTempDir('closure-r25-outline-v2-');
    mkdirSync(path.join(dir, 'chapters'), { recursive: true });
    mkdirSync(path.join(dir, 'settings'), { recursive: true });

    writeFileSync(
      path.join(dir, 'project.yaml'),
      [
        'meta:',
        '  id: proj-r25',
        '  name: 测试书',
        '  type: novel',
        '  version: 1',
        'asset_cards:',
        '  - id: char-lin',
        '    type: character',
        '    name: 林渊',
        '    summary: 林渊是北境守夜人。',
        'outline_v2:',
        '  story_type: 悬疑奇幻',
        '  main_goal: 林渊必须在霜夜前查明真相。',
        '  central_conflict: 林渊与旧王庭的宿怨。',
        '  ending_direction: 林渊放弃王座回归凡尘。',
        '  characters: 主角林渊，宿敌墨珩。',
        '  arc_design_notes: 林渊从怀疑走向信任。',
        '  pacing_design_notes: 前十章围绕林渊受限蓄压。',
        '  constraints:',
        '    - 林渊不可在第三章前动用禁术。',
        '  opening_anchor:',
        '    premise_snapshot: 林渊被流放雾都。',
        '    opening_hook: 林渊发现失踪案卷宗。',
        '  ending_anchor:',
        '    finale_snapshot: 林渊在钟楼敲响新纪元。',
        '  major_turning_points:',
        '    - type: core-anchor',
        '      label: 林渊身份曝光',
        '      description: 林渊被迫直面议会审判。',
        '  phases:',
        '    - id: phase-林渊-1',
        '      title: 林渊初入雾都',
        '      goal: 林渊寻找证人',
        '      summary: 林渊在雨夜结识同伴',
        '      antagonist: 追杀林渊的灰衣卫',
        '      map_location_refs: [loc-林渊-old]',
        '      story_units:',
        '        - id: unit-林渊-1',
        '          phase_ref: phase-林渊-1',
        '          title: 林渊夜探档案库',
        '          supplies_prerequisite_for: [unit-林渊-2]',
        '          six_steps:',
        '            incident: 林渊收到匿名信。',
        '          functional_cast:',
        '            - characterId: char-林渊',
        '              name: 林渊',
        '              purpose: 林渊主导潜入',
        '    - id: phase-adult',
        '      adultOnly: true',
        '      title: SECRET_林渊_ADULT_PHASE',
        '      goal: SECRET_林渊_ADULT_GOAL',
        'outline:',
        '  central_conflict: LEGACY_林渊_SHOULD_NOT_BE_TOUCHED_WHEN_V2_EXISTS',
      ].join('\n'),
      'utf-8',
    );

    const preview = await previewEntityRename({
      projectPath: dir,
      target: { entityId: 'char-lin', kind: 'character' },
      requestedName: '沈渊',
      actor: 'author_ui',
      allowAdult: false,
    });
    expect(preview.blockers).toEqual([]);
    const outlineBucket = preview.structuredCounts.find((s) => s.label === 'outline_and_episodes');
    expect(outlineBucket).toBeDefined();
    expect(outlineBucket!.count).toBeGreaterThanOrEqual(18);

    await executeEntityRename({
      projectPath: dir,
      target: { entityId: 'char-lin', kind: 'character' },
      newName: '沈渊',
      expectedBaselineHash: preview.baselineHash,
      permissionMode: 'execution',
      actor: 'author_ui',
      allowAdult: false,
    });

    const parsed = yaml.parse(readFileSync(path.join(dir, 'project.yaml'), 'utf-8')) as Record<
      string,
      any
    >;
    expect(parsed.outline_v2.main_goal).toBe('沈渊必须在霜夜前查明真相。');
    expect(parsed.outline_v2.central_conflict).toBe('沈渊与旧王庭的宿怨。');
    expect(parsed.outline_v2.ending_direction).toBe('沈渊放弃王座回归凡尘。');
    expect(parsed.outline_v2.characters).toBe('主角沈渊，宿敌墨珩。');
    expect(parsed.outline_v2.arc_design_notes).toBe('沈渊从怀疑走向信任。');
    expect(parsed.outline_v2.pacing_design_notes).toBe('前十章围绕沈渊受限蓄压。');
    expect(parsed.outline_v2.constraints[0]).toBe('沈渊不可在第三章前动用禁术。');
    expect(parsed.outline_v2.opening_anchor.premise_snapshot).toBe('沈渊被流放雾都。');
    expect(parsed.outline_v2.opening_anchor.opening_hook).toBe('沈渊发现失踪案卷宗。');
    expect(parsed.outline_v2.ending_anchor.finale_snapshot).toBe('沈渊在钟楼敲响新纪元。');
    expect(parsed.outline_v2.major_turning_points[0].type).toBe('core-anchor');
    expect(parsed.outline_v2.major_turning_points[0].label).toBe('沈渊身份曝光');
    expect(parsed.outline_v2.major_turning_points[0].description).toBe('沈渊被迫直面议会审判。');

    const phase0 = parsed.outline_v2.phases[0];
    expect(phase0.id).toBe('phase-林渊-1');
    expect(phase0.map_location_refs).toEqual(['loc-林渊-old']);
    expect(phase0.title).toBe('沈渊初入雾都');
    expect(phase0.goal).toBe('沈渊寻找证人');
    expect(phase0.summary).toBe('沈渊在雨夜结识同伴');
    expect(phase0.antagonist).toBe('追杀沈渊的灰衣卫');

    const unit0 = phase0.story_units[0];
    expect(unit0.id).toBe('unit-林渊-1');
    expect(unit0.phase_ref).toBe('phase-林渊-1');
    expect(unit0.supplies_prerequisite_for).toEqual(['unit-林渊-2']);
    expect(unit0.title).toBe('沈渊夜探档案库');
    expect(unit0.six_steps.incident).toBe('沈渊收到匿名信。');
    expect(unit0.functional_cast[0].characterId).toBe('char-林渊');
    expect(unit0.functional_cast[0].name).toBe('沈渊');
    expect(unit0.functional_cast[0].purpose).toBe('沈渊主导潜入');

    // Dual-track adult phase must remain untouched under allowAdult: false
    expect(parsed.outline_v2.phases[1].title).toBe('SECRET_林渊_ADULT_PHASE');
    expect(parsed.outline_v2.phases[1].goal).toBe('SECRET_林渊_ADULT_GOAL');

    // Legacy `outline` must NOT be touched when `outline_v2` exists
    expect(parsed.outline.central_conflict).toBe(
      'LEGACY_林渊_SHOULD_NOT_BE_TOUCHED_WHEN_V2_EXISTS',
    );
  });

  it('falls back to legacy outline only when outline_v2 is absent', async () => {
    const dir = makeTempDir('closure-r25-outline-legacy-');
    mkdirSync(path.join(dir, 'chapters'), { recursive: true });
    mkdirSync(path.join(dir, 'settings'), { recursive: true });

    writeFileSync(
      path.join(dir, 'project.yaml'),
      [
        'meta:',
        '  version: 1',
        'asset_cards:',
        '  - id: char-lin',
        '    type: character',
        '    name: 林渊',
        'outline:',
        '  central_conflict: 林渊的旧冲突',
        '  main_goal: 林渊的旧目标',
        '  ending_direction: 林渊的旧结局',
        '  phases:',
        '    - title: 林渊旧卷一',
        '      goal: 林渊旧目标一',
        '      summary: 林渊旧摘要一',
      ].join('\n'),
      'utf-8',
    );

    const preview = await previewEntityRename({
      projectPath: dir,
      target: { entityId: 'char-lin', kind: 'character' },
      requestedName: '沈渊',
      actor: 'author_ui',
    });
    await executeEntityRename({
      projectPath: dir,
      target: { entityId: 'char-lin', kind: 'character' },
      newName: '沈渊',
      expectedBaselineHash: preview.baselineHash,
      permissionMode: 'execution',
      actor: 'author_ui',
    });

    const parsed = yaml.parse(readFileSync(path.join(dir, 'project.yaml'), 'utf-8')) as Record<
      string,
      any
    >;
    expect(parsed.outline.central_conflict).toBe('沈渊的旧冲突');
    expect(parsed.outline.main_goal).toBe('沈渊的旧目标');
    expect(parsed.outline.ending_direction).toBe('沈渊的旧结局');
    expect(parsed.outline.phases[0]).toEqual({
      title: '沈渊旧卷一',
      goal: '沈渊旧目标一',
      summary: '沈渊旧摘要一',
    });
  });
});

describe('Round 25 [Micro P1-3 (Agent)]: AgentCapabilityMode readonly monotonic conservation', () => {
  it('updateSessionPermissionMode never downgrades or overwrites a readonly session', () => {
    const dir = makeTempDir('closure-r25-session-ro-');
    const session = createSession({
      agentName: 'leader',
      projectPath: dir,
      permissionMode: 'readonly',
      capabilityMode: 'readonly',
    });
    createdSessionIds.push(session.id);

    for (const attempted of ['discussion', 'execution', 'suggest', 'auto'] as const) {
      updateSessionPermissionMode(session.id, attempted);
      const current = getSession(session.id)!;
      expect(current.permissionMode).toBe('readonly');
      expect(current.capabilityMode).toBe('readonly');
      expect(current.behaviorMode).toBe('discuss');
      expect(getSessionCapabilityMode(session.id)).toBe('readonly');
    }
  });

  it('ratchets a writable session to readonly monotonically and prevents subsequent re-escalation', () => {
    const dir = makeTempDir('closure-r25-session-ratchet-');
    const session = createSession({
      agentName: 'leader',
      projectPath: dir,
      permissionMode: 'discussion',
    });
    createdSessionIds.push(session.id);

    updateSessionPermissionMode(session.id, 'execution');
    expect(getSession(session.id)!.permissionMode).toBe('execution');

    updateSessionPermissionMode(session.id, 'readonly');
    expect(getSession(session.id)!.permissionMode).toBe('readonly');
    expect(getSession(session.id)!.capabilityMode).toBe('readonly');

    updateSessionPermissionMode(session.id, 'execution');
    expect(getSession(session.id)!.permissionMode).toBe('readonly');
    expect(getSession(session.id)!.capabilityMode).toBe('readonly');
  });

  it('refreshWorkbenchAuthority preserves readonly lock and clamps execution authority on readonly & showcase sandbox', async () => {
    const normalDir = makeTempDir('closure-r25-wf-ro-');
    const sandboxBase = makeTempDir('closure-r25-wf-sb-');
    const sandboxDir = path.join(sandboxBase, '00000');
    mkdirSync(sandboxDir, { recursive: true });

    const setNativeWorkbenchMode = vi.fn(
      async (input: { sessionId: string; state: 'discussion' | 'execution' }) => ({
        version: 1 as const,
        revision: 1,
        workId: 'w1',
        sessionId: input.sessionId,
        state: input.state,
      }),
    );

    const executionAuthorityFor = (sessionId: string): WorkbenchAuthority => ({
      version: 1,
      revision: 3,
      workId: 'w1',
      sessionId,
      state: 'execution',
      grant: {
        questionId: 'q1',
        questionEntryId: 'qe1',
        answerEntryId: 'ae1',
        answerText: 'ok',
        scope: {
          taskId: 't1',
          goal: 'test',
          targets: [{ domain: 'chapter', id: 'ch01' }],
          toolIds: ['write_chapter'],
          termination: { kind: 'manual' },
        },
        grantedAtMs: Date.now(),
      },
    });

    const runtime = createWorkflowRuntime({
      nativeDialogue: {
        readNativeWorkbench: async ({ sessionId }) => executionAuthorityFor(sessionId),
        setNativeWorkbenchMode,
      } as any,
    });

    // 1. Readonly session: refreshWorkbenchAuthority must NOT erase readonly lock or leak execution state
    const roSession = createSession({
      agentName: 'leader',
      projectPath: normalDir,
      permissionMode: 'readonly',
      capabilityMode: 'readonly',
    });
    createdSessionIds.push(roSession.id);

    const roAuthority = await runtime.refreshWorkbenchAuthority(roSession.id);
    expect(roAuthority.state).toBe('discussion');
    expect(roAuthority.grant).toBeUndefined();
    expect(getSession(roSession.id)!.permissionMode).toBe('readonly');
    expect(getSession(roSession.id)!.capabilityMode).toBe('readonly');
    expect(runtime.setSessionPermissionMode(roSession.id, 'discussion')).toBe(false);
    expect(runtime.setSessionPermissionMode(roSession.id, 'execution')).toBe(false);

    // 2. Showcase sandbox (`00000`): must NOT escalate to execution even if authority reports execution
    const sbSession = runtime.createSession({
      agentName: 'leader',
      projectPath: sandboxDir,
      mode: 'execution',
    });
    createdSessionIds.push(sbSession.id);
    expect(sbSession.permissionMode).toBe('discussion');

    const sbAuthority = await runtime.refreshWorkbenchAuthority(sbSession.id);
    expect(sbAuthority.state).toBe('discussion');
    expect(sbAuthority.grant).toBeUndefined();
    expect(getSession(sbSession.id)!.permissionMode).toBe('discussion');
    expect(setNativeWorkbenchMode).not.toHaveBeenCalled();

    // 3. Normal non-readonly non-sandbox session still refreshes execution normally
    const normalSession = runtime.createSession({
      agentName: 'leader',
      projectPath: normalDir,
      mode: 'discussion',
    });
    createdSessionIds.push(normalSession.id);

    const normalAuthority = await runtime.refreshWorkbenchAuthority(normalSession.id);
    expect(normalAuthority.state).toBe('execution');
    expect(getSession(normalSession.id)!.permissionMode).toBe('execution');
  });
});

describe('Round 25 [Micro P1-6]: auditRescue snapshot filename sanitization', () => {
  it('preserves Chinese characters and hyphen while sanitizing | and other illegal filename characters', async () => {
    const dir = makeTempDir('closure-r25-audit-snap-');

    const refChinese = await savePreAuditUncutSnapshot({
      projectPath: dir,
      chapterId: '第一章',
      originalText: '原稿一',
      timestampMs: 1001,
    });
    expect(refChinese).toBe('.closure/snapshots/pre_audit_uncut/第一章-1001.md');
    expect(readFileSync(path.join(dir, refChinese), 'utf-8')).toBe('原稿一');

    const refHyphen = await savePreAuditUncutSnapshot({
      projectPath: dir,
      chapterId: 'ch-12-番外',
      originalText: '原稿二',
      timestampMs: 1002,
    });
    expect(refHyphen).toBe('.closure/snapshots/pre_audit_uncut/ch-12-番外-1002.md');

    const refIllegal = await savePreAuditUncutSnapshot({
      projectPath: dir,
      chapterId: 'ch|01`{test}~:*?"<>',
      originalText: '原稿三',
      timestampMs: 1003,
    });
    expect(refIllegal).toBe('.closure/snapshots/pre_audit_uncut/ch_01_test-1003.md');
    expect(refIllegal).not.toMatch(/[|`{}~:*?"<>]/);

    const refAllIllegal = await savePreAuditUncutSnapshot({
      projectPath: dir,
      chapterId: '|||***',
      originalText: '原稿四',
      timestampMs: 1004,
    });
    expect(refAllIllegal).toBe('.closure/snapshots/pre_audit_uncut/chapter-1004.md');
  });
});

describe('Round 25 [Micro P2-2]: compactConversation preserveLast <= 0 boundary', () => {
  const sampleMessages = [
    { id: 'm1', role: 'user' as const, content: '第一句', createdAt: 1 },
    { id: 'm2', role: 'assistant' as const, content: '第二句', createdAt: 2 },
    { id: 'm3', role: 'user' as const, content: '第三句', createdAt: 3 },
  ];

  it('summarizes all messages and returns empty tail when preserveLast is 0 or negative', () => {
    const zeroResult = compactConversation({
      sessionId: 's-zero',
      messages: sampleMessages,
      preserveLast: 0,
    });
    expect(zeroResult.summary).toBe('user: 第一句\nassistant: 第二句\nuser: 第三句');
    expect(zeroResult.tail).toEqual([]);

    const negResult = compactConversation({
      sessionId: 's-neg',
      messages: sampleMessages,
      preserveLast: -5,
    });
    expect(negResult.summary).toBe('user: 第一句\nassistant: 第二句\nuser: 第三句');
    expect(negResult.tail).toEqual([]);
  });

  it('preserves trailing messages without duplicating summarized items for positive preserveLast', () => {
    const defaultResult = compactConversation({
      sessionId: 's-def',
      messages: sampleMessages,
    });
    expect(defaultResult.summary).toBe('user: 第一句');
    expect(defaultResult.tail.map((m) => m.id)).toEqual(['m2', 'm3']);
  });
});
