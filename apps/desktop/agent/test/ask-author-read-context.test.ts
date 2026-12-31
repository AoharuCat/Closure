import { describe, expect, it } from 'vitest';
import { askAuthorParametersSchema, askAuthorTool } from '../src/tool/ask-author';
import { toolInputJsonSchema } from '../src/tool/jsonSchema';
import { createQuestionChannel } from '../src/runtime/questionChannel';

describe('ask_author — readContextChoices contract hygiene & plain-language errors', () => {
  it('omits includeTargetPublished from advertised descriptions and JSON schema while forbidding true at runtime', () => {
    const readContextDesc = askAuthorTool.parameters.shape.readContextChoices.description ?? '';
    expect(askAuthorTool.description).not.toContain('includeTargetPublished');
    expect(readContextDesc).not.toContain('includeTargetPublished');
    expect(askAuthorTool.description).toMatch(/Never expose raw internal episode IDs/i);
    expect(askAuthorTool.parameters.shape.question.description ?? '').toMatch(
      /Never expose raw internal episode IDs/i,
    );
    expect(askAuthorTool.description).toContain(
      'item 1 must prioritize the current target chapter',
    );
    expect(askAuthorTool.description).toContain('duplicate headlines');
    for (const phrase of [
      'whole-book outline and foreshadowing (whole-book-author-plan + author)',
      'prior written prose only (target-chapter + author)',
      'reader-visible published content only (target-chapter + reader)',
      'selected character knowledge only (target-chapter + character)',
      'when readContext is unbound, call ask_author with readContextChoices FIRST',
    ]) {
      expect(askAuthorTool.description).toContain(phrase);
      expect(readContextDesc).toContain(phrase);
    }

    const jsonSchema = toolInputJsonSchema(askAuthorTool.parameters) as {
      properties?: {
        readContextChoices?: {
          items?: {
            properties?: {
              selection?: {
                properties?: Record<string, unknown>;
              };
            };
          };
        };
      };
    };
    const selectionProps =
      jsonSchema.properties?.readContextChoices?.items?.properties?.selection?.properties ?? {};
    expect('includeTargetPublished' in selectionProps).toBe(false);
    expect(JSON.stringify(jsonSchema)).not.toContain('includeTargetPublished');

    expect(
      askAuthorTool.parameters.safeParse({
        question: '确认阅读范围',
        readContextChoices: [
          {
            episodeId: 'ep-1',
            selection: {
              version: 1,
              hBoundary: 'target-chapter',
              pov: 'reader',
              includeTargetPublished: true,
            },
          },
        ],
      }).success,
    ).toBe(false);

    expect(
      askAuthorParametersSchema.safeParse({
        question: '确认阅读范围',
        readContextChoices: [
          {
            episodeId: 'ep-1',
            selection: {
              version: 1,
              hBoundary: 'target-chapter',
              pov: 'reader',
              includeTargetPublished: false,
            },
          },
        ],
      }).success,
    ).toBe(true);
  });

  it('formats invalid readContextChoices in plain Chinese with zero Zod path or English leakage', async () => {
    const channel = createQuestionChannel();
    const ctx = {
      sessionId: 's1',
      projectPath: '/proj',
      abort: new AbortController().signal,
      questionChannel: channel,
    };
    const cases: Array<unknown> = [
      {
        question: '确认范围',
        readContextChoices: [
          {
            episodeId: 'ep-1',
            selection: {
              version: 1,
              hBoundary: 'target-chapter',
              pov: 'author',
              includeTargetPublished: true,
            },
          },
        ],
      },
      {
        question: '确认范围',
        readContextChoices: [
          {
            episodeId: 'ep-1',
            selection: {
              version: 1,
              hBoundary: 'target-chapter',
              pov: 'reader',
              includeTargetPublished: true,
            },
          },
        ],
      },
      {
        question: '确认范围',
        readContextChoices: [
          {
            episodeId: 'ep-1',
            selection: { version: 1, hBoundary: 'whole-book-author-plan', pov: 'reader' },
          },
        ],
      },
      {
        question: '确认范围',
        readContextChoices: [
          {
            episodeId: 'ep-1',
            selection: { version: 1, hBoundary: 'target-chapter', pov: 'character' },
          },
        ],
      },
      {
        question: '确认范围',
        readContextChoices: [
          {
            episodeId: '',
            selection: { version: 1, hBoundary: 'target-chapter', pov: 'author' },
          },
        ],
      },
      {
        question: '确认范围',
        readContextChoices: [
          {
            episodeId: 'ep-1',
            selection: {
              version: 1,
              hBoundary: 'target-chapter',
              pov: 'reader',
              ordinalDomainRef: {
                workId: 'other-work',
                domainId: 'actual-order',
                revision: 'domain-1',
                registrationSource: {
                  work: { namespace: 'project', workId: 'other-work', registryId: '1' },
                  domain: 'project-document',
                  sourceId: 'project.yaml',
                  clock: 'creative-field-version',
                  revision: '1',
                  contentHash: 'a'.repeat(64),
                },
              },
              ordinalPoint: '1',
            },
          },
        ],
      },
    ];
    for (const params of cases) {
      const result = await askAuthorTool.execute(params as never, ctx);
      expect(result.output).toContain('本次没有向作者提问（参数不合规，未创建提问卡）');
      expect(result.output).not.toMatch(/readContextChoices\.\d+\./);
      expect(result.output).not.toMatch(
        /Published target selection|Whole-book planning|character POV requires|Ordinal registration|includeTargetPublished/i,
      );
      expect(result.output.startsWith('Error:')).toBe(false);
    }
    expect(channel.listPending('s1')).toHaveLength(0);
  });

  it('does not concatenate the default reading-scope prompt when caller supplies a contextual question', async () => {
    const channel = createQuestionChannel();
    const contextual = '续写第 10 章前，希望本次按哪种阅读范围核对前文与大纲？';
    const publishReadContextQuestion = async () => ({
      ref: {
        projectPath: '/proj',
        sessionId: 's1',
        conversationId: '1',
        entryId: '10',
        questionId: 'read-context:q1',
        sha256: 'a'.repeat(64),
      },
      question: '本次查询和写作按哪个阅读范围准备依据？',
      choices: [
        {
          episodeId: 'ep-10',
          selection: {
            version: 1 as const,
            hBoundary: 'target-chapter' as const,
            pov: 'author' as const,
          },
        },
      ],
      candidates: [{ headline: '仅看前文已写正文（屏蔽后文防剧透）', detail: '第 10 章前' }],
    });
    const execPromise = askAuthorTool.execute(
      {
        question: contextual,
        readContextChoices: [
          {
            episodeId: 'ep-10',
            selection: { version: 1, hBoundary: 'target-chapter', pov: 'author' },
          },
        ],
      },
      {
        sessionId: 's1',
        projectPath: '/proj',
        abort: new AbortController().signal,
        questionChannel: channel,
        nativeTurnReference: {
          projectPath: '/proj',
          sessionId: 's1',
          originalRequestId: 'req-1',
          toolOccurrence: {
            toolName: 'ask_author',
            callId: 'c-1',
            sourceMessageId: 'pi@1',
          },
        },
        skillExecutor: { publishReadContextQuestion } as never,
      },
    );
    await new Promise((r) => setTimeout(r, 10));
    const pending = channel.listPending('s1');
    expect(pending).toHaveLength(1);
    expect(pending[0]?.question).toBe(contextual);
    expect(pending[0]?.question).not.toContain('本次查询和写作按哪个阅读范围准备依据？');
    channel.resolve('s1', pending[0]!.questionId, { kind: 'candidate', index: 0 });
    const res = await execPromise;
    expect(res.output).toContain('作者选择了候选 1');
  });
});
