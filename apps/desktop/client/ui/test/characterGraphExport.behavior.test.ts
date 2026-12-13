import { afterEach, describe, expect, it, vi } from 'vitest';
import { characterGraphExportPort } from '../src/features/characterGraph/characterGraphExport';
afterEach(() => {
  vi.unstubAllGlobals();
});
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
describe('confirmed graph export adapter', () => {
  it('confirms browser export only after both actual write and close resolve', async () => {
    const write = deferred();
    const close = deferred();
    const writable = {
      write: vi.fn(() => write.promise),
      close: vi.fn(() => close.promise),
      abort: vi.fn(),
    };
    vi.stubGlobal(
      'showSaveFilePicker',
      vi.fn(async () => ({ createWritable: async () => writable })),
    );
    let saved = false;
    const pending = characterGraphExportPort()!
      .save('qualified-json')
      .then((value) => {
        saved = true;
        return value;
      });
    await Promise.resolve();
    await Promise.resolve();
    expect(saved).toBe(false);
    expect(writable.close).not.toHaveBeenCalled();
    write.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(saved).toBe(false);
    close.resolve();
    expect(await pending).toBe('saved');
    expect(writable.write).toHaveBeenCalledWith('qualified-json');
  });
  it('returns cancelled only for user picker AbortError', async () => {
    vi.stubGlobal(
      'showSaveFilePicker',
      vi.fn(async () => {
        throw new DOMException('user-cancel', 'AbortError');
      }),
    );
    expect(await characterGraphExportPort()!.save('qualified-json')).toBe('cancelled');
  });
  it('propagates browser write errors and aborts without claiming saved', async () => {
    const error = new Error('disk-write-failed');
    const abort = vi.fn(async () => {});
    vi.stubGlobal(
      'showSaveFilePicker',
      vi.fn(async () => ({
        createWritable: async () => ({
          write: async () => {
            throw error;
          },
          abort,
        }),
      })),
    );
    await expect(characterGraphExportPort()!.save('qualified-json')).rejects.toBe(error);
    expect(abort).toHaveBeenCalledWith(error);
  });
  it('prefers the native save capability when a browser picker exists and propagates its real result or failure', async () => {
    const showSaveFilePicker = vi.fn();
    vi.stubGlobal('showSaveFilePicker', showSaveFilePicker);
    const saveCharacterGraphExport = vi
      .fn<(contents: string) => Promise<'saved' | 'cancelled'>>()
      .mockResolvedValueOnce('cancelled')
      .mockRejectedValueOnce(new Error('native-write-failed'))
      .mockResolvedValueOnce('saved');
    vi.stubGlobal('closureDesktop', { characterGraph: { saveCharacterGraphExport } });
    const port = characterGraphExportPort()!;
    expect(await port.save('one')).toBe('cancelled');
    await expect(port.save('two')).rejects.toThrow('native-write-failed');
    expect(await port.save('three')).toBe('saved');
    expect(saveCharacterGraphExport.mock.calls.map(([contents]) => contents)).toEqual([
      'one',
      'two',
      'three',
    ]);
    expect(showSaveFilePicker).not.toHaveBeenCalled();
  });
});
