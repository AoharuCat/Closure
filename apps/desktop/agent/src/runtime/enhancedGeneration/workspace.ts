import type {
  EnhancedCandidate,
  EnhancedData,
  EnhancedHostGate,
  EnhancedMaterialRead,
  EnhancedMaterialSlice,
  EnhancedScope,
  EnhancedSolverAdapter,
  EnhancedSolverToolDefinition,
  EnhancedSolverToolResult,
  EnhancedSolverWorkspace,
  EnhancedStopReason,
  EnhancedValidator,
} from './types';
import {
  createEnhancedCandidate,
  restoreEnhancedCandidate,
  enhancedCopy,
  enhancedFreeze,
  enhancedHash,
  enhancedRecord,
} from './value';
import { assertEnhancedValidator } from './validator';
import { EnhancedHostStopError } from './hostStop';

export const ENHANCED_TVD_BOOT_PROTOCOL =
  'Use the workspace tools to read the assertions and Data, edit only Data, and run the validator until it passes. Material handles are read through the scoped material tool. Text claims of success do not change validator results.';
const schema = (properties: EnhancedData, required: readonly string[]): EnhancedData => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});
const tools: readonly EnhancedSolverToolDefinition[] = enhancedFreeze([
  {
    name: 'tvd_read_assertions',
    description: 'Read the frozen assertions.',
    inputSchema: schema({}, []),
  },
  {
    name: 'tvd_read_data',
    description: 'Read the current Data and revision.',
    inputSchema: schema({}, []),
  },
  {
    name: 'tvd_write_data',
    description: 'Replace Data at the expected revision.',
    inputSchema: schema(
      { expectedRevision: { type: 'integer', minimum: 0 }, data: { type: 'object' } },
      ['expectedRevision', 'data'],
    ),
  },
  {
    name: 'tvd_run_validator',
    description: 'Run the original frozen validator on current Data.',
    inputSchema: schema({}, []),
  },
  {
    name: 'tvd_read_material',
    description:
      'Read a scoped material slice using UTF-16 offsets. Omit end to read the remaining material; the result reports its actual range.',
    inputSchema: schema(
      {
        materialId: { type: 'string' },
        start: { type: 'integer', minimum: 0 },
        end: { type: 'integer', minimum: 0 },
      },
      ['materialId', 'start'],
    ),
  },
]);
const workspaceWriters = new Map<string, object>();
export class EnhancedWriterBusyError extends Error {
  constructor() {
    super('This enhanced request already has a writer');
    this.name = 'EnhancedWriterBusyError';
  }
}

