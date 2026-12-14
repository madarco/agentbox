'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { MenuItem, MenuLabel, MenuSeparator, Popover } from '@/components/ui/popover';
import type { Box } from '@/lib/boxes/types';
import { useDenied } from '@/app/(iam)/components/identity';
import { hubRpc } from '@/lib/orpc-client';
import { cn } from '@/lib/utils';
import { boxControls, type ControlState } from '../lib/owner-view';
import { AssignModal } from './assign-modal';
import { useMeId } from './owners';

type LifecycleAction = 'pause' | 'resume' | 'stop' | 'destroy';

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function useBoxOps(box: Box) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const run = (action: LifecycleAction, confirmMsg?: string) => {
    if (confirmMsg && !window.confirm(confirmMsg)) return;
    startTransition(async () => {
      try {
        await hubRpc.boxes.action({ params: { id: box.id, action } });
      } catch (e) {
        window.alert(`Action failed: ${errText(e)}`);
      }
      router.refresh();
    });
  };
  const rename = () => {
    // Cosmetic label only: does not touch the container, branch or URL. Blank clears it.
    const next = window.prompt(
      'Rename box (label only, leave blank to reset)',
      box.displayName ?? box.task,
    );
    if (next === null) return;
    startTransition(async () => {
      try {
        // On demand: the box table is on most pages, a rename is rare.
        const { boxDisplayNameInput, parseForm } = await import('@agentbox/hub-api/forms');
        await hubRpc.boxes.rename({
          params: { id: box.id },
          body: { displayName: parseForm(boxDisplayNameInput, next.trim()) },
        });
      } catch (e) {
        window.alert(`Rename failed: ${errText(e)}`);
      }
      router.refresh();
    });
  };
  const destroyMsg = `Destroy box ${box.id}? Its workspace volume is discarded. This cannot be undone.`;
  return { pending, run, rename, destroyMsg, router };
}

/**
 * A box's lifecycle actions. In a table row (default) one "more" menu; on the
 * box page (`size="lg"`) Pause/Resume and Stop as buttons, the rest in the menu.
 */
