import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  rmSync,
  rmdirSync,
  statSync,
  type Dirent,
} from 'node:fs';
import path from 'node:path';
import { resolveClosureConfigDir } from '../bootstrap/closureUserDirs';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import type { AgyTextAgentStatusView } from '@closure/shared-contracts';
import {
  AGY_GLOBAL_AGENTS_ROOT_SEGMENTS,
  CLOSURE_BRIDGE_AGENT_LAYOUT,
  CLOSURE_TEXT_AGENT,
  CLOSURE_TEXT_AGENT_LAYOUT,
  isClosureAgentFile,
  renderAgentMarkdown,
} from '@closure/model-protocols';
import { getLogger } from '../logger';

// ── Closure 文本 Agent 同意存储 + 遗留清理（09-19 CLI 白名单 W3；09-25 工作区通道切换）──
//
// 通道切换后职责面收缩为三块：纯文本车道 agent 注入已切**工作区通道**（resolver
// prepareCwd 每 spawn 现写 `<临时 cwd>/.agents/agents/<布局段>/agent.md`，agyTextAgentIpc
// ——零全局写入），本模块 owns：
//   1. 同意存储（默认开启 opt-out，仅记显式 declined——语义与注入通道正交，原样保留）；
//   2. 一次性迁移（migrateLegacyGlobalTextAgent——α 时代写进用户真实全局的遗留
//      `~/.gemini/config/agents/closure-text/agent.md` 启动清理，验 Closure 尾标记才删）；
//   3. frontmatter name 遮蔽扫描（detectAgentNameShadowing 泛化版——桥 prepareBridgeHome
//      消费；text 侧薄封装已随 W0-P3「workspace 胜」定谳退役）。
//
// 🔑 默认开启（opt-out，用户拍板 2026-09-19）：store 仅记显式 declined——无记录 = 默认
// 开启；内容单源 = 协议层 renderAgentMarkdown（textAgentMarkdownCached 进程级 memo，
// resolver prepareCwd 消费——每 spawn 现写即最新，无陈旧/外来/对账面）。
//
// fs 纪律（implement.md 红线）：对用户真实全局只剩**一次性删除我方标记文件**（迁移）；
// 删前验自有标记（外来绝不误删）；目录拼接一律经 AGY_GLOBAL_AGENTS_ROOT_SEGMENTS +
// 布局常量（禁字面量散落）。全部原语路径注入（默认真实 home，测试传 temp 根）——纯逻辑
// 可测，零真实 ~/.gemini 触碰。
//
// CR 硬化批存续（09-19 三层 CR，随通道切换转职）：CR-2 遮蔽检测泛化（text/bridge 双名 +
// symlink 目录跟进 + 大小帽；桥车道假宿检测复用本模块 detectAgentNameShadowing）；CR-5
// 坏 consent 文件类型化 corrupt 视同 declined（+ warn 一次）；CR-7 渲染进程级 memo +
// agent.md 大小帽（>1MB 不读即判非我方——迁移保守不动 / 遮蔽扫描跳过）。

// ── 同意存储（自包含状态文件；mirror createAgyBridgeConsentStore 形态）──

export interface AgyTextAgentConsentFile {
  version: 1;
  /** 仅记显式关闭——'allowed' 不存在（无记录 = 默认开启，prd R4）。 */
  consent?: 'declined';
  updatedAt?: string;
}

/**
 * read 三态：'declined' = 显式关闭；undefined = 无记录（默认开启，含合法清空形态
 * `{version:1}`）；'corrupt' = 坏状态文件（CR-5——解析失败/非对象/未知 consent 值）。
 * corrupt 由消费方经 textAgentConsentEnabled **视同 declined**（宁少写不误写全局）。
 */
export type AgyTextAgentConsentRead = 'declined' | 'corrupt' | undefined;

/** 开关判定单源：undefined（无记录）= 开启；declined 与 corrupt（视同 declined）= 关闭。 */
export function textAgentConsentEnabled(read: AgyTextAgentConsentRead): boolean {
  return read === undefined;
}

export interface AgyTextAgentConsentStore {
  read(): AgyTextAgentConsentRead;
  markDeclined(): void;
  clearDeclined(): void;
  filePath(): string;
}

// CR-5：损坏 warn 进程级一次（模块级旗——长会话多次 status 轮询/resolver 门不刷屏）。
let corruptWarned = false;

/** 测试缝：复位损坏 warn 单次旗（module-level state 不得跨测试泄漏）。 */
export function __resetTextAgentConsentCorruptWarnForTest(): void {
  corruptWarned = false;
}

