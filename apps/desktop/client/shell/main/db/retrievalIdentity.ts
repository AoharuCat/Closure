import { getDb } from './index';
import OpenCC from 'opencc-js';

export interface RetrievalIdentity {
  entryId: string;
  name: string;
  aliases?: readonly string[];
}

const MAX_RETRIEVAL_WORK = 8192;
const MAX_LEXICAL_VARIANTS = 8;

let lexicalConverters:
  | { simplified: (text: string) => string; traditional: (text: string) => string }
  | undefined;

function getLexicalConverters() {
  lexicalConverters ??= {
    traditional: OpenCC.Converter({ from: 'cn', to: 't' }),
    simplified: OpenCC.Converter({ from: 't', to: 'cn' }),
  };
  return lexicalConverters;
}

function addChineseVariant(variants: Set<string>, query: string): void {
  if (variants.size >= MAX_LEXICAL_VARIANTS || query.length > MAX_RETRIEVAL_WORK) return;
  const converters = getLexicalConverters();
  for (const variant of [converters.traditional(query), converters.simplified(query)]) {
    if (variants.size >= MAX_LEXICAL_VARIANTS) return;
    if (variant.trim() && variant !== query) variants.add(variant);
  }
}

/** Exact stored bridge only; neither names nor aliases establish character authority. */
export function resolveReadCharacterSubject(projectId: string, cardId: string): string | undefined {
  const rows = getDb()
    .prepare(
      'SELECT id FROM closure_world_subject WHERE project_id = ? AND source_card_id = ? ORDER BY id LIMIT 2',
    )
    .all(projectId, cardId) as Array<{ id: string }>;
  return rows.length === 1 ? rows[0].id : undefined;
}

/** Exact registered names only. Longer names occupy a span before shorter ones. */
export function resolveRetrievalNames(query: string, identities: readonly RetrievalIdentity[]) {
  const maxWork = MAX_RETRIEVAL_WORK;
  const unavailable = () => ({
    originalQuery: query,
    variants: [query],
    entryIds: [] as string[],
    ambiguous: [] as string[],
    truncated: true,
    normalization: 'registered-names-only' as const,
  });
  if (query.length > 8192 || identities.length > maxWork) return unavailable();
  const owners = new Map<string, Set<string>>();
  let registrationWork = 0;
  for (const identity of identities) {
    if ((identity.aliases?.length ?? 0) > maxWork) return unavailable();
    for (const name of new Set([identity.name, ...(identity.aliases ?? [])])) {
      if (++registrationWork > maxWork) return unavailable();
      if (!name.trim()) continue;
      const ids = owners.get(name) ?? new Set<string>();
      ids.add(identity.entryId);
      owners.set(name, ids);
    }
  }
  const names = [...owners.keys()].sort((a, b) => b.length - a.length || a.localeCompare(b));
  const occupied: Array<[number, number]> = [];
  const matched = new Set<string>();
  const ambiguous = new Set<string>();
  let examined = 0;
  for (const name of names) {
    if (++examined > maxWork) break;
    let start = query.indexOf(name);
    while (start >= 0) {
      if (++examined > maxWork) break;
      const end = start + name.length;
      if (!occupied.some(([a, b]) => start < b && end > a)) {
        occupied.push([start, end]);
        const ids = owners.get(name)!;
        if (ids.size !== 1) ambiguous.add(name);
        else matched.add([...ids][0]);
      }
      start = query.indexOf(name, end);
    }
    if (examined > maxWork) break;
  }
  const variants = new Set<string>([query]);
  addChineseVariant(variants, query);
  for (const identity of identities) {
    if (!matched.has(identity.entryId)) continue;
    for (const name of [identity.name, ...(identity.aliases ?? [])]) {
      if (owners.get(name)?.size === 1 && variants.size < MAX_LEXICAL_VARIANTS) variants.add(name);
    }
  }
  return {
    originalQuery: query,
    variants: [...variants],
    entryIds: [...matched],
    ambiguous: [...ambiguous],
    truncated: examined > maxWork,
    normalization: 'registered-names-only' as const,
  };
}
