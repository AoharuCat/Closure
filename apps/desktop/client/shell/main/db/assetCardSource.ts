import { z } from 'zod';
import {
  assetCardTypeSchema,
  assetCardStatusSchema,
  collectCardSecretFieldPaths,
  resolveCardVisibility,
  sameSourceIdentity,
  sameSourceRevision,
  stripCardSecretFields,
  type CardSchemaSpec,
  type Json,
  type RatingScope,
} from '@closure/shared-contracts';
import { canonicalJsonHash, canonicalJsonString } from '@closure/shell-core/core/storeRuntimeCore';
import { readNativeChapterProjectDocumentWithShaReadonly } from '@closure/storage-engine/fs/nativeProjectDocument';
import { observeNativeChapterCreativeSource } from '@closure/shell-core/core/creativeFieldBaseline';
import { observeSourceLive } from '../fs/sourceObserver';

import {
  ASSET_CARD_TEXT_RECIPE,
  resolveAssetCardRatingScope,
  stripAdultOnlyFieldsForPublicIndex,
} from '@closure/storage-engine/db/assetCardRepresentation';
export {
  ASSET_CARD_TEXT_RECIPE,
  ASSET_CARD_COORDINATES,
  ASSET_CARD_REPRESENTATION_KIND,
  type AssetCardRepresentation,
} from '@closure/storage-engine/db/assetCardRepresentation';
const headerSchema = z.object({
  id: z.string().min(1),
  type: assetCardTypeSchema,
  name: z.string(),
  status: assetCardStatusSchema.optional(),
});
export interface CanonicalAssetCard {
  id: string;
  type: z.infer<typeof assetCardTypeSchema>;
  name: string;
  status: z.infer<typeof assetCardStatusSchema>;
  /** P1-6：设定卡可见性（`'known'` | `'hidden'` | `'secret'` | `'author_only'` | `'foreshadow'` 等）。 */
  visibility: string;
  /** P0-2：设定卡物理分级轨道（`'general'` | `'adult_only'`，含 `adultOnly` 分类卡）。 */
  ratingScope: RatingScope;
  /** P1-6：该卡包含的作者秘密字段路径（如 `secrets` / `personality.innerTruth` / `ideology.hiddenFace`）。 */
  secretFields: string[];
  original: Json;
  /** 磁盘/索引对齐用规范 JSON 文本（与 `source.text.slice(start, end)` 一致）。 */
  body: string;
  /** P1-6 / P0-2：供向量检索与非全知读者消费的脱敏正文；`visibility !== 'known'` 时为空串，全龄卡同步剥离 `adultOnly` 字段。 */
  publicBody: string;
  start: number;
  end: number;
  hash: string;
}

/** 从卡原始对象生成脱敏公开 JSON；`visibility !== 'known'` 时返回 null。 */
export function stripAssetCardSecrets(raw: unknown): Json | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (resolveCardVisibility(raw) !== 'known') return null;
  return stripCardSecretFields(raw as Record<string, unknown>) as Json;
}

/** 对 `closure_entry.body_text` 按 `visibility` 脱敏（供检索投影/查询端复用）。 */
export function stripAssetCardSecretsFromJsonText(
  bodyText: string,
  visibility?: string | null,
): string | null {
  if (visibility && visibility !== 'known') return null;
  if (!bodyText || !bodyText.trimStart().startsWith('{')) return bodyText;
  try {
    const parsed = JSON.parse(bodyText) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return bodyText;
    if (resolveCardVisibility(parsed) !== 'known') return null;
    if (collectCardSecretFieldPaths(parsed).length === 0) return bodyText;
    return canonicalAssetCardBody(stripCardSecretFields(parsed as Record<string, unknown>) as Json);
  } catch {
    return bodyText;
  }
}

/** Preserve every original JSON field, including migrated/custom fields. The
 * text is a canonical structured representation, never a YAML byte/line span. */
