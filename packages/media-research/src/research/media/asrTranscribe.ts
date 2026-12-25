import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  isCliProtocol,
  isDetachedProcessGroupSupported,
  isGoogleProtocol,
  isLocalProviderKey,
  type ApiKeyEntry,
  type ModelConfig,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { systemFetch } from '@closure/shell-core/net/systemFetch';
import { activeChildGroups } from '@closure/shell-core/platform/activeChildGroups';
import { getCachedDarwinHydratedPath as getHydratedPosixPath } from '@closure/shell-core/platform/adapter/darwin/shellPath';
import {
  resolveDarwinSystemProxy as resolveMacosSystemProxy,
  type DarwinShellAndProxyDeps as SystemProxyResolverDeps,
} from '@closure/shell-core/platform/adapter/darwin/shellAndProxy';
import type { ProxyResolveOptions } from '@closure/shell-core/platform/adapter/types';
import { buildCliProxyEnvOverlay as buildCliProxyEnv } from '@closure/shell-core/platform/adapter/sharedProxy';
import {
  LocalOnlyModelBlockedError,
  isProjectLocalOnly,
} from '@closure/pi-runtime-host/runtime/modelGateway/localOnlyPolicy';
import { resolveGoogleConfig } from '@closure/pi-runtime-host/runtime/piDurable/googleNative';
import {
  getResearchAsrMode,
  resolveManagedFfmpegExecutables,
  resolveManagedWhisperRuntime,
} from '../managedTools';
import { terminateTree } from './mediaProcess';

const SAFE_ASR_LANGUAGE_RE = /^(?:auto|[a-zA-Z]{2,8}(?:[-_][a-zA-Z0-9]{1,8})?)$/;
const WINDOWS_RESERVED_STEM_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const EXPLICIT_AUDIO_MODEL_RE = /whisper|transcribe|audio|asr|stt/i;
const KNOWN_NON_ASR_HOSTS = [
  'anthropic.com',
  'deepseek.com',
  'x.ai',
  'perplexity.ai',
  'openrouter.ai',
  'moonshot.cn',
  'moonshot.ai',
  'minimax.chat',
  'minimaxi.com',
  'baichuan-ai.com',
  'cohere.ai',
  'cohere.com',
  'mistral.ai',
] as const;
const KNOWN_OPENAI_AUDIO_HOSTS = ['api.openai.com', 'api.groq.com'] as const;

function isExplicitAudioModel(m: ApiKeyEntry['models'][number]): boolean {
  return (
    m.enabled !== false &&
    (EXPLICIT_AUDIO_MODEL_RE.test(m.id) || EXPLICIT_AUDIO_MODEL_RE.test(m.alias ?? ''))
  );
}

function matchesHostList(hostname: string, list: readonly string[]): boolean {
  const norm = hostname
    .replace(/^\[|\]$/g, '')
    .toLowerCase()
    .replace(/\.$/, '');
  return list.some((domain) => norm === domain || norm.endsWith(`.${domain}`));
}

/**
 * Strictly selects only API keys whose protocol/provider supports audio transcription:
 * - Rejects decision keys, CLI protocols, `anthropic-compatible`, `openai-chatgpt`, and unknown protocols.
 * - Accepts Google/Gemini multimodal protocols when a direct API key and enabled model exist.
 * - Accepts `openai-compatible` ONLY when baseUrl is NOT a known text-only vendor (e.g. DeepSeek/Anthropic/xAI)
 *   AND either an explicit audio/whisper/transcribe model is enabled or the host is an official Whisper-capable endpoint.
 */
