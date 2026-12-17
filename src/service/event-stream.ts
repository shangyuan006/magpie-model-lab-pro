import type http from 'node:http';

interface SseClient {
  id: number;
  res: http.ServerResponse;
  queue: Array<{ key?: string; frame: string; bytes: number }>;
  queuedBytes: number;
  draining: boolean;
  lastWriteAt: number;
}

const MAX_QUEUE_BYTES = 512 * 1024;
const MAX_QUEUE_ITEMS = 256;
const HEARTBEAT_MS = 15_000;
const STALL_TIMEOUT_MS = 60_000;

export class EventStreamHub {
  private clients = new Map<number, SseClient>();
  private nextId = 1;
  private heartbeatTimer?: ReturnType<typeof setInterval>;

  constructor() {
    this.heartbeatTimer = setInterval(() => this.tickHeartbeat(), HEARTBEAT_MS);
    this.heartbeatTimer.unref?.();
  }

  addClient(res: http.ServerResponse, corsOrigin?: string): number {
    const id = this.nextId++;
    const headers: Record<string, string> = {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      vary: 'Origin',
    };
    if (corsOrigin) {
      headers['access-control-allow-origin'] = corsOrigin;
    }
    res.writeHead(200, headers);
    res.write(': connected\n\n');

    const client: SseClient = {
      id,
      res,
      queue: [],
      queuedBytes: 0,
      draining: false,
      lastWriteAt: Date.now(),
    };
    this.clients.set(id, client);

    const cleanup = () => {
      this.clients.delete(id);
    };
    res.on('close', cleanup);
    res.on('error', cleanup);
    res.on('drain', () => {
      client.draining = false;
      this.flushClient(client);
    });

    return id;
  }

  emit(event: string, data: unknown, coalesceKey?: string): void {
    const payload = JSON.stringify(data);
    const frame = `event: ${event}\ndata: ${payload}\n\n`;
    const bytes = Buffer.byteLength(frame, 'utf8');

    for (const client of this.clients.values()) {
      this.enqueue(client, { key: coalesceKey, frame, bytes });
    }
  }

  private enqueue(client: SseClient, item: { key?: string; frame: string; bytes: number }): void {
    if (client.res.writableEnded || client.res.destroyed) {
      this.clients.delete(client.id);
      return;
    }

    if (item.key) {
      const idx = client.queue.findIndex((q) => q.key === item.key);
      if (idx >= 0) {
        client.queuedBytes -= client.queue[idx].bytes;
        client.queue.splice(idx, 1);
      }
    }

    if (client.queue.length >= MAX_QUEUE_ITEMS || client.queuedBytes + item.bytes > MAX_QUEUE_BYTES) {
      const resyncFrame = `event: resync\ndata: ${JSON.stringify({ reason: 'backpressure', at: new Date().toISOString() })}\n\n`;
      client.queue = [{ key: '__resync__', frame: resyncFrame, bytes: Buffer.byteLength(resyncFrame, 'utf8') }];
      client.queuedBytes = client.queue[0].bytes;
    } else {
      client.queue.push(item);
      client.queuedBytes += item.bytes;
    }

    if (!client.draining) {
      this.flushClient(client);
    }
  }

  private flushClient(client: SseClient): void {
    while (client.queue.length > 0) {
      if (client.res.writableEnded || client.res.destroyed) {
        this.clients.delete(client.id);
        return;
      }
      const next = client.queue.shift()!;
      client.queuedBytes -= next.bytes;
      client.lastWriteAt = Date.now();
      const ok = client.res.write(next.frame);
      if (!ok) {
        client.draining = true;
        return;
      }
    }
  }

  private tickHeartbeat(): void {
    const now = Date.now();
    for (const client of this.clients.values()) {
      if (client.res.writableEnded || client.res.destroyed) {
        this.clients.delete(client.id);
        continue;
      }
      if (client.draining && now - client.lastWriteAt > STALL_TIMEOUT_MS) {
        client.res.destroy();
        this.clients.delete(client.id);
        continue;
      }
      this.enqueue(client, { key: '__ping__', frame: ': ping\n\n', bytes: 8 });
    }
  }

  closeAll(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    for (const client of this.clients.values()) {
      try {
        client.res.end();
      } catch {
        // Ignore
      }
    }
    this.clients.clear();
  }
}
