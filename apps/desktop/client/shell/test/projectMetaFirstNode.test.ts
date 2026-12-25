/**
 * CR-28（dogfood R2）wiring：project:save-meta / project:ensure-document 的「全新文档
 * 首写」路径在 yaml 落地后挂 git 首节点（commitProjectCreateNode）；存量文档不挂；首
 * 节点失败不阻塞创建（yaml 已成功落盘不能被翻成 {ok:false}——NewProjectDialog 会把
 * 它当创建失败弹错）。
 *
 * gitIpc 整体 mock（首节点真语义在 gitFirstNode.test.ts 用真 isomorphic-git 钉）；
 * local-bff 用真包（纯 fs）；electron 只 mock 本文件触到的面（ipcMain/dialog/
 * BrowserWindow.getAllWindows——notifyUI 走它）。
 */
import { existsSync, mkdirSync } from 'node:fs';
import { rmBestEffort } from './rmBestEffort';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, loadProject, saveProject } from '../main/sync';

const { handle, commitProjectCreateNode, noteSemanticCheckpointCommitted } = vi.hoisted(() => ({
  handle: vi.fn(),
  commitProjectCreateNode: vi.fn(async () => ({ committed: true })),
  noteSemanticCheckpointCommitted: vi.fn(),
}));

vi.mock('electron', () => ({
  ipcMain: { handle },
  dialog: { showOpenDialog: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../main/ipc/gitIpc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../main/ipc/gitIpc')>()),
  commitProjectCreateNode,
}));
vi.mock('../main/ipc/backupScheduler', () => ({
  noteSemanticCheckpointCommitted,
}));

import { registerProjectMetaIpc } from '../main/ipc/projectMetaIpc';
import { allowPath } from '@closure/shell-core/core/pathGuard';

const TEST_ROOT = path.join(process.cwd(), 'test-tmp-meta-first-node');

type MetaHandler = (
  event: unknown,
  projectDir: string,
  meta: Record<string, unknown>,
) => Promise<{ ok: boolean; error?: string }>;
const mainFrame = { isDestroyed: () => false };
const mainEvent = {
  sender: { id: 1, mainFrame, isDestroyed: () => false },
  senderFrame: mainFrame,
};

function pickHandler(channel: string): MetaHandler {
  const call = handle.mock.calls.find(([c]) => c === channel);
  if (!call) throw new Error(`handler not registered: ${channel}`);
  return call[1] as unknown as MetaHandler;
}

function freshProject(name: string): string {
  const dir = path.join(TEST_ROOT, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

describe('project:save-meta / ensure-document → git 首节点 wiring（CR-28）', () => {
  beforeEach(() => {
    handle.mockReset();
    commitProjectCreateNode.mockReset();
    commitProjectCreateNode.mockResolvedValue({ committed: true });
    noteSemanticCheckpointCommitted.mockReset();
    rmBestEffort(TEST_ROOT);
    allowPath(TEST_ROOT);
    registerProjectMetaIpc();
  });

  afterEach(() => {
    rmBestEffort(TEST_ROOT);
  });

  it('save-meta 全新目录（无 project.yaml）→ 首写落地后挂首节点', async () => {
    const dir = freshProject('新建小说');
    const handler = pickHandler('project:save-meta');

    const result = await handler(mainEvent, dir, { name: '新建小说', type: 'novel' });

    expect(result).toEqual({ ok: true });
    expect(existsSync(path.join(dir, 'project.yaml'))).toBe(true);
    expect(commitProjectCreateNode).toHaveBeenCalledTimes(1);
    expect(commitProjectCreateNode).toHaveBeenCalledWith(dir);
    expect(noteSemanticCheckpointCommitted).toHaveBeenCalledTimes(1);
    expect(noteSemanticCheckpointCommitted).toHaveBeenCalledWith(dir);
  });

  it('save-meta 存量目录（project.yaml 已在）→ 不挂首节点（meta 更新不偷节点）', async () => {
    const dir = freshProject('存量项目');
    saveProject(dir, createEmptyProjectDocument('存量项目', 'novel') as any);
    const handler = pickHandler('project:save-meta');

    const result = await handler(mainEvent, dir, { name: '改名' });

    expect(result).toEqual({ ok: true });
    expect(commitProjectCreateNode).not.toHaveBeenCalled();
  });

  it('首节点失败不阻塞创建：commitProjectCreateNode 拒绝 → save-meta 仍 ok:true（yaml 已落盘）', async () => {
    const dir = freshProject('失败不阻塞');
    commitProjectCreateNode.mockRejectedValue(new Error('git boom'));
    const handler = pickHandler('project:save-meta');

    const result = await handler(mainEvent, dir, { name: '失败不阻塞', type: 'novel' });

    expect(result).toEqual({ ok: true });
    expect(existsSync(path.join(dir, 'project.yaml'))).toBe(true);
  });

  it('ensure-document 全新目录 → 也挂首节点（save-meta 半途失败后的补救路径）', async () => {
    const dir = freshProject('补救路径');
    const handler = pickHandler('project:ensure-document');

    const result = await handler(mainEvent, dir, { name: '补救路径', type: 'novel' });

    expect(result).toEqual({ ok: true });
    expect(commitProjectCreateNode).toHaveBeenCalledTimes(1);
    expect(commitProjectCreateNode).toHaveBeenCalledWith(dir);
  });

  it('ensure-document 存量目录 → 早退不挂首节点', async () => {
    const dir = freshProject('已有文档');
    saveProject(dir, createEmptyProjectDocument('已有文档', 'novel') as any);
    const handler = pickHandler('project:ensure-document');

    const result = await handler(mainEvent, dir, { name: '已有文档' });

    expect(result).toEqual({ ok: true });
    expect(commitProjectCreateNode).not.toHaveBeenCalled();
  });

  it('save-meta 全新目录携带 creativePreferences → 写入 project.yaml.creative_preferences 且后续保存不覆盖', async () => {
    const dir = freshProject('带工作方式');
    const handler = pickHandler('project:save-meta');
    const initialPrefs = {
      outline_depth: 'volume',
      arc_timing: 'upfront',
      world_depth: 'shell',
      character_depth: 'framework',
    };

    const result = await handler(mainEvent, dir, {
      name: '带工作方式',
      type: 'novel',
      creativePreferences: initialPrefs,
    });

    expect(result).toEqual({ ok: true });
    expect(loadProject(dir)?.creative_preferences).toEqual(initialPrefs);

    await handler(mainEvent, dir, {
      name: '带工作方式-改名',
      creativePreferences: {
        outline_depth: 'chapter',
        arc_timing: 'as_you_go',
        world_depth: 'upfront',
        character_depth: 'full',
      },
    });
    expect(loadProject(dir)?.creative_preferences).toEqual(initialPrefs);
  });

  it('save-meta 新建项目完整持久化 creativePreferences.post_write_depth（仅 full | adaptive）并剔除非法档位', async () => {
    const handler = pickHandler('project:save-meta');
    const dirAdaptive = freshProject('新建智能分档');
    const resAdaptive = await handler(mainEvent, dirAdaptive, {
      name: '新建智能分档',
      type: 'novel',
      creativePreferences: {
        outline_depth: 'volume',
        post_write_depth: 'adaptive',
      },
    });
    expect(resAdaptive).toEqual({ ok: true });
    expect(loadProject(dirAdaptive)?.creative_preferences).toEqual({
      outline_depth: 'volume',
      post_write_depth: 'adaptive',
    });

    const dirInvalid = freshProject('非法写后档位拦截');
    const resInvalid = await handler(mainEvent, dirInvalid, {
      name: '非法写后档位拦截',
      type: 'novel',
      creativePreferences: {
        outline_depth: 'skeleton',
        post_write_depth: 'compact',
      },
    });
    expect(resInvalid).toEqual({ ok: true });
    expect(loadProject(dirInvalid)?.creative_preferences).toEqual({
      outline_depth: 'skeleton',
    });
  });

  it('save-meta 新建全年龄与 R18 项目时自动预置推荐世界观防崩护栏，且绝不覆盖用户已自定义护栏', async () => {
    const publicDir = freshProject('新建全年龄');
    const r18Dir = freshProject('新建R18');
    const handler = pickHandler('project:save-meta');

    await handler(mainEvent, publicDir, {
      name: '新建全年龄',
      type: 'novel',
      creativeBrief: { rawRequirement: '修仙升级', genreTags: ['修仙'] },
    });
    const publicDoc = loadProject(publicDir) as Record<string, any>;
    expect(publicDoc.world_setting?.world_guardrails?.presetPackId).toBe('male-progression');
    expect(
      publicDoc.world_setting?.world_guardrails?.rationalAntagonistAndAntiSycophancy?.enabled,
    ).toBe(true);
    expect(publicDoc.world_setting?.world_guardrails?.powerAndMapGuard?.enabled).toBe(true);
    expect(existsSync(path.join(publicDir, 'settings', 'writing-rules.json'))).toBe(true);

    await handler(mainEvent, r18Dir, {
      name: '新建R18',
      type: 'novel',
      projectContentMode: 'r18',
    });
    const r18Doc = loadProject(r18Dir) as Record<string, any>;
    expect(r18Doc.world_setting?.world_guardrails?.presetPackId).toBe('r18-persona-tension');
    expect(r18Doc.world_setting?.world_guardrails?.romanceAndPersonaGuard?.enabled).toBe(true);
    expect(
      r18Doc.world_setting?.world_guardrails?.romanceAndPersonaGuard?.intimacyPersonaAnchor,
    ).toBeTruthy();

    // Custom user guardrails must never be overwritten on subsequent saves
    r18Doc.world_setting.world_guardrails.presetPackId = 'user-custom-pack';
    saveProject(r18Dir, r18Doc as any);
    await handler(mainEvent, r18Dir, { name: '新建R18-改名', projectContentMode: 'r18' });
    expect(
      (loadProject(r18Dir) as Record<string, any>).world_setting.world_guardrails.presetPackId,
    ).toBe('user-custom-pack');
  });
});
