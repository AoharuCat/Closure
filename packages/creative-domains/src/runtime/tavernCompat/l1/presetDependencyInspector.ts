import {
  isPlainRecord,
  type TavernPresetAsset,
  type TavernPromptOrderGroup,
} from '@closure/shared-contracts';
import { BUILTIN_ST_MARKERS } from './promptMarkerExpander';
import { resolvePromptOrder } from './promptManager';
import { parsePureXmlShellTag } from './xmlShellPruner';

export type XiaobaiTaskKind = 'config_panel' | 'native_overlap_task';

export interface XiaobaiTaskSummary {
  readonly name: string;
  readonly kind: XiaobaiTaskKind;
  readonly reason: string;
  readonly sizeBytes: number;
}

export interface XiaobaiExtBreakdown {
  readonly found: boolean;
  readonly total: number;
  readonly sizeBytes: number;
  readonly configPanels: XiaobaiTaskSummary[];
  readonly nativeOverlapTasks: XiaobaiTaskSummary[];
  readonly summary: string;
}

const XIAOBAI_CONFIG_PANEL_RE =
  /(?:选项盒|配置面板|设置面板|控制台|控制面板|小白x(?:\s*配置|\s*面板|$)|option\s*box|config\s*panel|settings?\s*panel|toggle\s*panel)/i;

const XIAOBAI_NATIVE_OVERLAP_RE =
  /(?:主程序|记忆|档案馆|档案|sogon|sigon|大纲|剧情地图|剧情线|总结|摘要|文风|生图|图片生成|绘画|语音|tts|summary|archive|memory|outline|story_outline|rag|image_gen)/i;

function estimateJsonBytes(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value), 'utf8');
  } catch {
    return 0;
  }
}

/**
 * Granular classification of LittleWhiteBox (`prompt_order[*].xiaobai_ext.scheduledTasks`),
 * distinguishing interactive config panels (`config_panel`) from periodic memory/archive/outline/
 * style/image/voice tasks that overlap with Closure native capabilities (`native_overlap_task`).
 */
export function classifyXiaobaiScheduledTasks(
  promptOrder: readonly TavernPromptOrderGroup[],
): XiaobaiExtBreakdown {
  let found = false;
  let totalBytes = 0;
  const configPanels: XiaobaiTaskSummary[] = [];
  const nativeOverlapTasks: XiaobaiTaskSummary[] = [];

  for (const group of promptOrder) {
    const ext = (group as Record<string, unknown>).xiaobai_ext;
    if (!isPlainRecord(ext)) continue;
    found = true;
    totalBytes += estimateJsonBytes(ext);

    const tasks = Array.isArray(ext.scheduledTasks) ? ext.scheduledTasks : [];
    for (let i = 0; i < tasks.length; i++) {
      const task = tasks[i];
      if (!isPlainRecord(task)) continue;
      const name =
        typeof task.name === 'string' && task.name.trim() ? task.name.trim() : `task-${i + 1}`;
      const commands = typeof task.commands === 'string' ? task.commands : '';
      const desc = typeof task.description === 'string' ? task.description : '';
      const triggerTiming = typeof task.triggerTiming === 'string' ? task.triggerTiming : '';
      const interval = typeof task.interval === 'number' ? task.interval : 0;
      const buttonActivated = Boolean(task.buttonActivated);
      const taskBytes = estimateJsonBytes(task);

      const nameAndDesc = `${name}\n${desc}`;
      const isOverlapSignal =
        XIAOBAI_NATIVE_OVERLAP_RE.test(nameAndDesc) ||
        (interval > 0 && triggerTiming !== 'chat_changed');
      const isConfigSignal =
        XIAOBAI_CONFIG_PANEL_RE.test(nameAndDesc) ||
        (!isOverlapSignal && (buttonActivated || triggerTiming === 'chat_changed'));

      if (isOverlapSignal && !XIAOBAI_CONFIG_PANEL_RE.test(name)) {
        nativeOverlapTasks.push({
          name,
          kind: 'native_overlap_task',
          reason:
            interval > 0
              ? `周期性任务（每 ${interval} 楼），与 Closure 原生记忆/档案/大纲/文风/媒体能力重合`
              : `与 Closure 原生记忆/档案/大纲/文风/生图/语音能力重合`,
          sizeBytes: taskBytes,
        });
      } else if (isConfigSignal) {
        configPanels.push({
          name,
          kind: 'config_panel',
          reason: '小白X 预设配置选项盒/前端面板（由 Closure 智能配置工作台接管）',
          sizeBytes: taskBytes,
        });
      } else {
        const hasOverlapCmd = XIAOBAI_NATIVE_OVERLAP_RE.test(commands.slice(0, 4000));
        if (hasOverlapCmd) {
          nativeOverlapTasks.push({
            name,
            kind: 'native_overlap_task',
            reason: '包含周期总结/记忆/档案/媒体脚本，与 Closure 原生能力重合',
            sizeBytes: taskBytes,
          });
        } else {
          configPanels.push({
            name,
            kind: 'config_panel',
            reason: '小白X 配置/交互扩展面板（已跳过私有 DOM 注入）',
            sizeBytes: taskBytes,
          });
        }
      }
    }
  }

  const total = configPanels.length + nativeOverlapTasks.length;
  const mbText = (totalBytes / (1024 * 1024)).toFixed(2);
  const summary = `已跳过小白X（LittleWhiteBox）共 ${total} 项扩展（约 ${mbText} MB）：含 ${configPanels.length} 项配置选项盒与 ${nativeOverlapTasks.length} 项与 Closure 原生能力重合的定时任务（记忆/档案/大纲/文风/生图/语音）；依赖其变量或前端渲染的词条已单独标注隔离。`;

  return {
    found,
    total,
    sizeBytes: totalBytes,
    configPanels,
    nativeOverlapTasks,
    summary,
  };
}

