// Per-browser Apps row layout

import { useSyncExternalStore } from 'react';

export interface AppLayout {
  /** App ids, first to last. */
  order: string[];
  /** App ids left out. */
  hidden: string[];
}

export const DEFAULT_APP_LAYOUT: AppLayout = { order: [], hidden: [] };

const KEY = 'hub-apps-layout';
const EVENT = 'hub-apps-layout-change';

function strings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((v): v is string => typeof v === 'string'))];
}

/** Unreadable is default. */
export function parseAppLayout(raw: string | null): AppLayout {
  if (!raw) return DEFAULT_APP_LAYOUT;
  try {
    const value = JSON.parse(raw) as unknown;
    if (typeof value !== 'object' || value === null) return DEFAULT_APP_LAYOUT;
    const { order, hidden } = value as Record<string, unknown>;
    return { order: strings(order), hidden: strings(hidden) };
  } catch {
    return DEFAULT_APP_LAYOUT;
  }
}

/** Saved first, then rest. */
export function orderedAppIds(ids: readonly string[], layout: AppLayout): string[] {
  const known = new Set(ids);
  const placed = layout.order.filter((id) => known.has(id));
  const seen = new Set(placed);
  return [...placed, ...ids.filter((id) => !seen.has(id))];
}

/** Shown and hidden apps. */
export function arrangeApps<T extends { id: string }>(
  items: readonly T[],
  layout: AppLayout,
): { shown: T[]; hidden: T[] } {
  const byId = new Map(items.map((item) => [item.id, item]));
  const hiddenIds = new Set(layout.hidden);
  const shown: T[] = [];
  const hidden: T[] = [];
  for (const id of orderedAppIds([...byId.keys()], layout)) {
    const item = byId.get(id);
    if (item) (hiddenIds.has(id) ? hidden : shown).push(item);
  }
  return { shown, hidden };
}

/** Move id beside target. */
export function moveApp(
  ids: readonly string[],
  id: string,
  target: string,
  after: boolean,
): string[] {
  if (id === target || !ids.includes(id) || !ids.includes(target)) return [...ids];
  const rest = ids.filter((other) => other !== id);
  rest.splice(rest.indexOf(target) + (after ? 1 : 0), 0, id);
  return rest;
}

export function setAppHidden(layout: AppLayout, id: string, hidden: boolean): AppLayout {
  const rest = layout.hidden.filter((other) => other !== id);
  return { ...layout, hidden: hidden ? [...rest, id] : rest };
}

// Stable snapshot for React.
let cache: { raw: string | null; value: AppLayout } = { raw: null, value: DEFAULT_APP_LAYOUT };

function read(): AppLayout {
  let raw: string | null;
  try {
    raw = localStorage.getItem(KEY);
  } catch {
    // storage blocked
    return cache.value;
  }
  if (raw !== cache.raw) cache = { raw, value: parseAppLayout(raw) };
  return cache.value;
}

export function saveAppLayout(layout: AppLayout): void {
  const empty = layout.order.length === 0 && layout.hidden.length === 0;
  const raw = empty ? null : JSON.stringify(layout);
  cache = { raw, value: empty ? DEFAULT_APP_LAYOUT : layout };
  try {
    if (raw === null) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, raw);
  } catch {
    // storage blocked
  }
  window.dispatchEvent(new Event(EVENT));
}

function subscribe(cb: () => void): () => void {
  window.addEventListener(EVENT, cb);
  // Another tab changed it.
  window.addEventListener('storage', cb);
  return () => {
    window.removeEventListener(EVENT, cb);
    window.removeEventListener('storage', cb);
  };
}

export function useAppLayout(): AppLayout {
  return useSyncExternalStore(subscribe, read, () => DEFAULT_APP_LAYOUT);
}
