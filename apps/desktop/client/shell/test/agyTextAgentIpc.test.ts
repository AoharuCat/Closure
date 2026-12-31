import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { handle, warn, info } = vi.hoisted(() => ({
  handle: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
}));

vi.mock('electron', () => ({
  ipcMain: { handle },
}));

// logger 整体 mock（IPC handler / 迁移生产实现的日志面替身）。
vi.mock('@closure/shell-core/logger', () => ({ getLogger: () => ({ warn, info }) }));

// CR P15（render fail-fast 不包 typed）：partial mock agyTextAgentConsent 只劫
// textAgentMarkdownCached——按需注入 render throw（默认透传真实现，其余导出原样）。
// 治前形态：render 调用在 try 内 → 常量漂移 throw 被包成 TextAgentWorkspaceWriteError
// 每 turn 静默降级（编程错误不可见）。
const renderThrow = vi.hoisted(() => ({ message: undefined as string | undefined }));
vi.mock('@closure/shell-core/ipc/agyTextAgentConsent', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@closure/shell-core/ipc/agyTextAgentConsent')>();
  return {
    ...actual,
    textAgentMarkdownCached: (() => {
      if (renderThrow.message !== undefined) throw new Error(renderThrow.message);
      return actual.textAgentMarkdownCached();
    }) as typeof actual.textAgentMarkdownCached,
  };
});

import {
  CLOSURE_TEXT_AGENT,
  CLOSURE_TEXT_AGENT_LAYOUT,
  TextAgentWorkspaceWriteError,
  renderAgentMarkdown,
  textAgentWorkspaceRelPath,
} from '@closure/model-protocols';
import {
  agyTextAgentProductionDeps,
  createTextAgentResolverProduction,
  migrateLegacyGlobalTextAgentProduction,
  registerAgyTextAgentIpc,
} from '../main/ipc/agyTextAgentIpc';
import {
  createAgyTextAgentConsentStore,
  legacyGlobalTextAgentFilePath,
  type AgyTextAgentConsentStore,
} from '@closure/shell-core/ipc/agyTextAgentConsent';
import { rmBestEffort } from './rmBestEffort';

// ── 09-25 工作区通道切换：文本 Agent IPC 三通道（纯同意翻转）+ 生产实现测试 ──
//
// 零真实 ~/.gemini / ~/.orison 写（realHome 与 consent store 全落 temp 根）。覆盖：
// status 瘦身视图、enable/disable 纯开关（零文件副作用——断言零磁盘写）、存储错误面、
// resolver 两门 + prepareCwd 工作区注入闭包、迁移生产接线。旧全局通道面（enable 写文件 /
// disable 删文件 / 启动对账）测试已随通道退役删除。

function tempConsentFile(): string {
  return path.join(
    mkdtempSync(path.join(os.tmpdir(), 'agy-text-agent-ipc-consent-')),
    'consent.json',
  );
}

/** 递归快照：`<相对路径>:<mtimeMs>` 清单（AC1 生命周期断言——注入前后 realHome 树零变化）。 */
function snapshotTree(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      out.push(`${path.relative(root, full)}:${statSync(full).mtimeMs}`);
      if (entry.isDirectory()) walk(full);
    }
  };
  if (existsSync(root)) walk(root);
  return out.sort();
}

