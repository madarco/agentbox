# mcp-oauth-mock

A remote MCP server with OAuth in one dependency-free file, for checking the
`hub` placement of [MCP servers in boxes](../../docs/mcp-servers-plan.md)
without a real Linear or Notion account.

It serves protected-resource and authorization-server metadata, dynamic
client registration, the authorization code flow with PKCE S256 (the
`/authorize` step approves at once and redirects, so `curl` can drive it),
refresh tokens, and a bearer-checked Streamable HTTP endpoint at `/mcp` with
one read-only tool (`get_forecast`) and one destructive tool (`delete_city`).

```sh
PORT=8931 node examples/mcp-oauth-mock/server.mjs
# TOKEN_TTL=30 makes access tokens expire after 30 s, to watch the hub refresh.
```

Then, against a hub on the same machine:

```sh
curl -X PUT -H "authorization: Bearer $(cat ~/.agentbox/hub/token)" \
  -H 'content-type: application/json' \
  -d '{"name":"mock","url":"http://127.0.0.1:8931/mcp","placement":"hub"}' \
  http://127.0.0.1:8787/api/v1/mcp/servers/mock
agentbox mcp login mock --local --no-open   # prints the authorize URL
curl -sI '<that URL>' | grep -i location     # the mock approves; follow it:
curl -s '<the location>'                     # lands on the hub, which finishes
agentbox mcp test mock --local
```

Nothing here is secure: it is a test fixture. It keeps everything in memory
and never prints a token.
