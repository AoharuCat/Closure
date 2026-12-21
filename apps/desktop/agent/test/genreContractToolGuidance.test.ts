import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { buildSessionStateSnapshot } from '../src/runtime/workflow/sessionStateNote';
import { registerBuiltinTools } from '../src/tool/builtin';
import { toolInputJsonSchema } from '../src/tool/jsonSchema';
import { registry } from '../src/tool/registry';
import type { SessionState } from '../src/types';

registerBuiltinTools();

type JsonSchemaNode = {
  type?: string;
  description?: string;
  properties?: Record<string, JsonSchemaNode>;
  items?: JsonSchemaNode;
};

function getCommitmentTypeDescription(schema: JsonSchemaNode): string | undefined {
  return schema.properties?.commitments?.items?.properties?.type?.description;
}

function assertCommitmentTypeGuidance(label: string, description: string | undefined): void {
  expect(description, `${label} commitments[].type description 必须存在`).toBeTruthy();
  const text = description!;
  expect(text, `${label} 应要求与作品语言一致的自然语言类别`).toContain('natural-language');
  expect(text, `${label} 应要求与作品语言一致`).toContain('story language');
  expect(text, `${label} 应提供中文类别示例`).toContain('基调与节奏');
  expect(text, `${label} 应提供中文类别示例`).toContain('结局底线');
  expect(text, `${label} 应提供中文类别示例`).toContain('情感线');
  expect(text, `${label} 应提供中文类别示例`).toContain('爽点兑现');
  expect(text, `${label} 应提供中文类别示例`).toContain('时间线与正史');
  expect(text, `${label} 应提供英文类别示例`).toContain('Pacing & Tone');
  expect(text, `${label} 应提供英文类别示例`).toContain('Ending');
  expect(text, `${label} 应明确禁止英文 snake_case`).toMatch(/never use english snake_case/i);
  expect(text, `${label} 应明确禁止 *_contract 内部键名`).toContain('*_contract');
  expect(text, `${label} 应给出反例 tone_pacing_contract`).toContain('tone_pacing_contract');
}

describe('genre_contract_update & creative_brief_update commitments[].type 引导', () => {
  it('两个工具的 JSON Schema 描述同源对齐，引导自然语言类别并明确禁止 snake_case / *_contract', () => {
    const genreTool = registry.get('genre_contract_update');
    const briefTool = registry.get('creative_brief_update');
    expect(genreTool, 'genre_contract_update 应已注册').toBeDefined();
    expect(briefTool, 'creative_brief_update 应已注册').toBeDefined();

    const genreSchema = toolInputJsonSchema(genreTool!.parameters) as JsonSchemaNode;
    const briefSchema = toolInputJsonSchema(briefTool!.parameters) as JsonSchemaNode;
    const briefUpdatesSchema = briefSchema.properties?.updates;
    expect(briefUpdatesSchema, 'creative_brief_update.updates schema 应存在').toBeDefined();

    const genreTypeDesc = getCommitmentTypeDescription(genreSchema);
    const briefTypeDesc = getCommitmentTypeDescription(briefUpdatesSchema!);

    assertCommitmentTypeGuidance('genre_contract_update', genreTypeDesc);
    assertCommitmentTypeGuidance('creative_brief_update', briefTypeDesc);
    expect(briefTypeDesc, '两个工具的 commitments[].type 描述应保持同源一致').toBe(genreTypeDesc);
  });

  it('零 Schema 破坏性变更：继续兼容老项目非空 type（含历史 tone_pacing_contract），仍拒绝空字符串', () => {
    const genreParse = registry.get('genre_contract_update')!.parameters as z.ZodTypeAny;
    const briefParse = registry.get('creative_brief_update')!.parameters as z.ZodTypeAny;

    const genreOk = genreParse.parse({
      commitments: [
        { type: '基调与节奏', content: '前期悬疑推进，中后期逐步回收' },
        { type: 'tone_pacing_contract', content: '兼容历史项目旧键值' },
      ],
    });
    expect(genreOk.commitments).toHaveLength(2);

    const briefOk = briefParse.parse({
      updates: {
        commitments: [
          { type: 'Pacing & Tone', content: 'Tight mystery pacing with grounded stakes' },
          { type: 'tone_pacing_contract', content: 'Legacy compatibility' },
        ],
      },
    });
    expect(briefOk.updates.commitments).toHaveLength(2);

    expect(() =>
      genreParse.parse({ commitments: [{ type: '', content: '不能为空类别' }] }),
    ).toThrow();
    expect(() =>
      briefParse.parse({ updates: { commitments: [{ type: '', content: '不能为空类别' }] } }),
    ).toThrow();
  });

  it('sessionStateNote Genre 设定/承诺能力段同步强调自然语言类别并禁止英文 snake_case / *_contract', () => {
    const snapshot = buildSessionStateSnapshot({
      session: {} as unknown as SessionState,
    });
    const genreLine = snapshot.split('\n').find((line) => line.startsWith('Genre 设定/承诺能力：'));
    expect(genreLine, '应包含 Genre 设定/承诺能力引导行').toBeDefined();
    expect(genreLine).toContain('自然语言类别');
    expect(genreLine).toContain('基调与节奏');
    expect(genreLine).toContain('结局底线');
    expect(genreLine).toContain('snake_case');
    expect(genreLine).toContain('*_contract');
    expect(genreLine).toContain('tone_pacing_contract');
  });
});