function warnConsentCorruptOnce(file: string): void {
  if (corruptWarned) return;
  corruptWarned = true;
  // 中文主文案（用户可读日志面）：损坏 → 关闭态（绝不误写真实全局），设置页重开自愈。
  getLogger().warn(
    { component: 'agy-text-agent', file },
    '同意状态文件损坏，按关闭处理（宁少写不误写全局，不写真实全局文件）——可在设置页重新开启自愈',
  );
}

export function defaultTextAgentConsentFilePath(home?: string): string {
  return path.join(
    resolveClosureConfigDir(home !== undefined ? { homedir: home } : undefined),
    'agy-text-agent',
    'consent.json',
  );
}

export function createAgyTextAgentConsentStore(
  opts: { filePath?: string; now?: () => Date } = {},
): AgyTextAgentConsentStore {
  const file = opts.filePath ?? defaultTextAgentConsentFilePath();
  const now = opts.now ?? (() => new Date());
  const write = (next: AgyTextAgentConsentFile): void => {
    mkdirSync(path.dirname(file), { recursive: true });
    atomicWriteFileSync(file, JSON.stringify(next, null, 2), 'utf8');
  };
  return {
    read() {
      if (!existsSync(file)) return undefined;
      let value: AgyTextAgentConsentRead;
      try {
        const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
        const isRecord = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
        if (!isRecord) {
          value = 'corrupt'; // 非 JSON 对象——形态不可信
        } else {
          const consent = (parsed as { consent?: unknown }).consent;
          // 合法形态仅两种：consent 缺席（clearDeclined 写入的 `{version:1}` = 默认开启）
          // 与 consent === 'declined'。其余值（'hacked'/错型）= 损坏，不赌。
          value =
            consent === undefined ? undefined : consent === 'declined' ? 'declined' : 'corrupt';
        }
      } catch {
        value = 'corrupt'; // 坏 JSON——CR-5：不再静默当「默认开启」，宁少写不误写全局
      }
      if (value === 'corrupt') warnConsentCorruptOnce(file);
      return value;
    },
    markDeclined() {
      write({ version: 1, consent: 'declined', updatedAt: now().toISOString() });
    },
    clearDeclined() {
      write({ version: 1 });
    },
    filePath: () => file,
  };
}

let productionTextAgentConsentStore: AgyTextAgentConsentStore | undefined;

/** 生产同意存储（懒建；mirror agyBridge getProductionAgyBridgeConsentStore 先例）。 */
export function getProductionAgyTextAgentConsentStore(): AgyTextAgentConsentStore {
  if (productionTextAgentConsentStore === undefined) {
    productionTextAgentConsentStore = createAgyTextAgentConsentStore();
  }
  return productionTextAgentConsentStore;
}

// ── agent 内容单源 + 一次性迁移（工作区通道切换后本模块的全部全局面）──

// CR-7（shell 热路径）：agent.md 大小帽——本 task 生成的文件约 1KB，>1MB 的「agent.md」
// 不可能是 Closure 产物；同步 readFileSync 直读巨物会卡主进程 → 不读即保守处置（迁移
// 不动呈报 / 遮蔽扫描跳过）。
const MAX_AGENT_MD_BYTES = 1024 * 1024;

let cachedTextAgentMarkdown: string | undefined;

/**
 * 生产文本 agent.md 全文（CR-7 进程级 memo）：内容 = 协议层常量单源（进程内不变）——
 * sha256 + 渲染只算一次，resolver prepareCwd 每 spawn 写工作区文件不再重复重算。
 */
export function textAgentMarkdownCached(): string {
  if (cachedTextAgentMarkdown === undefined) {
    cachedTextAgentMarkdown = renderAgentMarkdown(CLOSURE_TEXT_AGENT);
  }
  return cachedTextAgentMarkdown;
}

/**
 * α 时代全局注入文件的遗留落点（只读路径推导单源——join 布局常量，零字面量散落；CR P7）：
 * `<home>/<AGY_GLOBAL_AGENTS_ROOT_SEGMENTS>/<CLOSURE_TEXT_AGENT_LAYOUT.dirSegments>/agent.md`。
 * 消费方 = 迁移函数（migrateLegacyGlobalTextAgent）+ 桥遮蔽扫描 ownFiles 排除行
 * （detectAgentNameShadowing）+ 测试侧布景/断言——此前同构 join 四处散落，收敛到本
 * helper（不复活 textAgentFilePath——其「写入目标」职责已随全局通道退役，此处只剩只读）。
 */
export function legacyGlobalTextAgentFilePath(home: string): string {
  return path.join(
    home,
    ...AGY_GLOBAL_AGENTS_ROOT_SEGMENTS,
    ...CLOSURE_TEXT_AGENT_LAYOUT.dirSegments,
    'agent.md',
  );
}

