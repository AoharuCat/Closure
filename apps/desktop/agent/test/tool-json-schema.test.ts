import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { toolInputJsonSchema } from '../src/tool/jsonSchema';

/**
 * toolInputJsonSchema 输入投影合同（2026-10-20 架构修正回归）。
 *
 * 根会话复现（research/tool-schema-input-findings-20261020.json）：缺省 io 按
 * **解析后输出**投影，`.default()` 字段被标 `required`，provider/CLI 桥/Pi 三个
 * 工具面强制要求运行时会补默认值的参数。修正 = `io: 'input'` 投影**接受的输入**。
 * 约束不静默丢弃：strict/catchall 映射保持、表达不了的类型（z.date()）显式 throw。
 */

describe('toolInputJsonSchema — input projection (io: "input")', () => {
  it('defaulted 字段不进 required（运行时补默认值），default 元数据保留', () => {
    const schema = z.object({ value: z.string().default('fallback') });
    const out = toolInputJsonSchema(schema) as {
      required?: string[];
      properties: Record<string, unknown>;
    };
    // 根复现的失败形态：required: ['value']。
    expect(out.required).toBeUndefined();
    expect(out.properties.value).toMatchObject({ type: 'string', default: 'fallback' });
  });

  it('optional 与必填字段各归其位', () => {
    const out = toolInputJsonSchema(z.object({ a: z.string().optional(), b: z.string() })) as {
      required?: string[];
    };
    expect(out.required).toEqual(['b']);
  });

  it('transform 字段按输入侧源类型投影，不再抛错', () => {
    // output 侧投影会 throw（Transforms cannot be represented）；input 侧合法。
    const out = toolInputJsonSchema(z.object({ n: z.string().transform((s) => s.length) })) as {
      properties: { n: unknown };
      required?: string[];
    };
    expect(out.properties.n).toEqual({ type: 'string' });
    expect(out.required).toEqual(['n']);
  });

  it('顶层 $schema 剥除', () => {
    const out = toolInputJsonSchema(z.object({ a: z.string() }));
    expect(out.$schema).toBeUndefined();
    expect(Object.keys(out)).toContain('type');
  });

  it('纯 z.object 不附 additionalProperties:false（模型超发键由运行时 strip 容忍）', () => {
    const out = toolInputJsonSchema(z.object({ a: z.string() })) as Record<string, unknown>;
    expect('additionalProperties' in out).toBe(false);
  });

  it('strictObject / .strict() 保持 additionalProperties:false', () => {
    const strictObj = toolInputJsonSchema(z.strictObject({ a: z.string() })) as Record<
      string,
      unknown
    >;
    const strictMethod = toolInputJsonSchema(z.object({ a: z.string() }).strict()) as Record<
      string,
      unknown
    >;
    expect(strictObj.additionalProperties).toBe(false);
    expect(strictMethod.additionalProperties).toBe(false);
  });

  it('catchall(any) passthrough → additionalProperties:{}；catchall(never) → false', () => {
    const anyPass = toolInputJsonSchema(z.object({ a: z.string() }).catchall(z.any())) as Record<
      string,
      unknown
    >;
    const never = toolInputJsonSchema(z.object({ a: z.string() }).catchall(z.never())) as Record<
      string,
      unknown
    >;
    expect(anyPass.additionalProperties).toEqual({});
    expect(never.additionalProperties).toBe(false);
  });

  it('表达不了的类型（z.date()）显式抛错，不静默放宽成 any', () => {
    expect(() => toolInputJsonSchema(z.object({ d: z.date() }))).toThrow();
  });
});

describe('toolInputJsonSchema — 单转换器纪律（provider/CLI/Pi 同源）', () => {
  const testDir = dirname(fileURLToPath(import.meta.url));
  const consumers = [
    '../src/provider/ipc-provider.ts',
    '../src/agent/bridgeExecutor.ts',
    '../src/runtime/workflow.ts',
  ] as const;

  it.each(consumers)('%s 消费 toolInputJsonSchema，不私调 z.toJSONSchema', (rel) => {
    const src = readFileSync(resolve(testDir, rel), 'utf8');
    expect(src).toContain("from '../tool/jsonSchema'");
    expect(src).not.toMatch(/\bz\.toJSONSchema\s*\(/);
  });

  // CR 复审 2026-10-21：旧守门只锁 3 个硬编码消费文件，全仓唯一性仅靠人工核对
  // （测试纪律「grep 守门 + 指纹断言」既有模式）。扩为全仓 src 扫描：z.toJSONSchema(
  // 直调只允许出现在唯一桥 jsonSchema.ts，其余 src 一处不许出现。
  it('全仓 src 无第二处 z.toJSONSchema 直调（唯一桥 = agent/src/tool/jsonSchema.ts）', () => {
    const repoRoot = resolve(testDir, '..', '..', '..', '..');
    const roots = [
      'apps/desktop/agent/src',
      'apps/desktop/client/shell/main',
      'apps/desktop/client/ui/src',
      'packages/model-protocols/src',
      'packages/shared-contracts/src',
      'packages/story-sync/src',
    ];
    const offenders: string[] = [];
    const visit = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = resolve(dir, entry.name);
        if (entry.isDirectory()) visit(full);
        else if (
          entry.isFile() &&
          /\.ts$/.test(entry.name) &&
          /\bz\.toJSONSchema\s*\(/.test(readFileSync(full, 'utf8'))
        ) {
          offenders.push(relative(repoRoot, full).split('\\').join('/'));
        }
      }
    };
    for (const root of roots) {
      const abs = resolve(repoRoot, root);
      if (existsSync(abs)) visit(abs);
    }
    expect(offenders).toEqual(['apps/desktop/agent/src/tool/jsonSchema.ts']);
  });
});
