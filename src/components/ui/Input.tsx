// SPDX-License-Identifier: AGPL-3.0-or-later
import { forwardRef, type InputHTMLAttributes } from 'react';

export type InputSize = 'sm' | 'md' | 'lg';
export type InputVariant = 'default' | 'ghost';

export interface InputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'size'> {
  size?: InputSize;
  variant?: InputVariant;
  mono?: boolean;
}

const SIZE_CLASS: Record<InputSize, string> = {
  sm: 'hg-input-sm',
  md: 'hg-input-md',
  lg: 'hg-input-lg'
};

export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
  { size = 'md', variant = 'default', mono = false, className, ...props },
  ref
) {
  const classes = [
    variant === 'ghost' ? 'hg-input-ghost' : 'hg-input',
    variant === 'default' ? SIZE_CLASS[size] : '',
    mono ? 'mono' : '',
    className
  ]
    .filter(Boolean)
    .join(' ');

  return <input ref={ref} className={classes} {...props} />;
});
