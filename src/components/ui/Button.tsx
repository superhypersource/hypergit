// SPDX-License-Identifier: AGPL-3.0-or-later
import { forwardRef, type ButtonHTMLAttributes } from 'react';

export type ButtonSize = 'xs' | 'sm' | 'md' | 'lg';
export type ButtonVariant = 'default' | 'active' | 'danger' | 'success' | 'cta' | 'violet';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  size?: ButtonSize;
  variant?: ButtonVariant;
}

const VARIANT_CLASS: Record<ButtonVariant, string> = {
  default: '',
  active: 'active',
  danger: 'danger',
  success: 'success',
  cta: 'hg-connect-cta',
  violet: 'hg-btn-violet'
};

const SIZE_CLASS: Record<ButtonSize, string> = {
  xs: 'hg-btn-xs',
  sm: 'hg-btn-sm',
  md: 'hg-btn-md',
  lg: 'hg-btn-lg'
};

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { size = 'md', variant = 'default', type = 'button', className, ...props },
  ref
) {
  const classes = ['hg-pill-btn', SIZE_CLASS[size], VARIANT_CLASS[variant], className]
    .filter(Boolean)
    .join(' ');

  return <button ref={ref} type={type} className={classes} {...props} />;
});
