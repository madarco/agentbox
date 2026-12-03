// Canonical site metadata, shared by the root layout (defaults) and the docs
// pages (per-page overrides). Mirrors the hand-written <head> in
// `public/home.html` so the Next-rendered docs match the static marketing page.
export const SITE = {
  url: 'https://agent-box.sh',
  name: 'AgentBox',
  title: 'AgentBox: from local sandboxes to software factory',
  description:
    'Run Claude Code, Codex and OpenCode in isolated boxes, on your laptop, your own servers or any cloud. Keep your own editor and terminal. Free, open source and self-hosted.',
  twitterCreator: '@madarco',
  ogImage: {
    url: '/cover.jpg',
    width: 1586,
    height: 992,
    alt: 'AgentBox: multiple agents, single command, full isolation',
  },
} as const;