describe('IPC 三通道（registerAgyTextAgentIpc——纯同意翻转）', () => {
  // register-once（模块 registered 守卫 mirror 生产 app 生命周期注册）——store/realHome 经
  // holder 逐用例换件（getter 形态闭包在调用时读 holder）。handle 的注册记录只在 beforeAll
  // 留痕一次，不 reset（mirror 桥 IPC 测试形态）。
  const holder: { store: AgyTextAgentConsentStore; realHome: string } = {
    store: createAgyTextAgentConsentStore({
      filePath: path.join(os.tmpdir(), 'agy-text-agent-ipc-once-consent.json'),
    }),
    realHome: '',
  };

  const invoke = <T>(channel: string, ...args: unknown[]): T => {
    const call = handle.mock.calls.find(([c]) => c === channel);
    if (call === undefined) throw new Error(`channel ${channel} not registered`);
    const mainFrame = { isDestroyed: () => false };
    const trustedEvent = {
      sender: { id: 1, mainFrame, isDestroyed: () => false },
      senderFrame: mainFrame,
    };
    return (call[1] as (...a: unknown[]) => T)(trustedEvent, ...args);
  };

  beforeAll(() => {
    registerAgyTextAgentIpc({
      consentStore: () => holder.store,
      cliKeyPresent: () => true,
      realHome: () => holder.realHome,
    });
  });

  beforeEach(() => {
    holder.store = createAgyTextAgentConsentStore({ filePath: tempConsentFile() });
    holder.realHome = mkdtempSync(path.join(os.tmpdir(), 'agy-text-agent-ipc-home-'));
  });

  afterEach(() => {
    rmBestEffort(holder.realHome);
  });

  it('status：瘦身视图恰三字段（enabled / cliKeyPresent / consentFilePath），默认开启', () => {
    const view = invoke<{
      enabled: boolean;
      cliKeyPresent: boolean;
      consentFilePath: string;
    }>('agy-text-agent:status');
    expect(view).toEqual({
      enabled: true,
      cliKeyPresent: true,
      consentFilePath: holder.store.filePath(),
    });
  });

  it('enable：清 declined（纯同意翻转）——零文件副作用（真实 home 零全局写）+ 回显视图', () => {
    holder.store.markDeclined();
    const result = invoke<{ ok: boolean; view?: { enabled: boolean } }>('agy-text-agent:enable');
    expect(result.ok).toBe(true);
    expect(result.view!.enabled).toBe(true);
    expect(holder.store.read()).toBeUndefined();
    // 零文件副作用：全局 agent 落点（乃至整个 .gemini 树）不被创建（AC1——注入只落池
    // 临时 cwd，realHome 无任何写）。
    expect(existsSync(path.join(holder.realHome, '.gemini'))).toBe(false);
  });

  it('enable：consent 存储写失败 → operation-failed（不静默）', () => {
    holder.store = {
      read: () => undefined,
      markDeclined: () => {},
      clearDeclined: () => {
        throw new Error('EACCES: consent.json');
      },
      // stub 的 filePath 指向独立路径（测试零断言消费——不落宽路径）。
      filePath: () => path.join(os.tmpdir(), 'agy-text-agent-ipc-throw-consent.json'),
    };
    const result = invoke<{ ok: boolean; error?: string }>('agy-text-agent:enable');
    expect(result).toEqual({ ok: false, error: 'operation-failed' });
  });

  it('disable：declined 记住（纯同意翻转）——零文件副作用 + 回显视图 enabled false', () => {
    // 布景：全局落点预置外来同名文件（迁移的处置面，不归 disable）——disable 绝不触碰。
    // 落点经生产单源 helper 拼接（CR P7——测试侧禁手拼副本）。
    const legacy = legacyGlobalTextAgentFilePath(holder.realHome);
    mkdirSync(path.dirname(legacy), { recursive: true });
    writeFileSync(legacy, '外来文件\n', 'utf8');

    const result = invoke<{ ok: boolean; view?: { enabled: boolean } }>('agy-text-agent:disable');
    expect(result.ok).toBe(true);
    expect(result.view!.enabled).toBe(false);
    expect(holder.store.read()).toBe('declined');
    // 零文件副作用：文件原样（disable 无删除分支）。
    expect(readFileSync(legacy, 'utf8')).toBe('外来文件\n');
  });

  it('disable：存储失败 → operation-failed（不产生半态——declined 未记即整体失败）', () => {
    holder.store = {
      read: () => undefined,
      markDeclined: () => {
        throw new Error('EACCES: consent.json');
      },
      clearDeclined: () => {},
      filePath: () => path.join(os.tmpdir(), 'agy-text-agent-ipc-throw-consent.json'),
    };
    expect(invoke<{ ok: boolean; error?: string }>('agy-text-agent:disable')).toEqual({
      ok: false,
      error: 'operation-failed',
    });
  });
});

