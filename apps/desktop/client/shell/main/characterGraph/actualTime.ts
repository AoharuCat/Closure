import {
  AcceptedPatchTimeUnavailable,
  readAcceptedPatchTimes,
} from '../narrativeTime/acceptedPatchTimes';
import { CharacterGraphUnavailable, type GraphWorkBudget } from './context';
import type { NarrativeReadScope } from '../db/narrativeReadQualification';
import type { AcceptedPublicationReader } from '../narrativeTime/acceptedPatchTimes';

export type {
  AcceptedPublicationReader as GraphAcceptedPublicationReader,
  ActualTimeWitness as GraphActualTimeWitness,
  ActualPatchTime as GraphActualPatchTime,
  ActualTimeRead as GraphActualTimeRead,
} from '../narrativeTime/acceptedPatchTimes';

/** Preserve the existing Graph error protocol while sharing the read-only proof. */
export async function readGraphActualPatchTimes(input: {
  scope: NarrativeReadScope;
  work: GraphWorkBudget;
  readAcceptedPublication: AcceptedPublicationReader;
  assertOriginal(): Promise<void>;
}) {
  try {
    return await readAcceptedPatchTimes(input);
  } catch (error) {
    if (!(error instanceof AcceptedPatchTimeUnavailable)) throw error;
    if (error.reason === 'native-final-guard-missing')
      throw new Error('character-graph:actual-time-native-final-guard-missing', { cause: error });
    throw new CharacterGraphUnavailable(error.reason);
  }
}
