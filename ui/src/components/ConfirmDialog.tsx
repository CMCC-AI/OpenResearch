import { useId, useRef, useState, type ReactNode } from "react";
import { m } from "../paraglide/messages.js";
import { Button, Spinner } from "./ui";
import { useDialogFocus } from "./useDialogFocus";

export function ConfirmDialog({ title, description, confirmLabel = m.confirm_default(), cancelLabel = m.confirm_cancel(), pendingLabel = m.confirm_pending(), danger = false, onConfirm, onClose }: {
  title: string;
  description: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  pendingLabel?: string;
  danger?: boolean;
  onConfirm: () => void | Promise<void>;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const descriptionId = useId();
  const [pending, setPending] = useState(false);
  const close = () => { if (!pending) onClose(); };
  useDialogFocus(ref, close);

  async function confirm() {
    if (pending) return;
    setPending(true);
    try {
      await onConfirm();
      onClose();
    } finally {
      setPending(false);
    }
  }

  return <div className="modal-backdrop fixed inset-0 z-100 flex items-center justify-center overflow-y-auto bg-modal-backdrop p-5" onClick={(event) => { if (event.target === event.currentTarget) close(); }}>
    <div ref={ref} role="alertdialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={descriptionId} tabIndex={-1}
      className="modal w-100 max-w-full rounded-xl border border-border bg-background p-6 text-text shadow-modal">
      <h2 id={titleId} className="m-0 mb-2.5 text-lg font-semibold">{title}</h2>
      <div id={descriptionId} className="text-sm leading-6 text-subtext">{description}</div>
      <div className="mt-6 flex justify-end gap-2">
        <Button data-initial-focus disabled={pending} onClick={close}>{cancelLabel}</Button>
        <Button variant={danger ? "danger" : "primary"} disabled={pending} onClick={() => void confirm()}>{pending ? <><Spinner />{pendingLabel}</> : confirmLabel}</Button>
      </div>
    </div>
  </div>;
}
