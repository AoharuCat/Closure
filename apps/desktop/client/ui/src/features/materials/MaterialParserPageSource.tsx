import { useEffect, useRef, useState } from 'react';
import type {
  DocumentParseAssetView,
  DocumentParseJobView,
  DocumentParsePage,
  DocumentParseTarget,
} from '@closure/shared-contracts';
import { Button, ProgressBar } from '../../shared/components/fluent';
import { PanelError } from '../../shared/components/panel';
import { getDocumentParseAsset } from '../../shared/api/documentParse';

type Translate = (key: string, vars?: Record<string, string | number>) => string;

export function MaterialParserPageSource({
  target,
  job,
  page,
  t,
}: {
  target: DocumentParseTarget;
  job: DocumentParseJobView;
  page: DocumentParsePage;
  t: Translate;
}) {
  const [image, setImage] = useState<DocumentParseAssetView | null>(null);
  const [imageError, setImageError] = useState(false);
  const [imageBusy, setImageBusy] = useState(false);
  const [wholePageImage, setWholePageImage] = useState(false);
  const imageRead = useRef(0);
  const currentPage = useRef(page);
  useEffect(
    () => () => {
      imageRead.current++;
    },
    [],
  );
  useEffect(() => {
    currentPage.current = page;
  }, [page]);
  const loadImage = async (token: string, wholePage = false) => {
    const request = ++imageRead.current;
    setImageBusy(true);
    setImage(null);
    setImageError(false);
    try {
      const value = await getDocumentParseAsset(target, job.jobId, token);
      if (request !== imageRead.current) return;
      const selected = currentPage.current;
      const currentRelation = wholePage
        ? selected.previewAssetToken === token
        : selected.blocks.some((block) => block.assetToken === token);
      if (!currentRelation) return;
      const mismatchedPage =
        value.pageIndex !== undefined && value.pageIndex !== selected.pageIndex;
      if (
        value.sourceByteHash !== job.sourceByteHash ||
        mismatchedPage ||
        (wholePage && value.pageIndex === undefined)
      ) {
        setImageError(true);
        return;
      }
      setImage(value);
      setWholePageImage(wholePage);
    } catch {
      if (request === imageRead.current) setImageError(true);
    } finally {
      if (request === imageRead.current) setImageBusy(false);
    }
  };
  return (
    <section
      className="materials-parser-source"
      aria-label={t('materials.parser.sourcePage', { page: page.displayPage })}
    >
      <div className="materials-parser-source-text">
        <h4>{t('materials.parser.sourcePage', { page: page.displayPage })}</h4>
        {page.blocks.length === 0 && <p>{t('materials.parser.noPageText')}</p>}
        {page.blocks.map((block) => (
          <div key={block.id} className="materials-parser-block">
            {block.text !== undefined && <p className="materials-parser-text">{block.text}</p>}
            <p className="form-field-hint">
              {block.bbox &&
              (block.coordinateSpace === 'pdf-points' || block.coordinateSpace === 'normalized')
                ? t(
                    block.coordinateSpace === 'normalized'
                      ? 'materials.parser.normalizedRegion'
                      : 'materials.parser.region',
                    { bounds: block.bbox.join(', ') },
                  )
                : t('materials.parser.pageOnly')}
            </p>
            {block.confidence !== undefined && (
              <p className="form-field-hint">
                {t('materials.parser.confidence', { value: block.confidence })}
              </p>
            )}
            {block.assetToken && (
              <Button
                size="small"
                disabled={imageBusy}
                onClick={() => {
                  void loadImage(block.assetToken!);
                }}
              >
                {t('materials.parser.viewFigure')}
              </Button>
            )}
          </div>
        ))}
      </div>
      <div className="materials-parser-source-image">
        {page.previewAssetToken ? (
          <Button
            disabled={imageBusy}
            onClick={() => {
              void loadImage(page.previewAssetToken!, true);
            }}
          >
            {t('materials.parser.viewPageImage')}
          </Button>
        ) : (
          <p className="form-field-hint">{t('materials.parser.noPageImage')}</p>
        )}
        {imageBusy && <ProgressBar aria-label={t('materials.parser.loadingImage')} />}
        {imageError && <PanelError title={t('materials.parser.imageFailed')} />}
        {image && (
          <img
            src={image.dataUrl}
            loading="lazy"
            decoding="async"
            alt={t(
              wholePageImage ? 'materials.parser.sourceImage' : 'materials.parser.figureImage',
              { page: page.displayPage },
            )}
          />
        )}
      </div>
    </section>
  );
}
