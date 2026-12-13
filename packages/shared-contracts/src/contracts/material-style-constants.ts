export const STYLE_INPUT_FRAGMENT_MARKER = '[style-input-fragment]';
export const STYLE_INPUT_NOTES_MARKER = '[style-input-notes]';

export type StyleInputMessage = {
  fragment: string;
  notes?: string;
};

function assertNoMarkerLine(text: string, where: string): void {
  const hit = [STYLE_INPUT_FRAGMENT_MARKER, STYLE_INPUT_NOTES_MARKER].find((marker) =>
    text.split('\n').some((line) => line.trim() === marker),
  );
  if (hit !== undefined) {
    throw new Error(`${where} contains the reserved marker line ${hit}`);
  }
}

export function buildStyleInputMessage(fragment: string, notes?: string): string {
  assertNoMarkerLine(fragment, 'fragment');
  const hasNotes = notes !== undefined && notes.length > 0;
  if (hasNotes) assertNoMarkerLine(notes as string, 'notes');
  const base = `${STYLE_INPUT_FRAGMENT_MARKER}\n${fragment}`;
  return hasNotes ? `${base}\n${STYLE_INPUT_NOTES_MARKER}\n${notes}` : base;
}

export function parseStyleInputMessage(content: string): StyleInputMessage | null {
  const head = content.indexOf(STYLE_INPUT_FRAGMENT_MARKER);
  if (head === -1 || (head !== 0 && content[head - 1] !== '\n')) return null;
  const afterMarker = head + STYLE_INPUT_FRAGMENT_MARKER.length;
  if (afterMarker < content.length && content[afterMarker] !== '\n') return null;
  const fragmentStart = afterMarker + 1;
  const notesHead = content.indexOf(`\n${STYLE_INPUT_NOTES_MARKER}`, fragmentStart);
  if (notesHead === -1) {
    return { fragment: content.slice(fragmentStart) };
  }
  const afterNotes = notesHead + 1 + STYLE_INPUT_NOTES_MARKER.length;
  if (afterNotes < content.length && content[afterNotes] !== '\n') {
    return { fragment: content.slice(fragmentStart) };
  }
  const notesStart = afterNotes + 1;
  return {
    fragment: content.slice(fragmentStart, notesHead),
    notes: content.slice(notesStart),
  };
}

export const MATERIAL_NAME_MAX_CHARS = 200;
export const MATERIAL_ONLINE_IMPORT_MAX_BATCH = 20;
export const ONLINE_IMPORT_MAX_TEXT_CHARS = 400_000;

export const MATERIAL_ONLINE_CATEGORIES = [
  'community-wiki',
  'criticism',
  'author-interview',
  'other',
] as const;
export type MaterialOnlineCategory = (typeof MATERIAL_ONLINE_CATEGORIES)[number];

export const MATERIAL_ONLINE_IMPORT_FAILURE_KINDS = [
  'bad-url',
  'fetch-failed',
  'empty-content',
  'oversize',
  'stem-conflict',
  'ingest-failed',
] as const;
export type MaterialOnlineImportFailureKind = (typeof MATERIAL_ONLINE_IMPORT_FAILURE_KINDS)[number];
