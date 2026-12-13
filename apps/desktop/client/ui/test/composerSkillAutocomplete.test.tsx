import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentInput } from '../src/features/agent-panel/AgentInput';
import {
  filterComposerAutocompleteSkills,
  formatComposerSkillInvocation,
  parseComposerSkillTrigger,
} from '../src/features/agent-panel/composer/ComposerSkillAutocomplete';
import { useAppStore } from '../src/shared/store/appStore';
import { useModalStackStore } from '../src/shared/store/modalStackStore';
import { translate } from '../src/shared/i18n/useI18n';
import type { AgentSkillInfo } from '../src/shared/api/agent';

function makeSkill(partial: Partial<AgentSkillInfo> & { name: string }): AgentSkillInfo {
  return {
    location: `I:/p/skills/${partial.name}`,
    format: 'directory',
    capabilities: [],
    ...partial,
  };
}

const SAMPLE_SKILLS: AgentSkillInfo[] = [
  makeSkill({
    name: 'six-step-method',
    kind: 'methodology',
    source: 'bundled',
    description: 'Guided scene design questioning',
    appliesTo: '新场景起步',
  }),
  makeSkill({
    name: 'anti-collapse-guardrails-method',
    kind: 'methodology',
    source: 'bundled',
    description: 'Prevent late-arc derailment',
    appliesTo: '长篇防写崩',
  }),
  makeSkill({
    name: 'cold-start-backbone',
    source: 'bundled',
    description: 'Build core skeleton rapidly',
  }),
  makeSkill({
    name: 'custom-lore-check',
    source: 'project',
    description: 'Validate clan bloodline rules',
    appliesTo: '宗门设定校对',
  }),
  makeSkill({
    name: 'invalid space skill',
    source: 'external',
    description: 'Should be filtered out because whitespace breaks @skill parsing',
  }),
];

describe('ComposerSkillAutocomplete pure helpers', () => {
  it('parses @, /, @skill, /skill prefixes and closes after a completed skill token or newline', () => {
    expect(parseComposerSkillTrigger('@', SAMPLE_SKILLS)).toEqual({ mode: 'prefix', query: '' });
    expect(parseComposerSkillTrigger('/', SAMPLE_SKILLS)).toEqual({ mode: 'prefix', query: '' });
    expect(parseComposerSkillTrigger('@skill', SAMPLE_SKILLS)).toEqual({
      mode: 'explicit',
      query: '',
    });
    expect(parseComposerSkillTrigger('/skill ', SAMPLE_SKILLS)).toEqual({
      mode: 'explicit',
      query: '',
    });
    expect(parseComposerSkillTrigger('@skill six', SAMPLE_SKILLS)).toEqual({
      mode: 'explicit',
      query: 'six',
    });
    expect(parseComposerSkillTrigger('/防写崩', SAMPLE_SKILLS)).toEqual({
      mode: 'prefix',
      query: '防写崩',
    });
    expect(parseComposerSkillTrigger('@skill Cold Start', SAMPLE_SKILLS)).toEqual({
      mode: 'explicit',
      query: 'Cold Start',
    });

    // Completed invocation with trailing space or follow-up prompt closes autocomplete.
    expect(parseComposerSkillTrigger('@skill six-step-method ', SAMPLE_SKILLS)).toBeNull();
    expect(
      parseComposerSkillTrigger('@skill six-step-method 写一场雨夜对峙', SAMPLE_SKILLS),
    ).toBeNull();
    expect(
      parseComposerSkillTrigger('/skill cold-start-backbone outline', SAMPLE_SKILLS),
    ).toBeNull();

    // Multi-line, non-leading sigil, or sigil + space do not trigger.
    expect(parseComposerSkillTrigger('@six\nline 2', SAMPLE_SKILLS)).toBeNull();
    expect(parseComposerSkillTrigger('hello @six', SAMPLE_SKILLS)).toBeNull();
    expect(parseComposerSkillTrigger('@ hello', SAMPLE_SKILLS)).toBeNull();
    expect(parseComposerSkillTrigger('', SAMPLE_SKILLS)).toBeNull();
  });

  it('filters by localized zh/en display names, raw name, description, and appliesTo while excluding whitespace names', () => {
    const tEn = (k: string) => translate('en-US', k);
    const tZh = (k: string) => translate('zh-CN', k);

    const all = filterComposerAutocompleteSkills(SAMPLE_SKILLS, '', tEn);
    expect(all.map((s) => s.name)).toEqual([
      'anti-collapse-guardrails-method',
      'six-step-method',
      'cold-start-backbone',
      'custom-lore-check',
    ]);

    // Chinese display name works even when UI locale is en-US.
    expect(
      filterComposerAutocompleteSkills(SAMPLE_SKILLS, '防写崩', tEn).map((s) => s.name),
    ).toEqual(['anti-collapse-guardrails-method']);
    // English display name works even when UI locale is zh-CN.
    expect(
      filterComposerAutocompleteSkills(SAMPLE_SKILLS, 'Cold Start', tZh).map((s) => s.name),
    ).toEqual(['cold-start-backbone']);
    // Matches appliesTo and description.
    expect(
      filterComposerAutocompleteSkills(SAMPLE_SKILLS, '宗门设定', tEn).map((s) => s.name),
    ).toEqual(['custom-lore-check']);
    expect(
      filterComposerAutocompleteSkills(SAMPLE_SKILLS, 'bloodline', tZh).map((s) => s.name),
    ).toEqual(['custom-lore-check']);
    expect(formatComposerSkillInvocation('six-step-method')).toBe('@skill six-step-method ');
  });
});

