/**
 * Shared Form Accessibility Primitives for hypergit (WCAG 2.2 Level A)
 * Mirrors @superhypersource/form-a11y-contract/react using --hg-* semantic CSS custom properties.
 */

import {
  forwardRef,
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
  useId
} from 'react';

export function mergeDescribedBy(
  ...values: Array<string | false | null | undefined>
): string | undefined {
  const seen = new Set<string>();
  const ordered: string[] = [];

  for (const value of values) {
    if (!value) continue;
    for (const token of value.trim().split(/\s+/)) {
      if (!token || seen.has(token)) continue;
      seen.add(token);
      ordered.push(token);
    }
  }

  return ordered.length > 0 ? ordered.join(' ') : undefined;
}

export interface FieldErrorProps {
  id?: string;
  message?: string | null;
  className?: string;
}

export function FieldError({ id, message, className = '' }: FieldErrorProps) {
  const hasMessage = Boolean(message);
  return (
    <div
      id={hasMessage ? id : undefined}
      role="alert"
      aria-atomic="true"
      className={hasMessage ? `hg-form-error ${className}`.trim() : 'hg-sr-only'}
    >
      {hasMessage ? message : null}
    </div>
  );
}

export interface FormFieldProps {
  htmlFor: string;
  label: ReactNode;
  hint?: ReactNode;
  hintId?: string;
  error?: string | null;
  errorId?: string;
  className?: string;
  children: ReactNode;
}

export function FormField({
  htmlFor,
  label,
  hint,
  hintId,
  error,
  errorId,
  className = '',
  children
}: FormFieldProps) {
  return (
    <div className={`hg-form-field ${className}`.trim()}>
      <label htmlFor={htmlFor} className="hg-form-label">
        {label}
      </label>
      {children}
      {hint && (
        <div id={hintId} className="hg-form-hint">
          {hint}
        </div>
      )}
      <FieldError id={errorId} message={error} />
    </div>
  );
}

export interface FormSelectProps extends SelectHTMLAttributes<HTMLSelectElement> {
  label: string;
  hint?: string;
  error?: string | null;
}

export const FormSelect = forwardRef<HTMLSelectElement, FormSelectProps>(function FormSelect(
  {
    label,
    hint,
    error,
    id,
    className = '',
    'aria-describedby': ariaDescribedBy,
    'aria-invalid': ariaInvalid,
    children,
    ...props
  },
  ref
) {
  const generatedId = useId();
  const controlId = id ?? generatedId;
  const hintId = `${controlId}-hint`;
  const errorId = `${controlId}-error`;
  const describedBy = mergeDescribedBy(
    ariaDescribedBy,
    error ? errorId : undefined,
    hint ? hintId : undefined
  );

  return (
    <FormField
      htmlFor={controlId}
      label={label}
      hint={hint}
      hintId={hintId}
      error={error}
      errorId={errorId}
    >
      <select
        ref={ref}
        id={controlId}
        aria-invalid={error ? true : ariaInvalid}
        aria-describedby={describedBy}
        className={`hg-repo-select hg-form-control ${error ? 'hg-form-control-invalid' : ''} ${className}`.trim()}
        {...props}
      >
        {children}
      </select>
    </FormField>
  );
});

export interface FormTextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  label: string;
  hint?: string;
  error?: string | null;
}

export const FormTextarea = forwardRef<HTMLTextAreaElement, FormTextareaProps>(function FormTextarea(
  {
    label,
    hint,
    error,
    id,
    className = '',
    'aria-describedby': ariaDescribedBy,
    'aria-invalid': ariaInvalid,
    ...props
  },
  ref
) {
  const generatedId = useId();
  const controlId = id ?? generatedId;
  const hintId = `${controlId}-hint`;
  const errorId = `${controlId}-error`;
  const describedBy = mergeDescribedBy(
    ariaDescribedBy,
    error ? errorId : undefined,
    hint ? hintId : undefined
  );

  return (
    <FormField
      htmlFor={controlId}
      label={label}
      hint={hint}
      hintId={hintId}
      error={error}
      errorId={errorId}
    >
      <textarea
        ref={ref}
        id={controlId}
        aria-invalid={error ? true : ariaInvalid}
        aria-describedby={describedBy}
        className={`hg-form-textarea hg-form-control ${error ? 'hg-form-control-invalid' : ''} ${className}`.trim()}
        {...props}
      />
    </FormField>
  );
});

export interface FormInputProps extends InputHTMLAttributes<HTMLInputElement> {
  label?: string;
  hint?: string;
  error?: string | null;
}

export const FormInput = forwardRef<HTMLInputElement, FormInputProps>(function FormInput(
  {
    label,
    hint,
    error,
    id,
    className = '',
    'aria-describedby': ariaDescribedBy,
    'aria-invalid': ariaInvalid,
    ...props
  },
  ref
) {
  const generatedId = useId();
  const controlId = id ?? generatedId;
  const hintId = `${controlId}-hint`;
  const errorId = `${controlId}-error`;
  const describedBy = mergeDescribedBy(
    ariaDescribedBy,
    error ? errorId : undefined,
    hint ? hintId : undefined
  );

  const inputEl = (
    <input
      ref={ref}
      id={controlId}
      aria-invalid={error ? true : ariaInvalid}
      aria-describedby={describedBy}
      className={`hg-form-input hg-form-control ${error ? 'hg-form-control-invalid' : ''} ${className}`.trim()}
      {...props}
    />
  );

  if (!label) {
    return (
      <>
        {inputEl}
        {hint && (
          <div id={hintId} className="hg-form-hint">
            {hint}
          </div>
        )}
        <FieldError id={errorId} message={error} />
      </>
    );
  }

  return (
    <FormField
      htmlFor={controlId}
      label={label}
      hint={hint}
      hintId={hintId}
      error={error}
      errorId={errorId}
    >
      {inputEl}
    </FormField>
  );
});
