import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  getSession,
  isNativeEphemeralSession,
  registerNativeEphemeralSession,
  releaseNativeEphemeralSession,
} from '../../agent/session';
import { listSkillResourcePaths } from '../../skill/payload';
import { resolveNativeRegisteredSkillResource } from '../../tool/skill_resource';
import { InMemoryArtifactStore } from '../../artifact/store';
import {
  foldPathForDenyOrKey,
  type ModelRef,
  type NativeDialoguePorts,
} from '@closure/shared-contracts';
import { NativeAgentLoopUnavailableError } from '../../nodes/native-agent-loop';
import { type ToolDefinition, type ToolResult } from '../../types';
import type {
  NativeDialogueToolBridgeArgs,
  NativeSolverTools,
  ResearchReportOwner,
  ResearchReportRunner,
  SolverChildOrigin,
  SolverToolScope,
  WorkflowRuntimeContext,
} from './types/runtimeOptionsAndLeaderTypes';

export function createNativeSolverAndResearchHelpers(
  ctx: WorkflowRuntimeContext,
  createToolBridge: (
    args: NativeDialogueToolBridgeArgs,
    readSourceAssistant: (
      sourceMessageId: string,
    ) => string | undefined | Promise<string | undefined>,
  ) => Promise<{
    executeTool: NativeSolverTools extends (input: any) => Promise<infer R>
      ? R extends { executeTool: infer E }
        ? E
        : never
      : never;
    resolveTools: () => Promise<any>;
    resolveVisibleTools: () => ToolDefinition[];
  }>,
) {
  const {
    nativeDialogue,
    solverToolScopes,
    solverDispatch,
    researchReportAttempt,
    projectToolSpecForNative,
    runtime,
  } = ctx;

  const solverScopeFor = (sessionId: string): SolverToolScope | undefined => {
    let current = getSession(sessionId);
    while (current && isNativeEphemeralSession(current)) {
      const scope = solverToolScopes.get(current.id);
      if (scope) return scope;
      current = current.parentId ? getSession(current.parentId) : undefined;
    }
    return undefined;
  };

  const solverOriginFor = (sessionId: string): SolverChildOrigin => {
    const current = solverDispatch.getStore();
    if (
      !current ||
      current.sessionId !== sessionId ||
      !current.origin.toolOccurrence ||
      !solverScopeFor(sessionId)
    )
      throw new Error('native-enhanced-solver-descendant-live-origin-required');
    return current.origin;
  };

  const supportsExternalForProject = (
    ports: NativeDialoguePorts,
    ref: ModelRef | undefined,
    projectPath: string,
  ) => {
    const projectAware = (
      ports as NativeDialoguePorts & {
        supportsExternalModelForProject?: (
          ref: ModelRef | undefined,
          projectPath?: string,
        ) => Promise<boolean>;
      }
    ).supportsExternalModelForProject;
    return projectAware ? projectAware(ref, projectPath) : ports.supportsExternalModel?.(ref);
  };

  const requireNativeDialogue = async (
    projectPath: string,
    modelRefs: readonly (ModelRef | undefined)[],
  ): Promise<NativeDialoguePorts> => {
    if (!nativeDialogue) throw new NativeAgentLoopUnavailableError('ports-unavailable');
    if (!(await nativeDialogue.isProjectNativeActive(projectPath))) {
      throw new NativeAgentLoopUnavailableError('project-unavailable', projectPath);
    }
    const unique = new Map(
      modelRefs.map((ref) => [ref ? `${ref.keyId}:${ref.modelId}` : 'default', ref]),
    );
    for (const ref of unique.values()) {
      if (
        !(await supportsExternalForProject(nativeDialogue, ref, projectPath)) &&
        !(await nativeDialogue.supportsNativeModel(ref))
      ) {
        throw new NativeAgentLoopUnavailableError(
          'model-unsupported',
          ref ? `${ref.keyId}:${ref.modelId}` : 'default',
        );
      }
    }
    return nativeDialogue;
  };

  const prepareNativeSolverTools = async (
    parent: Pick<NativeDialogueToolBridgeArgs, 'session' | 'readContext' | 'spawnDepth'> & {
      readonly candidateDefinitions: readonly ToolDefinition[];
      readonly workbenchParentSessionId: string;
    },
    input: Parameters<NativeSolverTools>[0],
  ): ReturnType<NativeSolverTools> => {
    input.abort.throwIfAborted();
    if (
      input.operation.projectPath !== parent.session.projectPath ||
      input.ref.operation.projectPath !== parent.session.projectPath
    )
      throw new Error('native-enhanced-solver-project-conflict');
    const ports = await requireNativeDialogue(parent.session.projectPath, []);
    const tools = input.toolCandidates.map((spec) => {
      const definition = parent.candidateDefinitions.find((tool) => tool.id === spec.id);
      if (
        !definition ||
        JSON.stringify(projectToolSpecForNative(definition)) !== JSON.stringify(spec)
      )
        throw new Error('native-enhanced-solver-tool-manifest-mismatch');
      return definition;
    });
    await runtime.refreshWorkbenchAuthority(parent.session.id);
    input.abort.throwIfAborted();
    const carrier = registerNativeEphemeralSession({
      id: input.operation.sessionId,
      parentId: parent.session.id,
      agentName: 'enhanced-tvd',
    });
    const scope: SolverToolScope = {
      operation: Object.freeze({ ...input.operation }),
      modelRef: Object.freeze({ ...input.modelRef }),
      toolCandidates: structuredClone(input.toolCandidates),
      ...(parent.readContext ? { readContext: parent.readContext } : {}),
      continuations: new Map(),
      tools,
      artifacts: new InMemoryArtifactStore(),
      referenceReader: async (request) => {
        input.abort.throwIfAborted();
        const current = solverDispatch.getStore();
        if (!current?.origin.toolOccurrence || solverScopeFor(current.sessionId) !== scope)
          throw new Error('native-enhanced-solver-reference-live-origin-required');
        const skill = await runtime.loadSkill(current.sessionId, request.skillName);
        const samePath = (left: string, right: string) =>
          foldPathForDenyOrKey(left) === foldPathForDenyOrKey(right);
        if (!skill || !samePath(path.resolve(skill.location), path.resolve(request.skillDir)))
          throw new Error('native-enhanced-skill-reference-catalog-changed');
        if (path.isAbsolute(request.referencePath))
          throw new Error('native-enhanced-skill-reference-absolute-path');
        const normalized = path.normalize(request.referencePath.replace(/\\/g, path.sep));
        const registered = listSkillResourcePaths(skill).some((resource) =>
          samePath(path.normalize(resource.replace(/\\/g, path.sep)), normalized),
        );
        if (!registered) {
          const content = await input.readProjectReference({
            operation: {
              projectPath: input.operation.projectPath,
              sessionId: current.origin.sessionId,
              originalRequestId: current.origin.originalRequestId,
            },
            path: request.referencePath,
            toolOccurrence: current.origin.toolOccurrence,
          });
          input.abort.throwIfAborted();
          return content;
        }
        const target = await resolveNativeRegisteredSkillResource(skill, request.referencePath);
        input.abort.throwIfAborted();
        const content = await readFile(target, 'utf-8');
        input.abort.throwIfAborted();
        if ((await resolveNativeRegisteredSkillResource(skill, request.referencePath)) !== target)
          throw new Error('native-enhanced-skill-resource-changed');
        input.abort.throwIfAborted();
        return content;
      },
    };
    solverToolScopes.set(carrier.id, scope);
    const dispose = () => {
      input.abort.removeEventListener('abort', dispose);
      solverToolScopes.delete(carrier.id);
      scope.continuations.clear();
      releaseNativeEphemeralSession(carrier);
    };
    input.abort.addEventListener('abort', dispose, { once: true });
    try {
      const solverBridge = await createToolBridge(
        {
          sessionId: carrier.id,
          session: carrier,
          requestId: input.operation.originalRequestId,
          lane: 'child',
          childConversationId: input.operation.sessionId,
          parentSessionId: parent.session.id,
          nativeParentSessionId: parent.workbenchParentSessionId,
          tools,
          toolCandidates: input.toolCandidates,
          modelRef: input.modelRef,
          abort: input.abort,
          spawnDepth: (parent.spawnDepth ?? 0) + 1,
          enableQuestionChannel: false,
          ...(parent.readContext ? { readContext: parent.readContext } : {}),
        },
        (sourceMessageId) => {
          if (!ports.readNativeOperationAssistantText)
            throw new Error('native-tool-source-reader-unavailable');
          return ports.readNativeOperationAssistantText({
            operation: input.operation,
            sourceMessageId,
          });
        },
      );
      input.abort.throwIfAborted();
      return {
        executeTool: solverBridge.executeTool,
        initialTools: solverBridge.resolveVisibleTools().map(projectToolSpecForNative),
        resolveTools: solverBridge.resolveTools,
        dispose,
      };
    } catch (error) {
      dispose();
      throw error;
    }
  };

  const createResearchReportRunner = (
    owner: ResearchReportOwner,
    tools: Omit<ResearchReportRunner, 'normal'>,
    runNormal: () => Promise<ToolResult>,
  ): ResearchReportRunner => ({
    async normal({ attempts }) {
      owner.assertCurrent();
      const attempt: NonNullable<ReturnType<typeof researchReportAttempt.getStore>> = {
        owner,
        attempts,
        active: true,
      };
      try {
        const result = await researchReportAttempt.run(attempt, runNormal);
        owner.assertCurrent();
        return result.output.trim()
          ? {
              kind: 'candidate',
              data: { content: result.output },
              ...(attempt.lastOperation ? { operation: attempt.lastOperation } : {}),
            }
          : { kind: 'failed' };
      } finally {
        attempt.active = false;
      }
    },
    executeTool: tools.executeTool,
    async resolveTools() {
      owner.assertCurrent();
      const ports = await requireNativeDialogue(owner.operation.projectPath, []);
      if (!ports.readNativeOperationRoleToolCandidates)
        throw new Error('native-research-report-role-candidates-unavailable');
      const frozen = await ports.readNativeOperationRoleToolCandidates({
        operation: owner.operation,
        role: 'research-report',
        toolOccurrence: owner.toolOccurrence,
      });
      const byId = new Map(frozen.map((spec) => [spec.id, spec]));
      const visible = await tools.resolveTools();
      owner.assertCurrent();
      return visible.filter((spec) => {
        const captured = byId.get(spec.id);
        if (!captured) return false;
        if (JSON.stringify(spec) !== JSON.stringify(captured))
          throw new Error('native-research-report-manifest-mismatch');
        return true;
      });
    },
    ...(tools.prepareSolverTools ? { prepareSolverTools: tools.prepareSolverTools } : {}),
  });

  return {
    solverScopeFor,
    solverOriginFor,
    supportsExternalForProject,
    requireNativeDialogue,
    prepareNativeSolverTools,
    createResearchReportRunner,
  };
}
