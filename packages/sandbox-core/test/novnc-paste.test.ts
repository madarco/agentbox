import { describe, expect, it } from 'vitest';
import {
  NOVNC_DIRS,
  NOVNC_PASTE_FILE,
  NOVNC_PASTE_JS,
  novncPasteInstallCommand,
} from '../src/novnc-paste.js';

describe('noVNC paste script', () => {
  it('is valid browser JavaScript with no template leftovers', () => {
    expect(() => new Function(NOVNC_PASTE_JS)).not.toThrow();
    expect(NOVNC_PASTE_JS).not.toContain('${');
  });

  it('hands the text to noVNC through its clipboard field and listens before noVNC', () => {
    expect(NOVNC_PASTE_JS).toContain("getElementById('noVNC_clipboard_text')");
    expect(NOVNC_PASTE_JS).toContain("new Event('change')");
    expect(NOVNC_PASTE_JS).toContain("window.addEventListener('keydown', onKeyDown, true)");
    // Only the user's own keys: the paste key it sends itself must reach noVNC.
    expect(NOVNC_PASTE_JS).toContain('!e.isTrusted');
  });
});

describe('novncPasteInstallCommand', () => {
  const cmd = novncPasteInstallCommand();

  it('writes the script as sent, base64 so no quoting can break it', () => {
    const b64 = /echo '([A-Za-z0-9+/=]+)' \| base64 -d/.exec(cmd)?.[1];
    expect(b64).toBeDefined();
    expect(Buffer.from(b64!, 'base64').toString('utf8')).toBe(NOVNC_PASTE_JS);
  });

  it('looks in every place a guest keeps noVNC', () => {
    for (const d of NOVNC_DIRS) expect(cmd).toContain(d);
    expect(cmd).toContain('[ -f "$d/vnc.html" ] || continue');
  });

  it('adds the tag once and checks it took', () => {
    const tag = `<script src="${NOVNC_PASTE_FILE}"></script>`;
    expect(cmd).toContain(`grep -qF '${tag}' "$d/vnc.html" && continue`);
    expect(cmd).toContain(`sed -i 's#</head>#${tag}</head>#'`);
    expect(cmd).toMatch(/no <\/head> in/);
    expect(cmd).toMatch(/no noVNC found/);
  });

  it('uses sudo by default and leaves it out for a root shell', () => {
    expect(cmd).toContain('| sudo -n tee');
    const root = novncPasteInstallCommand({ sudo: '' });
    expect(root).not.toContain('sudo');
    expect(root).toContain('| tee "$d/');
    expect(novncPasteInstallCommand({ sudo: '$SUDO' })).toContain('$SUDO sed -i');
  });
});
