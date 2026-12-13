import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as protocols from '../src/index';

describe('native text cutover package surface', () => {
  it('removes the duplicate HTTP text factory while retaining nontext and CLI entry points', () => {
    for (const name of [
      'generateText',
      'generateTextStream',
      'createProvider',
      'withReasoningContentSurfacing',
    ]) {
      expect(Object.prototype.hasOwnProperty.call(protocols, name), name).toBe(false);
    }
    expect(protocols.generateImage).toBeTypeOf('function');
    expect(protocols.generateEmbeddings).toBeTypeOf('function');
    expect(protocols.generateAntigravityCliText).toBeTypeOf('function');
    expect(protocols.generateAntigravityCliTextStream).toBeTypeOf('function');
    expect(protocols.runAgyBridgeTurn).toBeTypeOf('function');
    expect(protocols.applyThinkingControls).toBeTypeOf('function');
    expect(protocols.classifyGenerationFailure).toBeTypeOf('function');
  });

  it('removes the retired SDK dependencies from this package', () => {
    const manifest = JSON.parse(
      readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'),
    ) as {
      dependencies: Record<string, string>;
    };
    for (const name of ['ai', '@ai-sdk/openai', '@ai-sdk/anthropic', '@ai-sdk/provider']) {
      expect(manifest.dependencies).not.toHaveProperty(name);
    }
    expect(manifest.dependencies).toHaveProperty('@closure/shared-contracts');
    expect(manifest.dependencies).toHaveProperty('undici');
    expect(manifest.dependencies).toHaveProperty('zod');
  });
});
