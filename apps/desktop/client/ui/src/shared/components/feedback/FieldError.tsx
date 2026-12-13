import type { HTMLAttributes, ReactNode } from 'react';
import { FluentIcon } from '../fluent';
import './feedback.css';

export interface FieldErrorProps extends HTMLAttributes<HTMLDivElement> {
  /** Compact inline error message. Renders nothing when null/undefined/empty. */
  children: ReactNode;
}

/**
 * Compact localized micro-error row (`role="alert"`, `14px` error FluentIcon + `12px` `--error` text).
 * Intended for forms, attachment chips, cards, and drawer inline validation.
 */
export function FieldError({ children, className, role = 'alert', ...rest }: FieldErrorProps) {
  if (children === null || children === undefined || children === false || children === '') {
    return null;
  }

  return (
    <div
      {...rest}
      role={role}
      className={['closure-field-error', className ?? ''].filter(Boolean).join(' ')}
    >
      <span className="closure-field-error__icon" aria-hidden="true">
        <FluentIcon name="error" />
      </span>
      <span className="closure-field-error__text">{children}</span>
    </div>
  );
}
