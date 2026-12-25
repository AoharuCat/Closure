import { nativeImage } from 'electron';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { ordinaryPath, readBounded } from '@closure/media-research/imageStudio/imageStudioFiles';
import { STUDIO_STATE_BYTES, STUDIO_STATE_RELATIVE, StudioError } from '@closure/media-research/imageStudio/store';
import type { CharacterGraphAvatarStudio } from './avatars';
import type { CharacterGraphContext } from './context';

/** The reopened native Graph scope supplies identity and source continuity.
 * No Studio session, write port or renderer binding is created for this read. */
export function bindCharacterGraphAvatarStudio(
  current: CharacterGraphContext,
): CharacterGraphAvatarStudio {
  const statePath = path.resolve(current.host.projectDir, STUDIO_STATE_RELATIVE);
  return {
    novelId: current.scope.context.workId,
    registryId: current.context.projectId,
    assertCurrent() {
      current.work.signal.throwIfAborted();
      current.host.abort.throwIfAborted();
      current.scope.assertSourcesCurrent();
    },
    readState() {
      ordinaryPath(current.host.projectDir, statePath);
      return existsSync(statePath)
        ? readBounded(statePath, STUDIO_STATE_BYTES).toString('utf8')
        : null;
    },
    decodeImage(bytes) {
      // Same Main decoder and byte-format rules as imageStudioIpc's native port.
      const buffer = Buffer.from(bytes);
      const mimeType = buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
        ? 'image/png'
        : buffer[0] === 255 && buffer[1] === 216
          ? 'image/jpeg'
          : buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP'
            ? 'image/webp'
            : null;
      if (!mimeType) throw new StudioError('invalid_input', 'unsupported image bytes');
      const image = nativeImage.createFromBuffer(buffer);
      if (image.isEmpty()) throw new StudioError('invalid_input', 'image decode failed');
      return { mimeType, ...image.getSize() };
    },
  };
}
