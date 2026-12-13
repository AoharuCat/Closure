import { describe, expect, it } from 'vitest';
import type { SessionMessage } from '../src/types';
import {
  METHODOLOGY_QUESTION_NUDGE_MARKER,
  METHODOLOGY_QUESTION_NUDGE_MESSAGE,
  countAnsweredAskAuthors,
  hasMethodologyNudgeInCurrentRound,
  hasUnansweredAskAuthor,
  shouldNudgeMethodologyFirstQuestion,
} from '../src/runtime/methodologyDiscipline';

// ─────────────────────────────────────────────────────────────────────────────
// R5-B R2（task 09-27-r5-b-methodology-ask-author / F-506·F-502 回归）：方法论
// 零提问机械轻推谓词族单测。判据全机械（工具计数 + kind/标记扫描，9.3 红线零语义检测）；
// 轮边界语义与 hasUnansweredAskAuthor / countAnsweredAskAuthors 同源——本文件同时钉住
// CR-2 交互（R1 校验拒绝结果〔无 authorAnswer metadata〕在两既有谓词下的语义，对抗复验
// 2026-09-27 建议③）与 CR 三层审查拍板（CR-1 条件④改扫结果；CR-…-4 kind 双条件防伪造）。
// ─────────────────────────────────────────────────────────────────────────────

let seq = 0;
const nextId = (): string => `m-${++seq}`;

function userMessage(content: string, kind?: SessionMessage['kind']): SessionMessage {
  return {
    id: nextId(),
    role: 'user',
    content,
    ...(kind !== undefined ? { kind } : {}),
    createdAt: Date.now(),
  };
}

/** 真轻推消息（workflow 装配点盖章形态：kind + 标记前缀双条件）。 */
function nudgeMessage(): SessionMessage {
  return userMessage(METHODOLOGY_QUESTION_NUDGE_MESSAGE, 'methodology_nudge');
}

function skillLoadMessage(kind = 'methodology'): SessionMessage {
  return {
    id: nextId(),
    role: 'tool',
    content: '',
    toolResults: [
      {
        toolCallId: nextId(),
        toolName: 'skill',
        output: 'payload',
        metadata: {
          activeSkill: {
            name: 'information-gap-method',
            allowedTools: [],
            permission: 'suggest',
            kind,
          },
        },
      },
    ],
    createdAt: Date.now(),
  };
}

function endMarkerMessage(): SessionMessage {
  return {
    id: nextId(),
    role: 'tool',
    content: '',
    toolResults: [
      {
        toolCallId: nextId(),
        toolName: 'end_methodology',
        output: 'ended',
        metadata: { activeSkillEnd: true },
      },
    ],
    createdAt: Date.now(),
  };
}

function askAuthorCallMessage(): SessionMessage {
  return {
    id: nextId(),
    role: 'assistant',
    content: '',
    toolCalls: [{ id: 'ask-call-1', name: 'ask_author', arguments: '{"question":"q"}' }],
    createdAt: Date.now(),
  };
}

function askAuthorResultMessage(answerKind?: 'candidate' | 'write' | 'aborted'): SessionMessage {
  return {
    id: nextId(),
    role: 'tool',
    content: 'answer',
    toolResults: [
      {
        toolCallId: 'ask-call-1',
        toolName: 'ask_author',
        output: 'answer',
        ...(answerKind
          ? {
              metadata: {
                authorAnswer: {
                  kind: answerKind,
                  ...(answerKind === 'write' ? { text: '自写' } : { index: 1, text: '候选' }),
                },
              },
            }
          : {}),
      },
    ],
    createdAt: Date.now(),
  };
}

/** 标准跳步场景：skill 装载 + 模型纯文本提问收场（零 ask_author）。 */
function skippedTurnHistory(): SessionMessage[] {
  return [
    userMessage('开始信息差方法论'),
    skillLoadMessage(),
    {
      id: nextId(),
      role: 'assistant',
      content: '第一问【认知盘点】……三个泛化候选',
      createdAt: Date.now(),
    },
  ];
}

