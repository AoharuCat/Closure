import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { resolveModel } from '@closure/pi-runtime-host/runtime/modelGateway/modelResolution';
import { consumeNativeEnhancedAttempt, nativeEnhancedRole } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedAttempts';
import {
  carrierKeyForSelection,
  withNativeEnhancedCarrierLease,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedCarrierGuard';
import { createNativeEnhancedDynamicMaterial } from '../../nativeEnhancedDynamicMaterial';
import {
  qualifyNativeEnhancedProjectFile,
  readNativeEnhancedProjectFile,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedProjectFiles';
import {
  createNativeEnhancedFileQualifier,
  type SolverVisibility,
  withNativeEnhancedSolverVisibility,
} from '../../nativeEnhancedVisibility';
import { nativeSourceHash } from '../../nativeOperationTool';
import { parseNativeLiveToolOccurrence } from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import { withNativeReadonlySnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import { readTurnControls } from '@closure/pi-runtime-host/runtime/piDurable/piBlobStore';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { type NativeTurnControls, TURN_CONTROLS_REVISION } from '../types/internalHostState';
import { exactToolSubset } from '../types/ownerGuards';
import { type EnhancedCandidate, EnhancedHostStopError } from '@closure/desktop-agent';
import {
  isCliProtocol,
  type PiNativeEnhancedGoalConsumer,
  type PiNativeEnhancedGoalRunInput,
} from '@closure/shared-contracts';
import { resolve } from 'node:path';
import type { NativeEnhancedGoalHost } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoal';
import type { DomainPortsDeps } from './domainPortsDeps';
import type { ProjectHostState } from '../types/internalHostState';
import type { PreparedEnhancedGoalRun } from './enhancedGoalPreflight';

export function createEnhancedGoalSolver(params: {
  deps: DomainPortsDeps;
  host: ProjectHostState;
  input: PiNativeEnhancedGoalRunInput;
  consumer: PiNativeEnhancedGoalConsumer;
  key: string;
  signal: AbortSignal;
  prepared: PreparedEnhancedGoalRun;
}): NativeEnhancedGoalHost['solve'] {
  const { deps, host, input, consumer, key, signal, prepared } = params;
  const { assertCurrent, readOriginal, initial, stopped, effectiveCapture } = prepared;
  const { late, mutable, options, projectPath, readMappedConversationId } = deps.kernel;
  const { enhancedSolverVisibility } = deps.enhanced;
  const { partitionNativeMcpTools } = deps.tools;
  const { readContextQuestions, readQuestionOperationBindingInTx } = deps.workflow;
  return (adapter, attempt, ordinal, saveData) =>
    stopped(async () => {
      const current = await host.runtime.adapter.transactionSyncQueued(readOriginal);
      const workspaceTools = adapter.tools.map((tool) => ({
        id: tool.name,
        description: tool.description,
        parametersJson: tool.inputSchema as Record<string, unknown>,
        manifestRevision: 'closure-enhanced-workspace-v1',
      }));
      const toolCandidates = [...(current.selection.toolCandidates ?? []), ...workspaceTools];
      const solverCandidates = partitionNativeMcpTools(
        host,
        current.selection.toolCandidates ?? [],
      );
      const solverSelection = nativeEnhancedRole(
        current.selection,
        initial.capture,
        consumeNativeEnhancedAttempt(attempt, input.ref.operation, input.role),
        readModelConfigFromDisk(),
      );
      const childSessionId = `enhanced-tvd:${key}:${ordinal}`;
      const solverOperation = {
        projectPath,
        sessionId: childSessionId,
        originalRequestId: `${childSessionId}:fresh`,
      };
      const inventory = current.root.snapshot.projectFiles;
      const originalFileVisible = createNativeEnhancedFileQualifier({
        projectPath,
        revisions: current.root.revisions,
        materials: input.materials,
      });
      const deliveredFiles = new Set<string>();
      const qualifyFile = (owner: string, file: string) => {
        const eligible =
          inventory !== undefined
            ? owner === projectPath && qualifyNativeEnhancedProjectFile(owner, file, inventory)
            : originalFileVisible(owner, file);
        if (eligible) deliveredFiles.add(file);
        return eligible;
      };
      const assertSolverCurrent = async () => {
        await assertCurrent();
        for (const file of deliveredFiles)
          if (!qualifyFile(projectPath, file))
            throw new Error('native-enhanced-material-source-changed');
      };
      let dynamic: ReturnType<typeof createNativeEnhancedDynamicMaterial> | undefined;
      const visibility: SolverVisibility = {
        projectPath,
        operation: solverOperation,
        materials: input.materials,
        assertCurrent: assertSolverCurrent,
        qualifyFile,
        ...(inventory
          ? {
              readFile: (...args: Parameters<NonNullable<SolverVisibility['readFile']>>) =>
                dynamic!.readFile(...args),
            }
          : {}),
      };
      if (inventory)
        dynamic = createNativeEnhancedDynamicMaterial({
          rootOperation: input.ref.operation,
          solverOperation,
          signal,
          assertCurrent: assertSolverCurrent,
          executeReadFile: async (request) =>
            (await import('../../../../ipc/toolExecution')).handleToolExecute(request),
          prepareRead: async (reference) => {
            const operation = Object.freeze({ ...reference.operation });
            const toolOccurrence = parseNativeLiveToolOccurrence(reference.toolOccurrence);
            await assertSolverCurrent();
            const fullPath = resolve(projectPath, reference.path);
            const mapping = await readMappedConversationId(host, 'child', operation.sessionId);
            if (
              operation.projectPath !== projectPath ||
              !mapping ||
              enhancedSolverVisibility.get(mapping) !== visibility
            )
              throw new Error('native-enhanced-reference-child-required');
            const read = { operation, toolOccurrence };
            const context = await readContextQuestions.resolve(read);
            if (context.status !== 'qualified')
              throw new Error(`native-enhanced-reference-${context.reason}`);
            const qualify = (tx: BetterSqliteTransactionContext) => {
              readOriginal(tx);
              const row = tx.getSync<{ binding_json: string }>(
                'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
                mapping,
                operation.originalRequestId,
              );
              const controls = readTurnControls<NativeTurnControls>(
                JSON.parse(row?.binding_json ?? 'null')?.authority?.revisions?.[
                  TURN_CONTROLS_REVISION
                ],
                { projectPath },
              );
              if (
                !controls ||
                (toolOccurrence.toolName === 'read_file' &&
                  !(controls.toolManifest ?? []).some((tool) => tool.id === 'read_file'))
              )
                throw new Error('native-enhanced-reference-controls-required');
              const actual = readQuestionOperationBindingInTx(host, tx, operation, toolOccurrence);
              const lineage = actual.lineage;
              if (
                ![input.ref.operation, solverOperation].every((ref) =>
                  lineage.some((item) => nativeSourceHash(item) === nativeSourceHash(ref)),
                )
              )
                throw new Error('native-enhanced-reference-lineage-mismatch');
              const currentContext = readContextQuestions.resolveInTx(tx, {
                ...read,
                expectedContextSha256: context.context.contextSha256,
              });
              if (currentContext.status !== 'qualified')
                throw new Error(`native-enhanced-reference-${currentContext.reason}`);
              return lineage;
            };
            const lineage = await host.runtime.adapter.transactionSyncQueued(qualify);
            const consumed = readNativeEnhancedProjectFile(projectPath, fullPath, inventory);
            const assertReadCurrent = () => {
              signal.throwIfAborted();
              if (
                mutable.state !== host ||
                host.closed ||
                enhancedSolverVisibility.get(mapping) !== visibility
              )
                throw new Error('native-enhanced-reference-owner-unavailable');
              withNativeReadonlySnapshot(projectPath, qualify);
              consumed.assertCurrent();
            };
            assertReadCurrent();
            return {
              operation,
              toolOccurrence,
              lineage,
              fullPath,
              readContext: context.context,
              bytes: consumed.bytes,
              source: consumed.source,
              assertCurrent: assertReadCurrent,
            };
          },
        });
      const solverBridge = consumer.prepareSolverTools
        ? await consumer.prepareSolverTools({
            ref: input.ref,
            operation: solverOperation,
            modelRef: solverSelection.modelRef,
            toolCandidates: solverCandidates.local,
            abort: signal,
            readProjectReference: async (reference) =>
              withNativeEnhancedSolverVisibility(visibility, async () => {
                if (!dynamic)
                  throw new Error('native-enhanced-project-material-capture-unavailable');
                return dynamic.readProjectReference(reference);
              }),
          })
        : undefined;
      try {
        if (solverCandidates.local.length && !solverBridge)
          throw new Error('native-enhanced-solver-tool-bridge-required');
        const resolveTools = async () => {
          await assertCurrent();
          const latest = await host.runtime.adapter.transactionSyncQueued(readOriginal);
          const candidates = latest.selection.toolCandidates ?? [];
          const catalog = partitionNativeMcpTools(host, candidates);
          const visible = solverBridge ? await solverBridge.resolveTools() : [];
          const local = exactToolSubset(catalog.local, visible);
          const selected = candidates.filter(
            (spec) => catalog.remote.includes(spec) || local.includes(spec),
          );
          await assertCurrent();
          return exactToolSubset(toolCandidates, [...selected, ...workspaceTools]);
        };
        // The real child has no binding yet. Configure only the explicitly
        // prepared projection; its native pre-I/O hook refreshes live tools
        // after admission and before every physical request.
        const initialLocal = exactToolSubset(
          solverCandidates.local,
          solverBridge?.initialTools ?? [],
        );
        const initialSelected = (current.selection.toolCandidates ?? []).filter(
          (spec) => solverCandidates.remote.includes(spec) || initialLocal.includes(spec),
        );
        const tools = exactToolSubset(toolCandidates, [...initialSelected, ...workspaceTools]);
        const solverModel = (options.resolveExternalModel ?? resolveModel)(
          solverSelection.modelRef,
        );
        const externalMode = isCliProtocol(solverModel.protocol)
          ? ('closure-tools' as const)
          : undefined;
        const solverCarrierKey = carrierKeyForSelection({
          protocol: solverModel.protocol,
          keyId: solverSelection.modelRef.keyId,
        });
        const answer = await withNativeEnhancedCarrierLease(
          {
            carrierKey: solverCarrierKey,
            capacity: isCliProtocol(solverModel.protocol) ? 1 : 8,
            label: 'enhanced-tvd-solver',
          },
          () =>
            withNativeEnhancedSolverVisibility(visibility, () =>
              late.ports.runNativeChild(
                {
                  projectPath,
                  parentSessionId: input.ref.operation.sessionId,
                  childSessionId,
                  role: input.role,
                  requestId: `${childSessionId}:fresh`,
                  systemPrompt: adapter.bootProtocol,
                  taskPrompt: JSON.stringify(adapter.view),
                  operation: {
                    ref: input.ref.operation,
                    role: input.role,
                    enhancedAttempt: attempt,
                    source: 'enhanced-tvd',
                    invocationKey: key,
                    attempt: ordinal,
                    ...(['chat', 'research'].includes(input.family) ? { localRoot: true } : {}),
                    ...(current.occurrence ? { toolOccurrence: current.occurrence } : {}),
                    validateSource: assertCurrent,
                  },
                  tools,
                  toolCandidates,
                  resolveTools,
                  permissionMode: current.selection.permissionMode ?? 'readonly',
                  maxRounds: current.selection.maxRounds ?? 16,
                  ...(externalMode === undefined ? {} : { externalMode }),
                  abort: signal,
                },
                async (call) => {
                  if (!adapter.tools.some((tool) => tool.name === call.toolName))
                    return withNativeEnhancedSolverVisibility(visibility, () => {
                      if (!solverBridge)
                        throw new Error('native-enhanced-solver-tool-bridge-required');
                      return solverBridge.executeTool(call);
                    });
                  const outcome = await adapter.executeTool(call.toolName, call.args);
                  if (outcome.ok && call.toolName === 'tvd_write_data')
                    await saveData(outcome.value as EnhancedCandidate);
                  return {
                    output: JSON.stringify(outcome),
                    ...(!outcome.ok ? { isError: true } : {}),
                  };
                },
              ),
            ),
        );
        if (answer.status === 'aborted') throw new EnhancedHostStopError({ kind: 'cancelled' });
        if (answer.status === 'error') throw new Error(answer.error);
      } finally {
        solverBridge?.dispose?.();
      }
    });
}