export function canonicalAssetCardBody(card: unknown): string {
  const original = z.json().parse(card);
  headerSchema.parse(original);
  return canonicalJsonString(original);
}
export function materializeAssetCardSource(
  value: unknown,
  cardSchema?: CardSchemaSpec | null,
): { text: string; cards: CanonicalAssetCard[] } {
  if (value === undefined) return { text: canonicalJsonString(null), cards: [] };
  const originals = z.array(z.json()).parse(value);
  const ids = new Set<string>();
  let offset = 1; // opening array bracket; JS string offsets are UTF-16 units.
  const cards = originals.map((original) => {
    const header = headerSchema.parse(original);
    if (ids.has(header.id)) throw new Error('asset-card-source/duplicate-card-id');
    ids.add(header.id);
    const body = canonicalJsonString(original),
      start = offset,
      end = start + body.length;
    offset = end + 1; // comma (or the closing bracket for the final card).
    const status = header.status ?? 'draft';
    const visibility = resolveCardVisibility(original);
    const ratingScope = resolveAssetCardRatingScope(original, cardSchema);
    const secretFields = collectCardSecretFieldPaths(original);
    let publicBody = '';
    if (visibility === 'known') {
      const secretStripped = stripCardSecretFields(
        original as Record<string, unknown>,
        cardSchema,
      ) as Record<string, unknown>;
      const railSafe =
        ratingScope === 'adult_only'
          ? secretStripped
          : stripAdultOnlyFieldsForPublicIndex(secretStripped, cardSchema);
      publicBody = canonicalAssetCardBody(railSafe as Json);
    }
    return {
      ...header,
      status,
      visibility,
      ratingScope,
      secretFields,
      original,
      body,
      publicBody,
      start,
      end,
      hash: canonicalJsonHash({
        recipe: ASSET_CARD_TEXT_RECIPE,
        body,
        start,
        end,
        type: header.type,
        status,
        ratingScope,
        publicBody,
      }),
    };
  });
  return { text: canonicalJsonString(originals), cards };
}

/** Read the same raw field that the existing creative-field observer hashes.
 * A loadProject/default-filled copy must not replace the observed original. */
export function readAssetCardSource(
  projectPath: string,
  projectId: string,
  cardSchema?: CardSchemaSpec | null,
) {
  const { doc } = readNativeChapterProjectDocumentWithShaReadonly(projectPath);
  const workId = (doc.meta as { id?: unknown } | undefined)?.id;
  if (typeof workId !== 'string' || !workId) throw new Error('asset-card-source/work-unavailable');
  const observed = observeSourceLive(projectPath, {
    work: { namespace: 'project', registryId: projectId, workId },
    domain: 'creative-field',
    sourceId: 'asset_cards',
  });
  if (!observed.ok) throw new Error('asset-card-source/source-unavailable');
  const ref = observed.observation.ref;
  const baseline = observeNativeChapterCreativeSource(doc, 'asset_cards');
  if (
    ref.clock !== 'creative-field-version' ||
    ref.revision !== `${baseline.fieldVersion}:${baseline.valueSha256}`
  ) {
    throw new Error('asset-card-source/source-changed');
  }
  const materialized = materializeAssetCardSource(doc.asset_cards, cardSchema);
  const assertCurrent = () => {
    const live = observeSourceLive(projectPath, ref);
    if (
      !live.ok ||
      !sameSourceIdentity(ref, live.observation.ref) ||
      !sameSourceRevision(ref, live.observation.ref)
    ) {
      throw new Error('asset-card-source/source-changed');
    }
  };
  assertCurrent();
  return {
    projectId,
    workId,
    ref,
    ...materialized,
    byId: new Map(materialized.cards.map((card) => [card.id, card])),
    assertCurrent,
  };
}
export type AssetCardSource = ReturnType<typeof readAssetCardSource>;

/** NULL hash is a truthful FTS-only publication, not proof of dense readiness.
 * Exact canonical text and stored coordinates are required in either case. */
export function assetCardIndexMatches(
  row: {
    entry_id: string;
    entry_type: string;
    name: string;
    status: string | null;
    visibility?: string | null;
    rating_scope?: string | null;
    body_text: string;
    content_hash: string | null;
    char_start: number | null;
    char_end: number | null;
  },
  card: CanonicalAssetCard,
): boolean {
  return (
    row.entry_id === card.id &&
    row.entry_type === card.type &&
    row.name === card.name &&
    row.status === card.status &&
    (row.visibility === undefined ||
      row.visibility === null ||
      row.visibility === card.visibility) &&
    (row.rating_scope === undefined ||
      row.rating_scope === null ||
      row.rating_scope === card.ratingScope) &&
    row.body_text === card.body &&
    row.char_start === card.start &&
    row.char_end === card.end &&
    (row.content_hash === null || row.content_hash === card.hash)
  );
}
