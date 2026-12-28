// Copy a text to the clipboard; says "Copied" for a moment.
import React, { useEffect, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';

export default function CopyButton({ text, label = 'Copy', className = 'btn btn-secondary btn-sm', iconOnly = false, title }) {
  const [state, setState] = useState('');
  const timer = useRef(0);
  useEffect(() => () => clearTimeout(timer.current), []);

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setState('Copied');
    } catch {
      setState('Select and copy it by hand'); // clipboard blocked by the browser
    }
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setState(''), 2000);
  }

  return (
    <button type="button" className={className} onClick={copy} title={title || label} aria-label={iconOnly ? (state || title || label) : undefined}>
      {state === 'Copied' ? <Check size={14} /> : <Copy size={14} />}{!iconOnly && ` ${state || label}`}
    </button>
  );
}
