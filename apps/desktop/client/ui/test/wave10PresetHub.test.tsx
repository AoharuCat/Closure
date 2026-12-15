/**
 * Wave 10 Batch 10.2 · 全局知识与预设中心（Craft / Materials / Decon / KbIndexSettings）综合单测。
 *
 * 覆盖：
 * 1. `presetHubApi` 薄封装（缺桥安全兜底、抛错兜底、正常透传）；
 * 2. `CraftPage` 升级为「全局知识与预设中心」：
 *    - 官方指南与题材库（allowAdult 双轨隔离、实时搜索、类目/来源筛选、兄弟 DetailPane 零嵌套 PanelShell、
 *      Markdown 预览、在线编辑覆写 saveOverlay、还原默认 resetOverlay、挂载/置顶到当前书）；
 *    - 写作方法论 Skills（列表预览、SKILL.md 与 references/*.md 切换）；
 *    - 跨书个人预设包（类型含 decon_bundle 筛选、详情预览、带确认删除）；
 *    - 原有手艺卡列表实时搜索 + 手动新建手艺卡 Fluent Dialog；
 * 3. `MaterialsPage` 升级：实时搜索框、全局材料应用内只读 Markdown 预览（含截断翻页）与零嵌套 DetailPane，
 *    以及静态校验 `materials.css` 零 `:not(.fui-` 垫片残留；
 * 4. `DeconJobPanel` 升级：零原生裸 `<button>`、Fluent `<TabList>` 切换、完成任务一键「保存拆书配方包至全局预设库」；
 * 5. `KbIndexSettingsPage` 升级：4 项概览统计卡片、一键跳转「打开全局知识与预设中心」关闭设置并切至 guides Tab，
 *    以及静态校验 4 个受控命名空间 YAML 零 `.orison` 残留且双语键树 1:1 对称。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CraftCardSummary,
  CraftKbDocSummary,
  CraftKbSkillSummary,
  DeconJob,
  DeconJobDetail,
  MaterialSummary,
  PresetHubPackRecord,
} from '@closure/shared-contracts';

vi.mock('../src/shared/i18n/useI18n', () => ({
  useI18n: () => ({
    t: (key: string, vars?: Record<string, string | number>) =>
      key +
      (vars
        ? `:${Object.entries(vars)
            .map(([k, v]) => `${k}=${v}`)
            .join(',')}`
        : ''),
    tArray: () => [],
    ready: true,
  }),
  translate: (_locale: string, key: string) => key,
  detectSystemLocale: () => 'zh-CN',
  availableLocales: ['zh-CN', 'en-US'],
}));

import { presetHubApi } from '../src/shared/api/presetHubApi';
import {
  consumeCraftHubTab,
  readPinnedCraftGuides,
  requestCraftHubTab,
} from '../src/features/craft/craftHubNavigation';
import { CraftPage } from '../src/features/craft/CraftPage';
import { CraftGuideDetail } from '../src/features/craft/CraftGuideDetail';
import { MaterialsPage } from '../src/features/materials/MaterialsPage';
import { DeconJobPanel } from '../src/features/decon/DeconJobPanel';
import { KbIndexSettingsPage } from '../src/features/kb-index/KbIndexSettingsPage';
import { useAppStore } from '../src/shared/store/appStore';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import { useToastStore } from '../src/shared/store/toastStore';

const UI_ROOT = resolve(__dirname, '..');

function docFixture(over: Partial<CraftKbDocSummary> = {}): CraftKbDocSummary {
  return {
    id: 'playbook/xuanhuan-guide',
    title: '玄幻升级爽文手册',
    craftType: 'playbook',
    ratingScope: 'general',
    source: 'bundled',
    hasUserOverlay: false,
    summary: '玄幻升级流的核心循环与开篇钩子',
    tags: ['玄幻', '升级流'],
    genreTags: ['玄幻'],
    relativePath: 'playbook/xuanhuan-guide.md',
    updatedAt: '2026-11-20T08:00:00.000Z',
    ...over,
  };
}

function skillFixture(over: Partial<CraftKbSkillSummary> = {}): CraftKbSkillSummary {
  return {
    skillId: 'world-system-architect',
    name: '世界体系架构师',
    description: '设计力量体系、资源循环与自定义系统表',
    kind: 'methodology',
    produces: 'system-tables',
    appliesTo: ['玄幻', '科幻'],
    referenceFiles: ['custom-system-tables-presets.md'],
    relativePath: 'skills/world-system-architect/SKILL.md',
    ...over,
  };
}

function packFixture(over: Partial<PresetHubPackRecord> = {}): PresetHubPackRecord {
  return {
    packId: 'pack-style-001',
    kind: 'writing_rules',
    name: '冷峻悬疑文风包',
    description: '短句强节奏，禁止抒情注水',
    genreTags: ['悬疑'],
    ratingScope: 'general',
    sourceProjectName: '迷雾档案',
    schemaVersion: 1,
    payload: { tone: 'taut' },
    createdAt: '2026-11-20T08:00:00.000Z',
    updatedAt: '2026-11-20T08:00:00.000Z',
    ...over,
  };
}

function craftCardFixture(over: Partial<CraftCardSummary> = {}): CraftCardSummary {
  return {
    cardId: 'card-001',
    title: '三步递进反差爽点',
    termId: 'term-001',
    termName: '先抑后扬',
    category: 'shuangdian' as unknown as CraftCardSummary['category'],
    status: 'pending_review',
    confidence: 0.91,
    dispute: false,
    staleCount: 0,
    teachingCount: 2,
    materialIds: ['mat-001'],
    tags: ['爽点', '反转'],
    updatedAt: '2026-11-20T08:00:00.000Z',
    ...over,
  };
}

function materialFixture(over: Partial<MaterialSummary> = {}): MaterialSummary {
  return {
    materialId: 'mat-global-001',
    scope: 'global',
    projectId: null,
    kind: 'prose',
    name: '武侠分镜笔记',
    format: 'md',
    medium: 'lecture',
    tier: 'original',
    author: '老胡',
    lang: 'zh',
    originDate: null,
    sourcePath: 'global/wuxia-notes.md',
    status: 'ready',
    charCount: 32000,
    chapterCount: 3,
    chapterMethod: 'regex',
    chapterConfidence: 'high',
    scanned: false,
    nonUtf8: false,
    parseNotes: [],
    ingestedAt: '2026-11-20T08:00:00.000Z',
    ...over,
  };
}

function doneDeconJobFixture(): DeconJobDetail {
  const job: DeconJob = {
    jobId: 'decon-done-001',
    materialRef: 'global:mat-global-001',
    tier: 'fine',
    dimensions: ['qingxu', 'jiegou'],
    status: 'done',
    budget: { totalTokens: null, perPass: {} },
    cost: { totalTokens: 8200, calls: 6, byPass: {}, estimated: false },
    materialContentHash: `sha256:${'a'.repeat(64)}`,
    derivedHash: `sha256:${'b'.repeat(64)}`,
    error: null,
    createdAt: '2026-11-20T08:00:00.000Z',
    updatedAt: '2026-11-20T08:30:00.000Z',
  };
  return {
    job,
    passStates: [
      {
        jobId: job.jobId,
        pass: 'p5:book_reading',
        unit: 'all',
        status: 'done',
        outputRef: 'report:book_reading:all',
        outputHash: null,
        updatedAt: '2026-11-20T08:30:00.000Z',
      },
    ],
    chapterLabels: {},
    fresh: true,
    canon: [
      {
        domain: 'world',
        name: '灵气潮汐',
        payload: { summary: '百年一遇的灵气复苏', evidence: 'exact', anchors: [] } as never,
      },
    ],
    dictionary: null,
    entities: [],
    reviews: [],
    reportCounts: { book_reading: 1 },
  };
}

function collectLeafKeys(obj: unknown, prefix = ''): string[] {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return prefix ? [prefix] : [];
  }
  const out: string[] = [];
  for (const [key, val] of Object.entries(obj as Record<string, unknown>)) {
    const next = prefix ? `${prefix}.${key}` : key;
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      out.push(...collectLeafKeys(val, next));
    } else {
      out.push(next);
    }
  }
  return out.sort();
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  consumeCraftHubTab();
  useToastStore.setState({ toasts: [] });
  useConfirmStore.setState({ confirmOpen: false, confirmOptions: null, confirmResolve: null });
});

afterEach(() => {
  cleanup();
  delete (window as unknown as { closureDesktop?: unknown }).closureDesktop;
});

describe('1. presetHubApi 薄封装安全兜底与透传', () => {
  it('缺桥时全方法返回安全兜底且不抛异常', async () => {
    delete (window as unknown as { closureDesktop?: unknown }).closureDesktop;
    expect(presetHubApi.isCraftKbAvailable()).toBe(false);
    expect(presetHubApi.isPresetHubAvailable()).toBe(false);
    expect(presetHubApi.isGlobalMaterialPreviewAvailable()).toBe(false);

    expect(await presetHubApi.listDocs({ allowAdult: false })).toEqual({
      docs: [],
      totalCount: 0,
      overlayCount: 0,
    });
    expect(await presetHubApi.readDoc({ id: 'x', allowAdult: false })).toMatchObject({
      found: false,
      error: 'bridge-unavailable',
    });
    expect(await presetHubApi.saveOverlay({ id: 'x', markdown: '# hi' })).toMatchObject({
      ok: false,
      error: 'bridge-unavailable',
    });
    expect(await presetHubApi.resetOverlay({ id: 'x' })).toMatchObject({
      ok: false,
      removedOverlay: false,
      error: 'bridge-unavailable',
    });
    expect(await presetHubApi.listSkills()).toEqual({ skills: [] });
    expect(await presetHubApi.readSkill({ skillId: 'character-architect' })).toMatchObject({
      found: false,
      error: 'bridge-unavailable',
    });
    expect(await presetHubApi.listPacks({ allowAdult: false })).toEqual({ packs: [] });
    expect(
      await presetHubApi.savePack({ kind: 'decon_bundle', name: 'P', payload: {} }),
    ).toMatchObject({ ok: false, error: 'bridge-unavailable' });
    expect(await presetHubApi.deletePack({ packId: 'p1' })).toMatchObject({
      ok: false,
      deleted: false,
      error: 'bridge-unavailable',
    });
    expect(await presetHubApi.readGlobalMaterialPreview({ materialId: 'm1' })).toMatchObject({
      found: false,
      truncated: false,
      error: 'bridge-unavailable',
    });
  });

  it('底层 IPC 抛异常时自动捕获并返回结构化失败结果', async () => {
    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      craft: {
        listDocs: vi.fn(async () => {
          throw new Error('disk-io');
        }),
        readDoc: vi.fn(async () => {
          throw new Error('read-boom');
        }),
        saveOverlay: vi.fn(async () => {
          throw new Error('write-boom');
        }),
        resetOverlay: vi.fn(async () => {
          throw new Error('reset-boom');
        }),
        listSkills: vi.fn(async () => {
          throw new Error('skills-boom');
        }),
        readSkill: vi.fn(async () => {
          throw new Error('skill-read-boom');
        }),
      },
      settings: {
        listPacks: vi.fn(async () => {
          throw new Error('packs-boom');
        }),
        savePack: vi.fn(async () => {
          throw new Error('save-pack-boom');
        }),
        deletePack: vi.fn(async () => {
          throw new Error('del-pack-boom');
        }),
        readGlobalMaterialPreview: vi.fn(async () => {
          throw new Error('preview-boom');
        }),
      },
    };
    expect(presetHubApi.isCraftKbAvailable()).toBe(true);
    expect(presetHubApi.isPresetHubAvailable()).toBe(true);
    expect(presetHubApi.isGlobalMaterialPreviewAvailable()).toBe(true);

    expect(await presetHubApi.listDocs()).toEqual({ docs: [], totalCount: 0, overlayCount: 0 });
    expect(await presetHubApi.readDoc({ id: 'a' })).toMatchObject({
      found: false,
      error: 'read-boom',
    });
    expect(await presetHubApi.saveOverlay({ id: 'a', markdown: 'x' })).toMatchObject({
      ok: false,
      error: 'write-boom',
    });
    expect(
      await presetHubApi.savePack({ kind: 'decon_bundle', name: 'x', payload: {} }),
    ).toMatchObject({
      ok: false,
      error: 'save-pack-boom',
    });
    expect(await presetHubApi.readGlobalMaterialPreview({ materialId: 'm' })).toMatchObject({
      found: false,
      error: 'preview-boom',
    });
  });
});

describe('2. CraftPage 全局知识与预设中心（Guides / Skills / Packs / 搜索 / 手动建卡）', () => {
  const listDocsSpy = vi.fn();
  const readDocSpy = vi.fn();
  const saveOverlaySpy = vi.fn();
  const resetOverlaySpy = vi.fn();
  const listSkillsSpy = vi.fn();
  const readSkillSpy = vi.fn();
  const listPacksSpy = vi.fn();
  const deletePackSpy = vi.fn();

  function installCraftHubBridge(docs: CraftKbDocSummary[], packs: PresetHubPackRecord[] = []) {
    listDocsSpy.mockImplementation(async (input?: { allowAdult?: boolean }) => {
      const visible = input?.allowAdult ? docs : docs.filter((d) => d.ratingScope !== 'adult_only');
      return {
        docs: visible,
        totalCount: visible.length,
        overlayCount: visible.filter((d) => d.hasUserOverlay).length,
      };
    });
    readDocSpy.mockImplementation(async (input: { id: string }) => {
      const target = docs.find((d) => d.id === input.id);
      if (!target) return { found: false, error: 'not-found' };
      return {
        found: true,
        doc: target,
        markdown: `# ${target.title}\n\n核心技法正文内容。`,
        bundledMarkdown: `# ${target.title}\n\n官方原始正文。`,
      };
    });
    saveOverlaySpy.mockImplementation(
      async (input: { id: string; title?: string; craftType?: string }) => ({
        ok: true,
        doc: docFixture({
          id: input.id,
          title: input.title ?? '玄幻升级爽文手册',
          craftType: input.craftType ?? 'playbook',
          source: 'user_overlay',
          hasUserOverlay: true,
        }),
      }),
    );
    resetOverlaySpy.mockResolvedValue({
      ok: true,
      removedOverlay: true,
      doc: docFixture({ hasUserOverlay: false }),
    });
    listSkillsSpy.mockResolvedValue({
      skills: [
        skillFixture(),
        skillFixture({
          skillId: 'character-architect',
          name: '角色架构师',
          referenceFiles: [],
        }),
      ],
    });
    readSkillSpy.mockImplementation(async (input: { skillId: string; referenceFile?: string }) => ({
      found: true,
      skill: skillFixture({ skillId: input.skillId }),
      markdown: `# ${input.skillId}\n\n方法论主文档。`,
      referenceMarkdown: input.referenceFile
        ? `## ${input.referenceFile}\n\n系统表预设参考。`
        : undefined,
    }));
    listPacksSpy.mockResolvedValue({ packs });
    deletePackSpy.mockImplementation(async (input: { packId: string }) => ({
      ok: true,
      deleted: true,
      packId: input.packId,
    }));

    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      onCraftChanged: () => () => {},
      craft: {
        craftCardList: vi.fn(async () => []),
        craftTermList: vi.fn(async () => []),
        craftMergeReviewList: vi.fn(async () => []),
        craftDistillStatus: vi.fn(async () => []),
        onCraftDistillProgress: () => () => {},
        listDocs: listDocsSpy,
        readDoc: readDocSpy,
        saveOverlay: saveOverlaySpy,
        resetOverlay: resetOverlaySpy,
        listSkills: listSkillsSpy,
        readSkill: readSkillSpy,
      },
      assets: { listMaterials: vi.fn(async () => []), onMaterialChanged: () => () => {} },
      settings: {
        listPacks: listPacksSpy,
        savePack: vi.fn(async () => ({ ok: true })),
        deletePack: deletePackSpy,
        readGlobalMaterialPreview: vi.fn(async () => ({
          found: false,
          materialId: '',
          truncated: false,
        })),
      },
    };
  }

  function seedCraftStore(
    options: {
      allowAdult?: boolean;
      cards?: CraftCardSummary[];
      craftTab?: 'queue' | 'all' | 'rejected' | 'terms';
    } = {},
  ) {
    const projectPath = 'C:/books/book-one';
    useAppStore.setState({
      currentProject: { projectId: 'p-001', name: '仙途问剑', path: projectPath, type: 'novel' },
      resolvedLocale: 'zh-CN',
      activePage: 'craft',
      mainView: 'page',
      projectWritingRulesByPath: {
        [projectPath.toLowerCase()]: {
          bookDistributionProfile: options.allowAdult ? 'adult_native_r18' : 'public_serialized',
        },
      },
    } as never);
    useAppStore.setState({
      craftTab: options.craftTab ?? 'queue',
      craftCards: options.cards ?? [],
      craftCardsLoaded: true,
      craftCardsLoading: false,
      craftCardsError: null,
      craftTerms: [],
      craftTermsLoaded: true,
      craftMergeReviews: [],
      craftMergeReviewsLoaded: true,
      craftCardDetailId: null,
      craftCardDetail: null,
      craftActiveMergeReviewId: null,
      craftMaterialFilter: null,
      craftTagFilter: [],
      craftDistillLedgers: [],
      craftDistillProgress: {},
    } as never);
  }

  it('官方指南与题材库：全龄隐藏 adult_only、兄弟 DetailPane 零嵌套、编辑覆写/还原默认/挂载当前书', async () => {
    const docs = [
      docFixture(),
      docFixture({
        id: 'playbook/r18-romance',
        title: '成人专属题材指南',
        ratingScope: 'adult_only',
      }),
      docFixture({
        id: 'kaogu/tang-costume',
        title: '唐代服饰考据',
        craftType: 'kaogu',
        source: 'user_research',
        hasUserOverlay: true,
      }),
    ];
    installCraftHubBridge(docs);
    seedCraftStore({ allowAdult: false });
    requestCraftHubTab('guides');

    const { container } = render(<CraftPage />);

    await waitFor(() => {
      expect(
        container.querySelector('[data-craft-guide-id="playbook/xuanhuan-guide"]'),
      ).not.toBeNull();
    });
    // 全龄 Fail-Closed：不展示 adult_only 文档，且 listDocs 收到 allowAdult: false
    expect(listDocsSpy).toHaveBeenCalledWith(expect.objectContaining({ allowAdult: false }));
    expect(container.querySelector('[data-craft-guide-id="playbook/r18-romance"]')).toBeNull();

    // 实时筛选 craftType
    const typeSelect = container.querySelector(
      '[data-craft-guides-type-filter="true"]',
    ) as HTMLSelectElement;
    fireEvent.change(typeSelect, { target: { value: 'kaogu' } });
    expect(container.querySelector('[data-craft-guide-id="kaogu/tang-costume"]')).not.toBeNull();
    expect(container.querySelector('[data-craft-guide-id="playbook/xuanhuan-guide"]')).toBeNull();
    fireEvent.change(typeSelect, { target: { value: 'all' } });

    // 点击指南打开右侧独立 DetailPane（与 PanelShell 同级，严禁嵌套 PanelShell！）
    fireEvent.click(container.querySelector('[data-craft-guide-id="kaogu/tang-costume"]')!);
    await waitFor(() => {
      expect(container.querySelector('[data-craft-guide-markdown="true"]')?.textContent).toContain(
        '核心技法正文内容',
      );
    });
    expect(container.querySelectorAll('.closure-panel .closure-panel')).toHaveLength(0);

    // 一键挂载到当前书
    fireEvent.click(container.querySelector('[data-craft-guide-action="toggle-pin"]')!);
    expect(readPinnedCraftGuides('C:/books/book-one')).toContain('kaogu/tang-costume');

    // 在线编辑并保存为全局覆写
    fireEvent.click(container.querySelector('[data-craft-guide-action="edit-overlay"]')!);
    const mdTextarea = container.querySelector(
      '[data-craft-overlay-field="markdown"]',
    ) as HTMLTextAreaElement;
    fireEvent.change(mdTextarea, { target: { value: '# 唐代服饰考据\n\n已修订版笔记。' } });
    fireEvent.click(container.querySelector('[data-craft-guide-action="save-overlay"]')!);
    await waitFor(() => {
      expect(saveOverlaySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'kaogu/tang-costume',
          markdown: '# 唐代服饰考据\n\n已修订版笔记。',
        }),
      );
    });

    // 一键还原官方默认
    fireEvent.click(container.querySelector('[data-craft-guide-action="reset-overlay"]')!);
    await waitFor(() => {
      expect(resetOverlaySpy).toHaveBeenCalledWith({
        id: 'kaogu/tang-costume',
        allowAdult: false,
        locale: 'zh-CN',
        projectDir: 'C:/books/book-one',
      });
    });

    // 切换 R18 作品后传 allowAdult: true 并放行 adult_only 文档
    cleanup();
    seedCraftStore({ allowAdult: true });
    requestCraftHubTab('guides');
    const r18View = render(<CraftPage />);
    await waitFor(() => {
      expect(
        r18View.container.querySelector('[data-craft-guide-id="playbook/r18-romance"]'),
      ).not.toBeNull();
    });
    expect(listDocsSpy).toHaveBeenCalledWith(expect.objectContaining({ allowAdult: true }));
  });

  it('写作方法论（Skills）：展示技能列表并支持在主文档与 references/*.md 之间切换预览', async () => {
    installCraftHubBridge([]);
    seedCraftStore();
    requestCraftHubTab('skills');

    const { container } = render(<CraftPage />);

    await waitFor(() => {
      expect(
        container.querySelector('[data-craft-skill-id="world-system-architect"]'),
      ).not.toBeNull();
    });
    fireEvent.click(container.querySelector('[data-craft-skill-id="world-system-architect"]')!);
    await waitFor(() => {
      expect(container.querySelector('[data-craft-skill-markdown="true"]')?.textContent).toContain(
        '方法论主文档',
      );
    });
    expect(container.querySelectorAll('.closure-panel .closure-panel')).toHaveLength(0);

    fireEvent.click(
      container.querySelector('[data-craft-skill-doc="custom-system-tables-presets.md"]')!,
    );
    await waitFor(() => {
      expect(readSkillSpy).toHaveBeenCalledWith({
        skillId: 'world-system-architect',
        referenceFile: 'custom-system-tables-presets.md',
      });
      expect(container.querySelector('[data-craft-skill-markdown="true"]')?.textContent).toContain(
        '系统表预设参考',
      );
    });
  });

  it('跨书个人预设包：支持按 decon_bundle 筛选并带确认删除', async () => {
    const packs = [
      packFixture(),
      packFixture({
        packId: 'pack-decon-002',
        kind: 'genre_bundle',
        name: '诡秘拆书配方包',
        payload: { bundleOrigin: 'decon_bundle', tier: 'fine' },
      }),
    ];
    installCraftHubBridge([], packs);
    seedCraftStore();
    requestCraftHubTab('packs');

    const { container } = render(<CraftPage />);
    await waitFor(() => {
      expect(container.querySelector('[data-craft-pack-id="pack-decon-002"]')).not.toBeNull();
    });

    const kindSelect = container.querySelector(
      '[data-craft-packs-kind-filter="true"]',
    ) as HTMLSelectElement;
    fireEvent.change(kindSelect, { target: { value: 'decon_bundle' } });
    expect(container.querySelector('[data-craft-pack-id="pack-decon-002"]')).not.toBeNull();
    expect(container.querySelector('[data-craft-pack-id="pack-style-001"]')).toBeNull();

    fireEvent.click(container.querySelector('[data-craft-pack-id="pack-decon-002"]')!);
    await waitFor(() => {
      expect(container.querySelector('[data-craft-pack-detail="pack-decon-002"]')).not.toBeNull();
    });

    fireEvent.click(container.querySelector('[data-craft-pack-action="delete"]')!);
    expect(useConfirmStore.getState().confirmOpen).toBe(true);
    await act(async () => {
      useConfirmStore.getState().resolveConfirm(true);
    });
    await waitFor(() => {
      expect(deletePackSpy).toHaveBeenCalledWith({ packId: 'pack-decon-002' });
    });
  });

  it('手艺卡列表实时搜索 + 手动新建手艺卡弹窗保存至全局覆写', async () => {
    installCraftHubBridge([]);
    seedCraftStore({
      craftTab: 'all',
      cards: [
        craftCardFixture({ cardId: 'card-a', title: '三步递进反差爽点' }),
        craftCardFixture({ cardId: 'card-b', title: '悬疑草蛇灰线伏笔', tags: ['悬疑'] }),
      ],
    });

    const { container } = render(<CraftPage />);
    const searchInput = container.querySelector(
      '[data-craft-search="true"] input, input[data-craft-search="true"]',
    ) as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: '草蛇灰线' } });
    expect(container.textContent).toContain('悬疑草蛇灰线伏笔');
    expect(container.textContent).not.toContain('三步递进反差爽点');

    fireEvent.click(container.querySelector('[data-craft-action="new-card"]')!);
    await waitFor(() => {
      expect(document.querySelector('[data-craft-new-card-dialog="true"]')).not.toBeNull();
    });
    const titleInput = document.querySelector('[data-craft-new-field="title"]') as HTMLInputElement;
    const condensedInput = document.querySelector(
      '[data-craft-new-field="condensed"]',
    ) as HTMLTextAreaElement;
    fireEvent.change(titleInput, { target: { value: '开篇黄金三章钩子' } });
    fireEvent.change(condensedInput, {
      target: { value: '第一章亮身份，第二章立危机，第三章给回报。' },
    });
    fireEvent.click(document.querySelector('[data-craft-new-action="submit"]')!);

    await waitFor(() => {
      expect(saveOverlaySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          title: '开篇黄金三章钩子',
          ratingScope: 'general',
        }),
      );
    });
  });
});

describe('3. MaterialsPage 搜索 + 全局 .md 只读预览 + materials.css 零垫片', () => {
  it('顶部搜索过滤 + 全局材料应用内 Markdown 预览与截断续载 + 零嵌套 PanelShell', async () => {
    const previewSpy = vi.fn(async (input: { offsetChars?: number }) => {
      if ((input.offsetChars ?? 0) === 0) {
        return {
          found: true,
          materialId: 'mat-global-001',
          name: '武侠分镜笔记',
          content: '# 第一节\n\n刀光剑影开场。',
          totalChars: 40,
          truncated: true,
        };
      }
      return {
        found: true,
        materialId: 'mat-global-001',
        name: '武侠分镜笔记',
        content: '\n\n## 第二节\n\n续载正文。',
        totalChars: 40,
        truncated: false,
      };
    });

    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      globalMaterialLibraryStatus: vi.fn(async () => ({ ok: true, state: 'ready', count: 2 })),
      assets: {
        listMaterials: vi.fn(async () => []),
        getMaterial: vi.fn(async () => null),
        onMaterialChanged: () => () => {},
      },
      settings: { readGlobalMaterialPreview: previewSpy },
    };

    useAppStore.setState({
      currentProject: { projectId: 'p-1', name: 'P1', path: '/p1', type: 'novel' },
      resolvedLocale: 'zh-CN',
      activePage: 'materials',
      mainView: 'page',
    } as never);
    useAppStore.setState({
      materialsScope: 'global',
      materialsListLoadedFor: 'global',
      materialsList: [
        materialFixture({ materialId: 'mat-global-001', name: '武侠分镜笔记' }),
        materialFixture({ materialId: 'mat-global-002', name: '古代官制速查' }),
      ],
      materialsListLoading: false,
      materialsListError: null,
      materialDetailId: null,
      materialDetail: null,
    } as never);

    const { container } = render(<MaterialsPage />);
    const searchInput = container.querySelector(
      '[data-materials-search="true"] input, input[data-materials-search="true"]',
    ) as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: '武侠' } });
    expect(container.querySelector('[data-material-id="mat-global-001"]')).not.toBeNull();
    expect(container.querySelector('[data-material-id="mat-global-002"]')).toBeNull();

    // 点击「打开派生 .md」触发应用内只读预览
    fireEvent.click(screen.getByRole('button', { name: 'materials.action.openDerived' }));
    await waitFor(() => {
      expect(
        container.querySelector('[data-materials-global-preview="mat-global-001"]'),
      ).not.toBeNull();
      expect(
        container.querySelector('[data-materials-preview-content="true"]')?.textContent,
      ).toContain('刀光剑影开场');
    });
    // 严格同级 DetailPane：零嵌套 PanelShell
    expect(container.querySelectorAll('.closure-panel .closure-panel')).toHaveLength(0);

    // 点击继续加载更多
    fireEvent.click(container.querySelector('[data-materials-preview-more="true"]')!);
    await waitFor(() => {
      expect(
        container.querySelector('[data-materials-preview-content="true"]')?.textContent,
      ).toContain('续载正文');
    });
  });

  it('materials.css 已彻底清零遗留 :not(.fui-) 垫片', () => {
    const css = readFileSync(resolve(UI_ROOT, 'src/features/materials/materials.css'), 'utf8');
    expect(css).not.toContain(':not(.fui-');
  });
});

describe('4. DeconJobPanel Fluent v9 迁移与一键保存拆书配方包', () => {
  it('完成态拆书任务全部控件归 Fluent v9 且可一键保存 decon_bundle 预设包', async () => {
    const savePackSpy = vi.fn(async (input: { name: string }) => ({
      ok: true,
      pack: packFixture({ packId: 'pack-decon-saved', kind: 'genre_bundle', name: input.name }),
    }));
    const detail = doneDeconJobFixture();

    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      decon: {
        deconGet: vi.fn(async () => detail),
        deconReports: vi.fn(async () => ({ fresh: true, list: [], report: null })),
        deconProducts: vi.fn(async () => ({ fresh: true, products: [] })),
      },
      craft: { craftCardList: vi.fn(async () => []) },
      settings: { savePack: savePackSpy },
    };

    useAppStore.setState({
      currentProject: { projectId: 'p-1', name: '测试新书', path: 'C:/books/test', type: 'novel' },
    } as never);
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      projectWritingRulesByPath: {
        'c:/books/test': { bookDistributionProfile: 'public_serialized' },
      },
      deconSelectedJobId: detail.job.jobId,
      deconDetail: detail,
      deconDetailLoading: false,
      deconDetailError: null,
      deconOutputTab: 'reading',
      deconReportMetas: [],
      deconReportMetasLoadedFor: detail.job.jobId,
      deconReportCache: {},
      deconProgress: {},
      deconProducts: {},
    } as never);

    const { container } = render(
      <DeconJobPanel materialNames={{ 'mat-global-001': '凡人修仙样本' }} />,
    );

    // Fluent TabList 与零原生裸 button 守卫
    expect(container.querySelector('.fui-TabList [data-decon-tab="canon"]')).not.toBeNull();
    const rawNonFluentButtons = Array.from(container.querySelectorAll('button')).filter(
      (btn) =>
        !btn.className.includes('fui-Button') &&
        !btn.className.includes('fui-ToggleButton') &&
        !btn.className.includes('fui-Tab'),
    );
    expect(rawNonFluentButtons).toHaveLength(0);

    // 一键保存拆书配方包至全局预设库
    fireEvent.click(container.querySelector('[data-decon-action="save-preset-pack"]')!);
    await waitFor(() => {
      expect(savePackSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'decon_bundle',
          ratingScope: 'general',
          payload: expect.objectContaining({
            bundleOrigin: 'decon_bundle',
            deconJobId: 'decon-done-001',
            canonCount: 1,
          }),
        }),
      );
    });
    expect(
      useToastStore.getState().toasts.some((t) => t.message.includes('decon.output.savePackDone')),
    ).toBe(true);
  });
});

describe('5. KbIndexSettingsPage 知识库概览统计、直达入口与双语 i18n 洁净守卫', () => {
  it('展示内置指南/AI研究/个人覆写/跨书预设包统计，点击直达按钮关闭设置并跳至 guides Tab', async () => {
    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      craft: {
        listDocs: vi.fn(async () => ({
          docs: [
            ...Array.from({ length: 34 }, (_, i) =>
              docFixture({ id: `bundled-${i}`, source: 'bundled' }),
            ),
            docFixture({ id: 'research-1', source: 'user_research' }),
            docFixture({ id: 'research-2', source: 'user_research' }),
          ],
          totalCount: 36,
          overlayCount: 3,
        })),
      },
      settings: {
        listPacks: vi.fn(async () => ({
          packs: [
            packFixture({ packId: 'p1' }),
            packFixture({ packId: 'p2' }),
            packFixture({ packId: 'p3' }),
            packFixture({ packId: 'p4' }),
          ],
        })),
      },
    };

    useAppStore.setState({
      currentProject: { projectId: 'p-1', name: '新书', path: 'C:/books/a', type: 'novel' },
      settingsDialogOpen: true,
      activePage: 'overview',
      indexStatus: null,
      indexLoading: false,
      indexError: null,
      indexRebuilding: null,
      fetchIndexStatus: vi.fn(async () => undefined),
      watchLocalEmbedding: () => () => {},
    } as never);

    const { container } = render(<KbIndexSettingsPage t={(key) => key} />);

    await waitFor(() => {
      expect(
        container.querySelector('[data-kb-overview="bundled"] .kb-index-tile-value')?.textContent,
      ).toBe('34');
      expect(
        container.querySelector('[data-kb-overview="research"] .kb-index-tile-value')?.textContent,
      ).toBe('2');
      expect(
        container.querySelector('[data-kb-overview="overlays"] .kb-index-tile-value')?.textContent,
      ).toBe('3');
      expect(
        container.querySelector('[data-kb-overview="packs"] .kb-index-tile-value')?.textContent,
      ).toBe('4');
    });

    fireEvent.click(container.querySelector('[data-kb-action="open-preset-hub"]')!);
    expect(useAppStore.getState().settingsDialogOpen).toBe(false);
    expect(useAppStore.getState().activePage).toBe('craft');
    expect(consumeCraftHubTab()).toBe('guides');
  });

  it('受控域 YAML（craft / decon，含 materials 与 kbIndex）零 .orison 路径暴露且 zh-CN / en-US 键树 1:1 严格对称', () => {
    for (const ns of ['craft', 'decon'] as const) {
      const zhRaw = readFileSync(resolve(UI_ROOT, `src/shared/i18n/zh-CN/${ns}.yaml`), 'utf8');
      const enRaw = readFileSync(resolve(UI_ROOT, `src/shared/i18n/en-US/${ns}.yaml`), 'utf8');
      expect(zhRaw.toLowerCase()).not.toContain('.orison');
      expect(enRaw.toLowerCase()).not.toContain('.orison');
      const zhKeys = collectLeafKeys(parseYaml(zhRaw));
      const enKeys = collectLeafKeys(parseYaml(enRaw));
      expect(zhKeys).toEqual(enKeys);
    }
  });
});

describe('6. Wave 10 视觉对比度与异步乱序取消守卫回归（#891 / #897）', () => {
  it('手艺中心与视觉词典设置页彻底消除浅色白字白底 Badge（appearance="outline" + color="subtle"）', () => {
    const targets = [
      'src/features/craft/CraftGuidesView.tsx',
      'src/features/craft/CraftGuideDetail.tsx',
      'src/features/craft/CraftPacksView.tsx',
      'src/features/craft/CraftPackDetail.tsx',
      'src/features/craft/CraftSkillsView.tsx',
      'src/features/craft/CraftSkillDetail.tsx',
      'src/shared/components/settings/StudioDictionarySettingsPage.tsx',
    ];
    for (const rel of targets) {
      const src = readFileSync(resolve(UI_ROOT, rel), 'utf8');
      const badgeTags = src.match(/<Badge\b[^>]*>/gs) ?? [];
      for (const tag of badgeTags) {
        const hasOutline = /appearance=(?:"outline"|\{[^}]*'outline')/.test(tag);
        const hasSubtle = /color=(?:"subtle"|\{[^}]*'subtle')/.test(tag);
        expect(
          hasOutline && hasSubtle,
          `${rel} contains low-contrast outline+subtle Badge: ${tag}`,
        ).toBe(false);
      }
    }
  });

  it('CraftPage 异步乱序守卫：快速切换 allowAdult 时慢旧响应不得覆写新状态', async () => {
    let resolveSlowR18!: (value: {
      docs: CraftKbDocSummary[];
      totalCount: number;
      overlayCount: number;
    }) => void;
    let resolveFastGeneral!: (value: {
      docs: CraftKbDocSummary[];
      totalCount: number;
      overlayCount: number;
    }) => void;

    const listDocsSpy = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSlowR18 = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFastGeneral = resolve;
          }),
      );

    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      onCraftChanged: () => () => {},
      craft: {
        craftCardList: vi.fn(async () => []),
        craftTermList: vi.fn(async () => []),
        craftMergeReviewList: vi.fn(async () => []),
        craftDistillStatus: vi.fn(async () => []),
        onCraftDistillProgress: () => () => {},
        listDocs: listDocsSpy,
        listSkills: vi.fn(async () => ({ skills: [] })),
      },
      assets: { listMaterials: vi.fn(async () => []), onMaterialChanged: () => () => {} },
      settings: { listPacks: vi.fn(async () => ({ packs: [] })) },
    };

    const projectPath = 'C:/books/race-test';
    useAppStore.setState({
      currentProject: { projectId: 'p-race', name: '竞态测试书', path: projectPath, type: 'novel' },
      resolvedLocale: 'zh-CN',
      activePage: 'craft',
      mainView: 'page',
      projectWritingRulesByPath: {
        [projectPath.toLowerCase()]: { bookDistributionProfile: 'adult_native_r18' },
      },
      craftTab: 'queue',
      craftCards: [],
      craftCardsLoaded: true,
      craftTerms: [],
      craftTermsLoaded: true,
      craftMergeReviews: [],
      craftMergeReviewsLoaded: true,
      craftDistillLedgers: [],
      craftDistillProgress: {},
    } as never);
    requestCraftHubTab('guides');

    const { container } = render(<CraftPage />);
    await waitFor(() => expect(listDocsSpy).toHaveBeenCalledTimes(1));

    // 在首个慢响应未返回前切换为全龄模式，触发第 2 次 listDocs
    act(() => {
      useAppStore.setState({
        projectWritingRulesByPath: {
          [projectPath.toLowerCase()]: { bookDistributionProfile: 'public_serialized' },
        },
      } as never);
    });
    await waitFor(() => expect(listDocsSpy).toHaveBeenCalledTimes(2));

    // 第 2 次（新全龄）先返回
    await act(async () => {
      resolveFastGeneral({
        docs: [
          docFixture({
            id: 'playbook/general-fresh',
            title: '全龄最新指南',
            ratingScope: 'general',
          }),
        ],
        totalCount: 1,
        overlayCount: 0,
      });
    });
    await waitFor(() => {
      expect(
        container.querySelector('[data-craft-guide-id="playbook/general-fresh"]'),
      ).not.toBeNull();
    });

    // 第 1 次（旧慢 R18）晚返回：必须被 reqSeqRef 丢弃，绝不覆盖当前全龄列表
    await act(async () => {
      resolveSlowR18({
        docs: [
          docFixture({ id: 'playbook/r18-stale', title: '过时旧指南', ratingScope: 'adult_only' }),
        ],
        totalCount: 1,
        overlayCount: 0,
      });
    });
    expect(
      container.querySelector('[data-craft-guide-id="playbook/general-fresh"]'),
    ).not.toBeNull();
    expect(container.querySelector('[data-craft-guide-id="playbook/r18-stale"]')).toBeNull();
  });

  it('CraftGuideDetail 异步乱序守卫：快速切换 docId 时慢旧文档不得覆写新文档内容', async () => {
    let resolveSlowA!: (value: {
      found: boolean;
      doc?: CraftKbDocSummary;
      markdown?: string;
    }) => void;
    let resolveFastB!: (value: {
      found: boolean;
      doc?: CraftKbDocSummary;
      markdown?: string;
    }) => void;

    const readDocSpy = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSlowA = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFastB = resolve;
          }),
      );

    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      craft: { readDoc: readDocSpy },
    };

    const onTogglePin = vi.fn();
    const onDocMutated = vi.fn();

    const { container, rerender } = render(
      <CraftGuideDetail
        docId="doc-a"
        allowAdult={false}
        isPinned={false}
        hasProject
        onTogglePin={onTogglePin}
        onDocMutated={onDocMutated}
      />,
    );
    await waitFor(() => expect(readDocSpy).toHaveBeenCalledTimes(1));

    // 快速切到 doc-b
    rerender(
      <CraftGuideDetail
        docId="doc-b"
        allowAdult={false}
        isPinned={false}
        hasProject
        onTogglePin={onTogglePin}
        onDocMutated={onDocMutated}
      />,
    );
    await waitFor(() => expect(readDocSpy).toHaveBeenCalledTimes(2));

    // doc-b 先返回
    await act(async () => {
      resolveFastB({
        found: true,
        doc: docFixture({ id: 'doc-b', title: '新文档B' }),
        markdown: '# 新文档B\n\n这是正确的新正文。',
      });
    });
    await waitFor(() => {
      expect(container.querySelector('[data-craft-guide-detail="doc-b"]')).not.toBeNull();
      expect(container.querySelector('[data-craft-guide-markdown="true"]')?.textContent).toContain(
        '这是正确的新正文',
      );
    });

    // doc-a 晚返回：必须被 reqSeqRef 丢弃
    await act(async () => {
      resolveSlowA({
        found: true,
        doc: docFixture({ id: 'doc-a', title: '旧文档A' }),
        markdown: '# 旧文档A\n\n这是不该出现的过期正文。',
      });
    });
    expect(container.querySelector('[data-craft-guide-detail="doc-b"]')).not.toBeNull();
    expect(container.querySelector('[data-craft-guide-markdown="true"]')?.textContent).toContain(
      '这是正确的新正文',
    );
    expect(
      container.querySelector('[data-craft-guide-markdown="true"]')?.textContent,
    ).not.toContain('过期正文');
  });
});
