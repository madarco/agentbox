'use client';

import { useState, type ComponentType, type ReactNode } from 'react';
import { useDenied } from '@/app/(iam)/components/identity';
import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';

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
  // Loaded on the click: the sidebar puts this button on every page, and the
  // modal brings the form rules (zod) with it. Not through `next/dynamic`, whose
  // failed load (a tab older than the hub's build) would throw while rendering.
  const [Modal, setModal] = useState<ComponentType<{ onClose: () => void }> | null>(null);
  const open = () => {
    void import('./add-project-modal').then(
      (m) => setModal(() => m.AddProjectModal),
      () => window.alert('The hub was updated. Reload the page and try again.'),
    );
  };
  const denied = useDenied('manageProjects');
  if (denied) {
    // The sidebar's "+" is just left out. A native title, not DisabledTip: this is
    // on every page, and the tooltip library would come with it.
    return trigger ? null : (
      <span className="cursor-not-allowed" title={denied}>
        <Button variant={variant} disabled>
          {variant === 'outline' ? <Icons.folder /> : <Icons.plus />}
          New project
        </Button>
      </span>
    );
  }
  return (
    <>
      {trigger ? (
        trigger(open)
      ) : (
        <Button variant={variant} onClick={open}>
          {variant === 'outline' ? <Icons.folder /> : <Icons.plus />}
          New project
        </Button>
      )}
      {Modal ? <Modal onClose={() => setModal(null)} /> : null}
    </>
  );
}
