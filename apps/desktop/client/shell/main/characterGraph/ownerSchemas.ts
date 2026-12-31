import { z } from 'zod';
import { nativeReadContextSchema } from '@closure/shared-contracts';
import { nativeConsumedFileStateSchema } from '@closure/storage-engine/fs/nativeConsumedFiles';
import {
  CHARACTER_GRAPH_ACTION_KIND,
  graphOwnerSelectedReadEventSchema as selectedReadEvent,
  graphOwnerSelectionSchema as selectionSchema,
} from '@closure/creative-domains/characterGraph/readonlyGraphState';
import {
  CHARACTER_GRAPH_TOOLS,
  cardRelationCommandSchema,
  cardRelationUndoCommandSchema,
  graphCharacterAdmissionSchema,
  graphContextSchema,
  graphLayoutCommandSchema,
  graphLockCommandSchema,
  graphSemanticCommandSchema,
  graphUndoCommandSchema,
  type GraphCommandKind,
  type NativeGraphRequest,
} from './commands';

export const graphOwnerKeySchema = z.string().min(1).max(256);
const key = graphOwnerKeySchema;

export const nativeGraphOwnerRequestSchema = z.union([
  graphSemanticCommandSchema,
  graphLockCommandSchema,
  graphUndoCommandSchema,
  graphLayoutCommandSchema,
  graphCharacterAdmissionSchema,
  cardRelationCommandSchema,
  cardRelationUndoCommandSchema,
]);

export const nativeGraphOwnerActionSchema = z
  .object({
    version: z.literal(1),
    packet: z
      .object({
        purpose: z.literal('character-graph'),
        projectPath: z.string().min(1),
        registryId: key,
        workId: key,
        operationId: key,
        source: nativeConsumedFileStateSchema,
        budget: z.null(),
      })
      .strict(),
    event: z.discriminatedUnion('kind', [
      z
        .object({
          kind: z.literal('author-read'),
          selection: selectionSchema,
          targetEpisodeId: key.optional(),
          factsHash: key,
        })
        .strict(),
      selectedReadEvent,
      z
        .object({
          kind: z.literal('command'),
          command: nativeGraphOwnerRequestSchema,
          context: graphContextSchema,
          readContext: nativeReadContextSchema,
        })
        .strict(),
    ]),
  })
  .strict();

export type GraphOwnerAction = z.infer<typeof nativeGraphOwnerActionSchema>;

export const nativeGraphOwnerEntrySchema = z
  .object({
    id: z.number().int().positive(),
    conversationId: z.number().int().positive(),
    kind: z.literal(CHARACTER_GRAPH_ACTION_KIND),
    data: nativeGraphOwnerActionSchema,
  })
  .passthrough();

export const projectOfGraphRequest = (request: NativeGraphRequest) =>
  'context' in request ? request.context.projectId : request.projectId;

export const kindOfGraphRequest = (request: NativeGraphRequest): GraphCommandKind =>
  'expectedLayoutRevision' in request ? 'layout' : 'semantic';

export const toolOfGraphRequest = (request: NativeGraphRequest) =>
  'expectedLayoutRevision' in request
    ? CHARACTER_GRAPH_TOOLS.layout
    : 'originalOperationId' in request
      ? CHARACTER_GRAPH_TOOLS.undo
      : CHARACTER_GRAPH_TOOLS.apply;
