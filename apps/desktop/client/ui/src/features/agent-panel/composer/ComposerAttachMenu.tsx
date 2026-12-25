import '../agent-composer-menus.css';
import { Fragment, memo, useEffect, useRef, useState } from 'react';
import {
  Button,
  Menu,
  MenuDivider,
  MenuGroup,
  MenuGroupHeader,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
} from '../../../shared/components/fluent';
import type { CraftCardSummary, MaterialSummary } from '@closure/shared-contracts';
import type { Attachment } from '../../../shared/types/attachment';
import { readAssetsDirectory, type DirEntry } from '../../../shared/api/assets';
import {
  hasPickImportFilesBridge,
  INBOX_UPLOAD_ACCEPT,
  listInboxFiles,
  pickImportFilesForInbox,
} from '../../../shared/api/inboxAttachments';
import { CHAT_IMAGE_ACCEPT } from '../../../shared/api/chatImages';
import { listMaterials } from '../../../shared/api/materials';
import { listCraftCards } from '../../../shared/api/craft';
import { useToastStore } from '../../../shared/store/toastStore';
import { AgentFluentIcon } from '../fluentAgentIcons';

type GrantedImportFiles = Awaited<ReturnType<typeof pickImportFilesForInbox>>;

const IMAGE_RE = /\.(png|jpe?g|webp|gif|svg)$/i;

