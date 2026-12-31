import { lazy, Suspense } from 'react';
import { PanelEmpty, PanelLoading, PanelSection } from '../../shared/components/panel';
import { ContentTransition } from '../../shared/components/motion';
import type { CanvasGraph, CytoscapeFactory, Point } from './engine/cytoscapeAdapter';
import type { GraphLayout, QualifiedGraphResult } from './domain/types';
import { CharacterRelationsTableView } from './CharacterRelationsTableView';
import type { GraphStageViewMode } from './CharacterGraphTopBar';
import type { GraphTranslator } from './uiTypes';

const GraphCanvas = lazy(() => import('./GraphCanvas').then((m) => ({ default: m.GraphCanvas })));

export interface CharacterGraphStageProps {
  viewMode: GraphStageViewMode;
  canvas: CanvasGraph;
  avatars: ReadonlyMap<string, string>;
  layoutView: GraphLayout;
  dualActive: boolean;
  autoFitKey?: string;
  highlightNodeId: string | null;
  showIsolated: boolean;
  isolatedCount: number;
  onToggleIsolated: () => void;
  engine?: CytoscapeFactory;
  themeKey: string;
  effectiveResult: QualifiedGraphResult;
  selectedEdgeId: string | null;
  search: string;
  onSelectNode: (nodeId: string) => void;
  onSelectEdge: (edgeId: string) => void;
  onClearSelection: () => void;
  onMoveNode: (nodeId: string, point: Point) => void;
  onMoveViewport: (viewport: { x: number; y: number; zoom: number }) => void;
  t: GraphTranslator;
}

/**
 * Main viewport stage: toggles seamlessly between 100%-height GraphCanvas and
 * wide-screen CharacterRelationsTableView (zero relation list squeezed under canvas).
 */
export function CharacterGraphStage(props: CharacterGraphStageProps) {
  const { t, effectiveResult } = props;

  return (
    <section
      className="closure-character-graph__main char-graph-stage"
      aria-label={t('relationships')}
    >
      <ContentTransition
        transitionKey={props.viewMode}
        distance={0}
        className="char-graph-stage__inner"
      >
        {props.viewMode === 'graph' ? (
          <div className="char-graph-canvas-pane">
            {props.canvas.nodes.length === 0 ? (
              <PanelEmpty title={t('emptyPeople')} decorated={false} />
            ) : (
              <Suspense fallback={<PanelLoading label={t('loading')} />}>
                <GraphCanvas
                  graph={props.canvas}
                  avatars={props.avatars}
                  positions={props.layoutView.positions}
                  viewport={props.dualActive ? undefined : props.layoutView.viewport}
                  autoFitKey={props.autoFitKey}
                  highlightNodeId={props.highlightNodeId}
                  showIsolated={props.showIsolated}
                  isolatedCount={props.isolatedCount}
                  onToggleIsolated={props.onToggleIsolated}
                  dualLegend={props.dualActive}
                  factory={props.engine}
                  themeKey={props.themeKey}
                  t={t}
                  callbacks={{
                    selectNode: props.onSelectNode,
                    selectEdge: props.onSelectEdge,
                    clearSelection: props.onClearSelection,
                    moveNode: props.onMoveNode,
                    moveViewport: props.onMoveViewport,
                  }}
                />
              </Suspense>
            )}
            {effectiveResult.diagnostics.length > 0 && (
              <div className="char-graph-diag-dock">
                <PanelSection title={t('diagnostics')} defaultOpen={false}>
                  <ul>
                    {effectiveResult.diagnostics.map((item, index) => {
                      const message =
                        item.code === 'orphan-endpoint'
                          ? t('orphanEndpoint')
                          : ['missing-card', 'ambiguous', 'deprecated'].includes(item.code)
                            ? t(`node.${item.code}`)
                            : item.message;
                      const identity = item.nodeId ?? item.edgeId;
                      return (
                        <li key={index}>
                          {identity
                            ? t('detailPair', { first: message, second: identity })
                            : message}
                        </li>
                      );
                    })}
                  </ul>
                </PanelSection>
              </div>
            )}
          </div>
        ) : (
          <CharacterRelationsTableView
            result={effectiveResult}
            selectedEdgeId={props.selectedEdgeId}
            search={props.search}
            onSelectEdge={props.onSelectEdge}
            t={t}
          />
        )}
      </ContentTransition>
    </section>
  );
}
