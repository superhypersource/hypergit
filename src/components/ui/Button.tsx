import type { ButtonHTMLAttributes } from 'react';

export type ButtonVariant =
  | 'default'
  | 'primary'
  | 'cta'
  | 'danger'
  | 'success'
  | 'violet'
  | 'ghost'
  | 'chip'
  | 'kbd';

export type ButtonSize = 'xs' | 'sm' | 'md' | 'lg';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  active?: boolean;
  fullWidth?: boolean;
}

export function Button({
  variant = 'default',
  size = 'md',
  active = false,
  fullWidth = false,
  className = '',
  type = 'button',
  ...props
}: ButtonProps) {
  const classes = [
    variant === 'chip'
      ? 'hg-ref-chip'
      : variant === 'kbd'
        ? 'hg-kbd hg-kbd-btn'
        : variant === 'ghost'
          ? 'hg-ui-btn-ghost'
          : 'hg-pill-btn hg-ui-btn',
    variant === 'primary' ? 'active' : '',
    variant === 'cta' ? 'hg-connect-cta' : '',
    variant === 'danger' ? 'danger' : '',
    variant === 'success' ? 'success' : '',
    variant === 'violet' ? 'hg-btn-violet' : '',
    active ? 'active' : '',
    variant !== 'chip' && variant !== 'kbd' && variant !== 'ghost' ? `hg-ui-btn-${size}` : '',
    fullWidth ? 'hg-ui-btn-full' : '',
    className
  ]
    .filter(Boolean)
    .join(' ');

  return <button type={type} className={classes} {...props} />;
}
