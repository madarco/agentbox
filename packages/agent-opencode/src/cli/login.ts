/**
 * OpenCode's guided-login detector — see `../../lib/agent-login-specs.ts` for what
 * a detector is and why the flow is driven from the host.
 */

import { stripAnsi, trimUrl, URL_BODY, INVALID_CODE, type AgentLoginSpec } from '@agentbox/cli-kit';

// `opencode auth login` is a per-provider prompt TREE (clack), not one prompt:
// most providers ask for an API key, `opencode` prefixes a "create a key at
// <url>" note, and github-copilot opens a nested select. We drive the shapes we
// can recognize and hand the rest back to the passthrough.
const OPENCODE_API_KEY = /Enter your API key/i;
const OPENCODE_KEY_HINT = new RegExp(`Create an api key at\\s+(https?://${URL_BODY}*)`, 'i');
// The clack prompt symbol keeps this off prose that merely says "select".
const OPENCODE_SELECT = /[◆◇]\s+Select\s+([^\n]+)/i;
const OPENCODE_UNKNOWN_PROVIDER = /Unknown provider\s+"([^"]*)"/i;
const OPENCODE_OAUTH_URL = new RegExp(
  `https?://${URL_BODY}*(?:oauth|device|authorize)${URL_BODY}*`,
  'i',
);
// A headless (device) method prints `Go to: <url>` then `Enter code: ABCD-12345`
// and polls on its own: nothing is pasted back.
const OPENCODE_DEVICE_CODE = /Enter code:\s*([A-Z0-9]{4,}-[A-Z0-9]{4,})/;
// `--provider` without `--method` on a provider with several methods (openai:
// browser, headless, API key) opens this select before anything else.
const OPENCODE_METHOD_SELECT = /[◆◇]\s+Login method\b/i;
const OPENCODE_SELECT_OPTION = /^[│|]?\s*[●○]\s+(.+?)\s*$/gm;

/**
 * The `unsupported` reason the detector gives for the login-method select. The
 * runtime asks for the method on the host and runs the login again with
 * `--method`, so the options ride in the reason.
 */
export const LOGIN_METHOD_REASON = 'it asks for a Login method: ';

/** The method labels carried by a {@link LOGIN_METHOD_REASON} reason, or null. */
export function loginMethodOptions(reason: string | undefined): string[] | null {
  if (!reason?.startsWith(LOGIN_METHOD_REASON)) return null;
  try {
    const parsed: unknown = JSON.parse(reason.slice(LOGIN_METHOD_REASON.length));
    return Array.isArray(parsed) ? parsed.filter((o): o is string => typeof o === 'string') : null;
  } catch {
    return null;
  }
}

export const OPENCODE_LOGIN_SPEC: AgentLoginSpec = {
  agent: 'opencode',
  defaultArgs: [],
  detect(buf) {
    const clean = stripAnsi(buf);

    const unknown = clean.match(OPENCODE_UNKNOWN_PROVIDER);
    if (unknown) return { kind: 'unsupported', reason: `unknown provider "${unknown[1] ?? ''}"` };

    if (OPENCODE_API_KEY.test(clean)) {
      const hint = clean.match(OPENCODE_KEY_HINT)?.[1];
      return hint
        ? { kind: 'secret', label: 'API key', hint: trimUrl(hint) }
        : { kind: 'secret', label: 'API key' };
    }

    const method = OPENCODE_METHOD_SELECT.exec(clean);
    if (method) {
      const rest = clean.slice(method.index + method[0].length);
      // Wait for the whole select (its closing `└`) so no option is missed.
      if (!rest.includes('└')) return null;
      const options = [...rest.slice(0, rest.indexOf('└')).matchAll(OPENCODE_SELECT_OPTION)]
        .map((m) => (m[1] ?? '').trim())
        .filter((o) => o.length > 0);
      if (options.length > 0) {
        return { kind: 'unsupported', reason: LOGIN_METHOD_REASON + JSON.stringify(options) };
      }
    }

    const oauth = clean.match(OPENCODE_OAUTH_URL);
    if (oauth) {
      const url = trimUrl(oauth[0]);
      const code = OPENCODE_DEVICE_CODE.exec(clean)?.[1];
      if (code) return { kind: 'browser-only', url, userCode: code };
      // The code prints on the line after the device URL: wait for it rather
      // than asking for a paste the flow never reads.
      if (/\/device\b/i.test(url)) return null;
      return { kind: 'paste-code', url };
    }

    // A select we didn't skip with `--provider` / `--method` (e.g.
    // github-copilot's deployment-type picker). Can't be driven from the host.
    const select = clean.match(OPENCODE_SELECT)?.[1];
    if (select) return { kind: 'unsupported', reason: `it asks to Select ${select.trim()}` };

    return null;
  },
  invalidInputPattern: INVALID_CODE,
};
