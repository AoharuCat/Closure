import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AGY_GLOBAL_AGENTS_ROOT_SEGMENTS,
  CLOSURE_TEXT_AGENT,
  CLOSURE_TEXT_AGENT_LAYOUT,
  closureAgentContentHash,
  renderAgentMarkdown,
} from '@closure/model-protocols';

const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));

// CR-5：consent 损坏 warn 单次旗断言面（logger 整体 mock——本文件其余路径零日志消费）。
vi.mock('@closure/shell-core/logger', () => ({ getLogger: () => ({ warn, info: vi.fn() }) }));

// CR stat-read 竞态（P16）：fd 读路径取证——partial mock `node:fs` 只在 readSync /
// readFileSync 两个调用面记录（真 fs 其余全通过，mirror fileHandlersTraversalFaults
// 先例）。迁移的读路径必须走「open→fstat→readSync 同 fd」形态（读量以 open 时点大小
// 为上界），readFileSync 对 agent.md 零调用 = 旧「无上限整读」形态不复存在。
const { fdReadCalls, readFileSyncPaths } = vi.hoisted(() => ({
  fdReadCalls: [] as Array<{ length: number }>,
  readFileSyncPaths: [] as string[],
}));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    readSync: ((...args: unknown[]) => {
      fdReadCalls.push({ length: Number(args[3]) });
      return (actual.readSync as unknown as (...a: unknown[]) => number)(...args);
    }) as typeof actual.readSync,
    readFileSync: ((...args: unknown[]) => {
      readFileSyncPaths.push(String(args[0]));
      return (actual.readFileSync as unknown as (...a: unknown[]) => unknown)(...args);
    }) as typeof actual.readFileSync,
  };
});

import {
  __resetTextAgentConsentCorruptWarnForTest,
  buildTextAgentStatusView,
  createAgyTextAgentConsentStore,
  detectAgentNameShadowing,
  defaultTextAgentConsentFilePath,
  legacyGlobalTextAgentFilePath,
  migrateLegacyGlobalTextAgent,
  parseAgentFrontmatterName,
  textAgentConsentEnabled,
  type AgyTextAgentConsentStore,
} from '@closure/shell-core/ipc/agyTextAgentConsent';
import { rmBestEffort } from './rmBestEffort';
import { resolveClosureConfigDir } from '@closure/shell-core/bootstrap/closureUserDirs';

// ── 09-25 工作区通道切换：文本 Agent 同意存储 + 一次性迁移 + 桥侧遮蔽扫描测试 ──
//
// 全部落 temp 根（红线：零真实 ~/.gemini / ~/.orison 写）。覆盖：store 翻转语义（无记录
// = 默认开启）、损坏保守化（CR-5：坏文件 → 'corrupt' 视同 declined + warn 一次）、
// 迁移分支（我方遗留删除 + 空目录回收 / 外来不动 / 缺失静默幂等 / 超大帽 / fd 稳定读
// 取证）、frontmatter name 遮蔽（F-01 守门：我方遗留全局 text 文件不算桥遮蔽 + CR-2
// 泛化双名/symlink/大小帽）。旧全局通道面（文件四态 / 启动对账 / wx 写入 / removeIfOurs /
// text 薄封装）测试已随通道退役删除。

let realHome: string;
let consentDir: string;

beforeEach(() => {
  realHome = mkdtempSync(path.join(os.tmpdir(), 'agy-text-agent-home-'));
  consentDir = mkdtempSync(path.join(os.tmpdir(), 'agy-text-agent-consent-'));
  warn.mockClear();
  __resetTextAgentConsentCorruptWarnForTest();
});

afterEach(() => {
  rmBestEffort(realHome);
  rmBestEffort(consentDir);
});

function makeStore(): AgyTextAgentConsentStore {
  return createAgyTextAgentConsentStore({ filePath: path.join(consentDir, 'consent.json') });
}

