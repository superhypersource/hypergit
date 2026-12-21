// SPDX-License-Identifier: AGPL-3.0-or-later
import { useEffect, type CSSProperties, type ReactNode } from 'react';

export interface DialogProps {
  open: boolean;
  onClose: () => void;
  ariaLabel?: string;
  title?: ReactNode;
  maxWidth?: number | string;
  panelClassName?: string;
  panelStyle?: CSSProperties;
  children: ReactNode;
}

export function Dialog({
  open,
  onClose,
  ariaLabel,
  title,
  maxWidth,
  panelClassName,
  panelStyle,
  children
}: DialogProps) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, onClose]);

  if (!open) return null;

  const panelClasses = ['hg-palette', title ? 'hg-dialog-surface' : '', panelClassName]
    .filter(Boolean)
    .join(' ');

  const mergedPanelStyle: CSSProperties | undefined =
    maxWidth !== undefined || panelStyle ? { maxWidth, ...panelStyle } : undefined;

  return (
    <div
      className="hg-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={ariaLabel}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className={panelClasses} style={mergedPanelStyle}>
        {title !== undefined && (
          <div className="hg-dialog-header">
            <div className="hg-dialog-title">{title}</div>
            <button type="button" className="hg-kbd" onClick={onClose} aria-label="Close dialog">
              ESC
            </button>
          </div>
        )}
        {children}
      </div>
    </div>
  );
}
