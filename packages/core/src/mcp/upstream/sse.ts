/** A server-sent events reader over a fetch body (the WHATWG event-stream format). */

export interface SseEvent {
  event: string;
  data: string;
  id?: string;
}

/** A line, and an event's data, may not grow past these (a hostile stream cannot fill memory). */
export const SSE_MAX_LINE_BYTES = 1024 * 1024;
export const SSE_MAX_EVENT_BYTES = 8 * 1024 * 1024;

/** Yield each event of `body` until it ends or `signal` aborts. Throws past the caps. */
export async function* readSse(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<SseEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let event = '';
  let data: string[] = [];
  let dataSize = 0;
  let id: string | undefined;
  const onAbort = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    for (;;) {
      if (signal?.aborted) return;
      const { value, done } = await reader.read();
      if (done) return;
      buf += decoder.decode(value, { stream: true });
      if (buf.length > SSE_MAX_LINE_BYTES && !/\r|\n/.test(buf)) {
        throw new Error('an event-stream line is too long');
      }
      let nl: number;
      while ((nl = buf.search(/\r\n|\r|\n/)) !== -1) {
        // A lone CR at the end may be the first half of a CRLF still to come.
        if (buf[nl] === '\r' && nl === buf.length - 1) break;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + (buf[nl] === '\r' && buf[nl + 1] === '\n' ? 2 : 1));
        if (line === '') {
          if (data.length > 0) {
            yield { event: event || 'message', data: data.join('\n'), ...(id ? { id } : {}) };
          }
          event = '';
          data = [];
          dataSize = 0;
          continue;
        }
        if (line.startsWith(':')) continue;
        const colon = line.indexOf(':');
        const field = colon === -1 ? line : line.slice(0, colon);
        let value = colon === -1 ? '' : line.slice(colon + 1);
        if (value.startsWith(' ')) value = value.slice(1);
        if (field === 'event') event = value;
        else if (field === 'data') {
          dataSize += value.length + 1;
          if (dataSize > SSE_MAX_EVENT_BYTES) throw new Error('an event-stream event is too large');
          data.push(value);
        } else if (field === 'id') id = value;
      }
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
}
