/**
 * Box lanes nested under their parents: a project, then the manager session inside it.
 * Pure, so the usage page's Gantt and the hub overview's lanes group the same way.
 */

export interface LaneParent {
  /** Unique among the parents of one level. */
  key: string;
  label: string;
}

export interface LaneGroup<T> {
  kind: 'project' | 'manager';
  /** `project:<key>`, or `project:<key>/manager:<key>`: stable across refreshes. */
  key: string;
  label: string;
  children: LaneNode<T>[];
  /** Every lane under this group, at any depth. */
  lanes: T[];
}

export type LaneNode<T> = { type: 'group'; group: LaneGroup<T> } | { type: 'lane'; lane: T };

export interface GroupLanesOptions<T> {
  /** The lane's project; null puts it under `otherLabel`. */
  project: (lane: T) => LaneParent | null;
  /** The manager session that made the box; null leaves it directly under its project. */
  manager: (lane: T) => LaneParent | null;
  /** Where the lane starts, for ordering: groups by their first lane, lanes by their own. */
  start: (lane: T) => number;
  otherLabel?: string;
}

/**
 * Lanes as a tree: project groups, manager groups inside them, boxes under those (a box
 * with no manager sits directly under its project, and so do the boxes of a project's
 * only session when it has nothing else). Every level is in start order. With
 * no project and no manager on any lane (an old share), the lanes come back flat.
 */
export function groupLanes<T>(lanes: readonly T[], opts: GroupLanesOptions<T>): LaneNode<T>[] {
  const byStart = (a: T, b: T): number => opts.start(a) - opts.start(b);
  const sorted = [...lanes].sort(byStart);
  if (sorted.every((l) => opts.project(l) === null && opts.manager(l) === null)) {
    return sorted.map((lane) => ({ type: 'lane', lane }));
  }
  const projects = new Map<string, { label: string; lanes: T[] }>();
  for (const l of sorted) {
    const p = opts.project(l);
    const key = p ? `p:${p.key}` : 'other';
    const entry = projects.get(key) ?? { label: p?.label ?? opts.otherLabel ?? 'Other', lanes: [] };
    entry.lanes.push(l);
    projects.set(key, entry);
  }
  const out: LaneNode<T>[] = [];
  // "Other" last, whatever its start: it is the remainder, not a project.
  const ordered = [...projects].sort(
    ([ka, a], [kb, b]) =>
      Number(ka === 'other') - Number(kb === 'other') || byStart(a.lanes[0]!, b.lanes[0]!),
  );
  for (const [pk, p] of ordered) {
    const projectKey = `project:${pk}`;
    const managers = new Map<string, { label: string; lanes: T[] }>();
    const children: { at: number; node: LaneNode<T> }[] = [];
    for (const l of p.lanes) {
      const m = opts.manager(l);
      if (!m) {
        children.push({ at: opts.start(l), node: { type: 'lane', lane: l } });
        continue;
      }
      const entry = managers.get(m.key) ?? { label: m.label, lanes: [] };
      entry.lanes.push(l);
      managers.set(m.key, entry);
    }
    for (const [mk, m] of managers) {
      children.push({
        at: opts.start(m.lanes[0]!),
        node: {
          type: 'group',
          group: {
            kind: 'manager',
            key: `${projectKey}/manager:${mk}`,
            label: m.label,
            children: m.lanes.map((lane) => ({ type: 'lane', lane })),
            lanes: m.lanes,
          },
        },
      });
    }
    children.sort((a, b) => a.at - b.at);
    // One session and nothing else: its row would repeat the project's, so its boxes
    // sit directly under the project.
    const only = children.length === 1 ? children[0]!.node : null;
    const nodes = only?.type === 'group' ? only.group.children : children.map((c) => c.node);
    out.push({
      type: 'group',
      group: {
        kind: 'project',
        key: projectKey,
        label: p.label,
        children: nodes,
        lanes: p.lanes,
      },
    });
  }
  return out;
}

export type LaneRow<T> =
  | { type: 'group'; group: LaneGroup<T>; depth: number; collapsed: boolean }
  | { type: 'lane'; lane: T; depth: number };

/** The tree as the rows a chart draws, top to bottom, skipping what collapsed groups hide. */
export function laneRows<T>(
  nodes: readonly LaneNode<T>[],
  collapsed: ReadonlySet<string>,
  depth = 0,
): LaneRow<T>[] {
  const rows: LaneRow<T>[] = [];
  for (const n of nodes) {
    if (n.type === 'lane') {
      rows.push({ type: 'lane', lane: n.lane, depth });
      continue;
    }
    const shut = collapsed.has(n.group.key);
    rows.push({ type: 'group', group: n.group, depth, collapsed: shut });
    if (!shut) rows.push(...laneRows(n.group.children, collapsed, depth + 1));
  }
  return rows;
}
