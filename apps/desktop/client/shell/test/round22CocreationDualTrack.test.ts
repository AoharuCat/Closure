import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';
import {
  DrawVariantsScheduler,
  getDefaultDrawVariantsScheduler,
  type SessionState,
} from '@closure/desktop-agent';
import {
  nativeReadContextSchema,
  type DrawVariantsSessionDto,
  type EntityRenamePreviewDto,
  type ExecuteEntityRenameIpcResult,
  type SelectDrawVariantIpcResult,
} from '@closure/shared-contracts';
import { registerCocreationKernelIpc } from '../main/ipc/cocreationKernelIpc';
import { allowPath, revokePath } from '../main/core/pathGuard';
import {
  drawVariantsHandler,
  safeEntityRenameHandler,
} from '../main/ipc/toolHandlers/cocreationToolHandlers';
import {
  createCocreationKernelService,
  getSharedCocreationKernelService,
} from '../main/runtime/cocreationKernelService';
import { closeProjectSqliteDatabase } from '../main/db/projectDatabase';

const mockSessions = new Map<string, Partial<SessionState>>();

vi.mock('@closure/desktop-agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/desktop-agent')>();
  return {
    ...actual,
    getAgentSession: (sessionId: string) =>
      mockSessions.get(sessionId) ?? actual.getAgentSession(sessionId),
  };
});