export function isAsrCapableApiKey(key: ApiKeyEntry): boolean {
  if (key.decision || isCliProtocol(key.protocol)) return false;
  const apiKey = (key.apiKey ?? '').trim();
  const keylessLocal = key.protocol === 'openai-compatible' && isLocalProviderKey(key);
  if (!apiKey && !keylessLocal) return false;
  const enabledModels = key.models.filter((m) => m.enabled !== false);
  if (enabledModels.length === 0) return false;
  if (isGoogleProtocol(key.protocol)) return enabledModels.some((m) => /gemini/i.test(m.id));
  if (key.protocol !== 'openai-compatible') return false;

  const rawBaseUrl = (key.baseUrl ?? '').trim();
  if (!rawBaseUrl) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawBaseUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (matchesHostList(parsed.hostname, KNOWN_NON_ASR_HOSTS)) return false;

  if (enabledModels.some(isExplicitAudioModel)) return true;

  const normHost = parsed.hostname
    .replace(/^\[|\]$/g, '')
    .toLowerCase()
    .replace(/\.$/, '');
  return (KNOWN_OPENAI_AUDIO_HOSTS as readonly string[]).includes(normHost);
}

function redactAsrSecrets(text: string, secrets: readonly (string | undefined)[]): string {
  let out = text;
  for (const rawSecret of secrets) {
    const secret = rawSecret?.trim();
    if (!secret) continue;
    out = out.split(secret).join('[REDACTED]');
    const encoded = encodeURIComponent(secret);
    if (encoded && encoded !== secret) {
      out = out.split(encoded).join('[REDACTED]');
    }
  }
  out = out.replace(/([?&](?:key|api_key|apikey)=)[^&\s"'`]+/gi, '$1[REDACTED]');
  out = out.replace(/\b(Bearer\s+)[^\s"'`]+/gi, '$1[REDACTED]');
  return out;
}

function normalizeAsrLanguage(rawLanguage: string | undefined): string | undefined {
  if (rawLanguage === undefined) return undefined;
  const trimmed = rawLanguage.trim();
  if (!trimmed) return undefined;
  if (!SAFE_ASR_LANGUAGE_RE.test(trimmed)) {
    throw new Error(
      `无效的语音转写语言参数「${trimmed.slice(0, 32)}」：仅支持 "auto" 或标准语言代码（如 zh、en、ja、zh-CN）。`,
    );
  }
  return trimmed.toLowerCase() === 'auto' ? 'auto' : trimmed;
}

function assertHttpEndpointUrl(rawUrl: string, label: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`${label} API 地址格式无效`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${label} API 地址仅允许 http:// 或 https:// 协议`);
  }
  return parsed.href;
}

export interface AsrCue {
  index: number;
  startMs: number;
  endMs: number;
  text: string;
}

export interface AsrTranscribeInput {
  projectPath: string;
  sourceAbsPath: string;
  sourceLabel: string;
  range?: { startMs: number; endMs: number };
  language?: string;
  mode?: 'auto' | 'api' | 'local';
  maxCues?: number;
  maxBytes?: number;
  signal?: AbortSignal;
}

export interface AsrTranscribeResult {
  modeUsed: 'api' | 'local';
  providerLabel: string;
  srtRelativePath: string;
  cueCount: number;
  cues: AsrCue[];
  truncated: boolean;
  rangeTranscribed: { startMs: number; endMs?: number };
  limitations: string[];
}

export interface AsrTranscribeDeps {
  ffmpegPath?: string;
  platform?: NodeJS.Platform;
  whisperRuntime?: { executable?: string; modelPath?: string; isFasterWhisper: boolean };
  readModelConfig?: () => ModelConfig;
  fetchFn?: (url: string, init?: RequestInit) => Promise<Response>;
  withWriteLock?: <T>(fn: () => Promise<T> | T) => Promise<T>;
  runProcessFn?: (
    executable: string,
    args: string[],
    opts: { cwd?: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal; timeoutMs: number },
  ) => Promise<{ stdout: string; stderr: string }>;
}

/** Max 15 minutes per single transcription call to keep latency and payload bounded. */
export const ASR_MAX_DURATION_MS = 15 * 60 * 1000;
export const ASR_MAX_API_AUDIO_BYTES = 24 * 1024 * 1024;

let asrDepsOverrideForTest: Partial<AsrTranscribeDeps> | null = null;

export function _setAsrTranscribeDepsForTest(deps: Partial<AsrTranscribeDeps> | null): void {
  asrDepsOverrideForTest = deps;
}

function formatSrtTimestamp(ms: number): string {
  const clamped = Math.max(0, Math.round(ms));
  const hours = Math.floor(clamped / 3_600_000);
  const minutes = Math.floor((clamped % 3_600_000) / 60_000);
  const seconds = Math.floor((clamped % 60_000) / 1_000);
  const millis = clamped % 1_000;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')},${String(millis).padStart(3, '0')}`;
}

function parseTimestampToMs(raw: string): number | null {
  const m = /^(?:(\d{1,3}):)?(\d{1,2}):(\d{2})[,.](\d{1,3})$/.exec(raw.trim());
  if (!m) return null;
  const hours = m[1] ? Number.parseInt(m[1], 10) : 0;
  const minutes = Number.parseInt(m[2], 10);
  const seconds = Number.parseInt(m[3], 10);
  const millis = Number.parseInt(m[4].padEnd(3, '0').slice(0, 3), 10);
  return ((hours * 60 + minutes) * 60 + seconds) * 1_000 + millis;
}

export function parseSubtitleTextToCues(rawText: string, offsetMs = 0): AsrCue[] {
  const cleaned = rawText
    .replace(/^\uFEFF/, '')
    .replace(/^```(?:srt|vtt|text)?\s*\r?\n/i, '')
    .replace(/\r?\n```\s*$/i, '')
    .trim();
  if (!cleaned) return [];

  const blocks = cleaned.split(/\r?\n\s*\r?\n/);
  const cues: AsrCue[] = [];
  for (const block of blocks) {
    const lines = block
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length === 0) continue;
    if (/^WEBVTT\b/i.test(lines[0]) || /^NOTE\b/i.test(lines[0])) continue;

    let timeLineIdx = 0;
    if (!lines[0].includes('-->') && lines.length >= 2 && lines[1].includes('-->')) {
      timeLineIdx = 1;
    }
    const timeLine = lines[timeLineIdx];
    if (!timeLine || !timeLine.includes('-->')) continue;

    const arrowParts = timeLine.split('-->');
    if (arrowParts.length < 2) continue;
    const startRaw = arrowParts[0].trim();
    const endRaw = arrowParts[1].trim().split(/\s+/)[0];
    const startMs = parseTimestampToMs(startRaw);
    const endMs = parseTimestampToMs(endRaw);
    if (startMs === null || endMs === null) continue;

    const text = lines
      .slice(timeLineIdx + 1)
      .join('\n')
      .trim();
    if (!text) continue;

    cues.push({
      index: cues.length + 1,
      startMs: startMs + offsetMs,
      endMs: Math.max(startMs + offsetMs, endMs + offsetMs),
      text,
    });
  }
  return cues;
}

export function serializeCuesToSrt(cues: readonly AsrCue[]): string {
  return (
    cues
      .map(
        (cue, idx) =>
          `${idx + 1}\n${formatSrtTimestamp(cue.startMs)} --> ${formatSrtTimestamp(cue.endMs)}\n${cue.text}`,
      )
      .join('\n\n') + (cues.length > 0 ? '\n' : '')
  );
}

export async function resolveAsrProcessEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  deps: SystemProxyResolverDeps &
    Pick<ProxyResolveOptions, 'bypassCache' | 'resolveSessionProxy'> & {
      readonly platform?: NodeJS.Platform;
    } = {},
): Promise<NodeJS.ProcessEnv> {
  const platform = deps.platform ?? process.platform;
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  if (platform === 'darwin') {
    const hydrated = getHydratedPosixPath(baseEnv, baseEnv.HOME);
    if (hydrated) env.PATH = hydrated;
    try {
      const proxyInfo = await resolveMacosSystemProxy(
        'https://api.openai.com',
        {
          env: baseEnv,
          bypassCache: deps.bypassCache,
          resolveSessionProxy: deps.resolveSessionProxy,
        },
        deps,
      );
      Object.assign(env, buildCliProxyEnv(env, proxyInfo));
    } catch {
      /* best-effort proxy propagation */
    }
  }
  return env;
}

async function defaultRunProcess(
  executable: string,
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal; timeoutMs: number },
): Promise<{ stdout: string; stderr: string }> {
  opts.signal?.throwIfAborted();
  const childEnv = await resolveAsrProcessEnv(opts.env ?? process.env);
  opts.signal?.throwIfAborted();
  const child = spawn(executable, args, {
    cwd: opts.cwd ?? path.dirname(executable),
    env: childEnv,
    windowsHide: true,
    shell: false,
    detached: isDetachedProcessGroupSupported(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const untrackChild = activeChildGroups.track(child.pid, 'research-asr-process');

  let stdout = '';
  let stderr = '';
  let stoppedReason: Error | null = null;

  const stop = (reason: Error) => {
    if (stoppedReason) return;
    stoppedReason = reason;
    if (child.pid) {
      void terminateTree(child.pid).catch(() => undefined);
    }
  };

  const onAbort = () => stop(new Error('media-operation-cancelled'));
  const timer = setTimeout(() => stop(new Error('media-asr-timeout')), opts.timeoutMs);
  opts.signal?.addEventListener('abort', onAbort, { once: true });

  child.stdout.on('data', (chunk: Buffer) => {
    if (stdout.length < 2 * 1024 * 1024) stdout += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-16_384);
  });

  try {
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.on('error', (err) => {
        untrackChild();
        reject(err);
      });
      child.on('close', (code) => {
        untrackChild();
        resolve(code);
      });
    });
    if (stoppedReason) throw stoppedReason;
    if (exitCode !== 0) {
      throw new Error(`进程退出码 ${exitCode}${stderr ? `：${stderr.trim().slice(0, 300)}` : ''}`);
    }
    return { stdout, stderr };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onAbort);
    untrackChild();
  }
}

