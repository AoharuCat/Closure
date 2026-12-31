import { useCallback, useEffect, useRef, useState } from 'react';
import type { LocalRuntimeProbeItem } from '@closure/shared-contracts';
import { Badge, Button, FluentIcon, Spinner } from '../../shared/components/fluent';
import { SettingsCard } from '../../shared/components/settings/SettingsCard';
import { resolveLocalRuntimeOpenAiBaseUrl } from './localLoopback';
import './local-runtime-probe.css';
import { getDesktopNamespace } from '../../shared/api/callDesktop';
import { AlertBanner, InlineNotice } from '../../shared/components/feedback';

type Props = {
  t: (key: string, vars?: Record<string, string | number>) => string;
  onSelectRuntime: (item: LocalRuntimeProbeItem, resolvedBaseUrl: string) => void;
};

/** 仅支持 OpenAI-compatible 文本对话接口的本机运行时允许一键预填（排除 ComfyUI 等非 OpenAI 图像服务端）。 */
export function supportsOpenAiCompatiblePrefill(
  item: Pick<LocalRuntimeProbeItem, 'kind'>,
): boolean {
  return item.kind === 'ollama' || item.kind === 'lm-studio';
}

/**
 * 独立轻量的本机模型服务探测条（Ollama / LM Studio / ComfyUI）。
 * 仅在用户主动点击时只读探测本机回环端点；Ollama / LM Studio 在线时支持一键预填
 * OpenAI-compatible 供应商表单，ComfyUI 等非 OpenAI 服务仅展示在线状态与版本。
 */
export function LocalRuntimeProbeBar({ t, onSelectRuntime }: Props) {
  const mountedRef = useRef(true);
  const probeSeqRef = useRef(0);

  const [probing, setProbing] = useState(false);
  const [probedOnce, setProbedOnce] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [items, setItems] = useState<LocalRuntimeProbeItem[]>([]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      probeSeqRef.current += 1;
    };
  }, []);

  const handleProbe = useCallback(async () => {
    const seq = ++probeSeqRef.current;
    const isCurrentProbe = () => mountedRef.current && probeSeqRef.current === seq;

    const probe = getDesktopNamespace('models')?.probeLocalRuntimes;
    if (typeof probe !== 'function') {
      if (!isCurrentProbe()) return;
      setUnavailable(true);
      setProbedOnce(true);
      setItems([]);
      return;
    }
    setUnavailable(false);
    setProbeError(null);
    setProbing(true);
    try {
      const result = await probe();
      if (!isCurrentProbe()) return;
      setItems(Array.isArray(result) ? result : []);
      setProbedOnce(true);
    } catch {
      if (!isCurrentProbe()) return;
      setProbeError(t('settings.localRuntimeProbe.probeFailed'));
      setProbedOnce(true);
    } finally {
      if (isCurrentProbe()) {
        setProbing(false);
      }
    }
  }, [t]);

  const showBody = unavailable || Boolean(probeError) || probedOnce;

  return (
    <SettingsCard
      className="local-runtime-probe-card"
      data-testid="local-runtime-probe-bar"
      icon={<FluentIcon name="flash" />}
      header={t('settings.localRuntimeProbe.title')}
      description={t('settings.localRuntimeProbe.description')}
      action={
        <Button
          type="button"
          appearance="secondary"
          size="small"
          icon={probing ? <Spinner size="tiny" /> : <FluentIcon name="refresh" />}
          disabled={probing}
          onClick={() => void handleProbe()}
        >
          {probing
            ? t('settings.localRuntimeProbe.probing')
            : t('settings.localRuntimeProbe.probeAction')}
        </Button>
      }
    >
      {showBody ? (
        <div className="local-runtime-probe-list">
          {unavailable && (
            <AlertBanner intent="info">{t('settings.localRuntimeProbe.unavailable')}</AlertBanner>
          )}

          {probeError && (
            <AlertBanner intent="error" role="alert">
              {probeError}
            </AlertBanner>
          )}

          {probedOnce && !unavailable && !probeError && items.length === 0 && (
            <InlineNotice
              intent="neutral"
              compact
              animated={false}
              className="local-runtime-probe-empty"
              role="status"
            >
              {t('settings.localRuntimeProbe.empty')}
            </InlineNotice>
          )}

          {items.map((item) => {
            const canPrefill = supportsOpenAiCompatiblePrefill(item);
            const resolvedBaseUrl = resolveLocalRuntimeOpenAiBaseUrl(item);
            return (
              <div
                key={`${item.kind}:${item.baseUrl}`}
                className="local-runtime-probe-row"
                data-local-runtime-kind={item.kind}
                data-local-runtime-reachable={item.reachable ? 'true' : 'false'}
              >
                <div className="local-runtime-probe-row__info">
                  <div className="local-runtime-probe-row__title">
                    <span className="local-runtime-probe-row__label">{item.label}</span>
                    <Badge
                      appearance="tint"
                      color={item.reachable ? 'success' : 'subtle'}
                      size="small"
                    >
                      {item.reachable
                        ? t('settings.localRuntimeProbe.online')
                        : t('settings.localRuntimeProbe.offline')}
                    </Badge>
                    {item.version ? (
                      <Badge appearance="outline" size="small">
                        {item.version}
                      </Badge>
                    ) : null}
                  </div>
                  <div className="local-runtime-probe-row__meta">
                    <code className="local-runtime-probe-row__url">{item.baseUrl}</code>
                    {item.reachable && (canPrefill || item.models.length > 0) ? (
                      <span>
                        {t('settings.localRuntimeProbe.modelsCount', { count: item.models.length })}
                      </span>
                    ) : null}
                    {item.reachable && typeof item.latencyMs === 'number' ? (
                      <span>
                        {t('settings.localRuntimeProbe.latencyMs', {
                          ms: Math.round(item.latencyMs),
                        })}
                      </span>
                    ) : null}
                  </div>
                </div>
                {item.reachable && canPrefill ? (
                  <Button
                    type="button"
                    appearance="primary"
                    size="small"
                    icon={<FluentIcon name="add" />}
                    onClick={() => onSelectRuntime(item, resolvedBaseUrl)}
                  >
                    {t('settings.localRuntimeProbe.prefillAction')}
                  </Button>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
    </SettingsCard>
  );
}