describe('零工具 agent 解析器生产实现（createTextAgentResolverProduction——09-25 通道切换：工作区注入两门）', () => {
  it('两道门：无 CLI key → undefined（零 store 读）；declined → undefined；通过 → { agentName, prepareCwd }（不读真实 home）', () => {
    let keyPresent = false;
    const store = createAgyTextAgentConsentStore({ filePath: tempConsentFile() });
    const resolver = createTextAgentResolverProduction(
      agyTextAgentProductionDeps({ consentStore: () => store, cliKeyPresent: () => keyPresent }),
    );
    keyPresent = false;
    expect(resolver()).toBeUndefined();
    keyPresent = true;
    const resolution = resolver();
    expect(resolution?.agentName).toBe(CLOSURE_TEXT_AGENT_LAYOUT.agentName);
    expect(typeof resolution?.prepareCwd).toBe('function');
    store.markDeclined();
    expect(resolver()).toBeUndefined(); // declined 用户选择压一切
  });

  it('prepareCwd 闭包：写 <cwd>/.agents/agents/closure-text/agent.md（内容 = renderAgentMarkdown 现值；temp 根——零真实 ~/.gemini）', async () => {
    const store = createAgyTextAgentConsentStore({ filePath: tempConsentFile() });
    const resolver = createTextAgentResolverProduction(
      agyTextAgentProductionDeps({ consentStore: () => store, cliKeyPresent: () => true }),
    );
    const cwd = mkdtempSync(path.join(os.tmpdir(), 'agy-text-agent-ws-'));
    try {
      await resolver()!.prepareCwd(cwd);
      const file = path.join(cwd, textAgentWorkspaceRelPath());
      expect(readFileSync(file, 'utf8')).toBe(renderAgentMarkdown(CLOSURE_TEXT_AGENT));
    } finally {
      rmBestEffort(cwd);
    }
  });

  it('prepareCwd 失败 → 包 TextAgentWorkspaceWriteError 上抛（含底层原因——driver 判型软降级入口）', async () => {
    const store = createAgyTextAgentConsentStore({ filePath: tempConsentFile() });
    const resolver = createTextAgentResolverProduction(
      agyTextAgentProductionDeps({ consentStore: () => store, cliKeyPresent: () => true }),
    );
    // 路径组件上压普通文件 → mkdir recursive 必败（ENOTDIR/EPERM 族）。
    const blockerRoot = mkdtempSync(path.join(os.tmpdir(), 'agy-text-agent-ws-block-'));
    const blocker = path.join(blockerRoot, 'blocker');
    writeFileSync(blocker, 'not a dir', 'utf8');
    try {
      const err = await resolver()!
        .prepareCwd(blocker)
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      expect(err).toBeInstanceOf(TextAgentWorkspaceWriteError);
      expect((err as Error).name).toBe('TextAgentWorkspaceWriteError');
      expect((err as Error).message).toContain('failed to write the workspace agent file');
      expect((err as Error).message).toContain(blocker);
    } finally {
      rmBestEffort(blockerRoot);
    }
  });

  it('P15：render fail-fast 不包 typed——textAgentMarkdownCached throw → 原样上抛（编程错误炸响，非每 turn 静默降级）', async () => {
    const store = createAgyTextAgentConsentStore({ filePath: tempConsentFile() });
    const resolver = createTextAgentResolverProduction(
      agyTextAgentProductionDeps({ consentStore: () => store, cliKeyPresent: () => true }),
    );
    const cwd = mkdtempSync(path.join(os.tmpdir(), 'agy-text-agent-ws-render-'));
    renderThrow.message = 'render drift: agent definition failed frontmatter discipline';
    try {
      const err = await resolver()!
        .prepareCwd(cwd)
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(TextAgentWorkspaceWriteError); // 不包 typed（render 在 try 外）
      expect((err as Error).message).toContain('render drift');
      expect(existsSync(path.join(cwd, '.agents'))).toBe(false); // 未落半成品
    } finally {
      renderThrow.message = undefined;
      rmBestEffort(cwd);
    }
  });

  it('AC1 生命周期：两门通过 → prepareCwd 写 temp cwd 成功 → realHome 树零变化（文件清单/mtime——零全局写）', async () => {
    const realHome = mkdtempSync(path.join(os.tmpdir(), 'agy-text-agent-ipc-life-home-'));
    try {
      // 对照面：realHome 预置既有内容（含 .gemini/config/agents 下用户自有 agent 目录）。
      const ownAgentDir = path.join(realHome, '.gemini', 'config', 'agents', 'user-own');
      mkdirSync(ownAgentDir, { recursive: true });
      writeFileSync(path.join(ownAgentDir, 'agent.md'), '---\nname: user-own\n---\n正文\n', 'utf8');
      const before = snapshotTree(realHome);

      const store = createAgyTextAgentConsentStore({ filePath: tempConsentFile() });
      const resolver = createTextAgentResolverProduction(
        agyTextAgentProductionDeps({
          consentStore: () => store,
          cliKeyPresent: () => true,
          realHome,
        }),
      );
      const resolution = resolver();
      expect(resolution).toBeDefined(); // 两门通过（key + consent）
      const cwd = mkdtempSync(path.join(os.tmpdir(), 'agy-text-agent-ipc-life-cwd-'));
      try {
        await resolution!.prepareCwd(cwd);
        expect(existsSync(path.join(cwd, textAgentWorkspaceRelPath()))).toBe(true); // 注入落池临时 cwd
      } finally {
        rmBestEffort(cwd);
      }
      expect(snapshotTree(realHome)).toEqual(before); // realHome 树零变化（AC1 全周期零全局写）
    } finally {
      rmBestEffort(realHome);
    }
  });

  it('CR-5：corrupt（坏 consent 文件）视同 declined → undefined（两门语义保持）', () => {
    const file = tempConsentFile();
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, '{broken', 'utf8');
    const store = createAgyTextAgentConsentStore({ filePath: file });
    const resolver = createTextAgentResolverProduction(
      agyTextAgentProductionDeps({ consentStore: () => store, cliKeyPresent: () => true }),
    );
    expect(resolver()).toBeUndefined();
  });
});

