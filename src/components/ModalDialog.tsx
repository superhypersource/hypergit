import {
  useEffect,
  useId,
  useRef,
  type CSSProperties,
  type ReactNode,
  type RefObject
} from 'react';

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])'
].join(', ');

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const candidates = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  return candidates.filter((el) => {
    if (el.getAttribute('aria-hidden') === 'true') return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    return el.getClientRects().length > 0;
  });
}

export interface ModalDialogProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  titleIcon?: ReactNode;
  initialFocusRef?: RefObject<HTMLElement | null>;
  maxWidth?: number;
  panelStyle?: CSSProperties;
  children: ReactNode;
}

export function ModalDialog({
  open,
  onClose,
  title,
  titleIcon,
  initialFocusRef,
  maxWidth,
  panelStyle,
  children
}: ModalDialogProps) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;

    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const dialogEl = dialogRef.current;
    if (dialogEl) {
      const target = initialFocusRef?.current;
      if (target && dialogEl.contains(target)) {
        target.focus();
      } else {
        const focusables = getFocusableElements(dialogEl);
        if (focusables.length > 0) {
          focusables[0].focus();
        } else {
          dialogEl.focus();
        }
      }
    }

    const handleKeyDown = (e: KeyboardEvent) => {
      const currentDialog = dialogRef.current;
      if (!currentDialog) return;

      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
        return;
      }

      if (e.key === 'Tab') {
        const focusables = getFocusableElements(currentDialog);
        if (focusables.length === 0) {
          e.preventDefault();
          currentDialog.focus();
          return;
        }

        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement as HTMLElement | null;

        if (e.shiftKey) {
          if (!active || active === first || !currentDialog.contains(active)) {
            e.preventDefault();
            last.focus();
          }
        } else if (!active || active === last || !currentDialog.contains(active)) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    document.addEventListener('keydown', handleKeyDown, true);

    return () => {
      document.removeEventListener('keydown', handleKeyDown, true);
      const prev = previousFocusRef.current;
      previousFocusRef.current = null;
      if (prev) {
        queueMicrotask(() => {
          if (prev.isConnected && !document.querySelector('[role="dialog"]')) {
            prev.focus();
          }
        });
      }
    };
  }, [open, initialFocusRef]);

  if (!open) return null;

  return (
    <div
      className="hg-modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="hg-palette"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        style={{
          ...(maxWidth ? { maxWidth } : null),
          ...panelStyle
        }}
      >
        <div className="hg-modal-header">
          <h2 id={titleId} className="hg-modal-title mono">
            {titleIcon}
            <span>{title}</span>
          </h2>
          <button
            type="button"
            className="hg-modal-close"
            aria-label="Close dialog"
            title="Close dialog (Esc)"
            onClick={onClose}
          >
            <span aria-hidden="true">×</span>
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}
