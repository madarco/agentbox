import { describe, expect, it } from 'vitest';
import { boxBrowserCommand, boxDesktopFor } from '../src/box-browser.js';

describe('boxBrowserCommand', () => {
  const url = "https://idp.test/a?x=1&y='q'";

  it('maps providers to their desktop', () => {
    expect(boxDesktopFor('vz-macos')).toBe('macos');
    expect(boxDesktopFor('vz-omarchy')).toBe('hyprland');
    expect(boxDesktopFor('docker')).toBe('xvnc');
    expect(boxDesktopFor('hetzner')).toBe('xvnc');
  });

  it('never goes through xdg-open or $BROWSER (the shim loops back to the relay)', () => {
    for (const d of ['xvnc', 'hyprland', 'macos'] as const) {
      const cmd = boxBrowserCommand(d, url);
      expect(cmd).not.toMatch(/xdg-open|\$BROWSER/);
    }
  });

  it('quotes the URL so a shell sees it as one word', () => {
    expect(boxBrowserCommand('xvnc', url)).toContain(`'https://idp.test/a?x=1&y='\\''q'\\'''`);
    expect(boxBrowserCommand('macos', url)).toContain('/usr/bin/open ');
    const hypr = boxBrowserCommand('hyprland', url);
    expect(hypr).toContain(`omarchy-launch-browser 'https://idp.test/a?x=1&y='\\''q'\\''' `);
    expect(hypr).toContain('HYPRLAND_INSTANCE_SIGNATURE="$sig"');
    expect(hypr).not.toContain('xdg-open');
  });
});
