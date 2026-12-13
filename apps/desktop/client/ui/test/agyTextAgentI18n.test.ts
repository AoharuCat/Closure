/**
 * 「Closure 文本 Agent」卡片 i18n 装配断言（mirror agyProbeI18n.test.ts 手法）。
 *
 * 用 `translate` 通道（真实装配 i18n/<locale>/*.yaml，非 mock t）断言 zh/en 双语
 * 全键在位——键缺失时 translate 回落键名本身，断言「≠ 键名」即装配守门（ui/testing
 * 纪律：i18n 键必须有穷尽断言，漏一侧 = 红）；另断言披露三条要素（车道适用范围 / 工作
 * 区通道形态 / 与桥独立——用户质询定谳的披露面义务）与降级 toast 双键如实。
 *
 * 键清单 = AgyTextAgentSection.tsx 实际消费集（组件消费面清单守卫——死键/漏键都红），
 * 与 settings.yaml `agyTextAgent.*` 键族 1:1；toast 键在 workspace.yaml
 * `notifications.cliTextAgentFallback` / `notifications.cliTextAgentWorkspaceWriteFailed`
 *（useToolEvents 消费）。
 */
import { describe, expect, it } from 'vitest';

import { translate } from '../src/shared/i18n/useI18n';

/** 简化卡全键清单（09-25 工作区通道切换后 = 开关 + 披露三条；旧四态/冲突/遮蔽/writeNow
 *  键族已随通道退役删除）。 */
const TEXT_AGENT_KEYS = [
  'sectionTitle',
  'sectionSubtitle',
  'loading',
  'statusFailed',
  'recheck',
  'stateEnabled',
  'stateDisabled',
  'disclosureScope',
  'disclosureWorkspace',
  'disclosureIndependent',
  'disabledNote',
  'enable',
  'disable',
  'enableDone',
  'enableFailed',
  'disableDone',
  'disableFailed',
] as const;

/** 旧全局通道死键（09-25 通道切换退役）——translate 回落键名本身 = 已不在词表（复活即红）。 */
const RETIRED_KEYS = [
  'disclosureFile',
  'disclosureReconcile',
  'disclosureDisable',
  'filePathLabel',
  'fileStateLabel',
  'stateCurrent',
  'stateStale',
  'stateMissing',
  'stateForeign',
  'noteCurrent',
  'noteStale',
  'noteMissing',
  'writeNow',
  'writeNowDone',
  'foreignTitle',
  'foreignHint',
  'shadowTitle',
  'shadowHint',
  'enableForeignConflict',
] as const;

describe('AgyTextAgentSection i18n 装配（真实 yaml，translate 通道）', () => {
  it('卡片标题双语在位且用词一致（Closure 文本 Agent）', () => {
    expect(translate('zh-CN', 'agyTextAgent.sectionTitle')).toBe('Closure 文本 Agent');
    expect(translate('en-US', 'agyTextAgent.sectionTitle')).toBe('Closure text agent');
  });

  it.each(TEXT_AGENT_KEYS)('agyTextAgent.%s zh/en 双语在位（回落键名 = 缺键）', (key) => {
    const fullKey = `agyTextAgent.${key}`;
    expect(translate('zh-CN', fullKey), `zh-CN 缺键 ${fullKey}`).not.toBe(fullKey);
    expect(translate('en-US', fullKey), `en-US 缺键 ${fullKey}`).not.toBe(fullKey);
  });

  it('披露三条要素如实：车道适用范围（网关不经此）/ 工作区通道形态（零全局写·临时注入）/ 与桥独立（zh/en）', () => {
    // ① 车道适用范围——披露面义务（prd R5）：必须显式说明网关 HTTP 调用不经此机制。
    expect(translate('zh-CN', 'agyTextAgent.disclosureScope')).toContain('Antigravity CLI');
    expect(translate('zh-CN', 'agyTextAgent.disclosureScope')).toContain('网关');
    expect(translate('en-US', 'agyTextAgent.disclosureScope')).toContain('gateway');
    // ② 工作区通道形态——零全局写入 + 每进程临时注入 + 遗留清理限定（CR P6：外来
    // 占用不删、日志呈报——无条件断言过强会成假披露）。
    expect(translate('zh-CN', 'agyTextAgent.disclosureWorkspace')).toContain('~/.gemini');
    expect(translate('zh-CN', 'agyTextAgent.disclosureWorkspace')).toContain('临时工作区');
    expect(translate('zh-CN', 'agyTextAgent.disclosureWorkspace')).toContain('外来');
    expect(translate('en-US', 'agyTextAgent.disclosureWorkspace')).toContain('~/.gemini');
    expect(translate('en-US', 'agyTextAgent.disclosureWorkspace')).toContain('temporary workspace');
    expect(translate('en-US', 'agyTextAgent.disclosureWorkspace')).toContain('foreign');
    // ③ 与桥授权相互独立。
    expect(translate('zh-CN', 'agyTextAgent.disclosureIndependent')).toContain('独立');
    expect(translate('en-US', 'agyTextAgent.disclosureIndependent')).toContain('Independent');
  });

  it('旧全局通道死键已删（translate 回落键名本身 = 已不在词表）', () => {
    for (const key of RETIRED_KEYS) {
      const fullKey = `agyTextAgent.${key}`;
      expect(translate('zh-CN', fullKey), `zh-CN 残留死键 ${fullKey}`).toBe(fullKey);
      expect(translate('en-US', fullKey), `en-US 残留死键 ${fullKey}`).toBe(fullKey);
    }
  });

  it('降级 toast 双键双语在位（workspace.notifications 键族，useToolEvents 消费）', () => {
    const fallbackKey = 'notifications.cliTextAgentFallback';
    expect(translate('zh-CN', fallbackKey)).not.toBe(fallbackKey);
    expect(translate('en-US', fallbackKey)).not.toBe(fallbackKey);
    expect(translate('zh-CN', fallbackKey)).toContain('文本 Agent');
    // 09-25 通道切换第二键：工作区注入写失败 toast。
    const workspaceKey = 'notifications.cliTextAgentWorkspaceWriteFailed';
    expect(translate('zh-CN', workspaceKey)).not.toBe(workspaceKey);
    expect(translate('en-US', workspaceKey)).not.toBe(workspaceKey);
    expect(translate('zh-CN', workspaceKey)).toContain('文本 Agent');
    expect(translate('zh-CN', workspaceKey)).toContain('写入失败');
  });
});
