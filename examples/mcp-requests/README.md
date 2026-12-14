# mcp-requests

A project that requests MCP servers (docs/mcp-servers-plan.md, Phase 4):
`agentbox.yaml`'s `mcp:` asks for `fake-yaml` (its key as `${FAKE_API_KEY}`, a
reference the hub library fills), `.mcp.json` asks for `fake-json`, and
`leaky` writes a credential into the file, so it is requested with an
`API_KEY` to set instead and the value never leaves the PC. Both servers are a copy of `examples/mcp-fake-server` (`server.mjs`), at `/workspace/server.mjs` in the box.

```
agentbox create -w examples/mcp-requests      # asks about fake-yaml and fake-json
agentbox mcp requests                          # what is waiting
agentbox mcp secret fake-yaml API_KEY          # the key fake-yaml reads
```