async function extractAudioForAsr(options: {
  ffmpegPath: string;
  sourceAbsPath: string;
  tempDir: string;
  startMs: number;
  durationMs: number;
  preferMp3: boolean;
  signal?: AbortSignal;
  runProcess: NonNullable<AsrTranscribeDeps['runProcessFn']>;
}): Promise<{ audioPath: string; mimeType: 'audio/mpeg' | 'audio/wav' }> {
  const { ffmpegPath, sourceAbsPath, tempDir, startMs, durationMs, preferMp3, signal, runProcess } =
    options;
  const baseArgs = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-nostdin',
    '-y',
    ...(startMs > 0 ? ['-ss', (startMs / 1000).toFixed(3)] : []),
    '-i',
    sourceAbsPath,
    '-t',
    (durationMs / 1000).toFixed(3),
    '-vn',
    '-ac',
    '1',
    '-ar',
    '16000',
  ];

  if (preferMp3) {
    const mp3Path = path.join(tempDir, 'extracted.mp3');
    try {
      await runProcess(ffmpegPath, [...baseArgs, '-b:a', '32k', mp3Path], {
        cwd: tempDir,
        signal,
        timeoutMs: 120_000,
      });
      if (existsSync(mp3Path) && statSync(mp3Path).size > 0) {
        return { audioPath: mp3Path, mimeType: 'audio/mpeg' };
      }
    } catch (err) {
      if (signal?.aborted) throw err;
      // Fall back to PCM WAV if libmp3lame is unavailable in user's FFmpeg build
    }
  }

  const wavPath = path.join(tempDir, 'extracted.wav');
  await runProcess(ffmpegPath, [...baseArgs, '-c:a', 'pcm_s16le', wavPath], {
    cwd: tempDir,
    signal,
    timeoutMs: 120_000,
  });
  if (!existsSync(wavPath) || statSync(wavPath).size === 0) {
    throw new Error('无法从该媒体文件中提取有效音轨（该视频可能是无音轨静音文件）。');
  }
  return { audioPath: wavPath, mimeType: 'audio/wav' };
}