export interface PresetPromptDependencyInfo {
  readonly identifier: string;
  readonly isMarker: boolean;
  readonly isPureXmlShell: boolean;
  readonly xmlTagName?: string;
  readonly isDetached: boolean;
  readonly dependsOnSkippedExtension: boolean;
  readonly extensionReasons: string[];
  readonly referencedXbVars: string[];
  readonly isLwbDynamicSlot: boolean;
}

const XB_VAR_REF_RE = /\{\{\s*(?:xbgetvar|xbsetvar)\s*::?\s*([^:}]+)/gi;
const XIAOBAI_FRONTEND_DEP_RE =
  /(?:需小白[xX]|开启小白[xX]|小白[xX]渲染|自由创建前端|littlewhitebox|xiaobai_ext)/i;
const XIAOBAI_MEDIA_DEP_RE =
  /(?:图片生成\s*\(?需小白|实时语音互动\s*\(?需小白|小白[xX]\s*(?:生图|语音))/i;
const XIAOBAI_TASK_DEP_RE = /(?:sogon|sigon|档案馆|循环任务|剧情地图)/i;
const EJS_FRAGMENT_RE = /<%[\s\S]*?%>/;

/**
 * Statically scan every prompt in a SillyTavern preset and build its structural dependency profile:
 * built-in markers, pure XML wrapper shells, detached prompts outside active `prompt_order`,
 * LittleWhiteBox dynamic slots (`lwb_*` / `extension: true`), `{{xbgetvar}}`/`{{xbsetvar}}` references,
 * and skipped third-party extension dependencies.
 */
export function inspectPresetPromptDependencies(
  preset: Pick<TavernPresetAsset, 'prompts' | 'prompt_order'>,
  characterId?: number,
): PresetPromptDependencyInfo[] {
  const resolved = resolvePromptOrder(
    preset,
    characterId !== undefined ? [characterId, 100001, 100000] : undefined,
  );
  const activeSet =
    resolved.characterId !== null
      ? new Set(resolved.items.map((item) => item.entry.identifier))
      : null;

  return preset.prompts.map((entry) => {
    const content = typeof entry.content === 'string' ? entry.content : '';
    const name = typeof entry.name === 'string' ? entry.name : '';
    const isMarker = Boolean(entry.marker) || BUILTIN_ST_MARKERS.has(entry.identifier);
    const parsedXml = isMarker ? null : parsePureXmlShellTag(content);
    const isPureXmlShell = parsedXml !== null;
    const isDetached = activeSet !== null && !activeSet.has(entry.identifier);

    const isLwbDynamicSlot =
      !isMarker &&
      (entry.identifier.startsWith('lwb_') ||
        (entry as Record<string, unknown>).extension === true);

    const referencedXbVars: string[] = [];
    const seenXb = new Set<string>();
    XB_VAR_REF_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = XB_VAR_REF_RE.exec(content)) !== null) {
      const varKey = (m[1] ?? '').trim();
      if (varKey && !seenXb.has(varKey)) {
        seenXb.add(varKey);
        referencedXbVars.push(varKey);
      }
    }

    const extensionReasons: string[] = [];
    if (isLwbDynamicSlot) {
      extensionReasons.push('littlewhitebox_dynamic_slot');
    }
    if (referencedXbVars.length > 0) {
      extensionReasons.push('references_xiaobai_vars');
    }
    const nameAndHead = `${name}\n${content.slice(0, 600)}`;
    if (XIAOBAI_MEDIA_DEP_RE.test(nameAndHead)) {
      extensionReasons.push('requires_xiaobai_media');
    }
    if (XIAOBAI_FRONTEND_DEP_RE.test(nameAndHead)) {
      extensionReasons.push('requires_xiaobai_frontend');
    }
    if (
      referencedXbVars.length === 0 &&
      !isLwbDynamicSlot &&
      XIAOBAI_TASK_DEP_RE.test(name) &&
      content.trim().length < 200
    ) {
      extensionReasons.push('requires_xiaobai_task');
    }
    if (EJS_FRAGMENT_RE.test(content)) {
      extensionReasons.push('contains_unexecuted_ejs');
    }

    return {
      identifier: entry.identifier,
      isMarker,
      isPureXmlShell,
      ...(parsedXml ? { xmlTagName: parsedXml.tagName } : {}),
      isDetached,
      dependsOnSkippedExtension: extensionReasons.length > 0,
      extensionReasons,
      referencedXbVars,
      isLwbDynamicSlot,
    };
  });
}
