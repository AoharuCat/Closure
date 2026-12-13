import { z } from 'zod';
import { collectionNames, isId } from '@closure/shared-contracts/atlas';
import { remoteToolProxy } from './remote';

const id = z.string().refine(isId, 'Use an existing map identity.');
/** Model operands select space; the host supplies project, H/T and viewpoint. */
export const atlasAgentViewSchema = z
  .object({
    mapId: id.optional(),
    domainId: id.optional(),
    floorId: id.optional(),
    objectIds: z.array(id).max(500).optional(),
    includePlans: z.boolean().optional(),
    includeCandidates: z.boolean().optional(),
  })
  .strict();
const page = {
  limit: z
    .number()
    .int()
    .min(1)
    .max(500)
    .optional()
    .describe('每页数量；有 nextCursor 时继续读取，不能把一页当全部。'),
  cursor: z
    .string()
    .max(262_144)
    .optional()
    .describe('上次返回的 nextCursor；地图版本或阅读范围改变后重新从第一页读取。'),
};
const view = atlasAgentViewSchema
  .optional()
  .describe('按图册、域、楼层或对象收窄。章序、故事切点和人物视角由当前已确定的阅读范围提供。');

export const atlasAgentReadSchemas = {
  atlas_capabilities: z.object({ view, ...page }).strict(),
  atlas_read: z.object({ collection: z.enum(collectionNames), view, ...page }).strict(),
  atlas_scene_readback: z.object({ view, ...page }).strict(),
  atlas_route: z
    .object({
      view,
      input: z
        .object({
          fromObjectId: id,
          toObjectId: id,
          metric: z.enum(['hops', 'distance', 'duration', 'cost']),
          unit: z.string().max(32).optional(),
          maxNodes: z.number().int().min(1).max(500).optional(),
          maxEdges: z.number().int().min(1).max(10_000).optional(),
          maxSettled: z.number().int().min(1).max(500).optional(),
          searchKind: z.enum(['static', 'dynamic', 'resource', 'infinite']).optional(),
        })
        .strict(),
    })
    .strict(),
  atlas_check: z
    .object({
      view,
      input: z
        .record(z.string(), z.unknown())
        .describe(
          '已有对象的几何改动：kind="object-geometry"、baseRevision、changes:[{objectId,baseVersion,geometry}]。只检查，不修改地图；其他计算可能不支持。',
        ),
    })
    .strict(),
};

export const ATLAS_READ_TOOL_IDS = [
  'atlas_capabilities',
  'atlas_read',
  'atlas_scene_readback',
  'atlas_route',
  'atlas_check',
] as const;
export type AtlasReadToolId = (typeof ATLAS_READ_TOOL_IDS)[number];
export type AtlasAgentView = z.infer<typeof atlasAgentViewSchema>;

export const atlasReadTools = [
  remoteToolProxy({
    id: 'atlas_capabilities',
    parameters: atlasAgentReadSchemas.atlas_capabilities,
    description:
      '发现当前作品地图的可读对象类型、查询入口和当前范围内空间域声明的能力。保留分页与未知状态；不把仅结构保存的星际/后室记录当可计算空间。',
  }),
  remoteToolProxy({
    id: 'atlas_read',
    parameters: atlasAgentReadSchemas.atlas_read,
    description:
      '分页读取地图对象的完整结构、几何、连接、条件与来源。只返回当前章序、故事切点和视角允许的记录；原始字段不代表角色已经知情。用 collection 选择图册、楼层、对象、连接、关联等类型。',
  }),
  remoteToolProxy({
    id: 'atlas_scene_readback',
    parameters: atlasAgentReadSchemas.atlas_scene_readback,
    description:
      '写作前读取当前场景需要的地图布局、房间、门楼梯、通路与依据。按地点对应的对象或楼层收窄；续写前重新读取。保留 mapRevision、角色知识资格、未知项和 nextCursor，不把候选、未来计划或未知通路写成已发生事实。',
  }),
  remoteToolProxy({
    id: 'atlas_route',
    parameters: atlasAgentReadSchemas.atlas_route,
    description:
      '检查指定对象之间的有限路线，返回真实条件、路径和已知距离/时长/代价。未知、部分覆盖和不支持必须保留；没有路的证明与尚未查明分开。示意坐标和故事顺序不是实际距离或耗时。',
  }),
  remoteToolProxy({
    id: 'atlas_check',
    parameters: atlasAgentReadSchemas.atlas_check,
    description:
      '只读检查地图几何改动提案与当前版本的一致性，返回冲突、未知、过期或不支持及实际检查范围。检查通过不表示已经修改地图，也不代替剧情语义审核。',
  }),
];
