/**
 * Paste from the viewer's clipboard into a box's web screen (noVNC), on every provider with a screen.
 *
 * noVNC never reads the browser's clipboard: a paste key only types into the guest, which pastes
 * whatever its own clipboard holds. On a Mac it also sends Cmd as Alt, so Cmd+V reaches the guest
 * as Alt+V [T]. The VNC servers themselves take a client's cut text (wayvnc sets the Wayland
 * clipboard and primary selection, Xvnc sets CLIPBOARD and PRIMARY), so the missing piece is the
 * page, and the guest's noVNC is the one page every viewer loads: the browser on this Mac, the
 * hub's screen proxy for another device, and the tray's Screen window.
 *
 * The script catches the paste key on the screen and lets the browser paste into a hidden
 * textarea: a real paste event, so no permission prompt, and it works in the proxy's sandboxed
 * page and in a WKWebView. It hands the text to noVNC's own clipboard field, which sends it to
 * the server, then sends the guest a paste key through noVNC's key handling: Shift+Insert for
 * Cmd+V (the guest's universal paste: Omarchy's own Super+V sends it, and Chromium, GTK, foot and
 * alacritty all paste on it), the key as typed for Ctrl+V. It uses only the clipboard field and
 * keyboard events, which noVNC 1.3 (Ubuntu's) to 1.7 share.
 *
 * Installed into the box's noVNC from the host at every boot (vz), every cloud bootstrap (create,
 * start, resume) and every docker VNC start, so a box from an image or base baked before it gets
 * it without a re-bake.
 */
export const NOVNC_PASTE_FILE = 'agentbox-paste.js';

export const NOVNC_PASTE_JS = `// AgentBox: paste the viewer's clipboard into the box (written at boot by agentbox).
(function () {
  'use strict';
  if (window.__agentboxPaste) return;
  window.__agentboxPaste = true;

  var mac = /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent || '');
  var WAIT_MS = 300;
  var sink = null;
  var pending = null;

  function isScreen(el) {
    return !!el && el.tagName === 'CANVAS' && !!el.closest && !!el.closest('#noVNC_container');
  }

  function isPasteKey(e) {
    if (e.code !== 'KeyV' || e.altKey) return false;
    return mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  }

  function getSink() {
    if (sink) return sink;
    sink = document.createElement('textarea');
    sink.setAttribute('aria-hidden', 'true');
    sink.tabIndex = -1;
    sink.style.cssText =
      'position:fixed;left:-10000px;top:0;width:1px;height:1px;opacity:0;pointer-events:none;';
    sink.addEventListener('paste', onPaste);
    document.body.appendChild(sink);
    return sink;
  }

  function key(target, type, init) {
    init.bubbles = true;
    init.cancelable = true;
    target.dispatchEvent(new KeyboardEvent(type, init));
  }

  function tap(target, code, k, mods) {
    var down = { code: code, key: k };
    for (var m in mods) down[m] = mods[m];
    key(target, 'keydown', down);
    key(target, 'keyup', down);
  }

  // These go through noVNC's own key handling, so its record of the keys held down stays right.
  // They are untrusted events, which is how onKeyDown tells them from the user's.
  function sendPasteKey(p) {
    var screen = p.screen;
    if (p.meta) {
      // noVNC holds Cmd down on the server as Alt (or Super): release it first, or the guest
      // sees Alt+Shift+Insert. The real Cmd release later finds nothing held and is dropped.
      key(screen, 'keyup', { code: 'MetaLeft', key: 'Meta' });
      key(screen, 'keyup', { code: 'MetaRight', key: 'Meta' });
      key(screen, 'keydown', { code: 'ShiftLeft', key: 'Shift', shiftKey: true });
      tap(screen, 'Insert', 'Insert', { shiftKey: true });
      key(screen, 'keyup', { code: 'ShiftLeft', key: 'Shift' });
    } else {
      tap(screen, 'KeyV', p.shift ? 'V' : 'v', { ctrlKey: true, shiftKey: p.shift });
    }
  }

  function finish(text) {
    var p = pending;
    if (!p) return;
    pending = null;
    clearTimeout(p.timer);
    if (sink) sink.value = '';
    p.screen.focus({ preventScroll: true });
    if (text) {
      var field = document.getElementById('noVNC_clipboard_text');
      if (field) {
        field.value = text;
        field.dispatchEvent(new Event('change'));
      }
    }
    sendPasteKey(p);
  }

  function onPaste(e) {
    if (!pending) return;
    e.preventDefault();
    var data = e.clipboardData || window.clipboardData;
    finish(data ? data.getData('text/plain') || data.getData('text') : '');
  }

  function onKeyDown(e) {
    if (!e.isTrusted || e.repeat || !isScreen(e.target) || !isPasteKey(e)) return;
    // Keep the key from noVNC but not from the browser, whose paste then lands in the sink.
    // No paste event (nothing textual to paste) still sends the paste key, after WAIT_MS.
    e.stopImmediatePropagation();
    if (pending) finish('');
    pending = {
      screen: e.target,
      meta: e.metaKey,
      shift: e.shiftKey,
      timer: setTimeout(function () {
        finish('');
      }, WAIT_MS),
    };
    getSink().focus({ preventScroll: true });
  }

  window.addEventListener('keydown', onKeyDown, true);
})();
`;

/** Where a guest's noVNC may live: Arch's package, Debian/Ubuntu's, the bakes' tarball. */
export const NOVNC_DIRS = [
  '/usr/share/webapps/novnc',
  '/usr/share/novnc',
  '/usr/local/share/novnc',
];

/**
 * The guest command (bash, as the box user with `sudo` for the root-owned files, or as root with
 * `sudo: ''`; a shell variable such as `'$SUDO'` works too): write the script next to every
 * noVNC's `vnc.html` and load it from there. Rewrites the script each time (a newer CLI
 * may change it) and adds the tag once. Exit 1 with the reason on stderr when no noVNC was found
 * or a page has no `</head>` to put the tag before.
 */
export function novncPasteInstallCommand(
  opts: { dirs?: readonly string[]; sudo?: string } = {},
): string {
  const dirs = opts.dirs ?? NOVNC_DIRS;
  const sudo = opts.sudo ?? 'sudo -n';
  const asRoot = sudo ? `${sudo} ` : '';
  const b64 = Buffer.from(NOVNC_PASTE_JS, 'utf8').toString('base64');
  const tag = `<script src="${NOVNC_PASTE_FILE}"></script>`;
  return [
    'found=',
    `for d in ${dirs.join(' ')}; do`,
    '  [ -f "$d/vnc.html" ] || continue',
    '  found=1',
    `  echo '${b64}' | base64 -d | ${asRoot}tee "$d/${NOVNC_PASTE_FILE}" >/dev/null || exit 1`,
    `  ${asRoot}chmod 0644 "$d/${NOVNC_PASTE_FILE}" || exit 1`,
    `  grep -qF '${tag}' "$d/vnc.html" && continue`,
    `  ${asRoot}sed -i 's#</head>#${tag}</head>#' "$d/vnc.html" || exit 1`,
    `  grep -qF '${tag}' "$d/vnc.html" || { echo "no </head> in $d/vnc.html; noVNC was left as it is" >&2; exit 1; }`,
    'done',
    `[ -n "$found" ] || { echo 'no noVNC found (looked in ${dirs.join(', ')})' >&2; exit 1; }`,
  ].join('\n');
}
