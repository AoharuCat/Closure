// NovelAIPromptStudio v1.9.14, commit 2d6b5660d54340ab1c91a29071b7d965bf116989; GPL-3.0-only.
// Bounded pure compiler extraction; provenance and explicit patches: SOURCE.json in the delivery packet.
import crypto from 'node:crypto';

export function fingerprintVibe(value) {
  const payload = Buffer.isBuffer(value) ? value : String(value || '');
  return crypto.createHash('sha256').update(payload).digest('hex');
}
