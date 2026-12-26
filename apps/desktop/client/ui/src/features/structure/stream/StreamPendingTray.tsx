import { useState, type DragEvent } from 'react';
import type { SceneNode } from '@closure/shared-contracts';
import { Button, FluentIcon } from '../../../shared/components/fluent';
import { AppDrawer } from '../../../shared/components/shells';
import { decodeDragPayload, encodeDragPayload, SCENE_DRAG_MIME } from '../sceneGraphEditModel';
import { lineHueIndex } from '../linePalette';

export type StreamPendingTrayProps = {
  open: boolean;
  pendingNodes: readonly SceneNode[];
  lineNameById: ReadonlyMap<string, string>;
  readOnly: boolean;
  onClose: () => void;
  onSelectNode: (nodeId: string) => void;
  onUnscheduleNode: (nodeId: string) => void;
  onAssignFirstChapter: (nodeId: string) => void;
  tOr: (key: string, fallback: string, vars?: Record<string, string | number>) => string;
};

export function StreamPendingTray({
  open,
  pendingNodes,
  lineNameById,
  readOnly,
  onClose,
  onSelectNode,
  onUnscheduleNode,
  onAssignFirstChapter,
  tOr,
}: StreamPendingTrayProps) {
  const [dropActive, setDropActive] = useState(false);

  const handleDrop = (e: DragEvent) => {
    e.preventDefault();
    setDropActive(false);
    if (readOnly) return;
    const payload = decodeDragPayload(e.dataTransfer.getData(SCENE_DRAG_MIME));
    const nodeId = payload?.nodeId || e.dataTransfer.getData('text/plain');
    if (nodeId) onUnscheduleNode(nodeId);
  };

  return (
    <AppDrawer
      modalId="stream-pending-tray-drawer"
      open={open}
      onClose={onClose}
      size="sm"
      iconName="archive"
      title={tOr('structure.v3.pendingTrayTitle', '待编排场景池')}
      subtitle={tOr('structure.v3.pendingTraySub', '共 {n} 场待落章', { n: pendingNodes.length })}
      data-testid="stream-pending-tray"
    >
      <div className="stream-tray-list">
        {!readOnly && (
          <div
            className={`stream-tray-dropzone${dropActive ? ' stream-tray-dropzone--active' : ''}`}
            data-drop-target="pending-tray"
            onDragOver={(e) => {
              e.preventDefault();
              setDropActive(true);
            }}
            onDragLeave={() => setDropActive(false)}
            onDrop={handleDrop}
          >
            {tOr('structure.v3.pendingDropHint', '拖入此处可将已落章场次撤回待编排')}
          </div>
        )}

        {pendingNodes.length === 0 ? (
          <div className="stream-gutter-hdr__meta">
            {tOr('structure.v3.pendingEmpty', '暂无待编排场次')}
          </div>
        ) : (
          pendingNodes.map((node) => {
            const firstLine = node.lineTags[0] ?? '';
            const hueClass = firstLine ? `lane-hue--c${lineHueIndex(firstLine)}` : '';
            return (
              <div
                key={node.id}
                draggable={!readOnly}
                className={`stream-tray-card ${hueClass}`}
                data-pending-node-id={node.id}
                onDragStart={(e) => {
                  if (readOnly) {
                    e.preventDefault();
                    return;
                  }
                  e.dataTransfer.effectAllowed = 'move';
                  e.dataTransfer.setData(SCENE_DRAG_MIME, encodeDragPayload({ nodeId: node.id }));
                  e.dataTransfer.setData('text/plain', node.id);
                }}
              >
                <div className="stream-card__title">{node.title || node.id}</div>
                {node.summary && <div className="stream-card__summary">{node.summary}</div>}
                <div className="stream-card__meta">
                  {firstLine && (
                    <span className="stream-card__meta-item">
                      {lineNameById.get(firstLine) ?? firstLine}
                    </span>
                  )}
                  <Button
                    size="small"
                    appearance="subtle"
                    icon={<FluentIcon name="edit" width={11} height={11} />}
                    onClick={() => onSelectNode(node.id)}
                  >
                    {tOr('structure.v3.inspectBtn', '查看')}
                  </Button>
                  {!readOnly && (
                    <Button
                      size="small"
                      appearance="subtle"
                      icon={<FluentIcon name="add" width={11} height={11} />}
                      onClick={() => onAssignFirstChapter(node.id)}
                    >
                      {tOr('structure.v3.assignToCh1', '放入第 1 章')}
                    </Button>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>
    </AppDrawer>
  );
}
