import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  mergeObjectStringsWithAuthorPreserve,
  preserveCardPatchWithBaseline,
  preserveFieldObjectWithBaseline,
} from '../main/ipc/toolHandlers/storySyncAuthorPreserve';
import { loadGroundedDrawContextForProject } from '../main/runtime/cocreationKernelRuntimeHelpers';
import { CocreationKernelService } from '../main/runtime/cocreationKernelService';
import type { ResolvedSecurityScope } from '@closure/shell-core/security/securityAndScopeMiddleware';

const tmpDirs: string[] = [];
function makeTmpProject(prefix = 'closure-w4a-shell-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function writeProjectYaml(dir: string, doc: Record<string, unknown>): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'project.yaml'), YAML.stringify(doc), 'utf-8');
}

function makeScope(
  projectDir: string,
  opts?: { allowAdult?: boolean; sandbox?: boolean },
): ResolvedSecurityScope {
  const allowAdult = opts?.allowAdult === true;
  const sandbox = opts?.sandbox === true;
  return {
    operationName: 'cocreation:draw-variants-run',
    operationKind: 'billing',
    projectDir,
    executionPolicy: {
      mode: sandbox ? 'showcase-readonly' : 'normal',
      allowWrite: !sandbox,
      allowBilling: !sandbox,
    },
    permission: {
      requestedMode: 'execution',
      effectiveMode: 'execution',
      allowDirectWrite: !sandbox,
    },
    ratingTrack: {
      track: allowAdult ? 'dual_track_adult' : 'all_ages',
      allowAdult,
      source: 'test',
    },
  } as unknown as ResolvedSecurityScope;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Wave 4A N3-A (Shell): storySyncAuthorPreserve Empty-Overwrite Guard', () => {
  it('preserves existing non-empty strings and arrays when story_sync emits "" or []', () => {
    const cur = {
      id: 'char-lin',
      summary: '冷静克制的北境调查员',
      tags: ['主角', '调查员'],
      details: { motto: '不信传言，只信物证', skills: ['追踪'] },
    };
    const inc = {
      id: 'char-lin',
      summary: '   ',
      tags: [],
      details: { motto: '', skills: [] },
    };

    // With baseline
    const resWithBase = mergeObjectStringsWithAuthorPreserve(
      'asset_cards.char-lin',
      structuredClone(cur),
      cur,
      inc,
      true,
    );
    expect(resWithBase.ok).toBe(true);
    if (resWithBase.ok) {
      expect(resWithBase.merged.summary).toBe('冷静克制的北境调查员');
      expect(resWithBase.merged.tags).toEqual(['主角', '调查员']);
      expect((resWithBase.merged.details as Record<string, unknown>).motto).toBe(
        '不信传言，只信物证',
      );
      expect((resWithBase.merged.details as Record<string, unknown>).skills).toEqual(['追踪']);
    }

    // Without baseline via preserveCardPatchWithBaseline
    const cardNoBase = preserveCardPatchWithBaseline(undefined, cur, 'char-lin', inc, false);
    expect(cardNoBase.ok).toBe(true);
    if (cardNoBase.ok) {
      expect(cardNoBase.data.summary).toBe('冷静克制的北境调查员');
      expect(cardNoBase.data.tags).toEqual(['主角', '调查员']);
    }

    // Without baseline via preserveFieldObjectWithBaseline
    const fieldNoBase = preserveFieldObjectWithBaseline(
      undefined,
      'world_setting',
      'world_setting',
      { premise: '九塔封隙', taboos: ['禁谈旧纪'] },
      { premise: '', taboos: [] },
      false,
    );
    expect(fieldNoBase.ok).toBe(true);
    if (fieldNoBase.ok) {
      expect(fieldNoBase.merged.premise).toBe('九塔封隙');
      expect(fieldNoBase.merged.taboos).toEqual(['禁谈旧纪']);
    }

    // Explicit author clear keys still work
    const explicitClear = mergeObjectStringsWithAuthorPreserve(
      'asset_cards.char-lin',
      cur,
      cur,
      { summary: '', tags: [] },
      true,
      { explicitClearKeys: new Set(['summary']) },
    );
    expect(explicitClear.ok).toBe(true);
    if (explicitClear.ok) {
      expect(explicitClear.merged.summary).toBe('');
      expect(explicitClear.merged.tags).toEqual(['主角', '调查员']);
    }
  });
});

