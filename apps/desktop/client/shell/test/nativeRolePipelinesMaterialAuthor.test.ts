import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NativePipelineOperationOptions } from '@closure/pi-runtime-host/ipc/toolHandlers/nativePipelineOperation';

const fixture = vi.hoisted(() => {
  const fs = require('node:fs');
  const os = require('node:os');
  const p = require('node:path');
  return {
    home: fs.realpathSync.native(
      fs.mkdtempSync(p.join(os.tmpdir(), 'material-author-role-fixture-')),
    ),
    selected: 'configured-model-A',
    captures: [] as Array<{ options: NativePipelineOperationOptions; model: string }>,
    calls: [] as Array<{
      model: string;
      input: { user: string; maxTokens?: number; requestKey?: string };
    }>,
    fetch: vi.fn(),
  };
});
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const mocked = { ...actual, homedir: () => fixture.home };
  return { ...mocked, default: mocked };
});
vi.mock('electron', () => ({
  app: { getPath: () => fixture.home, isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn() },
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
}));
vi.mock('../main/ipc/toolHandlers/onlineMaterial', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../main/ipc/toolHandlers/onlineMaterial')>()),
  fetchOnlinePageAsMarkdown: fixture.fetch,
}));

import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { createMaterialIpcHandlers } from '../main/ipc/materialIpc';
import {
  bindGlobalMaterialOwner,
  getGlobalMaterialsRoot,
  getMaterialRow,
  registerMaterial,
} from '../main/db/materialIndexer';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import { allowPath, issueTransientFileGrant } from '@closure/shell-core/core/pathGuard';
import { registerShowcaseSenderProjectResolver } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { installMaterialLLMCore } from '../main/ipc/toolHandlers/materialIngest';
import { MATERIAL_ONLINE_CATEGORIES } from '@closure/shared-contracts';
import { rmBestEffort } from './rmBestEffort';
import { boot, mainFrame } from './piDurable/globalMaterialOwnerFixture';

const project = path.join(fixture.home, 'project');
const frame = mainFrame();
const handlers = createMaterialIpcHandlers({ notify: () => undefined, event: frame.event });
let projectId: string;
let globalOwner: Awaited<ReturnType<typeof boot>> | undefined;
const subtitle = (text: string) =>
  `1\n00:00:00,000 --> 00:00:03,000\n${text}\n\n2\n00:00:04,000 --> 00:00:06,000\n下一段继续说明写作中的因果关系。\n`;