/**
 * α 时代全局注入文件落点（消费生产单源 helper——CR P7 路径单源，测试侧禁手拼副本）。
 */
function legacyGlobalFile(home: string = realHome): string {
  return legacyGlobalTextAgentFilePath(home);
}

/** 布景：把「我方遗留文件」落进全局路径（真 renderAgentMarkdown 产物——含 Closure 尾标记）。 */
function placeLegacyOurs(): string {
  const file = legacyGlobalFile();
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, renderAgentMarkdown(CLOSURE_TEXT_AGENT), 'utf8');
  return file;
}

describe('同意存储（仅记显式 declined；无记录 = 默认开启）', () => {
  it('无记录 → read undefined（默认开启）；markDeclined → 持久 declined（跨实例可读）', () => {
    const store = makeStore();
    expect(store.read()).toBeUndefined();

    store.markDeclined();
    expect(store.read()).toBe('declined');
    expect(createAgyTextAgentConsentStore({ filePath: store.filePath() }).read()).toBe('declined');

    store.clearDeclined();
    expect(store.read()).toBeUndefined();
  });

  it('坏状态文件保守化（CR-5）：坏 JSON / 非对象 / 未知 consent 值 → corrupt（视同 declined）+ warn 一次', () => {
    const file = path.join(consentDir, 'consent.json');
    // 合法清空形态（clearDeclined 的 `{version:1}`）不在损坏面——undefined = 默认开启。
    for (const [content, expected] of [
      ['{not json', 'corrupt'],
      ['', 'corrupt'],
      ['null', 'corrupt'],
      ['"str"', 'corrupt'],
      ['[]', 'corrupt'],
      [JSON.stringify({ consent: 'hacked' }), 'corrupt'],
      [JSON.stringify({ consent: 42 }), 'corrupt'],
      [JSON.stringify({ version: 1 }), undefined],
    ] as const) {
      mkdirSync(consentDir, { recursive: true });
      writeFileSync(file, content, 'utf8');
      expect(makeStore().read()).toBe(expected);
    }
    // corrupt → 开关判定单源视同 declined（宁少写不误写全局）。
    writeFileSync(file, '{not json', 'utf8');
    expect(textAgentConsentEnabled(makeStore().read())).toBe(false);
    // warn 进程级一次（CR-5：多次 corrupt 读不刷屏）。
    makeStore().read();
    makeStore().read();
    expect(warn).toHaveBeenCalledTimes(1);
    const firstArg = warn.mock.calls[0]?.[0] as { file?: string } | undefined;
    expect(String(firstArg?.file)).toContain('consent.json');
  });

  it('路径单源：defaultTextAgentConsentFilePath = <configDir>/agy-text-agent/consent.json', () => {
    expect(defaultTextAgentConsentFilePath('/h')).toBe(
      path.join(resolveClosureConfigDir({ homedir: '/h' }), 'agy-text-agent', 'consent.json'),
    );
  });
});

