import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { WorkflowRuntime } from '@closure/desktop-agent';
import type { PiNativeOperationRoleConfig } from '@closure/shared-contracts';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import type { GenerateFn } from '../../../../agent/src/nodes/llm-node';
import {
  PRE_WRITE_READY_CREATIVE_PHILOSOPHY,
  PRE_WRITE_READY_STYLE_MARKDOWN,
  PRE_WRITE_READY_WRITING_RULES,
  PRE_WRITE_STYLE_MARKDOWN_PATH,
  withPreWriteReadyProtagonist,
} from './preWriteReadyFixture';

export function createTwoEpisodeProjectWithOnlyCh1(dir: string) {
  const projectId = ensureProject({
    name: 'Brand-New Ch2 Final Review',
    type: 'novel',
    localFingerprint: dir,
    path: dir,
  }).projectId;
  const doc = createEmptyProjectDocument('Brand-New Ch2 Final Review');
  doc.meta.id = 'durable-work-fixture';
  doc.meta.project_id = projectId;
  doc.meta.theme = '战地黑魔少';
  Object.assign(doc, {
    creative_brief: {
      rawRequirement: '夜袭渡口与停机',
      genre: 'fantasy',
      creative_philosophy: PRE_WRITE_READY_CREATIVE_PHILOSOPHY,
    },
    world_setting: { premise: '战地魔导航空中队守卫旧石拱桥渡口' },
    outline_v2: {
      central_conflict: '守住旧石拱桥与一号机',
      main_goal: '抵御北岸夜猎手突袭',
      phases: [{ id: 'p1', title: '第一卷', goal: '夜袭渡口与停机' }],
    },
    asset_cards: [
      withPreWriteReadyProtagonist({
        id: 'protag',
        type: 'character',
        name: '米拉',
        tier: 'core',
        summary: '机械师兼僚机',
        narrative: { storyFunction: 'protagonist' },
        desireAndBottomline: { coreDesire: '护住长机与渡口' },
        personality: { coreTraits: ['克制', '沉稳'] },
      }),
    ],
    episode_outlines: [
      { id: 'ep-1', index: 0, title: '第一战', core_event: '前序遭遇战' },
      { id: 'ep-2', index: 1, title: '寒鸦落云', core_event: '夜袭渡口与一号机停机' },
    ],
    scene_graph: {
      nodes: [
        { id: 'sc-1', episodeId: 'ep-1', storyTime: 0, presentationOrder: { chapter: 0, pos: 0 } },
        { id: 'sc-2', episodeId: 'ep-2', storyTime: 1, presentationOrder: { chapter: 1, pos: 0 } },
      ],
      edges: [],
      lines: [],
    },
    promise_registry: { promises: [], beats: [], version: 0 },
    novel: {
      chapters: [
        {
          id: '第01章',
          title: '第01章',
          sort_order: 0,
          episodeRefs: ['ep-1'],
          sections: [{ id: '第01章-section', sort_order: 0, content_file: 'chapters/第01章.md' }],
        },
      ],
      story_decisions: [],
    },
  });
  mkdirSync(join(dir, 'chapters'), { recursive: true });
  mkdirSync(join(dir, 'settings'), { recursive: true });
  writeFileSync(
    join(dir, 'chapters', '第01章.md'),
    '---\norder: 0\n---\n\n# 第01章\n\n前章正文。',
    'utf8',
  );
  writeFileSync(
    join(dir, 'settings', 'writing-rules.json'),
    JSON.stringify(PRE_WRITE_READY_WRITING_RULES),
    'utf8',
  );
  writeFileSync(join(dir, PRE_WRITE_STYLE_MARKDOWN_PATH), PRE_WRITE_READY_STYLE_MARKDOWN, 'utf8');
  saveProject(dir, doc);
  writeFileSync(join(dir, 'project.yaml'), JSON.stringify(doc, null, 2), 'utf8');
  return { projectId };
}

const ROLE_SLOTS = [
  'dispatch',
  'plan-review',
  'writer-draft',
  'writer-selfcheck',
  'review-judge',
  'multi-review',
  'revision-guard',
  'route-judge',
  'extraction',
] as const;

