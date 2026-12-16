import React, { useEffect, useRef, useState } from 'react';

const CONFIRM_MS = 5000;

/**
 * Inline two-step confirm for removing a single camera image:
 * Remove → Confirm remove? → runs onConfirm().
 */
export default function RemovePhotoButton({
  disabled = false,
  busyLabel = 'Removing…',
  idleLabel = 'Remove',
  confirmLabel = 'Confirm remove?',
  onConfirm,
  className = '',
}) {
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const timerRef = useRef(null);

  useEffect(() => () => clearTimeout(timerRef.current), []);

  function resetArm() {
    clearTimeout(timerRef.current);
    setArmed(false);
  }

  async function handleClick(event) {
    event?.preventDefault?.();
    event?.stopPropagation?.();
    if (busy || disabled) return;
    if (!armed) {
      setArmed(true);
      clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setArmed(false), CONFIRM_MS);
      return;
    }

    resetArm();
    setBusy(true);
    try {
      await onConfirm?.();
    } finally {
      setBusy(false);
    }
  }

  return (
    <button
      type="button"
      className={`block text-[10px] leading-tight disabled:opacity-50 ${
        armed ? 'text-red-300 font-medium hover:underline' : 'text-red-400/80 hover:underline'
      } ${className}`}
      disabled={busy || disabled}
      onClick={handleClick}
    >
      {busy ? busyLabel : armed ? confirmLabel : idleLabel}
    </button>
  );
}
