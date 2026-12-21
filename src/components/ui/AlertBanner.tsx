import type { HTMLAttributes, ReactNode } from 'react';

export type AlertBannerVariant = 'error' | 'success' | 'warning' | 'info';

export interface AlertBannerProps extends HTMLAttributes<HTMLDivElement> {
  variant?: AlertBannerVariant;
  compact?: boolean;
  action?: ReactNode;
  children: ReactNode;
}

export function AlertBanner({
  variant = 'error',
  compact = false,
  action,
  role,
  className = '',
  children,
  ...props
}: AlertBannerProps) {
  const computedRole = role ?? (variant === 'error' || variant === 'warning' ? 'alert' : 'status');
  const classes = [
    'hg-ui-alert',
    `hg-ui-alert-${variant}`,
    compact ? 'hg-ui-alert-compact' : '',
    action ? 'hg-ui-alert-with-action' : '',
    className
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div role={computedRole} className={classes} {...props}>
      <div className="hg-ui-alert-body">{children}</div>
      {action && <div className="hg-ui-alert-action">{action}</div>}
    </div>
  );
}
