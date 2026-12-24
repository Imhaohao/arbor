// Reads replies from servers we do not control, which may send far too much.

export const MAX_REPLY_BYTES = 4_000_000;

export class ReplyTooLarge extends Error {
  constructor(limit: number) {
    super(`the reply is larger than ${Math.round(limit / 1_000_000)} MB`);
  }
}

/** Hands over each piece of text as it arrives and hangs up once `limit` is passed. */
export async function* readChunks(res: Response, limit = MAX_REPLY_BYTES): AsyncGenerator<string> {
  if (!res.body) return;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let received = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        const rest = decoder.decode();
        if (rest) yield rest;
        return;
      }
      received += value.byteLength;
      if (received > limit) throw new ReplyTooLarge(limit);
      yield decoder.decode(value, { stream: true });
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

export async function readText(res: Response, limit = MAX_REPLY_BYTES): Promise<string> {
  const pieces: string[] = [];
  for await (const piece of readChunks(res, limit)) pieces.push(piece);
  return pieces.join("");
}

export async function readJson<T>(res: Response, limit = MAX_REPLY_BYTES): Promise<T> {
  return JSON.parse(await readText(res, limit)) as T;
}
