import { describe, expect, it } from 'vitest';
import { chooseHub, knownHubsFrom, UnknownHubError } from '../src/control-plane/hub-selection.js';

const known = knownHubsFrom(
  [
    { name: 'team', url: 'https://team.example' },
    { name: 'personal', url: 'https://me.example' },
  ],
  'https://team.example',
  undefined,
);

describe('knownHubsFrom', () => {
  it('marks the control box and lists an unregistered one as remote', () => {
    expect(known.find((h) => h.controlBox)?.name).toBe('team');
    expect(knownHubsFrom([], 'https://cp.example/', undefined)).toEqual([
      { name: 'remote', url: 'https://cp.example', controlBox: true },
    ]);
  });

  it('never lists a hub exposed on this machine (it is local)', () => {
    expect(
      knownHubsFrom([{ name: 'x', url: 'https://me.lan' }], 'https://me.lan', 'https://me.lan'),
    ).toEqual([]);
  });
});

describe('chooseHub', () => {
  it('follows --hub > hub.default > hub.active > control box > local', () => {
    expect(chooseHub({ flag: 'personal', defaultName: 'team', active: 'team', known })).toEqual({
      name: 'personal',
      url: 'https://me.example',
      source: 'flag',
    });
    expect(
      chooseHub({ defaultName: 'personal', defaultFrom: 'project', active: 'team', known }).source,
    ).toBe('project');
    expect(chooseHub({ active: 'local', known })).toEqual({
      name: 'local',
      url: null,
      source: 'active',
    });
    expect(chooseHub({ known }).name).toBe('team');
    expect(chooseHub({ known: [] })).toEqual({ name: 'local', url: null, source: 'default' });
  });

  it('refuses a name nothing knows, listing the known ones', () => {
    expect(() => chooseHub({ flag: 'nope', known })).toThrow(UnknownHubError);
    expect(() => chooseHub({ flag: 'nope', known })).toThrow(/local, team, personal/);
  });

  it('skips a stale config name and goes on down the ladder', () => {
    const skipped: string[] = [];
    const onUnknown = (e: UnknownHubError) => skipped.push(e.hubName);
    expect(chooseHub({ defaultName: 'gone', active: 'personal', known, onUnknown }).name).toBe(
      'personal',
    );
    expect(chooseHub({ active: 'gone', known, onUnknown }).source).toBe('control-box');
    expect(skipped).toEqual(['gone', 'gone']);
    expect(() => chooseHub({ flag: 'gone', known, onUnknown })).toThrow(UnknownHubError);
  });
});
