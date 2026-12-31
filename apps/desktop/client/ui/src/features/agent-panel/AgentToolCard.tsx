import { useEffect, useMemo, useState } from 'react';
import type { BrowserSessionView } from '@closure/shared-contracts/contracts/browser-research';
import { useAppStore } from '../../shared/store/appStore';
import { sameProjectPath } from '../../shared/store/projectRunBusy';
import { resolveProjectCoverUrl } from '../../shared/utils/projectCoverUrl';
import { useI18n } from '../../shared/i18n/useI18n';
import { Collapsible } from '../../shared/components/Collapsible';
import { renderAgentErrorMessage } from '../../shared/utils/agentErrorDisplay';
import { toolPresentation, toolLabel, toolSummary, isToolErrorOutput } from './toolMeta';
// F4（fluent2 §5）：Material 字形 → Fluent SVG 的域内翻译层（toolMeta 图标名单源翻译）。
import { AgentFluentIcon } from './fluentAgentIcons';
import { chapterResultState } from './ChapterResultStatus';
import { ChapterManuscriptLink } from './ChapterManuscriptLink';
import type { ManuscriptCardContext } from '../writing/manuscriptInspection';
import { extractToolNarrativeReadUsage } from './narrativeReadUsage';
import { NarrativeReadUsageDetail } from './NarrativeReadUsageView';
import { subscribeBrowserResearchUpdates } from './browserResearchClient';
import { extractMultimodalToolEvidence, multimodalToolHeaderMeta } from './multimodalEvidence';
import { MultimodalToolEvidenceDetail } from './MultimodalToolEvidenceView';
import {
  extractMultimodalAuxTool,
  summarizeMultimodalAuxTool,
  MultimodalAuxToolDetail,
} from './MultimodalAuxToolView';
import {
  deriveToolNarrativePresentation,
  isToolMetadataFailure,
  ToolResultStatusBadges,
} from './toolNarrativePresentation';
import { extractDiscoverToolsData } from './discoverToolsParser';
import { DiscoverToolsDetail } from './DiscoverToolsView';
import {
  PreWriteReadinessToolCard,
  isPreWriteReadinessToolResult,
} from './PreWriteReadinessToolCard';
import {
  BrokenCheckpointResetAction,
  isBrokenCheckpointToolResult,
} from './BrokenCheckpointResetAction';

type Props = {
  result: { toolId?: string; toolName?: string; output?: string; metadata?: unknown };
  /**
   * 子4 W6（design §8）：「桥」徽标——本次工具调用经 MCP 工具桥（agy 侧循环）执行的
   * 会话级标注（caller 用 useAgyBridgeLaneActive 派生 + childTag 排除传入）。缺省
   * undefined = 普通车道零变化。
   */
  bridge?: boolean;
  manuscriptContext?: ManuscriptCardContext;
  sessionId?: string;
};

export type RetrievalChannelDiagnostics = {
  channels: string[];
  degradedReasons: string[];
};

const KNOWN_RETRIEVAL_CHANNELS = new Set(['fts', 'sqlite-vec', 'sdk-nwm', 'onnx-rerank']);

/** Extracts transparent retrieval channel observability from query_story / recall_story tool metadata. */
export function extractRetrievalDiagnostics(metadata: unknown): RetrievalChannelDiagnostics | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const record = metadata as Record<string, unknown>;
  const diagnosticsRaw =
    record.diagnostics &&
    typeof record.diagnostics === 'object' &&
    !Array.isArray(record.diagnostics)
      ? (record.diagnostics as Record<string, unknown>)
      : null;
  if (!diagnosticsRaw) return null;
  const channels = Array.isArray(diagnosticsRaw.channels)
    ? diagnosticsRaw.channels.filter(
        (c): c is string => typeof c === 'string' && c.trim().length > 0,
      )
    : [];
  if (channels.length === 0) return null;
  const degradedReasons = Array.isArray(diagnosticsRaw.degradedReasons)
    ? diagnosticsRaw.degradedReasons.filter(
        (r): r is string => typeof r === 'string' && r.trim().length > 0,
      )
    : [];
  return { channels, degradedReasons };
}

