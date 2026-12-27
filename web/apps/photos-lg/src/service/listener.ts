import http from 'node:http';
import type { AddressInfo } from 'node:net';

export const MAX_BODY = 64 * 1024;
const REQUEST_MILLIS = 15_000;
const ANSWER_MILLIS = 5_000;
const MAX_CONNECTIONS = 4;

/**
 * Where the phone delivers its sealed reply: `POST /pair`, once, while the code is on screen.
 *
 * It holds no secrets and opens nothing. Each body goes to `onReply` as it came, and the app, which
 * has the one-time key, says whether it opened. Anyone on the network can connect, so it reads a
 * bounded request and answers 204 or 400 with no reason. A reply that does not open leaves it
 * listening, so a stray one cannot end the attempt. Plain HTTP, because the body is sealed to a key
 * read off this TV's own screen.
 */
export class PairingListener {
  private readonly server: http.Server;
  private readonly waiting = new Map<number, (accepted: boolean) => void>();
  private lastId = 0;
  private done = false;

  constructor(private readonly onReply: (id: number, body: string) => void, private readonly onAccepted: () => void = () => {}) {
    this.server = http.createServer((req, res) => this.serve(req, res));
    this.server.maxConnections = MAX_CONNECTIONS;
    this.server.requestTimeout = this.server.headersTimeout = REQUEST_MILLIS;
    this.server.on('clientError', (_e, socket) => socket.destroy());
  }

  listen(): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '0.0.0.0', () => resolve((this.server.address() as AddressInfo).port));
    });
  }

  private serve(req: http.IncomingMessage, res: http.ServerResponse): void {
    const end = (status: number) => {
      if (res.writableEnded) return;
      res.writeHead(status, { Connection: 'close' });
      res.end();
    };
    if (req.method !== 'POST' || req.url !== '/pair') return end(404);
    if (this.done || Number(req.headers['content-length'] ?? 0) > MAX_BODY) return end(400);
    // Node's own request timeout is only checked now and then; this one is exact.
    const deadline = setTimeout(() => req.destroy(), REQUEST_MILLIS);
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) { end(400); req.destroy(); } else chunks.push(chunk);
    });
    req.on('close', () => clearTimeout(deadline));
    req.on('end', () => {
      if (size > MAX_BODY || this.done) return end(400);
      const id = ++this.lastId;
      const late = setTimeout(() => this.answer(id, false), ANSWER_MILLIS);
      this.waiting.set(id, (accepted) => {
        clearTimeout(late);
        end(accepted ? 204 : 400);
      });
      this.onReply(id, Buffer.concat(chunks).toString('utf8'));
    });
  }

  /** The app's verdict on reply `id`. One winner: the first accepted ends the attempt. */
  answer(id: number, accepted: boolean): boolean {
    const reply = this.waiting.get(id);
    if (!reply) return false;
    this.waiting.delete(id);
    const wins = accepted && !this.done;
    if (wins) this.done = true;
    reply(wins);
    if (wins) {
      this.close();
      this.onAccepted();
    }
    return wins;
  }

  close(): void {
    this.done = true;
    for (const id of [...this.waiting.keys()]) this.answer(id, false);
    this.server.close();
  }
}

/** Private IPv4 addresses, the only ones a phone will send a key to. */
export function isPrivate(address: string): boolean {
  const [a, b] = address.split('.').map(Number);
  return a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}
