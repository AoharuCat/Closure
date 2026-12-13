import { ChapterResultStatus, chapterResultState } from './ChapterResultStatus';
import { AgentFluentIcon } from './fluentAgentIcons';
import {
  extractToolNarrativeReadUsage,
  getNarrativeReadTone,
  isNarrativeReadToolName,
} from './narrativeReadUsage';
import type { extractMultimodalToolEvidence } from './multimodalEvidence';
import { MultimodalHeaderBadges } from './MultimodalToolEvidenceView';
import { MultimodalAuxHeaderBadges, type extractMultimodalAuxTool } from './MultimodalAuxToolView';

export type ToolResultInput = {
  toolId?: string;
  toolName?: string;
  output?: string;
  metadata?: unknown;
};

export type ToolNarrativePresentation = {
  toolId: string;
  chapterState: ReturnType<typeof chapterResultState>;
  narrativeExtract: ReturnType<typeof extractToolNarrativeReadUsage>;
  isLegacyNarrativeTool: boolean;
  hasNarrativeSection: boolean;
  narrativeTone: ReturnType<typeof getNarrativeReadTone> | 'unavailable' | undefined;
  isMetaRefused: boolean;
  cardToneClass: string;
};

/** Returns true when structured tool metadata explicitly signals failure (`ok === false`). */
export function isToolMetadataFailure(metadata: unknown): boolean {
  return Boolean(
    metadata !== null &&
      typeof metadata === 'object' &&
      !Array.isArray(metadata) &&
      (metadata as { ok?: unknown }).ok === false,
  );
}

export function deriveToolNarrativePresentation(
  result: ToolResultInput,
  options: { isError: boolean; isWaitingUser?: boolean },
): ToolNarrativePresentation {
  const toolId = result.toolName ?? result.toolId ?? '';
  const chapterState = chapterResultState(result);
  const narrativeExtract = extractToolNarrativeReadUsage({
    toolName: toolId,
    output: result.output,
    metadata: result.metadata,
  });
  const isLegacyNarrativeTool =
    !options.isError &&
    !chapterState &&
    narrativeExtract.kind === 'none' &&
    isNarrativeReadToolName(toolId);
  const hasNarrativeSection = narrativeExtract.kind !== 'none' || isLegacyNarrativeTool;
  const narrativeTone =
    narrativeExtract.kind === 'valid'
      ? getNarrativeReadTone(narrativeExtract.usage)
      : narrativeExtract.kind === 'malformed' || narrativeExtract.kind === 'error-with-usage'
        ? 'unavailable'
        : undefined;
  const isMetaRefused =
    !options.isError && !hasNarrativeSection && isToolMetadataFailure(result.metadata);
  const cardToneClass = options.isError
    ? ' agent-tool-card--error'
    : options.isWaitingUser
      ? ' agent-tool-card--waiting'
      : isMetaRefused
        ? ' agent-tool-card--warning'
        : narrativeTone
          ? ` agent-tool-card--narrative-${narrativeTone}`
          : isLegacyNarrativeTool
            ? ' agent-tool-card--narrative-legacy'
            : '';

  return {
    toolId,
    chapterState,
    narrativeExtract,
    isLegacyNarrativeTool,
    hasNarrativeSection,
    narrativeTone,
    isMetaRefused,
    cardToneClass,
  };
}

export function ToolResultStatusBadges({
  presentation,
  mmExtract,
  mmAux,
  isError,
  isWaitingUser = false,
  t,
}: {
  presentation: ToolNarrativePresentation;
  mmExtract: ReturnType<typeof extractMultimodalToolEvidence>;
  mmAux: ReturnType<typeof extractMultimodalAuxTool>;
  isError: boolean;
  isWaitingUser?: boolean;
  t: (key: string, vars?: Record<string, string | number>) => string;
}) {
  const { chapterState, isLegacyNarrativeTool, hasNarrativeSection, narrativeTone, isMetaRefused } =
    presentation;
  const showNonNarrativeWarn = isWaitingUser || isMetaRefused;
  const isNarrativeWarn =
    hasNarrativeSection &&
    !isError &&
    Boolean(narrativeTone) &&
    narrativeTone !== 'available' &&
    narrativeTone !== 'scope-pending';
  const hideNeutralNarrativeCheck =
    !isError &&
    !showNonNarrativeWarn &&
    (isLegacyNarrativeTool || narrativeTone === 'scope-pending');

  return (
    <>
      <ChapterResultStatus state={chapterState} t={t} />
      <MultimodalHeaderBadges extracted={mmExtract} />
      <MultimodalAuxHeaderBadges aux={mmAux} />
      {!chapterState && !hideNeutralNarrativeCheck && (
        <AgentFluentIcon
          name={
            isError ? 'error' : showNonNarrativeWarn || isNarrativeWarn ? 'warning' : 'check_circle'
          }
          className={`agent-tool-card-status${
            isError
              ? ' agent-tool-card-status--error'
              : isNarrativeWarn && narrativeTone
                ? ` agent-tool-card-status--${narrativeTone}`
                : showNonNarrativeWarn
                  ? ' agent-tool-card-status--warn'
                  : ''
          }`}
        />
      )}
    </>
  );
}