function formatRetrievalChannelLabel(
  channel: string,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  if (!KNOWN_RETRIEVAL_CHANNELS.has(channel)) return channel;
  const key = `agent.retrievalChannels.channel_${channel}`;
  const translated = t(key);
  return translated !== key ? translated : channel;
}

export function hasAgentToolCardDetail(result: {
  toolId?: string;
  toolName?: string;
  output?: string;
  metadata?: unknown;
}): boolean {
  const metadata =
    result.metadata && typeof result.metadata === 'object' && !Array.isArray(result.metadata)
      ? (result.metadata as Record<string, unknown>)
      : undefined;
  const imagePaths = Array.isArray(metadata?.paths)
    ? metadata.paths.filter(
        (value): value is string => typeof value === 'string' && value.length > 0,
      )
    : [];
  const narrativeExtract = extractToolNarrativeReadUsage({
    toolName: result.toolName ?? result.toolId ?? '',
    output: result.output,
    metadata: result.metadata,
  });
  const hasNarrativeDetail =
    narrativeExtract.kind === 'valid' ||
    (narrativeExtract.kind === 'error-with-usage' && Boolean(narrativeExtract.usage));
  const mmExtract = extractMultimodalToolEvidence(result);
  const hasMultimodalDetail =
    (mmExtract.kind === 'browser' &&
      Boolean(mmExtract.session || mmExtract.snapshot || mmExtract.sessions)) ||
    mmExtract.kind === 'media';
  const mmAux = extractMultimodalAuxTool(result);
  const hasAuxMultimodal = mmAux.kind !== 'none';
  const retrievalDiag = extractRetrievalDiagnostics(result.metadata);
  const hasDiscoverToolsDetail = extractDiscoverToolsData(result) !== null;
  const hasPreWriteGateDetail = isPreWriteReadinessToolResult(result.metadata);
  return (
    imagePaths.length > 0 ||
    hasNarrativeDetail ||
    hasMultimodalDetail ||
    hasAuxMultimodal ||
    hasDiscoverToolsDetail ||
    hasPreWriteGateDetail ||
    isBrokenCheckpointToolResult(result) ||
    retrievalDiag !== null ||
    Boolean(result.output) ||
    chapterResultState(result) === 'history'
  );
}