async function transcribeWithOpenAiEndpoint(options: {
  key: ApiKeyEntry;
  audioBytes: Buffer;
  mimeType: 'audio/mpeg' | 'audio/wav';
  language?: string;
  durationMs: number;
  offsetMs: number;
  signal?: AbortSignal;
  fetchFn: (url: string, init?: RequestInit) => Promise<Response>;
}): Promise<{ cues: AsrCue[]; providerLabel: string }> {
  const { key, audioBytes, mimeType, language, durationMs, offsetMs, signal, fetchFn } = options;
  const baseUrl = (key.baseUrl ?? '').trim().replace(/\/+$/, '');
  const apiKey = (key.apiKey ?? '').trim();
  if (!baseUrl || (!apiKey && !isLocalProviderKey(key))) {
    throw new Error(`模型密钥「${key.name}」缺少 API 地址或密钥`);
  }

  const audioModel = key.models.find(isExplicitAudioModel)?.id ?? 'whisper-1';
  const ext = mimeType === 'audio/mpeg' ? 'mp3' : 'wav';
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(audioBytes)], { type: mimeType }), `audio.${ext}`);
  form.append('model', audioModel);
  form.append('response_format', 'srt');
  if (language && language !== 'auto') {
    form.append('language', language);
  }

  const endpoint = assertHttpEndpointUrl(
    /\/v\d+$/i.test(baseUrl)
      ? `${baseUrl}/audio/transcriptions`
      : `${baseUrl}/v1/audio/transcriptions`,
    `模型密钥「${key.name}」`,
  );

  const res = await fetchFn(endpoint, {
    method: 'POST',
    redirect: 'error',
    headers: {
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      ...(key.customHeaders ?? {}),
    },
    body: form,
    signal,
  });

  if (!res.ok) {
    const errBody = redactAsrSecrets(await res.text().catch(() => ''), [apiKey]).slice(0, 240);
    throw new Error(`HTTP ${res.status}${errBody ? `: ${errBody}` : ''}`);
  }

  const rawText = await res.text();
  let cues = parseSubtitleTextToCues(rawText, offsetMs);
  if (cues.length === 0) {
    try {
      const parsed = JSON.parse(rawText) as {
        text?: string;
        segments?: Array<{ start?: number; end?: number; text?: string }>;
      };
      if (Array.isArray(parsed.segments) && parsed.segments.length > 0) {
        cues = parsed.segments
          .filter((seg) => Boolean(seg.text?.trim()))
          .map((seg, idx) => ({
            index: idx + 1,
            startMs: Math.round((seg.start ?? 0) * 1000) + offsetMs,
            endMs: Math.round((seg.end ?? (seg.start ?? 0) + 2) * 1000) + offsetMs,
            text: seg.text!.trim(),
          }));
      } else if (parsed.text?.trim()) {
        cues = [
          {
            index: 1,
            startMs: offsetMs,
            endMs: offsetMs + Math.max(1000, durationMs),
            text: parsed.text.trim(),
          },
        ];
      }
    } catch {
      if (rawText.trim()) {
        cues = [
          {
            index: 1,
            startMs: offsetMs,
            endMs: offsetMs + Math.max(1000, durationMs),
            text: rawText.trim(),
          },
        ];
      }
    }
  }

  return {
    cues,
    providerLabel: `${key.name} (${audioModel})`,
  };
}

