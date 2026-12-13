import { z } from 'zod';

/**
 * ToolDefinition.parameters → 工具输入 JSON Schema（draft-07）。
 *
 * 单一桥面合同（2026-10-20 Zod4 迁移，取代 zod-to-json-schema@3 的
 * `zodToJsonSchema(schema, { target: 'jsonSchema7' })` 三处生产调用）：
 * - zod 4 原生 `z.toJSONSchema(target: 'draft-7', io: 'input')`——投影**接受的输入**而非
 *   解析后的输出（2026-10-20 架构修正，根会话复现：缺省 io 按 output 投影，
 *   `.default()` 字段被错误标 `required`，工具面强制要求运行时会补默认值的参数）。
 *   input 侧同时让 `.transform()` 按源类型投影（output 侧直接 throw）；
 *   `unrepresentable` 保持默认 'throw'（schema 面表达不了的类型显式失败，
 *   不静默放宽成 any）。
 * - 顶层 `$schema` 剥除（tools.json / PiNativeToolSpec / provider 工具面消费方不需要）；
 * - 纯 `z.object` 不附 `additionalProperties:false`（保持 v3 桥面行为：模型侧超发键
 *   由运行时 zod strip 容忍，schema 面不做比运行时更严的声明）；`.strict()`/`strictObject`
 *   的 `additionalProperties:false` 与 catchall/passthrough 的原生映射保持不变
 *   （input 模式下 zod 4.6.7 本就不给无 catchall 对象发该键，override 保留作防御）。
 *
 * 消费面（四处同源，禁止第二实现）：provider/ipc-provider.ts（API 工具面）、
 * agent/bridgeExecutor.ts（CLI 桥 tools.json）、runtime/workflow.ts（Pi native tool spec）、
 * test/tool-json-schema.test.ts + builtin-*.test.ts（输入投影/词汇纪律/参数形状断言）。
 */
export function toolInputJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _$schema, ...rest } = z.toJSONSchema(schema, {
    target: 'draft-7',
    io: 'input',
    override: (ctx) => {
      // 纯 z.object（无 catchall）不应携带 additionalProperties:false——v3 桥面合同。
      // input 模式下 zod 4.6.7 原生已不输出该键；此 override 留作 zod 行为漂移的防御。
      // strict/catchall 对象（catchall = z.never / z.any / 具体类型）保持原生映射。
      if (ctx.zodSchema instanceof z.ZodObject && ctx.zodSchema.def.catchall === undefined) {
        delete (ctx.jsonSchema as Record<string, unknown>).additionalProperties;
      }
    },
  }) as Record<string, unknown>;
  return rest;
}
