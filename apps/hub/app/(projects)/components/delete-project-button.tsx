'use client';

import { useRouter } from 'next/navigation';
import { useTransition, type MouseEvent } from 'react';
import { Button } from '@/components/ui/button';
import { Icons } from '@/components/icons';
import { useDenied } from '@/app/(iam)/components/identity';
import { hubRpc } from '@/lib/orpc-client';
import type { Project } from '@/lib/boxes/types';

// Destructive: unregister an EMPTY project (zero boxes). Callers render this only
// when the project has no boxes; the backend enforces the same. Matches the box
// "Destroy" affordance — native confirm → action → refresh (no modal).
export function DeleteProjectButton({
  project,
  size,
  className,
  redirectHome,
}: {
  project: Project;
  size?: 'sm';
  className?: string;
  // Detail page: on success there's no project to return to, so go back to /.
  redirectHome?: boolean;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const denied = useDenied('manageProjects');

  const onClick = (e: MouseEvent) => {
    e.stopPropagation();
    e.preventDefault();
    const ok = window.confirm(
      `Remove project "${project.name}" from the hub? Its folder and files are NOT deleted — ` +
        `this only unregisters it (and any hub-set project settings). This cannot be undone.`,
    );
    if (!ok) return;
    startTransition(async () => {
      try {
        await hubRpc.projects.remove({ id: project.id });
      } catch (err) {
        window.alert(`Delete failed: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
      if (redirectHome) router.push('/');
      router.refresh();
    });
  };

  if (denied) return null;
  return (
    <Button
      variant="destructive"
      size={size}
      className={className}
      title="Delete project"
      disabled={pending}
      onClick={onClick}
    >
      <Icons.trash />
      Delete
    </Button>
  );
}
