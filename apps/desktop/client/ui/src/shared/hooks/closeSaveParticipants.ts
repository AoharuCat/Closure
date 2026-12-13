// Finite participants in the existing window-close save path, not extra listeners.
interface CloseSaveParticipant {
  labelKey: string;
  prepare(): Promise<void>;
  discard(): void;
}
const participants = new Map<string, CloseSaveParticipant>();
export function registerCloseSaveParticipant(
  id: string,
  participant: CloseSaveParticipant,
): () => void {
  if (participants.has(id)) throw new Error('duplicate close-save participant');
  participants.set(id, participant);
  return () => {
    if (participants.get(id) === participant) participants.delete(id);
  };
}
export async function prepareCloseSaveParticipants(): Promise<string[]> {
  const snapshot = [...participants.entries()],
    failed = new Set<string>();
  for (const [, participant] of snapshot) {
    try {
      await participant.prepare();
    } catch {
      failed.add(participant.labelKey);
    }
  }
  // Work registered during the flush was never observed by this close attempt.
  for (const [id, participant] of participants) {
    if (!snapshot.some(([oldId, old]) => oldId === id && old === participant))
      failed.add(participant.labelKey);
  }
  return [...failed];
}
/** Only the existing close guard's explicit discard decision calls this. */
export function discardCloseSaveParticipants(): void {
  for (const participant of [...participants.values()]) participant.discard();
}
