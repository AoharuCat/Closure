import { describe, expect, it } from 'vitest';
import {
  fauxAssistantMessage,
  fauxText,
  fauxThinking,
  fauxToolCall,
  type Message,
  type Models,
} from '@earendil-works/pi-ai';
import type { ContextView, ConversationId, EntryId, EntryRecord } from '@earendil-works/pi-durable';
import { serializeConversation } from '../../node_modules/@earendil-works/pi-durable/dist/harness/compaction.js';
import type { LcmAssembleResult } from '../../main/runtime/lcm/assemble';
import { canonicalJsonHash } from '../../main/runtime/storeRuntimeCore';
import type { NativeEnhancedConversationVisibility } from '../../main/runtime/piDurable/nativeEnhancedConversation';
import {
  projectNativeEnhancedCompaction,
  projectNativeEnhancedLcm,
  projectNativeEnhancedRequest,
  serializeNativeEnhancedCompaction,
} from '../../main/runtime/piDurable/nativeEnhancedContext';

const conversationId = 17 as ConversationId;
const sharedText = 'The same words are also a legitimate public answer.';
const hash = (value: unknown) => canonicalJsonHash(JSON.parse(JSON.stringify(value)));
type ModelContext = Parameters<Models['completeSimple']>[1];

// These are projection inputs with the same entry/contribution object identities
// as a Pi ContextView. Admission, authority and publication receipts are covered
// by nativeEnhancedConversation.test.ts, not fabricated in this pure contract test.
function fixture() {
  const user: Message = { role: 'user', content: 'original author request', timestamp: 1 };
  const readCall = fauxToolCall('read_note', { path: 'note.md' }, { id: 'actual-read' });
  const preface = fauxAssistantMessage(
    [fauxThinking('private research reasoning'), fauxText('private tool preface'), readCall],
    { timestamp: 2, stopReason: 'toolUse', errorMessage: 'private diagnostic' },
  );
  const result: Message = {
    role: 'toolResult',
    toolCallId: 'actual-read',
    toolName: 'read_note',
    content: [fauxText('actual necessary tool result')],
    isError: false,
    timestamp: 3,
  };
  const rejected = fauxAssistantMessage(sharedText, { timestamp: 4 });
  const publicSame = fauxAssistantMessage(sharedText, { timestamp: 4 });
  const priorFormal = fauxAssistantMessage('rejected prior formal revision', { timestamp: 6 });
  const accepted = fauxAssistantMessage('accepted TVD answer for the next normal round', {
    timestamp: 7,
  });
  const nextUser: Message = { role: 'user', content: 'next normal author request', timestamp: 8 };
  const messages = [user, preface, result, rejected, publicSame, priorFormal, accepted, nextUser];
  const entries: EntryRecord[] = messages.map((message, index) => ({
    id: (index + 1) as EntryId,
    conversationId,
    kind:
      index === 0 || index === 7
        ? 'pi.user'
        : index === 2
          ? 'pi.tool-result'
          : index === 5 || index === 6
            ? 'closure.enhanced-answer'
            : 'pi.assistant',
    model: [message],
  }));
  const view: ContextView = {
    head: undefined,
    entries,
    contributions: entries.map((entry) => entry.model!),
    messages,
  };
  const visibility: NativeEnhancedConversationVisibility = {
    conversationId: String(conversationId),
    scopes: [],
    publications: [],
    privateEntries: [entries[1], entries[3], entries[5]].map((entry) => ({
      entryId: Number(entry.id),
      kind: entry.kind === 'closure.enhanced-answer' ? 'closure.enhanced-answer' : 'pi.assistant',
      entrySha256: hash(entry),
      modelSha256: hash(entry.model),
    })),
  };
  return {
    view,
    visibility,
    user,
    preface,
    readCall,
    result,
    rejected,
    publicSame,
    priorFormal,
    accepted,
    nextUser,
  };
}

function lcm(view: ContextView): LcmAssembleResult {
  return {
    conversationId: String(conversationId),
    summary: null,
    tail: view.entries.map((entry) => ({
      conversationId: String(entry.conversationId),
      entryId: String(entry.id),
      kind: entry.kind,
      messages: (entry.model ?? []).map((message) => ({ message })),
    })),
    pinnedPrefixTokens: 13,
    tokenEstimate: 100,
    pairingAdjusted: [],
    requiredPreserved: [],
    revokedOmitted: [],
  };
}

const summarySuffix =
  'Previous summary:\nKeep this original summary and the exact original summarization instructions.\n';