describe('一次性迁移（migrateLegacyGlobalTextAgent——α 遗留全局文件清理）', () => {
  const logs = () => {
    const info: string[] = [];
    const warnLog: string[] = [];
    migrateLegacyGlobalTextAgent({
      realHome,
      info: (m) => info.push(m),
      warn: (m) => warnLog.push(m),
    });
    return { info: info.join('\n'), warn: warnLog.join('\n') };
  };

  it('我方遗留（真 render 产物，含 Closure 尾标记）→ 删除 + info 一行（含路径）', () => {
    const file = placeLegacyOurs();
    const out = logs();
    expect(existsSync(file)).toBe(false);
    expect(out.info).toContain('已清理旧版全局注入文件');
    expect(out.info).toContain(file);
    expect(out.warn).toBe('');
  });

  it('P5 空目录回收：我方遗留删除后 `<布局段>/` 空目录一并消失（PRD「目录删除」兑现）', () => {
    const file = placeLegacyOurs();
    const layoutDir = path.dirname(file);
    expect(existsSync(layoutDir)).toBe(true);
    const out = logs();
    expect(existsSync(file)).toBe(false);
    expect(existsSync(layoutDir)).toBe(false); // 空目录 rmdir 回收
    expect(out.info).toContain('已清理');
    expect(out.warn).toBe('');
  });

  it('P5 目录含外来文件 → agent.md 删、目录保留（ENOTEMPTY 静默留——绝不递归清）', () => {
    const file = placeLegacyOurs();
    const layoutDir = path.dirname(file);
    const sibling = path.join(layoutDir, 'notes.md');
    writeFileSync(sibling, '用户放在我方旧目录里的文件\n', 'utf8');
    const out = logs();
    expect(existsSync(file)).toBe(false);
    expect(readFileSync(sibling, 'utf8')).toBe('用户放在我方旧目录里的文件\n');
    expect(existsSync(layoutDir)).toBe(true); // 非空目录保留
    expect(out.info).toContain('已清理');
    expect(out.warn).toBe('');
  });

  it('P16 fd 稳定读取证：读路径走 readSync（帽内长度、单次），agent.md 零 readFileSync（旧无上限整读形态不复存在）', () => {
    const file = placeLegacyOurs();
    const size = statSync(file).size;
    fdReadCalls.length = 0;
    readFileSyncPaths.length = 0;
    const out = logs();
    expect(out.info).toContain('已清理');
    // 读路径 = open→fstat→readSync 同 fd 形态：恰一次、长度 = fstat 大小（读量以 open
    // 时点为上界——stat 与 read 之间被增长不再造成无上限同步读）。
    expect(fdReadCalls).toHaveLength(1);
    expect(fdReadCalls[0]!.length).toBe(size);
    expect(readFileSyncPaths.filter((p) => p.includes('agent.md'))).toHaveLength(0);
  });

  it('外来同名（无 Closure 尾标记）→ 不动 + warn 一行；我方目录内其余文件不递归清', () => {
    const file = legacyGlobalFile();
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, '用户自己的同名文件\n', 'utf8');
    const sibling = path.join(path.dirname(file), 'notes.md');
    writeFileSync(sibling, '同目录他物\n', 'utf8');
    const out = logs();
    expect(readFileSync(file, 'utf8')).toBe('用户自己的同名文件\n');
    expect(readFileSync(sibling, 'utf8')).toBe('同目录他物\n');
    expect(out.warn).toContain('外来同名');
    expect(out.info).toBe('');
  });

  it('缺失 → 静默（零日志零动作）；迁移后二次启动幂等（零动作零刷屏）', () => {
    expect(logs().info).toBe('');
    expect(logs().warn).toBe('');

    placeLegacyOurs();
    expect(logs().info).toContain('已清理');
    // 二次启动：文件已删 → 缺失分支，零日志。
    const second = logs();
    expect(second.info).toBe('');
    expect(second.warn).toBe('');
    expect(existsSync(legacyGlobalFile())).toBe(false);
  });

  it('CR-7 大小帽：>1MB 文件（即便带 Closure 标记）不读即按外来处置——不动 + warn', () => {
    const file = legacyGlobalFile();
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(
      file,
      `${renderAgentMarkdown(CLOSURE_TEXT_AGENT)}${'# pad\n'.repeat(200 * 1024)}`,
      'utf8',
    );
    const out = logs();
    expect(existsSync(file)).toBe(true);
    expect(out.warn).toContain('超大文件');
    expect(out.info).toBe('');
  });
});