/**
 * 一次性迁移（prd R6/AC5，09-25 工作区通道切换）：清理 α 时代写进用户真实全局的遗留
 * 注入文件 `~/.gemini/config/agents/<布局段>/agent.md`（旧通道产物——W0-P3 已实证真机
 * 在位）。启动时调用一次：
 * - 缺失 → 静默返回（幂等：二次启动零动作零刷屏）；
 * - 存在且验 Closure 尾标记 → 删除（空 `<布局段>/` 目录一并 rmdir 回收——我方旧写入
 *   布局创建的目录、空才删，兑 PRD User-visible「目录删除」）+ info 一行（运行阶段
 *   可见性）；
 * - 外来同名（无标记）/ 超大小帽 / 读取失败 → 绝不动 + 每次启动一行 warn（持续呈报
 *   直到用户处置——设计行为，非幂等缺陷）。
 *
 * 删除语义 inline 自旧 removeTextAgentFileIfOurs（随全局通道退役删）：读文件验标记后
 * 才删——外来文件绝不误删；**读-验-删亚秒窗口（承继 CR-6 评估，接受）**：验 Closure
 * 尾标记后才删、误删面要求「此刻内容恰好带我方标记」、最坏删面为零；触发频次 = 每次
 * 启动一次（旧函数语境是用户 disable 动作驱动、更低频——窗口极窄 + 后果单向保守，
 * 接受不锁）。与 consent 无关（declined 也清——遗留文件是我方旧通道写的，新通道永不
 * 写全局）。
 */
