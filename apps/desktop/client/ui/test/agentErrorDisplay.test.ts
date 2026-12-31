import { beforeAll, describe, expect, it } from 'vitest';
import {
  humanizeToolErrorSlug,
  isToolErrorOutput,
  toolSummary,
} from '../src/features/agent-panel/toolMeta';
import { humanizeOutcomeErrorLine } from '../src/features/writing/chainOutcomeProjection';
import enAgentRaw from '../src/shared/i18n/en-US/agent.yaml?raw';
import { _seedI18nMessagesForTest, translate } from '../src/shared/i18n/useI18n';
import zhAgentRaw from '../src/shared/i18n/zh-CN/agent.yaml?raw';
import {
  renderAgentErrorMessage,
  renderNativeOutcomeErrorMessage,
} from '../src/shared/utils/agentErrorDisplay';
import {
  formatModelTerminalError,
  tryFormatModelTerminalError,
} from '../src/shared/utils/modelRetryDisplay';
import { loadYamlDocument } from '../src/shared/utils/yaml';

const tZh = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);
const tEn = (key: string, vars?: Record<string, string | number>) => translate('en-US', key, vars);

beforeAll(() => {
  _seedI18nMessagesForTest('zh-CN', loadYamlDocument(zhAgentRaw) as Record<string, unknown>);
  _seedI18nMessagesForTest('en-US', loadYamlDocument(enAgentRaw) as Record<string, unknown>);
});