describe('frontmatter name 遮蔽检测（装机探针定谳③；泛化版——桥车道消费）', () => {
  const agentsRoot = () => path.join(realHome, ...AGY_GLOBAL_AGENTS_ROOT_SEGMENTS);

  function placeForeign(dir: string, content: string): string {
    const file = path.join(agentsRoot(), dir, 'agent.md');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content, 'utf8');
    return file;
  }

  it('F-01 守门（改写保活）：我方遗留全局 closure-text 不算桥遮蔽——ownFiles inline 路径排除', () => {
    // 布景：迁移清理前用户 home 仍有我方遗留文件（真 render 产物，frontmatter name =
    // closure-text）。桥扫描名单含 text 名（agyBridge prepareBridgeHome 双名）——排除行
    // 若失效，桥会话会被 typed 阻断（误判我方遗留为遮蔽）。
    const file = placeLegacyOurs();
    expect(parseAgentFrontmatterName(readFileSync(file, 'utf8'))).toBe(
      CLOSURE_TEXT_AGENT_LAYOUT.agentName,
    );
    expect(
      detectAgentNameShadowing(realHome, [CLOSURE_TEXT_AGENT_LAYOUT.agentName, 'closure-bridge']),
    ).toEqual([]);
    // 我方 bridge 布局路径同样排除（self 不算撞名）。
    const ourBridge = path.join(agentsRoot(), 'closure-bridge', 'agent.md');
    mkdirSync(path.dirname(ourBridge), { recursive: true });
    writeFileSync(ourBridge, '---\nname: closure-bridge\n---\n正文\n', 'utf8');
    expect(
      detectAgentNameShadowing(realHome, [CLOSURE_TEXT_AGENT_LAYOUT.agentName, 'closure-bridge']),
    ).toEqual([]);
  });

  it('有遮蔽：外来目录同 frontmatter name → 记外来路径（我方目录排除；多目录全收）', () => {
    const foreignA = placeForeign(
      'other-dir',
      '---\nname: closure-text\ndescription: x\n---\n正文\n',
    );
    const foreignB = placeForeign(
      'another',
      '---\nname: "closure-text"\ndescription: y\n---\n正文\n',
    ); // 围引号同值
    placeForeign('benign', '---\nname: something-else\ndescription: z\n---\n正文\n');
    expect(detectAgentNameShadowing(realHome, [CLOSURE_TEXT_AGENT_LAYOUT.agentName])).toEqual(
      [foreignA, foreignB].sort(),
    );
  });

  it('解析容错：坏 frontmatter（无围栏/无 name/坏形态）跳过不炸；嵌套目录一层扫描不深入', () => {
    placeForeign('bad1', '没有 frontmatter 的普通 markdown');
    placeForeign('bad2', '---\ndescription: 有围栏无 name\n---\n正文\n');
    placeForeign('bad3', '---\nname 值奇怪\n---\n正文\n');
    expect(detectAgentNameShadowing(realHome, [CLOSURE_TEXT_AGENT_LAYOUT.agentName])).toEqual([]);

    // 嵌套（nested/deep/agent.md）不入扫描面（1.2.2 不发现——无遮蔽可能）。
    const deep = path.join(agentsRoot(), 'nested', 'deep');
    mkdirSync(deep, { recursive: true });
    writeFileSync(path.join(deep, 'agent.md'), '---\nname: closure-text\n---\n正文\n', 'utf8');
    expect(detectAgentNameShadowing(realHome, [CLOSURE_TEXT_AGENT_LAYOUT.agentName])).toEqual([]);
  });

  it('解析器直测：剥围引号 + CRLF 容错；无 name → undefined', () => {
    expect(parseAgentFrontmatterName('---\nname: closure-text\n---\n')).toBe('closure-text');
    expect(parseAgentFrontmatterName('---\r\nname: "closure-text"\r\n---\r\n')).toBe(
      'closure-text',
    );
    expect(parseAgentFrontmatterName("---\nname: 'quoted'\n---\n")).toBe('quoted');
    expect(parseAgentFrontmatterName('---\ndescription: no name\n---\n')).toBeUndefined();
    expect(parseAgentFrontmatterName('plain text')).toBeUndefined();
    expect(parseAgentFrontmatterName('---\n未闭合')).toBeUndefined();
  });

  it('CR-2 泛化：detectAgentNameShadowing 双名命中（text 或 bridge 名都收）', () => {
    const bridgeHit = placeForeign('shadow-bridge', '---\nname: closure-bridge\n---\n正文\n');
    const textHit = placeForeign('shadow-text', '---\nname: closure-text\n---\n正文\n');
    placeForeign('benign', '---\nname: other\n---\n正文\n');
    const hits = detectAgentNameShadowing(realHome, [
      CLOSURE_TEXT_AGENT_LAYOUT.agentName,
      'closure-bridge',
    ]);
    expect(hits).toEqual([bridgeHit, textHit].sort());
  });

  it('CR-2 symlink 目录跟进：agents 根下的符号链接目录装同名 agent → 命中（断链/文件链接跳过）', () => {
    // 真目录放别处，agents 根内以符号链接指入——dirent.isDirectory()=false 的形态。
    const realDir = path.join(realHome, 'elsewhere', 'shadowy-link');
    mkdirSync(realDir, { recursive: true });
    writeFileSync(path.join(realDir, 'agent.md'), '---\nname: closure-text\n---\n正文\n', 'utf8');
    const link = path.join(agentsRoot(), 'linked-shadow');
    mkdirSync(agentsRoot(), { recursive: true });
    try {
      symlinkSync(realDir, link, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      // Windows 无开发者模式/特权环境创建 symlink 会 EPERM——机制面无法布景即跳过
      //（mirror materialIpc.test.ts junction 先例；判定逻辑为纯 statSync 跟进）。
      return;
    }
    const hits = detectAgentNameShadowing(realHome, [CLOSURE_TEXT_AGENT_LAYOUT.agentName]);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toBe(path.join(link, 'agent.md'));

    // 断链目录：跳过不炸。
    rmSync(realDir, { recursive: true, force: true });
    expect(detectAgentNameShadowing(realHome, [CLOSURE_TEXT_AGENT_LAYOUT.agentName])).toEqual([]);
  });

  it('CR-7 大小帽：>1MB 同名 agent.md 跳过不读（不判遮蔽、不卡主进程）', () => {
    placeForeign('huge', `---\nname: closure-text\n---\n${'# pad\n'.repeat(200 * 1024)}`);
    expect(detectAgentNameShadowing(realHome, [CLOSURE_TEXT_AGENT_LAYOUT.agentName])).toEqual([]);
  });
});

