import { useEffect, useRef, useState } from 'react';
import type { TranscribeMediaIpcResult } from '@closure/shared-contracts';
import { MicRegular } from '@fluentui/react-icons';
import { Button, Tooltip } from '../../shared/components/fluent';
import { AlertBanner, InlineNotice } from '../../shared/components/feedback';
import { transcribeMedia } from '../../shared/api/materials';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useMaterialsStore } from '../../shared/store/materialsStore';
import { useToastStore } from '../../shared/store/toastStore';

export const TRANSCRIBABLE_MEDIA_EXTENSIONS = new Set<string>([
  'mp3',
  'wav',
  'm4a',
  'flac',
  'ogg',
  'mp4',
  'webm',
  'mkv',
  'mov',
]);

function extractExtension(value?: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return null;
  if (!trimmed.includes('.') && !trimmed.includes('/') && !trimmed.includes('\\')) {
    return trimmed;
  }
  const dot = trimmed.lastIndexOf('.');
  if (dot < 0 || dot === trimmed.length - 1) return null;
  return trimmed.slice(dot + 1);
}

export function isTranscribableMediaMaterial(row: {
  format?: string | null;
  medium?: string | null;
  name?: string | null;
  sourcePath?: string | null;
}): boolean {
  const medium = row.medium?.trim().toLowerCase();
  if (medium === 'video' || medium === 'audio') return true;
  const formatExt = extractExtension(row.format);
  if (formatExt && TRANSCRIBABLE_MEDIA_EXTENSIONS.has(formatExt)) return true;
  const nameExt = extractExtension(row.name);
  if (nameExt && TRANSCRIBABLE_MEDIA_EXTENSIONS.has(nameExt)) return true;
  const pathExt = extractExtension(row.sourcePath);
  if (pathExt && TRANSCRIBABLE_MEDIA_EXTENSIONS.has(pathExt)) return true;
  return false;
}

const ENV_MISSING_RE =
  /whisper|asr|not configured|unavailable|enoent|no such file|ffmpeg|python|command not found|not found|未配置|不可用|未安装|环境/i;

export type TranscribeTranslateOr = (
  key: string,
  fallback: string,
  vars?: Record<string, string | number>,
) => string;

export function formatTranscribeErrorMessage(err: unknown, tOr: TranscribeTranslateOr): string {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  if (!raw.trim() || ENV_MISSING_RE.test(raw)) {
    return tOr(
      'materials.transcribe.envMissingHint',
      '本机尚未配置 Whisper 语音转写环境，或当前转写服务不可用。请在设置中检查语音转写配置后重试。',
    );
  }
  return tOr('materials.transcribe.failed', '语音转文字失败：{message}', { message: raw });
}

export function resolveTranscribeFailureMessage(
  result: TranscribeMediaIpcResult,
  tOr: TranscribeTranslateOr,
): string {
  const detail = result.limitations.filter((item) => item.trim().length > 0).join('；');
  if (!detail || ENV_MISSING_RE.test(detail)) {
    return tOr(
      'materials.transcribe.envMissingHint',
      '本机尚未配置 Whisper 语音转写环境，或当前转写服务不可用。请在设置中检查语音转写配置后重试。',
    );
  }
  return tOr('materials.transcribe.failed', '语音转文字失败：{message}', { message: detail });
}

export interface MaterialTranscribeControlProps {
  readonly materialId: string;
  readonly projectPath: string | null | undefined;
  readonly disabled?: boolean;
  readonly onTranscribed?: (result: TranscribeMediaIpcResult) => void;
  readonly onNotify?: (message: string, level: 'success' | 'warning' | 'error' | 'info') => void;
  readonly tOr: TranscribeTranslateOr;
}

