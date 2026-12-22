/**
 * Wave 10 Batch 10.2 · 官方指南 / 研究文档右侧详情与全局覆写编辑器。
 * 运行于与 `<PanelShell>` 同级的 `<DetailPane>` 内，严禁再套 `<PanelShell>`。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CRAFT_TYPE_VOCAB,
  type CraftKbDocSummary,
  type CraftKbResetOverlayInput,
} from '@closure/shared-contracts';
import {
  Badge,
  Button,
  FluentIcon,
  Input,
  Select,
  Textarea,
  Tooltip,
} from '../../shared/components/fluent';
import { PanelError, PanelLoading } from '../../shared/components/panel';
import { presetHubApi } from '../../shared/api/presetHubApi';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useToastStore } from '../../shared/store/toastStore';
import { stripFrontmatter } from '../../shared/utils/frontmatter';
import { renderMarkdown } from '../../shared/utils/markdown';
import { dispatchDeepCreativeHandoff } from '../../shared/utils/deepCreativeEntryBridge';
import { craftDocSourceLabel, craftDocTypeLabel } from './CraftGuidesView';

export interface CraftGuideDetailProps {
  docId: string;
  allowAdult: boolean;
  isPinned: boolean;
  hasProject: boolean;
  onTogglePin: (docId: string) => void;
  onDocMutated: (removed?: boolean) => void;
}

export function CraftGuideDetail({
  docId,
  allowAdult,
  isPinned,
  hasProject,
  onTogglePin,
  onDocMutated,
}: CraftGuideDetailProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const currentProjectPath = useAppStore((s) => s.currentProject?.path);
  const { t } = useI18n(resolvedLocale);
  const showToast = useToastStore((s) => s.showToast);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [doc, setDoc] = useState<CraftKbDocSummary | null>(null);
  const [markdown, setMarkdown] = useState('');
  const [hasBundledOrigin, setHasBundledOrigin] = useState(false);

  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [editTitle, setEditTitle] = useState('');
  const [editCraftType, setEditCraftType] = useState('playbook');
  const [editSummary, setEditSummary] = useState('');
  const [editTags, setEditTags] = useState('');
  const [editMarkdown, setEditMarkdown] = useState('');
  const mountedRef = useRef(true);
  const reqSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqSeqRef.current += 1;
    };
  }, []);

  const loadDoc = useCallback(async () => {
    const reqSeq = ++reqSeqRef.current;
    setLoading(true);
    setError(null);
    const result = await presetHubApi.readDoc({ id: docId, allowAdult, locale: resolvedLocale });
    if (!mountedRef.current || reqSeqRef.current !== reqSeq) return;
    if (!result.found || !result.doc) {
      setDoc(null);
      setMarkdown('');
      setHasBundledOrigin(false);
      setError(result.error ?? 'not-found');
      setLoading(false);
      return;
    }
    setDoc(result.doc);
    setMarkdown(result.markdown ?? '');
    setHasBundledOrigin(
      typeof result.bundledMarkdown === 'string' && result.bundledMarkdown.length > 0,
    );
    setEditTitle(result.doc.title);
    setEditCraftType(result.doc.craftType);
    setEditSummary(result.doc.summary ?? '');
    setEditTags(result.doc.tags.join(', '));
    setEditMarkdown(stripFrontmatter(result.markdown ?? ''));
    setLoading(false);
  }, [docId, allowAdult, resolvedLocale]);

  useEffect(() => {
    setEditing(false);
    void loadDoc();
  }, [loadDoc]);

  const renderedHtml = useMemo(() => renderMarkdown(stripFrontmatter(markdown)), [markdown]);

  const handleQuoteInChat = () => {
    if (!doc) return;
    const summaryLine = doc.summary?.trim() ? `\n${doc.summary.trim()}` : '';
    const dispatched = dispatchDeepCreativeHandoff({
      target: 'leader_chat',
      sourceLabel: doc.title,
      prompt: t('craft.hub.guides.quoteInChatPrompt', {
        title: doc.title,
        id: doc.id,
        summary: summaryLine,
      }),
    });
    if (dispatched) {
      showToast(t('craft.hub.guides.quotedInChatToast', { title: doc.title }), 'success');
    }
  };

  const handleSaveOverlay = async () => {
    if (!doc || busy) return;
    const trimmedBody = editMarkdown.trim();
    if (!trimmedBody) {
      showToast(t('craft.hub.guides.overlayEmptyError'), 'warning');
      return;
    }
    setBusy(true);
    try {
      const tags = editTags
        .split(/[,，、\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await presetHubApi.saveOverlay({
        id: doc.id,
        title: editTitle.trim() || doc.title,
        craftType: editCraftType,
        ratingScope: doc.ratingScope,
        summary: editSummary.trim() || undefined,
        tags,
        markdown: trimmedBody,
      });
      if (!mountedRef.current) return;
      if (res.ok) {
        showToast(t('craft.hub.guides.overlaySavedToast'), 'success');
        setEditing(false);
        await loadDoc();
        if (mountedRef.current) onDocMutated(false);
      } else {
        showToast(t('craft.hub.guides.overlaySaveFailed', { message: res.error ?? '' }), 'error');
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleResetOverlay = async () => {
    if (!doc || busy) return;
    setBusy(true);
    try {
      const projectDir = hasProject && currentProjectPath ? currentProjectPath : undefined;
      const resetPayload: CraftKbResetOverlayInput & { locale?: string; projectDir?: string } = {
        id: doc.id,
        allowAdult,
        locale: resolvedLocale,
        ...(projectDir ? { projectDir } : {}),
      };
      const res = await presetHubApi.resetOverlay(resetPayload);
      if (!mountedRef.current) return;
      if (res.ok) {
        showToast(
          hasBundledOrigin
            ? t('craft.hub.guides.overlayResetToast')
            : t('craft.hub.guides.customDeletedToast'),
          'success',
        );
        setEditing(false);
        if (res.doc) {
          await loadDoc();
          if (mountedRef.current) onDocMutated(false);
        } else {
          onDocMutated(true);
        }
      } else {
        showToast(t('craft.hub.guides.overlayResetFailed', { message: res.error ?? '' }), 'error');
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  if (loading) {
    return (
      <div className="craft-detail-content" data-craft-guide-detail={docId}>
        <PanelLoading
          className="materials-state"
          rows={6}
          twoLine
          label={t('craft.list.loading')}
        />
      </div>
    );
  }

  if (error !== null || doc === null) {
    return (
      <div className="craft-detail-content" data-craft-guide-detail={docId}>
        <PanelError
          className="materials-state"
          title={t('craft.list.error', { message: error ?? 'not-found' })}
          onRetry={() => {
            void loadDoc();
          }}
          retryLabel={t('craft.action.refresh')}
        />
      </div>
    );
  }

  return (
    <div className="craft-detail-content craft-hub-detail" data-craft-guide-detail={doc.id}>
      <div className="craft-hub-detail-toolbar">
        <div className="craft-hub-detail-badges">
          <Badge size="small" appearance="tint" color="informative">
            {craftDocTypeLabel(doc.craftType, t)}
          </Badge>
          {(doc.hasUserOverlay || doc.source !== 'bundled') && (
            <Badge
              size="small"
              appearance={doc.hasUserOverlay ? 'filled' : 'tint'}
              color={doc.hasUserOverlay ? 'brand' : 'subtle'}
            >
              {doc.hasUserOverlay
                ? t('craft.hub.guides.overlayBadge')
                : craftDocSourceLabel(doc.source, t)}
            </Badge>
          )}
          {isPinned && (
            <Badge size="small" appearance="tint" color="brand">
              {t('craft.hub.guides.pinnedBadge')}
            </Badge>
          )}
        </div>
        <div className="craft-hub-detail-actions">
          {hasProject && (
            <>
              <Button
                type="button"
                size="small"
                appearance="secondary"
                icon={<FluentIcon name="chat" />}
                onClick={handleQuoteInChat}
                data-craft-guide-action="quote-in-chat"
                data-testid="craft-guide-quote-chat-btn"
              >
                {t('craft.hub.guides.quoteInChatAction')}
              </Button>
              <Tooltip
                label={
                  isPinned ? t('craft.hub.guides.unpinAction') : t('craft.hub.guides.pinAction')
                }
                placement="top"
              >
                <Button
                  type="button"
                  size="small"
                  appearance={isPinned ? 'primary' : 'secondary'}
                  icon={<FluentIcon name="pin" filled={isPinned} />}
                  onClick={() => onTogglePin(doc.id)}
                  data-craft-guide-action="toggle-pin"
                >
                  {isPinned ? t('craft.hub.guides.unpinAction') : t('craft.hub.guides.pinAction')}
                </Button>
              </Tooltip>
            </>
          )}
          {!editing ? (
            <Button
              type="button"
              size="small"
              appearance="secondary"
              icon={<FluentIcon name="edit" />}
              onClick={() => setEditing(true)}
              data-craft-guide-action="edit-overlay"
            >
              {t('craft.hub.guides.editOverlay')}
            </Button>
          ) : (
            <Button
              type="button"
              size="small"
              appearance="subtle"
              disabled={busy}
              onClick={() => setEditing(false)}
              data-craft-guide-action="cancel-edit"
            >
              {t('craft.hub.guides.cancelEdit')}
            </Button>
          )}
          {doc.hasUserOverlay && (
            <Button
              type="button"
              size="small"
              appearance="subtle"
              icon={<FluentIcon name="undo" />}
              disabled={busy}
              onClick={() => {
                void handleResetOverlay();
              }}
              data-craft-guide-action="reset-overlay"
            >
              {hasBundledOrigin
                ? t('craft.hub.guides.resetDefault')
                : t('craft.hub.guides.deleteCustom')}
            </Button>
          )}
        </div>
      </div>

      {editing ? (
        <div
          className="materials-form materials-form--card craft-hub-editor"
          data-craft-guide-editor="true"
        >
          <div className="materials-form-row">
            <label className="materials-form-field craft-flex-field">
              <span className="materials-form-label">{t('craft.hub.guides.fieldTitle')}</span>
              <Input
                size="small"
                className="materials-form-input-root"
                value={editTitle}
                onChange={(_e, data) => setEditTitle(data.value)}
                input={{ 'data-craft-overlay-field': 'title' } as Record<string, string>}
              />
            </label>
            <label className="materials-form-field">
              <span className="materials-form-label">{t('craft.hub.guides.fieldType')}</span>
              <Select
                className="materials-form-select"
                value={editCraftType}
                onChange={(e) => setEditCraftType(e.target.value)}
                data-craft-overlay-field="craftType"
              >
                {CRAFT_TYPE_VOCAB.map((entry) => (
                  <option key={entry.value} value={entry.value}>
                    {craftDocTypeLabel(entry.value, t)}
                  </option>
                ))}
              </Select>
            </label>
          </div>
          <label className="materials-form-field craft-wide-field">
            <span className="materials-form-label">{t('craft.hub.guides.fieldSummary')}</span>
            <Input
              size="small"
              className="materials-form-input-root"
              value={editSummary}
              onChange={(_e, data) => setEditSummary(data.value)}
              input={{ 'data-craft-overlay-field': 'summary' } as Record<string, string>}
            />
          </label>
          <label className="materials-form-field craft-wide-field">
            <span className="materials-form-label">{t('craft.hub.guides.fieldTags')}</span>
            <Input
              size="small"
              className="materials-form-input-root"
              value={editTags}
              onChange={(_e, data) => setEditTags(data.value)}
              input={{ 'data-craft-overlay-field': 'tags' } as Record<string, string>}
            />
          </label>
          <label className="materials-form-field craft-wide-field">
            <span className="materials-form-label">{t('craft.hub.guides.fieldBody')}</span>
            <Textarea
              resize="vertical"
              rows={16}
              className="materials-form-input-root craft-hub-md-textarea"
              value={editMarkdown}
              onChange={(_e, data) => setEditMarkdown(data.value)}
              textarea={{ 'data-craft-overlay-field': 'markdown' } as Record<string, string>}
            />
          </label>
          <div className="craft-hub-editor-footer">
            <Button
              type="button"
              size="small"
              appearance="primary"
              icon={<FluentIcon name="save" />}
              disabled={busy}
              onClick={() => {
                void handleSaveOverlay();
              }}
              data-craft-guide-action="save-overlay"
            >
              {busy ? t('craft.hub.guides.savingOverlay') : t('craft.hub.guides.saveOverlay')}
            </Button>
          </div>
        </div>
      ) : (
        <div className="craft-hub-reader">
          {doc.summary && <p className="craft-hub-detail-summary">{doc.summary}</p>}
          {doc.sourceUrl && (
            <p className="craft-hub-detail-meta">
              {t('craft.hub.guides.sourceUrlLabel', { url: doc.sourceUrl })}
            </p>
          )}
          <div
            className="craft-md-viewer agent-msg-md"
            data-craft-guide-markdown="true"
            dangerouslySetInnerHTML={{ __html: renderedHtml }}
          />
        </div>
      )}
    </div>
  );
}