export function migrateLegacyGlobalTextAgent(input: {
  realHome: string;
  info: (message: string) => void;
  warn: (message: string) => void;
}): void {
  const file = legacyGlobalTextAgentFilePath(input.realHome);
  if (!existsSync(file)) return;
  let text: string;
  try {
    // fd 稳定读（CR stat-read 竞态）：大小帽判定与内容读取同源一个 fd（open 时点快照）
    // ——旧形态 statSync 与 readFileSync 两跳之间文件被替换/增长会无上限同步读卡启动；
    // 现从同一 fd 只读「fstat 长度（帽内）」，读量恒以 open 时点大小为上界。
    const fd = openSync(file, 'r');
    try {
      // CR-7 大小帽：>1MB 绝非我方产物——不读即按外来处置（保守不动）。
      const size = fstatSync(fd).size;
      if (size > MAX_AGENT_MD_BYTES) {
        input.warn(`全局 agent 落点存在超大文件（非 Closure 产物，不触碰）：${file}`);
        return;
      }
      const buf = Buffer.alloc(size);
      const bytesRead = readSync(fd, buf, 0, size, 0);
      text = buf.subarray(0, bytesRead).toString('utf8');
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    input.warn(
      `旧版全局注入文件读取失败（不触碰）：${file}（${err instanceof Error ? err.message : String(err)}）`,
    );
    return;
  }
  if (!isClosureAgentFile(text)) {
    input.warn(`检测到外来同名 agent 文件（无 Closure 尾标记，不覆盖不删除）：${file}`);
    return;
  }
  rmSync(file, { force: true });
  // 删后回收空目录（CR P5）：`<布局段>/` 是我方旧写入布局创建的目录——agent.md 删后
  // 已空则 rmdir（兑 PRD「目录删除」）；ENOTEMPTY（外来文件在内）静默留下，绝不递归
  // 清目录（最小写入面红线不变）。
  try {
    rmdirSync(path.dirname(file));
  } catch {
    // 非空（ENOTEMPTY）或其他失败：静默保留（空目录无害，外来文件绝不动）。
  }
  input.info(`已清理旧版全局注入文件：${file}`);
}

// ── frontmatter name 遮蔽扫描（装机探针定谳③）──

/**
 * frontmatter `name` 容错小解析器：首个 `---` 围栏内 `^name:\s*(.+)$` 行（剥围引号）。
 * 无围栏/无 name/坏形态 → undefined（调用方跳过，不炸）。
 */
export function parseAgentFrontmatterName(text: string): string | undefined {
  if (!text.startsWith('---')) return undefined;
  const end = text.indexOf('\n---', 3);
  if (end < 0) return undefined;
  for (const line of text.slice(3, end).split('\n')) {
    const m = /^name:\s*(.+?)\s*$/.exec(line);
    if (m === null) continue;
    let value = m[1];
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    return value;
  }
  return undefined;
}

/**
 * 同 frontmatter `name` 遮蔽检测（agy 对同名零警告静默竞速——路径级 foreign 检测罩不
 * 住此形态）：对 `<home>/.gemini/config/agents/`（AGY_GLOBAL_AGENTS_ROOT_SEGMENTS 拼接）
 * **一层**扫描（嵌套 1.2.2 不发现，无更深扫描面），解析各文件 frontmatter `name`（容错
 * ——坏 frontmatter 跳过），凡 name 命中 `names` 任一值且路径非我方 → 记为遮蔽。宁误报
 * 不漏报（mirror 桥 conflict 语义）——呈报不代删，且不阻断我方文件维护。
 *
 * CR-2 泛化（text/bridge 双名共用 + 消费方按需传名）：
 * - 目录判定含 **symlink 跟进**（readdir dirent 对符号链接 isDirectory()=false——
 *   statSync 跟进定谳；断链跳过）——防「软链目录装同名 agent」漏检；
 * - 我方两个布局规范路径（text/bridge）恒排除——检测先于本方写入时（桥假宿）、或同名额
 *   上挂的是本方文件时，self 不算撞名；
 * - >1MB 文件跳过（CR-7 大小帽——遮蔽扫描同面，防巨型文件同步读卡主进程）。
 */
export function detectAgentNameShadowing(home: string, names: readonly string[]): string[] {
  if (names.length === 0) return [];
  const agentsRoot = path.join(home, ...AGY_GLOBAL_AGENTS_ROOT_SEGMENTS);
  if (!existsSync(agentsRoot)) return [];
  const ownFiles = new Set([
    // F-01（09-25 通道切换）：text 遗留落点经 legacyGlobalTextAgentFilePath 单源推导
    //（CR P7——textAgentFilePath 已随全局通道退役删除，但排除行必须保留：迁移清理前
    // 用户 home 仍可能有我方遗留（或备份恢复的）closure-text/agent.md，而桥扫描名单含
    // text 名（agyBridge prepareBridgeHome）——不排除 ⇒ 桥遮蔽闸误判我方遗留文件为
    // 遮蔽 ⇒ 桥会话 typed 阻断。P3=workspace 胜定谳：全局同名对加载无威胁，排除仅为
    // 防桥误判。）
    legacyGlobalTextAgentFilePath(home),
    path.join(
      home,
      ...AGY_GLOBAL_AGENTS_ROOT_SEGMENTS,
      ...CLOSURE_BRIDGE_AGENT_LAYOUT.dirSegments,
      'agent.md',
    ),
  ]);
  let entries: Dirent[];
  try {
    entries = readdirSync(agentsRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const shadowing: string[] = [];
  for (const entry of entries) {
    const dir = path.join(agentsRoot, entry.name);
    if (!isDirectoryLike(entry, dir)) continue;
    const file = path.join(dir, 'agent.md');
    if (ownFiles.has(file) || !existsSync(file)) continue;
    try {
      if (statSync(file).size > MAX_AGENT_MD_BYTES) continue; // 大小帽——不读巨物
      const name = parseAgentFrontmatterName(readFileSync(file, 'utf8'));
      if (name !== undefined && names.includes(name)) {
        shadowing.push(file);
      }
    } catch {
      continue; // 读/stat 失败跳过——不可判 ≠ 判遮蔽（不扩误报面）
    }
  }
  return shadowing;
}

/** readdir dirent 的目录判定（CR-2）：真目录直认；符号链接 statSync 跟进定谳；断链否。 */
function isDirectoryLike(entry: Dirent, fullPath: string): boolean {
  if (entry.isDirectory()) return true;
  if (!entry.isSymbolicLink()) return false;
  try {
    return statSync(fullPath).isDirectory();
  } catch {
    return false;
  }
}

// （text 侧薄封装 detectTextAgentNameShadowing 已随 09-25 工作区通道切换退役——W0-P3
// 定谳 workspace 胜：全局同名对加载无威胁，text 面无扫描义务；泛化版由桥车道继续消费。）

// ── 状态读面（IPC 形状单源 = shared-contracts AgyTextAgentStatusView）──

/**
 * 组装状态视图（每次现读——同意态即时反映，不信缓存）。工作区通道切换后瘦身：注入
 * 构造上恒 current（resolver 每 spawn 现写），无文件态/遮蔽/agent 路径面。
 */
export function buildTextAgentStatusView(input: {
  declined: boolean;
  cliKeyPresent: boolean;
  consentFilePath: string;
}): AgyTextAgentStatusView {
  return {
    enabled: !input.declined,
    cliKeyPresent: input.cliKeyPresent,
    consentFilePath: input.consentFilePath,
  };
}
