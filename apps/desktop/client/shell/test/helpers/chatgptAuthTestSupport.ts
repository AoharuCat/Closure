import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChatGPTActionResult } from '@closure/shared-contracts';

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}

export function snapshot(result: ChatGPTActionResult) {
  if (!result.ok) throw new Error(result.error);
  return result.snapshot;
}

export function createTestAuthDirs(roots: string[]) {
  const testRoot =
    process.env.CHATGPT_TEST_ROOT ||
    path.join(process.env.TEMP || process.env.TMP || os.tmpdir(), 'closure-chatgpt-auth');
  mkdirSync(testRoot, { recursive: true });
  const root = mkdtempSync(path.join(testRoot, 'auth-'));
  roots.push(root);
  const directory = path.join(root, 'chatgpt-auth');
  mkdirSync(directory, { mode: 0o700 });
  return { root, directory };
}

export function createTestAesCodec() {
  const key = randomBytes(32);
  return {
    enabled: true,
    fail: false,
    available() {
      return this.enabled;
    },
    encrypt(plain: string) {
      if (this.fail) throw new Error('secret-error');
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), body]);
    },
    decrypt(bytes: Buffer) {
      const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
      decipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString(
        'utf8',
      );
    },
  };
}
