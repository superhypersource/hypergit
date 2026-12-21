import type { HTMLAttributes, ReactNode } from 'react';

export type BadgeVariant = 'neutral' | 'cyan' | 'emerald' | 'rose' | 'amber' | 'violet';
export type BadgeSize = 'xs' | 'sm';

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
  variant?: BadgeVariant;
  size?: BadgeSize;
  mono?: boolean;
  pill?: boolean;
  uppercase?: boolean;
  children: ReactNode;
}

export function Badge({
  variant = 'neutral',
  size = 'sm',
  mono = true,
  pill = false,
  uppercase = false,
  className = '',
  children,
  ...props
}: BadgeProps) {
  const classes = [
    'hg-ui-badge',
    `hg-ui-badge-${variant}`,
    `hg-ui-badge-${size}`,
    mono ? 'mono' : '',
    pill ? 'hg-ui-badge-pill' : '',
    uppercase ? 'hg-ui-badge-upper' : '',
    className
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <span className={classes} {...props}>
      {children}
    </span>
  );
}
