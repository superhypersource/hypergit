import { useEffect, type ReactNode } from 'react';
import { Button } from './Button';

export type ModalSize = 'sm' | 'md' | 'lg';

export interface ModalProps {
  open: boolean;
  onClose: () => void;
  title?: ReactNode;
  icon?: ReactNode;
  ariaLabel?: string;
  size?: ModalSize;
  className?: string;
  children: ReactNode;
}

export function Modal({
  open,
  onClose,
  title,
  icon,
  ariaLabel,
  size = 'md',
  className = '',
  children
}: ModalProps) {
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const dialogClasses = ['hg-palette', 'hg-ui-modal', `hg-ui-modal-${size}`, className]
    .filter(Boolean)
    .join(' ');

  return (
    <div
      className="hg-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={ariaLabel ?? (typeof title === 'string' ? title : undefined)}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className={dialogClasses}>
        {title !== undefined && (
          <div className="hg-ui-modal-header">
            <div className="hg-ui-modal-title-group">
              {icon}
              <span className="mono hg-ui-modal-title">{title}</span>
            </div>
            <Button variant="kbd" onClick={onClose} aria-label="Close dialog">
              ESC
            </Button>
          </div>
        )}
        {children}
      </div>
    </div>
  );
}
