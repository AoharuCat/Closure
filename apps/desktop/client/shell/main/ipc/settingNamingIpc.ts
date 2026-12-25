import { z } from 'zod';
import {
  NAME_CULTURE_FAMILIES,
  generateNameCandidates,
  isAdultOnlyAssetCard,
  type ClosureDesktopApi,
  type NameAuditCardSummary,
  type NameCandidateKind,
} from '@closure/shared-contracts';
import { loadProject } from '@closure/storage-engine/sync/localProjectRepository';
import { resolveProjectEffectiveRatingTrack } from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  createDomainActionRegistrar,
  type DomainActionRegistrar,
  type DomainActionRegistrarDefaults,
} from '../security/domainAction';

const GENERATE_CULTURAL_NAMES_CHANNEL = 'setting:generate-cultural-names' as const;

type GenerateCulturalNamesInput = Parameters<
  ClosureDesktopApi['setting']['generateCulturalNames']
>[0];
type GenerateCulturalNamesResult = Awaited<
  ReturnType<ClosureDesktopApi['setting']['generateCulturalNames']>
>;

const generateCulturalNamesSchema = z
  .object({
    projectPath: z.string().trim().min(1).optional(),
    culture: z.enum(NAME_CULTURE_FAMILIES),
    kind: z.enum(['character', 'title_rank', 'place']).optional(),
    cardType: z.enum(['character', 'location', 'organization', 'place', 'title_rank']).optional(),
    count: z.number().int().min(1).max(24).optional(),
    seed: z.string().trim().max(120).optional(),
    styleTag: z.enum(['neutral', 'noble', 'commoner', 'martial', 'arcane']).optional(),
    extraExistingNames: z.array(z.string().trim().min(1).max(120)).max(200).optional(),
  })
  .strict();

export interface SettingNamingDeps {
  readonly loadProjectDoc?: (projectPath: string) => Record<string, unknown> | null;
  readonly resolveAllowAdult?: (projectPath: string) => boolean;
}

export interface RegisterSettingNamingIpcOptions {
  readonly registrarDefaults?: DomainActionRegistrarDefaults;
  readonly deps?: SettingNamingDeps;
}

export function resolveCulturalNameKind(input: {
  kind?: GenerateCulturalNamesInput['kind'];
  cardType?: GenerateCulturalNamesInput['cardType'];
}): NameCandidateKind {
  if (input.kind) return input.kind;
  switch (input.cardType) {
    case 'location':
    case 'place':
      return 'place';
    case 'organization':
    case 'title_rank':
      return 'title_rank';
    default:
      return 'character';
  }
}

function extractTrackFilteredExisting(
  projectPath: string | undefined,
  allowAdult: boolean,
  loadProjectDoc: (projectPath: string) => Record<string, unknown> | null,
): { existingCards: NameAuditCardSummary[]; existingNames: string[] } {
  if (!projectPath) return { existingCards: [], existingNames: [] };
  let doc: Record<string, unknown> | null = null;
  try {
    doc = loadProjectDoc(projectPath);
  } catch {
    doc = null;
  }
  const rawCards = Array.isArray(doc?.asset_cards) ? doc.asset_cards : [];
  const existingCards: NameAuditCardSummary[] = [];
  const existingNames = new Set<string>();

  for (const item of rawCards) {
    if (!item || typeof item !== 'object') continue;
    // Dual-track conservation: strip adult_only cards on all-ages track so collision
    // avoidance can never side-channel leak adult character names.
    if (!allowAdult && isAdultOnlyAssetCard(item)) continue;

    const card = item as Record<string, unknown>;
    const name = typeof card.name === 'string' ? card.name.trim() : '';
    if (!name) continue;
    existingNames.add(name);

    const aliases: string[] = [];
    const identityAliases = (card.identity as { aliases?: unknown } | undefined)?.aliases;
    const basicsAliases = (card.basics as { aliases?: unknown } | undefined)?.aliases;
    for (const src of [identityAliases, basicsAliases]) {
      if (!Array.isArray(src)) continue;
      for (const alias of src) {
        if (typeof alias === 'string' && alias.trim()) {
          aliases.push(alias.trim());
          existingNames.add(alias.trim());
        }
      }
    }

    if (card.type === 'character') {
      const id = typeof card.id === 'string' && card.id.trim() ? card.id.trim() : name;
      existingCards.push({
        id,
        name,
        ...(aliases.length > 0 ? { aliases } : {}),
      });
    }
  }

  return { existingCards, existingNames: [...existingNames] };
}

export function generateCulturalNamesForProject(
  rawInput: GenerateCulturalNamesInput,
  ctx: { projectPath?: string; allowAdult?: boolean } = {},
  deps: SettingNamingDeps = {},
): GenerateCulturalNamesResult {
  const input = generateCulturalNamesSchema.parse(rawInput);
  const projectPath = ctx.projectPath ?? input.projectPath;
  const effectiveAllowAdult = projectPath
    ? (ctx.allowAdult ??
      (deps.resolveAllowAdult
        ? deps.resolveAllowAdult(projectPath)
        : resolveProjectEffectiveRatingTrack(projectPath).allowAdult))
    : false;

  const loadDoc =
    deps.loadProjectDoc ?? ((dir: string) => loadProject(dir) as Record<string, unknown> | null);
  const { existingCards, existingNames } = extractTrackFilteredExisting(
    projectPath,
    effectiveAllowAdult,
    loadDoc,
  );

  const mergedNames = new Set<string>(existingNames);
  for (const extra of input.extraExistingNames ?? []) {
    const trimmed = extra.trim();
    if (trimmed) mergedNames.add(trimmed);
  }

  const kind = resolveCulturalNameKind({ kind: input.kind, cardType: input.cardType });
  const generated = generateNameCandidates({
    culture: input.culture,
    kind,
    count: input.count ?? 6,
    ...(input.seed ? { seed: input.seed } : {}),
    ...(input.styleTag ? { styleTag: input.styleTag } : {}),
    existingCards,
    existingNames: [...mergedNames],
    strictAudit: true,
  });

  return {
    ...generated,
    auditedAgainstExistingCount: mergedNames.size,
    effectiveAllowAdult,
  };
}

export function registerSettingNamingIpc(
  options: RegisterSettingNamingIpcOptions = {},
): DomainActionRegistrar {
  const registrar = createDomainActionRegistrar({
    frame: 'main',
    auth: 'optional-project-bound',
    redactDto: true,
    ...options.registrarDefaults,
  });

  registrar.action<[GenerateCulturalNamesInput], GenerateCulturalNamesResult>({
    channel: GENERATE_CULTURAL_NAMES_CHANNEL,
    schema: generateCulturalNamesSchema,
    sandboxWrite: 'allow',
    pathScope: (_e, input) =>
      input.projectPath ? { mode: 'read', paths: [input.projectPath] } : 'none',
    dualTrack: (_e, projectPath) => (projectPath ? 'resolve' : false),
    projectLock: false,
    handler: (ctx, input) =>
      generateCulturalNamesForProject(
        input,
        {
          projectPath: ctx.projectPath ?? input.projectPath,
          allowAdult: ctx.projectPath ? ctx.allowAdult : false,
        },
        options.deps,
      ),
  });

  return registrar;
}