export function AgentToolCardBody({
  result,
  sessionId,
}: {
  result: { toolId?: string; toolName?: string; output?: string; metadata?: unknown };
  sessionId?: string;
}) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const projectPath = useAppStore((s) => s.currentProject?.path);
  const { t } = useI18n(resolvedLocale);
  const isError = isToolErrorOutput(result.output);
  const isMetaFailed = isToolMetadataFailure(result.metadata);
  const isBrokenCheckpoint = isBrokenCheckpointToolResult(result);
  const metadata =
    result.metadata && typeof result.metadata === 'object' && !Array.isArray(result.metadata)
      ? (result.metadata as Record<string, unknown>)
      : undefined;
  const imagePaths = Array.isArray(metadata?.paths)
    ? metadata.paths.filter(
        (value): value is string => typeof value === 'string' && value.length > 0,
      )
    : [];
  const narrativeExtract = extractToolNarrativeReadUsage({
    toolName: result.toolName ?? result.toolId ?? '',
    output: result.output,
    metadata: result.metadata,
  });
  const mmExtract = useMemo(
    () => extractMultimodalToolEvidence(result),
    [result.toolName, result.toolId, result.output, result.metadata],
  );
  const hasStructuredMultimodal =
    (mmExtract.kind === 'browser' &&
      Boolean(mmExtract.session || mmExtract.snapshot || mmExtract.sessions)) ||
    mmExtract.kind === 'media';
  const mmAux = useMemo(
    () => extractMultimodalAuxTool(result),
    [result.toolName, result.toolId, result.output, result.metadata],
  );
  const hasAuxMultimodal = mmAux.kind !== 'none';
  const retrievalDiag = useMemo(
    () => extractRetrievalDiagnostics(result.metadata),
    [result.metadata],
  );
  const discoverToolsData = useMemo(
    () => extractDiscoverToolsData(result),
    [result.toolName, result.toolId, result.output, result.metadata],
  );
  const hasPreWriteGate = isPreWriteReadinessToolResult(result.metadata);
  const historicalPayload = chapterResultState(result) === 'history';
  let historicalText: string | undefined;
  if (historicalPayload) {
    try {
      historicalText = JSON.stringify(metadata, null, 2);
    } catch {
      /* Keep the original native record unchanged. */
    }
  }
  const isFailedOutput = isError || isMetaFailed || metadata?.type === 'workbench-chapter-recovery';
  const displayOutput =
    result.output && isFailedOutput ? renderAgentErrorMessage(result.output, t) : result.output;
  return (
    <>
      {imagePaths.map((p) => {
        const src = resolveProjectCoverUrl(projectPath, p);
        if (!src) return null;
        return <img key={p} src={src} className="agent-tool-card-image" alt="" />;
      })}
      {retrievalDiag && (
        <div
          className="agent-tool-card-retrieval-diag"
          data-testid="agent-tool-card-retrieval-diag"
        >
          <span className="agent-tool-card-retrieval-diag__channels">
            {t('agent.retrievalChannels.detailChannels', {
              channels: retrievalDiag.channels
                .map((ch) => formatRetrievalChannelLabel(ch, t))
                .join(' + '),
            })}
          </span>
          {retrievalDiag.degradedReasons.length > 0 && (
            <span
              className="agent-tool-card-retrieval-diag__degraded"
              data-testid="agent-tool-card-retrieval-degraded"
            >
              {t('agent.retrievalChannels.detailDegraded', {
                reasons: retrievalDiag.degradedReasons.slice(0, 4).join(', '),
              })}
            </span>
          )}
        </div>
      )}
      {(narrativeExtract.kind === 'valid' ||
        (narrativeExtract.kind === 'error-with-usage' && narrativeExtract.usage)) &&
        narrativeExtract.usage && <NarrativeReadUsageDetail usage={narrativeExtract.usage} />}
      {hasStructuredMultimodal && <MultimodalToolEvidenceDetail extracted={mmExtract} />}
      {hasAuxMultimodal && <MultimodalAuxToolDetail aux={mmAux} />}
      {discoverToolsData && <DiscoverToolsDetail data={discoverToolsData} />}
      {hasPreWriteGate && <PreWriteReadinessToolCard metadata={result.metadata} />}
      {result.output &&
        !discoverToolsData &&
        !hasPreWriteGate &&
        ((hasStructuredMultimodal || hasAuxMultimodal) && !isError && !isMetaFailed ? (
          <Collapsible
            className="wb-collapsible agent-mm-raw-output"
            headerClassName="wb-collapsible-trigger"
            bodyClassName="wb-collapsible-body"
            header={t('agent.multimodal.rawOutputToggle')}
          >
            <pre className="agent-tool-card-output">{result.output}</pre>
          </Collapsible>
        ) : (
          <pre className="agent-tool-card-output">{displayOutput}</pre>
        ))}
      {isBrokenCheckpoint && !result.output && (
        <pre className="agent-tool-card-output">
          {t('agent.errorNativeCheckpointCurrentUnavailable')}
        </pre>
      )}
      {isBrokenCheckpoint && (
        <div className="agent-tool-card-actions">
          <BrokenCheckpointResetAction
            sessionId={sessionId}
            testId="agent-tool-card-reset-checkpoint-btn"
          />
        </div>
      )}
      {historicalPayload && (
        <Collapsible
          className="wb-collapsible"
          headerClassName="wb-collapsible-trigger"
          bodyClassName="wb-collapsible-body"
          header={t('workbench.historyPayload')}
        >
          <p>{t('workbench.historyPayloadHint')}</p>
          <pre className="agent-tool-card-output">
            {historicalText ?? t('workbench.retained.unreadable')}
          </pre>
        </Collapsible>
      )}
    </>
  );
}