type IpcHandler = (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown> | unknown;

function createFakeIpc() {
  const handlers = new Map<string, IpcHandler>();
  return {
    ipc: {
      handle: (channel: string, listener: IpcHandler) => {
        handlers.set(channel, listener);
      },
      removeHandler: (channel: string) => {
        handlers.delete(channel);
      },
    },
    invoke: async <T = unknown>(
      channel: string,
      event: IpcMainInvokeEvent,
      ...args: unknown[]
    ): Promise<T> => {
      const fn = handlers.get(channel);
      if (!fn) throw new Error(`Missing handler: ${channel}`);
      return (await fn(event, ...args)) as T;
    },
  };
}

function makeMainFrameEvent(senderId = 202): IpcMainInvokeEvent {
  const mainFrame = { frameTreeNodeId: 1, isDestroyed: () => false };
  return {
    sender: { id: senderId, mainFrame, isDestroyed: () => false },
    senderFrame: mainFrame,
  } as unknown as IpcMainInvokeEvent;
}

function writeBookProfile(
  projectDir: string,
  profile: 'public_serialized' | 'adult_native_r18' | 'dual_track_hybrid',
): void {
  const settingsDir = path.join(projectDir, 'settings');
  mkdirSync(settingsDir, { recursive: true });
  writeFileSync(
    path.join(settingsDir, 'writing-rules.json'),
    JSON.stringify({ bookDistributionProfile: profile }, null, 2),
    'utf8',
  );
}

describe('Round 22 · Co-Creation Dual-Track Isolation (P0-1 safe_entity_rename + P1-1 draw-variants-select)', () => {
  const tempDirs: string[] = [];
  const disposers: Array<() => void> = [];

  afterEach(() => {
    mockSessions.clear();
    while (disposers.length > 0) disposers.pop()?.();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      revokePath(dir);
      try {
        closeProjectSqliteDatabase(dir);
      } catch {
        /* ignore */
      }
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  });

  function createDualTrackProject(prefix: string): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    allowPath(dir);
    mkdirSync(path.join(dir, 'chapters'), { recursive: true });
    mkdirSync(path.join(dir, 'settings', 'characters'), { recursive: true });
    mkdirSync(path.join(dir, 'settings', 'r18'), { recursive: true });
    writeBookProfile(dir, 'dual_track_hybrid');
    mkdirSync(path.join(dir, '.closure', 'setting'), { recursive: true });
    writeFileSync(
      path.join(dir, '.closure', 'setting', 'card-schema.yaml'),
      [
        'schemaVersion: 1',
        'appliedPresetIds: []',
        'customCategories:',
        '  - id: custom_r18_cat',
        '    label: 成人分类',
        '    baseType: character',
        '    adultOnly: true',
        'customFields:',
        '  - key: privateAdultField',
        '    label: 成人私有字段',
        '    control: text',
        '    appliesTo: [character]',
        '    adultOnly: true',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      path.join(dir, 'settings', 'chapter-rule-overrides.json'),
      JSON.stringify({
        overrides: {
          ch12: { distributionMode: 'public_platform' },
          ch12_5: {
            distributionMode: 'internal_unlocked',
            canonMemoryPolicy: 'isolated_if_branch',
          },
        },
      }),
      'utf8',
    );
    writeFileSync(
      path.join(dir, 'project.yaml'),
      [
        'meta:',
        '  id: r22-dt',
        '  version: 1',
        'novel:',
        '  chapters:',
        '    - id: ch12',
        '      title: 第十二章',
        '      sort_order: 0',
        '      episodeRefs: [ep-12]',
        '      sections:',
        '        - id: s12',
        '          content_file: chapters/ch12.md',
        '    - id: ch12_5',
        '      title: 第十二点五章',
        '      sort_order: 1',
        '      distribution_mode: internal_unlocked',
        '      episodeRefs: [ep-12-5]',
        '      sections:',
        '        - id: s125',
        '          content_file: chapters/ch12_5.md',
        'asset_cards:',
        '  - id: char-pub',
        '    type: character',
        '    name: 顾沉',
        '    summary: 顾沉是雾都侦探。',
        '    details:',
        '      privateAdultField: SECRET_ADULT_YAML_FIELD_顾沉',
        '  - id: char-r18',
        '    type: character',
        '    customCategory: custom_r18_cat',
        '    name: 绯红夜姬',
        '    summary: SECRET_ADULT_CARD_YAML_顾沉',
        'episode_outlines:',
        '  - id: ep-12',
        '    index: 0',
        '    title: 顾沉追查线索',
        '  - id: ep-12-5',
        '    index: 1',
        '    title: SECRET_ADULT_EP_YAML_顾沉',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      path.join(dir, 'chapters', 'ch12.md'),
      '---\nid: ch12\n---\n顾沉走上石桥。\n',
      'utf8',
    );
    writeFileSync(
      path.join(dir, 'chapters', 'ch12_5.md'),
      '---\nid: ch12_5\ndistribution_mode: internal_unlocked\n---\n顾沉的成人间章秘密 SECRET_ADULT_CH12_5。\n',
      'utf8',
    );
    writeFileSync(
      path.join(dir, 'settings', 'characters', 'gu-chen.md'),
      '---\nid: pub-doc\n---\n顾沉公开档案。\n',
      'utf8',
    );
    writeFileSync(
      path.join(dir, 'settings', 'r18', 'forbidden.md'),
      '---\nid: r18-doc\n---\n顾沉在 r18 文件夹 SECRET_R18_SETTING。\n',
      'utf8',
    );
    writeFileSync(
      path.join(dir, 'settings', 'characters', 'restricted-fm.md'),
      '---\nid: fm-doc\nrating_scope: adult_only\n---\n顾沉在受限 frontmatter SECRET_FM_SETTING。\n',
      'utf8',
    );
    return dir;
  }

  it('P0-1: all-ages entity rename rejects adult cards, never leaks project.yaml or adult content to UI/Agent, and blocks cross-track undo', async () => {
    const projectPath = createDualTrackProject('closure-r22-p01-');
    writeBookProfile(projectPath, 'public_serialized');

    const fakeIpc = createFakeIpc();
    const service = createCocreationKernelService({
      derivedIndexBus: { publish: () => {} },
      assertWritablePath: () => {},
    });
    disposers.push(
      registerCocreationKernelIpc({
        service,
        ipc: fakeIpc.ipc,
        resolveAuthoritativeSessionMode: () => 'execution',
      }),
    );
    const ev = makeMainFrameEvent();

    // 1. Targeting adult card via IPC fails closed with oracle-free entity-not-found
    await expect(
      fakeIpc.invoke('cocreation:entity-rename-preview', ev, {
        projectPath,
        entityId: 'char-r18',
        requestedName: '新名字',
        actor: 'author_ui',
      }),
    ).rejects.toThrow(/target entity "char-r18" not found/);

    // 2. UI preview of general card leaks ZERO project.yaml raw text / adult cards / adult chapters / settings/r18
    const uiPreview = await fakeIpc.invoke<EntityRenamePreviewDto>(
      'cocreation:entity-rename-preview',
      ev,
      {
        projectPath,
        entityId: 'char-pub',
        requestedName: '沈砚',
        actor: 'author_ui',
      },
    );
    const uiSerialized = JSON.stringify(uiPreview);
    expect(uiSerialized).not.toContain('SECRET_ADULT_YAML_FIELD');
    expect(uiSerialized).not.toContain('SECRET_ADULT_CARD_YAML');
    expect(uiSerialized).not.toContain('SECRET_ADULT_EP_YAML');
    expect(uiSerialized).not.toContain('SECRET_ADULT_CH12_5');
    expect(uiSerialized).not.toContain('SECRET_R18_SETTING');
    expect(uiSerialized).not.toContain('SECRET_FM_SETTING');
    expect(uiSerialized).not.toContain('绯红夜姬');
    expect(uiPreview.fileChanges.map((f) => f.filePath)).toEqual([
      'chapters/ch12.md',
      'project.yaml',
      'settings/characters/gu-chen.md',
    ]);
    const yamlEntry = uiPreview.fileChanges.find((f) => f.filePath === 'project.yaml')!;
    expect(yamlEntry.beforeContent).toBe('');
    expect(yamlEntry.afterContent).toBe('');

    // 3. Agent `safe_entity_rename` tool preview & execute return sanitized summary with ZERO beforeContent/afterContent
    mockSessions.set('sess-r22-agent', { projectPath, permissionMode: 'execution' });
    const agentPreview = await safeEntityRenameHandler({
      projectDir: projectPath,
      sessionId: 'sess-r22-agent',
      abort: new AbortController().signal,
      params: { action: 'preview', entityId: 'char-pub', newName: '沈砚' },
    });
    expect(agentPreview.metadata?.ok).toBe(true);
    expect(agentPreview.output).not.toContain('beforeContent');
    expect(agentPreview.output).not.toContain('afterContent');
    expect(agentPreview.output).not.toContain('SECRET_ADULT_');
    expect(agentPreview.output).not.toContain('绯红夜姬');
    const parsedAgentPreview = JSON.parse(agentPreview.output) as {
      baselineHash: string;
      fileChanges: Array<Record<string, unknown>>;
    };
    expect(
      parsedAgentPreview.fileChanges.every(
        (fc) => !('beforeContent' in fc) && !('afterContent' in fc),
      ),
    ).toBe(true);
    expect(
      parsedAgentPreview.fileChanges.some(
        (fc) => fc.filePath === 'project.yaml' && typeof fc.matchCount === 'number',
      ),
    ).toBe(true);

    // Execute via Agent tool -> top-level effectEvidence present, zero raw YAML/content dump, adult files untouched!
    const agentExec = await safeEntityRenameHandler({
      projectDir: projectPath,
      sessionId: 'sess-r22-agent',
      abort: new AbortController().signal,
      params: {
        action: 'execute',
        entityId: 'char-pub',
        newName: '沈砚',
        expectedBaselineHash: parsedAgentPreview.baselineHash,
      },
    });
    expect(agentExec.effectEvidence).toBeDefined();
    expect(agentExec.output).not.toContain('beforeContent');
    expect(agentExec.output).not.toContain('afterContent');
    expect(agentExec.output).not.toContain('SECRET_ADULT_');
    expect(readFileSync(path.join(projectPath, 'chapters', 'ch12.md'), 'utf8')).toContain(
      '沈砚走上石桥',
    );
    expect(readFileSync(path.join(projectPath, 'chapters', 'ch12_5.md'), 'utf8')).toContain(
      '顾沉的成人间章秘密',
    );
    expect(
      readFileSync(path.join(projectPath, 'settings', 'r18', 'forbidden.md'), 'utf8'),
    ).toContain('顾沉在 r18 文件夹');
    expect(
      readFileSync(path.join(projectPath, 'settings', 'characters', 'restricted-fm.md'), 'utf8'),
    ).toContain('顾沉在受限 frontmatter');

    // Undo the non-adult Agent rename cleanly
    const execPayload = JSON.parse(agentExec.output) as { undoPatch: { patchId: string } };
    const agentUndo = await safeEntityRenameHandler({
      projectDir: projectPath,
      sessionId: 'sess-r22-agent',
      abort: new AbortController().signal,
      params: { action: 'undo', patchId: execPayload.undoPatch.patchId },
    });
    expect(agentUndo.metadata?.ok).toBe(true);
    expect(agentUndo.effectEvidence).toBeDefined();
    expect(readFileSync(path.join(projectPath, 'chapters', 'ch12.md'), 'utf8')).toContain(
      '顾沉走上石桥',
    );

    // 4. Adult-track rename executed under adult_native_r18 MUST be blocked on undo after switching to public_serialized
    writeBookProfile(projectPath, 'adult_native_r18');
    const adultPreview = await fakeIpc.invoke<EntityRenamePreviewDto>(
      'cocreation:entity-rename-preview',
      ev,
      {
        projectPath,
        entityId: 'char-r18',
        requestedName: '赤月夜姬',
        actor: 'author_ui',
      },
    );
    const adultExec = await fakeIpc.invoke<ExecuteEntityRenameIpcResult>(
      'cocreation:entity-rename-execute',
      ev,
      {
        projectPath,
        entityId: 'char-r18',
        newName: '赤月夜姬',
        expectedBaselineHash: adultPreview.baselineHash,
        actor: 'author_ui',
      },
    );
    writeBookProfile(projectPath, 'public_serialized');
    await expect(
      fakeIpc.invoke('cocreation:entity-rename-undo', ev, {
        projectPath,
        patchId: adultExec.undoPatch.patchId,
      }),
    ).rejects.toThrow(/rating-track-blocked/);
    expect(readFileSync(path.join(projectPath, 'project.yaml'), 'utf8')).toContain('赤月夜姬');
  });

  it('P1-1: cocreation:draw-variants-select & draw_variants(commit) allow dual_track_adult chapter commit and block adult->public cross-track writes', async () => {
    const projectPath = createDualTrackProject('closure-r22-p11-');
    const fakeIpc = createFakeIpc();
    const scheduler = new DrawVariantsScheduler();
    const service = createCocreationKernelService({
      drawScheduler: scheduler,
      drawGenerator: async ({ direction }) => `[${direction.label}] 成人间章变体正文。`,
      derivedIndexBus: { publish: () => {} },
      assertWritablePath: () => {},
    });
    disposers.push(
      registerCocreationKernelIpc({
        service,
        ipc: fakeIpc.ipc,
        resolveAuthoritativeSessionMode: () => 'execution',
      }),
    );
    const ev = makeMainFrameEvent();

    // 1. Draw on dual_track_hybrid adult chapter `ch12_5`
    const adultSession1 = await fakeIpc.invoke<DrawVariantsSessionDto>(
      'cocreation:draw-variants-run',
      ev,
      {
        projectPath,
        targetChapterId: 'ch12_5',
        basePrompt: '成人间章变体测试',
        requireAdultTrack: true,
        directions: [
          { label: '方案A', stylePrompt: '深沉' },
          { label: '方案B', stylePrompt: '炽烈' },
        ],
      },
    );
    expect(adultSession1.effectiveRatingTrack).toBe('dual_track_adult');

    // 2. Attempting to write `dual_track_adult` variant into PUBLIC chapter `ch12` MUST reject even if targetChapterId claims `ch12_5`!
    await expect(
      fakeIpc.invoke('cocreation:draw-variants-select', ev, {
        projectPath,
        drawSessionId: adultSession1.drawSessionId,
        winnerVariantId: adultSession1.variants[0]!.variantId,
        targetChapterId: 'ch12_5',
        targetRelativePath: 'chapters/ch12.md',
      }),
    ).rejects.toThrow(/rating-track-blocked/);
    expect(readFileSync(path.join(projectPath, 'chapters', 'ch12.md'), 'utf8')).toContain(
      '顾沉走上石桥',
    );

    // 3. Valid select on adult chapter `ch12_5` with explicit `targetChapterId` succeeds (no false rating-track-blocked)!
    const committedExplicit = await fakeIpc.invoke<SelectDrawVariantIpcResult>(
      'cocreation:draw-variants-select',
      ev,
      {
        projectPath,
        drawSessionId: adultSession1.drawSessionId,
        winnerVariantId: adultSession1.variants[0]!.variantId,
        targetChapterId: 'ch12_5',
        requireAdultTrack: true,
      },
    );
    expect(committedExplicit.ok).toBe(true);
    expect(readFileSync(path.join(projectPath, 'chapters', 'ch12_5.md'), 'utf8')).toContain(
      '[方案A] 成人间章变体正文',
    );

    // 4. Valid select omitting `targetChapterId` but passing `targetRelativePath: 'chapters/ch12_5.md'` auto-derives `ch12_5` and succeeds!
    const adultSession2 = await fakeIpc.invoke<DrawVariantsSessionDto>(
      'cocreation:draw-variants-run',
      ev,
      {
        projectPath,
        targetChapterId: 'ch12_5',
        basePrompt: '二次成人间章抽卡',
        requireAdultTrack: true,
        directions: [
          { label: '方案C', stylePrompt: '克制' },
          { label: '方案D', stylePrompt: '浓烈' },
        ],
      },
    );
    const committedByRelPath = await fakeIpc.invoke<SelectDrawVariantIpcResult>(
      'cocreation:draw-variants-select',
      ev,
      {
        projectPath,
        drawSessionId: adultSession2.drawSessionId,
        winnerVariantId: adultSession2.variants[1]!.variantId,
        targetRelativePath: 'chapters/ch12_5.md',
      },
    );
    expect(committedByRelPath.ok).toBe(true);
    expect(readFileSync(path.join(projectPath, 'chapters', 'ch12_5.md'), 'utf8')).toContain(
      '[方案D] 成人间章变体正文',
    );

    // 5. Agent tool `draw_variants(action="commit")` on shared scheduler:
    //    - blocks committing adult session to public chapter `ch12`
    //    - blocks committing adult session when readContext is bound to public chapter `ch12`
    //    - succeeds when committing adult session to `ch12_5` (even omitting chapterId -> derived from session) with top-level effectEvidence!
    mockSessions.set('sess-draw-commit', { projectPath, permissionMode: 'execution' });
    const sharedAdultSession = await getDefaultDrawVariantsScheduler().draw({
      projectPath,
      targetChapterId: 'ch12_5',
      basePrompt: 'Agent 成人间章抽卡',
      effectiveRatingTrack: 'dual_track_adult',
      requireAdultTrack: true,
      directions: [
        { label: '代理方案1', stylePrompt: '冷冽' },
        { label: '代理方案2', stylePrompt: '温热' },
      ],
      generator: async ({ direction }) => `[${direction.label}] Agent 成人间章落盘正文。`,
    });

    // 5a. Adult session -> public chapter `ch12` MUST reject
    await expect(
      drawVariantsHandler({
        projectDir: projectPath,
        sessionId: 'sess-draw-commit',
        abort: new AbortController().signal,
        params: {
          action: 'commit',
          drawSessionId: sharedAdultSession.drawSessionId,
          winnerVariantId: sharedAdultSession.variants[0]!.variantId,
          chapterId: 'ch12',
        },
      }),
    ).rejects.toThrow(/rating-track-blocked/);
    expect(readFileSync(path.join(projectPath, 'chapters', 'ch12.md'), 'utf8')).toContain(
      '顾沉走上石桥',
    );

    // 5b. Public readContext (bound to ep-12 / ch12) MUST block escalating commit to `ch12_5`
    const publicReadCtx = nativeReadContextSchema.parse({
      version: 1,
      workId: 'r22-dt',
      projectPath,
      sessionId: 'sess-draw-commit',
      originalRequestId: 'req-pub-1',
      target: { episodeId: 'ep-12', targetOrdinal: 0 },
      presentationOrder: { orderedEpisodeIds: ['ep-12', 'ep-12-5'], witnessSha256: 'a'.repeat(64) },
      h: { kind: 'chapter-bounded', targetOrdinal: 0, includeTargetPreEdit: true },
      t: { kind: 'unknown', reason: 'test' },
      pov: { kind: 'author' },
      provenance: { source: 'native-question', questionEntryId: 'q1', answerEntryId: 'a1' },
      contextSha256: 'b'.repeat(64),
    });
    await expect(
      drawVariantsHandler({
        projectDir: projectPath,
        sessionId: 'sess-draw-commit',
        readContext: publicReadCtx,
        abort: new AbortController().signal,
        params: {
          action: 'commit',
          drawSessionId: sharedAdultSession.drawSessionId,
          winnerVariantId: sharedAdultSession.variants[0]!.variantId,
          chapterId: 'ch12_5',
        },
      }),
    ).rejects.toThrow(/rating-track-blocked/);

    // 5c. Legitimate commit omitting chapterId (derives `ch12_5` from session) succeeds & emits top-level effectEvidence!
    const agentCommitRes = await drawVariantsHandler({
      projectDir: projectPath,
      sessionId: 'sess-draw-commit',
      abort: new AbortController().signal,
      params: {
        action: 'commit',
        drawSessionId: sharedAdultSession.drawSessionId,
        winnerVariantId: sharedAdultSession.variants[0]!.variantId,
      },
    });
    expect(agentCommitRes.metadata?.ok).toBe(true);
    expect(agentCommitRes.effectEvidence).toBeDefined();
    expect(readFileSync(path.join(projectPath, 'chapters', 'ch12_5.md'), 'utf8')).toContain(
      '[代理方案1] Agent 成人间章落盘正文',
    );

    // 6. Under non-adult scope (`dual_track_public`), selectDrawVariant MUST reject non-chapter adult targets
    //    (e.g. `settings/r18/forbidden.md` and restricted-frontmatter `settings/characters/restricted-fm.md`)!
    const publicSession = await fakeIpc.invoke<DrawVariantsSessionDto>(
      'cocreation:draw-variants-run',
      ev,
      {
        projectPath,
        targetChapterId: 'ch12',
        basePrompt: '公开章变体测试',
        directions: [
          { label: '公开A', stylePrompt: '克制' },
          { label: '公开B', stylePrompt: '简练' },
        ],
      },
    );
    expect(publicSession.effectiveRatingTrack).toBe('dual_track_public');
    for (const restrictedNonChapter of [
      'settings/r18/forbidden.md',
      'settings/characters/restricted-fm.md',
    ]) {
      await expect(
        fakeIpc.invoke('cocreation:draw-variants-select', ev, {
          projectPath,
          drawSessionId: publicSession.drawSessionId,
          winnerVariantId: publicSession.variants[0]!.variantId,
          targetRelativePath: restrictedNonChapter,
        }),
      ).rejects.toThrow(/rating-track-blocked/);
    }
    expect(
      readFileSync(path.join(projectPath, 'settings', 'r18', 'forbidden.md'), 'utf8'),
    ).toContain('SECRET_R18_SETTING');
    expect(
      readFileSync(path.join(projectPath, 'settings', 'characters', 'restricted-fm.md'), 'utf8'),
    ).toContain('SECRET_FM_SETTING');

    await getSharedCocreationKernelService().evictProjectState(projectPath);
  });
});
