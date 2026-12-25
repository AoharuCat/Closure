import type { GraphContext } from '@closure/shared-contracts/contracts/character-graph';
import type { CharacterGraphCharacterChoices } from '@closure/shared-contracts/contracts/character-graph-bridge';
import {
  CHARACTER_GRAPH_LIMITS,
  CharacterGraphUnavailable,
  GraphWorkBudget,
  assertGraphContextLocator,
  openCharacterGraphContext,
} from './context';
import type { CharacterGraphNativeHost } from './producer';
import type { GraphActualTimeRead } from './actualTime';
import { getDb } from '@closure/storage-engine/db';

/** Exact current identity controls, requalified under the native selection.
 * Reading never invents/adopts a relationship node or grants fact disclosure.
 */
export async function readCharacterGraphCharacters(
  native: CharacterGraphNativeHost,
  context: GraphContext,
  { signal }: { signal: AbortSignal },
): Promise<CharacterGraphCharacterChoices> {
  const work = new GraphWorkBudget(CHARACTER_GRAPH_LIMITS.maxWork, signal);
  const host = await work.read(() =>
    native.resolveHost(context.projectId, { signal, work, context }),
  );
  const current = await openCharacterGraphContext(context.projectId, context.mode, host, work);
  assertGraphContextLocator(context, current.context);
  let actualTime: GraphActualTimeRead | undefined;
  if (current.scope.context.t.kind === 'actual-ordinal-bound') {
    if (!native.readActualTimes)
      throw new CharacterGraphUnavailable('actual-time-native-publisher-unavailable');
    actualTime = await native.readActualTimes(current, work);
  }
  const cards = new Map<string, (typeof current.cards)[number]>();
  for (const card of current.cards) {
    if (card.type !== 'character') continue;
    work.charge('sourceReads');
    if (cards.has(card.id))
      throw new CharacterGraphUnavailable('character-card-identity-ambiguous');
    cards.set(card.id, card);
  }
  const characters: CharacterGraphCharacterChoices['characters'][number][] = [];
  if (context.mode !== 'authored') {
    // These current identity controls disclose no historical card prose or facts.
    // Historical graph endpoints are real world subjects, not authored node IDs.
    const sql =
      'SELECT id,type FROM closure_world_subject WHERE project_id=? AND source_card_id=? ORDER BY id LIMIT 2';
    for (const card of cards.values()) {
      work.charge('sourceReads');
      if (card.type !== 'character' || card.status === 'deprecated') continue;
      const bindings = [context.projectId, card.id];
      const rows = work.read(() =>
        getDb()
          .prepare(sql)
          .all(...bindings),
      ) as Array<{ id: string; type: string }>;
      current.scope.pinWorldSelection(sql, bindings, rows);
      if (rows.length === 1 && rows[0].type === 'character') {
        characters.push({
          nodeId: rows[0].id,
          card: { id: card.id, name: card.name, type: card.type },
        });
      }
    }
    await current.assertCurrent();
    actualTime?.assertCurrent();
    signal.throwIfAborted();
    return { projectId: context.projectId, characters, unmappedCharacters: [] };
  }
  const seen = new Set<string>();
  const mappedCards = new Set<string>();
  for (const node of current.graph?.nodes ?? []) {
    if (node.type !== 'character') continue;
    work.charge('sourceReads');
    if (seen.has(node.id)) throw new CharacterGraphUnavailable('character-node-identity-ambiguous');
    seen.add(node.id);
    if (mappedCards.has(node.assetCardId))
      throw new CharacterGraphUnavailable('character-card-node-mapping-ambiguous');
    mappedCards.add(node.assetCardId);
    const card = cards.get(node.assetCardId);
    if (node.type !== 'character' || card?.type !== 'character' || card.status === 'deprecated')
      continue;
    characters.push({ nodeId: node.id, card: { id: card.id, name: card.name, type: card.type } });
  }
  const unmappedCharacters: CharacterGraphCharacterChoices['unmappedCharacters'][number][] = [];
  for (const card of cards.values()) {
    work.charge('sourceReads');
    if (
      card.type === 'character' &&
      card.status !== 'deprecated' &&
      card.status !== 'locked' &&
      !card.locked &&
      !mappedCards.has(card.id)
    ) {
      unmappedCharacters.push({ id: card.id, name: card.name, type: card.type });
    }
  }
  await current.assertCurrent();
  signal.throwIfAborted();
  return { projectId: context.projectId, characters, unmappedCharacters };
}
