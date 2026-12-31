import { existsSync } from 'node:fs';
import type { IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import {
  detectConservativeRatingScope,
  type CompiledAuthorOpinionsBlock,
  type HindsightDirective,
  type HindsightDomain,
  type HindsightMemoryStatus,
  type HindsightMemoryUnit,
  type HindsightMentalModel,
  type HindsightMentalModelKey,
  type HindsightPromoteScopeResult,
  type HindsightRatingScope,
  type HindsightReflectResult,
  type HindsightRetainResult,
  type HindsightRetractResult,
} from '@closure/shared-contracts';
import {
  effectiveBlockInputSchema,
  listInputSchema,
  promoteScopeInputSchema,
  reflectNowInputSchema,
  restoreSupersededInputSchema,
  retainInputSchema,
  retractInputSchema,
  toggleLockInputSchema,
} from './hindsightMemoryIpcSchemas';
import {
  createDomainActionRegistrar,
  executeDomainAction,
  type DomainActionContext,
} from '../security/domainAction';
import { createMainProcessInternalEvent } from '../security/guardedIpc';
import { notifyUI } from '@closure/shell-core/core/toolNotify';
import { canManageAuthorDualTrackProject } from './dualTrackShellHelpers';
import {
  resolveShowcaseHindsightEffectiveBlockOrEmpty,
  resolveShowcaseHindsightListOrEmpty,
} from './showcaseAuthorialSeed';
import {
  HindsightDualTrackViolationError,
  acquireGlobalHindsightDbForRead,
  acquireProjectHindsightDbForRead,
  compileEffectiveAuthorOpinionsBlock,
  isGlobalHindsightDbOpen,
  mapDomainToMentalModelKeys,
  markMentalModelsDirty,
  openGlobalHindsightDb,
  openProjectHindsightDb,
  promoteScopeAndReflect,
  reflectHindsightMentalModels,
  reflectMentalModelsInDb,
  resolveGlobalHindsightDbPath,
  restoreSupersededHindsightMemory,
  retainHindsightMemory,
  retractHindsightMemory,
  rowToDirective,
  rowToMemoryUnit,
  rowToMentalModel,
  type RestoreSupersededResult,
} from '@closure/storage-engine/runtime/hindsight';

export const HINDSIGHT_IPC_CHANNELS = Object.freeze({
  list: 'craft:hindsight:list',
  retain: 'craft:hindsight:retain',
  retract: 'craft:hindsight:retract',
  promoteScope: 'craft:hindsight:promoteScope',
  toggleLock: 'craft:hindsight:toggleLock',
  restoreSuperseded: 'craft:hindsight:restoreSuperseded',
  reflectNow: 'craft:hindsight:reflectNow',
  effectiveBlock: 'craft:hindsight:effectiveBlock',
} as const);

export interface HindsightTimelineEntry {
  readonly unitId: string;
  readonly supersededBy: string | null;
  readonly canonicalKey: string;
  readonly domain: HindsightDomain;
  readonly scope: 'chapter' | 'project' | 'global';
  readonly ratingScope: HindsightRatingScope;
  readonly status: HindsightMemoryStatus;
  readonly content: string;
  readonly proofCount: number;
  readonly locked: boolean;
  readonly updatedAtMs: number;
}

export interface HindsightListResult {
  readonly sandboxShortCircuited: boolean;
  readonly effectiveAllowAdult: boolean;
  readonly directives: HindsightDirective[];
  readonly activeUnits: HindsightMemoryUnit[];
  readonly supersededUnits: HindsightMemoryUnit[];
  readonly mentalModels: HindsightMentalModel[];
  readonly selfEvolutionLedger: HindsightMemoryUnit[];
  readonly timeline: HindsightTimelineEntry[];
}

export interface HindsightToggleLockResult {
  readonly ok: true;
  readonly unit: HindsightMemoryUnit | null;
  readonly directive: HindsightDirective | null;
  readonly locked: boolean;
  readonly rebuiltModels: HindsightMentalModelKey[];
}

export interface HindsightMemoryIpcDeps {
  readonly globalDbPath?: string;
}

const HINDSIGHT_DIRECT_INTERNAL_EVENT = createMainProcessInternalEvent(
  'hindsight-direct-call',
) as unknown as IpcMainInvokeEvent;

interface HindsightActionSpec<
  TInput extends { projectPath: string; chapterId?: string | null },
  TResult,
> {
  readonly channel: string;
  readonly schema: z.ZodType<TInput>;
  readonly write?: boolean;
  readonly handler: (parsed: TInput, ctx: DomainActionContext) => Promise<TResult> | TResult;
}

function createHindsightExecutor<
  TInput extends { projectPath: string; chapterId?: string | null },
  TResult,
>(
  spec: HindsightActionSpec<TInput, TResult>,
): (rawInput: unknown, event?: IpcMainInvokeEvent) => Promise<TResult> {
  return async (rawInput: unknown, event?: IpcMainInvokeEvent): Promise<TResult> => {
    const parsed = spec.schema.parse(rawInput);
    const effectiveEvent = event ?? HINDSIGHT_DIRECT_INTERNAL_EVENT;
    const out = await executeDomainAction<[TInput], TResult>(
      {
        channel: spec.channel,
        frame: event ? 'main' : 'main-or-internal',
        sandboxWrite: spec.write ? 'write' : 'allow',
        auth: event ? 'project-bound' : 'frame-only',
        pathScope: spec.write ? 'write' : 'read',
        dualTrack: () => ({ targetChapterId: parsed.chapterId ?? undefined }),
        redactDto: true,
        resolveProjectTarget: () => ({ projectPath: parsed.projectPath }),
        handler: (ctx) => spec.handler(parsed, ctx),
      },
      effectiveEvent,
      [parsed],
    );
    if (spec.write) {
      notifyUI({ type: 'hindsight:changed', projectPath: parsed.projectPath });
    }
    return out;
  };
}

function assertRowVisibleUnderTrack(
  projectPath: string,
  allowAdult: boolean,
  ids: { readonly unitId?: string; readonly directiveId?: string },
): void {
  if (allowAdult) return;
  const readHandle = acquireProjectHindsightDbForRead(projectPath);
  if (!readHandle) return;
  try {
    if (ids.unitId) {
      const row = readHandle.db
        .prepare('SELECT rating_scope FROM hs_memory_units WHERE unit_id = ? LIMIT 1')
        .get(ids.unitId) as { rating_scope: HindsightRatingScope } | undefined;
      if (row?.rating_scope === 'adult_only') {
        throw new HindsightDualTrackViolationError(
          'adult_only memories are inaccessible on all-ages projects.',
        );
      }
    }
    if (ids.directiveId) {
      const row = readHandle.db
        .prepare('SELECT rating_scope FROM hs_directives WHERE directive_id = ? LIMIT 1')
        .get(ids.directiveId) as { rating_scope: HindsightRatingScope } | undefined;
      if (row?.rating_scope === 'adult_only') {
        throw new HindsightDualTrackViolationError(
          'adult_only directives are inaccessible on all-ages projects.',
        );
      }
    }
  } finally {
    if (readHandle.owned) readHandle.db.close();
  }
}

export function createHindsightMemoryIpcHandlers(deps: HindsightMemoryIpcDeps = {}) {
  const storeOpts = { globalDbPath: deps.globalDbPath };
  const canAuthorAdult = (projectPath: string, allow: boolean) =>
    canManageAuthorDualTrackProject(projectPath, allow);
  const assertAuthorRow = (
    projectPath: string,
    allow: boolean,
    ids: { readonly unitId?: string; readonly directiveId?: string },
  ) => assertRowVisibleUnderTrack(projectPath, canAuthorAdult(projectPath, allow), ids);

  const list = createHindsightExecutor({
    channel: HINDSIGHT_IPC_CHANNELS.list,
    schema: listInputSchema,
    handler: (parsed, ctx): HindsightListResult => {
      if (ctx.isShowcaseSandbox)
        return resolveShowcaseHindsightListOrEmpty(parsed.projectPath, parsed);
      const allowAdult = canAuthorAdult(parsed.projectPath, ctx.ratingTrack?.allowAdult === true);
      const projectAllowed: readonly HindsightRatingScope[] = allowAdult
        ? ['general', 'adult_only']
        : ['general'];

      const directives: HindsightDirective[] = [];
      const seenDirectiveIds = new Set<string>();
      const activeUnits: HindsightMemoryUnit[] = [];
      const supersededUnits: HindsightMemoryUnit[] = [];
      const seenUnitIds = new Set<string>();
      const mentalModels: HindsightMentalModel[] = [];
      const seenModelKeys = new Set<string>();
      const selfEvolutionLedger: HindsightMemoryUnit[] = [];

      const readBank = (
        db: NonNullable<ReturnType<typeof acquireProjectHindsightDbForRead>>['db'],
        allowedScopes: readonly HindsightRatingScope[],
      ) => {
        const ph = allowedScopes.map(() => '?').join(', ');
        const dirRows = db
          .prepare(
            `SELECT * FROM hs_directives WHERE status = 'active' AND rating_scope IN (${ph}) ORDER BY priority DESC, updated_at_ms DESC`,
          )
          .all(...allowedScopes) as Parameters<typeof rowToDirective>[0][];
        for (const row of dirRows) {
          const d = rowToDirective(row);
          if (parsed.domain && d.domain !== parsed.domain) continue;
          if (!seenDirectiveIds.has(d.directiveId)) {
            seenDirectiveIds.add(d.directiveId);
            directives.push(d);
          }
        }

        const unitRows = db
          .prepare(
            `SELECT * FROM hs_memory_units WHERE status IN ('active', 'superseded') AND rating_scope IN (${ph}) ORDER BY updated_at_ms DESC LIMIT 400`,
          )
          .all(...allowedScopes) as Parameters<typeof rowToMemoryUnit>[0][];
        for (const row of unitRows) {
          const u = rowToMemoryUnit(row);
          if (parsed.domain && u.domain !== parsed.domain) continue;
          if (parsed.status && parsed.status !== 'all' && u.status !== parsed.status) continue;
          if (seenUnitIds.has(u.unitId)) continue;
          seenUnitIds.add(u.unitId);
          if (u.status === 'active') activeUnits.push(u);
          else if (u.status === 'superseded') supersededUnits.push(u);
          if (u.source === 'self_revision_lesson') selfEvolutionLedger.push(u);
        }

        const modelRows = db
          .prepare(
            `SELECT * FROM hs_mental_models WHERE rating_scope IN (${ph}) ORDER BY model_key ASC`,
          )
          .all(...allowedScopes) as Parameters<typeof rowToMentalModel>[0][];
        for (const row of modelRows) {
          const m = rowToMentalModel(row);
          const key = `${m.modelKey}::${m.ratingScope}`;
          if (!seenModelKeys.has(key) && m.markdown.trim().length > 0) {
            seenModelKeys.add(key);
            mentalModels.push(m);
          }
        }
      };

      const projectHandle = acquireProjectHindsightDbForRead(parsed.projectPath);
      if (projectHandle) {
        try {
          readBank(projectHandle.db, projectAllowed);
        } finally {
          if (projectHandle.owned) projectHandle.db.close();
        }
      }
      if (parsed.includeGlobal !== false) {
        const globalHandle = acquireGlobalHindsightDbForRead(deps.globalDbPath);
        if (globalHandle) {
          try {
            readBank(globalHandle.db, ['general']);
          } finally {
            if (globalHandle.owned) globalHandle.db.close();
          }
        }
      }
      selfEvolutionLedger.sort(
        (a, b) => b.proofCount - a.proofCount || b.updatedAtMs - a.updatedAtMs,
      );
      const timeline: HindsightTimelineEntry[] = [...activeUnits, ...supersededUnits]
        .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
        .slice(0, 120)
        .map(
          ({
            unitId,
            supersededBy,
            canonicalKey,
            domain,
            scope,
            ratingScope,
            status,
            content,
            proofCount,
            locked,
            updatedAtMs,
          }) => ({
            unitId,
            supersededBy,
            canonicalKey,
            domain,
            scope,
            ratingScope,
            status,
            content,
            proofCount,
            locked,
            updatedAtMs,
          }),
        );

      return {
        sandboxShortCircuited: false,
        effectiveAllowAdult: allowAdult,
        directives,
        activeUnits,
        supersededUnits,
        mentalModels,
        selfEvolutionLedger,
        timeline,
      };
    },
  });

  const retain = createHindsightExecutor({
    channel: HINDSIGHT_IPC_CHANNELS.retain,
    schema: retainInputSchema,
    write: true,
    handler: (
      parsed,
      ctx,
    ): { ok: true; result: HindsightRetainResult; rebuiltModels: HindsightMentalModelKey[] } => {
      const track = ctx.ratingTrack!;
      const authorAllowAdult = canManageAuthorDualTrackProject(
        parsed.projectPath,
        track.allowAdult,
      );
      const ratingProbeText = parsed.positiveReplacement
        ? `${parsed.content}\n${parsed.positiveReplacement}`
        : parsed.content;
      const wantsAdult =
        parsed.ratingScope === 'adult_only' ||
        detectConservativeRatingScope({ text: ratingProbeText }) === 'adult_only';
      if (!authorAllowAdult && wantsAdult) {
        throw new HindsightDualTrackViolationError(
          'adult_only memories are forbidden on all-ages projects.',
        );
      }
      const effectiveRatingScope: HindsightRatingScope =
        authorAllowAdult &&
        (wantsAdult || (track.ratingScope === 'adult_only' && parsed.ratingScope !== 'general'))
          ? 'adult_only'
          : 'general';
      if (effectiveRatingScope === 'adult_only' && parsed.scope === 'global') {
        throw new HindsightDualTrackViolationError(
          'adult_only memories cannot be stored in the global cross-book bank.',
        );
      }

      const result = retainHindsightMemory(
        parsed.projectPath,
        {
          content: parsed.content,
          positiveReplacement: parsed.positiveReplacement ?? null,
          source: 'author_explicit',
          domain: parsed.domain,
          scope: parsed.scope,
          ratingScope: effectiveRatingScope,
          chapterId: parsed.scope === 'chapter' ? (parsed.chapterId ?? null) : null,
          entityRefs: parsed.entityRefs,
          canonicalKey: parsed.canonicalKey,
          locked: parsed.locked,
          asDirective: parsed.asDirective ?? true,
          allowOverwriteLocked: parsed.allowOverwriteLocked,
        },
        storeOpts,
      );
      const reflected = reflectHindsightMentalModels(
        parsed.projectPath,
        {
          modelKeys: result.markedDirtyModels.length > 0 ? result.markedDirtyModels : undefined,
          ratingScopes: [effectiveRatingScope],
          includeGlobal: parsed.scope === 'global',
        },
        storeOpts,
      );
      return {
        ok: true as const,
        result,
        rebuiltModels: reflected.rebuiltModels.map((m) => m.modelKey),
      };
    },
  });

  const retract = createHindsightExecutor({
    channel: HINDSIGHT_IPC_CHANNELS.retract,
    schema: retractInputSchema,
    write: true,
    handler: (parsed, ctx): { ok: true; result: HindsightRetractResult } => {
      if (!parsed.unitId && !parsed.directiveId)
        throw new Error('hindsight/retract-target-required');
      assertAuthorRow(parsed.projectPath, ctx.allowAdult, {
        unitId: parsed.unitId,
        directiveId: parsed.directiveId,
      });
      if (parsed.restoreSupersededId)
        assertAuthorRow(parsed.projectPath, ctx.allowAdult, {
          unitId: parsed.restoreSupersededId,
        });
      const result = retractHindsightMemory(
        parsed.projectPath,
        {
          unitId: parsed.unitId,
          directiveId: parsed.directiveId,
          reason: parsed.reason,
          recordAntiRelearnTombstone: parsed.recordAntiRelearnTombstone,
          restoreSupersededId: parsed.restoreSupersededId,
        },
        storeOpts,
      );
      return { ok: true as const, result };
    },
  });

  const promoteScope = createHindsightExecutor({
    channel: HINDSIGHT_IPC_CHANNELS.promoteScope,
    schema: promoteScopeInputSchema,
    write: true,
    handler: (parsed, ctx): { ok: true; result: HindsightPromoteScopeResult } => {
      if (parsed.targetScope === 'global')
        assertRowVisibleUnderTrack(parsed.projectPath, false, { unitId: parsed.unitId });
      else assertAuthorRow(parsed.projectPath, ctx.allowAdult, { unitId: parsed.unitId });
      const result = promoteScopeAndReflect(
        parsed.projectPath,
        {
          unitId: parsed.unitId,
          targetScope: parsed.targetScope,
          chapterId: parsed.chapterId ?? null,
        },
        storeOpts,
      );
      return { ok: true as const, result };
    },
  });

  const toggleLock = createHindsightExecutor({
    channel: HINDSIGHT_IPC_CHANNELS.toggleLock,
    schema: toggleLockInputSchema,
    write: true,
    handler: (parsed, ctx): HindsightToggleLockResult => {
      if (!parsed.unitId && !parsed.directiveId)
        throw new Error('hindsight/toggle-lock-target-required');
      assertAuthorRow(parsed.projectPath, ctx.allowAdult, {
        unitId: parsed.unitId,
        directiveId: parsed.directiveId,
      });

      const db = openProjectHindsightDb(parsed.projectPath);
      const lockInt = parsed.locked ? 1 : 0;
      const now = Date.now();
      let unitRow: Parameters<typeof rowToMemoryUnit>[0] | undefined;
      let dirRow: Parameters<typeof rowToDirective>[0] | undefined;
      const dirtyModels = new Set<HindsightMentalModelKey>();
      const dirtyScopes = new Set<HindsightRatingScope>();

      db.transaction(() => {
        if (parsed.unitId) {
          unitRow = db
            .prepare('SELECT * FROM hs_memory_units WHERE unit_id = ?')
            .get(parsed.unitId) as typeof unitRow;
        }
        if (!unitRow && parsed.directiveId) {
          dirRow = db
            .prepare('SELECT * FROM hs_directives WHERE directive_id = ?')
            .get(parsed.directiveId) as typeof dirRow;
          if (dirRow?.unit_id) {
            unitRow = db
              .prepare('SELECT * FROM hs_memory_units WHERE unit_id = ?')
              .get(dirRow.unit_id) as typeof unitRow;
          }
        }
        if (!unitRow && !dirRow) {
          throw new Error(`hindsight/target-not-found:${parsed.unitId ?? parsed.directiveId}`);
        }
        if (unitRow) {
          db.prepare(
            'UPDATE hs_memory_units SET locked = ?, updated_at_ms = ? WHERE unit_id = ?',
          ).run(lockInt, now, unitRow.unit_id);
          db.prepare(
            'UPDATE hs_directives SET locked = ?, updated_at_ms = ? WHERE unit_id = ?',
          ).run(lockInt, now, unitRow.unit_id);
          for (const mk of mapDomainToMentalModelKeys(unitRow.domain, unitRow.source))
            dirtyModels.add(mk);
          dirtyScopes.add(unitRow.rating_scope);
        }
        if (parsed.directiveId) {
          db.prepare(
            'UPDATE hs_directives SET locked = ?, updated_at_ms = ? WHERE directive_id = ?',
          ).run(lockInt, now, parsed.directiveId);
        }
        for (const rs of dirtyScopes) {
          markMentalModelsDirty(db, [...dirtyModels], rs);
        }
      })();

      const rebuiltSet = new Set<HindsightMentalModelKey>();
      if (dirtyModels.size > 0) {
        const reflected = reflectMentalModelsInDb(db, {
          modelKeys: [...dirtyModels],
          ratingScopes: [...dirtyScopes],
          forceRebuild: true,
        });
        for (const m of reflected.rebuiltModels) rebuiltSet.add(m.modelKey);
      }

      // Mirror lock state into existing global DB when applicable (general only)
      const globalPath = resolveGlobalHindsightDbPath(deps.globalDbPath);
      if (
        unitRow &&
        unitRow.rating_scope === 'general' &&
        (isGlobalHindsightDbOpen(deps.globalDbPath) || existsSync(globalPath))
      ) {
        const globalDb = openGlobalHindsightDb(deps.globalDbPath);
        const existsGlobal = globalDb
          .prepare('SELECT unit_id FROM hs_memory_units WHERE unit_id = ?')
          .get(unitRow.unit_id);
        if (existsGlobal) {
          globalDb
            .prepare('UPDATE hs_memory_units SET locked = ?, updated_at_ms = ? WHERE unit_id = ?')
            .run(lockInt, now, unitRow.unit_id);
          globalDb
            .prepare('UPDATE hs_directives SET locked = ?, updated_at_ms = ? WHERE unit_id = ?')
            .run(lockInt, now, unitRow.unit_id);
          markMentalModelsDirty(globalDb, [...dirtyModels], 'general');
          const gRef = reflectMentalModelsInDb(globalDb, {
            modelKeys: [...dirtyModels],
            ratingScopes: ['general'],
            forceRebuild: true,
          });
          for (const m of gRef.rebuiltModels) rebuiltSet.add(m.modelKey);
        }
      }

      const updatedUnitRow = unitRow
        ? (db.prepare('SELECT * FROM hs_memory_units WHERE unit_id = ?').get(unitRow.unit_id) as
            | Parameters<typeof rowToMemoryUnit>[0]
            | undefined)
        : undefined;
      const updatedDirRow = parsed.directiveId
        ? (db
            .prepare('SELECT * FROM hs_directives WHERE directive_id = ?')
            .get(parsed.directiveId) as Parameters<typeof rowToDirective>[0] | undefined)
        : unitRow
          ? (db
              .prepare('SELECT * FROM hs_directives WHERE unit_id = ? LIMIT 1')
              .get(unitRow.unit_id) as Parameters<typeof rowToDirective>[0] | undefined)
          : undefined;

      return {
        ok: true,
        unit: updatedUnitRow ? rowToMemoryUnit(updatedUnitRow) : null,
        directive: updatedDirRow ? rowToDirective(updatedDirRow) : null,
        locked: parsed.locked,
        rebuiltModels: [...rebuiltSet],
      };
    },
  });

  const restoreSuperseded = createHindsightExecutor({
    channel: HINDSIGHT_IPC_CHANNELS.restoreSuperseded,
    schema: restoreSupersededInputSchema,
    write: true,
    handler: (parsed, ctx): { ok: true; result: RestoreSupersededResult } => {
      assertAuthorRow(parsed.projectPath, ctx.allowAdult, { unitId: parsed.unitId });
      return {
        ok: true as const,
        result: restoreSupersededHindsightMemory(parsed.projectPath, parsed.unitId, {
          ...storeOpts,
          allowOverwriteLocked: parsed.allowOverwriteLocked,
        }),
      };
    },
  });

  const reflectNow = createHindsightExecutor({
    channel: HINDSIGHT_IPC_CHANNELS.reflectNow,
    schema: reflectNowInputSchema,
    write: true,
    handler: (parsed, ctx): { ok: true; result: HindsightReflectResult } => ({
      ok: true as const,
      result: reflectHindsightMentalModels(
        parsed.projectPath,
        {
          modelKeys: parsed.modelKeys,
          ratingScopes: canAuthorAdult(parsed.projectPath, ctx.allowAdult)
            ? ['general', 'adult_only']
            : ['general'],
          forceRebuild: parsed.forceRebuild ?? true,
          includeGlobal: parsed.includeGlobal ?? true,
        },
        storeOpts,
      ),
    }),
  });

  const effectiveBlock = createHindsightExecutor({
    channel: HINDSIGHT_IPC_CHANNELS.effectiveBlock,
    schema: effectiveBlockInputSchema,
    handler: (parsed, ctx): Promise<CompiledAuthorOpinionsBlock> =>
      ctx.isShowcaseSandbox
        ? Promise.resolve(resolveShowcaseHindsightEffectiveBlockOrEmpty(parsed.projectPath, parsed))
        : compileEffectiveAuthorOpinionsBlock({
            projectPath: parsed.projectPath,
            query: parsed.query,
            chapterId: parsed.chapterId ?? null,
            presentEntityIds: parsed.presentEntityIds,
            effectiveAllowAdult: ctx.allowAdult,
            maxChars: parsed.maxChars,
            includeGlobal: parsed.includeGlobal ?? true,
            globalDbPath: deps.globalDbPath,
          }),
  });

  return {
    list,
    retain,
    retract,
    promoteScope,
    toggleLock,
    restoreSuperseded,
    reflectNow,
    effectiveBlock,
  };
}

export function registerHindsightMemoryIpc(deps: HindsightMemoryIpcDeps = {}): void {
  const handlers = createHindsightMemoryIpcHandlers(deps);
  const registrar = createDomainActionRegistrar({ frame: 'main', auth: 'frame-only' });
  for (const [key, channel] of Object.entries(HINDSIGHT_IPC_CHANNELS) as Array<
    [keyof typeof HINDSIGHT_IPC_CHANNELS, string]
  >) {
    registrar.action<[unknown], unknown>({
      channel,
      handler: (ctx, input) => handlers[key](input, ctx.event),
    });
  }
}
