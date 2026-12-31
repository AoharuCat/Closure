import { useId, useMemo, useState } from 'react';
import { FluentIcon, Button } from '../../shared/components/fluent';
import { CollapseMotion } from '../../shared/components/motion';
import { useAppStore } from '../../shared/store/appStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { stripFrontmatter } from '../../shared/utils/frontmatter';
import './file-editor/editor-overhaul.css';

export type HeadingEntry = { level: number; text: string; line: number; index: number };

export function extractHeadings(content: string): HeadingEntry[] {
  const result: HeadingEntry[] = [];
  const body = stripFrontmatter(content);
  const bodyOffsetLines =
    content.length > body.length
      ? content.slice(0, content.length - body.length).split('\n').length - 1
      : 0;
  const lines = body.split('\n');
  let headingIdx = 0;
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(/^(#{1,6})\s+(.+)/);
    if (match) {
      result.push({
        level: match[1].length,
        text: match[2].trim(),
        line: i + bodyOffsetLines,
        index: headingIdx++,
      });
    }
  }
  return result;
}

export function DocOutline({
  content,
  onJump,
}: {
  content: string;
  onJump?: (line: number) => void;
}) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);
  const [collapsed, setCollapsed] = useState(true);
  const navId = useId();
  const headings = useMemo(() => extractHeadings(content), [content]);

  if (headings.length <= 1) return null;

  const toggleLabel = collapsed
    ? t('writing.docOutline.toggleExpand')
    : t('writing.docOutline.toggleCollapse');

  return (
    <div className={`doc-outline${collapsed ? ' doc-outline--collapsed' : ''}`}>
      <button
        type="button"
        className="doc-outline-toggle"
        aria-expanded={!collapsed}
        aria-controls={!collapsed ? navId : undefined}
        aria-label={toggleLabel}
        title={toggleLabel}
        onClick={() => setCollapsed(!collapsed)}
      >
        <FluentIcon
          name="chevronRight"
          className={`editor-collapse-chevron-right${!collapsed ? ' is-open' : ''}`}
        />
      </button>
      <CollapseMotion visible={!collapsed}>
        <div id={navId} className="editor-collapse-motion">
          <nav className="doc-outline-list" aria-label={t('writing.docOutline.navAria')}>
            {headings.map((h, i) => (
              <Button
                appearance="transparent"
                size="small"
                key={i}
                type="button"
                className="doc-outline-item"
                style={{ paddingLeft: `${(h.level - 1) * 0.6 + 0.4}rem` }}
                onClick={() => onJump?.(h.line)}
                title={h.text}
              >
                {h.text}
              </Button>
            ))}
          </nav>
        </div>
      </CollapseMotion>
    </div>
  );
}
