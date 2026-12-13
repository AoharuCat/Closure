import { afterEach, describe, expect, it } from 'vitest';
import * as yaml from 'yaml';
import { assetCardTypeSchema, fieldMetadataSchema } from '@closure/shared-contracts';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';
import {
  READ_TOOLS,
  assertToolAllowed,
  classifyTool,
  filterToolsForPolicy,
  shouldBlockWriteBeforeFirstAnswer,
  shouldBlockWriteForPendingQuestion,
  stricterMode,
  type SessionPermissionMode,
} from '../src/runtime/toolPolicy';
import {
  RENAMABLE_ENTITY_KINDS,
  executeEntityRename,
  previewEntityRename,
  type EntityRenameStorage,
} from '../src/runtime/entityRenameEngine';
import { safeEntityRenameInputSchema } from '../src/tool/safe-entity-rename';
import { METHODOLOGY_PRODUCES_VOCABULARY } from '../src/skill/methodology';

afterEach(() => {
  registry.__clearForTest();
});

function createInMemoryStorage(files: Record<string, string>): {
  storage: EntityRenameStorage;
  files: Record<string, string>;
} {
  const store = { ...files };
  return {
    files: store,
    storage: {
      readText: async (relPath) => store[relPath],
      writeText: async (relPath, content) => {
        store[relPath] = content;
      },
      listChapterFiles: async () =>
        Object.keys(store).filter((p) => p.startsWith('chapters/') && p.endsWith('.md')),
      listSettingFiles: async () =>
        Object.keys(store).filter((p) => p.startsWith('settings/') && p.endsWith('.md')),
    },
  };
}

