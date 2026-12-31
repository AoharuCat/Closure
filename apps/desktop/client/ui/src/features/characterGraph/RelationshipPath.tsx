import { useState } from 'react';
import { Button, Field, Select } from '../../shared/components/fluent';
import { InlineNotice } from '../../shared/components/feedback';
import { PanelSection } from '../../shared/components/panel';
import { findGraphPath } from './domain/selectors';
import type { GraphDirection, QualifiedGraphResult } from './domain/types';
import type { GraphTranslator } from './uiTypes';

export function RelationshipPath({
  result,
  focus,
  t,
  onSelectEdge,
}: {
  result: QualifiedGraphResult;
  focus: string;
  t: GraphTranslator;
  onSelectEdge(id: string): void;
}) {
  const [target, setTarget] = useState('');
  const [direction, setDirection] = useState<GraphDirection>('outgoing');
  const [path, setPath] = useState<ReturnType<typeof findGraphPath> | null>(null);
  const name = (id: string) => result.nodes.find((node) => node.id === id)?.label ?? id;
  return (
    <PanelSection title={t('findPath')} defaultOpen={false}>
      <Field label={t('pathTarget')}>
        <Select
          value={target}
          onChange={(_, data) => {
            setTarget(data.value);
            setPath(null);
          }}
        >
          <option value="">{t('pathTarget')}</option>
          {result.nodes
            .filter((node) => node.id !== focus)
            .map((node) => (
              <option key={node.id} value={node.id}>
                {t('detailPair', { first: node.label, second: node.id })}
              </option>
            ))}
        </Select>
      </Field>
      <Field label={t('pathDirection')}>
        <Select
          value={direction}
          onChange={(_, data) => {
            if (data.value === 'outgoing' || data.value === 'incoming' || data.value === 'both') {
              setDirection(data.value);
              setPath(null);
            }
          }}
        >
          {(['outgoing', 'incoming', 'both'] as const).map((value) => (
            <option key={value} value={value}>
              {t(`path.${value}`)}
            </option>
          ))}
        </Select>
      </Field>
      <Button
        size="small"
        disabled={!target || target === focus}
        onClick={() =>
          setPath(
            findGraphPath(
              result,
              focus,
              target,
              { maxNodes: 60, maxEdges: 160, maxDepth: 4, maxWork: 400 },
              direction,
            ),
          )
        }
      >
        {t('findPath')}
      </Button>
      {path && (
        <div className="char-graph-path-result">
          <InlineNotice
            intent={path.status === 'found' ? 'success' : 'neutral'}
            compact
            animated={false}
          >
            {t(
              path.status === 'found'
                ? 'pathFound'
                : path.status === 'not-found'
                  ? 'pathMissing'
                  : 'pathIncomplete',
            )}
          </InlineNotice>
          {path.steps.length > 0 && (
            <ol>
              {path.steps.map((step, index) => {
                const edge = result.edges.find((item) => item.id === step.edgeId);
                return edge ? (
                  <li key={`${step.edgeId}:${index}`}>
                    <Button appearance="subtle" onClick={() => onSelectEdge(edge.id)}>
                      {t('detailPair', {
                        first: t('pathStep', { step: index + 1 }),
                        second: t('detailPair', {
                          first: t('endpoint', { from: name(edge.from), to: name(edge.to) }),
                          second: edge.label || t(`relation.${edge.relationType}`),
                        }),
                      })}
                      {step.traversed === 'reverse' ? ` · ${t('path.incoming')}` : ''}
                    </Button>
                  </li>
                ) : null;
              })}
            </ol>
          )}
        </div>
      )}
    </PanelSection>
  );
}
