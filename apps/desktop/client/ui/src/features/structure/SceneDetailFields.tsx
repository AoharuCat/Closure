import {
  memo,
  useEffect,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  buildCascadeCleanupForScene,
  scanDeleteImpactForScene,
  type SceneEdge,
  type SceneGraph,
} from '@closure/shared-contracts';
import {
  Button,
  FluentIcon,
  Input,
  Menu,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
  Select,
  Tooltip,
} from '../../shared/components/fluent';
import { PanelHeaderAction } from '../../shared/components/panel';
import { useAppStore } from '../../shared/store/appStore';
import { useStructureStore } from '../../shared/store/structureStore';
import {
  applyCascadeCleanupFields,
  buildDeleteImpactSnapshotFromStore,
  formatDeleteImpactSummary,
} from '../../shared/utils/deleteImpactCleanup';
import { DeleteConfirmDialog } from '../model-settings/DeleteConfirmDialog';
import { buildRemoveSceneActions } from './sceneGraphEditModel';
import { StructureIcon } from './structureIcons';
import { CUSTOM_SENTINEL, type Translate } from './sceneDetailHelpers';
import { openOrCreateChapterForEpisode } from '../outline/episodeWritingBridge';

// ── 分节：标题 + ⓘ 提示（Tooltip，键盘可聚焦）──

export const SceneDetailSection = memo(function SceneDetailSection({
  id,
  title,
  hint,
  children,
}: {
  id: string;
  title: string;
  hint: string;
  children: ReactNode;
}) {
  return (
    <section className="scene-detail-pane__section" data-section={id}>
      <h3 className="scene-detail-pane__section-title">
        <span>{title}</span>
        <SceneDetailSectionHint text={hint} />
      </h3>
      {children}
    </section>
  );
});

export const SceneDetailSectionHint = memo(function SceneDetailSectionHint({
  text,
}: {
  text: string;
}) {
  return (
    <Tooltip label={text} multiline>
      <span
        className="scene-detail-pane__hint"
        role="img"
        tabIndex={0}
        aria-label={text}
        data-role="section-hint"
      >
        <FluentIcon name="info" />
      </span>
    </Tooltip>
  );
});

// ── 叙事枚举字段：词表 select + 自定义自由输入 ──

export type SceneDetailEnumFieldProps = {
  id: string;
  fieldKey: string;
  label: string;
  value: string | undefined;
  vocab: ReadonlyArray<{ value: string; gloss: string }>;
  customDraft: string | null;
  onSetCustomDraft: (v: string | null) => void;
  onCommit: (v: string | undefined) => void;
  customLabel: string;
  unsetLabel: string;
  vocabTitle: string;
  disabled?: boolean;
};

/**
 * 词表是先验非门禁：select = 未设置 + 词表值 + 词表外的存量值 + 「自定义…」；自定义
 * 切自由输入（Enter / blur 提交非空值，Esc 回退 select 且不冒泡关栏）。commit-once
 * 锁：Enter / Esc 同步卸载输入框后个别引擎补派的 blur 不再二次提交；锁随新一轮
 * 自定义输入重新武装。存量值恰为哨兵时不再渲染附加 option（防双枚同值）。
 */
