export type AgentRunPhaseKind =
  | 'preflight'
  | 'queued_slot'
  | 'connecting'
  | 'waiting_first_token'
  | 'retrying'
  | 'tool_running';

export type AgentRunPhaseDetailKey =
  | 'methodology_precheck'
  | 'research_precheck'
  | 'memory_summary'
  | 'acp_queue'
  | 'acp_handshake'
  | 'acp_seed'
  | 'model_wait'
  | 'tool_call';

export interface AgentRunPhaseEvent {
  readonly phase: AgentRunPhaseKind;
  readonly detailKey?: AgentRunPhaseDetailKey;
  readonly startedAtMs: number;
  readonly queuePosition?: number;
  readonly activeHolders?: number;
  readonly slotLimit?: number;
  readonly toolName?: string;
}