async function transcribeWithGeminiEndpoint(options: {
  key: ApiKeyEntry;
  audioBytes: Buffer;
  mimeType: 'audio/mpeg' | 'audio/wav';
  language?: string;
  durationMs: number;
  offsetMs: number;
  signal?: AbortSignal;
  fetchFn: (url: string, init?: RequestInit) => Promise<Response>;
}): Promise<{ cues: AsrCue[]; providerLabel: string }> {
  const { key, audioBytes, mimeType, language, durationMs, offsetMs, signal, fetchFn } = options;
  const apiKey = (key.apiKey ?? '').trim();
  if (!apiKey) {
    throw new Error(`Google 模型配置「${key.name}」未配置直接 API Key`);
  }
  const model = key.models.find((m) => m.enabled !== false && /gemini/i.test(m.id))?.id;
  if (!model) throw new Error(`Google 模型配置「${key.name}」未启用任何 Gemini 模型`);
  let endpointBase = 'https://generativelanguage.googleapis.com/v1beta';
  if (key.google) {
    endpointBase = resolveGoogleConfig(key).baseUrl;
  } else if (key.baseUrl?.trim()) {
    const cleaned = key.baseUrl.trim().replace(/\/+$/, '');
    endpointBase = /\/v1(?:beta)?$/i.test(cleaned) ? cleaned : `${cleaned}/v1beta`;
  }
  const safeBase = assertHttpEndpointUrl(endpointBase, `Google 模型配置「${key.name}」`).replace(
    /\/+$/,
    '',
  );
  const url = `${safeBase}/models/${encodeURIComponent(model)}:generateContent`;
  const langInstruction = language && language !== 'auto' ? `目标语言提示：${language}。` : '';

  const res = await fetchFn(url, {
    method: 'POST',
    redirect: 'error',
    headers: {
      'content-type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify({
      contents: [
        {
          role: 'user',
          parts: [
            {
              text: `请将这段音频逐句准确转写为标准 SRT 字幕格式（序号 + HH:MM:SS,mmm --> HH:MM:SS,mmm + 原文台词）。${langInstruction}严禁编造音频中没有的内容，严禁输出任何解释性前后缀。若音频完全静音或无语音，仅输出空字符串。`,
            },
            {
              inlineData: {
                mimeType,
                data: audioBytes.toString('base64'),
              },
            },
          ],
        },
      ],
      generationConfig: {
        temperature: 0,
      },
    }),
    signal,
  });

  if (!res.ok) {
    const errBody = redactAsrSecrets(await res.text().catch(() => ''), [apiKey]).slice(0, 240);
    throw new Error(`Gemini HTTP ${res.status}${errBody ? `: ${errBody}` : ''}`);
  }

  const data = (await res.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  const text =
    data.candidates?.[0]?.content?.parts
      ?.map((p) => p.text ?? '')
      .join('\n')
      .trim() ?? '';
  let cues = parseSubtitleTextToCues(text, offsetMs);
  if (cues.length === 0 && text) {
    cues = [
      {
        index: 1,
        startMs: offsetMs,
        endMs: offsetMs + Math.max(1000, durationMs),
        text,
      },
    ];
  }
  return {
    cues,
    providerLabel: `${key.name} (${model})`,
  };
}

