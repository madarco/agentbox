'use client';

// Building blocks the (iam) and (user) pages share: the page frame, a form in
// a dialog, a confirmation dialog, and the role badge.

import { useState, type FormEvent, type ReactNode } from 'react';
import type { Icon } from '@/components/icons';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogIcon,
  DialogTitle,
} from '@/components/ui/dialog';
import { getRoleDisplayName, type MemberRole } from '@/lib/permissions';
import { cn } from '@/lib/utils';

export function errorMessage(e: unknown): string {
  if (e && typeof e === 'object' && 'message' in e && typeof e.message === 'string') {
    return e.message;
  }
  return String(e);
}

export function SettingsPage({
  title,
  intro,
  action,
  children,
}: {
  title: string;
  intro: ReactNode;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="mx-auto w-full max-w-[1080px] px-8 pb-16 pt-8 max-sm:px-4">
      <div className="flex items-start gap-4 max-sm:flex-wrap">
        <div className="min-w-0 flex-1">
          <h1 className="text-[25px] font-semibold leading-tight tracking-[-0.025em]">{title}</h1>
          <div className="mt-1.5 text-sm text-muted-foreground">{intro}</div>
        </div>
        {action ? <div className="flex-none">{action}</div> : null}
      </div>
      {children}
    </div>
  );
}

export function ErrorLine({ children }: { children: ReactNode }) {
  if (!children) return null;
  return (
    <div role="alert" className="font-mono text-xs text-red-400">
      {children}
    </div>
  );
}

export function RoleBadge({ role }: { role: MemberRole }) {
  return (
    <Badge
      variant={role === 'member' ? 'outline' : 'secondary'}
      className={cn(role === 'owner' && 'text-[var(--green-ink,inherit)]')}
    >
      {getRoleDisplayName(role)}
    </Badge>
  );
}

/**
 * A form in a dialog. `onSubmit` throws to show its error and keep the dialog
 * open; it resolves to close it.
 */
export function FormDialog({
  icon: IconComp,
  title,
  description,
  submitLabel,
  busyLabel,
  canSubmit = true,
  destructive,
  onClose,
  onSubmit,
  children,
}: {
  icon: Icon;
  title: string;
  description?: ReactNode;
  submitLabel: string;
  busyLabel?: string;
  canSubmit?: boolean;
  destructive?: boolean;
  onClose: () => void;
  onSubmit: () => Promise<void>;
  children?: ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (ev: FormEvent) => {
    ev.preventDefault();
    if (busy || !canSubmit) return;
    setBusy(true);
    setError(null);
    try {
      await onSubmit();
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  };
  return (
    <Dialog onClose={busy ? () => {} : onClose}>
      <DialogHeader>
        <DialogIcon>
          <IconComp />
        </DialogIcon>
        <div className="min-w-0 pr-6">
          <DialogTitle>{title}</DialogTitle>
          {description ? <DialogDescription>{description}</DialogDescription> : null}
        </div>
      </DialogHeader>
      <form onSubmit={(ev) => void submit(ev)}>
        <DialogBody className="flex flex-col gap-3">
          {children}
          <ErrorLine>{error}</ErrorLine>
        </DialogBody>
        <DialogFooter>
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            size="sm"
            variant={destructive ? 'destructive' : 'default'}
            disabled={busy || !canSubmit}
          >
            {busy ? (busyLabel ?? `${submitLabel}…`) : submitLabel}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

/** A dialog that only shows something (a link, codes) and closes. */
export function InfoDialog({
  icon: IconComp,
  title,
  description,
  onClose,
  children,
  closeLabel = 'Done',
}: {
  icon: Icon;
  title: string;
  description?: ReactNode;
  onClose: () => void;
  children: ReactNode;
  closeLabel?: string;
}) {
  return (
    <Dialog onClose={onClose}>
      <DialogHeader>
        <DialogIcon>
          <IconComp />
        </DialogIcon>
        <div className="min-w-0 pr-6">
          <DialogTitle>{title}</DialogTitle>
          {description ? <DialogDescription>{description}</DialogDescription> : null}
        </div>
      </DialogHeader>
      <DialogBody className="flex flex-col gap-3">{children}</DialogBody>
      <DialogFooter>
        <Button type="button" size="sm" onClick={onClose}>
          {closeLabel}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

/**
 * The Clipboard API exists only in a secure context, and a hetzner hub is plain
 * http by default: fall back to a selected textarea and `execCommand`.
 */
export async function copyText(text: string): Promise<void> {
  if (window.isSecureContext && navigator.clipboard) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  document.execCommand('copy');
  area.remove();
}

/** Copy to the clipboard, with a short "Copied" acknowledgement. */
export function CopyButton({
  text,
  label,
  size = 'sm',
}: {
  text: string;
  label: string;
  size?: 'sm' | 'xs';
}) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      type="button"
      size={size}
      variant="outline"
      onClick={() => {
        void copyText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        });
      }}
    >
      {copied ? 'Copied' : label}
    </Button>
  );
}