describe('迁移生产实现（migrateLegacyGlobalTextAgentProduction）', () => {
  it('遗留我方文件在场 → 删除 + info 日志行；与 consent 无关（declined 也清）', () => {
    const realHome = mkdtempSync(path.join(os.tmpdir(), 'agy-text-agent-migrate-home-'));
    try {
      const store = createAgyTextAgentConsentStore({ filePath: tempConsentFile() });
      store.markDeclined();
      const legacy = legacyGlobalTextAgentFilePath(realHome);
      mkdirSync(path.dirname(legacy), { recursive: true });
      writeFileSync(legacy, renderAgentMarkdown(CLOSURE_TEXT_AGENT), 'utf8');

      info.mockClear();
      migrateLegacyGlobalTextAgentProduction(
        agyTextAgentProductionDeps({
          consentStore: () => store,
          cliKeyPresent: () => true,
          realHome,
        }),
      );
      expect(existsSync(legacy)).toBe(false);
      expect(info).toHaveBeenCalledTimes(1);
      expect(String(info.mock.calls[0]?.[1])).toContain('已清理旧版全局注入文件');
    } finally {
      rmBestEffort(realHome);
    }
  });

  it('缺失 → 静默（零日志零动作——幂等二次启动形态）', () => {
    const realHome = mkdtempSync(path.join(os.tmpdir(), 'agy-text-agent-migrate-missing-'));
    try {
      info.mockClear();
      warn.mockClear();
      migrateLegacyGlobalTextAgentProduction(agyTextAgentProductionDeps({ realHome }));
      expect(info).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      rmBestEffort(realHome);
    }
  });
});
