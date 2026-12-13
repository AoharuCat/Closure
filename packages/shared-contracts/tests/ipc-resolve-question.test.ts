import { describe, expect, it } from 'vitest';
import { resolveQuestionAnswerSchema } from '../src/ipc';

// ─────────────────────────────────────────────────────────────────────────────
// 9.3 强制选择互动（task 09-22-e9-3）：`agent:resolve-question` 提交载荷契约。
// CR 批 A（2026-09-23）单源化：schema 为正式表示（discriminated union），类型由 schema
// 推导——shell handler 样验消费的落点（handler 接线归后续批，本测试先钉契约面）。
// ─────────────────────────────────────────────────────────────────────────────

describe('resolveQuestionAnswerSchema（agent:resolve-question 载荷单源契约）', () => {
  it('candidate 分支：非负整数 index 通过；负数 / 小数 / 缺 index 拒', () => {
    expect(resolveQuestionAnswerSchema.safeParse({ kind: 'candidate', index: 0 }).success).toBe(
      true,
    );
    expect(resolveQuestionAnswerSchema.safeParse({ kind: 'candidate', index: 4 }).success).toBe(
      true,
    );
    expect(resolveQuestionAnswerSchema.safeParse({ kind: 'candidate', index: -1 }).success).toBe(
      false,
    );
    expect(resolveQuestionAnswerSchema.safeParse({ kind: 'candidate', index: 0.5 }).success).toBe(
      false,
    );
    expect(resolveQuestionAnswerSchema.safeParse({ kind: 'candidate' }).success).toBe(false);
    expect(resolveQuestionAnswerSchema.safeParse({ kind: 'candidate', index: '1' }).success).toBe(
      false,
    );
  });

  it('write 分支：非空 text 通过；空串 / 纯空白 / 缺 text 拒（空过被必选语义拦，不产空载荷）', () => {
    expect(resolveQuestionAnswerSchema.safeParse({ kind: 'write', text: '两难合并' }).success).toBe(
      true,
    );
    expect(resolveQuestionAnswerSchema.safeParse({ kind: 'write', text: '' }).success).toBe(false);
    expect(resolveQuestionAnswerSchema.safeParse({ kind: 'write', text: '   ' }).success).toBe(
      false,
    );
    expect(resolveQuestionAnswerSchema.safeParse({ kind: 'write' }).success).toBe(false);
  });

  it('kind 判别：未知 kind / 缺 kind 拒（discriminated union；aborted 不走本通道）', () => {
    expect(resolveQuestionAnswerSchema.safeParse({ kind: 'aborted' }).success).toBe(false);
    expect(resolveQuestionAnswerSchema.safeParse({}).success).toBe(false);
    expect(resolveQuestionAnswerSchema.safeParse(null).success).toBe(false);
  });

  it('candidate 分支的多余字段被剥（zod object 非严格——UI 侧文本漂移防不住进类型，防泄漏多余载荷）', () => {
    const parsed = resolveQuestionAnswerSchema.parse({
      kind: 'candidate',
      index: 1,
      text: '不该在',
    });
    expect(parsed).toEqual({ kind: 'candidate', index: 1 });
  });
});