function flattenAssetImages(entries: DirEntry[]): { name: string; rel: string }[] {
  const out: { name: string; rel: string }[] = [];
  const walk = (items: DirEntry[]) => {
    for (const e of items) {
      if (e.isDir) {
        if (Array.isArray(e.children)) walk(e.children);
        continue;
      }
      if (!IMAGE_RE.test(e.name)) continue;
      const sub = (e.path ?? `/${e.name}`).replace(/^\//, '');
      out.push({ name: e.name, rel: `assets/images/${sub}` });
    }
  };
  walk(entries);
  return out;
}

export interface ComposerAttachMenuProps {
  projectPath?: string;
  projectId?: string;
  currentProject?: unknown;
  resolvedLocale: string;
  chapters: Array<{ id: string; title?: string }>;
  openFiles: Array<{ path: string; name: string }>;
  creativeBrief?: { genre_tags?: unknown; genre?: unknown };
  projectWritingRulesByPath: Record<
    string,
    | { bookDistributionProfile?: 'public_serialized' | 'adult_native_r18' | 'dual_track_hybrid' }
    | undefined
  >;
  onAddAttachment: (att: Attachment) => void;
  onUploadInboxFiles: (files: File[]) => Promise<void> | void;
  onUploadInboxGrantedFiles: (files: GrantedImportFiles) => Promise<void> | void;
  onUploadChatImages: (files: File[]) => Promise<void> | void;
  onAttachInboxMaterial: (rel: string, name: string) => Promise<void> | void;
  t: (key: string, params?: Record<string, string | number>) => string;
}

export const ComposerAttachMenu = memo(function ComposerAttachMenu({
  projectPath,
  projectId,
  chapters,
  openFiles,
  onAddAttachment,
  onUploadInboxFiles,
  onUploadInboxGrantedFiles,
  onUploadChatImages,
  onAttachInboxMaterial,
  t,
}: ComposerAttachMenuProps) {
  const [open, setOpen] = useState(false);
  const [projectSubOpen, setProjectSubOpen] = useState(false);
  const [assetImages, setAssetImages] = useState<{ name: string; rel: string }[]>([]);
  const [inboxFiles, setInboxFiles] = useState<{ name: string; rel: string }[]>([]);
  const [menuMaterials, setMenuMaterials] = useState<MaterialSummary[]>([]);
  const [menuCraftCards, setMenuCraftCards] = useState<CraftCardSummary[]>([]);
  const uploadInputRef = useRef<HTMLInputElement>(null);
  const imageUploadInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setAssetImages([]);
    setInboxFiles([]);
    setMenuMaterials([]);
    setMenuCraftCards([]);
    setProjectSubOpen(false);
  }, [projectPath, projectId]);

  useEffect(() => {
    if (!open || !projectPath) return;
    let cancelled = false;
    void (async () => {
      try {
        const entries = await readAssetsDirectory(`${projectPath}/assets/images`);
        if (!cancelled) setAssetImages(flattenAssetImages(entries));
      } catch {
        if (!cancelled) setAssetImages([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, projectPath]);

  useEffect(() => {
    if (!open || !projectPath) return;
    let cancelled = false;
    void (async () => {
      try {
        const files = await listInboxFiles(projectPath);
        if (!cancelled) setInboxFiles(files);
      } catch {
        if (!cancelled) setInboxFiles([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, projectPath]);

  useEffect(() => {
    if (!open || !projectPath) return;
    let cancelled = false;
    void (async () => {
      try {
        const [projMats, globalMats] = await Promise.all([
          projectId
            ? listMaterials({ scope: 'project', projectId }).catch(() => [] as MaterialSummary[])
            : Promise.resolve([] as MaterialSummary[]),
          listMaterials({ scope: 'global' }).catch(() => [] as MaterialSummary[]),
        ]);
        const merged = [...projMats, ...globalMats].filter(
          (m) => m.status !== 'failed' && m.status !== 'delete-pending',
        );
        if (!cancelled) setMenuMaterials(merged.slice(0, 10));
      } catch {
        if (!cancelled) setMenuMaterials([]);
      }
      try {
        const cards = await listCraftCards({ status: 'verified' });
        if (!cancelled) setMenuCraftCards(cards.slice(0, 10));
      } catch {
        if (!cancelled) setMenuCraftCards([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, projectPath, projectId]);

  const closeAll = () => {
    setProjectSubOpen(false);
    setOpen(false);
  };

  const handleAdd = (att: Attachment) => {
    onAddAttachment(att);
    closeAll();
  };

  const handlePickUploadFiles = async () => {
    if (hasPickImportFilesBridge()) {
      closeAll();
      try {
        const picked = await pickImportFilesForInbox();
        if (picked.length > 0) void onUploadInboxGrantedFiles(picked);
      } catch {
        useToastStore.getState().showToast(t('projectTree.importFailed'), 'error');
      }
      return;
    }
    uploadInputRef.current?.click();
  };

  const handleUploadChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (files.length === 0) return;
    closeAll();
    void onUploadInboxFiles(files);
  };

  const handleImageUploadChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (files.length === 0) return;
    closeAll();
    void onUploadChatImages(files);
  };

  const projectGroups: Array<{ key: string; node: React.ReactNode }> = [];

  if (chapters.length > 0) {
    projectGroups.push({
      key: 'chapters',
      node: (
        <MenuGroup data-attach-group="chapters">
          <MenuGroupHeader className="agent-attach-section-title">
            {t('agent.attachChapter')}
          </MenuGroupHeader>
          {chapters.map((ch) => (
            <MenuItem
              key={ch.id}
              className="agent-attach-item"
              icon={<AgentFluentIcon name="description" />}
              onClick={() => handleAdd({ type: 'chapter', id: ch.id, label: ch.title || ch.id })}
            >
              {ch.title || ch.id}
            </MenuItem>
          ))}
        </MenuGroup>
      ),
    });
  }

  if (openFiles.length > 0) {
    projectGroups.push({
      key: 'openFiles',
      node: (
        <MenuGroup data-attach-group="open-files">
          <MenuGroupHeader className="agent-attach-section-title">
            {t('agent.attachFile')}
          </MenuGroupHeader>
          {openFiles.map((f) => (
            <MenuItem
              key={f.path}
              className="agent-attach-item"
              icon={<AgentFluentIcon name="insert_drive_file" />}
              onClick={() => handleAdd({ type: 'file', id: f.path, label: f.name })}
            >
              {f.name}
            </MenuItem>
          ))}
        </MenuGroup>
      ),
    });
  }

  if (inboxFiles.length > 0) {
    projectGroups.push({
      key: 'inbox',
      node: (
        <MenuGroup data-attach-group="inbox">
          <MenuGroupHeader className="agent-attach-section-title">
            {t('agent.attachInbox')}
          </MenuGroupHeader>
          {inboxFiles.map((f) => (
            <MenuItem
              key={f.rel}
              className="agent-attach-item"
              icon={<AgentFluentIcon name="markdown" />}
              onClick={() => {
                closeAll();
                void onAttachInboxMaterial(f.rel, f.name);
              }}
            >
              {f.name}
            </MenuItem>
          ))}
        </MenuGroup>
      ),
    });
  }

  if (assetImages.length > 0) {
    projectGroups.push({
      key: 'assets',
      node: (
        <MenuGroup data-attach-group="assets">
          <MenuGroupHeader className="agent-attach-section-title">
            {t('agent.attachAsset')}
          </MenuGroupHeader>
          {assetImages.map((a) => (
            <MenuItem
              key={a.rel}
              className="agent-attach-item"
              icon={<AgentFluentIcon name="image" />}
              onClick={() => handleAdd({ type: 'file', id: a.rel, label: a.name })}
            >
              {a.name}
            </MenuItem>
          ))}
        </MenuGroup>
      ),
    });
  }

  if (menuMaterials.length > 0) {
    projectGroups.push({
      key: 'materials',
      node: (
        <MenuGroup data-attach-group="materials">
          <MenuGroupHeader className="agent-attach-section-title">
            {t('agent.attachMaterialGroup')}
          </MenuGroupHeader>
          {menuMaterials.map((mat) => (
            <MenuItem
              key={mat.materialId}
              className="agent-attach-item"
              data-testid={`attach-material-${mat.materialId}`}
              icon={<AgentFluentIcon name="folder_open" />}
              onClick={() =>
                handleAdd({
                  type: 'file',
                  id: `material:${mat.materialId}`,
                  label: t('agent.attachMaterialChip', { name: mat.name }),
                })
              }
            >
              {mat.name}
            </MenuItem>
          ))}
        </MenuGroup>
      ),
    });
  }

  if (menuCraftCards.length > 0) {
    projectGroups.push({
      key: 'craft',
      node: (
        <MenuGroup data-attach-group="craft">
          <MenuGroupHeader className="agent-attach-section-title">
            {t('agent.attachCraftGroup')}
          </MenuGroupHeader>
          {menuCraftCards.map((card) => (
            <MenuItem
              key={card.cardId}
              className="agent-attach-item"
              data-testid={`attach-craft-${card.cardId}`}
              icon={<AgentFluentIcon name="style" />}
              onClick={() =>
                handleAdd({
                  type: 'file',
                  id: `craft:${card.cardId}`,
                  label: t('agent.attachCraftChip', { title: card.title }),
                })
              }
            >
              {card.title}
            </MenuItem>
          ))}
        </MenuGroup>
      ),
    });
  }

  const hasProjectContent = projectGroups.length > 0;

  return (
    <>
      <input
        ref={uploadInputRef}
        type="file"
        multiple
        accept={INBOX_UPLOAD_ACCEPT}
        className="agent-upload-file-input"
        onChange={handleUploadChange}
      />
      <input
        ref={imageUploadInputRef}
        type="file"
        multiple
        accept={CHAT_IMAGE_ACCEPT}
        className="agent-upload-file-input"
        onChange={handleImageUploadChange}
      />
      <Menu
        open={open}
        onOpenChange={(_, data) => {
          setOpen(data.open);
          if (!data.open) setProjectSubOpen(false);
        }}
        positioning={{
          position: 'above',
          align: 'start',
          offset: { mainAxis: 8 },
          autoSize: 'height',
          overflowBoundaryPadding: 12,
        }}
      >
        <MenuTrigger disableButtonEnhancement>
          <Button
            type="button"
            appearance="subtle"
            size="small"
            className="agent-panel-icon-btn composer-ghost-btn composer-attach-trigger"
            title={t('agent.attach')}
            aria-label={t('agent.attach')}
            icon={<AgentFluentIcon name="add" />}
          />
        </MenuTrigger>
        <MenuPopover className="agent-attach-menu">
          <MenuList>
            <MenuItem
              className="agent-attach-item"
              data-testid="attach-upload-file"
              icon={<AgentFluentIcon name="upload" />}
              onClick={() => void handlePickUploadFiles()}
            >
              {t('agent.attachUploadFile')}
            </MenuItem>
            <MenuItem
              className="agent-attach-item"
              data-testid="attach-upload-image"
              icon={<AgentFluentIcon name="image" />}
              onClick={() => imageUploadInputRef.current?.click()}
            >
              {t('agent.attachUploadImage')}
            </MenuItem>

            {hasProjectContent && (
              <>
                <MenuDivider />
                <Menu
                  open={projectSubOpen}
                  onOpenChange={(_, data) => setProjectSubOpen(data.open)}
                  positioning={{
                    position: 'after',
                    align: 'bottom',
                    offset: { mainAxis: 4 },
                    autoSize: 'height',
                    overflowBoundaryPadding: 12,
                  }}
                >
                  <MenuTrigger disableButtonEnhancement>
                    <MenuItem
                      className="agent-attach-item"
                      data-testid="attach-project-content-trigger"
                      icon={<AgentFluentIcon name="folder_open" />}
                    >
                      {t('agent.attachProjectContent')}
                    </MenuItem>
                  </MenuTrigger>
                  <MenuPopover
                    className="agent-attach-submenu"
                    data-testid="attach-project-content-submenu"
                  >
                    <MenuList>
                      {projectGroups.map((group, idx) => (
                        <Fragment key={group.key}>
                          {idx > 0 && <MenuDivider />}
                          {group.node}
                        </Fragment>
                      ))}
                    </MenuList>
                  </MenuPopover>
                </Menu>
              </>
            )}
          </MenuList>
        </MenuPopover>
      </Menu>
    </>
  );
});
