import { describe, expect, it } from 'vitest';
import {
  createPromptDocument,
  copyPromptDocumentScope,
  editPromptBlockText,
  parsePromptSection,
  promptDocumentProject,
  serializePromptSection,
} from '@closure/novelai-core/promptDocument';

describe('real pinned studio prompt reuse', () => {
  it('preserves mixed Unicode/line separators', () => {
    const raw =
      '\r\n  雨夜的旅人\r\n \t\r\n2::silver hair::, {blue eyes}\n\nA traveler carries a wooden box beside a quiet river.\r';
    const section = parsePromptSection(raw);
    expect(section.blocks.length).toBeGreaterThan(0);
    expect(serializePromptSection(section)).toBe(raw);
  });

  it('edits one block without changing the original or neighboring separators', () => {
    const raw = 'sky\r\n\r\nold light\r\n\r\nstone path';
    const original = parsePromptSection(raw);
    const edited = editPromptBlockText(original, 1, 'warm moonlight');
    const expected = 'sky\r\n\r\nwarm moonlight\r\n\r\nstone path';
    expect(serializePromptSection(original)).toBe(raw);
    expect(serializePromptSection(edited)).toBe(expected);
    expect(edited.blocks[2]?.range.start).toBe(expected.indexOf('stone path'));
  });

  it('keeps positive and negative scopes in the upstream document on round trip', () => {
    const raw = 'sky, wind';
    const document = createPromptDocument({
      metadata: { prompt_raw: raw, negative_prompt: 'blur' },
    });
    expect(copyPromptDocumentScope(document, 'base:undesired')).toBe('blur');
    expect(promptDocumentProject(document).prompt_structure).toMatchObject({
      base_prompt_raw: raw,
      base_undesired_raw: 'blur',
    });
  });
});
