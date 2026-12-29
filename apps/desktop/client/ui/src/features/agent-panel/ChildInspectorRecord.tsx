import { memo, useMemo, useState } from 'react';
import { Button } from '../../shared/components/fluent';
import { Collapsible } from '../../shared/components/Collapsible';
import {
  formatChildToolEntry,
  formatChildToolHeader,
  type ReadonlyChildEntry,
} from './childInspectorData';

const INTERNAL_PROMPT_RE = /You are the \*\*|\[执导输入\]|^\[system\]|^You are an?\s+/i;

const shouldCollapseInput = (role: string, text: string) =>
  role === 'user' && (INTERNAL_PROMPT_RE.test(text) || text.length > 180);

const DISCLOSURE = {
  className: 'closure-disclosure',
  headerClassName: 'closure-disclosure__trigger',
  bodyClassName: 'closure-disclosure__body',
  chevron: 'start' as const,
  chevronIcons: { closed: 'chevron_right', open: 'expand_more' },
  motion: false,
};

function LazyToolEntry({
  rawTool,
  t,
}: {
  rawTool: string;
  t: (key: string, vars?: Record<string, string | number>) => string;
}) {
  const [open, setOpen] = useState(false);
  const [showFull, setShowFull] = useState(false);
  const header = useMemo(() => formatChildToolHeader(rawTool, t), [rawTool, t]);
  const info = useMemo(() => (open ? formatChildToolEntry(rawTool, t) : null), [open, rawTool, t]);

  return (
    <Collapsible {...DISCLOSURE} open={open} onToggle={setOpen} header={header}>
      {info?.body ? (
        <>
          <pre>{showFull && info.fullBody ? info.fullBody : info.body}</pre>
          {info.truncated && info.fullBody && !showFull && (
            <Button appearance="subtle" size="small" onClick={() => setShowFull(true)}>
              {t('agent.batchReportExpandFull')}
            </Button>
          )}
        </>
      ) : null}
    </Collapsible>
  );
}

export const ChildInspectorRecord = memo(function ChildInspectorRecord({
  entry,
  t,
}: {
  entry: ReadonlyChildEntry;
  t: (key: string, vars?: Record<string, string | number>) => string;
}) {
  const [reasoningOpen, setReasoningOpen] = useState(false);
  const [goalOpen, setGoalOpen] = useState(false);
  const [metaOpen, setMetaOpen] = useState(false);

  return (
    <article className="agent-child-record">
      <span className="agent-child-record-role">
        {t(
          entry.role === 'user'
            ? 'agent.childRecordUser'
            : entry.role === 'assistant'
              ? 'agent.childSubagent'
              : 'agent.childRecordTool',
        )}
      </span>
      {entry.reasoning && (
        <Collapsible
          {...DISCLOSURE}
          open={reasoningOpen}
          onToggle={setReasoningOpen}
          header={t('agent.childRecordReasoning')}
        >
          {reasoningOpen ? <p>{entry.reasoning}</p> : null}
        </Collapsible>
      )}
      {entry.text &&
        (shouldCollapseInput(entry.role, entry.text) ? (
          <Collapsible
            {...DISCLOSURE}
            open={goalOpen}
            onToggle={setGoalOpen}
            header={t('workbench.child.goal')}
          >
            {goalOpen ? <p>{entry.text}</p> : null}
          </Collapsible>
        ) : (
          <p>{entry.text}</p>
        ))}
      {entry.tools?.map((tool, index) => (
        <LazyToolEntry key={index} rawTool={tool} t={t} />
      ))}
      {(entry.generatedBy || entry.nativeModel || entry.nativeEntryId) && (
        <Collapsible
          {...DISCLOSURE}
          open={metaOpen}
          onToggle={setMetaOpen}
          header={t('workbench.child.executionInfo')}
        >
          {metaOpen ? (
            <>
              {entry.nativeEntryId && (
                <p>{t('workbench.child.nativeEntry', { id: entry.nativeEntryId })}</p>
              )}
              {entry.generatedBy && (
                <>
                  <p>{t('workbench.child.route', { model: entry.generatedBy.modelId })}</p>
                  {entry.generatedBy.reportedModelIds?.map((model) => (
                    <p key={model}>{t('workbench.child.reportedModel', { model })}</p>
                  ))}
                  {entry.generatedBy.fallbackFrom?.map((from, index) => (
                    <p key={index}>
                      {t('workbench.child.fallback', {
                        model: from.modelId,
                        reason: from.reason,
                      })}
                    </p>
                  ))}
                </>
              )}
              {entry.nativeModel && (
                <p>
                  {t('workbench.child.recordedModel', {
                    model: [entry.nativeModel.provider, entry.nativeModel.model]
                      .filter(Boolean)
                      .join(' / '),
                  })}
                </p>
              )}
            </>
          ) : null}
        </Collapsible>
      )}
    </article>
  );
});
