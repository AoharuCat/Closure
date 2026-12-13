import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as yaml from 'yaml';
import { logger } from '../logger';

const BOM_CHAR_CODE = 0xfeff;

export interface AgentPrompt {
  /** yaml `system:` 段——LLM 的 system prompt（ADR-4 单契约源，非 Orison 默认 systemPrompt）。 */
  system: string;
  /** yaml `user:` 段原文（含 `{{var}}` 占位）——交 renderTemplate 渲染后再喂 generate。 */
  userTemplate: string;
}

/**
 * 解析 prompts yaml 文本为 {system, userTemplate}。纯函数（无 fs）——可 plain vitest 单测。
 *
 * 防御（mirror craftMd「degrade, don't drop」）：
 * - BOM（U+FEFF）剥离——Windows 编辑器（Notepad）常带，不剥则 js-yaml 把 BOM 当首 key 的一部分。
 * - malformed yaml → warn + 返回 `{system:'', userTemplate:''}`（不抛——让 generate 收到空 system 产
 *   弱输出 → parseOutput 失败 → createLlmNode 重试/兜底 error artifact，链段不崩）。
 * - system/user 缺失或非 string → 该字段空串（prompts 约定两段都有；缺则降级）。
 */
export function parseAgentPromptYaml(content: string): AgentPrompt {
  const bomStripped = content.charCodeAt(0) === BOM_CHAR_CODE ? content.slice(1) : content;
  let parsed: unknown = null;
  try {
    parsed = yaml.parse(bomStripped);
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      'parseAgentPromptYaml: malformed yaml → degrade to empty',
    );
    return { system: '', userTemplate: '' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { system: '', userTemplate: '' };
  }
  const obj = parsed as Record<string, unknown>;
  const system = typeof obj.system === 'string' ? obj.system : '';
  const userTemplate = typeof obj.user === 'string' ? obj.user : '';
  return { system, userTemplate };
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PROMPTS_DIR = path.resolve(__dirname, '..', '..', 'prompts');

let promptsBaseDir: string | null = null;

/**
 * Wiring seam：注入 prompts 根目录（绝对路径，内含 `<role>.yaml`）。切换基址时清空
 * promptCache（旧基址内容作废）。shell main 启动时调用（见 shell/main/index.ts wiring）。
 */
export function setPromptsBaseDir(dir: string): void {
  promptsBaseDir = dir;
  promptCache.clear();
}

function resolvePromptsDir(): string {
  return promptsBaseDir ?? DEFAULT_PROMPTS_DIR;
}

/**
 * 模块级 prompt cache（CR-9a）：prompts/*.yaml 是静态资源（进程内不变），每节点 run 读 FS 浪费。
 * loadAgentPrompt 首次读 + parse + cache，后续命中。dogfood 跑一章链段调 4-6 次 generate → 节省 4-6 次 FS 读。
 * yaml 永不变（除非热重载，4.0 无）→ 无失效策略（进程生命周期内可信）。
 */
const promptCache = new Map<string, AgentPrompt>();

/**
 * 读 `prompts/<role>.yaml` 并解析为 {system, userTemplate}（CR-9a：首次读后 cache）。
 *
 * 文件缺失/读失败 → warn + 返回空（不抛——同 malformed 策略：链段降级而非崩）。注意：空结果**不 cache**
 * （文件可能后续被创建/修复，如下次读命中真实文件）。
 */
export async function loadAgentPrompt(role: string): Promise<AgentPrompt> {
  const cached = promptCache.get(role);
  if (cached) return cached;

  const filePath = path.join(resolvePromptsDir(), `${role}.yaml`);
  try {
    const raw = await readFile(filePath, 'utf-8');
    const parsed = parseAgentPromptYaml(raw);
    promptCache.set(role, parsed);
    return parsed;
  } catch (err) {
    logger.warn(
      { role, err: err instanceof Error ? err.message : String(err) },
      'loadAgentPrompt: failed to read prompt file → degrade to empty',
    );
    return { system: '', userTemplate: '' };
  }
}
