/**
 * Wiring macro 2026-10-23 — scene_graph_read/update author plan parameter surface.
 *
 * 守门面（mirror builtin-catalog.test.ts）：
 * - 注册 + JSON schema 转换：新增 authorPlans / planPreview（read）与 planChange（update）后
 *   toolInputJsonSchema 仍可产出 draft-7（provider 兼容——AC「actual tool registry/provider
 *   schema supports additive plan operation」）。planPreview/planChange 刻意 z.unknown()：完整
 *   形态是 preprocess 型 schema，JSON-schema 表达不了；typed 校验留在 shell 侧 plan service
 *   （trust-boundary 模式），agent schema 只透传。planCommit 已按根路由（message227）退役：
 *   schema 不再暴露，shell 侧对显式传入返回 invalid-input 拒绝并指路 planChange。
 * - actions 转可选：plan-only 调用（只带 planChange）不再被 schema 拒绝；
 *   混合调用（actions + planChange）在本层放行、由 shell 侧拒绝而非排序。
 * - 描述说人话双规则（agent-tools.md）：新 description + 参数 describe 全量过黑名单。
 * - classifyTool 不变：scene_graph_read 'read' / scene_graph_update 'diff'。
 */
import { describe, expect, it } from 'vitest';
import { toolInputJsonSchema } from '../src/tool/jsonSchema';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';
import { classifyTool } from '../src/runtime/toolPolicy';

registerBuiltinTools();

/** 递归收集 JSON schema 里的全部 description 字符串（tool description 由调用方单独拼）。 */
function collectDescriptions(node: unknown, out: string[] = []): string[] {
  if (node === null || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) collectDescriptions(item, out);
    return out;
  }
  const record = node as Record<string, unknown>;
  if (typeof record.description === 'string') out.push(record.description);
  for (const value of Object.values(record)) collectDescriptions(value, out);
  return out;
}

const BANNED_VOCAB_PATTERNS: RegExp[] = [
  /产\s*patch/i,
  /落盘/,
  /field_patch/i,
  /PatchReview/i,
  /patch panel/i,
  /\bmirror\b/i,
  /Story\s*8/,
  /文件路径/,
  /行号/,
];
function assertPlainLanguage(where: string, text: string): void {
  for (const pattern of BANNED_VOCAB_PATTERNS)
    expect(text, `${where} 不应含实现词汇（${pattern}）`).not.toMatch(pattern);
}

function schemaObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Expected JSON schema object');
  return value as Record<string, unknown>;
}
function resolveSchema(root: Record<string, unknown>, input: unknown): Record<string, unknown> {
  let node = schemaObject(input);
  const seen = new Set<string>();
  while (typeof node.$ref === 'string') {
    const reference = node.$ref;
    if (!reference.startsWith('#/') || seen.has(reference))
      throw new Error('Expected acyclic local JSON schema reference');
    seen.add(reference);
    let target: unknown = root;
    for (const part of reference.slice(2).split('/')) {
      const key = part.replace(/~1/g, '/').replace(/~0/g, '~');
      target = Array.isArray(target) ? target[Number(key)] : schemaObject(target)[key];
    }
    node = schemaObject(target);
  }
  return node;
}
function schemaFields(root: Record<string, unknown>, input: unknown): Record<string, unknown> {
  const node = resolveSchema(root, input);
  expect(node.type).toBe('object');
  return schemaObject(node.properties);
}
function schemaBranches(
  root: Record<string, unknown>,
  input: unknown,
): Map<string, Record<string, unknown>> {
  const node = resolveSchema(root, input);
  const alternatives = node.oneOf ?? node.anyOf;
  if (!Array.isArray(alternatives)) throw new Error('Expected actual discriminator union branches');
  const branches = new Map<string, Record<string, unknown>>();
  for (const item of alternatives) {
    const branch = resolveSchema(root, item);
    const kind = resolveSchema(root, schemaFields(root, branch).kind);
    const literal = kind.const ?? (Array.isArray(kind.enum) ? kind.enum[0] : undefined);
    if (typeof literal !== 'string' || branches.has(literal))
      throw new Error('Expected a unique literal discriminator');
    branches.set(literal, branch);
  }
  return branches;
}
function requireFields(root: Record<string, unknown>, node: unknown, keys: string[]): void {
  expect(resolveSchema(root, node).required).toEqual(expect.arrayContaining(keys));
}
function assertReference(root: Record<string, unknown>, node: unknown, keys: string[]): void {
  requireFields(root, node, keys);
  const fields = schemaFields(root, node);
  for (const key of keys)
    expect(resolveSchema(root, fields[key])).toMatchObject({
      type: 'string',
      minLength: 1,
      maxLength: 200,
    });
}
function schemaTypes(root: Record<string, unknown>, input: unknown): string[] {
  const node = resolveSchema(root, input);
  const own =
    typeof node.type === 'string'
      ? [node.type]
      : Array.isArray(node.type)
        ? node.type.map(String)
        : [];
  const alternatives = node.anyOf ?? node.oneOf;
  return [
    ...new Set([
      ...own,
      ...(Array.isArray(alternatives)
        ? alternatives.flatMap((item) => schemaTypes(root, item))
        : []),
    ]),
  ].sort();
}

