import { ToggleButton } from '../../shared/components/fluent';
import type { RevisionScopeChoice } from '../../shared/store/chapterReviewTypes';

export interface RevisionScopeToggleProps {
  value: RevisionScopeChoice;
  onChange: (next: RevisionScopeChoice) => void;
  disabled?: boolean;
  label: string;
  localLabel: string;
  reshapeLabel: string;
  testIdPrefix: string;
}

export function RevisionScopeToggle({
  value,
  onChange,
  disabled = false,
  label,
  localLabel,
  reshapeLabel,
  testIdPrefix,
}: RevisionScopeToggleProps) {
  return (
    <div
      className="writing-scope-toggle-row"
      role="group"
      aria-label={label}
      data-testid={`${testIdPrefix}-revision-scope`}
    >
      <span className="writing-scope-toggle-label">{label}</span>
      <ToggleButton
        size="small"
        data-testid={`${testIdPrefix}-scope-local-patch`}
        checked={value === 'local_patch'}
        disabled={disabled}
        onClick={() => onChange('local_patch')}
      >
        {localLabel}
      </ToggleButton>
      <ToggleButton
        size="small"
        data-testid={`${testIdPrefix}-scope-whole-chapter`}
        checked={value === 'whole_chapter_reshape'}
        disabled={disabled}
        onClick={() => onChange('whole_chapter_reshape')}
      >
        {reshapeLabel}
      </ToggleButton>
    </div>
  );
}
