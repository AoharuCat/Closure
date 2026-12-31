import { Button, FluentIcon, InfoLabel, Spinner, Switch } from '../../shared/components/fluent';
import { SettingsCard } from '../../shared/components/settings/SettingsCard';
import { useCallback, useEffect, useState } from 'react';
import type { AgyTextAgentStatusView } from '@closure/shared-contracts';
import { useToastStore } from '../../shared/store/toastStore';
import {
  disableAgyTextAgent,
  enableAgyTextAgent,
  fetchAgyTextAgentStatus,
} from '../../shared/api/agyTextAgent';
import { FieldError } from '../../shared/components/feedback';

/**
 * 设置页「Closure 文本 Agent」小节（09-19 CLI 白名单 W4；09-25 工作区通道切换重写为
 * 「开关 + 披露」简化卡，prd R5/用户拍板 3）。挂在模型设置页 agy 区（存在 CLI 形态 key
 * 时渲染——纯文本车道只在有 agy CLI 模型时存在）。
 *
 * - 🔑 默认开启（opt-out）：无 declined 记录 = 开启。本卡是「哪条车道有 persona」的唯一
 *   披露面（用户质询定谳）——三条披露常显：①车道适用范围（仅经 Antigravity CLI 的纯
 *   文本调用〔经验蒸馏、拆书等后台任务〕生效；网关 HTTP 调用与对话车道不经此机制）
 *   ②工作区通道形态（零全局写入——不写 ~/.gemini；agent 文件在每次调用时注入进程临时
 *   工作区、随进程自动清理；旧版全局文件升级后自动清理）③与「MCP 工具桥」授权相互独立。
 * - 与外观页统一样式的 SettingsCard + 右侧 Fluent Switch 拨动开关（纯同意翻转，无文件副作用）：
 *   拨关 → disable（记 declined，后续 spawn 恒走无 agent 车道）；拨开 → enable（清 declined，
 *   新调用即生效）。处理中/加载中/读取失败时开关禁用防误触。
 * - 状态刷新：进设置页挂载拉一次；动作后用回显视图/重拉收敛。无轮询。
 *
 * 独立组件本地 state（mirror AgyBridgeSection 形态：机器级瞬态读面，不建 slice）。
 */

type Props = { t: (key: string, vars?: Record<string, string | number>) => string };

export function AgyTextAgentSection({ t }: Props) {
  const showToast = useToastStore((s) => s.showToast);
  const [status, setStatus] = useState<AgyTextAgentStatusView | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const view = await fetchAgyTextAgentStatus();
      if (view !== null) {
        setStatus(view);
      }
      // 失败保留旧快照（敏感操作前置组件自行重拉；此处只降提示态）。
    } finally {
      // CR-19 同款纪律：loading 复位走 finally——load 途中异常不得把小节永久钉死。
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function turnOn() {
    if (busy) return;
    setBusy(true);
    try {
      const result = await enableAgyTextAgent();
      if (result === null) {
        showToast(t('agyTextAgent.statusFailed'), 'error');
        return;
      }
      if (!result.ok) {
        // 纯同意翻转的失败只剩存储读写一类（operation-failed）——错误 toast + 重拉收敛。
        showToast(t('agyTextAgent.enableFailed'), 'error');
        await load();
        return;
      }
      setStatus(result.view);
      showToast(t('agyTextAgent.enableDone'), 'success');
    } finally {
      setBusy(false);
    }
  }

  async function turnOff() {
    if (busy) return;
    // 无 confirm：开关语义轻（纯同意翻转，无文件副作用），直接翻转。
    setBusy(true);
    try {
      const result = await disableAgyTextAgent();
      if (result === null) {
        showToast(t('agyTextAgent.statusFailed'), 'error');
        return;
      }
      if (!result.ok) {
        // mirror turnOn：失败也重拉状态——卡面收敛到盘上真相，不留陈旧开关。
        showToast(t('agyTextAgent.disableFailed'), 'error');
        await load();
        return;
      }
      setStatus(result.view);
      showToast(t('agyTextAgent.disableDone'), 'info');
    } finally {
      setBusy(false);
    }
  }

  function handleToggle(nextChecked: boolean) {
    if (busy || loading || status === null) return;
    if (nextChecked) {
      void turnOn();
    } else {
      void turnOff();
    }
  }

  if (loading && status === null) {
    return (
      <SettingsCard
        className="agy-text-agent-section"
        icon={<FluentIcon name="bot" />}
        header={t('agyTextAgent.sectionTitle')}
        description={
          <span className="agy-bridge-state-block">
            <Spinner size="tiny" />
            <span>{t('agyTextAgent.loading')}</span>
          </span>
        }
        action={<Switch checked={false} disabled aria-label={t('agyTextAgent.sectionTitle')} />}
      />
    );
  }

  if (status === null) {
    return (
      <SettingsCard
        className="agy-text-agent-section"
        icon={<FluentIcon name="bot" />}
        header={t('agyTextAgent.sectionTitle')}
        description={t('agyTextAgent.sectionSubtitle')}
        action={<Switch checked={false} disabled aria-label={t('agyTextAgent.sectionTitle')} />}
      >
        <FieldError className="agy-bridge-state-block" role="alert">
          <FluentIcon name="cloudOff" />
          <span>{t('agyTextAgent.statusFailed')}</span>
          <Button
            type="button"
            appearance="secondary"
            size="small"
            className="agy-bridge-recheck-button"
            disabled={loading}
            icon={<FluentIcon name="refresh" />}
            onClick={() => void load()}
          >
            {t('agyTextAgent.recheck')}
          </Button>
        </FieldError>
      </SettingsCard>
    );
  }

  const enabled = status.enabled;

  return (
    <SettingsCard
      className="agy-text-agent-section"
      icon={<FluentIcon name="bot" />}
      header={
        <InfoLabel
          weight="semibold"
          info={
            <ul className="agy-text-agent-disclosure">
              <li>{t('agyTextAgent.disclosureScope')}</li>
              <li>{t('agyTextAgent.disclosureWorkspace')}</li>
              <li>{t('agyTextAgent.disclosureIndependent')}</li>
            </ul>
          }
        >
          {t('agyTextAgent.sectionTitle')}
        </InfoLabel>
      }
      description={t('agyTextAgent.sectionSubtitle')}
      action={
        <Switch
          checked={enabled}
          disabled={busy || loading}
          aria-label={t('agyTextAgent.sectionTitle')}
          onChange={(_, data) => handleToggle(data.checked)}
        />
      }
    />
  );
}
