import type { HTMLAttributes, ReactNode } from 'react';

export type PanelVariant = 'card' | 'subcard' | 'danger' | 'interactive';
export type PanelLayout = 'default' | 'row' | 'stack';

export interface PanelProps extends HTMLAttributes<HTMLDivElement> {
  variant?: PanelVariant;
  layout?: PanelLayout;
  active?: boolean;
  children: ReactNode;
}

export function Panel({
  variant = 'card',
  layout = 'default',
  active = false,
  className = '',
  children,
  ...props
}: PanelProps) {
  const classes = [
    variant === 'card' ? 'hg-card' : 'hg-ui-panel-subcard',
    variant === 'danger' ? 'hg-ui-panel-danger' : '',
    variant === 'interactive' ? 'hg-ui-panel-interactive' : '',
    active ? 'active' : '',
    layout === 'row' ? 'hg-ui-panel-row' : '',
    layout === 'stack' ? 'hg-ui-panel-stack' : '',
    className
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div className={classes} {...props}>
      {children}
    </div>
  );
}
