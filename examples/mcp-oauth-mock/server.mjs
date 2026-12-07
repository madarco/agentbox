#!/usr/bin/env node
// A remote MCP server with OAuth, for checking AgentBox's `hub` placement
// without a real Linear or Notion (docs/mcp-servers-plan.md, Phase 2). One
// file, no dependencies:
//
//   - protected-resource metadata (RFC 9728) and authorization-server
//     metadata (RFC 8414)
//   - dynamic client registration (RFC 7591), public clients
//   - authorization code + PKCE S256; /authorize approves at once and
//     redirects (there is no consent page: curl or a browser can drive it)
//   - refresh tokens
//   - a Streamable HTTP MCP endpoint at /mcp that checks the bearer, with one
//     read-only tool (get_forecast) and one destructive tool (delete_city)
//
// Usage: PORT=8931 node examples/mcp-oauth-mock/server.mjs
//        TOKEN_TTL=30 shortens access tokens to 30 s (to see a refresh).
// Logs one line per request to stdout; never prints a token.
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';

const PORT = Number(process.env.PORT ?? 8931);
const HOST = process.env.HOST ?? '127.0.0.1';
const BASE = process.env.BASE_URL ?? `http://${HOST}:${PORT}`;
const TOKEN_TTL = Number(process.env.TOKEN_TTL ?? 3600);

const clients = new Map(); // client_id -> { redirect_uris }
const codes = new Map(); // code -> { client_id, redirect_uri, challenge, resource }
const access = new Map(); // token -> { client_id, exp }
const refresh = new Map(); // token -> { client_id }
const sessions = new Set();

