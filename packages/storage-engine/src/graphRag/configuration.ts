import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { SdkNwmSettingsCommand, SdkNwmSettingsErrorCode } from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';

export class SdkNwmApplicationError extends Error {
  constructor(readonly code: SdkNwmSettingsErrorCode) {
    super(`sdk-nwm/${code}`);
    this.name = 'SdkNwmApplicationError';
  }
}

const storedV2Schema = z.strictObject({
  schemaVersion: z.literal(2),
  enabled: z.boolean(),
});

type StoredV2 = z.infer<typeof storedV2Schema>;
export type SdkNwmConfigurationSnapshot = StoredV2 & { revision: string };

const DEFAULT_SNAPSHOT: SdkNwmConfigurationSnapshot = Object.freeze({
  schemaVersion: 2,
  revision: 'default-enabled',
  enabled: true,
});

function isLegacyV1Record(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  if ('schemaVersion' in rec && rec.schemaVersion !== 1) return false;
  return (
    rec.schemaVersion === 1 ||
    rec.version === 1 ||
    'pythonExecutable' in rec ||
    'database' in rec ||
    'configuration' in rec ||
    'passwordCipher' in rec
  );
}

/**
 * Atomic v2 sidecar for the built-in embedded SQLite story-world graph engine.
 * - Absent file or legacy v1 Python/FalkorDB configuration smoothly migrates to `{ schemaVersion: 2, enabled: true }`.
 * - Corrupt JSON is never overwritten and throws `configuration-invalid`.
 * - Only an explicit v2 `set-enabled: false` turns the engine off.
 */
export class SdkNwmConfiguration {
  constructor(
    private readonly file: string,
    _legacyCodec?: unknown,
  ) {}

  read(): SdkNwmConfigurationSnapshot {
    let bytes: Buffer;
    try {
      bytes = readFileSync(this.file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { ...DEFAULT_SNAPSHOT };
      }
      throw new SdkNwmApplicationError('configuration-io');
    }

    let rawParsed: unknown;
    try {
      rawParsed = JSON.parse(bytes.toString('utf8'));
    } catch {
      throw new SdkNwmApplicationError('configuration-invalid');
    }

    const v2 = storedV2Schema.safeParse(rawParsed);
    if (v2.success) {
      return {
        ...v2.data,
        revision: createHash('sha256').update(bytes).digest('hex'),
      };
    }

    if (isLegacyV1Record(rawParsed)) {
      const migrated: StoredV2 = { schemaVersion: 2, enabled: true };
      const migratedText = `${JSON.stringify(migrated, null, 2)}\n`;
      try {
        mkdirSync(path.dirname(this.file), { recursive: true });
        atomicWriteFileSync(this.file, migratedText, 'utf8');
        const written = readFileSync(this.file);
        return {
          ...migrated,
          revision: createHash('sha256').update(written).digest('hex'),
        };
      } catch {
        // Even if the filesystem cannot persist during a read, honor default-enabled in memory.
        return {
          ...migrated,
          revision: createHash('sha256').update(Buffer.from(migratedText, 'utf8')).digest('hex'),
        };
      }
    }

    throw new SdkNwmApplicationError('configuration-invalid');
  }

  view(snapshot = this.read()): {
    schemaVersion: 2;
    revision: string;
    enabled: boolean;
  } {
    return {
      schemaVersion: 2,
      revision: snapshot.revision,
      enabled: snapshot.enabled,
    };
  }

  prepare(command: Extract<SdkNwmSettingsCommand, { action: 'set-enabled' }>): {
    commit(): SdkNwmConfigurationSnapshot;
  } {
    const current = this.read();
    if (current.revision !== command.expectedRevision) {
      throw new SdkNwmApplicationError('configuration-changed');
    }
    const next: StoredV2 = {
      schemaVersion: 2,
      enabled: command.enabled,
    };
    const text = `${JSON.stringify(storedV2Schema.parse(next), null, 2)}\n`;
    return {
      commit: () => {
        if (this.read().revision !== current.revision) {
          throw new SdkNwmApplicationError('configuration-changed');
        }
        try {
          mkdirSync(path.dirname(this.file), { recursive: true });
          atomicWriteFileSync(this.file, text, 'utf8');
        } catch {
          throw new SdkNwmApplicationError('configuration-io');
        }
        return this.read();
      },
    };
  }
}
