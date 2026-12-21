import type { SVGProps } from 'react';

export interface IconProps {
  size?: number;
  label?: string;
}

export interface HypergitLogoProps extends SVGProps<SVGSVGElement> {
  label?: string;
}

function getIconAccessibilityProps(label?: string): SVGProps<SVGSVGElement> {
  const trimmedLabel = label?.trim();
  if (trimmedLabel) {
    return {
      role: 'img',
      'aria-label': trimmedLabel,
      focusable: 'false',
    };
  }
  return {
    'aria-hidden': true,
    focusable: 'false',
  };
}

export function HypergitLogo({ label, ...props }: HypergitLogoProps) {
  const hasExplicitAria = Boolean(label?.trim() || props['aria-label'] || props['aria-labelledby']);
  const a11yProps: SVGProps<SVGSVGElement> = hasExplicitAria
    ? {
        role: props.role ?? 'img',
        ...(label?.trim() ? { 'aria-label': label.trim() } : {}),
        focusable: 'false',
      }
    : {
        'aria-hidden': true,
        focusable: 'false',
      };

  return (
    <svg viewBox="0 0 64 64" fill="none" width={20} height={20} {...a11yProps} {...props}>
      <rect x="2" y="2" width="60" height="60" rx="12" fill="#090B0F" stroke="#1E293B" strokeWidth="2.5" />
      <path d="M20 16V48" stroke="#22D3EE" strokeWidth="3.2" strokeLinecap="round" />
      <path d="M20 26C20 26 28 26 34 22C39 18.667 44 18 44 18" stroke="#A78BFA" strokeWidth="3.2" strokeLinecap="round" />
      <path d="M20 38C20 38 30 38 36 42C40 44.667 44 46 44 46" stroke="#34D399" strokeWidth="3.2" strokeLinecap="round" />
      <circle cx="20" cy="16" r="4" fill="#090B0F" stroke="#22D3EE" strokeWidth="2.5" />
      <circle cx="20" cy="32" r="4.5" fill="#22D3EE" />
      <circle cx="20" cy="48" r="4" fill="#090B0F" stroke="#22D3EE" strokeWidth="2.5" />
      <circle cx="44" cy="18" r="4" fill="#090B0F" stroke="#A78BFA" strokeWidth="2.5" />
      <circle cx="44" cy="46" r="4" fill="#090B0F" stroke="#34D399" strokeWidth="2.5" />
    </svg>
  );
}

export function BranchIcon({ size = 16, label }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      {...getIconAccessibilityProps(label)}
    >
      <circle cx="6" cy="6" r="2.5" />
      <circle cx="6" cy="18" r="2.5" />
      <circle cx="18" cy="8" r="2.5" />
      <path d="M6 8.5v7" />
      <path d="M18 10.5c0 4-6 4-12 5" />
    </svg>
  );
}

export function DiffIcon({ size = 16, label }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      {...getIconAccessibilityProps(label)}
    >
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M12 4v16" />
      <path d="M6.5 9.5h3M8 8v3" />
      <path d="M14.5 14.5h3" />
    </svg>
  );
}

export function ShieldIcon({ size = 16, label }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      {...getIconAccessibilityProps(label)}
    >
      <path d="M12 3l7 3v6c0 4.5-3 7.8-7 9-4-1.2-7-4.5-7-9V6l7-3z" />
      <path d="M9.5 12.2l1.8 1.8 3.5-3.8" />
    </svg>
  );
}

export function McpIcon({ size = 16, label }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      {...getIconAccessibilityProps(label)}
    >
      <rect x="4" y="4" width="6" height="6" rx="1.5" />
      <rect x="14" y="14" width="6" height="6" rx="1.5" />
      <path d="M10 7h4a3 3 0 0 1 3 3v4" />
      <path d="M7 10v4a3 3 0 0 0 3 3h4" />
    </svg>
  );
}

export function TerminalIcon({ size = 16, label }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      {...getIconAccessibilityProps(label)}
    >
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M7 9l3 3-3 3" />
      <path d="M12.5 15h4.5" />
    </svg>
  );
}

export function SearchIcon({ size = 16, label }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      {...getIconAccessibilityProps(label)}
    >
      <circle cx="11" cy="11" r="7" />
      <path d="M20 20l-3.5-3.5" />
    </svg>
  );
}

export function PrIcon({ size = 16, label }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      {...getIconAccessibilityProps(label)}
    >
      <circle cx="6" cy="6" r="2.5" />
      <circle cx="6" cy="18" r="2.5" />
      <circle cx="18" cy="18" r="2.5" />
      <path d="M6 8.5v7" />
      <path d="M18 15.5V9a3 3 0 0 0-3-3h-3" />
      <path d="M14 4l-2 2 2 2" />
    </svg>
  );
}

export function CopyIcon({ size = 16, label }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      {...getIconAccessibilityProps(label)}
    >
      <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </svg>
  );
}

export function CheckIcon({ size = 16, label }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      {...getIconAccessibilityProps(label)}
    >
      <polyline points="20 6 9 17 4 12" />
    </svg>
  );
}
