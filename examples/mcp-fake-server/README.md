# mcp-fake-server

A dependency-free stdio MCP server for testing the MCP library
([`docs/mcp-servers-plan.md`](../../docs/mcp-servers-plan.md)). It wants an
`API_KEY` in its env and never prints it: `key_check` reports whether it got
one (length and a sha256 prefix), `add` adds two numbers.

```
agentbox mcp add fake --command node --arg /workspace/examples/mcp-fake-server/server.mjs \
  --secret API_KEY=fake-key-for-testing
```