describe('Wave 10 Line 5 — toolPolicy hardening (S1-P0-3 / S1-P0-6) & 8-type rename version sync (S4-P1-1 / S1-P1-5)', () => {
  it('[S1-P0-3] classifies promote_research_cache as write and blocks it outside execution/auto and during active methodology write gates', () => {
    registerBuiltinTools();
    const allTools = registry.all();

    expect(READ_TOOLS.has('promote_research_cache')).toBe(false);
    expect(classifyTool('promote_research_cache')).toBe('write');

    for (const nonExecMode of [
      'readonly',
      'discussion',
      'suggest',
    ] as const satisfies readonly SessionPermissionMode[]) {
      const visibleIds = new Set(
        filterToolsForPolicy({
          tools: allTools,
          sessionMode: nonExecMode,
          sessionRole: 'primary',
        }).map((t) => t.id),
      );
      expect(visibleIds.has('promote_research_cache')).toBe(false);
      expect(() =>
        assertToolAllowed({
          toolName: 'promote_research_cache',
          sessionMode: nonExecMode,
          sessionRole: 'primary',
        }),
      ).toThrow(/requires an authorized execution scope/);
    }

    for (const execMode of [
      'execution',
      'auto',
    ] as const satisfies readonly SessionPermissionMode[]) {
      expect(() =>
        assertToolAllowed({
          toolName: 'promote_research_cache',
          sessionMode: execMode,
          sessionRole: 'primary',
        }),
      ).not.toThrow();
    }

    // Active skill with explicit allowlist must NOT bypass allowlist for promote_research_cache
    expect(() =>
      assertToolAllowed({
        toolName: 'promote_research_cache',
        sessionMode: 'execution',
        activeSkillAllowedTools: ['recall_story'],
        sessionRole: 'primary',
      }),
    ).toThrow(/not allowed by active skill/);

    // Methodology Rule A & R8 must block promote_research_cache
    expect(
      shouldBlockWriteForPendingQuestion({
        toolName: 'promote_research_cache',
        hasPendingQuestion: true,
        activeSkillKind: 'methodology',
      }),
    ).toBe(true);
    expect(
      shouldBlockWriteBeforeFirstAnswer({
        toolName: 'promote_research_cache',
        activeSkillKind: 'methodology',
        activeSkillProduces: METHODOLOGY_PRODUCES_VOCABULARY[0],
        answeredAskAuthorCount: 0,
      }),
    ).toBe(true);
  });

  it('[S1-P0-6] enforces write gating on start_batch/end_batch and strict readonly blocking on deep_inquiry_start/propose_visual_generation/set_participation_gear', () => {
    registerBuiltinTools();
    const allTools = registry.all();

    // start_batch & end_batch are WRITE_TOOLS
    expect(classifyTool('start_batch')).toBe('write');
    expect(classifyTool('end_batch')).toBe('write');
    for (const nonExecMode of [
      'readonly',
      'discussion',
      'suggest',
    ] as const satisfies readonly SessionPermissionMode[]) {
      expect(() =>
        assertToolAllowed({
          toolName: 'start_batch',
          sessionMode: nonExecMode,
          sessionRole: 'primary',
        }),
      ).toThrow(/requires an authorized execution scope/);
      expect(() =>
        assertToolAllowed({
          toolName: 'end_batch',
          sessionMode: nonExecMode,
          sessionRole: 'primary',
        }),
      ).toThrow(/requires an authorized execution scope/);
    }
    for (const execMode of [
      'execution',
      'auto',
    ] as const satisfies readonly SessionPermissionMode[]) {
      expect(() =>
        assertToolAllowed({
          toolName: 'start_batch',
          sessionMode: execMode,
          sessionRole: 'primary',
        }),
      ).not.toThrow();
      expect(() =>
        assertToolAllowed({ toolName: 'end_batch', sessionMode: execMode, sessionRole: 'primary' }),
      ).not.toThrow();
    }

    // Monotonic readonly rank: readonly MUST tighten discussion
    expect(stricterMode('discussion', 'readonly')).toBe('readonly');
    expect(stricterMode('readonly', 'discussion')).toBe('readonly');
    expect(stricterMode('execution', 'readonly')).toBe('readonly');
    expect(stricterMode('execution', 'discussion')).toBe('discussion');

    // deep_inquiry_start, propose_visual_generation, set_participation_gear MUST be forbidden in readonly
    const readonlyVisible = new Set(
      filterToolsForPolicy({
        tools: allTools,
        sessionMode: 'readonly',
        sessionRole: 'primary',
      }).map((t) => t.id),
    );
    for (const toolName of [
      'deep_inquiry_start',
      'propose_visual_generation',
      'set_participation_gear',
    ] as const) {
      expect(readonlyVisible.has(toolName), `${toolName} must be hidden in readonly`).toBe(false);
      expect(() =>
        assertToolAllowed({ toolName, sessionMode: 'readonly', sessionRole: 'primary' }),
      ).toThrow(/forbidden in readonly mode/);
      // Even when sessionMode is execution or discussion, activeSkillPermission: 'readonly' MUST block them
      expect(() =>
        assertToolAllowed({
          toolName,
          sessionMode: 'discussion',
          activeSkillPermission: 'readonly',
          sessionRole: 'primary',
        }),
      ).toThrow(/forbidden in readonly mode/);
      expect(() =>
        assertToolAllowed({
          toolName,
          sessionMode: 'execution',
          activeSkillPermission: 'readonly',
          sessionRole: 'primary',
        }),
      ).toThrow(/forbidden in readonly mode/);
    }

    // discussion / suggest / execution / auto continue to allow proposal-only tools
    for (const nonReadonlyMode of [
      'discussion',
      'suggest',
      'execution',
      'auto',
    ] as const satisfies readonly SessionPermissionMode[]) {
      expect(() =>
        assertToolAllowed({
          toolName: 'deep_inquiry_start',
          sessionMode: nonReadonlyMode,
          sessionRole: 'primary',
        }),
      ).not.toThrow();
      expect(() =>
        assertToolAllowed({
          toolName: 'propose_visual_generation',
          sessionMode: nonReadonlyMode,
          sessionRole: 'primary',
        }),
      ).not.toThrow();
      expect(() =>
        assertToolAllowed({
          toolName: 'set_participation_gear',
          sessionMode: nonReadonlyMode,
          sessionRole: 'primary',
        }),
      ).not.toThrow();
    }
  });

  it('[S4-P1-1 & S1-P1-5] supports all 8 asset card types in safe_entity_rename and bumps meta.version + touched field_metadata.*.version on commit', async () => {
    expect([...RENAMABLE_ENTITY_KINDS]).toEqual([...assetCardTypeSchema.options, 'codex']);
    for (const kind of ['visual_motif', 'golden_finger', 'location', 'codex'] as const) {
      expect(
        safeEntityRenameInputSchema.safeParse({
          action: 'preview',
          entityId: 'card-1',
          kind,
          newName: '新名称',
        }).success,
      ).toBe(true);
    }

    const initialProjectYaml = yaml.stringify({
      meta: { name: '测试作品', version: 3, updated_at: '2026-01-01T00:00:00.000Z' },
      field_metadata: {
        asset_cards: {
          version: 4,
          source: 'user',
          locked: false,
          dependsOn: [],
          stale: false,
          lastSyncedAt: '2026-01-01T00:00:00.000Z',
        },
        outline: { version: 2, source: 'user', locked: false, dependsOn: [], stale: false },
        scene_graph: { version: 7, source: 'user', locked: false, dependsOn: [], stale: false },
      },
      asset_cards: [
        {
          id: 'gf-1',
          type: 'golden_finger',
          name: '星核沙漏',
          summary: '星核沙漏可逆转十秒时间。',
        },
        {
          id: 'vm-1',
          type: 'visual_motif',
          name: '赤月残影',
          summary: '赤月残影在决战夜浮现。',
        },
      ],
      outline_v2: {
        phases: [{ id: 'p1', title: '星核沙漏觉醒' }],
      },
      promise_registry: {
        promises: [{ id: 'pr-1', title: '星核沙漏的代价' }],
      },
      scene_graph: {
        nodes: [{ id: 'sc-1', title: '无关场景', summary: '不涉及任何实体' }],
      },
    });

    const { storage, files } = createInMemoryStorage({ 'project.yaml': initialProjectYaml });
    const preview = await previewEntityRename({
      projectPath: 'C:/tmp/wave10-rename-test',
      target: { entityId: 'gf-1', kind: 'golden_finger' },
      requestedName: '时序星盘',
      actor: 'author_ui',
      storage,
    });
    expect(preview.blockers).toEqual([]);
    expect(preview.entity.kind).toBe('golden_finger');

    const exec = await executeEntityRename({
      projectPath: 'C:/tmp/wave10-rename-test',
      target: { entityId: 'gf-1', kind: 'golden_finger' },
      newName: '时序星盘',
      expectedBaselineHash: preview.baselineHash,
      permissionMode: 'execution',
      actor: 'author_ui',
      storage,
    });
    expect(exec.ok).toBe(true);

    const updated = yaml.parse(files['project.yaml']) as {
      meta: { version: number; updated_at: string };
      field_metadata: Record<
        string,
        {
          version: number;
          source: string;
          locked: boolean;
          dependsOn: unknown[];
          stale: boolean;
          lastSyncedAt?: string;
        }
      >;
      asset_cards: Array<{ id: string; name: string }>;
    };
    expect(updated.asset_cards.find((c) => c.id === 'gf-1')?.name).toBe('时序星盘');
    expect(updated.meta.version).toBe(4);
    expect(updated.meta.updated_at).not.toBe('2026-01-01T00:00:00.000Z');
    // Touched creative fields MUST bump version, stamp lastSyncedAt, and conform to fieldMetadataSchema
    // even when field_metadata.<field> (e.g. promise_registry) did not previously exist in project.yaml.
    for (const key of ['asset_cards', 'outline', 'promise_registry', 'scene_graph'] as const) {
      expect(() => fieldMetadataSchema.parse(updated.field_metadata[key])).not.toThrow();
    }
    expect(updated.field_metadata.asset_cards.version).toBe(5);
    expect(updated.field_metadata.asset_cards.lastSyncedAt).not.toBe('2026-01-01T00:00:00.000Z');
    expect(updated.field_metadata.outline.version).toBe(3);
    expect(updated.field_metadata.promise_registry.version).toBe(1);
    expect(updated.field_metadata.promise_registry.source).toBe('user');
    // Untouched creative fields MUST NOT have their version bumped
    expect(updated.field_metadata.scene_graph.version).toBe(7);

    // Also verify visual_motif card rename succeeds
    const vmPreview = await previewEntityRename({
      projectPath: 'C:/tmp/wave10-rename-test',
      target: { entityId: 'vm-1', kind: 'visual_motif' },
      requestedName: '绯月纹章',
      actor: 'author_ui',
      storage,
    });
    expect(vmPreview.blockers).toEqual([]);
    expect(vmPreview.entity.kind).toBe('visual_motif');
  });
});