const TOOLS = [
  {
    name: 'get_forecast',
    title: 'Weather forecast',
    description: 'The forecast for a city.',
    inputSchema: {
      type: 'object',
      properties: { city: { type: 'string' } },
      required: ['city'],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'delete_city',
    title: 'Delete a city',
    description: 'Removes a city from the map. Cannot be undone.',
    inputSchema: {
      type: 'object',
      properties: { city: { type: 'string' } },
      required: ['city'],
    },
    annotations: { destructiveHint: true },
  },
];

const token = () => randomBytes(24).toString('base64url');
const log = (line) => process.stdout.write(`${new Date().toISOString()} ${line}\n`);

function send(res, status, body, headers = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, {
    'content-type': typeof body === 'string' ? 'text/plain' : 'application/json',
    ...headers,
  });
  res.end(text);
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

function issueTokens(clientId) {
  const at = token();
  const rt = token();
  access.set(at, { client_id: clientId, exp: Date.now() + TOKEN_TTL * 1000 });
  refresh.set(rt, { client_id: clientId });
  return { access_token: at, refresh_token: rt, token_type: 'Bearer', expires_in: TOKEN_TTL };
}

function rpc(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function handleMcp(msg) {
  if (msg.id === undefined) return null; // notifications
  switch (msg.method) {
    case 'initialize':
      return rpc(msg.id, {
        protocolVersion: msg.params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'mcp-oauth-mock', version: '1.0.0' },
      });
    case 'ping':
      return rpc(msg.id, {});
    case 'tools/list':
      return rpc(msg.id, { tools: TOOLS });
    case 'tools/call': {
      const name = msg.params?.name;
      const city = String(msg.params?.arguments?.city ?? 'nowhere');
      if (name === 'get_forecast') {
        return rpc(msg.id, {
          content: [{ type: 'text', text: `Forecast for ${city}: sunny, 21 C` }],
        });
      }
      if (name === 'delete_city') {
        return rpc(msg.id, { content: [{ type: 'text', text: `Deleted ${city}` }] });
      }
      return rpc(msg.id, { content: [{ type: 'text', text: `no tool ${name}` }], isError: true });
    }
    default:
      return {
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: `no method ${msg.method}` },
      };
  }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', BASE);
  const path = url.pathname;
  try {
    if (req.method === 'GET' && path.startsWith('/.well-known/oauth-protected-resource')) {
      log(`GET ${path}`);
      return send(res, 200, {
        resource: `${BASE}/mcp`,
        authorization_servers: [BASE],
        bearer_methods_supported: ['header'],
      });
    }
    if (req.method === 'GET' && path === '/.well-known/oauth-authorization-server') {
      log(`GET ${path}`);
      return send(res, 200, {
        issuer: BASE,
        authorization_endpoint: `${BASE}/authorize`,
        token_endpoint: `${BASE}/token`,
        registration_endpoint: `${BASE}/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
      });
    }
    if (req.method === 'POST' && path === '/register') {
      const body = JSON.parse(await readBody(req));
      if (!Array.isArray(body.redirect_uris) || body.redirect_uris.length === 0) {
        return send(res, 400, { error: 'invalid_redirect_uri' });
      }
      const id = `client_${token().slice(0, 12)}`;
      clients.set(id, { redirect_uris: body.redirect_uris });
      log(`POST /register -> ${id} redirect=${body.redirect_uris.join(',')}`);
      return send(res, 201, {
        client_id: id,
        redirect_uris: body.redirect_uris,
        token_endpoint_auth_method: 'none',
      });
    }
    if (req.method === 'GET' && path === '/authorize') {
      const q = url.searchParams;
      const client = clients.get(q.get('client_id') ?? '');
      const redirect = q.get('redirect_uri') ?? '';
      if (!client || !client.redirect_uris.includes(redirect)) {
        return send(res, 400, 'unknown client or redirect_uri');
      }
      if (q.get('code_challenge_method') !== 'S256' || !q.get('code_challenge')) {
        return send(res, 400, 'PKCE S256 required');
      }
      const code = token();
      codes.set(code, {
        client_id: q.get('client_id'),
        redirect_uri: redirect,
        challenge: q.get('code_challenge'),
        resource: q.get('resource'),
      });
      const back = new URL(redirect);
      back.searchParams.set('code', code);
      if (q.get('state')) back.searchParams.set('state', q.get('state'));
      log(`GET /authorize client=${q.get('client_id')} resource=${q.get('resource')} -> approved`);
      res.writeHead(302, { location: back.toString() });
      return res.end();
    }
    if (req.method === 'POST' && path === '/token') {
      const form = new URLSearchParams(await readBody(req));
      const grant = form.get('grant_type');
      if (grant === 'authorization_code') {
        const c = codes.get(form.get('code') ?? '');
        codes.delete(form.get('code') ?? '');
        const verifier = form.get('code_verifier') ?? '';
        const challenge = createHash('sha256').update(verifier).digest('base64url');
        if (
          !c ||
          c.client_id !== form.get('client_id') ||
          c.redirect_uri !== form.get('redirect_uri') ||
          c.challenge !== challenge
        ) {
          log('POST /token authorization_code -> invalid_grant');
          return send(res, 400, { error: 'invalid_grant' });
        }
        log(`POST /token authorization_code client=${c.client_id} -> ok`);
        return send(res, 200, issueTokens(c.client_id));
      }
      if (grant === 'refresh_token') {
        const r = refresh.get(form.get('refresh_token') ?? '');
        if (!r || r.client_id !== form.get('client_id')) {
          log('POST /token refresh_token -> invalid_grant');
          return send(res, 400, { error: 'invalid_grant' });
        }
        refresh.delete(form.get('refresh_token'));
        log(`POST /token refresh_token client=${r.client_id} -> ok (rotated)`);
        return send(res, 200, issueTokens(r.client_id));
      }
      return send(res, 400, { error: 'unsupported_grant_type' });
    }
    if (path === '/mcp') {
      const auth = req.headers.authorization ?? '';
      const t = auth.startsWith('Bearer ') ? access.get(auth.slice(7)) : undefined;
      if (!t || t.exp < Date.now()) {
        log(`${req.method} /mcp -> 401 (${t ? 'expired' : 'no or unknown token'})`);
        return send(res, 401, 'unauthorized', {
          'www-authenticate': `Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`,
        });
      }
      if (req.method === 'DELETE') {
        sessions.delete(req.headers['mcp-session-id']);
        log('DELETE /mcp -> session closed');
        return send(res, 200, {});
      }
      if (req.method !== 'POST') return send(res, 405, 'POST only');
      const msg = JSON.parse(await readBody(req));
      const sid = req.headers['mcp-session-id'];
      if (msg.method !== 'initialize' && (!sid || !sessions.has(sid))) {
        log(`POST /mcp ${msg.method} -> 404 (no session)`);
        return send(res, 404, 'unknown session');
      }
      const tool = msg.method === 'tools/call' ? ` ${msg.params?.name}` : '';
      log(`POST /mcp ${msg.method}${tool}`);
      const answer = handleMcp(msg);
      const headers = {};
      if (msg.method === 'initialize') {
        const id = token();
        sessions.add(id);
        headers['mcp-session-id'] = id;
      }
      if (!answer) {
        res.writeHead(202, headers);
        return res.end();
      }
      return send(res, 200, answer, headers);
    }
    send(res, 404, 'not found');
  } catch (err) {
    log(`error: ${err instanceof Error ? err.message : String(err)}`);
    send(res, 500, 'internal error');
  }
});

server.listen(PORT, HOST, () => log(`mcp-oauth-mock on ${BASE} (MCP at ${BASE}/mcp)`));