describe('model admission error classification', () => {
  it('maps unconfirmed write-effect admission denials (with or without run-budget prefix) without misleading compact advice', () => {
    const cases = [
      'model request admission denied: run-budget-native-operation-tool-effect-unknown',
      'model request admission denied: native-operation-tool-effect-unknown',
      'run-budget-native-operation-tool-effect-unknown',
      'native-operation-tool-effect-unknown',
    ];

    for (const raw of cases) {
      const zh = renderAgentErrorMessage(raw, tZh);
      const en = renderAgentErrorMessage(raw, tEn);
      expect(zh).toBe(tZh('agent.errorWriteEffectUnknown'));
      expect(en).toBe(tEn('agent.errorWriteEffectUnknown'));
      expect(renderNativeOutcomeErrorMessage(raw, tZh)).toBe(zh);
      expect(zh).toContain('上一步写入操作的状态尚未确认完成');
      expect(zh).not.toContain('压缩上下文');
      expect(zh).not.toContain('native-operation-tool-effect-unknown');
      expect(en.toLowerCase()).not.toContain('compact context');
      expect(en).not.toContain('native-operation-tool-effect-unknown');

      expect(humanizeToolErrorSlug(raw, tZh)).toBe(zh);
      expect(humanizeToolErrorSlug(raw, tEn)).toBe(en);
      expect(humanizeToolErrorSlug(`<harness>\n[error] ${raw}\n</harness>`, tZh)).toBe(zh);
      expect(humanizeToolErrorSlug(raw)).not.toContain('压缩上下文');
    }
  });

  it('maps parent/conversation cancel admission denials to cancelled-turn copy', () => {
    const cases = [
      'pi one-shot: model request admission denied: turn-parent-cancel-generation-mismatch',
      'model request admission denied: turn-parent-cancel-generation-mismatch',
      'turn-parent-cancel-generation-mismatch',
      'model request admission denied: turn-original-cancel-generation-mismatch',
      'model request admission denied: turn-parent-cancelled: parent 10 cancelled',
      'model request admission denied: run-budget-conversation-cancelled',
      'run-budget-conversation-cancelled',
      'model request admission denied: turn-parent-conversation-cancelled',
      'pi one-shot: turn-parent-conversation-cancelled',
      'model request admission denied: authority-conversation-cancelled',
      'native-session-parent-cancel-generation-mismatch',
    ];

    for (const raw of cases) {
      const zh = renderAgentErrorMessage(raw, tZh);
      const en = renderAgentErrorMessage(raw, tEn);
      expect(zh).toBe(tZh('agent.errorAdmissionTurnCancelled'));
      expect(en).toBe(tEn('agent.errorAdmissionTurnCancelled'));
      expect(zh).not.toContain('压缩上下文');
      expect(en.toLowerCase()).not.toContain('compact context');
      expect(humanizeToolErrorSlug(raw, tZh)).toBe(zh);
      expect(humanizeToolErrorSlug(raw, tEn)).toBe(en);
      expect(humanizeToolErrorSlug(raw)).not.toContain('压缩上下文');
    }
  });

  it('maps BetterSqliteAdapter closed errors to localized runtime storage closed copy', () => {
    const cases = [
      'BetterSqliteAdapter is closed',
      'Error: BetterSqliteAdapter is closed',
      'betterSqliteAdapter is closed',
    ];

    for (const raw of cases) {
      const zh = renderAgentErrorMessage(raw, tZh);
      const en = renderAgentErrorMessage(raw, tEn);
      expect(zh).toBe(tZh('agent.errorRuntimeStorageClosed'));
      expect(en).toBe(tEn('agent.errorRuntimeStorageClosed'));
      expect(renderNativeOutcomeErrorMessage(raw, tZh)).toBe(zh);
      expect(renderNativeOutcomeErrorMessage(raw, tEn)).toBe(en);
      expect(zh).toContain('本地运行状态库连接已关闭');
      expect(zh).not.toContain('BetterSqliteAdapter');
      expect(zh).not.toContain('压缩上下文');
      expect(en).not.toContain('BetterSqliteAdapter');
      expect(en.toLowerCase()).not.toContain('compact context');

      expect(humanizeToolErrorSlug(raw, tZh)).toBe(zh);
      expect(humanizeToolErrorSlug(raw, tEn)).toBe(en);
      expect(humanizeToolErrorSlug(`<harness>\n[error] ${raw}\n</harness>`, tZh)).toBe(zh);
      expect(humanizeToolErrorSlug(raw)).not.toContain('BetterSqliteAdapter');
      expect(humanizeToolErrorSlug(raw)).not.toContain('压缩上下文');
    }
  });

  it('maps stale compaction placement errors to localized copy without leaking raw English or suggesting compacting context', () => {
    const cases = [
      'stale compaction placement (no-staging): conversation 10 summary entry 1153 head 1046 matches no staged coverage for active branch',
      'stale compaction placement (qualification-drift): conversation 10 summary entry 1153 qualification drifted since staging',
      'Error: stale compaction placement (no-staging): conversation 10 summary entry 1153 head 1046 matches no staged coverage',
      'model request admission denied: stale compaction placement (qualification-drift): conversation 10',
    ];

    for (const raw of cases) {
      const zh = renderAgentErrorMessage(raw, tZh);
      const en = renderAgentErrorMessage(raw, tEn);
      expect(zh).toBe(tZh('agent.errorStaleCompactionPlacement'));
      expect(en).toBe(tEn('agent.errorStaleCompactionPlacement'));
      expect(renderNativeOutcomeErrorMessage(raw, tZh)).toBe(zh);
      expect(renderNativeOutcomeErrorMessage(raw, tEn)).toBe(en);
      expect(zh).toContain('上一次后台对话整理记录已过期失效');
      expect(zh).not.toMatch(/stale compaction placement/i);
      expect(zh).not.toContain('no-staging');
      expect(zh).not.toContain('qualification-drift');
      expect(zh).not.toContain('conversation 10');
      expect(zh).not.toContain('压缩上下文');
      expect(en).not.toMatch(/stale compaction placement/i);
      expect(en).not.toContain('no-staging');
      expect(en).not.toContain('qualification-drift');
      expect(en).not.toContain('conversation 10');
      expect(en.toLowerCase()).not.toContain('compact context');

      expect(humanizeToolErrorSlug(raw, tZh)).toBe(zh);
      expect(humanizeToolErrorSlug(raw, tEn)).toBe(en);
      expect(humanizeToolErrorSlug(`<harness>\n[error] ${raw}\n</harness>`, tZh)).toBe(zh);
      expect(humanizeToolErrorSlug(raw)).toBe(zh);
      expect(humanizeToolErrorSlug(raw)).not.toMatch(/stale compaction placement/i);
      expect(humanizeToolErrorSlug(raw)).not.toContain('压缩上下文');
    }
  });

  it('maps admission-latch and critical-save-failed denials to write-protection latch copy without suggesting compacting context', () => {
    const cases = [
      'model request admission denied: admission-latch',
      'model request admission denied: admission-latch: critical-save-failed(hook): UNIQUE constraint failed: closure_lcm_blob_refs.blob_id',
      'model-admission-denied:admission-latch',
      'admission-latch',
      'admission-latched',
      'native-decision-admission-latched',
      'critical-save-failed(hook): UNIQUE constraint failed: closure_lcm_blob_refs.blob_id',
      'model request admission denied: admission-latch: BetterSqliteAdapter is closed',
    ];

    for (const raw of cases) {
      const zh = renderAgentErrorMessage(raw, tZh);
      const en = renderAgentErrorMessage(raw, tEn);
      expect(zh).toBe(tZh('agent.errorAdmissionLatched'));
      expect(en).toBe(tEn('agent.errorAdmissionLatched'));
      expect(renderNativeOutcomeErrorMessage(raw, tZh)).toBe(zh);
      expect(renderNativeOutcomeErrorMessage(raw, tEn)).toBe(en);
      expect(zh).toContain('写保护锁');
      expect(zh).not.toContain('admission-latch');
      expect(zh).not.toContain('critical-save-failed');
      expect(zh).not.toContain('压缩上下文');
      expect(en).not.toContain('admission-latch');
      expect(en).not.toContain('critical-save-failed');
      expect(en.toLowerCase()).not.toContain('compact context');

      expect(humanizeToolErrorSlug(raw, tZh)).toBe(zh);
      expect(humanizeToolErrorSlug(raw, tEn)).toBe(en);
      expect(humanizeToolErrorSlug(`<harness>\n[error] ${raw}\n</harness>`, tZh)).toBe(zh);
      expect(humanizeToolErrorSlug(raw)).not.toContain('admission-latch');
      expect(humanizeToolErrorSlug(raw)).not.toContain('压缩上下文');
    }
  });

  it('keeps genuine context overflow denials routed to errorContextWindowOverflow', () => {
    const cases = [
      'lcm view overflow: context exceeds 128000 tokens',
      'model request admission denied: context-budget-exceeded',
      'model request admission denied: prompt exceeds window',
    ];

    for (const raw of cases) {
      expect(renderAgentErrorMessage(raw, tZh)).toBe(tZh('agent.errorContextWindowOverflow'));
      expect(renderAgentErrorMessage(raw, tEn)).toBe(tEn('agent.errorContextWindowOverflow'));
      expect(humanizeToolErrorSlug(raw, tZh)).toBe(tZh('agent.errorContextWindowOverflow'));
    }
  });

  it('uses neutral runtime admission copy for unclassified admission denials without suggesting compacting context', () => {
    const cases = [
      'model request admission denied: run-budget-unprovable',
      'model request admission denied: unknown-custom-reason',
      'model-admission-denied',
      'model-admission-denied:custom-reason',
      'model-admission-denied:run-budget-unprovable',
    ];

    for (const raw of cases) {
      const zh = renderAgentErrorMessage(raw, tZh);
      const en = renderAgentErrorMessage(raw, tEn);
      expect(zh).toBe(tZh('agent.errorModelAdmissionDenied'));
      expect(en).toBe(tEn('agent.errorModelAdmissionDenied'));
      expect(renderNativeOutcomeErrorMessage(raw, tZh)).toBe(zh);
      expect(zh).toContain('运行准入校验');
      expect(zh).not.toContain('model-admission-denied');
      expect(zh).not.toContain('上下文');
      expect(zh).not.toContain('压缩上下文');
      expect(en).not.toContain('model-admission-denied');
      expect(en.toLowerCase()).not.toContain('compact context');
      expect(en.toLowerCase()).not.toContain('context admission');

      expect(humanizeToolErrorSlug(raw, tZh)).toBe(zh);
      expect(humanizeToolErrorSlug(raw, tEn)).toBe(en);
      expect(humanizeToolErrorSlug(raw)).not.toContain('model-admission-denied');
      expect(humanizeToolErrorSlug(raw)).not.toContain('压缩上下文');
      expect(humanizeToolErrorSlug(raw)).not.toContain('上下文');
    }
  });

  it('maps native-chapter-source-occurrence-unsettled denials to errorWriteEffectUnknown without leaking raw slugs or misrouting to errorNativeSource', () => {
    const cases = [
      'model request admission denied: native-chapter-source-occurrence-unsettled',
      'model request admission denied: run-budget-native-chapter-source-occurrence-unsettled',
      'model-admission-denied:native-chapter-source-occurrence-unsettled',
      'run-budget-native-chapter-source-occurrence-unsettled',
      'native-chapter-source-occurrence-unsettled',
    ];

    for (const raw of cases) {
      const zh = renderAgentErrorMessage(raw, tZh);
      const en = renderAgentErrorMessage(raw, tEn);
      expect(zh).toBe(tZh('agent.errorWriteEffectUnknown'));
      expect(en).toBe(tEn('agent.errorWriteEffectUnknown'));
      expect(renderNativeOutcomeErrorMessage(raw, tZh)).toBe(zh);
      expect(zh).toContain('上一步写入操作的状态尚未确认完成');
      expect(zh).not.toContain('native-chapter-source-occurrence-unsettled');
      expect(en).not.toContain('native-chapter-source-occurrence-unsettled');
      expect(humanizeToolErrorSlug(raw, tZh)).toBe(zh);
      expect(humanizeToolErrorSlug(raw, tEn)).toBe(en);
      expect(humanizeToolErrorSlug(`<harness>\n[error] ${raw}\n</harness>`, tZh)).toBe(zh);
      expect(humanizeToolErrorSlug(raw)).not.toContain('压缩上下文');
    }

    expect(renderAgentErrorMessage('native-chapter-source-receipt-missing-or-damaged', tZh)).toBe(
      tZh('agent.errorNativeSource'),
    );
    expect(humanizeToolErrorSlug('native-chapter-source-receipt-missing-or-damaged', tZh)).toBe(
      tZh('agent.errorNativeSource'),
    );
  });

  it('preserves generic native-operation error mapping for other native-operation slugs', () => {
    expect(renderAgentErrorMessage('native-operation-plan-unresolvable', tZh)).toBe(
      tZh('agent.errorNativeOriginal'),
    );
  });

  it('maps workbench-checkpoint-* and host-closed/shutdown slugs to friendly localized copy without leaking raw English codes', () => {
    const postRaw = 'workbench-checkpoint-post-failed';
    const postZh = renderAgentErrorMessage(postRaw, tZh);
    const postEn = renderAgentErrorMessage(postRaw, tEn);
    expect(postZh).toBe(tZh('agent.errorWorkbenchCheckpointPostFailed'));
    expect(postEn).toBe(tEn('agent.errorWorkbenchCheckpointPostFailed'));
    expect(renderNativeOutcomeErrorMessage(`Error: ${postRaw}`, tZh)).toBe(postZh);
    expect(postZh).not.toContain(postRaw);
    expect(postEn).not.toContain(postRaw);
    expect(humanizeToolErrorSlug(postRaw, tZh)).toBe(postZh);
    expect(humanizeToolErrorSlug(`<harness>\n[error] ${postRaw}\n</harness>`, tEn)).toBe(postEn);
    expect(humanizeToolErrorSlug(postRaw)).not.toContain(postRaw);
    expect(tryFormatModelTerminalError(postRaw, tZh)).not.toBeNull();
    expect(formatModelTerminalError(postRaw, tZh)).not.toContain(postRaw);
    expect(formatModelTerminalError(postRaw, tEn)).not.toContain(postRaw);

    const preCases = [
      'workbench-checkpoint-pre-failed',
      'workbench-checkpoint-binding-missing',
      'workbench-checkpoint-binding-corrupt',
      'workbench-checkpoint-operation-closed',
    ];
    for (const raw of preCases) {
      const zh = renderAgentErrorMessage(raw, tZh);
      const en = renderAgentErrorMessage(raw, tEn);
      expect(zh).toBe(tZh('agent.errorWorkbenchCheckpointPreFailed'));
      expect(en).toBe(tEn('agent.errorWorkbenchCheckpointPreFailed'));
      expect(zh).not.toContain(raw);
      expect(en).not.toContain(raw);
      expect(humanizeToolErrorSlug(raw, tZh)).toBe(zh);
      expect(humanizeToolErrorSlug(raw, tEn)).toBe(en);
      expect(humanizeToolErrorSlug(raw)).not.toContain(raw);
      expect(tryFormatModelTerminalError(raw, tZh)).not.toBeNull();
      expect(formatModelTerminalError(raw, tZh)).not.toContain(raw);
    }

    const storageClosedCases = [
      'native-project-host-closed',
      'pi-dialogue-host-shutdown',
      'pi-dialogue-host-closing',
      'native-project-restore-sealed',
    ];
    for (const raw of storageClosedCases) {
      const zh = renderAgentErrorMessage(raw, tZh);
      const en = renderAgentErrorMessage(raw, tEn);
      expect(zh).toBe(tZh('agent.errorRuntimeStorageClosed'));
      expect(en).toBe(tEn('agent.errorRuntimeStorageClosed'));
      expect(zh).not.toContain(raw);
      expect(en).not.toContain(raw);
      expect(humanizeToolErrorSlug(raw, tZh)).toBe(zh);
      expect(humanizeToolErrorSlug(raw, tEn)).toBe(en);
      expect(humanizeToolErrorSlug(raw)).not.toContain(raw);
    }
    for (const raw of ['native-project-host-closed', 'pi-dialogue-host-shutdown']) {
      expect(tryFormatModelTerminalError(raw, tZh)).not.toBeNull();
      expect(formatModelTerminalError(raw, tZh)).not.toContain(raw);
      expect(formatModelTerminalError(raw, tEn)).not.toContain(raw);
    }
  });

  it('catches unknown workbench-* slugs with generic interrupted copy while preserving specialized authority rules', () => {
    for (const raw of ['workbench-foo-bar', '  workbench-some:code-1  ']) {
      const trimmed = raw.trim();
      const zh = renderAgentErrorMessage(raw, tZh);
      const en = renderAgentErrorMessage(raw, tEn);
      expect(zh).toBe(tZh('agent.errorNativeDialogueInterrupted'));
      expect(en).toBe(tEn('agent.errorNativeDialogueInterrupted'));
      expect(zh).not.toContain(trimmed);
      expect(en).not.toContain(trimmed);
      expect(humanizeToolErrorSlug(raw, tZh)).toBe(zh);
      expect(humanizeToolErrorSlug(raw, tEn)).toBe(en);
      expect(humanizeToolErrorSlug(raw)).not.toContain(trimmed);
    }

    for (const specialized of [
      'workbench-ancestor-conversation-cancelled',
      'workbench-legacy-resume-execution-authority-required',
    ]) {
      expect(renderAgentErrorMessage(specialized, tZh)).toBe(tZh('agent.errorAuthorityRevoked'));
      expect(renderAgentErrorMessage(specialized, tEn)).toBe(tEn('agent.errorAuthorityRevoked'));
      expect(humanizeToolErrorSlug(specialized, tZh)).toBe(tZh('agent.errorAuthorityRevoked'));
      expect(humanizeToolErrorSlug(specialized, tEn)).toBe(tEn('agent.errorAuthorityRevoked'));
    }
  });

  it('localizes native-*-source-*drift and read-context-* codes without leaking raw English slugs', () => {
    for (const raw of [
      'native-setting-source-drift',
      'native-profile-source-drift',
      'native-source-update-source-drift',
      'native-source-update-chapter-drift',
      'native-source-update-project-drift',
      'native-source-update-world-drift',
      'native-chapter-source-world-drift',
    ]) {
      const zh = renderAgentErrorMessage(raw, tZh);
      const en = renderAgentErrorMessage(raw, tEn);
      expect(zh).toBe(tZh('agent.errorNativeDocumentDrift'));
      expect(en).toBe(tEn('agent.errorNativeDocumentDrift'));
      expect(zh).not.toContain(raw);
      expect(en).not.toContain(raw);
    }

    expect(renderAgentErrorMessage('read-context-character-subject-unstable', tZh)).toBe(
      tZh('agent.errorReadContextCharacterUnstable'),
    );
    expect(renderAgentErrorMessage('read-context-character-subject-unstable', tEn)).toBe(
      tEn('agent.errorReadContextCharacterUnstable'),
    );
    expect(renderAgentErrorMessage('read-context-invalid-selection', tZh)).toBe(
      tZh('agent.errorReadContextInvalidSelection'),
    );
    expect(renderAgentErrorMessage('read-context-custom-gap', tZh)).toBe(
      tZh('agent.errorReadContextUnresolved'),
    );
    expect(renderAgentErrorMessage('read-context-custom-gap', tZh)).not.toContain(
      'read-context-custom-gap',
    );
  });

  it('Fix Wave #14: localizes admission-authority, corrupt live record, chapter mismatch, resume refused, child run aborted, and pre-write consultation timeout without leaking English slugs', () => {
    const cases: Array<[string, string]> = [
      ['admission-authority(policy-denied)', 'agent.errorAdmissionPolicyDenied'],
      ['admission-authority(conversation-cancelled)', 'agent.errorAuthorityRevoked'],
      ['admission-authority(owner-unavailable)', 'agent.errorAdmissionPolicyDenied'],
      ['admission-authority(run-budget-exhausted)', 'agent.errorAdmissionPolicyDenied'],
      ['native-one-shot-original-live-record-corrupt', 'agent.errorNativeLiveRecordCorrupt'],
      ['native-enhanced-chapter-original-mismatch', 'agent.errorNativeChapterOriginalMismatch'],
      ['chapter chain resume refused: invalid snapshot', 'agent.errorChainResumeRefused'],
      ['chapter_chain_terminal_error: snapshot invalidated', 'agent.errorChainResumeRefused'],
      ['native-chapter-checkpoint-corrupt', 'agent.errorChainResumeRefused'],
      ['native-chapter-checkpoint-missing', 'agent.errorChainResumeRefused'],
      [
        'chapter_chain_terminal_error: native-enhanced-chapter-original-mismatch',
        'agent.errorNativeChapterOriginalMismatch',
      ],
      [
        'chapter_chain_terminal_error: native-one-shot-original-live-record-corrupt',
        'agent.errorNativeLiveRecordCorrupt',
      ],
      ['native child run aborted', 'agent.errorNativeChildRunAborted'],
      ['pre-write consultation timed out', 'agent.errorPreWriteConsultationTimedOut'],
      [
        'native-chapter-checkpoint-current-unavailable',
        'agent.errorNativeCheckpointCurrentUnavailable',
      ],
      ['native-chapter-checkpoint-terminal', 'agent.errorNativeCheckpointCurrentUnavailable'],
      [
        'admission-authority(policy-denied): native-chapter-checkpoint-current-unavailable',
        'agent.errorNativeCheckpointCurrentUnavailable',
      ],
      [
        'admission-authority(policy-denied): native-chapter-checkpoint-terminal',
        'agent.errorNativeCheckpointCurrentUnavailable',
      ],
      [
        'admission-authority(policy-denied): native-chapter-checkpoint-corrupt',
        'agent.errorChainResumeRefused',
      ],
      [
        'admission-authority(policy-denied): native-one-shot-original-live-record-corrupt',
        'agent.errorNativeLiveRecordCorrupt',
      ],
      [
        '链段续跑失败: native-chapter-checkpoint-terminal',
        'agent.errorNativeCheckpointCurrentUnavailable',
      ],
      [
        'unanswered: domain-wait: writer-tool-errors:three-consecutive-rounds',
        'agent.errorWriterToolThreeConsecutiveRounds',
      ],
      [
        'writer-tool-errors:three-consecutive-rounds',
        'agent.errorWriterToolThreeConsecutiveRounds',
      ],
    ];
    for (const [raw, key] of cases) {
      const zh = renderAgentErrorMessage(raw, tZh);
      const en = renderAgentErrorMessage(raw, tEn);
      expect(zh).toBe(tZh(key));
      expect(en).toBe(tEn(key));
      expect(zh).not.toContain(raw);
      expect(zh).not.toMatch(
        /\b(policy-denied|conversation-cancelled|owner-unavailable|corrupt|mismatch|aborted|timed out|refused|chapter_chain_terminal_error|native-chapter-checkpoint|writer-tool-errors)\b/i,
      );
    }

    for (const raw of [
      'admission-authority(policy-denied): native-chapter-checkpoint-current-unavailable',
      'admission-authority(policy-denied): native-chapter-checkpoint-terminal',
    ]) {
      expect(renderNativeOutcomeErrorMessage(raw, tZh)).toBe(
        tZh('agent.errorNativeCheckpointCurrentUnavailable'),
      );
      expect(renderNativeOutcomeErrorMessage(raw, tEn)).toBe(
        tEn('agent.errorNativeCheckpointCurrentUnavailable'),
      );
      expect(humanizeOutcomeErrorLine(`节点失败：${raw}`, tZh)).toBe(
        `节点失败：${tZh('agent.errorNativeCheckpointCurrentUnavailable')}`,
      );
    }
  });

  it('Fix Wave #32 (B-B1): localizes Chapter chain failed native-chapter-operation and native-one-shot-original slugs everywhere without leaking raw English', () => {
    const cases: Array<[string, string]> = [
      [
        'Chapter chain failed: native-chapter-operation:checkpoint-original-unavailable',
        'agent.errorNativeChapter',
      ],
      [
        'Chapter chain failed: native-one-shot-original-live-origin-memo-mismatch',
        'agent.errorNativeOriginal',
      ],
      [
        'Chapter chain failed: native-one-shot-original-live-record-corrupt',
        'agent.errorNativeLiveRecordCorrupt',
      ],
      [
        'Chapter chain failed: native-chapter-checkpoint-current-unavailable',
        'agent.errorNativeCheckpointCurrentUnavailable',
      ],
      ['Chapter chain failed: native-chapter-checkpoint-corrupt', 'agent.errorChainResumeRefused'],
      ['Chapter chain failed: native-operation-budget-exhausted', 'agent.errorNativeBudget'],
      ['Chapter chain failed: native-chapter-source-missing', 'agent.errorNativeSource'],
      ['Chapter chain failed: native-operation:unexpected-state', 'agent.errorNativeOriginal'],
      [
        '<harness>\n[error] Chapter chain failed: native-chapter-operation:checkpoint-original-unavailable\n</harness>',
        'agent.errorNativeChapter',
      ],
    ];
    for (const [raw, key] of cases) {
      expect(isToolErrorOutput(raw)).toBe(true);
      const zh = renderAgentErrorMessage(raw, tZh);
      const en = renderAgentErrorMessage(raw, tEn);
      expect(zh).toBe(tZh(key));
      expect(en).toBe(tEn(key));
      expect(humanizeToolErrorSlug(raw, tZh)).toBe(zh);
      expect(humanizeToolErrorSlug(raw, tEn)).toBe(en);
      expect(zh).not.toMatch(
        /Chapter chain failed|native-chapter-operation|native-one-shot-original|native-chapter-checkpoint|native-operation|native-chapter-source/i,
      );
      expect(en).not.toMatch(
        /Chapter chain failed|native-chapter-operation|native-one-shot-original|native-chapter-checkpoint|native-operation|native-chapter-source/i,
      );
    }
    expect(
      toolSummary(
        {
          toolName: 'write_chapter',
          output: 'Chapter chain failed: native-chapter-operation:checkpoint-original-unavailable',
        },
        tZh,
      ),
    ).toBe(tZh('agent.errorNativeChapter'));
  });
});
