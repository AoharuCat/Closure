import { z } from 'zod';
import { isId } from '@closure/shared-contracts/atlas';
import { remoteToolProxy } from './remote';
import type { PiNativeChildInput, PiNativeToolExecute } from '@closure/shared-contracts';

// In-process consumer binding on the actual existing executor. This creates no
// native authority/operation/read scope: the unchanged native child admission
// still proves the actual parent, frozen selection and same budget before IO.
const childConsumers = new WeakMap<
  PiNativeToolExecute,
  (input: PiNativeChildInput) => Promise<void>
>();
export function bindAtlasChildConsumer(
  execute: PiNativeToolExecute,
  consumer: (input: PiNativeChildInput) => Promise<void>,
) {
  childConsumers.set(execute, consumer);
}
export const hasAtlasChildConsumer = (execute: PiNativeToolExecute) => childConsumers.has(execute);
export function runConfiguredAtlasChild(
  execute: PiNativeToolExecute,
  input: PiNativeChildInput,
): Promise<void> {
  if (
    input.operation?.source !== 'atlas-authoring' ||
    input.operation.localRoot !== true ||
    !['atlas-authoring', 'atlas-design'].includes(input.role)
  )
    throw new Error('native-atlas-child-purpose-required');
  const consumer = childConsumers.get(execute);
  if (!consumer) throw new Error('native-atlas-child-consumer-unavailable');
  return consumer(input);
}

const id = z.string().refine(isId),
  revision = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
/** Envelope only: Main uses the actual full generation/bootstrap boundary before Atlas IO. */
export const atlasOperationParamsSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('bootstrap_workspace'),
      baseRevision: z
        .literal(0)
        .optional()
        .describe('0→1 初始化空地图工作区时可省略或传 0；已有有效地图时拒绝覆盖。'),
      title: z
        .string()
        .min(1)
        .max(200)
        .optional()
        .describe('初始图册/主图标题（如「北境疆域图」或「城市据点拓扑网」）。'),
      domainId: id
        .optional()
        .describe('可选自定义空间域 ID（缺省由宿主创建支持最短路计算的默认空间域）。'),
      frameId: id.optional().describe('可选自定义参考系 ID。'),
      mapId: id.optional().describe('可选自定义主图 ID。'),
      layerId: id.optional().describe('可选自定义基础图层 ID。'),
      operationId: id.optional().describe('可选幂等操作 ID。'),
    })
    .strict(),
  z.object({ kind: z.literal('generate'), request: z.record(z.string(), z.unknown()) }).strict(),
  z
    .object({
      kind: z.literal('rebuild'),
      baseRevision: revision,
      terrainObjectId: id,
      terrainVersion: revision,
    })
    .strict(),
  z
    .object({
      kind: z.literal('adopt'),
      baseRevision: revision,
      candidateId: z.string().min(1).max(4096),
    })
    .strict(),
  z.object({ kind: z.literal('undo'), baseRevision: revision, targetOperationId: id }).strict(),
  z.object({ kind: z.literal('redo'), baseRevision: revision, targetOperationId: id }).strict(),
]);
export const atlasOperationTool = remoteToolProxy({
  id: 'atlas_operation',
  parameters: atlasOperationParamsSchema,
  description:
    'Use one explicitly approved native Atlas writer step: bootstrap a brand-new workspace from 0 to 1 (`kind: "bootstrap_workspace"` — initializes maps/atlas.json with a route-capable default domain and refuses to overwrite an existing workspace), generate a geography candidate (`kind: "generate"`), rebuild a saved terrain field (`kind: "rebuild"`), adopt an actual ready native candidate (`kind: "adopt"`), or selectively undo/redo native design history (`kind: "undo"` / `kind: "redo"`). Each call binds its exact current kind/operands and author-approved maps/atlas.json scope. Read the current map/revision/versions first (except `bootstrap_workspace` when maps/atlas.json does not yet exist). Generate request includes generatorVersion, seed, baseRevision, mapId, layerId, domainId, frameId, idPrefix, width, height, cellSize, origin and optional documented constraints. Generate/rebuild computes a candidate without adopting it. Adopt names the actual native candidateId and current baseRevision; any source/map/version drift refuses. Undo/redo names the original targetOperationId and current baseRevision. Respect authored/locked content. Unknown/unsupported/conflict/cancelled are actual outcomes, not adopted success. Read authored map and scene after application. Story/plan/file/managed-image/chapter mutations are unavailable here.',
});