function compactionContext(messages: readonly Message[]): ModelContext {
  return {
    systemPrompt: 'unchanged provider system prompt',
    messages: [
      { role: 'system', content: 'original Pi summarization protocol', timestamp: 20 },
      {
        role: 'user',
        content: [
          fauxText(
            `<conversation>\n${serializeConversation(messages)}\n</conversation>\n\n${summarySuffix}`,
          ),
        ],
        timestamp: 21,
      },
    ],
  };
}

describe('native enhanced context projection', () => {
  it('keeps only the released answer in the next normal request while retaining public same-text and actual tool pairs', () => {
    const f = fixture(),
      before = JSON.stringify(f.view);
    expect(f.rejected).toEqual(f.publicSame);
    expect(f.rejected).not.toBe(f.publicSame);
    const projected = projectNativeEnhancedRequest(f.view, f.view.messages, [f.visibility]);
    const { errorMessage: _privateError, ...toolMetadata } = f.preface;
    expect(projected).toEqual([
      f.user,
      { ...toolMetadata, content: [f.readCall] },
      f.result,
      f.publicSame,
      f.accepted,
      f.nextUser,
    ]);
    expect(projected[1]).not.toHaveProperty('errorMessage');
    expect(projected[2]).toBe(f.result);
    expect(projected[3]).toBe(f.publicSame);
    expect(projected[4]).toBe(f.accepted);
    expect(projected).not.toContain(f.rejected);
    expect(projected).not.toContain(f.priorFormal);
    expect(JSON.stringify(projected)).not.toMatch(
      /private research reasoning|private tool preface|private diagnostic|rejected prior formal revision/,
    );
    expect(JSON.stringify(f.view)).toBe(before);
  });

  it('requires the original entry contribution identities and the complete unchanged request payload', () => {
    const f = fixture();
    expect(() =>
      projectNativeEnhancedRequest(f.view, [...f.view.messages, f.nextUser], [f.visibility]),
    ).toThrow('native-enhanced-context-request-replaced');
    const contributions = [...f.view.contributions];
    contributions[1] = [structuredClone(f.preface)];
    expect(() =>
      projectNativeEnhancedRequest({ ...f.view, contributions }, f.view.messages, [f.visibility]),
    ).toThrow('private-contribution-replaced');
    const entries = [...f.view.entries];
    entries[3] = { ...entries[3], model: [f.accepted] };
    expect(() =>
      projectNativeEnhancedRequest({ ...f.view, entries }, f.view.messages, [f.visibility]),
    ).toThrow('private-entry-mismatch');
  });

  it('projects exact LCM entry locators without discarding paired tools or adopting a private replacement overlay', () => {
    const f = fixture(),
      original = lcm(f.view),
      before = JSON.stringify(original);
    const projected = projectNativeEnhancedLcm(original, f.view.entries, f.visibility)!;
    expect(projected.tail.map((entry) => entry.entryId)).toEqual(['1', '2', '3', '5', '7', '8']);
    const { errorMessage: _privateError, ...toolMetadata } = f.preface;
    expect(projected.tail[1].messages).toEqual([
      { message: { ...toolMetadata, content: [f.readCall] } },
    ]);
    expect(projected.tail[2]).toBe(original.tail[2]);
    expect(projected.tail[3]).toBe(original.tail[4]);
    expect(projected.tail[4]).toBe(original.tail[6]);
    expect(projected).toMatchObject({
      pinnedPrefixTokens: original.pinnedPrefixTokens,
      tokenEstimate: original.tokenEstimate,
      pairingAdjusted: [],
      requiredPreserved: [],
      revokedOmitted: [],
    });
    expect(JSON.stringify(original)).toBe(before);
    const overlay = {
      ...original,
      tail: original.tail.map((item) =>
        item.entryId === '4' ? { ...item, messages: [{ message: f.accepted }] } : item,
      ),
    };
    expect(() => projectNativeEnhancedLcm(overlay, f.view.entries, f.visibility)).toThrow(
      'native-enhanced-context-private-lcm-overlay',
    );
  });

  it('serializes the installed Pi compaction format including native tool arguments and the 2000 character result limit', () => {
    const f = fixture();
    const longResult: Message = { ...f.result, content: [fauxText('x'.repeat(2004))] };
    const messages: Message[] = [
      f.user,
      { role: 'user', content: [fauxText('first'), fauxText('second')], timestamp: 10 },
      fauxAssistantMessage(
        [
          fauxThinking('not part of the stock transcript'),
          fauxText('answer'),
          fauxText('second answer'),
          fauxToolCall(
            'read_note',
            { path: 'note.md', nested: { count: 2 } },
            { id: 'serialize-read' },
          ),
          fauxToolCall('empty', {}, { id: 'empty-call' }),
        ],
        { timestamp: 11 },
      ),
      longResult,
    ];
    const serialized = serializeNativeEnhancedCompaction(messages);
    expect(serialized).toBe(serializeConversation(messages));
    expect(serialized).toContain('[User]: first\nsecond');
    expect(serialized).toContain('[Assistant]: answer\nsecond answer');
    expect(serialized).toContain(
      '[Assistant tool calls]: read_note(path="note.md", nested={"count":2}); empty()',
    );
    expect(serialized).toContain(
      `[Tool result]: ${'x'.repeat(2000)}\n\n[... 4 more characters truncated]`,
    );
    expect(serialized).not.toContain('not part of the stock transcript');
  });

  it('filters the whole bound compaction source prefix and preserves the original summary suffix and kept tail', () => {
    const f = fixture(),
      prefix = f.view.messages.slice(0, -1),
      original = compactionContext(prefix);
    const before = JSON.stringify(original);
    const projected = projectNativeEnhancedCompaction(original, f.view, 8, [f.visibility]);
    const { errorMessage: _privateError, ...toolMessage } = f.preface;
    const expected = [
      f.user,
      { ...toolMessage, content: [f.readCall] },
      f.result,
      f.publicSame,
      f.accepted,
    ];
    expect(projected.messages[0]).toBe(original.messages[0]);
    expect(projected.systemPrompt).toBe(original.systemPrompt);
    expect(projected.messages[1]).toEqual({
      ...original.messages[1],
      content: [
        fauxText(
          `<conversation>\n${serializeConversation(expected)}\n</conversation>\n\n${summarySuffix}`,
        ),
      ],
    });
    expect(JSON.stringify(projected)).not.toContain('rejected prior formal revision');
    expect(JSON.stringify(projected)).not.toContain('private tool preface');
    expect(JSON.stringify(projected)).not.toContain('next normal author request');
    expect(JSON.stringify(original)).toBe(before);
    expect(f.view.messages.at(-1)).toBe(f.nextUser);
  });

  it('refuses a changed or incomplete serialized compaction prefix instead of guessing which source text to remove', () => {
    const f = fixture();
    const changed = compactionContext([f.accepted, ...f.view.messages.slice(1, -1)]);
    const incomplete = compactionContext(f.view.messages.slice(1, -1));
    expect(() => projectNativeEnhancedCompaction(changed, f.view, 8, [f.visibility])).toThrow(
      'native-enhanced-context-compaction-source-mismatch',
    );
    expect(() => projectNativeEnhancedCompaction(incomplete, f.view, 8, [f.visibility])).toThrow(
      'native-enhanced-context-compaction-source-mismatch',
    );
  });

  it('leaves ordinary requests and summaries untouched when no private entry belongs to their view or compacted prefix', () => {
    const f = fixture(),
      noPrivate: NativeEnhancedConversationVisibility = { ...f.visibility, privateEntries: [] };
    const unrelated: NativeEnhancedConversationVisibility = {
      ...f.visibility,
      privateEntries: f.visibility.privateEntries.map((entry) => ({
        ...entry,
        entryId: entry.entryId + 100,
      })),
    };
    const ordinaryMessages = [f.user, f.publicSame];
    expect(projectNativeEnhancedRequest(f.view, ordinaryMessages, [unrelated])).toBe(
      ordinaryMessages,
    );
    expect(projectNativeEnhancedRequest(f.view, ordinaryMessages, [noPrivate])).toBe(
      ordinaryMessages,
    );
    const ordinaryLcm = lcm(f.view);
    expect(projectNativeEnhancedLcm(ordinaryLcm, f.view.entries, noPrivate)).toBe(ordinaryLcm);
    expect(projectNativeEnhancedLcm(ordinaryLcm, f.view.entries, unrelated)).toEqual(ordinaryLcm);
    expect(projectNativeEnhancedLcm(undefined, f.view.entries, f.visibility)).toBeUndefined();
    const original = compactionContext(f.view.messages.slice(0, -1));
    expect(projectNativeEnhancedCompaction(original, f.view, 8, [unrelated])).toBe(original);
    expect(projectNativeEnhancedCompaction(original, f.view, 8, [noPrivate])).toBe(original);
  });
});