export function AgentToolCard({ result, bridge, manuscriptContext, sessionId }: Props) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const projectPath = useAppStore((s) => s.currentProject?.path);
  const { t } = useI18n(resolvedLocale);
  const isError = isToolErrorOutput(result.output);
  const isMetaFailed = isToolMetadataFailure(result.metadata);
  const isBrokenCheckpoint = isBrokenCheckpointToolResult(result);
  const isFailed = isError || isBrokenCheckpoint;
  const toolId = result.toolName ?? result.toolId ?? '';
  const mmExtract = useMemo(
    () => extractMultimodalToolEvidence(result),
    [result.toolName, result.toolId, result.output, result.metadata],
  );
  const mmHeader = multimodalToolHeaderMeta(toolId, mmExtract, t);
  const mmAux = useMemo(
    () => extractMultimodalAuxTool(result),
    [result.toolName, result.toolId, result.output, result.metadata],
  );
  const browserSessionId = mmExtract.kind === 'browser' ? mmExtract.session?.sessionId : undefined;
  const [liveBrowserSession, setLiveBrowserSession] = useState<BrowserSessionView | undefined>(
    undefined,
  );
  useEffect(() => {
    setLiveBrowserSession(undefined);
  }, [browserSessionId, result.output, result.metadata]);
  useEffect(() => {
    if (!browserSessionId) return;
    return subscribeBrowserResearchUpdates((detail) => {
      if (
        sameProjectPath(detail.projectPath, projectPath) &&
        detail.sessionId === browserSessionId
      ) {
        setLiveBrowserSession(detail.result.session);
      }
    });
  }, [browserSessionId, projectPath]);
  const effectiveBrowserState =
    mmExtract.kind === 'browser'
      ? browserSessionId && liveBrowserSession?.sessionId === browserSessionId
        ? liveBrowserSession.state
        : mmExtract.session?.state
      : undefined;
  const isBrowserWaitingUser =
    !isFailed && !isMetaFailed && effectiveBrowserState === 'waiting_user';
  const isPreWriteGate = isPreWriteReadinessToolResult(result.metadata);
  const { icon: baseIcon } = toolPresentation(toolId);
  const icon = mmHeader?.icon ?? baseIcon;
  const label = mmHeader?.label ?? toolLabel(toolId, t);
  const summary =
    mmHeader?.summary ?? summarizeMultimodalAuxTool(mmAux, t) ?? toolSummary(result, t);
  const presentation = deriveToolNarrativePresentation(result, {
    isError: isFailed,
    isWaitingUser: isBrowserWaitingUser,
  });

  return (
    <Collapsible
      className={`agent-card agent-tool-card${presentation.cardToneClass}`}
      headerClassName="agent-tool-card-header"
      bodyClassName="agent-tool-card-body"
      defaultOpen={isBrowserWaitingUser || isPreWriteGate || isBrokenCheckpoint}
      chevron="end"
      chevronIcons={{ open: 'expand_less', closed: 'expand_more' }}
      chevronClassName="agent-tool-card-chevron"
      footer={<ChapterManuscriptLink result={result} context={manuscriptContext} />}
      header={
        <>
          <AgentFluentIcon name={icon} className="agent-tool-card-icon" />
          <span
            className="agent-tool-card-name"
            title={bridge ? `${label} · ${t('agent.bridgeToolBadgeTitle')}` : undefined}
          >
            {label}
          </span>
          {summary && (
            <span className="agent-tool-card-summary" title={summary}>
              {summary}
            </span>
          )}
          <ToolResultStatusBadges
            presentation={presentation}
            mmExtract={mmExtract}
            mmAux={mmAux}
            isError={isFailed}
            isWaitingUser={isBrowserWaitingUser}
            t={t}
          />
        </>
      }
    >
      <AgentToolCardBody result={result} sessionId={sessionId ?? manuscriptContext?.sessionId} />
    </Collapsible>
  );
}
