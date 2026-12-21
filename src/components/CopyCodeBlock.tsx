import { useCallback, useEffect, useRef, useState } from 'react';
import { CheckIcon, CopyIcon } from './Icons';

export interface CopyCodeBlockProps {
  text: string;
  label?: string;
  variant?: 'block' | 'inline';
  maxHeight?: number;
  fontSize?: number;
  copyLabel?: string;
}

export function formatCliCommand(cliCommand: string): string {
  const trimmed = cliCommand.trim();
  if (trimmed.startsWith('npx @superhypersource/hypergit')) {
    return trimmed;
  }
  if (trimmed === 'hypergit') {
    return 'npx @superhypersource/hypergit';
  }
  if (trimmed.startsWith('hypergit ')) {
    return `npx @superhypersource/hypergit ${trimmed.slice('hypergit '.length)}`;
  }
  return trimmed;
}

function fallbackCopyText(text: string): boolean {
  if (typeof document === 'undefined') return false;
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.top = '-9999px';
  textarea.style.left = '-9999px';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);

  const selection = document.getSelection();
  const previousRange =
    selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;

  textarea.focus();
  textarea.select();

  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }

  document.body.removeChild(textarea);
  if (previousRange && selection) {
    selection.removeAllRanges();
    selection.addRange(previousRange);
  }
  return ok;
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return fallbackCopyText(text);
    }
  }
  return fallbackCopyText(text);
}

export function CopyCodeBlock({
  text,
  label,
  variant = 'block',
  maxHeight,
  fontSize,
  copyLabel = 'Copy'
}: CopyCodeBlockProps) {
  const [status, setStatus] = useState<'idle' | 'copied' | 'error'>('idle');
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    setStatus('idle');
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, [text]);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const handleCopy = useCallback(async () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
    }
    const ok = await copyTextToClipboard(text);
    setStatus(ok ? 'copied' : 'error');
    timerRef.current = window.setTimeout(() => {
      setStatus('idle');
      timerRef.current = null;
    }, 2000);
  }, [text]);

  const buttonText =
    status === 'copied' ? 'Copied' : status === 'error' ? 'Copy failed' : copyLabel;

  const copyButton = (
    <button
      type="button"
      className={`hg-copy-btn ${status === 'copied' ? 'copied' : status === 'error' ? 'error' : ''}`}
      onClick={() => void handleCopy()}
      aria-label={label ? `Copy ${label}` : 'Copy to clipboard'}
      title={status === 'copied' ? 'Copied to clipboard' : 'Copy to clipboard'}
    >
      {status === 'copied' ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
      <span>{buttonText}</span>
    </button>
  );

  if (variant === 'inline') {
    return (
      <div className="hg-copy-inline">
        <code
          className="hg-copy-inline-code mono"
          style={fontSize ? { fontSize } : undefined}
        >
          {text}
        </code>
        {copyButton}
      </div>
    );
  }

  return (
    <div className="hg-copy-block">
      <div className="hg-copy-block-header">
        {label ? <span className="hg-metric-label">{label}</span> : <span />}
        {copyButton}
      </div>
      <pre
        className="hg-pre-terminal hg-copy-block-pre hg-scroll-region"
        tabIndex={0}
        role="region"
        aria-label={label ?? 'Code block'}
        style={{
          ...(maxHeight ? { maxHeight } : {}),
          ...(fontSize ? { fontSize } : {})
        }}
      >
        {text}
      </pre>
    </div>
  );
}
