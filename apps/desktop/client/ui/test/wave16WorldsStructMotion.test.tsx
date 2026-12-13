import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { useAppStore } from '../src/shared/store/appStore';
import { CreateSceneDialog } from '../src/features/structure/CreateSceneDialog';
import { ForwardForeshadowDialog } from '../src/features/structure/ForwardForeshadowDialog';
import { WorldTableDesignerDialog } from '../src/features/world-state/WorldTableDesignerDialog';
import { TimelineFileDiffDrawer } from '../src/features/timeline/TimelineFileDiffDrawer';
import {
  FILE_TREE_SPRING_MAX_CHILDREN,
  FileTreeNode,
} from '../src/features/project-tree/FileTreeNode';
import type { FileEntry } from '../src/features/project-tree/types';

function makeChildren(count: number, parentPath = '/chapters'): FileEntry[] {
  return Array.from({ length: count }, (_, idx) => ({
    name: `ch-${idx + 1}.md`,
    path: `${parentPath}/ch-${idx + 1}.md`,
    isDir: false,
  }));
}

describe('Wave 16 Stage 2 Lane 2 — exit preservation, copy feedback & large-folder motion guard', () => {
  beforeEach(() => {
    vi.stubGlobal('matchMedia', () => ({
      matches: true,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    }));
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    useAppStore.setState({
      resolvedLocale: 'en-US',
      currentProject: null,
    } as never);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('keeps CreateSceneDialog, ForwardForeshadowDialog, WorldTableDesignerDialog and TimelineFileDiffDrawer mounted across open/close transitions', async () => {
    const t = (key: string) => key;

    const createRender = render(
      <ClosureFluentProvider>
        <CreateSceneDialog
          open
          onOpenChange={vi.fn()}
          sceneGraph={undefined}
          episodes={[]}
          focusedLineId={null}
        />
      </ClosureFluentProvider>,
    );
    expect(document.querySelector('[data-dialog="structure-create-scene"]')).not.toBeNull();
    createRender.rerender(
      <ClosureFluentProvider>
        <CreateSceneDialog
          open={false}
          onOpenChange={vi.fn()}
          sceneGraph={undefined}
          episodes={[]}
          focusedLineId={null}
        />
      </ClosureFluentProvider>,
    );
    expect(document.querySelector('[data-dialog="structure-create-scene"]')).toBeNull();
    createRender.unmount();

    const forwardRender = render(
      <ClosureFluentProvider>
        <ForwardForeshadowDialog
          open
          onOpenChange={vi.fn()}
          audit={
            {
              twistNodeId: 'n1',
              twistLabel: 'Reveal',
              priorCount: 0,
              minRequired: 2,
              status: 'unfair',
              priorWindows: [],
              disguisers: [],
            } as never
          }
        />
      </ClosureFluentProvider>,
    );
    expect(document.querySelector('[data-dialog="forward-foreshadow-plant"]')).not.toBeNull();
    forwardRender.rerender(
      <ClosureFluentProvider>
        <ForwardForeshadowDialog
          open={false}
          onOpenChange={vi.fn()}
          audit={
            {
              twistNodeId: 'n1',
              twistLabel: 'Reveal',
              priorCount: 0,
              minRequired: 2,
              status: 'unfair',
              priorWindows: [],
              disguisers: [],
            } as never
          }
        />
      </ClosureFluentProvider>,
    );
    expect(document.querySelector('[data-dialog="forward-foreshadow-plant"]')).toBeNull();
    forwardRender.unmount();

    const designerRender = render(
      <ClosureFluentProvider>
        <WorldTableDesignerDialog
          open
          initialDef={null}
          onClose={vi.fn()}
          onSave={vi.fn(async () => {})}
          t={t}
        />
      </ClosureFluentProvider>,
    );
    expect(screen.getByText('worldState.systemTables.designer.createTitle')).toBeInTheDocument();
    designerRender.rerender(
      <ClosureFluentProvider>
        <WorldTableDesignerDialog
          open={false}
          initialDef={null}
          onClose={vi.fn()}
          onSave={vi.fn(async () => {})}
          t={t}
        />
      </ClosureFluentProvider>,
    );
    expect(screen.queryByText('worldState.systemTables.designer.createTitle')).toBeNull();
    designerRender.unmount();

    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const diffRender = render(
      <ClosureFluentProvider>
        <TimelineFileDiffDrawer
          open
          projectDir="/book"
          oid="abcdef123456"
          filepath="chapters/ch1.md"
          loadFileDetail={vi.fn(async () => ({
            oid: 'abcdef123456',
            filepath: 'chapters/ch1.md',
            status: 'modified',
            content: 'chapter body',
            parentContent: 'old body',
            unifiedDiff: '@@ -1 +1 @@\n-old body\n+chapter body',
            truncated: false,
          }))}
          onClose={vi.fn()}
          t={t}
        />
      </ClosureFluentProvider>,
    );

    const copyBtn = await screen.findByTestId('timeline-drawer-copy-diff');
    fireEvent.click(copyBtn);
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(copyBtn).toHaveAttribute('data-copied', 'true'));

    diffRender.rerender(
      <ClosureFluentProvider>
        <TimelineFileDiffDrawer
          open={false}
          projectDir="/book"
          oid=""
          filepath=""
          loadFileDetail={vi.fn(async () => null)}
          onClose={vi.fn()}
          t={t}
        />
      </ClosureFluentProvider>,
    );
    expect(screen.queryByTestId('timeline-file-diff-drawer')).toBeNull();
  });

  it('uses SpringCollapse for small folders (<=50 children) and static zero-animation rendering for large folders (>50 children)', () => {
    const smallFolder: FileEntry = {
      name: 'chapters',
      path: '/chapters',
      isDir: true,
      children: makeChildren(5),
    };
    const { container, rerender } = render(
      <ClosureFluentProvider>
        <div role="tree">
          <FileTreeNode
            entry={smallFolder}
            expandedPaths={new Set(['/chapters'])}
            onToggle={vi.fn()}
            selectedPath={null}
            onSelect={vi.fn()}
            dirtyPaths={new Set()}
            onContextMenu={vi.fn()}
            renamingPath={null}
            onRenameConfirm={vi.fn()}
            onRenameCancel={vi.fn()}
            creatingIn={null}
            creatingType={null}
            onCreateConfirm={vi.fn()}
            onCreateCancel={vi.fn()}
            displayNameMap={{}}
            onDropToFolder={vi.fn()}
            t={(k) => k}
          />
        </div>
      </ClosureFluentProvider>,
    );

    expect(container.querySelector('[data-ptree-motion="spring"]')).not.toBeNull();
    expect(container.querySelector('[data-ptree-motion="static"]')).toBeNull();
    expect(screen.getByText('ch-1.md')).toBeInTheDocument();

    const largeFolder: FileEntry = {
      name: 'chapters',
      path: '/chapters',
      isDir: true,
      children: makeChildren(FILE_TREE_SPRING_MAX_CHILDREN + 1),
    };
    rerender(
      <ClosureFluentProvider>
        <div role="tree">
          <FileTreeNode
            entry={largeFolder}
            expandedPaths={new Set(['/chapters'])}
            onToggle={vi.fn()}
            selectedPath={null}
            onSelect={vi.fn()}
            dirtyPaths={new Set()}
            onContextMenu={vi.fn()}
            renamingPath={null}
            onRenameConfirm={vi.fn()}
            onRenameCancel={vi.fn()}
            creatingIn={null}
            creatingType={null}
            onCreateConfirm={vi.fn()}
            onCreateCancel={vi.fn()}
            displayNameMap={{}}
            onDropToFolder={vi.fn()}
            t={(k) => k}
          />
        </div>
      </ClosureFluentProvider>,
    );

    expect(container.querySelector('[data-ptree-motion="static"]')).not.toBeNull();
    expect(container.querySelector('[data-ptree-motion="spring"]')).toBeNull();
    expect(screen.getByText(`ch-${FILE_TREE_SPRING_MAX_CHILDREN + 1}.md`)).toBeInTheDocument();
  });
});