export const SceneDetailEnumField = memo(function SceneDetailEnumField({
  id,
  fieldKey,
  label,
  value,
  vocab,
  customDraft,
  onSetCustomDraft,
  onCommit,
  customLabel,
  unsetLabel,
  vocabTitle,
  disabled = false,
}: SceneDetailEnumFieldProps) {
  const inVocab = vocab.some((v) => v.value === value);
  const commitLockRef = useRef(false);
  useEffect(() => {
    if (customDraft !== null) commitLockRef.current = false;
  }, [customDraft]);

  let control: ReactNode;
  if (customDraft !== null) {
    const commit = () => {
      if (commitLockRef.current) return;
      commitLockRef.current = true;
      const trimmed = customDraft.trim();
      onSetCustomDraft(null);
      if (trimmed !== '' && trimmed !== value) onCommit(trimmed);
    };
    const cancel = () => {
      if (commitLockRef.current) return;
      commitLockRef.current = true;
      onSetCustomDraft(null);
    };
    control = (
      <Input
        id={id}
        type="text"
        size="small"
        data-field={`${fieldKey}-custom`}
        value={customDraft}
        autoFocus
        disabled={disabled}
        readOnly={disabled}
        placeholder={value ?? customLabel}
        onChange={(e) => onSetCustomDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === 'Enter') commit();
          if (e.key === 'Escape') {
            e.stopPropagation();
            cancel();
          }
        }}
      />
    );
  } else {
    control = (
      <Select
        id={id}
        size="small"
        data-field={fieldKey}
        title={vocabTitle}
        value={value ?? ''}
        disabled={disabled}
        onChange={(e) => {
          const v = e.target.value;
          if (v === CUSTOM_SENTINEL) {
            onSetCustomDraft('');
            return;
          }
          onCommit(v === '' ? undefined : v);
        }}
      >
        <option value="">{unsetLabel}</option>
        {vocab.map((v) => (
          <option key={v.value} value={v.value} title={v.gloss}>
            {v.value}
          </option>
        ))}
        {value !== undefined && !inVocab && value !== CUSTOM_SENTINEL && (
          <option value={value}>{value}</option>
        )}
        <option value={CUSTOM_SENTINEL}>{customLabel}</option>
      </Select>
    );
  }
  return (
    <div className="scene-detail-pane__field">
      <label className="scene-detail-pane__label" htmlFor={id}>
        {label}
      </label>
      {control}
    </div>
  );
});

export interface SceneWriteBridgeActionsProps {
  resolvedWriteEpisode: { id: string; index: number; title: string } | undefined;
  hasMatchedWritingChapter: boolean;
  agentRunActive: boolean;
  isSandboxShowcase: boolean;
  t: Translate;
}

export const SceneWriteBridgeActions = memo(function SceneWriteBridgeActions({
  resolvedWriteEpisode,
  hasMatchedWritingChapter,
  agentRunActive,
  isSandboxShowcase,
  t,
}: SceneWriteBridgeActionsProps) {
  if (!resolvedWriteEpisode) return null;
  return (
    <div
      className="scene-detail-pane__write-bridge"
      role="group"
      aria-label={t('sceneDetail.writeBridgeLabel')}
    >
      <Button
        appearance="outline"
        size="small"
        icon={<FluentIcon name="edit" />}
        data-testid="scene-detail-open-writing"
        onClick={() => {
          void openOrCreateChapterForEpisode({
            episode: resolvedWriteEpisode,
            action: hasMatchedWritingChapter ? 'open' : 'create',
            t,
          });
        }}
      >
        {t(
          hasMatchedWritingChapter ? 'sceneDetail.openChapterBtn' : 'sceneDetail.createChapterBtn',
        )}
      </Button>
      <Button
        appearance="subtle"
        size="small"
        icon={<FluentIcon name="sparkle" />}
        data-testid="scene-detail-ai-draft"
        disabled={agentRunActive || isSandboxShowcase}
        title={agentRunActive ? t('sceneDetail.aiBusy') : undefined}
        onClick={() => {
          void openOrCreateChapterForEpisode({
            episode: resolvedWriteEpisode,
            action: 'ai_draft',
            t,
          });
        }}
      >
        {t('sceneDetail.aiDraftBtn')}
      </Button>
    </div>
  );
});

export interface SceneDetailHeaderProps {
  titleInputRef: RefObject<HTMLInputElement | null>;
  nodeId: string;
  titleText: string;
  identity: string;
  isSandboxShowcase: boolean;
  onChangeTitle: (value: string) => void;
  onKeyDown: (e: ReactKeyboardEvent) => void;
  onLocate: () => void;
  onCopyId: () => void;
  onOpenDelete: () => void;
  onClose: () => void;
  t: Translate;
}

