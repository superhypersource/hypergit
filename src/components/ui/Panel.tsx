// SPDX-License-Identifier: AGPL-3.0-or-later
import type { HTMLAttributes } from 'react';

export type PanelVariant = 'card' | 'inset' | 'pane' | 'alert' | 'success';
export type PanelPadding = 'none' | 'sm' | 'md';

export interface PanelProps extends HTMLAttributes<HTMLDivElement> {
  variant?: PanelVariant;
  padding?: PanelPadding;
}

const VARIANT_CLASS: Record<PanelVariant, string> = {
  card: 'hg-card',
  inset: 'hg-panel-inset',
  pane: 'hg-pane',
  alert: 'hg-panel-alert',
  success: 'hg-panel-success'
};

const PADDING_CLASS: Record<PanelPadding, string> = {
  none: 'hg-pad-none',
  sm: 'hg-pad-sm',
  md: 'hg-pad-md'
};

export function Panel({ variant = 'card', padding, className, ...props }: PanelProps) {
  const classes = [
    VARIANT_CLASS[variant],
    padding ? PADDING_CLASS[padding] : '',
    className
  ]
    .filter(Boolean)
    .join(' ');

  return <div className={classes} {...props} />;
}
