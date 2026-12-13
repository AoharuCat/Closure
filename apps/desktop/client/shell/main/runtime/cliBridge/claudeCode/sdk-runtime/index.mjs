export * from '@anthropic-ai/claude-agent-sdk';
export { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import path from 'node:path';
/** Our facade's launch artifacts, not a vendor-private protocol or version allowlist. */
export function closureSdkArtifacts() {
  const facade = fileURLToPath(import.meta.url);
  // Use the same ESM export conditions as the imports above, not the CJS branch.
  const sdk = fileURLToPath(import.meta.resolve('@anthropic-ai/claude-agent-sdk'));
  // Public entry points may move below dist/ without changing their contract.
  let directory = path.dirname(sdk),
    metadata;
  for (let depth = 0; depth < 12; depth++) {
    const candidate = path.join(directory, 'package.json');
    try {
      if (JSON.parse(readFileSync(candidate, 'utf8')).name === '@anthropic-ai/claude-agent-sdk') {
        metadata = candidate;
        break;
      }
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
    }
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  if (!metadata) throw new Error('claude-cli-compatibility-sdk-contract');
  return [
    facade,
    sdk,
    metadata,
    fileURLToPath(import.meta.resolve('@modelcontextprotocol/sdk/types.js')),
  ];
}
