import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { HostEnhancedAndChapterSupport } from '../support/createEnhancedAndChapterSupport';
import type { HostToolsAndProjection } from '../tools/createToolsAndProjection';
import type { HostTurnEngine } from '../turn/createTurnEngine';
import type { HostWorkflowSupport } from '../workflow/createWorkflowSupport';

export interface DomainPortsDeps {
  kernel: HostKernel;
  enhanced: HostEnhancedAndChapterSupport;
  tools: HostToolsAndProjection;
  turnEngine: HostTurnEngine;
  workflow: HostWorkflowSupport;
}