describe('状态读面（buildTextAgentStatusView——工作区通道瘦身形态）', () => {
  it('enabled = 无 declined；cliKeyPresent 透传；consentFilePath 在位；无文件态/遮蔽/路径字段', () => {
    const consentFile = path.join(consentDir, 'consent.json');
    const view = buildTextAgentStatusView({
      declined: false,
      cliKeyPresent: true,
      consentFilePath: consentFile,
    });
    expect(view).toEqual({
      enabled: true,
      cliKeyPresent: true,
      consentFilePath: consentFile,
    });

    const declinedView = buildTextAgentStatusView({
      declined: true,
      cliKeyPresent: false,
      consentFilePath: consentFile,
    });
    expect(declinedView).toEqual({
      enabled: false,
      cliKeyPresent: false,
      consentFilePath: consentFile,
    });
  });
});

describe('fixture 自检（W1 语义单源锚）', () => {
  it('激活值与布局目录同源（探针定谳：激活 = frontmatter name 精确匹配）', () => {
    expect(CLOSURE_TEXT_AGENT_LAYOUT.agentName).toBe('closure-text');
    expect(CLOSURE_TEXT_AGENT.name).toBe(CLOSURE_TEXT_AGENT_LAYOUT.agentName);
    expect(closureAgentContentHash(renderAgentMarkdown(CLOSURE_TEXT_AGENT))).toMatch(
      /^[0-9a-f]{12}$/,
    );
  });
});
