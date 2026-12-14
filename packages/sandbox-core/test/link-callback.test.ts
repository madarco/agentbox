import { describe, expect, it } from 'vitest';
import { detectLoopbackCallback } from '../src/link-callback.js';

const enc = encodeURIComponent;

describe('detectLoopbackCallback', () => {
  it('finds a claude-style redirect_uri on localhost', () => {
    const url = `https://claude.ai/oauth/authorize?client_id=x&response_type=code&redirect_uri=${enc('http://localhost:54545/callback')}&state=s`;
    expect(detectLoopbackCallback(url)).toEqual({
      port: 54545,
      host: 'localhost',
      path: '/callback',
    });
  });

  it('accepts 127.0.0.1 and [::1] and the camelCase spellings', () => {
    expect(
      detectLoopbackCallback(`https://a.test/auth?redirectUri=${enc('http://127.0.0.1:8085/')}`),
    ).toEqual({ port: 8085, host: '127.0.0.1', path: '/' });
    expect(
      detectLoopbackCallback(`https://a.test/auth?callback_url=${enc('http://[::1]:9000/cb')}`)
        ?.port,
    ).toBe(9000);
  });

  it('looks one level into a wrapped authorize URL', () => {
    const inner = `https://idp.test/authorize?redirect_uri=${enc('http://localhost:40000/oauth')}`;
    expect(detectLoopbackCallback(`https://login.test/?next=${enc(inner)}`)).toEqual({
      port: 40000,
      host: 'localhost',
      path: '/oauth',
    });
  });

  it('ignores non-loopback, https, port-less and privileged redirects', () => {
    expect(
      detectLoopbackCallback(`https://a.test/?redirect_uri=${enc('https://app.test/cb')}`),
    ).toBeNull();
    expect(
      detectLoopbackCallback(`https://a.test/?redirect_uri=${enc('https://localhost:5000/cb')}`),
    ).toBeNull();
    expect(
      detectLoopbackCallback(`https://a.test/?redirect_uri=${enc('http://localhost/cb')}`),
    ).toBeNull();
    expect(
      detectLoopbackCallback(`https://a.test/?redirect_uri=${enc('http://localhost:80/cb')}`),
    ).toBeNull();
  });

  it('does not treat a loopback link itself as a callback', () => {
    expect(detectLoopbackCallback('http://localhost:3000/')).toBeNull();
    expect(detectLoopbackCallback('not a url')).toBeNull();
  });
});
