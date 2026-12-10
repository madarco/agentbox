// `box.vzMacosClean`: a macOS box that looks like a Mac nobody has set up, to test a first
// install. Applied at every boot, from the base as it is (the base stays one for every box).

/** Where the base unpacks Node; `agentbox-ctl` keeps running from it. */
export const MACOS_PRIVATE_NODE = '/usr/local/lib/nodejs/bin/node';

/** Claude Code's managed folder on macOS; the base links it to /etc/claude-code. */
const CLAUDE_MANAGED_DIR = '/Library/Application Support/ClaudeCode';

/**
 * The guest script. Node leaves the PATH (the base links node/npm/npx/corepack into
 * /usr/local/bin), so `agentbox-ctl`, a `#!/usr/bin/env node` bundle, gets the private Node
 * in its shebang first. Claude Code's managed folder becomes a real folder that links every
 * file AgentBox writes to /etc/claude-code except CLAUDE.md, the box instructions: the
 * create still writes them there, and no agent reads them.
 */
export function macosCleanScript(): string {
  const m = `'${CLAUDE_MANAGED_DIR}'`;
  return [
    'set -e',
    'ctl=/usr/local/bin/agentbox-ctl',
    `if [ "$(head -n 1 "$ctl")" = '#!/usr/bin/env node' ]; then`,
    `  sudo -n sed -i '' '1s|.*|#!${MACOS_PRIVATE_NODE}|' "$ctl"`,
    'fi',
    'sudo -n rm -f /usr/local/bin/node /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack',
    `if [ -L ${m} ]; then`,
    `  sudo -n rm ${m}`,
    `  sudo -n mkdir -p ${m} /etc/claude-code/.claude`,
    `  sudo -n ln -sfn /etc/claude-code/managed-settings.json ${m}/managed-settings.json`,
    `  sudo -n ln -sfn /etc/claude-code/.claude ${m}/.claude`,
    'fi',
    'echo clean',
  ].join('\n');
}
