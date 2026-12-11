'use client';

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
} from 'react';
import { Icons, type Icon } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { MenuItem, MenuLabel, MenuSeparator, Popover } from '@/components/ui/popover';
import { cn } from '@/lib/utils';
import {
  arrangeApps,
  DEFAULT_APP_LAYOUT,
  moveApp,
  orderedAppIds,
  saveAppLayout,
  setAppHidden,
  useAppLayout,
} from '../lib/app-layout';

export interface SortableApp {
  id: string;
  label: string;
  icon: Icon;
  /** The app's own button. */
  node: ReactNode;
}

/** Hold time to rearrange. */
const LONG_PRESS_MS = 400;
/** Movement that cancels. */
const PRESS_SLOP_PX = 6;

/** Drop glide time. */
const SETTLE_MS = 180;

const HIDE = '[data-app-hide]';

function inHideButton(target: EventTarget): boolean {
  return target instanceof Element && target.closest(HIDE) !== null;
}

/** Arrangeable Apps row. */
export function SortableApps({ items }: { items: SortableApp[] }) {
  const layout = useAppLayout();
  const { shown, hidden } = arrangeApps(items, layout);
  const ids = orderedAppIds(
    items.map((item) => item.id),
    layout,
  );
  const hiddenIds = new Set(hidden.map((item) => item.id));

  const [editing, setEditing] = useState(false);
  const [dragging, setDragging] = useState<string | null>(null);
  // Just dropped, gliding in.
  const [settling, setSettling] = useState<string | null>(null);
  // Pointer and grab offset.
  const drag = useRef<{
    id: string;
    off: AbortController;
    x: number;
    y: number;
    gx: number;
    gy: number;
  } | null>(null);
  const row = useRef<HTMLDivElement>(null);
  const press = useRef<{ timer: ReturnType<typeof setTimeout>; off: AbortController } | null>(null);
  // Skip the long-press click.
  const swallowClick = useRef(false);

  const bodyOf = (id: string): { slot: HTMLElement; body: HTMLElement } | null => {
    const slot = row.current?.querySelector<HTMLElement>(`[data-app-id="${CSS.escape(id)}"]`);
    const body = slot?.querySelector<HTMLElement>('[data-app-body]');
    return slot && body ? { slot, body } : null;
  };

  // Keep it under the pointer.
  const float = (): void => {
    const d = drag.current;
    const el = d ? bodyOf(d.id) : null;
    if (!d || !el) return;
    const r = el.slot.getBoundingClientRect();
    el.body.style.transition = 'none';
    el.body.style.transform = `translate(${String(d.x - d.gx - r.left)}px, ${String(d.y - d.gy - r.top)}px)`;
  };

  const cancelPress = (): void => {
    if (press.current) {
      clearTimeout(press.current.timer);
      press.current.off.abort();
    }
    press.current = null;
  };
  useEffect(() => cancelPress, []);

  const endDrag = (): void => {
    const d = drag.current;
    drag.current = null;
    setDragging(null);
    if (!d) return;
    d.off.abort();
    // Glide into the outline.
    const el = bodyOf(d.id);
    if (el) {
      el.body.style.transition = '';
      el.body.style.transform = '';
    }
    setSettling(d.id);
    setTimeout(() => setSettling((now) => (now === d.id ? null : now)), SETTLE_MS);
  };

  // Also drops a held app.
  const stopEditing = (): void => {
    endDrag();
    setEditing(false);
  };

  // Escape or outside ends it.
  useEffect(() => {
    if (!editing) return;
    const onKey = (e: globalThis.KeyboardEvent): void => {
      if (e.key === 'Escape') stopEditing();
    };
    const onDown = (e: globalThis.PointerEvent): void => {
      const t = e.target;
      if (!(t instanceof Element)) return;
      if (row.current?.contains(t) || t.closest('[role="menu"]')) return;
      stopEditing();
    };
    window.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onDown);
    return () => {
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onDown);
    };
  }, [editing]);

  // Slide apps that moved.
  const places = useRef(new Map<string, { left: number; top: number }>());
  useLayoutEffect(() => {
    const next = new Map<string, { left: number; top: number }>();
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    for (const el of row.current?.querySelectorAll<HTMLElement>('[data-app-id]') ?? []) {
      const id = el.dataset['appId'] ?? '';
      const now = { left: el.offsetLeft, top: el.offsetTop };
      next.set(id, now);
      const was = places.current.get(id);
      // Already under the pointer.
      if (!was || !editing || still || id === dragging) continue;
      const dx = was.left - now.left;
      const dy = was.top - now.top;
      if (dx === 0 && dy === 0) continue;
      el.animate(
        [{ transform: `translate(${String(dx)}px, ${String(dy)}px)` }, { transform: 'none' }],
        { duration: 160, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' },
      );
    }
    places.current = next;
    float();
    onDragMove.current = dragMove;
  });

  const dragMove = (x: number, y: number): void => {
    const d = drag.current;
    if (!d) return;
    d.x = x;
    d.y = y;
    float();
    const over = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-app-id]');
    const target = over?.dataset['appId'];
    if (!over || !target || target === d.id || !row.current?.contains(over)) return;
    // Past the middle: go after.
    const r = over.getBoundingClientRect();
    const next = moveApp(ids, d.id, target, x > r.left + r.width / 2);
    if (next.join('\n') !== ids.join('\n')) saveAppLayout({ ...layout, order: next });
  };
  // Latest, for window.
  const onDragMove = useRef(dragMove);

  const startDrag = (
    el: HTMLElement,
    pointerId: number,
    id: string,
    x: number,
    y: number,
  ): void => {
    // Slots move; window stays.
    const off = new AbortController();
    const listen = { signal: off.signal };
    const mine = (e: globalThis.PointerEvent): boolean => e.pointerId === pointerId;
    window.addEventListener(
      'pointermove',
      (e) => {
        if (mine(e)) onDragMove.current(e.clientX, e.clientY);
      },
      listen,
    );
    const end = (e: globalThis.PointerEvent): void => {
      if (mine(e)) endDrag();
    };
    window.addEventListener('pointerup', end, listen);
    window.addEventListener('pointercancel', end, listen);
    const r = el.getBoundingClientRect();
    drag.current = { id, off, x, y, gx: x - r.left, gy: y - r.top };
    setSettling(null);
    setDragging(id);
  };

  const onPointerDown = (e: PointerEvent<HTMLDivElement>, id: string): void => {
    if (e.button !== 0 || inHideButton(e.target)) return;
    const el = e.currentTarget;
    const pointerId = e.pointerId;
    if (editing) {
      startDrag(el, pointerId, id, e.clientX, e.clientY);
      return;
    }
    cancelPress();
    // Releases land anywhere.
    const off = new AbortController();
    const listen = { capture: true, signal: off.signal };
    window.addEventListener('pointerup', cancelPress, listen);
    window.addEventListener('pointercancel', cancelPress, listen);
    const { clientX: x0, clientY: y0 } = e;
    window.addEventListener(
      'pointermove',
      (ev) => {
        if (Math.hypot(ev.clientX - x0, ev.clientY - y0) > PRESS_SLOP_PX) cancelPress();
      },
      listen,
    );
    press.current = {
      off,
      timer: setTimeout(() => {
        cancelPress();
        swallowClick.current = true;
        // The click fires first.
        const clear = (): void => {
          setTimeout(() => {
            swallowClick.current = false;
          }, 0);
        };
        const once = { capture: true, once: true };
        window.addEventListener('pointerup', clear, once);
        window.addEventListener('pointercancel', clear, once);
        setEditing(true);
        startDrag(el, pointerId, id, x0, y0);
      }, LONG_PRESS_MS),
    };
  };

  const onClickCapture = (e: MouseEvent<HTMLDivElement>): void => {
    if (inHideButton(e.target)) return;
    if (!editing && !swallowClick.current) return;
    e.preventDefault();
    e.stopPropagation();
  };

  // Keyboard: move or hide.
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>, id: string): void => {
    if (!editing || e.target !== e.currentTarget) return;
    const at = shown.findIndex((item) => item.id === id);
    const step = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;
    const neighbour = shown[at + step];
    if (step !== 0 && neighbour) {
      e.preventDefault();
      saveAppLayout({ ...layout, order: moveApp(ids, id, neighbour.id, step > 0) });
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      saveAppLayout(setAppHidden({ ...layout, order: ids }, id, true));
    }
  };

  const setHidden = (id: string, value: boolean): void => {
    saveAppLayout(setAppHidden({ ...layout, order: ids }, id, value));
  };
  const [menuSide, setMenuSide] = useState<'top' | 'bottom'>('bottom');
  const pickMenuSide = (): void => {
    const r = row.current?.getBoundingClientRect();
    if (r) setMenuSide(r.top > window.innerHeight - r.bottom ? 'top' : 'bottom');
  };
  const arranged = layout.order.length > 0 || layout.hidden.length > 0;
  const byId = new Map(items.map((item) => [item.id, item]));
  const listed = ids.flatMap((id) => byId.get(id) ?? []);

  return (
    <div
      ref={row}
      role="group"
      className="relative ml-auto flex max-w-full flex-none flex-wrap items-center justify-end gap-1.5"
      aria-label={editing ? 'Apps, rearranging' : undefined}
    >
      {shown.map((item, i) => (
        <div
          key={item.id}
          data-app-id={item.id}
          tabIndex={editing ? 0 : undefined}
          aria-label={editing ? `${item.label}: arrow keys move it, Delete hides it` : undefined}
          className={cn(
            'relative inline-flex select-none rounded-md outline-none',
            editing && 'cursor-grab touch-none focus-visible:ring-[3px] focus-visible:ring-ring/50',
            dragging === item.id && 'z-10 cursor-grabbing',
          )}
          onPointerDown={(e) => onPointerDown(e, item.id)}
          onPointerLeave={cancelPress}
          onClickCapture={onClickCapture}
          onKeyDown={(e) => onKeyDown(e, item.id)}
          onDragStart={(e) => e.preventDefault()}
          onContextMenu={editing ? (e) => e.preventDefault() : undefined}
        >
          {/* Where it will land. */}
          {dragging === item.id || settling === item.id ? (
            <div
              aria-hidden
              className="anim-fade pointer-events-none absolute inset-0 rounded-md border border-dashed border-muted-foreground/50 bg-muted/40"
            />
          ) : null}
          {/* Inert so presses drag. */}
          <div
            data-app-body
            inert={editing}
            style={editing ? { animationDelay: `${String((i % 3) * -0.07)}s` } : undefined}
            className={cn(
              'relative inline-flex transition-[transform,box-shadow,opacity] duration-[180ms] ease-out',
              editing && 'pointer-events-none',
              editing && dragging !== item.id && settling !== item.id && 'anim-jiggle',
              dragging === item.id && 'scale-105 rounded-md shadow-lg',
            )}
          >
            {item.node}
          </div>
          {editing && dragging !== item.id && settling !== item.id ? (
            <button
              type="button"
              data-app-hide=""
              aria-label={`Hide ${item.label}`}
              title={`Hide ${item.label}`}
              onClick={() => setHidden(item.id, true)}
              className="anim-pop absolute -right-1.5 -top-1.5 z-20 flex size-4 cursor-pointer items-center justify-center rounded-full border border-border bg-foreground text-background shadow-sm outline-none transition-transform hover:scale-110 focus-visible:ring-[3px] focus-visible:ring-ring/50 [&_svg]:size-2.5 [&_svg]:stroke-[3]"
            >
              <Icons.x />
            </button>
          ) : null}
        </div>
      ))}
      {editing ? (
        <Button size="sm" onClick={stopEditing}>
          Done
        </Button>
      ) : null}
      <Popover
        side={menuSide}
        fit
        trigger={(open, toggle) => (
          <Button
            variant="ghost"
            size="sm"
            className="gap-1 px-1.5 text-muted-foreground"
            aria-haspopup="menu"
            aria-expanded={open}
            aria-label="Arrange apps"
            title={
              hidden.length > 0 ? `Arrange apps (${String(hidden.length)} hidden)` : 'Arrange apps'
            }
            // Open toward more room.
            onPointerDown={pickMenuSide}
            onKeyDown={pickMenuSide}
            onClick={toggle}
          >
            <Icons.more />
            {hidden.length > 0 ? <span className="text-xs">+{hidden.length}</span> : null}
          </Button>
        )}
      >
        {(close) => (
          <>
            <MenuLabel>Show in Apps</MenuLabel>
            {/* Stays open for more. */}
            {listed.map((item) => {
              const visible = !hiddenIds.has(item.id);
              const ItemIcon = item.icon;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={visible}
                  onClick={() => setHidden(item.id, visible)}
                  className="flex w-full cursor-pointer select-none items-center gap-2 rounded-sm border-0 bg-transparent px-2 py-1.5 text-left text-sm text-popover-foreground outline-none transition-colors hover:bg-accent focus-visible:bg-accent"
                >
                  <span
                    className={cn(
                      'flex size-4 flex-none items-center justify-center rounded-[4px] border [&_svg]:size-3 [&_svg]:stroke-[3]',
                      visible
                        ? 'border-foreground bg-foreground text-background'
                        : 'border-input bg-transparent',
                    )}
                  >
                    {visible ? <Icons.check /> : null}
                  </span>
                  <ItemIcon className={cn('size-4 flex-none', !visible && 'opacity-50')} />
                  <span className={cn('flex-1', !visible && 'text-muted-foreground')}>
                    {item.label}
                  </span>
                </button>
              );
            })}
            <MenuSeparator />
            <MenuItem
              icon={Icons.pencil}
              onClick={() => {
                close();
                setEditing(true);
              }}
            >
              Rearrange
            </MenuItem>
            <MenuItem
              icon={Icons.refresh}
              disabled={!arranged}
              onClick={() => saveAppLayout(DEFAULT_APP_LAYOUT)}
            >
              Reset
            </MenuItem>
          </>
        )}
      </Popover>
    </div>
  );
}