export function BoxActions({ box, size }: { box: Box; size?: 'lg' }) {
  const { pending, run, rename, destroyMsg, router } = useBoxOps(box);
  const denied = useDenied('manageBoxes');
  const [assignOpen, setAssignOpen] = useState(false);
  // What the hub says this viewer may do (`box.access`); the role check only
  // for a hub that says nothing.
  const controls = boxControls(box, denied, useMeId());
  const usable = (c: ControlState) => c.show && !c.disabledReason;
  const canManage = usable(controls.manage);
  const canDestroy = usable(controls.destroy);
  const canAssign = usable(controls.assign);
  const why = [controls.manage, controls.destroy].find((c) => c.disabledReason)?.disabledReason;
  const running = box.status === 'running';
  const paused = box.status === 'paused';
  const stopped = box.status === 'stopped';
  const lg = size === 'lg';
  // Synthetic create-job box (id `job:<id>`, no real container): the only sensible
  // action is Dismiss (clear a failed create). Pause/Stop/Rename would error server-side.
  const synthetic = box.id.startsWith('job:');

  if (synthetic) {
    if (!canDestroy) return null;
    return (
      <div className={cn('flex', lg ? '' : 'justify-end')} onClick={(e) => e.stopPropagation()}>
        <Button
          variant={lg ? 'destructive' : 'ghost'}
          size={lg ? 'default' : 'icon-xs'}
          title="Dismiss"
          aria-label="Dismiss"
          className={lg ? '' : 'text-muted-foreground hover:text-destructive'}
          // Only errored creates can be dismissed; a `creating` job has nothing to clear yet.
          disabled={pending || box.status !== 'error'}
          onClick={() =>
            run('destroy', `Dismiss failed box ${box.id}? This clears the failed create.`)
          }
        >
          <Icons.trash />
          {lg ? 'Dismiss' : null}
        </Button>
      </div>
    );
  }

  const menu = (
    <Popover
      align="end"
      className="w-52"
      trigger={(open, toggle) => (
        <Button
          variant={lg ? 'outline' : 'ghost'}
          size={lg ? 'icon' : 'icon-xs'}
          aria-label={`Actions for ${box.name || box.id}`}
          aria-haspopup="menu"
          aria-expanded={open}
          className={cn(!lg && 'text-muted-foreground', open && 'bg-accent')}
          onClick={toggle}
        >
          <Icons.more />
        </Button>
      )}
    >
      {(close) => {
        const pick = (fn: () => void) => () => {
          close();
          fn();
        };
        return (
          <div>
            <MenuLabel>{box.name || box.id}</MenuLabel>
            {lg ? null : (
              <MenuItem icon={Icons.ext} onClick={pick(() => router.push('/boxes/' + box.id))}>
                Open
              </MenuItem>
            )}
            <MenuItem
              icon={Icons.copy}
              onClick={pick(() => void navigator.clipboard?.writeText(box.id))}
            >
              Copy box id
            </MenuItem>
            {!canManage && !canDestroy && !canAssign ? (
              <div className="max-w-52 px-2 py-1.5 text-xs text-muted-foreground">
                {denied ? `${denied} to change it` : (why ?? 'Not available to you on this box')}
              </div>
            ) : (
              <>
                {canManage ? (
                  <MenuItem icon={Icons.pencil} disabled={pending} onClick={pick(rename)}>
                    Rename
                  </MenuItem>
                ) : null}
                {canAssign ? (
                  <MenuItem
                    icon={Icons.user}
                    disabled={pending}
                    onClick={pick(() => setAssignOpen(true))}
                  >
                    Assign&hellip;
                  </MenuItem>
                ) : null}
                {lg || !canManage ? null : (
                  <>
                    <MenuSeparator />
                    {paused ? (
                      <MenuItem
                        icon={Icons.play}
                        disabled={pending}
                        onClick={pick(() => run('resume'))}
                      >
                        Resume
                      </MenuItem>
                    ) : (
                      <MenuItem
                        icon={Icons.pause}
                        disabled={pending || !running}
                        onClick={pick(() => run('pause'))}
                      >
                        Pause
                      </MenuItem>
                    )}
                    <MenuItem
                      icon={Icons.stop}
                      disabled={pending || stopped}
                      onClick={pick(() => run('stop'))}
                    >
                      Stop
                    </MenuItem>
                  </>
                )}
                {canDestroy ? (
                  <>
                    <MenuSeparator />
                    <MenuItem
                      icon={Icons.trash}
                      destructive
                      disabled={pending}
                      onClick={pick(() => run('destroy', destroyMsg))}
                    >
                      Destroy
                    </MenuItem>
                  </>
                ) : null}
                {why ? (
                  <div className="max-w-52 px-2 py-1.5 text-xs text-muted-foreground">{why}</div>
                ) : null}
              </>
            )}
          </div>
        );
      }}
    </Popover>
  );

  const modal = assignOpen ? <AssignModal box={box} onClose={() => setAssignOpen(false)} /> : null;
  if (!lg) {
    return (
      <div className="flex justify-end" onClick={(e) => e.stopPropagation()}>
        {menu}
        {modal}
      </div>
    );
  }
  return (
    <div className="flex flex-wrap gap-2">
      {!canManage ? null : paused ? (
        <Button disabled={pending} onClick={() => run('resume')}>
          <Icons.play />
          Resume
        </Button>
      ) : (
        <Button variant="outline" disabled={pending || !running} onClick={() => run('pause')}>
          <Icons.pause />
          Pause
        </Button>
      )}
      {!canManage ? null : (
        <Button variant="outline" disabled={pending || stopped} onClick={() => run('stop')}>
          <Icons.stop />
          Stop
        </Button>
      )}
      {menu}
      {modal}
    </div>
  );
}
