import { describe, expect, it } from 'vitest';
import { redactBoxForRole, redactBoxesForRole, stripUserinfo } from '../lib/box-redaction';
import type { Box } from '../lib/boxes/types';

// A member must not receive credentialed URLs in the Box payload; everyone at
// admin and above keeps today's bytes.

const box = {
  id: 'b1',
  vncUrl: 'http://127.0.0.1:6080/vnc.html?autoconnect=1&password=s3cret',
  webUrl: 'http://127.0.0.1:3000/',
  previewUrls: { 8080: 'https://8080-tok.proxy.example/' },
  originUrl: 'https://user:ghp_token@github.com/o/r.git',
} as unknown as Box;

describe('redactBoxForRole', () => {
  it('leaves an admin and an owner untouched (same object)', () => {
    expect(redactBoxForRole(box, 'admin')).toBe(box);
    expect(redactBoxForRole(box, 'owner')).toBe(box);
    expect(redactBoxesForRole([box], 'owner')[0]).toBe(box);
  });

  it('nulls the VNC link, drops preview URLs and strips userinfo for a member', () => {
    const r = redactBoxForRole(box, 'member');
    expect(r.vncUrl).toBeNull();
    expect(r.previewUrls).toBeUndefined();
    expect(r.originUrl).toBe('https://github.com/o/r.git');
    expect(r.webUrl).toBe(box.webUrl);
    expect(JSON.stringify(r)).not.toContain('s3cret');
    expect(JSON.stringify(r)).not.toContain('ghp_token');
    expect(JSON.stringify(redactBoxesForRole([box], 'member'))).not.toContain('tok.proxy');
  });

  it('keeps an absent VNC link absent', () => {
    const r = redactBoxForRole({ id: 'b2' } as unknown as Box, 'member');
    expect('vncUrl' in r && r.vncUrl !== undefined).toBe(false);
  });

  it('stripUserinfo leaves plain and unparseable URLs alone', () => {
    expect(stripUserinfo('git@github.com:o/r.git')).toBe('git@github.com:o/r.git');
    expect(stripUserinfo('https://github.com/o/r')).toBe('https://github.com/o/r');
  });
});

describe('multi-repo project repos below admin', () => {
  it("strips userinfo from each repo's URL, not the URL", async () => {
    const { redactProjectsForRole } = await import('../lib/box-redaction');
    const p = {
      id: 'mr-0000000000000001',
      originUrl: 'https://u:t@github.com/acme/api.git',
      repos: [{ url: 'https://u:t@github.com/acme/api.git', path: 'api', primary: true as const }],
    };
    const [m] = redactProjectsForRole([p], 'member');
    expect(m?.originUrl).toBe('https://github.com/acme/api.git');
    expect(m?.repos?.[0]).toEqual({
      url: 'https://github.com/acme/api.git',
      path: 'api',
      primary: true,
    });
    expect(redactProjectsForRole([p], 'admin')[0]).toBe(p);
  });
});
