import {
  forwardRef,
  type InputHTMLAttributes,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes
} from 'react';

export type InputSize = 'xs' | 'sm' | 'md';

export interface InputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'size'> {
  size?: InputSize;
  mono?: boolean;
  fullWidth?: boolean;
}

export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
  { size = 'md', mono = false, fullWidth = false, className = '', ...props },
  ref
) {
  const classes = [
    'hg-ui-input',
    `hg-ui-input-${size}`,
    mono ? 'mono' : '',
    fullWidth ? 'hg-ui-input-full' : '',
    className
  ]
    .filter(Boolean)
    .join(' ');

  return <input ref={ref} className={classes} {...props} />;
});

export interface TextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  mono?: boolean;
}

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaProps>(function Textarea(
  { mono = false, className = '', ...props },
  ref
) {
  const classes = ['hg-ui-textarea', mono ? 'mono' : '', className].filter(Boolean).join(' ');
  return <textarea ref={ref} className={classes} {...props} />;
});

export interface SelectProps extends SelectHTMLAttributes<HTMLSelectElement> {
  fullWidth?: boolean;
}

export const Select = forwardRef<HTMLSelectElement, SelectProps>(function Select(
  { fullWidth = false, className = '', ...props },
  ref
) {
  const classes = [
    'hg-repo-select',
    'hg-ui-select',
    fullWidth ? 'hg-ui-select-full' : '',
    className
  ]
    .filter(Boolean)
    .join(' ');

  return <select ref={ref} className={classes} {...props} />;
});