export function buildChainRoles(
  runtime: WorkflowRuntime,
): Record<string, PiNativeOperationRoleConfig> {
  const c = runtime.captureChapterRoleToolCandidates('execution');
  const mk = (
    slot: PiNativeOperationRoleConfig['slot'],
    toolCandidates: PiNativeOperationRoleConfig['toolCandidates'],
  ): PiNativeOperationRoleConfig => ({
    slot,
    toolCandidates,
    permissionMode: 'discussion',
    maxRounds: 30,
  });
  const roles = Object.fromEntries(ROLE_SLOTS.map((s) => [s, mk(s, c[s] ?? [])]));
  roles.director = mk('dispatch', c.director);
  roles['chain-mutation'] = mk('dispatch', c['chain-mutation']);
  return roles;
}

const jsonStop = (payload: unknown) => ({
  finishReason: 'stop' as const,
  content: JSON.stringify(payload),
});

export function makeLeaderAndChainResponder(
  routeDecision: 'accept_as_truth' | 'escalate_user',
  writeArgs: Record<string, unknown>,
): GenerateFn {
  let leaderRound = 0;
  const isAccept = routeDecision === 'accept_as_truth';
  return async (_messages, system) => {
    if (system.includes('Owned final-review parent')) {
      leaderRound++;
      if (leaderRound === 1) {
        const rcArgs = {
          question: '选择阅读范围',
          readContextChoices: [
            {
              episodeId: 'ep-2',
              selection: { version: 1, hBoundary: 'target-chapter', pov: 'author' },
            },
          ],
        };
        return {
          finishReason: 'tool_use',
          content: '',
          toolCalls: [{ id: 'ask-rc-ch2', name: 'ask_author', arguments: JSON.stringify(rcArgs) }],
        };
      }
      if (leaderRound === 2) {
        return {
          finishReason: 'tool_use',
          content: '',
          toolCalls: [
            { id: 'write-ch2-call', name: 'write_chapter', arguments: JSON.stringify(writeArgs) },
          ],
        };
      }
      return { finishReason: 'stop', content: '已完成写章暂停交付。' };
    }
    if (system.includes('你是导演'))
      return jsonStop({ infoRelease: [], emotion: { points: [] }, atomicEdits: null });
    if (system.includes('规划审核'))
      return jsonStop({ verdict: 'pass', summary: '规划卡可写', findings: [] });
    if (system.includes('路由判决'))
      return jsonStop({ decision: routeDecision, reason: isAccept ? '终稿通过' : '需人工裁决' });
    if (system.includes('压缩提取器'))
      return jsonStop({
        storyTime: 1,
        title: '寒鸦落云',
        synopsis: '夜袭渡口与一号机停机',
        worldPatches: [],
        foreshadowDeltas: [],
        arcDeltas: [],
        timelineEvents: [],
        emotionDelta: null,
        end: true,
      });
    if (system.includes('新实体与角色关系候选提取器'))
      return jsonStop({ entityCandidates: [], relationshipChanges: [], end: true });
    if (system.includes('Reader-Audit') || system.includes('审核')) {
      const warnDim = [
        {
          name: 'consistency',
          findings: [
            {
              severity: 'warn',
              quote: '夜袭渡口的火光照亮河岸。',
              location: '第1段',
              explanation: '需确认节奏',
            },
          ],
        },
      ];
      return jsonStop({
        verdict: isAccept ? 'pass' : 'warn',
        summary: '审稿完成',
        dimensions: isAccept ? [] : warnDim,
        reasons: ['通过审校'],
      });
    }
    return jsonStop({
      title: '第02章',
      text: '---\norder: 1\n---\n\n# 第02章\n\n夜袭渡口的火光照亮河岸，长机强启超载压向北侧石拱桥。',
      wordCount: 2800,
      chapterId: 'ep-2',
    });
  };
}

export function withReadonlyDurableDb<T>(dir: string, fn: (db: Database.Database) => T): T {
  const db = new Database(join(dir, '.closure', 'runtime', 'pi-durable.sqlite'), {
    readonly: true,
  });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

export function readWorkbenchCheckpointRow(dir: string, requestId: string) {
  return withReadonlyDurableDb(dir, (db) => {
    const row = db
      .prepare('SELECT record_json FROM closure_pi_workbench_checkpoints WHERE request_id=?')
      .get(requestId) as { record_json: string } | undefined;
    return row
      ? (JSON.parse(row.record_json) as { status: string; preOid?: string; postOid?: string })
      : undefined;
  });
}

export function readCurrentRow(dir: string, parentId: string) {
  return withReadonlyDurableDb(
    dir,
    (db) =>
      db
        .prepare(
          'SELECT status, claim_id FROM closure_pi_chapter_current WHERE parent_session_id=?',
        )
        .get(parentId) as { status: string; claim_id: string | null },
  );
}
