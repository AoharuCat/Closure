import { useEffect, useRef, useState } from 'react';
import type { DocParserV2View } from '@closure/shared-contracts';
import { Badge } from '../../../shared/components/fluent';
import { fetchResearchConfig } from '../../../shared/api/researchConfig';

type Translate = (key: string, vars?: Record<string, string | number>) => string;

/**
 * Honestly reflects live document-parsing capability for Deep Read:
 * defaults to built-in PDF text-layer parsing and upgrades to a MinerU badge
 * only when the configured MinerU engine actually reports `readiness === 'ready'`.
 */
export function DeepReadParserBadge({ t }: { t: Translate }) {
  const [parser, setParser] = useState<DocParserV2View | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    void fetchResearchConfig().then((view) => {
      if (mountedRef.current) setParser(view?.docParserV2 ?? null);
    });
    return () => {
      mountedRef.current = false;
    };
  }, []);

  if (parser?.readiness === 'ready') {
    const key =
      parser.mode === 'local'
        ? 'deepCreative.v2.scenarios.mineruLocalReadyBadge'
        : parser.mode === 'self_hosted'
          ? 'deepCreative.v2.scenarios.mineruSelfHostedReadyBadge'
          : 'deepCreative.v2.scenarios.mineruOnlineReadyBadge';
    return (
      <Badge
        appearance="tint"
        color="success"
        shape="rounded"
        data-testid="di-deep-read-parser-badge"
        data-parser-readiness={`mineru-${parser.mode}`}
      >
        {t(key)}
      </Badge>
    );
  }

  return (
    <Badge
      appearance="tint"
      color="informative"
      shape="rounded"
      data-testid="di-deep-read-parser-badge"
      data-parser-readiness="builtin-pdf"
    >
      {t('deepCreative.v2.scenarios.mineruReadyBadge')}
    </Badge>
  );
}
