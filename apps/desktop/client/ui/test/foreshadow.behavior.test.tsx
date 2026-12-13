// Real Fluent components and actual local controller. Fixture projection is never native/App acceptance.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { ForeshadowWorkspace } from '../src/features/foreshadow/ForeshadowWorkspace';
import { createPromiseDraftController } from '../src/features/foreshadow/promiseDraftState';
import { authorRead, inputFixture, occurrence, coverage } from './foreshadow.fixtures';
afterEach(cleanup);
function mount(read = authorRead(), markerSceneId?: string) {
  const controller = createPromiseDraftController();
  let id = 0;
  const view = render(
    <FluentProvider theme={webLightTheme}>
      <ForeshadowWorkspace
        projectKey="A"
        read={read}
        controller={controller}
        markerSceneId={markerSceneId}
        newId={() => `new-${++id}`}
      />
    </FluentProvider>,
  );
  return { controller, ...view };
}
function selectPromise(title = '旧钥匙') {
  fireEvent.click(screen.getByText(title).closest('[data-promise-id]')!);
}
function openPlans() {
  selectPromise();
  fireEvent.click(screen.getByRole('tab', { name: '计划' }));
}
describe('approved UI-11 renderer interactions', () => {
  it('withdraws retained inspector content immediately when a qualified selection excludes that subject', () => {
    const controller = createPromiseDraftController(),
      read = authorRead(),
      view = render(<ForeshadowWorkspace projectKey="A" read={read} controller={controller} />);
    selectPromise();
    expect(document.querySelector('.closure-foreshadow-detail')).toBeTruthy();
    const input = inputFixture();
    input.selection.promiseIds = ['q'];
    view.rerender(
      <ForeshadowWorkspace projectKey="A" read={authorRead(input, true)} controller={controller} />,
    );
    expect(document.querySelector('.closure-foreshadow-detail')).toBeNull();
    expect(screen.queryByText('旧钥匙')).toBeNull();
  });
  it('withdraws retained raw author draft fields when the same subject is read through a bounded projection', () => {
    const controller = createPromiseDraftController(),
      read = authorRead(),
      view = render(<ForeshadowWorkspace projectKey="A" read={read} controller={controller} />);
    selectPromise();
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '编辑主体说明' }));
    fireEvent.change(screen.getByRole('textbox', { name: '名称' }), {
      target: { value: '未发的未来秘密' },
    });
    const input = inputFixture();
    if (input.scope.status === 'qualified')
      input.scope.context.h = {
        kind: 'chapter-bounded',
        targetOrdinal: 1,
        includeTargetPreEdit: false,
      };
    view.rerender(
      <ForeshadowWorkspace projectKey="A" read={authorRead(input, true)} controller={controller} />,
    );
    expect(screen.queryByDisplayValue('未发的未来秘密')).toBeNull();
    expect(controller.getSnapshot().project!.subjects.p.value.title).toBe('未发的未来秘密');
  });
  it('hydrates a clean source refresh and immediately permits local editing against the new baseline', () => {
    const controller = createPromiseDraftController(),
      read = authorRead(),
      view = render(<ForeshadowWorkspace projectKey="A" read={read} controller={controller} />);
    openPlans();
    const next = structuredClone(controller.getSnapshot().project!.canonical);
    next.arrangements.push({
      id: 'new-canonical',
      promiseId: 'p',
      episodeId: 'e100',
      kind: 'advance',
      note: '新正式安排',
    });
    view.rerender(
      <ForeshadowWorkspace
        projectKey="A"
        read={{ ...read, registry: next, sourceLabel: 'v8' }}
        controller={controller}
      />,
    );
    fireEvent.click(screen.getByRole('tab', { name: '计划' }));
    expect(screen.getByText('新正式安排')).toBeTruthy();
    expect(screen.queryAllByRole('button', { name: '编辑本地安排' })).toHaveLength(3);
    expect(screen.queryAllByRole('button', { name: '移除此安排预览' })).toHaveLength(3);
    expect(screen.queryByRole('button', { name: '新增本地安排' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '新建本地伏笔' })).toBeTruthy();
    expect(controller.getSnapshot().project!.sourceChanged).toBe(false);
  });
  it('keeps overlong subject names as input without dispatching an invalid preview', () => {
    const { controller } = mount();
    fireEvent.click(screen.getByRole('button', { name: '新建本地伏笔' }));
    const long = '名'.repeat(201);
    fireEvent.change(screen.getByRole('textbox', { name: '名称' }), { target: { value: long } });
    expect(screen.getByRole('button', { name: '创建本地预览' })).toHaveProperty('disabled', true);
    expect(controller.getSnapshot().project!.preview.promises).toHaveLength(2);
    fireEvent.change(screen.getByRole('textbox', { name: '名称' }), {
      target: { value: '新合法名' },
    });
    fireEvent.click(screen.getByRole('button', { name: '创建本地预览' }));
    expect(controller.getSnapshot().project!.preview.promises).toHaveLength(3);
    selectPromise();
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '编辑主体说明' }));
    expect(screen.getByRole('textbox', { name: '名称' })).toHaveProperty('maxLength', 200);
    fireEvent.change(screen.getByRole('textbox', { name: '名称' }), { target: { value: long } });
    fireEvent.click(screen.getByRole('button', { name: '应用本地预览' }));
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(screen.getByRole('textbox', { name: '名称' })).toHaveProperty('value', long);
    expect(controller.getSnapshot().project!.preview.promises[0].title).toBe('旧钥匙');
  });
  it('renders four real columns, single selection and the shared inspector without selection radios', () => {
    const { controller } = mount();
    expect(screen.getAllByRole('columnheader').map((element) => element.textContent)).toEqual([
      '伏笔',
      '正文进展',
      '后续安排',
      '最近依据',
    ]);
    expect(screen.queryByRole('radio')).toBeNull();
    selectPromise();
    expect(screen.getByRole('complementary', { name: '伏笔详情' })).toBeTruthy();
    expect(controller.getSnapshot().project!.selectedId).toBe('p');
    fireEvent.click(screen.getByText('口头约定').closest('[data-promise-id]')!);
    expect(controller.getSnapshot().project!.selectedId).toBe('q');
    expect(screen.getAllByRole('complementary')).toHaveLength(1);
  });
  it('actually edits one arrangement, clears incompatible scene, keeps note and retains input after closing', () => {
    const { controller } = mount();
    openPlans();
    const record = document.querySelector('[data-arrangement-id="plan-a"]')!;
    fireEvent.click(within(record as HTMLElement).getByRole('button', { name: '编辑本地安排' }));
    fireEvent.change(screen.getByRole('combobox', { name: '章节' }), { target: { value: 'e100' } });
    expect(screen.getByRole('combobox', { name: '具体场景' })).toHaveProperty('value', '');
    expect(screen.getByRole('textbox', { name: '本次指示' })).toHaveProperty(
      'value',
      '保留文字指示',
    );
    expect(screen.getByText(/原场景不属于所选章节/)).toBeTruthy();
    fireEvent.change(screen.getByRole('textbox', { name: '本次指示' }), {
      target: { value: '新的中文安排' },
    });
    fireEvent.click(screen.getByRole('button', { name: '应用本地预览' }));
    expect(
      controller.getSnapshot().project!.preview.arrangements.find((row) => row.id === 'plan-a'),
    ).toMatchObject({ episodeId: 'e100', note: '新的中文安排', sceneRef: undefined });
    expect(
      controller.getSnapshot().project!.preview.arrangements.find((row) => row.id === 'plan-b')!
        .note,
    ).toBe('另一个安排');
    fireEvent.click(screen.getByRole('button', { name: '关闭详情' }));
    selectPromise();
    fireEvent.click(screen.getByRole('tab', { name: '计划' }));
    fireEvent.click(
      within(document.querySelector('[data-arrangement-id="plan-a"]')! as HTMLElement).getByRole(
        'button',
        { name: '编辑本地安排' },
      ),
    );
    expect(screen.getByRole('textbox', { name: '本次指示' })).toHaveProperty(
      'value',
      '新的中文安排',
    );
  });
  it('uses the same Promise selection for markers and retains distinct same-scene actual occurrences', () => {
    const input = inputFixture();
    occurrence(input, 'first', 'plant', 1);
    occurrence(input, 'second', 'advance', 10);
    occurrence(input, 'third', 'payoff', 20);
    coverage(input, 'partial');
    const { controller } = mount(authorRead(input, true), 'shared');
    fireEvent.click(screen.getByRole('button', { name: '旧钥匙 · 正文 · 铺设' }));
    expect(controller.getSnapshot().project!.selectedId).toBe('p');
    fireEvent.click(screen.getByRole('tab', { name: '正文依据' }));
    expect(document.querySelectorAll('[data-occurrence-id]')).toHaveLength(3);
    expect(screen.getByText('至少已观察到这些进展', { exact: false })).toBeTruthy();
  });
  it('never synthesizes source navigation and only invokes an explicitly supplied occurrence action', () => {
    const input = inputFixture();
    occurrence(input, 'first', 'plant', 1);
    coverage(input);
    const controller = createPromiseDraftController(),
      locate = vi.fn(),
      read = authorRead(input, true);
    render(
      <FluentProvider theme={webLightTheme}>
        <ForeshadowWorkspace
          projectKey="A"
          read={read}
          controller={controller}
          sourceActions={new Map([['first', { locate }]])}
        />
      </FluentProvider>,
    );
    selectPromise();
    fireEvent.click(screen.getByRole('tab', { name: '正文依据' }));
    fireEvent.click(screen.getByRole('button', { name: '查看原文' }));
    expect(locate).toHaveBeenCalledTimes(1);
  });
  it('retains Chinese composition text without Enter applying and handles Escape outside editable controls', () => {
    const { controller } = mount();
    openPlans();
    fireEvent.click(screen.getByRole('button', { name: '新增本地安排' }));
    fireEvent.change(screen.getByRole('combobox', { name: '章节' }), { target: { value: 'e100' } });
    const note = screen.getByRole('textbox', { name: '本次指示' });
    fireEvent.compositionStart(note);
    fireEvent.change(note, { target: { value: '正在输入中文' } });
    fireEvent.keyDown(note, { key: 'Enter', keyCode: 229, isComposing: true });
    expect(controller.getSnapshot().project!.preview.arrangements).toHaveLength(2);
    fireEvent.compositionEnd(note);
    fireEvent.keyDown(note, { key: 'Escape' });
    expect(controller.getSnapshot().project!.selectedId).toBe('p');
    expect(controller.getSnapshot().project!.editorId).toBeNull();
    expect(controller.getSnapshot().project!.arrangements['new-1'].value.note).toBe('正在输入中文');
    fireEvent.keyDown(screen.getByRole('tab', { name: '计划' }), { key: 'Escape' });
    expect(controller.getSnapshot().project!.selectedId).toBeNull();
  });
  it('distinguishes real read failure, absence, known empty and filtered no matches', () => {
    const controller = createPromiseDraftController(),
      read = authorRead(),
      view = render(
        <ForeshadowWorkspace
          projectKey="A"
          read={{ status: 'error', message: 'broken' }}
          controller={controller}
        />,
      );
    expect(screen.getByText('读取失败')).toBeTruthy();
    expect(screen.queryByText('当前读取没有伏笔条目')).toBeNull();
    view.rerender(
      <ForeshadowWorkspace projectKey="A" read={{ status: 'absent' }} controller={controller} />,
    );
    expect(screen.getByText('尚未登记伏笔台账')).toBeTruthy();
    view.rerender(
      <ForeshadowWorkspace
        projectKey="A"
        read={{ ...read, registry: { promises: [] } }}
        controller={controller}
      />,
    );
    expect(screen.getByText('当前读取没有伏笔条目')).toBeTruthy();
    view.rerender(<ForeshadowWorkspace projectKey="A" read={read} controller={controller} />);
    fireEvent.change(screen.getByRole('textbox', { name: '搜索伏笔' }), {
      target: { value: '不存在' },
    });
    expect(screen.getByText('没有匹配的伏笔')).toBeTruthy();
  });
  it('keeps local preview and inverse transport-free with an explicitly unavailable commit', () => {
    const transport = vi.fn();
    Object.assign(window, {
      closureDesktop: { invoke: transport, setting: { syncField: transport } },
    });
    const { controller } = mount();
    openPlans();
    fireEvent.click(
      within(document.querySelector('[data-arrangement-id="plan-a"]')! as HTMLElement).getByRole(
        'button',
        { name: '移除此安排预览' },
      ),
    );
    expect(controller.getSnapshot().project!.preview.arrangements).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: '撤销本地预览' }));
    expect(controller.getSnapshot().project!.preview.arrangements).toHaveLength(2);
    expect(screen.getByRole('button', { name: '提交到作品' })).toHaveProperty('disabled', true);
    expect(transport).not.toHaveBeenCalled();
  });
  it('handles genuine keyboard row selection with Fluent single selection', () => {
    const { controller } = mount();
    const row = document.querySelector('[data-promise-id="p"]')! as HTMLElement;
    act(() => row.focus());
    fireEvent.keyDown(row, { key: ' ', code: 'Space', charCode: 32 });
    expect(controller.getSnapshot().project!.selectedId).toBe('p');
  });
  it('retains creation input per project while A-B-A switching exposes no other project draft', () => {
    const read = authorRead(),
      controller = createPromiseDraftController();
    const tree = (projectKey: string) => (
      <FluentProvider theme={webLightTheme}>
        <ForeshadowWorkspace projectKey={projectKey} read={read} controller={controller} />
      </FluentProvider>
    );
    const view = render(tree('A'));
    fireEvent.click(screen.getByRole('button', { name: '新建本地伏笔' }));
    fireEvent.change(screen.getByRole('textbox', { name: '名称' }), {
      target: { value: '甲作品未发' },
    });
    view.rerender(tree('B'));
    expect(screen.queryByRole('textbox', { name: '名称' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '新建本地伏笔' }));
    expect(screen.getByRole('textbox', { name: '名称' })).toHaveProperty('value', '');
    view.rerender(tree('A'));
    expect(screen.getByRole('textbox', { name: '名称' })).toHaveProperty('value', '甲作品未发');
  });
  it('shows failed latest attempt while retaining still-qualified positive observations', () => {
    const input = inputFixture();
    occurrence(input, 'first', 'plant', 1);
    coverage(input, 'partial');
    input.latestAttempt = { status: 'failed' };
    mount(authorRead(input, true));
    expect(screen.getByText('最近提取失败')).toBeTruthy();
    expect(screen.getByText('至少已观察到这些进展')).toBeTruthy();
  });
  it('retires an input checkpoint on unavailable read while retaining its project draft for reopen', () => {
    const read = authorRead(),
      controller = createPromiseDraftController();
    const view = render(<ForeshadowWorkspace projectKey="A" read={read} controller={controller} />);
    openPlans();
    fireEvent.click(screen.getByRole('button', { name: '新增本地安排' }));
    fireEvent.change(screen.getByRole('textbox', { name: '本次指示' }), {
      target: { value: '暂存' },
    });
    const key = controller.getSnapshot().project!.editorId!,
      checkpoint = controller.captureInput(key, 'p', 'arrangement');
    view.rerender(
      <ForeshadowWorkspace
        projectKey="A"
        read={{ status: 'unavailable' }}
        controller={controller}
      />,
    );
    expect(controller.acknowledgeInput(checkpoint, 'arrangement')).toBe(false);
    expect(screen.queryByRole('complementary')).toBeNull();
    view.rerender(<ForeshadowWorkspace projectKey="A" read={read} controller={controller} />);
    expect(controller.getSnapshot().project!.arrangements[key].value.note).toBe('暂存');
  });
  it('requests an explicit scope choice without recomputing or fabricating a new qualified view', () => {
    const read = authorRead(),
      controller = createPromiseDraftController(),
      onChange = vi.fn();
    render(
      <ForeshadowWorkspace
        projectKey="A"
        read={read}
        controller={controller}
        scopeControl={{
          value: 'current',
          options: [
            { value: 'current', label: '本次读取' },
            { value: 'requested', label: '请求另一范围' },
          ],
          onChange,
        }}
      />,
    );
    fireEvent.change(screen.getByRole('combobox', { name: '正文范围' }), {
      target: { value: 'requested' },
    });
    expect(onChange).toHaveBeenCalledExactlyOnceWith('requested');
    expect(screen.getByText('旧钥匙')).toBeTruthy();
    expect(controller.getSnapshot().project!.canonical.promises[0].title).toBe('旧钥匙');
  });
  it('distinguishes historical arrangement presence from effective scene binding', () => {
    const input = inputFixture();
    occurrence(input, 'first', 'plant', 1);
    coverage(input);
    if (input.registry.status === 'available')
      input.registry.value.arrangements![0].episodeId = 'removed-chapter';
    mount(authorRead(input, true));
    selectPromise();
    fireEvent.click(screen.getByRole('tab', { name: '正文依据' }));
    const reference = screen.getByText(/历史安排关联/);
    expect(reference.textContent).toContain('安排记录仍在');
    expect(reference.textContent).not.toContain('已关联场景');
    fireEvent.click(screen.getByRole('tab', { name: '计划' }));
    expect(
      within(document.querySelector('[data-arrangement-id="plan-a"]')! as HTMLElement).getByText(
        /目标待重新关联/,
      ),
    ).toBeTruthy();
  });
});