/** In-memory workspace only. Host adapters supply all native execution and scoped material access. */
export function createEnhancedSolverWorkspace(options: {
  readonly scope: EnhancedScope;
  readonly validator: EnhancedValidator;
  readonly gate: EnhancedHostGate;
  readonly readMaterial: (input: EnhancedMaterialRead) => Promise<EnhancedMaterialSlice>;
  /** Only the engine's separately checkpointed TVD Data; never a normal candidate. */
  readonly restore?: EnhancedCandidate;
}): EnhancedSolverWorkspace {
  const { validator, gate, readMaterial } = options;
  const scope = Object.freeze({
    operationId: options.scope.operationId,
    requestId: options.scope.requestId,
    signal: options.scope.signal,
  });
  const writerKey = JSON.stringify([scope.operationId, scope.requestId]);
  assertEnhancedValidator(validator);
  const view = enhancedFreeze({
    assertions: validator.assertions,
    blankData: validator.blankData,
    materials: validator.materials,
  });
  const materialById = new Map(validator.materials.map((m) => [m.id, m]));
  let candidate = options.restore
    ? restoreEnhancedCandidate(options.restore)
    : createEnhancedCandidate(validator.blankData, 0);
  let owner: object | undefined;
  let lastFault: EnhancedStopReason | undefined;
  return Object.freeze({
    view,
    candidate: () => candidate,
    fault: () => lastFault,
    clearFault: () => {
      lastFault = undefined;
    },
    openSolver() {
      if (owner || workspaceWriters.has(writerKey)) throw new EnhancedWriterBusyError();
      const token = {};
      owner = token;
      workspaceWriters.set(writerKey, token);
      let active = true;
      let pending: Promise<EnhancedSolverToolResult> | undefined;
      const error = (
        code: Extract<EnhancedSolverToolResult, { ok: false }>['code'],
      ): EnhancedSolverToolResult => ({ ok: false, code });
      async function execute(name: string, args: unknown): Promise<EnhancedSolverToolResult> {
        if (!active) return error('closed');
        // A technical stop is not a content verdict. Preserve exactly the faulting candidate.
        if (lastFault)
          return error(
            lastFault.kind === 'budget-paused' || lastFault.kind === 'cancelled'
              ? 'host-paused'
              : 'validator-unavailable',
          );
        if (!enhancedRecord(args)) return error('invalid-arguments');
        const definition = tools.find((t) => t.name === name);
        if (!definition) return error('unknown-tool');
        const allowedKeys = Object.keys(definition.inputSchema.properties as EnhancedData);
        const required = definition.inputSchema.required as readonly string[];
        if (
          Object.keys(args).some((k) => !allowedKeys.includes(k)) ||
          required.some((k) => !Object.hasOwn(args, k))
        )
          return error('invalid-arguments');
        try {
          if (scope.signal.aborted) {
            lastFault = { kind: 'cancelled' };
            return error('host-paused');
          }
          const admission = await gate({ scope, step: name });
          if (!active) return error('closed');
          if (scope.signal.aborted) {
            lastFault = { kind: 'cancelled' };
            return error('host-paused');
          }
          if (!admission.allowed) {
            lastFault = admission.reason;
            return error('host-paused');
          }
          switch (name) {
            case 'tvd_read_assertions':
              return { ok: true, value: validator.assertions };
            case 'tvd_read_data':
              return { ok: true, value: candidate };
            case 'tvd_write_data': {
              if (!Number.isSafeInteger(args.expectedRevision) || !enhancedRecord(args.data))
                return error('invalid-arguments');
              if (args.expectedRevision !== candidate.revision) return error('stale-data');
              let next;
              try {
                next = createEnhancedCandidate(args.data as EnhancedData, candidate.revision + 1);
              } catch {
                return error('invalid-arguments');
              }
              if (next.hash !== candidate.hash) candidate = next;
              return { ok: true, value: candidate };
            }
            case 'tvd_run_validator': {
              const report = await validator.validate(scope, candidate);
              if (report.fault) {
                lastFault = report.fault;
                return error('validator-unavailable');
              }
              // Only actual assertion observations cross this boundary. No private callback errors.
              return {
                ok: true,
                value: enhancedFreeze({ completed: report.completed, failures: report.failures }),
              };
            }
            case 'tvd_read_material': {
              const material =
                typeof args.materialId === 'string' ? materialById.get(args.materialId) : undefined;
              if (!material) return error('unknown-material');
              if (
                !Number.isSafeInteger(args.start) ||
                Number(args.start) < 0 ||
                (args.end !== undefined &&
                  (!Number.isSafeInteger(args.end) || Number(args.end) < Number(args.start)))
              )
                return error('invalid-arguments');
              const start = Number(args.start),
                end = args.end === undefined ? undefined : Number(args.end);
              const slice = await readMaterial({
                scope,
                material,
                start,
                ...(end !== undefined ? { end } : {}),
              });
              if (!active) return error('closed');
              if (scope.signal.aborted) {
                lastFault = { kind: 'cancelled' };
                return error('host-paused');
              }
              if (
                enhancedHash(slice.material) !== enhancedHash(material) ||
                slice.start !== start ||
                !Number.isSafeInteger(slice.end) ||
                slice.end < start ||
                (end !== undefined && slice.end > end) ||
                typeof slice.text !== 'string' ||
                slice.text.length !== slice.end - start
              ) {
                lastFault = { kind: 'host-fault', step: 'material-binding' };
                return error('material-unavailable');
              }
              return {
                ok: true,
                value: enhancedCopy({ material, start, end: slice.end, text: slice.text }),
              };
            }
            default:
              return error('unknown-tool');
          }
        } catch (cause) {
          lastFault = scope.signal.aborted
            ? { kind: 'cancelled' }
            : cause instanceof EnhancedHostStopError
              ? cause.reason
              : { kind: 'host-fault', step: name, cause };
          return error(
            name === 'tvd_read_material' ? 'material-unavailable' : 'validator-unavailable',
          );
        }
      }
      const adapter: EnhancedSolverAdapter = Object.freeze({
        bootProtocol: ENHANCED_TVD_BOOT_PROTOCOL,
        view,
        tools,
        executeTool(name: string, args: unknown) {
          if (!active) return Promise.resolve(error('closed'));
          if (pending) return Promise.resolve(error('busy'));
          pending = execute(name, args).finally(() => {
            pending = undefined;
          });
          return pending;
        },
      });
      let closed: Promise<void> | undefined;
      return Object.freeze({
        adapter,
        close() {
          if (closed) return closed;
          active = false;
          closed = (async () => {
            await pending;
            if (owner === token) owner = undefined;
            if (workspaceWriters.get(writerKey) === token) workspaceWriters.delete(writerKey);
          })();
          return closed;
        },
      });
    },
  });
}
