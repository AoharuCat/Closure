import { createNativeAxisCompletionFixture } from './nativeAxisCompletionFixture';
import { preparePackageBWorldUpdate } from './packageBCaptureReadFixture';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { loadProject, saveProject } from '../../main/sync';
import {
  assetCardSchema,
  createAuthorGregorianCalendar,
  promiseRegistrySchema,
  sceneGraphSchema,
  worldPatchAxisSchema,
  type SourceAnnotationCandidate,
} from '@closure/shared-contracts';
import { upsertWorldSubject } from '../../main/db/worldStateRepository';
import { resolveProjectWorkIdentity } from '../../main/fs/sourceObserver';
import { openClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';

/** Real saved prose/project, registry, native originals, accepted publication and
 * receipts. Only the physical model response is bounded offline TEST data. */
export async function createPackageBAutomaticFixture(
  annotations = true,
  beforePublish?: (
    f: Awaited<ReturnType<typeof createNativeAxisCompletionFixture>>,
  ) => void | Promise<void>,
  options: {
    calendarless?: boolean;
    foreignDomain?: boolean;
    unknownClaim?: boolean;
    omitEventTime?: boolean;
    newClaimTarget?: boolean;
    cognitionOrdinalTimes?: boolean;
    promiseOrdinalTime?: boolean;
    addTargetChapter?: boolean;
    maxLocalIds?: boolean;
    promiseAssertion?: Pick<
      NonNullable<SourceAnnotationCandidate['promise']>,
      'kind' | 'semanticClaim' | 'sceneRef' | 'arrangementId'
    >;
  } = {},
) {
  const f = await createNativeAxisCompletionFixture();
  await f.ports.cancelNativeSourceUpdate!(f.action);
  await f.host.close();
  const prose = options.cognitionOrdinalTimes
    ? 'At tick 9007199254740993 the key was hidden. Mira learned that the key was hidden at ordinal 5. Mira disclosed that claim at ordinal 6.'
    : 'At tick 9007199254740993 the key was hidden. Mira learned that the key was hidden.';
  const doc = loadProject(f.root)!;
  doc.asset_cards = [assetCardSchema.parse({ id: 'card-mira', type: 'character', name: 'Mira' })];
  doc.promise_registry = promiseRegistrySchema.parse({
    promises: [
      { id: 'promise-key', title: 'The hidden key', summary: 'The key will be recovered.' },
    ],
  });
  const identity = resolveProjectWorkIdentity(f.root);
  if (!identity.ok) throw new Error('TEST identity');
  const domain = { workId: identity.identity.workId, domainId: 'actual-clock', revision: '1' };
  doc.scene_graph = sceneGraphSchema.parse({
    narrativeTime: {
      workId: domain.workId,
      revision: '1',
      calendars: options.calendarless ? [] : [createAuthorGregorianCalendar(domain)],
      anchors: options.calendarless
        ? [
            {
              anchorId: 'domain-registration-only',
              revision: '1',
              domain,
              original: { text: 'Author proposal 777', unit: 'tick', precision: 'tick' },
              value: { kind: 'exact', tick: '777', quantum: '1' },
            },
          ]
        : [],
      plans: [],
    },
  });
  const ordinalDomain = { ...domain, domainId: 'actual-ordinal' };
  if (options.cognitionOrdinalTimes || options.promiseOrdinalTime)
    doc.scene_graph!.narrativeTime!.anchors.push({
      anchorId: 'ordinal-registration-only',
      revision: '1',
      domain: ordinalDomain,
      original: {
        text: 'Ordinal domain registration; author proposal 777',
        unit: 'event',
        precision: 'ordinal',
      },
      value: { kind: 'exact', tick: '777', quantum: '1' },
    });
  if (options.addTargetChapter) {
    doc.novel!.chapters.push({
      id: 'chapter-2',
      title: 'Later target',
      sort_order: 1,
      status: 'draft',
      sections: [{ id: 'section-2', sort_order: 0, content_file: 'chapters/chapter-2.md' }],
    });
    doc.episode_outlines!.push({
      ...doc.episode_outlines![0],
      id: 'episode-2',
      title: 'Later target',
      index: 1,
    });
    writeFileSync(
      path.join(f.root, 'chapters/chapter-2.md'),
      'Target chapter must never leak into the prior disclosure span.',
    );
  }
  writeFileSync(path.join(f.root, 'chapters/chapter-1.md'), prose);
  saveProject(f.root, doc);
  // Deliberately different namespaces. The claim subject has NO author card.
  upsertWorldSubject(f.projectId, {
    id: 'character:mira-world',
    type: 'character',
    name: 'Mira',
    sourceCardId: 'card-mira',
    firstSeenStoryTime: 0,
  });
  if (!options.newClaimTarget)
    upsertWorldSubject(f.projectId, {
      id: 'item:key-world',
      type: 'item',
      name: 'Key',
      firstSeenStoryTime: 0,
    });
  await beforePublish?.(f);
  const eventQuote = prose.slice(0, prose.indexOf(' Mira'));
  const acquisitionQuote = prose.slice(
    prose.indexOf('Mira'),
    options.cognitionOrdinalTimes ? prose.indexOf(' Mira disclosed') : undefined,
  );
  const eventSource = { quote: eventQuote, bodyStart: 0, bodyEnd: eventQuote.length };
  const acquisition = {
    quote: acquisitionQuote,
    bodyStart: prose.indexOf('Mira'),
    bodyEnd: prose.indexOf('Mira') + acquisitionQuote.length,
  };
  const disclosure = options.cognitionOrdinalTimes
    ? {
        quote: prose.slice(prose.indexOf('Mira disclosed')),
        bodyStart: prose.indexOf('Mira disclosed'),
        bodyEnd: prose.length,
      }
    : acquisition;
  const physical: SourceAnnotationCandidate = {
    id: 'key-event',
    source: eventSource,
    promise: {
      occurrenceId: 'key-plant',
      promiseId: 'promise-key',
      kind: 'plant',
      semanticClaim: { conclusion: 'undetermined', basisRefs: [] },
      eventTime: {
        domain: options.foreignDomain
          ? { ...domain, domainId: 'unregistered-foreign-domain' }
          : domain,
        original: { text: 'tick 9007199254740993', precision: 'tick', unit: 'tick' },
        value: { kind: 'exact', tick: '9007199254740993', quantum: '1' },
        source: eventSource,
        basisRefs: [],
      },
    },
  };
  if (options.promiseOrdinalTime) {
    physical.promise!.eventTime!.domain = ordinalDomain;
    physical.promise!.eventTime!.original = {
      text: 'tick 9007199254740993',
      precision: 'ordinal',
      unit: 'event',
    };
  }
  if (options.promiseAssertion) Object.assign(physical.promise!, options.promiseAssertion);
  const cognitive: SourceAnnotationCandidate = {
    id: 'mira-acquires',
    source: acquisition,
    cognition: {
      characterSubjectId: 'card-mira',
      claim: {
        subjectId: options.unknownClaim
          ? 'item:unregistered'
          : options.newClaimTarget
            ? 'item:new-key'
            : 'item:key-world',
        path: '/hidden',
        value: true,
      },
      acquisition: {
        source: acquisition,
        ...(options.cognitionOrdinalTimes
          ? {
              time: {
                domain: ordinalDomain,
                original: { text: 'ordinal 5', unit: 'event', precision: 'ordinal' as const },
                value: { kind: 'exact' as const, tick: '5', quantum: '1' },
                source: acquisition,
                basisRefs: [],
              },
            }
          : {}),
      },
      disclosure: {
        source: disclosure,
        ...(options.cognitionOrdinalTimes
          ? {
              time: {
                domain: ordinalDomain,
                original: { text: 'ordinal 6', unit: 'event', precision: 'ordinal' as const },
                value: { kind: 'exact' as const, tick: '6', quantum: '1' },
                source: disclosure,
                basisRefs: [],
              },
            }
          : {}),
      },
    },
  };
  if (options.maxLocalIds) {
    physical.id = cognitive.id = 'x'.repeat(256);
    physical.promise!.occurrenceId = 'x'.repeat(256);
  }
  if (options.omitEventTime) delete physical.promise!.eventTime;
  let calls = 0;
  const gateway = createGatewayModels({
    gatewayDispatch: async (call) => {
      const axis = worldPatchAxisSchema.options[calls++];
      if (annotations && (axis === 'physical' || axis === 'cognitive')) {
        const input = call.payload.request.messages
          .filter((message) => message.role === 'user')
          .map((message) => String(message.content))
          .join('\n');
        const rawLine = input.split('\n').find((value) => value.includes('{"promises":'));
        const line = rawLine?.slice(rawLine.indexOf('{"promises":'));
        if (!line) throw new Error('TEST expanded original annotation context missing');
        const context = JSON.parse(line) as {
          promises: { id: string; payoffExpectation?: string }[];
          arrangements?: { id: string; promiseId: string; sceneRef?: string; episodeId: string }[];
          worldSubjects?: { id: string; type: string; name?: string }[];
          timeDomains: { domainId: string; revision: string }[];
        };
        if (axis === 'physical' && options.promiseAssertion?.arrangementId) {
          const registered = context.promises.find((row) => row.id === physical.promise!.promiseId);
          const plan = context.arrangements?.find(
            (row) => row.id === options.promiseAssertion!.arrangementId,
          );
          if (
            !registered?.payoffExpectation ||
            !plan ||
            plan.promiseId !== registered.id ||
            plan.episodeId !== 'episode-1' ||
            plan.sceneRef !== options.promiseAssertion.sceneRef
          )
            throw new Error(
              'TEST actual semantic input omitted the authored Promise definition/plan',
            );
          // The scripted model supplied its own explicit scene assertion above;
          // plan membership only checks available identities, never derives a fact.
        }
        if (axis === 'physical' && !options.foreignDomain) {
          const expectedDomain = options.promiseOrdinalTime ? ordinalDomain : domain;
          if (
            !context.timeDomains.some(
              (value) =>
                value.domainId === expectedDomain.domainId &&
                value.revision === expectedDomain.revision,
            )
          )
            throw new Error(
              'TEST actual expanded original prompt omitted the registered time domain',
            );
          if (line.replaceAll(domain.workId, '').includes('777'))
            throw new Error('TEST author anchor value leaked into actual annotation context');
        }
        if (axis === 'cognitive' && !options.newClaimTarget) {
          const subject = context.worldSubjects?.find(
            (value) => value.type === 'item' && value.name === 'Key',
          );
          if (!subject || prose.includes(subject.id))
            throw new Error('TEST original prompt did not supply the non-card canonical identity');
          // The scripted extractor selects the ACTUAL expanded input's identity;
          // a fixture constant cannot hide a missing producer prompt input.
          if (!options.unknownClaim) cognitive.cognition!.claim.subjectId = subject.id;
        }
      }
      return {
        model: 'bounded',
        text: JSON.stringify({
          storyTime: 0,
          title: `TEST ${axis}`,
          patches:
            axis === 'cognitive' && options.newClaimTarget
              ? [
                  {
                    subjectId: 'item:new-key',
                    path: '/hidden',
                    op: 'replace',
                    axis: 'cognitive',
                    value: true,
                  },
                ]
              : [],
          subjects:
            axis === 'cognitive' && options.newClaimTarget
              ? [{ id: 'item:new-key', type: 'item', name: 'Key' }]
              : [],
          ...(annotations
            ? {
                sourceAnnotations:
                  axis === 'physical' ? [physical] : axis === 'cognitive' ? [cognitive] : [],
              }
            : {}),
        }),
        finishReason: 'stop' as const,
        usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
      };
    },
  });
  gateway.setModelHardLimits('owned', 'bounded', {
    version: 1,
    provenance: 'package-b-automatic-TEST',
    contextWindow: 100000,
    maxOutputTokens: 4096,
  });
  const host = await openClosureDialogueHost({
    projectPath: f.root,
    gateway,
    resolveWorkIdentity: () => identity.identity,
  });
  const action = await preparePackageBWorldUpdate(
    host,
    f.root,
    [f.chapterId],
    'package-b-automatic',
  );
  let completed: Awaited<ReturnType<NonNullable<typeof host.ports.startNativeSourceUpdate>>>;
  try {
    completed = await host.ports.startNativeSourceUpdate!(action);
  } finally {
    await host.close();
  }
  return {
    ...f,
    action,
    completed,
    prose,
    eventQuote,
    acquisitionQuote,
    ordinalDomain,
    get automaticCalls() {
      return calls;
    },
  };
}
