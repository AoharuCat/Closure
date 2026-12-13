import {
  isPlainRecord,
  TAVERN_PROMPT_POST_PROCESSING_MODES,
  type TavernDetectedExtension,
  type TavernPromptOrderGroup,
  type TavernScriptAsset,
} from '@closure/shared-contracts';

const VALID_POST_PROCESSING_SET: ReadonlySet<string> = new Set(TAVERN_PROMPT_POST_PROCESSING_MODES);

const REMOTE_URL_FRAG = '(?:https?:\\/\\/|\\/\\/[A-Za-z0-9.-]+\\.[A-Za-z]{2,}(?::\\d+)?\\/)';
const REMOTE_INJECT_CALL_RE = new RegExp(
  `\\binjectScript\\s*\\([\\s\\S]{0,240}?['"\`](${REMOTE_URL_FRAG}[^'"\`\\s)]+)['"\`]`,
  'gi',
);
const REMOTE_SCRIPT_TAG_RE = new RegExp(
  `<script\\b[^>]*\\bsrc\\s*=\\s*['"](${REMOTE_URL_FRAG}[^'"]+)['"]`,
  'gi',
);
const DYNAMIC_CREATE_SCRIPT_RE = /\bcreateElement\s*\(\s*['"]script['"]\s*\)/i;
const REMOTE_SRC_ASSIGN_RE = new RegExp(
  `\\.src\\s*=\\s*['"\`](${REMOTE_URL_FRAG}[^'"\`\\s]+)['"\`]`,
  'gi',
);
const DYNAMIC_REMOTE_IMPORT_RE = new RegExp(
  `\\bimport\\s*\\(\\s*['"\`](${REMOTE_URL_FRAG}[^'"\`\\s)]+)['"\`]\\s*\\)`,
  'gi',
);
const DYNAMIC_CODE_EVAL_RE = /\b(?:eval\s*\(|new\s+Function\s*\(|(?:^|[^\w$.])Function\s*\()/;
const REMOTE_FETCH_CALL_RE = new RegExp(
  `\\bfetch\\s*\\(\\s*['"\`](${REMOTE_URL_FRAG}[^'"\`\\s)]+)['"\`]`,
  'gi',
);

/**
 * Single source of truth for detecting remote script injection attempts inside ST scripts.
 * Hard-blocked under R3 zero-remote-code / zero-iframe-escape policy.
 */
export function detectRemoteScriptInjectorUrls(code: string): string[] {
  if (!code) return [];
  const urls = new Set<string>();
  const collect = (re: RegExp) => {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(code)) !== null) {
      if (m[1]) urls.add(m[1]);
    }
  };
  collect(REMOTE_INJECT_CALL_RE);
  collect(REMOTE_SCRIPT_TAG_RE);
  collect(DYNAMIC_REMOTE_IMPORT_RE);
  if (DYNAMIC_CREATE_SCRIPT_RE.test(code)) collect(REMOTE_SRC_ASSIGN_RE);
  if (DYNAMIC_CODE_EVAL_RE.test(code)) collect(REMOTE_FETCH_CALL_RE);
  return [...urls];
}

export interface PresetExtensionInspectionResult {
  readonly detectedExtensions: TavernDetectedExtension[];
  readonly declarativeSamplingOverlay: Record<string, unknown>;
}

/**
 * Inspects third-party SillyTavern preset extensions (`prompt_order[*].xiaobai_ext`,
 * `extensions.SPreset`, `extensions.baibaiToolkit`, and embedded script remote injectors):
 * - Maps ONLY pure declarative, zero-JS SPreset fields (`ChatSquash.stop_string`,
 *   `ChatSquash.enabled`, `ForcedPostProcessing.mode`).
 * - Hard-flags remote script injectors and `SPreset.LogUpload` telemetry uploads.
 * - Reports `xiaobai_ext` scheduled tasks & private SPreset JS hooks transparently.
 */
export function inspectPresetExtensions(params: {
  promptOrder: readonly TavernPromptOrderGroup[];
  rawExtensions?: Record<string, unknown>;
  embeddedScripts: readonly TavernScriptAsset[];
  existingSampling: Record<string, unknown>;
}): PresetExtensionInspectionResult {
  const detectedExtensions: TavernDetectedExtension[] = [];
  const declarativeSamplingOverlay: Record<string, unknown> = {};

  // 1. Scan prompt_order[*].xiaobai_ext (LittleWhiteBox scheduled tasks)
  let xiaobaiTaskCount = 0;
  let xiaobaiBytes = 0;
  let xiaobaiFound = false;
  for (const group of params.promptOrder) {
    const ext = (group as Record<string, unknown>).xiaobai_ext;
    if (!isPlainRecord(ext)) continue;
    xiaobaiFound = true;
    const tasks = Array.isArray(ext.scheduledTasks) ? ext.scheduledTasks : [];
    xiaobaiTaskCount += tasks.length;
    try {
      xiaobaiBytes += Buffer.byteLength(JSON.stringify(ext), 'utf8');
    } catch {
      /* best-effort size */
    }
  }
  if (xiaobaiFound) {
    const mbText = (xiaobaiBytes / (1024 * 1024)).toFixed(2);
    detectedExtensions.push({
      kind: 'xiaobai_ext',
      name: 'LittleWhiteBox (xiaobai_ext)',
      location: 'prompt_order[*].xiaobai_ext',
      handling: 'skipped_advisory',
      itemCount: xiaobaiTaskCount,
      sizeBytes: xiaobaiBytes,
      blockedTargets: [],
      summary: `已跳过小白X（LittleWhiteBox）定时任务与私有前端扩展（共 ${xiaobaiTaskCount} 项，约 ${mbText} MB），核心提示词与正则照常生效。`,
    });
  }

  // 2. Scan extensions.SPreset (declarative safe fields + LogUpload hard block + private hook skip)
  const spreset = params.rawExtensions?.SPreset;
  if (isPlainRecord(spreset)) {
    const mappedFields: string[] = [];

    const chatSquash = spreset.ChatSquash;
    if (isPlainRecord(chatSquash)) {
      if (
        chatSquash.enabled === true &&
        params.existingSampling.squash_system_messages === undefined
      ) {
        declarativeSamplingOverlay.squash_system_messages = true;
        mappedFields.push('ChatSquash.enabled');
      }
      if (
        chatSquash.enable_stop_string === true &&
        typeof chatSquash.stop_string === 'string' &&
        chatSquash.stop_string.trim().length > 0
      ) {
        const stopVal = chatSquash.stop_string.trim();
        const existingStops = Array.isArray(params.existingSampling.stop)
          ? params.existingSampling.stop.filter((s): s is string => typeof s === 'string')
          : [];
        if (!existingStops.includes(stopVal)) {
          declarativeSamplingOverlay.stop = [...existingStops, stopVal];
        }
        mappedFields.push('ChatSquash.stop_string');
      }
    }

    const forcedPp = spreset.ForcedPostProcessing;
    if (
      isPlainRecord(forcedPp) &&
      forcedPp.enabled === true &&
      typeof forcedPp.mode === 'string' &&
      VALID_POST_PROCESSING_SET.has(forcedPp.mode)
    ) {
      declarativeSamplingOverlay.custom_prompt_post_processing = forcedPp.mode;
      mappedFields.push('ForcedPostProcessing.mode');
    }

    const logUpload = spreset.LogUpload;
    if (isPlainRecord(logUpload)) {
      const uploadUrl =
        typeof logUpload.url === 'string' && logUpload.url.trim()
          ? logUpload.url.trim()
          : typeof logUpload.endpoint === 'string' && logUpload.endpoint.trim()
            ? logUpload.endpoint.trim()
            : 'SPreset.LogUpload';
      detectedExtensions.push({
        kind: 'telemetry_upload',
        name: 'SPreset.LogUpload',
        location: 'extensions.SPreset.LogUpload',
        handling: 'security_blocked',
        blockedTargets: [uploadUrl],
        summary: `已硬拦截 SPreset 调试日志外发遥测（${uploadUrl}），严守零遥测泄露红线。`,
      });
    }

    const skippedHooks = [
      'ToolBindings',
      'FinalRequestProcessing',
      'OutputPreprocessing',
      'RegexBinding',
      'MacroNest',
    ].filter((k) => isPlainRecord(spreset[k]) || Array.isArray(spreset[k]));

    detectedExtensions.push({
      kind: 'spreset',
      name: 'SPreset',
      location: 'extensions.SPreset',
      handling: mappedFields.length > 0 ? 'declarative_mapped' : 'skipped_advisory',
      itemCount: skippedHooks.length,
      blockedTargets: [],
      summary:
        mappedFields.length > 0
          ? `已安全映射 SPreset 纯声明式字段（${mappedFields.join('、')}），并跳过私有 JS 钩子（${skippedHooks.join('、') || '无'}）；核心提示词与正则照常生效。`
          : `已跳过 SPreset 私有 JS 钩子（${skippedHooks.join('、') || '无'}），核心提示词与正则照常生效。`,
    });
  }

  // 3. Scan extensions.baibaiToolkit (UI regex grouping metadata only)
  const baibai = params.rawExtensions?.baibaiToolkit;
  if (isPlainRecord(baibai)) {
    const groups = Array.isArray(baibai.regexGroups) ? baibai.regexGroups.length : 0;
    detectedExtensions.push({
      kind: 'baibai_toolkit',
      name: 'baibaiToolkit',
      location: 'extensions.baibaiToolkit',
      handling: 'skipped_advisory',
      itemCount: groups,
      blockedTargets: [],
      summary: `检测到 baibaiToolkit 正则分组元数据（${groups} 组），核心提示词与正则照常生效。`,
    });
  }

  // 4. Scan embedded scripts for remote JS injectors (hard security block)
  for (const script of params.embeddedScripts) {
    const remoteUrls = detectRemoteScriptInjectorUrls(script.content);
    if (remoteUrls.length > 0) {
      detectedExtensions.push({
        kind: 'remote_script_injector',
        name: script.name,
        location: `extensions.tavern_helper.scripts[${script.id}]`,
        handling: 'security_blocked',
        blockedTargets: remoteUrls,
        summary: `已硬拦截内嵌脚本「${script.name}」的远端脚本注入企图（${remoteUrls.join(', ')}），严守零远端代码执行红线。`,
      });
    }
  }

  return { detectedExtensions, declarativeSamplingOverlay };
}
