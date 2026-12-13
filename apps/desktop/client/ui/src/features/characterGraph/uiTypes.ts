import type { GraphContext, GraphEvidence, GraphLayout } from './domain/types';
import type { AssetCard } from '@closure/shared-contracts';

export interface GraphCharacterChoice {
  /** Host-resolved relationship endpoint; never derived from a name or card id. */
  nodeId: string;
  card: Pick<Extract<AssetCard, { type: 'character' }>, 'id' | 'name' | 'type'>;
}
/** Current-work characters, including endpoints outside the bounded local query. Not a write grant. */
export interface GraphCharacterChoices {
  projectId: string;
  characters: readonly GraphCharacterChoice[];
  unmappedCharacters?: readonly Pick<
    Extract<AssetCard, { type: 'character' }>,
    'id' | 'name' | 'type'
  >[];
}

export type GraphTranslator = (key: string, values?: Record<string, string | number>) => string;
export interface GraphOption {
  value: string;
  label: string;
}
/** Labels/choices are supplied by the host after the same source/POV qualification. */
export interface GraphContextOptions {
  horizons: readonly GraphOption[];
  times: readonly GraphOption[];
  viewpoints: readonly GraphOption[];
}
export interface GraphNavigationPort {
  openEvidence(
    context: GraphContext,
    evidence: GraphEvidence,
    options: { signal: AbortSignal },
  ): Promise<'opened' | 'unavailable' | 'stale'>;
  openCharacter(
    context: GraphContext,
    assetCardId: string,
    options: { signal: AbortSignal },
  ): Promise<'opened' | 'unavailable'>;
}
export interface GraphExportPort {
  save(contents: string): Promise<'saved' | 'cancelled'>;
}
export interface GraphViewPort {
  /** Host keeps layout revision separate from relationship semantic authority. */
  initial?: GraphLayout;
}