describe('scene_graph_read authorPlans 参数面', () => {
  it('注册 + classifyTool 保持 read', () => {
    expect(registry.get('scene_graph_read')).toBeDefined();
    expect(classifyTool('scene_graph_read')).toBe('read');
  });
  it('authorPlans 布尔可选：缺省不读计划层，非布尔拒收', () => {
    const parse = registry.get('scene_graph_read')!.parameters!;
    expect(parse.parse({})).toEqual({});
    expect(parse.parse({ authorPlans: true })).toEqual({ authorPlans: true });
    expect(parse.parse({ authorPlans: false })).toEqual({ authorPlans: false });
    expect(() => parse.parse({ authorPlans: 'yes' })).toThrow();
  });
  it('planPreview 任意形状透传：预览留在 read 工具（根路由 message227）', () => {
    const parse = registry.get('scene_graph_read')!.parameters!;
    expect(parse.parse({ planPreview: { any: 'shape' } })).toEqual({
      planPreview: { any: 'shape' },
    });
    // authorPlans 与 planPreview 互斥由 shell 侧拒绝，schema 层两者可各自独立出现。
    expect(parse.parse({ authorPlans: true, planPreview: {} })).toEqual({
      authorPlans: true,
      planPreview: {},
    });
  });
  it('JSON schema 暴露 authorPlans/planPreview 且均非必填（provider 兼容）', () => {
    const schema = toolInputJsonSchema(registry.get('scene_graph_read')!.parameters!) as {
      properties?: Record<string, unknown>;
      required?: string[];
    };
    expect(Object.keys(schema.properties ?? {})).toContain('authorPlans');
    expect(Object.keys(schema.properties ?? {})).toContain('planPreview');
    const required = (schema.required ?? []).map(String);
    expect(required).not.toContain('authorPlans');
    expect(required).not.toContain('planPreview');
  });
});

describe('scene_graph_update 计划参数面', () => {
  it('注册 + classifyTool 保持 diff（结构编辑语义不变）', () => {
    expect(registry.get('scene_graph_update')).toBeDefined();
    expect(classifyTool('scene_graph_update')).toBe('diff');
  });
  it('actions 转可选：plan-only 调用通过 schema 层', () => {
    const parse = registry.get('scene_graph_update')!.parameters!;
    expect(parse.parse({})).toEqual({});
    expect(parse.parse({ planChange: { anything: true } })).toEqual({
      planChange: { anything: true },
    });
    // 混合调用在本层放行：拒绝是 shell 侧 plan service 的职责（避免此处悄悄排序两类语义）。
    expect(() => parse.parse({ actions: [], planChange: {} })).not.toThrow();
    expect(parse.parse({ actions: [] })).toEqual({ actions: [] });
  });
  it('planCommit 已退役：schema 剥离不透传，显式传入只能收到 shell 侧 invalid-input 指路', () => {
    const parse = registry.get('scene_graph_update')!.parameters!;
    expect(parse.parse({ planCommit: { any: 'shape' } })).toEqual({}); // zod 默认剥离未知键
  });
  it('JSON schema：actions 非必填，planChange 可见且非必填，planCommit 不再暴露（draft-7 转换不炸）', () => {
    const schema = toolInputJsonSchema(registry.get('scene_graph_update')!.parameters!) as {
      properties?: Record<string, unknown>;
      required?: string[];
    };
    const properties = Object.keys(schema.properties ?? {});
    expect(properties).toEqual(expect.arrayContaining(['actions', 'planChange']));
    expect(properties).not.toContain('planCommit');
    const required = (schema.required ?? []).map(String);
    expect(required).not.toContain('actions');
    expect(required).not.toContain('planChange');
  });
});