export const SceneDetailHeader = memo(function SceneDetailHeader({
  titleInputRef,
  nodeId,
  titleText,
  identity,
  isSandboxShowcase,
  onChangeTitle,
  onKeyDown,
  onLocate,
  onCopyId,
  onOpenDelete,
  onClose,
  t,
}: SceneDetailHeaderProps) {
  return (
    <div className="closure-panel__header closure-detail-pane__header scene-detail-pane__header">
      <div className="closure-detail-pane__title-row scene-detail-pane__title-row">
        <div className="closure-detail-pane__title">
          <Input
            ref={titleInputRef}
            className="closure-detail-pane__title-input scene-detail-pane__title"
            appearance="filled-lighter"
            data-field="title"
            value={titleText}
            placeholder={nodeId}
            readOnly={isSandboxShowcase}
            onChange={(e) => onChangeTitle(e.target.value)}
            onKeyDown={onKeyDown}
            aria-label={t('sceneDetail.titleField')}
          />
        </div>
        <div className="closure-panel__actions closure-detail-pane__actions scene-detail-pane__actions">
          <PanelHeaderAction
            icon={<StructureIcon name="locate" />}
            label={t('sceneDetail.locate')}
            data-action="locate"
            onClick={onLocate}
          />
          <Menu positioning="below-end">
            <MenuTrigger disableButtonEnhancement>
              <PanelHeaderAction
                icon={<FluentIcon name="more" />}
                label={t('sceneDetail.more')}
                data-action="more"
              />
            </MenuTrigger>
            <MenuPopover>
              <MenuList>
                <MenuItem
                  icon={<FluentIcon name="copy" />}
                  data-action="copy-scene-id"
                  onClick={onCopyId}
                >
                  {t('sceneDetail.copyId')}
                </MenuItem>
                {!isSandboxShowcase && (
                  <MenuItem
                    icon={<FluentIcon name="delete" />}
                    className="closure-menu-item--danger"
                    data-action="delete-scene"
                    onClick={onOpenDelete}
                  >
                    {t('sceneDetail.deleteScene')}
                  </MenuItem>
                )}
              </MenuList>
            </MenuPopover>
          </Menu>
          <PanelHeaderAction
            icon={<FluentIcon name="close" />}
            label={t('sceneDetail.close')}
            data-action="close"
            onClick={onClose}
          />
        </div>
      </div>
      <p
        className="closure-detail-pane__meta scene-detail-pane__identity"
        data-meta="identity"
        title={identity}
      >
        {identity}
      </p>
    </div>
  );
});

export interface SceneDetailDeleteDialogProps {
  open: boolean;
  nodeId: string;
  sceneGraph: SceneGraph;
  touchingEdges: SceneEdge[];
  applyActions: (actions: ReturnType<typeof buildRemoveSceneActions>) => Promise<boolean>;
  onDeleted: () => void;
  onCancel: () => void;
  t: Translate;
}

export const SceneDetailDeleteDialog = memo(function SceneDetailDeleteDialog({
  open,
  nodeId,
  sceneGraph,
  touchingEdges,
  applyActions,
  onDeleted,
  onCancel,
  t,
}: SceneDetailDeleteDialogProps) {
  const description = (() => {
    const baseDesc =
      touchingEdges.length > 0
        ? t('sceneDetail.deleteDescEdges', { n: touchingEdges.length })
        : t('sceneDetail.deleteDescPlain');
    if (!open) return baseDesc;
    const impact = scanDeleteImpactForScene(
      buildDeleteImpactSnapshotFromStore(useAppStore.getState()),
      nodeId,
    );
    const impactNotice = formatDeleteImpactSummary(impact, t);
    return impactNotice ? `${baseDesc}\n\n${impactNotice}` : baseDesc;
  })();

  return (
    <DeleteConfirmDialog
      open={open}
      title={t('sceneDetail.deleteScene')}
      description={description}
      confirmLabel={t('sceneDetail.deleteConfirm')}
      cancelLabel={t('sceneDetail.deleteCancel')}
      onConfirm={async () => {
        const scope = useAppStore.getState().sceneGraphEpoch;
        const cleanupSnapshot = buildDeleteImpactSnapshotFromStore(useAppStore.getState());
        const cleanup = buildCascadeCleanupForScene(cleanupSnapshot, nodeId);
        if (
          !(await applyActions(buildRemoveSceneActions(sceneGraph, nodeId))) ||
          useAppStore.getState().sceneGraphEpoch !== scope
        )
          return;
        const postState = useAppStore.getState();
        const hasExtraSceneGraphCleanup =
          cleanup.removedIds.planIds.length > 0 ||
          cleanup.impact.details.some(
            (d) =>
              d.bucket === 'scene_graph' &&
              d.id !== nodeId &&
              !touchingEdges.some((e) => e.id === d.id),
          );
        applyCascadeCleanupFields(cleanup.changedFields, postState.updateField, {
          skipFields: hasExtraSceneGraphCleanup ? [] : ['scene_graph'],
        });
        if (useStructureStore.getState().selectedNodeId !== nodeId) return;
        onDeleted();
      }}
      onCancel={onCancel}
    />
  );
});
