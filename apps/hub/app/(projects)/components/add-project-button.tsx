'use client';

import dynamic from 'next/dynamic';
import { useState, type ReactNode } from 'react';
import { useDenied } from '@/app/(iam)/components/identity';
import { DisabledTip } from '@/components/disabled-tip';
import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';

// On demand: the sidebar puts this button on every page, and the modal brings
// the form rules (zod) with it.
const AddProjectModal = dynamic(() => import('./add-project-modal').then((m) => m.AddProjectModal));

// Button + modal to register a folder on this machine as a project, so a box can
// be created in it even before it has any box — or to create a brand-new empty
// folder first, for a project that has no workspace yet (hosting a service bot).
export function AddProjectButton({
  variant,
  trigger,
}: {
  variant?: 'default' | 'outline';
  /** A custom anchor (the sidebar's "+"); gets the opener. */
  trigger?: (open: () => void) => ReactNode;
} = {}) {
  const [open, setOpen] = useState(false);
  const denied = useDenied('manageProjects');
  if (denied) {
    // The sidebar's "+" is just left out.
    return trigger ? null : (
      <DisabledTip reason={denied}>
        <Button variant={variant} disabled>
          {variant === 'outline' ? <Icons.folder /> : <Icons.plus />}
          New project
        </Button>
      </DisabledTip>
    );
  }
  return (
    <>
      {trigger ? (
        trigger(() => setOpen(true))
      ) : (
        <Button variant={variant} onClick={() => setOpen(true)}>
          {variant === 'outline' ? <Icons.folder /> : <Icons.plus />}
          New project
        </Button>
      )}
      {open ? <AddProjectModal onClose={() => setOpen(false)} /> : null}
    </>
  );
}
