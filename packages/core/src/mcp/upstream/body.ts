/** Read a fetch body as text, refusing past `max` bytes (a hostile server cannot fill the hub's memory). */
export async function readCappedText(res: Response, max: number): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`the answer is over ${String(max)} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** As {@link readCappedText}, parsed as JSON; null when it is not JSON. */
export async function readCappedJson(res: Response, max: number): Promise<unknown> {
  const text = await readCappedText(res, max);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}