const writeSource = (name: string, content: string) => {
  const file = path.join(fixture.home, 'sources', name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
};

beforeAll(async () => {
  mkdirSync(project, { recursive: true });
  mkdirSync(path.join(fixture.home, '.closure', 'data'), { recursive: true });
  allowPath(fixture.home);
  const doc = createEmptyProjectDocument('Role pipeline fixture', 'novel');
  saveProject(project, doc);
  ensureProject({
    name: 'Role pipeline fixture',
    type: 'novel',
    localFingerprint: path.resolve(project),
    path: path.resolve(project),
  });
  projectId = getProject(path.resolve(project))!.projectId;
  doc.meta.project_id = projectId;
  saveProject(project, doc);
  // Required installed SQLite execution. A missing/wrong ABI fails this fixture instead of skipping it.
  getDb();
  globalOwner = await boot({
    registryStateRoot: path.join(fixture.home, '.closure', 'data'),
    materialsRoot: path.join(fixture.home, '.closure', 'materials'),
  });
  bindGlobalMaterialOwner(globalOwner);
});
afterAll(async () => {
  registerShowcaseSenderProjectResolver(null);
  await globalOwner?.closeForMaintenance();
  closeDb();
  rmBestEffort(fixture.home);
});
beforeEach(() => {
  registerShowcaseSenderProjectResolver((sid) =>
    sid === frame.event.sender.id ? project : undefined,
  );
  fixture.selected = 'configured-model-A';
  fixture.captures.length = 0;
  fixture.calls.length = 0;
  fixture.fetch.mockReset();
  installMaterialLLMCore({
    generateText: async () => {
      throw new Error('material-author-intake-required');
    },
    createOperation: (options) => {
      const model = fixture.selected;
      fixture.captures.push({ options, model });
      let cancelled = false;
      const assertCurrent = () => {
        if (cancelled) throw new Error('operation-cancelled');
        options.validateSource?.();
      };
      return {
        assertCurrent,
        cancel: async () => {
          cancelled = true;
        },
        generateText: async (input) => {
          assertCurrent();
          fixture.calls.push({ model, input });
          fixture.selected = 'configured-model-B';
          return { model, text: input.user, finishReason: 'stop' };
        },
      };
    },
  });
});

describe('material author IPC -> real ingest/SQLite, mocked operation effects', () => {
  it.each(['global', 'project'] as const)(
    'keeps %s subtitle import supported and freezes one role capture before all parse awaits',
    async (scope) => {
      const first = writeSource(`${scope}-first.srt`, subtitle('第一段讲述人物欲望如何驱动情节。'));
      const second = writeSource(`${scope}-second.srt`, subtitle('另一段讲述悬念如何产生和解除。'));
      issueTransientFileGrant(first, {
        senderId: frame.event.sender.id,
        purpose: 'material-import',
        maxUses: 1,
      });
      issueTransientFileGrant(second, {
        senderId: frame.event.sender.id,
        purpose: 'material-import',
        maxUses: 1,
      });
      const result = await handlers.importMaterials({
        scope,
        ...(scope === 'project' ? { projectId } : {}),
        absolutePaths: [first, second],
      });
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('import failed');
      expect(result.failed).toEqual([]);
      expect(result.imported).toHaveLength(2);
      if (scope === 'global') {
        // Global lane refuses paid LLM suffix via globalMaterialOwner and degrades honestly without captures.
        expect(fixture.captures).toHaveLength(0);
        expect(fixture.calls).toHaveLength(0);
        for (const item of result.imported)
          expect(getMaterialRow(item.materialId!)?.quality.parseNotes.join(' ')).toContain(
            'global-llm-plan-unqualified',
          );
        return;
      }
      expect(fixture.captures).toHaveLength(1);
      expect(fixture.captures[0].options.projectPath).toBe(path.resolve(project));
      expect(fixture.captures[0].options.sourceRevisions).toHaveProperty(
        'material:' + result.imported[0].relPath,
      );
      expect(fixture.calls).toHaveLength(2);
      expect(fixture.calls.map((call) => call.model)).toEqual([
        'configured-model-A',
        'configured-model-A',
      ]);
      expect(fixture.calls.every((call) => call.input.maxTokens === 8000)).toBe(true);
      expect(new Set(fixture.calls.map((call) => call.input.requestKey)).size).toBe(2);
      for (const item of result.imported)
        expect(getMaterialRow(item.materialId!)?.quality.parseNotes.join(' ')).toContain(
          '字幕已书面化整理',
        );
    },
  );

  it('propagates a new author reingest through the indexer into the real subtitle LLM seam', async () => {
    const source = writeSource('reingest.srt', subtitle('初稿解释了冲突。'));
    issueTransientFileGrant(source, {
      senderId: frame.event.sender.id,
      purpose: 'material-import',
      maxUses: 1,
    });
    const imported = await handlers.importMaterials({
      scope: 'project',
      projectId,
      absolutePaths: [source],
    });
    if (!imported.ok) throw new Error('fixture import failed');
    const item = imported.imported[0];
    const actualSource = path.join(project, 'materials', item.relPath);
    writeFileSync(actualSource, subtitle('修订解释了更具体的冲突与代价。'));
    fixture.captures.length = 0;
    fixture.calls.length = 0;
    const result = await handlers.reingestMaterial({ materialId: item.materialId, projectId });
    expect(result.ok).toBe(true);
    expect(fixture.captures).toHaveLength(1);
    expect(fixture.calls).toHaveLength(1);
    expect(fixture.calls[0].input.user).toContain('修订解释');
  });

  it('captures the online author action before the real fetch await, with the legitimate project workspace', async () => {
    fixture.fetch.mockImplementation(async () => {
      expect(fixture.captures).toHaveLength(1);
      fixture.selected = 'configured-model-B';
      return {
        ok: true,
        content: '一个足够清楚的页面正文。',
        title: '页面',
        finalUrl: 'https://fixture.invalid/page',
        author: null,
        originDate: null,
        truncated: false,
        originalChars: 16,
      };
    });
    const result = await handlers.importOnlineMaterial({
      scope: 'project',
      projectId,
      url: 'https://fixture.invalid/page',
      category: MATERIAL_ONLINE_CATEGORIES[0],
    });
    expect(result.ok).toBe(true);
    expect(fixture.captures[0].model).toBe('configured-model-A');
    expect(fixture.captures[0].options.projectPath).toBe(path.resolve(project));
    expect(fixture.fetch).toHaveBeenCalledOnce();
  });

  it('keeps path-only watcher work unsupported for paid helpers while registering honest degraded text', async () => {
    const root = path.join(project, 'materials');
    mkdirSync(root, { recursive: true });
    writeFileSync(path.join(root, 'watcher.srt'), subtitle('没有作者付费意图的自动扫描。'));
    const result = await registerMaterial(
      { scope: 'project', projectDir: path.resolve(project) },
      'watcher.srt',
    );
    expect(result.outcome).toBe('registered');
    expect(fixture.captures).toEqual([]);
    expect(fixture.calls).toEqual([]);
    expect(getMaterialRow(result.materialId!)?.quality.parseNotes.join(' ')).toContain(
      'material-author-intake-required',
    );
  });

  it('rejects a late cancelled source before recreating its deleted derived artifact', async () => {
    const root = path.join(project, 'materials');
    const rel = 'late-delete.srt';
    mkdirSync(root, { recursive: true });
    const source = path.join(root, rel);
    writeFileSync(source, subtitle('先登记纯文本。'));
    const initial = await registerMaterial(
      { scope: 'project', projectDir: path.resolve(project) },
      rel,
    );
    writeFileSync(source, subtitle('现在等待一个延迟的整理结果。'));
    let resolveCall!: (value: { model: string; text: string; finishReason: 'stop' }) => void;
    let entered = false;
    installMaterialLLMCore({
      generateText: async () => {
        throw new Error('author-intake-required');
      },
      createOperation: (options) => {
        let cancelled = false;
        return {
          assertCurrent: () => {
            if (cancelled) throw new Error('cancelled');
            options.validateSource?.();
          },
          cancel: async () => {
            cancelled = true;
          },
          generateText: async () => {
            entered = true;
            return new Promise((resolve) => {
              resolveCall = resolve;
            });
          },
        };
      },
    });
    const reingest = handlers.reingestMaterial({ materialId: initial.materialId, projectId });
    await vi.waitFor(() => expect(entered).toBe(true));
    const deleted = await handlers.deleteMaterial({ materialId: initial.materialId, projectId });
    expect(deleted.ok).toBe(true);
    resolveCall({
      model: 'scripted-late-model',
      text: '迟到的完整整理结果。',
      finishReason: 'stop',
    });
    const result = await reingest;
    expect(result.ok).toBe(false);
    expect(getMaterialRow(initial.materialId!)).toBeNull();
    expect(existsSync(source)).toBe(false);
    expect(existsSync(path.join(root, 'late-delete.md'))).toBe(false);
  });
});
