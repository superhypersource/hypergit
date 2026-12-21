// SPDX-License-Identifier: AGPL-3.0-or-later
import type { HTMLAttributes } from 'react';

export type BadgeVariant = 'default' | 'cyan' | 'emerald' | 'rose' | 'amber' | 'violet' | 'muted';

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
  variant?: BadgeVariant;
  pill?: boolean;
  mono?: boolean;
}

const VARIANT_CLASS: Record<BadgeVariant, string> = {
  default: 'hg-badge-default',
  cyan: 'hg-badge-cyan',
  emerald: 'hg-badge-emerald',
  rose: 'hg-badge-rose',
  amber: 'hg-badge-amber',
  violet: 'hg-badge-violet',
  muted: 'hg-badge-muted'
};

export function Badge({
  variant = 'default',
  pill = false,
  mono = true,
  className,
  ...props
}: BadgeProps) {
  const classes = [
    'hg-badge',
    VARIANT_CLASS[variant],
    pill ? 'hg-badge-pill' : '',
    mono ? 'mono' : '',
    className
  ]
    .filter(Boolean)
    .join(' ');

  return <span className={classes} {...props} />;
}
