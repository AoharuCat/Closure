import type { GraphExportPort } from './uiTypes';
import { bindCharacterGraphExport } from '../../shared/api/characterGraph';

type SavePicker = (options: {
  suggestedName: string;
  types: { description: string; accept: Record<string, string[]> }[];
}) => Promise<FileSystemFileHandle>;

/** A download click does not confirm a file write. Offer export only with an actual picker/writable capability. */
export function characterGraphExportPort(): GraphExportPort | undefined {
  const native = bindCharacterGraphExport();
  if (native) return { save: (contents) => native.saveCharacterGraphExport(contents) };
  if (!('showSaveFilePicker' in window) || typeof window.showSaveFilePicker !== 'function') return;
  const pick = window.showSaveFilePicker as SavePicker;
  return {
    async save(contents) {
      let handle: FileSystemFileHandle;
      try {
        handle = await pick.call(window, {
          suggestedName: 'character-relationships.json',
          types: [{ description: 'JSON', accept: { 'application/json': ['.json'] } }],
        });
      } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') return 'cancelled';
        throw error;
      }
      const writable = await handle.createWritable();
      try {
        await writable.write(contents);
      } catch (error) {
        await writable.abort(error);
        throw error;
      }
      await writable.close();
      return 'saved';
    },
  };
}
