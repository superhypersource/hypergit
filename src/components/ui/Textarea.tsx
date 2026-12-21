// SPDX-License-Identifier: AGPL-3.0-or-later
import { forwardRef, type TextareaHTMLAttributes } from 'react';

export interface TextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  mono?: boolean;
}

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaProps>(function Textarea(
  { mono = false, className, ...props },
  ref
) {
  const classes = ['hg-textarea', mono ? 'mono' : '', className].filter(Boolean).join(' ');

  return <textarea ref={ref} className={classes} {...props} />;
});
