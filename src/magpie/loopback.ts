import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import type { Readable } from 'node:stream';

export interface LoopbackRequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface LoopbackResponse {
  status: number;
  statusText: string;
  ok: boolean;
  headers: Record<string, string>;
  rawHeaders: string[];
  body: ReadableStream<Uint8Array>;
  text(): Promise<string>;
  json<T = unknown>(): Promise<T>;
  bytes(): Promise<Uint8Array>;
}

function decodeBodyStream(res: http.IncomingMessage): Readable {
  const encoding = String(res.headers['content-encoding'] || '').toLowerCase().trim();
  if (encoding === 'gzip' || encoding === 'x-gzip') {
    const gunzip = zlib.createGunzip();
    res.pipe(gunzip);
    return gunzip;
  }
  if (encoding === 'deflate') {
    const inflate = zlib.createInflate();
    res.pipe(inflate);
    return inflate;
  }
  if (encoding === 'br') {
    const brotli = zlib.createBrotliDecompress();
    res.pipe(brotli);
    return brotli;
  }
  return res;
}

function readableToWebStream(stream: Readable, req: http.ClientRequest): ReadableStream<Uint8Array> {
  let closed = false;
  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        stream.on('data', (chunk: Buffer | Uint8Array) => {
          if (closed) return;
          const bytes = chunk instanceof Uint8Array ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength) : new Uint8Array(Buffer.from(chunk));
          controller.enqueue(bytes);
          if ((controller.desiredSize ?? 1) <= 0) {
            stream.pause();
          }
        });
        stream.on('end', () => {
          if (closed) return;
          closed = true;
          controller.close();
        });
        stream.on('error', (err) => {
          if (closed) return;
          closed = true;
          controller.error(err);
        });
      },
      pull() {
        if (!closed && stream.isPaused()) {
          stream.resume();
        }
      },
      cancel() {
        closed = true;
        stream.destroy();
        req.destroy();
      },
    },
    { highWaterMark: 65536 },
  );
}

/**
 * Proxy-free loopback HTTP/HTTPS client using node:http / node:https with agent: false
 * and connection: close so Bun/Node never route local Magpie gateway calls through HTTP(S)_PROXY.
 */
export function loopbackFetch(
  rawUrl: string,
  options: LoopbackRequestOptions = {},
): Promise<LoopbackResponse> {
  const parsed = new URL(rawUrl);
  const isHttps = parsed.protocol === 'https:';
  const transport = isHttps ? https : http;

  return new Promise<LoopbackResponse>((resolvePromise, rejectPromise) => {
    let settled = false;
    const headers: Record<string, string> = {
      connection: 'close',
      'accept-encoding': 'gzip, deflate, br',
      ...(options.headers || {}),
    };

    const bodyBuf =
      options.body === undefined
        ? undefined
        : typeof options.body === 'string'
          ? Buffer.from(options.body, 'utf8')
          : Buffer.from(options.body);

    if (bodyBuf && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
      headers['content-length'] = String(bodyBuf.byteLength);
    }

    const req = transport.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname.replace(/^\[|\]$/g, ''),
        port: parsed.port || (isHttps ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: options.method || 'GET',
        headers,
        agent: false,
      },
      (res) => {
        if (settled) return;
        settled = true;
        clearTimer();

        const headerMap: Record<string, string> = {};
        for (let i = 0; i < res.rawHeaders.length; i += 2) {
          const k = res.rawHeaders[i].toLowerCase();
          const v = res.rawHeaders[i + 1];
          headerMap[k] = headerMap[k] ? `${headerMap[k]}, ${v}` : v;
        }

        const decoded = decodeBodyStream(res);
        const webStream = readableToWebStream(decoded, req);

        const collectBytes = async (): Promise<Uint8Array> => {
          const chunks: Uint8Array[] = [];
          let total = 0;
          const reader = webStream.getReader();
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              chunks.push(value);
              total += value.byteLength;
            }
          } finally {
            reader.releaseLock();
          }
          const merged = new Uint8Array(total);
          let offset = 0;
          for (const chunk of chunks) {
            merged.set(chunk, offset);
            offset += chunk.byteLength;
          }
          return merged;
        };

        const status = res.statusCode ?? 0;
        resolvePromise({
          status,
          statusText: res.statusMessage ?? '',
          ok: status >= 200 && status < 300,
          headers: headerMap,
          rawHeaders: [...res.rawHeaders],
          body: webStream,
          bytes: collectBytes,
          text: async () => new TextDecoder('utf-8').decode(await collectBytes()),
          json: async <T = unknown>() =>
            JSON.parse(new TextDecoder('utf-8').decode(await collectBytes())) as T,
        });
      },
    );

    let timer: ReturnType<typeof setTimeout> | undefined;
    const clearTimer = () => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimer();
      req.destroy();
      rejectPromise(err);
    };

    if (options.timeoutMs && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        fail(Object.assign(new Error(`Loopback request timed out after ${options.timeoutMs}ms`), { name: 'AbortError' }));
      }, options.timeoutMs);
    }

    const onAbort = () => {
      fail(Object.assign(new Error('Request aborted'), { name: 'AbortError' }));
    };

    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener('abort', onAbort, { once: true });
      req.on('close', () => {
        options.signal?.removeEventListener('abort', onAbort);
        clearTimer();
      });
    } else {
      req.on('close', clearTimer);
    }

    req.on('error', (err) => fail(err));

    if (bodyBuf) {
      req.write(bodyBuf);
    }
    req.end();
  });
}

/**
 * Restores UTF-8 bytes from HTTP headers that were decoded as ISO-8859-1 ByteStrings.
 */
export function decodeUtf8HeaderValue(raw: string | undefined): string | undefined {
  if (raw === undefined || raw === '') return raw;
  try {
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) {
      const code = raw.charCodeAt(i);
      if (code > 0xff) return raw;
      bytes[i] = code;
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return raw;
  }
}

export function encodeHeaderAccountPin(pin: string): string {
  return /[^\x20-\x7e]/.test(pin) ? encodeURIComponent(pin) : pin;
}