describe('AgentInput skill autocomplete integration', () => {
  let sendAgentMessage: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.restoreAllMocks();
    sendAgentMessage = vi.fn().mockResolvedValue(true);
    useAppStore.getState().resetAgentForProjectSwitch();
    useAppStore.setState({
      currentProject: {
        projectId: 'p1',
        name: 'Cold City',
        path: 'I:/echo/project',
        type: 'novel',
      },
    } as any);
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      agentSessionId: 'session-1',
      agentMessages: [],
      agentRunStates: {},
      pendingQuestionsBySession: {},
      pendingPassageResolveBySession: {},
      contextUsageBySession: {},
      novelChapters: [],
      openFiles: [],
      pendingAttachments: [],
      attachmentUploadStates: {},
      creativeFields: {},
      projectWritingRulesByPath: {},
      draftPreset: null,
      activeSessionRunning: false,
      sessionSwitching: false,
      agentViewReadonly: false,
      agentCreationMode: false,
      agentSkills: SAMPLE_SKILLS,
      sendAgentMessage,
      cancelAgent: vi.fn(),
      addAttachment: vi.fn(),
      removeAttachment: vi.fn(),
      uploadInboxFiles: vi.fn(),
      uploadInboxGrantedFiles: vi.fn(),
      uploadChatImages: vi.fn(),
      attachInboxMaterial: vi.fn(),
      removeAttachmentUpload: vi.fn(),
      consumeDraft: vi.fn(),
      returnToParentSession: vi.fn(),
      requestStreamReveal: vi.fn(),
      setModelConfig: vi.fn(),
      loadModelConfig: vi.fn(),
      openSettingsSection: vi.fn(),
      newAgentSession: vi.fn(),
      setAgentCreationMode: vi.fn(),
    } as any);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('opens a non-modal role="listbox" on @ / / / @skill / /skill without role="dialog" or modalStack pollution', async () => {
    const user = userEvent.setup();
    render(<AgentInput />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;

    await user.type(textarea, '@');
    const listbox = screen.getByRole('listbox');
    expect(listbox).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(useModalStackStore.getState().hasAnyModal()).toBe(false);

    // Displays localized name, @skill <code>, source badge, and single-line summary.
    expect(screen.getByText('六步法场景设计')).toBeInTheDocument();
    expect(screen.getByText('@skill six-step-method')).toBeInTheDocument();
    expect(screen.getByText('项目技能')).toBeInTheDocument();
    expect(screen.getByText('Guided scene design questioning')).toBeInTheDocument();

    // Switching to /skill filter narrows the list cleanly.
    await user.clear(textarea);
    await user.type(textarea, '/skill 骨架');
    const options = screen.getAllByRole('option');
    expect(options).toHaveLength(1);
    expect(options[0]).toHaveTextContent('冷启动·骨架先行');
    expect(options[0]).toHaveTextContent('@skill cold-start-backbone');
  });

  it('supports ArrowDown/ArrowUp navigation and Enter selection (replaces with @skill <name> , caret at end, focus kept, does not send)', async () => {
    const user = userEvent.setup();
    render(<AgentInput />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;

    await user.type(textarea, '@');
    const options = screen.getAllByRole('option');
    expect(options[0]).toHaveAttribute('aria-selected', 'true');

    await user.keyboard('{ArrowDown}');
    expect(screen.getAllByRole('option')[1]).toHaveAttribute('aria-selected', 'true');

    await user.keyboard('{ArrowUp}');
    expect(screen.getAllByRole('option')[0]).toHaveAttribute('aria-selected', 'true');

    await user.keyboard('{ArrowDown}{Enter}');
    expect(textarea.value).toBe('@skill six-step-method ');
    expect(textarea.selectionStart).toBe(textarea.value.length);
    expect(textarea.selectionEnd).toBe(textarea.value.length);
    expect(document.activeElement).toBe(textarea);
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    expect(sendAgentMessage).not.toHaveBeenCalled();

    // Pressing Enter again after selection sends normally.
    await user.keyboard('{Enter}');
    expect(sendAgentMessage).toHaveBeenCalledTimes(1);
    expect(sendAgentMessage).toHaveBeenCalledWith('@skill six-step-method');
  });

  it('supports Tab selection and mouse click selection while keeping focus', async () => {
    const user = userEvent.setup();
    render(<AgentInput />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;

    await user.type(textarea, '/cold');
    await user.keyboard('{Tab}');
    expect(textarea.value).toBe('@skill cold-start-backbone ');
    expect(document.activeElement).toBe(textarea);
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();

    await user.clear(textarea);
    await user.type(textarea, '@');
    await user.click(screen.getByRole('option', { name: /custom-lore-check/i }));
    expect(textarea.value).toBe('@skill custom-lore-check ');
    expect(document.activeElement).toBe(textarea);
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
  });

  it('closes on Escape without losing input and allows normal Enter send afterward', async () => {
    const user = userEvent.setup();
    render(<AgentInput />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;

    await user.type(textarea, '@six');
    expect(screen.getByRole('listbox')).toBeInTheDocument();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    expect(textarea.value).toBe('@six');

    await user.keyboard('{Enter}');
    expect(sendAgentMessage).toHaveBeenCalledTimes(1);
    expect(sendAgentMessage).toHaveBeenCalledWith('@six');
  });

  it('guards IME composition via compositionStart/End so Enter/Tab/Escape never hijack candidate confirmation', async () => {
    const user = userEvent.setup();
    render(<AgentInput />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;

    await user.type(textarea, '@');
    expect(screen.getByRole('listbox')).toBeInTheDocument();

    act(() => {
      textarea.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    });
    expect(screen.getByRole('listbox'), 'after compositionstart').toBeInTheDocument();
    fireEvent.keyDown(textarea, { key: 'ArrowDown' });
    expect(screen.getByRole('listbox'), 'after ArrowDown').toBeInTheDocument();
    expect(screen.getAllByRole('option')[0], 'after ArrowDown selected').toHaveAttribute(
      'aria-selected',
      'true',
    );
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(textarea.value, 'after Enter').toBe('@');
    expect(screen.getByRole('listbox'), 'after Enter listbox').toBeInTheDocument();
    fireEvent.keyDown(textarea, { key: 'Tab' });
    expect(textarea.value, 'after Tab').toBe('@');
    fireEvent.keyDown(textarea, { key: 'Escape' });
    expect(screen.getByRole('listbox'), 'after Escape').toBeInTheDocument();
    expect(sendAgentMessage).not.toHaveBeenCalled();

    act(() => {
      textarea.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    });

    // After composition ends, normal Enter on the textarea selects the highlighted skill.
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(textarea.value).toBe('@skill anti-collapse-guardrails-method ');
    expect(sendAgentMessage).not.toHaveBeenCalled();
  });

  it('guards native isComposing and keyCode 229 keydown events during IME input', async () => {
    const user = userEvent.setup();
    render(<AgentInput />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;

    await user.type(textarea, '@');
    expect(screen.getByRole('listbox')).toBeInTheDocument();

    // 1. Native isComposing=true Enter
    act(() => {
      const composingEnter = new KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperties(composingEnter, {
        isComposing: { value: true },
        keyCode: { value: 13 },
      });
      textarea.dispatchEvent(composingEnter);
    });
    expect(textarea.value, 'after isComposing Enter').toBe('@');
    expect(screen.getByRole('listbox'), 'after isComposing Enter listbox').toBeInTheDocument();
    expect(sendAgentMessage).not.toHaveBeenCalled();

    // 2. keyCode 229 Enter / ArrowDown / Tab / Escape
    for (const key of ['ArrowDown', 'Enter', 'Tab', 'Escape']) {
      act(() => {
        const evt = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
        Object.defineProperties(evt, { isComposing: { value: false }, keyCode: { value: 229 } });
        textarea.dispatchEvent(evt);
      });
      expect(textarea.value, `after 229 ${key} value`).toBe('@');
      expect(screen.getByRole('listbox'), `after 229 ${key} listbox`).toBeInTheDocument();
    }
    expect(screen.getAllByRole('option')[0]).toHaveAttribute('aria-selected', 'true');
    expect(sendAgentMessage).not.toHaveBeenCalled();
  });
});