describe('hasMethodologyNudgeInCurrentRound — 轮内标记反扫（CR-…-4 kind 双条件）', () => {
  it('当前轮内有真轻推（kind + 前缀）→ true', () => {
    const messages = [...skippedTurnHistory(), nudgeMessage()];
    expect(hasMethodologyNudgeInCurrentRound(messages)).toBe(true);
  });

  it('伪造抑制关闭：用户逐字输入标记前缀（无 kind）→ false；有 kind 无前缀 → false', () => {
    // kind 只由 workflow 装配点盖章，用户消息不带 kind——前缀伪造不再能压制轻推。
    expect(
      hasMethodologyNudgeInCurrentRound([
        ...skippedTurnHistory(),
        userMessage(METHODOLOGY_QUESTION_NUDGE_MESSAGE),
      ]),
    ).toBe(false);
    expect(
      hasMethodologyNudgeInCurrentRound([
        ...skippedTurnHistory(),
        userMessage('普通消息', 'methodology_nudge'),
      ]),
    ).toBe(false);
  });

  it('真轻推在 skill 装载信号之前（旧轮）→ false（轮边界：装载 = 轮起点）', () => {
    const messages = [
      ...skippedTurnHistory(),
      nudgeMessage(),
      skillLoadMessage(), // 新一轮起点——旧轮标记不再拦
      { id: nextId(), role: 'assistant', content: '又纯文本提问', createdAt: Date.now() },
    ];
    expect(hasMethodologyNudgeInCurrentRound(messages)).toBe(false);
  });

  it('真轻推在 end 标记之前（已结束轮）→ false', () => {
    const messages = [...skippedTurnHistory(), nudgeMessage(), endMarkerMessage()];
    expect(hasMethodologyNudgeInCurrentRound(messages)).toBe(false);
  });

  it('无标记 → false；标记作子串非前缀 → false（前缀精确匹配）', () => {
    expect(hasMethodologyNudgeInCurrentRound(skippedTurnHistory())).toBe(false);
    expect(
      hasMethodologyNudgeInCurrentRound([
        ...skippedTurnHistory(),
        userMessage(`前缀文字 ${METHODOLOGY_QUESTION_NUDGE_MARKER}`),
      ]),
    ).toBe(false);
  });
});