export async function runAsrTranscribe(
  input: AsrTranscribeInput,
  customDeps?: Partial<AsrTranscribeDeps>,
): Promise<AsrTranscribeResult> {
  const deps: AsrTranscribeDeps = {
    ...asrDepsOverrideForTest,
    ...customDeps,
  };
  input.signal?.throwIfAborted();
  const normalizedLanguage = normalizeAsrLanguage(input.language);
  assertWithinProject(input.projectPath, input.sourceAbsPath);
  if (!existsSync(input.sourceAbsPath) || !statSync(input.sourceAbsPath).isFile()) {
    throw new Error(`待转写的媒体文件不存在：${input.sourceLabel}`);
  }

  const ffmpegPath = deps.ffmpegPath ?? resolveManagedFfmpegExecutables().ffmpeg;
  if (!ffmpegPath) {
    throw new Error(
      'media-dependency-missing:ffmpeg — 未检测到本地 FFmpeg 组件，无法抽取音轨。请前往「设置 → 联网研究 → 本地媒体与扩展组件」一键下载安装 FFmpeg。',
    );
  }

  const selectedMode: 'api' | 'local' =
    input.mode && input.mode !== 'auto' ? input.mode : getResearchAsrMode();
  const runProcess = deps.runProcessFn ?? defaultRunProcess;
  const fetchFn = deps.fetchFn ?? ((url: string, init?: RequestInit) => systemFetch(url, init));

  const startMs = Math.max(0, Math.floor(input.range?.startMs ?? 0));
  const requestedEndMs =
    input.range?.endMs !== undefined
      ? Math.max(startMs + 500, Math.floor(input.range.endMs))
      : undefined;
  const rawDurationMs =
    requestedEndMs !== undefined ? requestedEndMs - startMs : ASR_MAX_DURATION_MS;
  const durationMs = Math.min(rawDurationMs, ASR_MAX_DURATION_MS);
  const limitations: string[] = [
    '语音转写字幕由音轨自动识别生成，同音词或专有名词可能存在误差，不代表人工校对原稿。',
  ];
  if (rawDurationMs > ASR_MAX_DURATION_MS) {
    limitations.push(
      `单次语音转写上限为 15 分钟，本次已截取 [${startMs}ms, ${startMs + durationMs}ms] 区间；后续片段可传 range 分段转写。`,
    );
  }

  const tempDir = path.join(input.projectPath, 'materials', '.derived', '.asr-tmp', randomUUID());
  assertWithinProject(input.projectPath, tempDir);
  mkdirSync(tempDir, { recursive: true });

  try {
    let cues: AsrCue[] = [];
    let providerLabel = '';

    if (selectedMode === 'local') {
      const whisper = deps.whisperRuntime ?? resolveManagedWhisperRuntime();
      if (!whisper.executable || (!whisper.isFasterWhisper && !whisper.modelPath)) {
        throw new Error(
          '本地离线 Whisper 引擎或模型尚未就绪。请前往「设置 → 联网研究 → 本地媒体与扩展组件」一键下载离线引擎与模型，或切换为「复用已配模型 API」。',
        );
      }
      const { audioPath } = await extractAudioForAsr({
        ffmpegPath,
        sourceAbsPath: input.sourceAbsPath,
        tempDir,
        startMs,
        durationMs,
        preferMp3: false,
        signal: input.signal,
        runProcess,
      });

      const outPrefix = path.join(tempDir, 'transcript');
      const whisperDir = path.dirname(whisper.executable);
      const whisperEnv =
        (deps.platform ?? process.platform) === 'linux'
          ? {
              ...process.env,
              LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH
                ? `${whisperDir}:${process.env.LD_LIBRARY_PATH}`
                : whisperDir,
            }
          : undefined;
      if (whisper.isFasterWhisper) {
        const args = [
          audioPath,
          '--output_format',
          'srt',
          '--output_dir',
          tempDir,
          ...(normalizedLanguage && normalizedLanguage !== 'auto'
            ? ['--language', normalizedLanguage]
            : []),
        ];
        await runProcess(whisper.executable, args, {
          cwd: whisperDir,
          ...(whisperEnv ? { env: whisperEnv } : {}),
          signal: input.signal,
          timeoutMs: 300_000,
        });
      } else {
        const args = [
          '-m',
          whisper.modelPath!,
          '-f',
          audioPath,
          '-osrt',
          '-of',
          outPrefix,
          '-l',
          normalizedLanguage || 'auto',
        ];
        await runProcess(whisper.executable, args, {
          cwd: whisperDir,
          ...(whisperEnv ? { env: whisperEnv } : {}),
          signal: input.signal,
          timeoutMs: 300_000,
        });
      }

      const srtCandidates = [
        `${outPrefix}.srt`,
        `${audioPath}.srt`,
        path.join(tempDir, 'extracted.srt'),
      ];
      const srtFile = srtCandidates.find((f) => existsSync(f));
      const srtText = srtFile ? readFileSync(srtFile, 'utf8') : '';
      cues = parseSubtitleTextToCues(srtText, startMs);
      providerLabel = `本地 Whisper (${path.basename(whisper.executable)})`;
    } else {
      const localOnly = isProjectLocalOnly(input.projectPath);
      const modelConfig = (deps.readModelConfig ?? readModelConfigFromDisk)();
      const httpKeys = modelConfig.keys.filter(
        (k) => isAsrCapableApiKey(k) && (!localOnly || isLocalProviderKey(k)),
      );
      if (httpKeys.length === 0) {
        if (localOnly)
          throw new LocalOnlyModelBlockedError([], { slot: 'asr', noLocalModel: true });
        throw new Error(
          '当前未配置可用于语音转写的在线模型 API Key。请在「模型设置」中添加 OpenAI / Gemini API 密钥，或前往「设置 → 联网研究 → 本地媒体与扩展组件」切换为「本地离线 Whisper」。',
        );
      }

      const { audioPath, mimeType } = await extractAudioForAsr({
        ffmpegPath,
        sourceAbsPath: input.sourceAbsPath,
        tempDir,
        startMs,
        durationMs,
        preferMp3: true,
        signal: input.signal,
        runProcess,
      });

      const audioBytes = readFileSync(audioPath);
      if (audioBytes.byteLength > ASR_MAX_API_AUDIO_BYTES) {
        throw new Error(
          '提取的音频片段超过在线语音转写单次 24MB 上限，请通过 range 参数缩小时间范围后重试。',
        );
      }

      // Sort keys: explicit whisper/audio models first, then Gemini multimodal, then general OpenAI
      const score = (k: ApiKeyEntry) =>
        k.models.some(isExplicitAudioModel) ? 0 : isGoogleProtocol(k.protocol) ? 1 : 2;
      const orderedKeys = [...httpKeys].sort((a, b) => score(a) - score(b));

      const attemptErrors: string[] = [];
      let succeeded = false;
      for (const key of orderedKeys) {
        input.signal?.throwIfAborted();
        try {
          const opts = {
            key,
            audioBytes,
            mimeType,
            language: normalizedLanguage,
            durationMs,
            offsetMs: startMs,
            signal: input.signal,
            fetchFn,
          };
          const res = isGoogleProtocol(key.protocol)
            ? await transcribeWithGeminiEndpoint(opts)
            : await transcribeWithOpenAiEndpoint(opts);
          cues = res.cues;
          providerLabel = res.providerLabel;
          succeeded = true;
          break;
        } catch (err) {
          if (input.signal?.aborted) throw err;
          const rawMessage = err instanceof Error ? err.message : String(err);
          attemptErrors.push(`${key.name}: ${redactAsrSecrets(rawMessage, [key.apiKey])}`);
        }
      }

      if (!succeeded) {
        const safeErrors = redactAsrSecrets(
          attemptErrors.join('；'),
          orderedKeys.map((k) => k.apiKey),
        );
        throw new Error(
          `在线模型 API 语音转写未能完成（${safeErrors}）。如需免 API 离线转写，可前往「设置 → 联网研究 → 本地媒体与扩展组件」切换为「本地离线 Whisper」并一键下载离线引擎。`,
        );
      }
    }

    const derivedAsrDir = path.join(input.projectPath, 'materials', '.derived', 'asr');
    assertWithinProject(input.projectPath, derivedAsrDir);

    const rawStem =
      path
        .basename(input.sourceLabel, path.extname(input.sourceLabel))
        .replace(/[^a-zA-Z0-9_\u4e00-\u9fa5-]+/g, '_')
        .slice(0, 48) || 'media';
    const safeStem = WINDOWS_RESERVED_STEM_RE.test(rawStem) ? `_${rawStem}` : rawStem;
    const hashSuffix = createHash('sha256')
      .update(`${input.sourceAbsPath}:${startMs}:${durationMs}:${selectedMode}`)
      .digest('hex')
      .slice(0, 8);
    const srtFileName = `${safeStem}-${hashSuffix}.srt`;
    const srtAbsPath = path.join(derivedAsrDir, srtFileName);
    assertWithinProject(input.projectPath, srtAbsPath);
    const runWrite = deps.withWriteLock ?? ((fn: () => void) => Promise.resolve(fn()));
    await runWrite(() => {
      mkdirSync(derivedAsrDir, { recursive: true });
      atomicWriteFileSync(srtAbsPath, serializeCuesToSrt(cues), 'utf8');
    });

    const srtRelativePath = path.posix.join('materials', '.derived', 'asr', srtFileName);
    const maxCues = Math.min(Math.max(1, input.maxCues ?? 200), 1000);
    const maxBytes = Math.min(Math.max(1024, input.maxBytes ?? 64_000), 256_000);

    const returnedCues: AsrCue[] = [];
    let usedBytes = 0;
    let truncated = false;
    for (const cue of cues) {
      const cueBytes = Buffer.byteLength(cue.text, 'utf8') + 32;
      if (returnedCues.length >= maxCues || usedBytes + cueBytes > maxBytes) {
        truncated = true;
        break;
      }
      returnedCues.push(cue);
      usedBytes += cueBytes;
    }

    return {
      modeUsed: selectedMode,
      providerLabel,
      srtRelativePath,
      cueCount: cues.length,
      cues: returnedCues,
      truncated,
      rangeTranscribed: {
        startMs,
        ...(requestedEndMs !== undefined ? { endMs: startMs + durationMs } : {}),
      },
      limitations,
    };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}
