// Live-updates SSE stream. The browser subscribes with EventSource; the custom
// server's HubNotifier (globalThis.__AGENTBOX_HUB_NOTIFIER) fires a `change`
// whenever the pending-approval set mutates, and a `ping` heartbeat every 15s
// doubles as a catch-all refresh for box changes made outside the hub.
//
// This is a same-origin Next route gated by proxy.ts (the matcher excludes only
// `api/auth`, not `api/events`), which auths it exactly like /api/v1: the browser
// token/session cookie rides along, and a headless client (the tray against a
// remote control box) subscribes with an Authorization: Bearer key. It is NOT a
// relay route (the relay owns `/events` POST, not `/api/events`), so it falls
// through to Next on the embedded server. On vercel there is no notifier — the
// stream degrades to heartbeats only.
//
// A `change` carries no data, so there is nothing of an organization to filter:
// the refetch it triggers is the scoped read. The one event with data,
// `task.assigned`, goes only to the stream of the person it names (the gate's
// stamped user), and a client that does not know it ignores it.
import { onTaskAssigned } from '@/app/(workspaces)/lib/task-notify';
import { requireOrg } from '@/lib/request-scope';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const HEARTBEAT_MS = 15_000;

export function GET(req: Request): Response {
  const notifier = globalThis.__AGENTBOX_HUB_NOTIFIER;
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (event: string, data: unknown = {}): void => {
        try {
          controller.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        } catch {
          /* stream closed between abort and interval tick */
        }
      };
      send('open');
      const unsub = notifier?.subscribe(() => send('change')) ?? (() => {});
      const { userId } = requireOrg(req);
      const unsubTasks = userId
        ? onTaskAssigned(userId, (e) => send('task.assigned', e))
        : () => {};
      const ping = setInterval(() => send('ping'), HEARTBEAT_MS);
      req.signal.addEventListener('abort', () => {
        clearInterval(ping);
        unsub();
        unsubTasks();
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      });
    },
  });

  return new Response(stream, {
    headers: {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    },
  });
}