describe('shouldNudgeMethodologyFirstQuestion — 总判据五条件', () => {
  const base = { turnStartIndex: 0, hasPendingQuestions: false };

  it('命中：methodology 活跃 + 零已答 + 切片零触达 + 轮内零标记', () => {
    expect(shouldNudgeMethodologyFirstQuestion({ messages: skippedTurnHistory(), ...base })).toBe(
      true,
    );
  });

  it('条件①：有挂起待答提问 → false（回路正卡在等作者，非跳步）', () => {
    expect(
      shouldNudgeMethodologyFirstQuestion({
        messages: skippedTurnHistory(),
        ...base,
        hasPendingQuestions: true,
      }),
    ).toBe(false);
  });

  it('条件②：非活跃形态 → false（none / ended / other-skill）', () => {
    expect(
      shouldNudgeMethodologyFirstQuestion({ messages: [userMessage('普通对话')], ...base }),
    ).toBe(false);
    expect(
      shouldNudgeMethodologyFirstQuestion({
        messages: [...skippedTurnHistory(), endMarkerMessage()],
        ...base,
      }),
    ).toBe(false);
    expect(
      shouldNudgeMethodologyFirstQuestion({
        messages: [userMessage('q'), skillLoadMessage('scene')],
        ...base,
      }),
    ).toBe(false);
  });

  it('条件③：当前轮已答 ≥1 → false（首问已发无跳步）', () => {
    const messages = [
      ...skippedTurnHistory(),
      askAuthorCallMessage(),
      askAuthorResultMessage('write'),
    ];
    expect(shouldNudgeMethodologyFirstQuestion({ messages, ...base })).toBe(false);
  });

  it('条件④（CR-1 拍板 B——改扫结果）：aborted 结果带 metadata 算触达 → false；R1 拒绝结果（无 metadata）不算 → 仍轻推', () => {
    // aborted：放弃是已发生的选择，不重复轻推。
    const aborted = [
      ...skippedTurnHistory(),
      askAuthorCallMessage(),
      askAuthorResultMessage('aborted'),
    ];
    expect(
      shouldNudgeMethodologyFirstQuestion({
        messages: aborted,
        turnStartIndex: 0,
        hasPendingQuestions: false,
      }),
    ).toBe(false);
    // R1 拒绝结果（畸形参数被闸、无 authorAnswer）：畸形-only 回合仍获轻推——堵 F-506 逃逸口。
    const rejected = [
      ...skippedTurnHistory(),
      askAuthorCallMessage(),
      askAuthorResultMessage(undefined),
    ];
    expect(
      shouldNudgeMethodologyFirstQuestion({
        messages: rejected,
        turnStartIndex: 0,
        hasPendingQuestions: false,
      }),
    ).toBe(true);
    // 调用悬挂（无结果落盘）：不压制轻推（保守方向——照实推）。
    const orphan = [...skippedTurnHistory(), askAuthorCallMessage()];
    expect(
      shouldNudgeMethodologyFirstQuestion({
        messages: orphan,
        turnStartIndex: 0,
        hasPendingQuestions: false,
      }),
    ).toBe(true);
  });

  it('条件④切片左界：触达结果发生在 turnStartIndex 之前（历史轮）不误算本轮', () => {
    const history = [
      userMessage('旧轮'),
      skillLoadMessage(),
      askAuthorCallMessage(),
      askAuthorResultMessage('aborted'),
    ];
    const thisTurn = [
      {
        id: nextId(),
        role: 'assistant',
        content: '纯文本',
        createdAt: Date.now(),
      } as SessionMessage,
    ];
    expect(
      shouldNudgeMethodologyFirstQuestion({
        messages: [...history, ...thisTurn],
        turnStartIndex: history.length,
        hasPendingQuestions: false,
      }),
    ).toBe(true);
  });

  it('条件⑤：当前轮已注入过 → false；skill 重装载开新轮 → 可再注入', () => {
    const nudged = [...skippedTurnHistory(), nudgeMessage()];
    expect(shouldNudgeMethodologyFirstQuestion({ messages: nudged, ...base })).toBe(false);
    const newRound = [
      ...nudged,
      skillLoadMessage(),
      { id: nextId(), role: 'assistant', content: '又跳步', createdAt: Date.now() },
    ];
    expect(
      shouldNudgeMethodologyFirstQuestion({
        messages: newRound,
        turnStartIndex: 0,
        hasPendingQuestions: false,
      }),
    ).toBe(true);
  });

  it('CR-…-13：旧轮已答 + end + 新轮装载 + 跳步 → 新轮可轻推（旧轮已答不跨轮压制）', () => {
    const messages = [
      userMessage('旧轮'),
      skillLoadMessage(),
      askAuthorCallMessage(),
      askAuthorResultMessage('candidate'),
      endMarkerMessage(),
      skillLoadMessage(), // 新一轮
      { id: nextId(), role: 'assistant', content: '新轮又纯文本提问', createdAt: Date.now() },
    ];
    expect(
      shouldNudgeMethodologyFirstQuestion({
        messages,
        turnStartIndex: 5,
        hasPendingQuestions: false,
      }),
    ).toBe(true);
  });

  it('turnStartIndex 越界防御（负值不炸，钳 0）', () => {
    expect(
      shouldNudgeMethodologyFirstQuestion({
        messages: skippedTurnHistory(),
        turnStartIndex: -5,
        hasPendingQuestions: false,
      }),
    ).toBe(true);
  });
});

describe('CR-2 交互钉子（R1 校验拒绝结果 × 既有谓词——对抗复验建议③）', () => {
  // R1 拒绝结果形态：ask_author 的 tool result 无 authorAnswer metadata（校验失败不注册
  // 不作答）。钉住两既有谓词对该形态的现行为，防 R1 引入后语义漂移无人知。

  it('hasUnansweredAskAuthor：无 metadata 结果计入 answered 集（悬挂缺口判 false——既有 else 分支语义）', () => {
    const messages = [
      userMessage('q'),
      skillLoadMessage(),
      askAuthorCallMessage(),
      askAuthorResultMessage(undefined),
    ];
    expect(hasUnansweredAskAuthor(messages)).toBe(false);
  });

  it('countAnsweredAskAuthors：无 metadata / aborted 不计（R8 写保护不受 R1 拒绝结果影响——仍拦写）', () => {
    const messages = [
      userMessage('q'),
      skillLoadMessage(),
      askAuthorCallMessage(),
      askAuthorResultMessage(undefined),
    ];
    expect(countAnsweredAskAuthors(messages)).toBe(0);
    const aborted = [
      userMessage('q'),
      skillLoadMessage(),
      askAuthorCallMessage(),
      askAuthorResultMessage('aborted'),
    ];
    expect(countAnsweredAskAuthors(aborted)).toBe(0);
  });
});
