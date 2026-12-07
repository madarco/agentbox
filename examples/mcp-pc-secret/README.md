# mcp-pc-secret

The live check for `pc` placement (docs/mcp-servers-plan.md, Phase 3).

- `server.mjs`: a stdio MCP server meant to run **on the PC**. Its one tool,
  `pc_secret`, returns the PC relay's `PC_ONLY_VALUE` env var, the contents of
  `~/.agentbox-pc-only.txt` on the PC, its pid and its cwd.
- `box-proxy.mjs`: run **inside a docker box**. A stdio MCP server that sends
  each message to the box's relay as `mcp.message {server}`. It stands in for
  Phase 1's `agentbox-ctl mcp servers` entry until that is merged.

```bash
# On the PC. The relay must see PC_ONLY_VALUE, so start it with it set. The
# definition names PC_ONLY_VALUE as a secret key: a pc server gets only a small
# base env plus the keys it names, and the PC supplies their values.
echo "file-only-on-the-pc" > ~/.agentbox-pc-only.txt
PC_ONLY_VALUE=env-only-on-the-pc agentbox relay restart
curl -X PUT -H "authorization: Bearer $(cat ~/.agentbox/hub/token)" \
  -H 'content-type: application/json' \
  -d "{\"name\":\"pcsecret\",\"command\":\"node\",\"args\":[\"$PWD/examples/mcp-pc-secret/server.mjs\"],\"env\":{\"PC_ONLY_VALUE\":{\"secret\":\"PC_ONLY_VALUE\"}},\"placement\":\"pc\"}" \
  http://127.0.0.1:8787/api/v1/mcp/servers/pcsecret

# In the box
claude mcp add pcsecret -- node /tmp/box-proxy.mjs pcsecret
claude -p 'Call the pc_secret tool and print its raw output'

# Grant it on the PC, then call again
agentbox mcp grant pcsecret --yes
```