export function MaterialTranscribeControl({
  materialId,
  projectPath,
  disabled = false,
  onTranscribed,
  onNotify,
  tOr,
}: MaterialTranscribeControlProps) {
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<TranscribeMediaIpcResult | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const activeScopeKey = `${projectPath ?? ''}::${materialId}`;
  const scopeKeyRef = useRef(activeScopeKey);

  useEffect(() => {
    scopeKeyRef.current = activeScopeKey;
    setRunning(false);
    setResult(null);
    setErrorMessage(null);
  }, [activeScopeKey]);

  const actionLabel = running
    ? tOr('materials.transcribe.running', '正在转写…')
    : tOr('materials.transcribe.action', '语音转文字（Whisper）');
  const blocked = disabled || running || !projectPath;

  const handleTranscribe = async () => {
    if (running) return;
    if (!projectPath) {
      const msg = tOr('materials.transcribe.noProject', '请先打开项目后再转写音视频材料');
      setErrorMessage(msg);
      onNotify?.(msg, 'warning');
      return;
    }
    const callScopeKey = scopeKeyRef.current;
    setRunning(true);
    setErrorMessage(null);
    try {
      const res = await transcribeMedia({ projectPath, materialId, mode: 'auto' });
      if (scopeKeyRef.current !== callScopeKey) return;
      if (!res.ok) {
        const msg = resolveTranscribeFailureMessage(res, tOr);
        setErrorMessage(msg);
        onNotify?.(msg, 'warning');
        return;
      }
      setResult(res);
      const charCount = res.plainText.trim().length;
      const toastMsg =
        charCount > 0
          ? tOr(
              'materials.transcribe.successToast',
              '已完成语音转文字，共 {chars} 字（{cues} 条字幕）',
              { chars: charCount, cues: res.cueCount },
            )
          : tOr('materials.transcribe.emptyOutput', '已完成转写，但未识别出有效文字内容。');
      onNotify?.(toastMsg, charCount > 0 ? 'success' : 'info');
      onTranscribed?.(res);
    } catch (err) {
      if (scopeKeyRef.current !== callScopeKey) return;
      const msg = formatTranscribeErrorMessage(err, tOr);
      setErrorMessage(msg);
      onNotify?.(msg, 'warning');
    } finally {
      if (scopeKeyRef.current === callScopeKey) {
        setRunning(false);
      }
    }
  };

  const previewText = result ? result.plainText.trim().slice(0, 320) : '';

  return (
    <div className="materials-transcribe-block" data-testid="materials-transcribe-block">
      <div className="materials-transcribe-actions">
        <Tooltip
          label={
            !projectPath
              ? tOr('materials.transcribe.noProject', '请先打开项目后再转写音视频材料')
              : tOr(
                  'materials.transcribe.hint',
                  '使用本机或已配置的 Whisper 服务将音视频转写为文字字幕',
                )
          }
          placement="top"
        >
          <Button
            type="button"
            size="small"
            appearance="secondary"
            icon={<MicRegular aria-hidden="true" />}
            disabled={blocked}
            data-testid="materials-transcribe-btn"
            data-materials-media-action="transcribe"
            onClick={() => {
              void handleTranscribe();
            }}
          >
            {actionLabel}
          </Button>
        </Tooltip>
      </div>

      {errorMessage && (
        <AlertBanner
          intent="warning"
          compact
          animated={false}
          data-testid="materials-transcribe-error"
          onDismiss={() => setErrorMessage(null)}
        >
          {errorMessage}
        </AlertBanner>
      )}

      {result && !errorMessage && (
        <div className="materials-transcribe-result" data-testid="materials-transcribe-result">
          <InlineNotice intent="success" compact animated={false}>
            {tOr(
              'materials.transcribe.summaryTitle',
              '已完成语音转文字（{chars} 字 · {cues} 条字幕）',
              { chars: result.plainText.trim().length, cues: result.cueCount },
            )}
          </InlineNotice>
          <div className="materials-media-kv">
            {result.providerLabel && (
              <span>
                {tOr('materials.transcribe.provider', '引擎：{provider}', {
                  provider: result.providerLabel,
                })}
              </span>
            )}
            {result.srtRelativePath && (
              <span>
                {tOr('materials.transcribe.srtPath', '字幕文件：{path}', {
                  path: result.srtRelativePath,
                })}
              </span>
            )}
          </div>
          {previewText ? (
            <p className="materials-transcribe-preview">
              {previewText}
              {result.plainText.trim().length > previewText.length ? '…' : ''}
            </p>
          ) : (
            <p className="materials-media-status-desc">
              {tOr('materials.transcribe.emptyOutput', '已完成转写，但未识别出有效文字内容。')}
            </p>
          )}
          {result.truncated && (
            <span className="materials-media-status-desc">
              {tOr('materials.transcribe.truncated', '结果较长，仅展示前段预览')}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

/** Compact row icon action for audio/video materials; self-manages IPC call & toast feedback. */
export function MaterialRowTranscribeButton({
  materialId,
  disabled = false,
  onTranscribed,
}: {
  readonly materialId: string;
  readonly disabled?: boolean;
  readonly onTranscribed?: () => void;
}) {
  const projectPath = useAppStore((s) => s.currentProject?.path ?? null);
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const showToast = useToastStore((s) => s.showToast);
  const { tOr } = useI18n(resolvedLocale);
  const [running, setRunning] = useState(false);

  if (!projectPath) return null;

  const handleClick = async () => {
    if (running || disabled) return;
    setRunning(true);
    try {
      const res = await transcribeMedia({ projectPath, materialId, mode: 'auto' });
      if (!res.ok) {
        showToast(resolveTranscribeFailureMessage(res, tOr), 'warning');
        return;
      }
      const chars = res.plainText.trim().length;
      showToast(
        chars > 0
          ? tOr(
              'materials.transcribe.successToast',
              '已完成语音转文字，共 {chars} 字（{cues} 条字幕）',
              { chars, cues: res.cueCount },
            )
          : tOr('materials.transcribe.emptyOutput', '已完成转写，但未识别出有效文字内容。'),
        chars > 0 ? 'success' : 'info',
      );
      onTranscribed?.();
      void useMaterialsStore.getState().loadMaterialsList(true);
    } catch (err) {
      showToast(formatTranscribeErrorMessage(err, tOr), 'warning');
    } finally {
      setRunning(false);
    }
  };

  return (
    <Tooltip
      label={
        running
          ? tOr('materials.transcribe.running', '正在转写…')
          : tOr('materials.transcribe.action', '语音转文字（Whisper）')
      }
      placement="top"
    >
      <Button
        type="button"
        size="small"
        appearance="subtle"
        icon={<MicRegular aria-hidden="true" />}
        className="materials-iconbtn"
        aria-label={tOr('materials.transcribe.action', '语音转文字（Whisper）')}
        aria-busy={running}
        disabled={disabled || running}
        data-materials-transcribe="true"
        onClick={() => {
          void handleClick();
        }}
      />
    </Tooltip>
  );
}