describe('Wave 4A N4 (Shell): Grounded Scene Anchor Bundle & Lightweight next_beat_cards', () => {
  const sampleProjectDoc = {
    schema_version: 2,
    meta: {
      id: 'work-n4',
      name: '雾港档案',
      type: 'novel',
      version: 2,
      created_at: '2026-12-13T00:00:00.000Z',
      updated_at: '2026-12-13T00:00:00.000Z',
    },
    storyboard: { shots: [] },
    creative_brief: {
      rawRequirement: '冷峻悬疑推理：雾港失踪怀表与二人试探。',
      core_selling_point: '雾港失踪怀表与心防博弈',
      tone: '冷峻悬疑',
    },
    novel: {
      chapters: [
        {
          id: 'ch-01',
          title: '第一章',
          file: 'chapters/ch-01.md',
          sort_order: 1,
          episodeRefs: ['ep-01'],
        },
      ],
    },
    episode_outlines: [
      { id: 'ep-01', index: 1, title: '雾夜访客', purpose: '引出失踪怀表与二人试探' },
    ],
    asset_cards: [
      {
        id: 'char-lin',
        type: 'character',
        name: '林渊',
        summary: '北境调查员',
        tags: [],
        relationships: [],
        sourceRefs: [],
        status: 'active',
        identity: { aliases: ['阿渊'] },
      },
      {
        id: 'char-su',
        type: 'character',
        name: '苏微',
        summary: '古董鉴定师',
        tags: [],
        relationships: [],
        sourceRefs: [],
        status: 'active',
      },
      {
        id: 'char-r18',
        type: 'character',
        name: '密室禁客',
        summary: '成人支线角色',
        tags: ['adult_only'],
        relationships: [],
        sourceRefs: [],
        status: 'active',
      },
    ],
    relationship_graph: {
      nodes: [
        { id: 'n-lin', assetCardId: 'char-lin', label: '林渊', type: 'character', locked: false },
        { id: 'n-su', assetCardId: 'char-su', label: '苏微', type: 'character', locked: false },
        {
          id: 'n-r18',
          assetCardId: 'char-r18',
          label: '密室禁客',
          type: 'character',
          locked: false,
        },
      ],
      edges: [
        {
          id: 'e-1',
          from: 'n-lin',
          to: 'n-su',
          relationType: 'rivalry',
          label: '互相试探',
          emotionalOpenness: 'guarded',
          sourceRefs: [],
          locked: false,
        },
        {
          id: 'e-r18',
          from: 'n-lin',
          to: 'n-r18',
          relationType: 'secret',
          label: '成人暗线',
          emotionalOpenness: 'open',
          sourceRefs: [],
          locked: false,
        },
      ],
      version: 1,
      updatedBy: 'user',
    },
    scene_graph: {
      nodes: [
        {
          id: 'sc-01',
          lineTags: ['main'],
          title: '码头旧酒馆',
          summary: '二人借怀表试探彼此底细',
          role: 'normal',
          episodeId: 'ep-01',
          storyTime: 1,
          presentationOrder: { chapter: 1, pos: 0 },
          assetRefs: ['char-lin', 'char-su'],
          location_refs: [],
          craftBlueprint: {
            goal: '试探苏微是否持有怀表',
            relationAdvanceCap: 'probe_only',
            relationAdvanceCapNote: '只留悬念不破防',
          },
        },
      ],
      edges: [],
      lines: [],
    },
    promise_registry: {
      promises: [
        {
          id: 'prom-watch',
          title: '停摆的铜怀表',
          summary: '案发现场遗落的停摆怀表',
          category: 'mystery',
          status: 'open',
          importance: 0.9,
        },
        {
          id: 'prom-r18',
          title: '禁闭密约',
          summary: '成人支线密约',
          category: 'secret',
          status: 'open',
          tags: ['adult_only'],
          importance: 0.9,
        },
      ],
      beats: [
        {
          id: 'beat-1',
          promiseId: 'prom-watch',
          kind: 'plant',
          sceneRef: 'sc-01',
          episodeId: 'ep-01',
        },
      ],
    },
  };

  it('builds compact 400-600 token grounded scene anchors and enforces all_ages dual-track & 00000 zero-write', async () => {
    const dir = makeTmpProject('closure-n4-anchors-');
    writeProjectYaml(dir, sampleProjectDoc);

    const grounded = await loadGroundedDrawContextForProject({
      projectPath: dir,
      targetChapterId: 'ch-01',
      effectiveRatingTrack: 'all_ages',
      mode: 'next_beat_cards',
      includeSceneAnchors: true,
    });
    expect(grounded.sceneAnchorsMarkdown).toBeTruthy();
    expect(grounded.sceneAnchorsMarkdown).toContain('林渊(char-lin)');
    expect(grounded.sceneAnchorsMarkdown).toContain('prom-watch:停摆的铜怀表');
    expect(grounded.sceneAnchorsMarkdown).toContain('关系推进阀门');
    expect(grounded.sceneAnchorsMarkdown).toContain('在场心防开合');
    // Dual-track isolation: adult character, edge & promise must never leak under all_ages
    expect(grounded.sceneAnchorsMarkdown).not.toContain('密室禁客');
    expect(grounded.sceneAnchorsMarkdown).not.toContain('禁闭密约');
    expect(grounded.knownCharacters?.map((c) => c.id)).toEqual(['char-lin', 'char-su']);

    // 00000 sandbox check: zero SQLite or hindsight files created
    const sandboxDir = path.join(dir, '00000');
    writeProjectYaml(sandboxDir, sampleProjectDoc);
    const sbGrounded = await loadGroundedDrawContextForProject({
      projectPath: sandboxDir,
      targetChapterId: 'ch-01',
      effectiveRatingTrack: 'all_ages',
      includeSceneAnchors: true,
    });
    expect(sbGrounded.sceneAnchorsMarkdown).toContain('林渊(char-lin)');
    expect(fs.existsSync(path.join(sandboxDir, '.closure', 'hindsight.sqlite'))).toBe(false);
    expect(fs.existsSync(path.join(sandboxDir, '.closure', 'project.sqlite'))).toBe(false);
  });

  it('runs lightweight generateNextBeatCards & runDrawVariants(next_beat_cards) with character whitelist & guards', async () => {
    const dir = makeTmpProject('closure-n4-svc-');
    writeProjectYaml(dir, sampleProjectDoc);

    const runner = vi.fn(async ({ system }: { system: string }) => {
      expect(system).toContain('prom-watch:停摆的铜怀表');
      expect(system).toContain('probe_only');
      return JSON.stringify([
        {
          title: '假意试探怀表',
          beatSummary: '阿渊借递茶试探苏微对怀表的反应，同时压住情绪防线。',
          involvedCharacterIds: ['阿渊', '苏微'],
          hookPromiseId: 'prom-watch',
          emotionShift: '戒备→暗流微动',
          respectsAdvanceCap: true,
        },
        {
          title: '意外闯入者',
          beatSummary: '路人甲推门报信打断对话。',
          involvedCharacterIds: ['char-lin', '未登记码头恶霸'],
          emotionShift: '紧绷→警觉',
          respectsAdvanceCap: true,
        },
        {
          title: '留缝撤离',
          beatSummary: '苏微留下一枚线索铜扣后转身离去。',
          involvedCharacterIds: ['char-su', 'char-lin'],
          hookPromiseId: 'prom-watch',
          emotionShift: '疏离→半掩悬念',
          respectsAdvanceCap: true,
        },
      ]);
    });

    const service = new CocreationKernelService({ nextBeatCardsRunner: runner });
    const session = await service.runDrawVariants(
      {
        projectPath: dir,
        targetChapterId: 'ch-01',
        mode: 'next_beat_cards',
        variantCount: 3,
        basePrompt: '给我 3 条不破阀门的下一步剧情走向',
      },
      makeScope(dir),
    );
    expect(runner).toHaveBeenCalledTimes(1);
    expect(session.nextBeatCards).toHaveLength(3);
    expect(session.nextBeatCards?.[0]?.involvedCharacterIds).toEqual(['char-lin', 'char-su']);
    expect(session.nextBeatCards?.[0]?.unknownCharactersFlagged).toBeUndefined();
    expect(session.nextBeatCards?.[1]?.involvedCharacterIds).toEqual(['char-lin']);
    expect(session.nextBeatCards?.[1]?.unknownCharactersFlagged).toEqual(['未登记码头恶霸']);
    expect(session.variants).toHaveLength(3);

    // 00000 sandbox must fail closed
    await expect(
      service.generateNextBeatCards(
        { projectPath: dir, basePrompt: 'test' },
        makeScope(dir, { sandbox: true }),
      ),
    ).rejects.toThrow(/showcase-sandbox-readonly/);

    // adult request on all_ages track must fail closed
    await expect(
      service.generateNextBeatCards(
        { projectPath: dir, basePrompt: 'test', requireAdultTrack: true },
        makeScope(dir, { allowAdult: false }),
      ),
    ).rejects.toThrow(/rating-track-blocked/);
  });
});
