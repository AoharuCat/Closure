import { z } from 'zod';
import { POST_WRITE_DEPTH_AXES } from './creativePreferencesConstants';

export {
  POST_WRITE_DEPTH_AXES,
  extractProjectPostWriteDepth,
  type PostWriteDepthAxis,
} from './creativePreferencesConstants';

/** 大纲细度轴：skeleton=骨架 / volume=分卷 / chapter=逐章。 */
export const outlineDepthAxisSchema = z.enum(['skeleton', 'volume', 'chapter']);
export type OutlineDepthAxis = z.infer<typeof outlineDepthAxisSchema>;

/** 弧线时序轴：upfront=写前列 / as_you_go=边写边列。 */
export const arcTimingAxisSchema = z.enum(['upfront', 'as_you_go']);
export type ArcTimingAxis = z.infer<typeof arcTimingAxisSchema>;

/** 世界深度轴：shell=空壳后填 / upfront=先铺。 */
export const worldDepthAxisSchema = z.enum(['shell', 'upfront']);
export type WorldDepthAxis = z.infer<typeof worldDepthAxisSchema>;

/** 人物深度轴：framework=框架 / full=全填。 */
export const characterDepthAxisSchema = z.enum(['framework', 'full']);
export type CharacterDepthAxis = z.infer<typeof characterDepthAxisSchema>;

/** 写后同步深度轴（仅两档）：full=全量五轴硬锁定 / adaptive=智能分档（默认全量，低变动短章可走 compact_budgeted）。 */
export const postWriteDepthAxisSchema = z.enum(POST_WRITE_DEPTH_AXES);

/** 创作深度偏好（五轴全 optional，absent=未问=标准档）+ 自由备注（长度上限 4000）。 */
export const creativePreferencesSchema = z.object({
  outline_depth: outlineDepthAxisSchema.optional(),
  arc_timing: arcTimingAxisSchema.optional(),
  world_depth: worldDepthAxisSchema.optional(),
  character_depth: characterDepthAxisSchema.optional(),
  post_write_depth: postWriteDepthAxisSchema.optional(),
  /** 世界模拟系统自主度档位（additive optional；缺失按静默兼容规则解析）。 */
  worldSimAutonomyMode: z
    .enum(['passive_ledger', 'undercurrent_auto', 'sandbox_emergent'])
    .optional(),
  /** Craft Hub 常驻钉选的手艺指南 ID 列表（最多 12 条）。 */
  pinnedCraftGuideIds: z.array(z.string().min(1)).max(12).optional(),
  /** Project-level "only local models" switch. ABSENT = off; stored only in project.yaml. */
  localModelOnly: z.boolean().optional(),
  note: z.string().max(4000).optional(),
});
export type CreativePreferences = z.infer<typeof creativePreferencesSchema>;
