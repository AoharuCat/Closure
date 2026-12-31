import type { ParticipationGear } from '../contracts/batch-runs';
import type { ChapterCheckpointProfile } from '../contracts/chapter-chain-artifacts';
import type { GenerateFallbackEntry, TextGenerationRequest } from '../contracts/generation';
import type { SessionTrackScope } from '../contracts/sessionTrackScope';
import type { PostWriteModePreference } from '../contracts/user-preferences';
import type { WorkbenchChildRoundTarget } from '../contracts/workbench-discussion';
import type { ResumeTurnInput } from '../contracts/agent-resumability';

/**
 * Model reference used in generation requests.
 * Points to a specific key + model combination.
 */
export type ModelRef = {
  keyId: string;
  modelId: string;
};

export type AgentBehaviorMode = 'normal' | 'discuss' | 'plan';

export type DesktopSessionPermissionMode =
  'discussion' | 'execution' | 'readonly' | 'suggest' | 'auto';

export interface CreateAgentSessionInput {
  agentName: string;
  projectPath: string;
  mode?: DesktopSessionPermissionMode;
  behaviorMode?: AgentBehaviorMode;
  participationGear?: ParticipationGear;
  creationMode?: boolean;
  trackScope?: SessionTrackScope;
  boundChapterId?: string;
}

export interface AgentSessionSummaryDto {
  id: string;
  agentName: string;
  projectPath?: string;
  title?: string;
  status?: string;
  mode?: DesktopSessionPermissionMode;
  behaviorMode?: AgentBehaviorMode;
  participationGear?: ParticipationGear;
  creationMode?: boolean;
  trackScope?: SessionTrackScope;
  boundChapterId?: string;
  createdAt?: number;
  updatedAt?: number;
}

export type GenerateTextPayload = {
  ref: ModelRef;
  request: TextGenerationRequest;
  /** Ordered fallback chain behind `ref` (absent = single-model path; >=1 entries = fallback loop). */
  fallbacks?: GenerateFallbackEntry[];
  /** Optional target chapter ID for authoritative dual-track / chapter-override resolution. */
  targetChapterId?: string;
  /** Optional opt-out from Tavern compatibility wrapping for system/helper calls. */
  tavernBypass?: boolean;
};

export interface StreamAgentMessageInput {
  sessionId: string;
  content: string;
  attachments?: unknown[];
  childRoundTarget?: WorkbenchChildRoundTarget;
  childRoundActionId?: string;
  resumeTurn?: ResumeTurnInput;
  postWriteMode?: PostWriteModePreference;
  checkpointProfileOverride?: ChapterCheckpointProfile;
}
