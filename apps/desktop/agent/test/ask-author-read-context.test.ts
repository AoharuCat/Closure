import { describe, expect, it } from 'vitest';
import { askAuthorTool } from '../src/tool/ask-author';
import { createQuestionChannel } from '../src/runtime/questionChannel';

describe('ask_author — readContextChoices contract hygiene & plain-language errors', () => {
  it('schema and tool description forbid includeTargetPublished: true instead of advertising it', () => {
    const readContextDesc = askAuthorTool.parameters.shape.readContextChoices.description ?? '';
    expect(askAuthorTool.description).not.toMatch(/includeTargetPublished\?/);
    expect(readContextDesc).not.toMatch(/includeTargetPublished\?:/);
    expect(askAuthorTool.description).toContain('do NOT pass includeTargetPublished: true');
    expect(readContextDesc).toContain('Do NOT pass includeTargetPublished: true');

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
      askAuthorTool.parameters.safeParse({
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
});