describe('scene_graph_read typed timeQuery parameter surface', () => {
  it('preserves typed resolution difference solver and calendar questions through parameter parsing', () => {
    const parse = registry.get('scene_graph_read')!.parameters!;
    const anchor = { anchorId: 'start', revision: '1' };
    const calendar = { calendarId: 'four-suns', revision: '1' };
    const mapping = {
      mappingId: 'explicit',
      revision: '1',
      from: { workId: 'work-a', domainId: 'story', revision: '1' },
      to: { workId: 'work-a', domainId: 'other', revision: '1' },
      scale: { numerator: '2', denominator: '1' },
      offset: { numerator: '0', denominator: '1' },
    };
    const questions = [
      { kind: 'resolve', target: { kind: 'scene', sceneId: 'scene' } },
      { kind: 'resolve', target: { kind: 'plan', planId: 'interval' } },
      { kind: 'resolve', target: { kind: 'plan', planId: 'point' }, projection: 'compact' },
      { kind: 'difference', from: anchor, to: { anchorId: 'end', revision: '1' } },
      { kind: 'difference', from: anchor, to: { anchorId: 'end', revision: '1' }, mappings: [] },
      {
        kind: 'difference',
        from: anchor,
        to: { anchorId: 'other', revision: '1' },
        mappings: [mapping],
      },
      {
        kind: 'endpoint-difference',
        from: { kind: 'scene', sceneId: 'relative-scene' },
        to: { kind: 'plan', planId: 'interval', endpoint: 'end' },
      },
      {
        kind: 'endpoint-difference',
        from: { kind: 'anchor', anchor },
        to: { kind: 'scene', sceneId: 'scene', endpoint: 'at' },
      },
      {
        kind: 'endpoint-difference',
        from: { kind: 'anchor', anchor },
        to: { kind: 'plan', planId: 'other', endpoint: 'at' },
        mappings: [mapping],
      },
      {
        kind: 'solve',
        variables: [{ variableId: 'start', anchor }],
        constraints: [{ constraintId: 'after', from: null, to: 'start', min: '0' }],
        maxWork: 100,
      },
      {
        kind: 'calendar-date',
        calendar,
        date: { year: '0', segmentId: 'dawn', day: 1, subday: '0' },
      },
      { kind: 'calendar-tick', calendar, tick: '0' },
      { kind: 'convert', anchor, target: calendar, mappings: [] },
      { kind: 'actual-world', subjectId: 'hero' },
      { kind: 'character-knowledge', characterSubjectId: 'hero' },
    ];
    for (const query of questions) {
      const request = { authorPlans: true, timeQuery: { workId: 'work-a', query } };
      expect(parse.parse(request)).toEqual(request);
    }
  });
  it('rejects malformed typed time payloads without erasing the new parameter', () => {
    const parse = registry.get('scene_graph_read')!.parameters!;
    expect(() => parse.parse({ authorPlans: true, timeQuery: 'arbitrary text' })).toThrow();
    expect(() =>
      parse.parse({
        authorPlans: true,
        timeQuery: { workId: 'work-a', query: { kind: 'invented' } },
      }),
    ).toThrow();
    expect(() =>
      parse.parse({
        authorPlans: true,
        timeQuery: {
          workId: 'work-a',
          query: { kind: 'calendar-tick', calendar: { calendarId: 'c', revision: '1' }, tick: 1 },
        },
      }),
    ).toThrow();
    expect(() =>
      parse.parse({
        authorPlans: true,
        timeQuery: {
          workId: 'work-a',
          query: { kind: 'resolve', target: { kind: 'scene', sceneId: 's' }, surprise: true },
        },
      }),
    ).toThrow();
    expect(() =>
      parse.parse({
        authorPlans: true,
        timeQuery: {
          workId: 'work-a',
          query: {
            kind: 'resolve',
            target: { kind: 'scene', sceneId: 's' },
            projection: 'automatic',
          },
        },
      }),
    ).toThrow();
    expect(parse.parse({})).toEqual({});
  });
  it('exposes the query union and versioned references in the provider JSON schema', () => {
    const schema = toolInputJsonSchema(registry.get('scene_graph_read')!.parameters!);
    const query = schemaFields(schema, schemaFields(schema, schema).timeQuery);
    expect(schema.required ?? []).not.toContain('timeQuery');
    requireFields(schema, schemaFields(schema, schema).timeQuery, ['workId', 'query']);
    expect(resolveSchema(schema, query.workId)).toMatchObject({
      type: 'string',
      minLength: 1,
      maxLength: 200,
    });
    expect(query).toHaveProperty('expectedSource');
    const branches = schemaBranches(schema, query.query);
    expect([...branches.keys()].sort()).toEqual(
      [
        'resolve',
        'difference',
        'endpoint-difference',
        'solve',
        'calendar-date',
        'calendar-tick',
        'convert',
        'actual-world',
        'character-knowledge',
      ].sort(),
    );
    const required: Record<string, string[]> = {
      resolve: ['target'],
      difference: ['from', 'to'],
      'endpoint-difference': ['from', 'to'],
      solve: ['variables', 'constraints'],
      'calendar-date': ['calendar', 'date'],
      'calendar-tick': ['calendar', 'tick'],
      convert: ['anchor', 'target', 'mappings'],
      'actual-world': ['subjectId'],
      'character-knowledge': ['characterSubjectId'],
    };
    for (const [kind, branch] of branches)
      requireFields(schema, branch, ['kind', ...(required[kind] ?? [])]);
    const resolved = schemaFields(schema, branches.get('resolve'));
    expect(resolveSchema(schema, resolved.projection).enum).toEqual(['full', 'compact']);
    expect(resolveSchema(schema, branches.get('resolve')).required).not.toContain('projection');
    const targets = schemaBranches(schema, resolved.target);
    expect([...targets.keys()].sort()).toEqual(['plan', 'scene']);
    assertReference(schema, targets.get('scene'), ['sceneId']);
    assertReference(schema, targets.get('plan'), ['planId']);
    const difference = schemaFields(schema, branches.get('difference'));
    assertReference(schema, difference.from, ['anchorId', 'revision']);
    assertReference(schema, difference.to, ['anchorId', 'revision']);
    for (const name of ['difference', 'endpoint-difference', 'convert']) {
      const fields = schemaFields(schema, branches.get(name));
      const mappings = resolveSchema(schema, fields.mappings);
      expect(mappings).toMatchObject({ type: 'array', maxItems: 256 });
      if (name !== 'convert')
        expect(resolveSchema(schema, branches.get(name)).required).not.toContain('mappings');
      const mapping = schemaFields(schema, mappings.items);
      requireFields(schema, mappings.items, [
        'mappingId',
        'revision',
        'from',
        'to',
        'scale',
        'offset',
      ]);
      assertReference(schema, mapping.from, ['workId', 'domainId', 'revision']);
      assertReference(schema, mapping.to, ['workId', 'domainId', 'revision']);
      expect(schemaFields(schema, mapping.from)).not.toHaveProperty('projectId');
      for (const rational of [mapping.scale, mapping.offset]) {
        requireFields(schema, rational, ['numerator', 'denominator']);
        const fields = schemaFields(schema, rational);
        expect(resolveSchema(schema, fields.numerator).type).toBe('string');
        expect(resolveSchema(schema, fields.denominator).type).toBe('string');
      }
    }
    const endpoints = schemaFields(schema, branches.get('endpoint-difference'));
    for (const endpoint of [endpoints.from, endpoints.to]) {
      const selections = schemaBranches(schema, endpoint);
      expect([...selections.keys()].sort()).toEqual(['anchor', 'plan', 'scene']);
      assertReference(schema, schemaFields(schema, selections.get('anchor')).anchor, [
        'anchorId',
        'revision',
      ]);
      for (const [kind, id] of [
        ['scene', 'sceneId'],
        ['plan', 'planId'],
      ] as const) {
        assertReference(schema, selections.get(kind), [id]);
        expect(
          resolveSchema(schema, schemaFields(schema, selections.get(kind)).endpoint).enum,
        ).toEqual(['at', 'start', 'end']);
      }
    }
    const solve = schemaFields(schema, branches.get('solve'));
    const variables = resolveSchema(schema, solve.variables);
    expect(variables).toMatchObject({ type: 'array', minItems: 1, maxItems: 64 });
    requireFields(schema, variables.items, ['variableId', 'anchor']);
    assertReference(schema, variables.items, ['variableId']);
    assertReference(schema, schemaFields(schema, variables.items).anchor, ['anchorId', 'revision']);
    const constraints = resolveSchema(schema, solve.constraints);
    expect(constraints).toMatchObject({ type: 'array', maxItems: 256 });
    requireFields(schema, constraints.items, ['constraintId', 'from', 'to']);
    const bounds = schemaFields(schema, constraints.items);
    assertReference(schema, constraints.items, ['constraintId']);
    expect(schemaTypes(schema, bounds.from)).toEqual(['null', 'string']);
    expect(schemaTypes(schema, bounds.to)).toEqual(['null', 'string']);
    expect(resolveSchema(schema, bounds.min).type).toBe('string');
    expect(resolveSchema(schema, bounds.max).type).toBe('string');
    expect(resolveSchema(schema, solve.maxWork)).toMatchObject({
      type: 'integer',
      minimum: 0,
      maximum: 1000000,
    });
    assertReference(schema, schemaFields(schema, branches.get('convert')).anchor, [
      'anchorId',
      'revision',
    ]);
    for (const [kind, key] of [
      ['calendar-date', 'calendar'],
      ['calendar-tick', 'calendar'],
      ['convert', 'target'],
    ] as const) {
      assertReference(schema, schemaFields(schema, branches.get(kind))[key], [
        'calendarId',
        'revision',
      ]);
    }
    expect(
      resolveSchema(schema, schemaFields(schema, branches.get('calendar-tick')).tick),
    ).toMatchObject({ type: 'string', maxLength: 41 });
    const date = schemaFields(schema, schemaFields(schema, branches.get('calendar-date')).date);
    expect(resolveSchema(schema, date.year).type).toBe('string');
    expect(resolveSchema(schema, date.day).type).toBe('integer');
    assertReference(schema, branches.get('actual-world'), ['subjectId']);
    assertReference(schema, branches.get('character-knowledge'), ['characterSubjectId']);
  });
  it('describes effective author endpoints and rejects unknown endpoint selection values', () => {
    const tool = registry.get('scene_graph_read')!;
    const descriptions = collectDescriptions(toolInputJsonSchema(tool.parameters!)).join(' ');
    expect(descriptions).toContain('intervals require explicit start or end');
    expect(descriptions).toContain('never new saved anchors or events');
    expect(descriptions).toContain('projection:compact');
    expect(descriptions).toContain('mapped ticks and quantum must be integral');
    expect(() =>
      tool.parameters!.parse({
        authorPlans: true,
        timeQuery: {
          workId: 'work-a',
          query: {
            kind: 'endpoint-difference',
            from: { kind: 'scene', sceneId: 'scene', endpoint: 'middle' },
            to: { kind: 'anchor', anchor: { anchorId: 'end', revision: '1' } },
          },
        },
      }),
    ).toThrow();
  });
  it('describes explicit author intent precision scope and output-only migration rollback receipts', () => {
    const tool = registry.get('scene_graph_read')!;
    expect(tool.description).toContain('authorPlans:true');
    expect(tool.description).toContain('storyTime is an ordinal');
    expect(tool.description).toContain('committed:false');
    expect(tool.description).toContain('fresh sourceBasis');
    const descriptions = collectDescriptions(toolInputJsonSchema(tool.parameters!));
    expect(
      descriptions.some((text) =>
        text.includes('Unknown and approximate times remain unknown or bounded'),
      ),
    ).toBe(true);
  });
});

describe('描述说人话双规则（新 description + 参数 describe 全量过黑名单）', () => {
  it('两工具 description 非空且零实现词汇', () => {
    for (const id of ['scene_graph_read', 'scene_graph_update'] as const) {
      const tool = registry.get(id)!;
      expect(tool.description?.length, `${id} description 非空`).toBeGreaterThan(0);
      assertPlainLanguage(`${id} description`, tool.description ?? '');
    }
  });
  it('两工具参数 describe（toolInputJsonSchema 展开后）零实现词汇', () => {
    for (const id of ['scene_graph_read', 'scene_graph_update'] as const) {
      const schema = toolInputJsonSchema(registry.get(id)!.parameters!) as Record<string, unknown>;
      const descriptions = collectDescriptions(schema);
      expect(descriptions.length, `${id} 参数应带 describe`).toBeGreaterThan(0);
      for (const d of descriptions) assertPlainLanguage(`${id} 参数 describe`, d);
    }
  });
});
