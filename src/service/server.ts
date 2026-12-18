import { createHmac, randomBytes } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { mkdir, open, readFile } from 'node:fs/promises';
import http from 'node:http';
import type { Socket } from 'node:net';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ResolvedConfig } from '../magpie/config.ts';
import { discoverMagpieTargets } from '../magpie/accounts.ts';
import type { AccountTarget, MonitorPlan, PelicanRun } from '../types.ts';
import { LabStore } from '../storage/store.ts';
import { EventStreamHub } from './event-stream.ts';
import {
  makeControlToken,
  probeExistingServiceHealth,
  removeOwnerRecordIfMatch,
  requestPortHandover,
  safeTokenEquals,
  writeOwnerRecordAtomic,
} from './lifecycle.ts';
import { FingerprintBankManager } from '../engines/fingerprint-bank.ts';
import { createPendingPelicanRun, executePelicanRun, PELICAN_SCENES } from '../engines/pelican.ts';
import { createPendingReasoningRun, executeReasoningRun, REASONING_SUITES } from '../engines/reasoning.ts';
import { createPendingFingerprintRun, executeFingerprintRun } from '../engines/fingerprint-runner.ts';
import {
  captureFramesHeadlessCdp,
  detectHeadlessChromeBinary,
  evaluateDegradationVerdicts,
  runVisualJudge,
} from '../engines/visual-judge.ts';
import { computeNextScheduledTime, MonitorScheduler } from '../engines/scheduler.ts';
import { DEMO_TARGETS, seedDemoStoreIfEmpty } from '../demo/seed.ts';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

const MAX_JSON_BODY_BYTES = 16 * 1024 * 1024;

function resolveUiDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, '..', '..', 'dist', 'ui'),
    resolve(here, 'ui'),
    join(process.cwd(), 'dist', 'ui'),
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, 'index.html'))) return dir;
  }
  return candidates[0];
}

function validateUiOrigin(raw?: string | null): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.origin === 'null') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Builds HTTP-header CSP compatible with Magpie Desktop (macOS/Linux wails://localhost + WebKitGTK),
 * Magpie Docker/Web (opaque sandboxed iframe under /_magpie/plugin/<tok>/_magpie/service/), and standalone browser.
 * IMPORTANT: Never emits `frame-ancestors` on the root service document!
 */
export function buildServiceCsp(port: number, uiOrigin: string | null): string {
  const sources = [
    `'self'`,
    `http://127.0.0.1:${port}`,
    `http://localhost:${port}`,
    `http://[::1]:${port}`,
  ];
  if (uiOrigin && !sources.includes(uiOrigin)) {
    sources.push(uiOrigin);
  }
  const srcList = sources.join(' ');
  return [
    `default-src ${srcList}`,
    `script-src ${srcList}`,
    `style-src ${srcList} 'unsafe-inline'`,
    `img-src ${srcList} data: blob:`,
    `connect-src ${srcList}`,
    `font-src ${srcList} data:`,
    `frame-src 'self' data: blob:`,
    `object-src 'none'`,
    `base-uri 'self'`,
  ].join('; ');
}

function isAllowedHost(hostHeader: string | undefined, port: number): boolean {
  if (!hostHeader) return false;
  const normalized = hostHeader.trim().toLowerCase();
  return (
    normalized === `127.0.0.1:${port}` ||
    normalized === `localhost:${port}` ||
    normalized === `[::1]:${port}`
  );
}

function resolveAllowedCorsOrigin(
  originHeader: string | undefined,
  port: number,
  knownUiOrigins: Set<string>,
): string | null {
  if (!originHeader) return null;
  const trimmed = originHeader.trim();
  if (trimmed === 'null') return 'null';
  const low = trimmed.toLowerCase();
  if (
    low === `http://127.0.0.1:${port}` ||
    low === `http://localhost:${port}` ||
    low === `http://[::1]:${port}`
  ) {
    return trimmed;
  }
  if (knownUiOrigins.has(trimmed)) return trimmed;
  return null;
}

async function readOrCreateSalt(dataDir: string): Promise<string> {
  const saltPath = join(dataDir, '.service-identity-salt');
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  try {
    return (await readFile(saltPath, 'utf8')).trim();
  } catch {
    const salt = randomBytes(32).toString('hex');
    try {
      const fh = await open(saltPath, 'wx', 0o600);
      try {
        await fh.writeFile(salt, 'utf8');
        await fh.sync();
      } finally {
        await fh.close();
      }
      return salt;
    } catch {
      return (await readFile(saltPath, 'utf8')).trim();
    }
  }
}

async function readJsonBody<T = Record<string, unknown>>(req: http.IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > MAX_JSON_BODY_BYTES) {
      throw Object.assign(new Error('Request body too large'), { statusCode: 413 });
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {} as T;
  return JSON.parse(raw) as T;
}

function parseFiniteInt(val: unknown, fallback: number, min: number, max: number): number {
  if (val === undefined || val === null || val === '') return fallback;
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

export interface RunningLabServer {
  port: number;
  url: string;
  sessionToken: string;
  controlToken: string;
  sharedExisting?: boolean;
  store: LabStore;
  close(): Promise<void>;
}

let lastGeneration = 0;
function nextGeneration(): number {
  const now = Date.now();
  lastGeneration = now > lastGeneration ? now : lastGeneration + 1;
  return lastGeneration;
}

export async function startLabServer(config: ResolvedConfig): Promise<RunningLabServer> {
  const store = new LabStore(config.dataDir);
  const events = new EventStreamHub();
  const bankManager = new FingerprintBankManager(config.dataDir, config.bankSource);
  const scheduler = new MonitorScheduler({
    gatewayUrl: config.gatewayUrl,
    apiKey: config.apiKey,
    store,
    events,
    bankManager,
    demo: config.demo,
  });

  const sessionToken = randomBytes(32).toString('hex');
  const controlToken = makeControlToken();
  const ownerNonce = randomBytes(12).toString('hex');
  const generation = nextGeneration();
  const knownUiOrigins = new Set<string>();
  const sockets = new Set<Socket>();
  const activeJobs = new Map<string, { controller: AbortController; promise: Promise<unknown> }>();
  const uiDir = resolveUiDir();
  const salt = await readOrCreateSalt(config.dataDir);
  const configDigest = createHmac('sha256', salt)
    .update(JSON.stringify({ gatewayUrl: config.gatewayUrl, apiKey: config.apiKey, demo: config.demo }))
    .digest('hex');

  let boundPort = config.port;
  let closed = false;

  const sendJson = (
    res: http.ServerResponse,
    status: number,
    payload: unknown,
    corsOrigin: string | null,
    headOnly = false,
  ) => {
    const body = JSON.stringify(payload);
    const headers: Record<string, string> = {
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(Buffer.byteLength(body, 'utf8')),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      vary: 'Origin',
    };
    if (corsOrigin) headers['access-control-allow-origin'] = corsOrigin;
    res.writeHead(status, headers);
    res.end(headOnly ? undefined : body);
  };

  const server = http.createServer(async (req, res) => {
    try {
      const method = (req.method || 'GET').toUpperCase();
      const isHead = method === 'HEAD';
      const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;

      if (!isAllowedHost(req.headers.host, boundPort)) {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(isHead ? undefined : 'Forbidden host');
        return;
      }

      const parsedUrl = new URL(req.url || '/', `http://127.0.0.1:${boundPort}`);
      const pathname = parsedUrl.pathname;

      if ((method === 'GET' || isHead) && pathname === '/_lab/health') {
        sendJson(
          res,
          200,
          {
            ok: true,
            service: 'magpie-model-lab-pro',
            version: '0.2.3',
            port: boundPort,
            configDigest,
            demo: config.demo,
          },
          null,
          isHead,
        );
        return;
      }

      // Collaborative port handover: strictly rejects browser Origin AND verifies newerThan generation
      if (method === 'POST' && pathname === '/internal/handover') {
        if (originHeader) {
          res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('Browser origins forbidden');
          return;
        }
        const providedControl = String(req.headers['x-lab-control'] || '');
        if (!safeTokenEquals(providedControl, controlToken)) {
          res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('Invalid control token');
          return;
        }
        const body = await readJsonBody<{ newerThan?: number }>(req);
        if (typeof body.newerThan === 'number' && body.newerThan < generation) {
          sendJson(res, 409, { ok: false, reason: 'stale_generation' }, null);
          return;
        }
        sendJson(res, 200, { ok: true, handingOver: true }, null);
        setTimeout(() => {
          void closeAll();
        }, 25);
        return;
      }

      const corsOrigin = resolveAllowedCorsOrigin(originHeader, boundPort, knownUiOrigins);
      if (originHeader && !corsOrigin) {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(isHead ? undefined : 'Forbidden origin');
        return;
      }

      if (method === 'OPTIONS') {
        const headers: Record<string, string> = {
          'access-control-allow-methods': 'GET, HEAD, POST, DELETE, OPTIONS',
          'access-control-allow-headers': 'content-type, authorization, x-lab-token',
          'access-control-max-age': '600',
          vary: 'Origin',
        };
        if (corsOrigin) headers['access-control-allow-origin'] = corsOrigin;
        res.writeHead(204, headers);
        res.end();
        return;
      }

      // Root HTML entry (GET or HEAD)
      if ((method === 'GET' || isHead) && (pathname === '/' || pathname === '/index.html')) {
        const uiOrigin = validateUiOrigin(parsedUrl.searchParams.get('uiOrigin'));
        if (uiOrigin) knownUiOrigins.add(uiOrigin);

        const htmlPath = join(uiDir, 'index.html');
        let html: string;
        if (existsSync(htmlPath)) {
          html = await readFile(htmlPath, 'utf8');
        } else {
          html = `<!doctype html><html><head><meta charset="utf-8"/><title>Model Lab Pro</title></head><body><div id="root">UI bundle missing. Run npm run build.</div></body></html>`;
        }

        const bootPayload = {
          token: sessionToken,
          demo: config.demo,
          theme: parsedUrl.searchParams.get('theme') || '',
          lang: parsedUrl.searchParams.get('lang') || 'zh-Hans',
          provider: parsedUrl.searchParams.get('provider') || '',
          tab: parsedUrl.searchParams.get('tab') || 'pelican',
          chromeAvailable: Boolean(detectHeadlessChromeBinary()),
        };

        const metaTag = `<meta name="model-lab-boot" content="${escapeHtmlAttr(JSON.stringify(bootPayload))}" />`;
        const injected = html.includes('</head>')
          ? html.replace('</head>', `  ${metaTag}\n  </head>`)
          : `${metaTag}${html}`;

        const headers: Record<string, string> = {
          'content-type': 'text/html; charset=utf-8',
          'content-length': String(Buffer.byteLength(injected, 'utf8')),
          'cache-control': 'no-store',
          'content-security-policy': buildServiceCsp(boundPort, uiOrigin),
          'x-content-type-options': 'nosniff',
          vary: 'Origin',
        };
        if (corsOrigin) headers['access-control-allow-origin'] = corsOrigin;
        res.writeHead(200, headers);
        res.end(isHead ? undefined : injected);
        return;
      }

      // API routes require per-session 256-bit memory token
      if (pathname.startsWith('/api/')) {
        const headerToken = String(req.headers['x-lab-token'] || '');
        const authHeader = String(req.headers.authorization || '');
        const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
        const provided = headerToken || bearerToken;

        if (!safeTokenEquals(provided, sessionToken)) {
          sendJson(
            res,
            401,
            { error: '会话令牌已失效，请刷新页面重新握手。', code: 'SESSION_EXPIRED' },
            corsOrigin,
            isHead,
          );
          return;
        }

        await handleApiRequest({
          req,
          res,
          method,
          pathname,
          parsedUrl,
          corsOrigin,
          config,
          store,
          events,
          bankManager,
          scheduler,
          activeJobs,
          sendJson,
        });
        return;
      }

      // Static assets strictly confined inside dist/ui AND must be regular files (no EISDIR 500 leak!)
      if (method === 'GET' || isHead) {
        const cleanRel = pathname.replace(/^\/+/, '');
        const resolvedPath = resolve(uiDir, cleanRel);
        const rel = relative(uiDir, resolvedPath);
        if (!rel || rel.startsWith('..') || rel.includes('..') || !existsSync(resolvedPath)) {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
          res.end(isHead ? undefined : 'Not Found');
          return;
        }
        let st;
        try {
          st = statSync(resolvedPath);
        } catch {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
          res.end(isHead ? undefined : 'Not Found');
          return;
        }
        if (!st.isFile()) {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
          res.end(isHead ? undefined : 'Not Found');
          return;
        }
        const content = isHead ? null : await readFile(resolvedPath);
        const ext = extname(resolvedPath).toLowerCase();
        const headers: Record<string, string> = {
          'content-type': MIME_TYPES[ext] || 'application/octet-stream',
          'content-length': String(st.size),
          'cache-control': cleanRel.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
          'x-content-type-options': 'nosniff',
          vary: 'Origin',
        };
        if (corsOrigin) headers['access-control-allow-origin'] = corsOrigin;
        res.writeHead(200, headers);
        res.end(isHead ? undefined : content);
        return;
      }

      res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
    } catch (err) {
      const status = (err as { statusCode?: number })?.statusCode || 500;
      const msg = (err as Error)?.message || 'Internal Server Error';
      const safeMsg = config.apiKey ? msg.replaceAll(config.apiKey, '[REDACTED]') : msg;
      if (!res.headersSent) {
        sendJson(res, status, { error: safeMsg }, null);
      }
    }
  });

  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  const listenOnce = () =>
    new Promise<number>((resolvePort, rejectPort) => {
      const onError = (err: NodeJS.ErrnoException) => {
        server.off('listening', onListening);
        rejectPort(err);
      };
      const onListening = () => {
        server.off('error', onError);
        const addr = server.address();
        const actualPort = typeof addr === 'object' && addr ? addr.port : config.port;
        resolvePort(actualPort);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(config.port, '127.0.0.1');
    });

  try {
    boundPort = await listenOnce();
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'EADDRINUSE' && config.port > 0) {
      // Check if an identical healthy instance is already serving (e.g. Desktop + magpie web sharing)
      const existingHealth = await probeExistingServiceHealth(config.port);
      if (existingHealth && existingHealth.configDigest === configDigest) {
        // Attempt polite handover if same host restarted; if caller explicitly wants handover, proceed
        const handedOver = await requestPortHandover(config.dataDir, config.port, generation);
        if (!handedOver) {
          // Reuse existing compatible service instance safely without crashing
          events.closeAll();
          return {
            port: config.port,
            url: `http://127.0.0.1:${config.port}/`,
            sessionToken,
            controlToken,
            sharedExisting: true,
            store,
            close: async () => {},
          };
        }
      } else {
        const handedOver = await requestPortHandover(config.dataDir, config.port, generation);
        if (!handedOver) throw err;
      }

      // Retry binding with backoff (Windows fsync + socket drain can take >200ms)
      let bound = false;
      let lastErr: unknown = err;
      for (const delay of [120, 200, 350, 500, 650]) {
        await new Promise((r) => setTimeout(r, delay));
        try {
          boundPort = await listenOnce();
          bound = true;
          break;
        } catch (retryErr) {
          lastErr = retryErr;
        }
      }
      if (!bound) throw lastErr;
    } else {
      throw err;
    }
  }

  await store.load();
  if (config.demo) {
    await seedDemoStoreIfEmpty(store);
  }
  await writeOwnerRecordAtomic(config.dataDir, {
    pid: process.pid,
    parentPid: process.ppid,
    port: boundPort,
    generation,
    nonce: ownerNonce,
    controlToken,
    startedAt: new Date().toISOString(),
  });
  scheduler.start();

  const closeAll = async () => {
    if (closed) return;
    closed = true;
    const jobs = Array.from(activeJobs.values());
    for (const job of jobs) {
      job.controller.abort();
    }
    if (jobs.length > 0) {
      await Promise.allSettled(jobs.map((j) => j.promise));
    }
    activeJobs.clear();
    await scheduler.close();
    events.closeAll();
    await store.flush();
    await removeOwnerRecordIfMatch(config.dataDir, ownerNonce);
    for (const sock of sockets) {
      try {
        sock.destroy();
      } catch {
        // Ignore
      }
    }
    sockets.clear();
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  };

  return {
    port: boundPort,
    url: `http://127.0.0.1:${boundPort}/`,
    sessionToken,
    controlToken,
    store,
    close: closeAll,
  };
}

function escapeHtmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

async function handleApiRequest(ctx: {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  method: string;
  pathname: string;
  parsedUrl: URL;
  corsOrigin: string | null;
  config: ResolvedConfig;
  store: LabStore;
  events: EventStreamHub;
  bankManager: FingerprintBankManager;
  scheduler: MonitorScheduler;
  activeJobs: Map<string, { controller: AbortController; promise: Promise<unknown> }>;
  sendJson: (
    res: http.ServerResponse,
    status: number,
    payload: unknown,
    corsOrigin: string | null,
    headOnly?: boolean,
  ) => void;
}): Promise<void> {
  const {
    req,
    res,
    method,
    pathname,
    corsOrigin,
    config,
    store,
    events,
    bankManager,
    scheduler,
    activeJobs,
    sendJson,
  } = ctx;

  const emitSummaryRefresh = () => {
    const runs = store.getRuns();
    events.emit(
      'summary:update',
      {
        plans: store.getPlans(),
        usageLedger: store.getUsageLedger(),
        fingerprintCalendar: store.getFingerprintCalendar(30),
        degradationVerdicts: evaluateDegradationVerdicts(runs),
        activeRunIds: Array.from(activeJobs.keys()),
      },
      'summary',
    );
  };

  if (method === 'GET' && pathname === '/api/events') {
    events.addClient(res, corsOrigin || undefined);
    return;
  }

  if (method === 'GET' && pathname === '/api/targets') {
    if (config.demo) {
      sendJson(res, 200, { targets: DEMO_TARGETS, warnings: [], demo: true }, corsOrigin);
      return;
    }
    const discovered = await discoverMagpieTargets({
      gatewayUrl: config.gatewayUrl,
      apiKey: config.apiKey,
    });
    sendJson(res, 200, { ...discovered, demo: false }, corsOrigin);
    return;
  }

  if (method === 'GET' && pathname === '/api/bootstrap') {
    const [discovered, snapshots, currentSnapshot] = await Promise.all([
      config.demo
        ? Promise.resolve({ targets: DEMO_TARGETS, warnings: [] as string[] })
        : discoverMagpieTargets({ gatewayUrl: config.gatewayUrl, apiKey: config.apiKey }),
      bankManager.listSnapshots(),
      bankManager.getCurrentMeta(),
    ]);
    const runs = store.getRuns();
    sendJson(
      res,
      200,
      {
        demo: config.demo,
        chromeAvailable: Boolean(detectHeadlessChromeBinary()),
        activeRunIds: Array.from(activeJobs.keys()),
        targets: discovered.targets,
        warnings: discovered.warnings,
        runs,
        plans: store.getPlans(),
        usageLedger: store.getUsageLedger(),
        fingerprintCalendar: store.getFingerprintCalendar(30),
        degradationVerdicts: evaluateDegradationVerdicts(runs),
        scenes: PELICAN_SCENES,
        suites: REASONING_SUITES,
        snapshots,
        currentSnapshot,
        settings: store.getSettings(),
      },
      corsOrigin,
    );
    return;
  }

  const previewMatch = pathname.match(/^\/api\/preview\/([a-f0-9]{16,64})\/payload$/i);
  if (method === 'GET' && previewMatch) {
    const art = store.getPreview(previewMatch[1]);
    if (!art) {
      sendJson(res, 404, { error: '预览作品不存在或已被清理。' }, corsOrigin);
      return;
    }
    sendJson(
      res,
      200,
      { id: art.id, kind: art.kind, code: art.code, challengeCode: art.challengeCode },
      corsOrigin,
    );
    return;
  }

  // Cancel any in-flight async run immediately
  const cancelMatch = pathname.match(/^\/api\/runs\/([^/]+)\/cancel$/);
  if (method === 'POST' && cancelMatch) {
    const runId = cancelMatch[1];
    const job = activeJobs.get(runId);
    if (!job) {
      sendJson(res, 200, { ok: false, message: '该任务未在运行中。' }, corsOrigin);
      return;
    }
    job.controller.abort();
    emitSummaryRefresh();
    sendJson(res, 200, { ok: true, runId }, corsOrigin);
    return;
  }

  // Async 202 Pelican Run (prevents 504 timeouts behind Nginx / Cloudflare / Docker proxies)
  if (method === 'POST' && pathname === '/api/runs/pelican') {
    const body = await readJsonBody<{
      targets?: AccountTarget[];
      sceneId?: string;
      reasoningEffort?: string;
    }>(req);
    const targets = Array.isArray(body.targets) ? body.targets : [];
    if (!targets.length) {
      sendJson(res, 400, { error: '请至少选择一个测试目标模型。' }, corsOrigin);
      return;
    }
    const pendingRun = createPendingPelicanRun({
      targets,
      sceneId: body.sceneId,
      reasoningEffort: body.reasoningEffort,
    });
    await store.upsertRun(pendingRun);
    const ctrl = new AbortController();
    const jobPromise = executePelicanRun({
      gatewayUrl: config.gatewayUrl,
      apiKey: config.apiKey,
      store,
      events,
      targets,
      reasoningEffort: body.reasoningEffort,
      existingRun: pendingRun,
      signal: ctrl.signal,
    })
      .catch(() => {})
      .finally(() => {
        activeJobs.delete(pendingRun.id);
        emitSummaryRefresh();
      });
    activeJobs.set(pendingRun.id, { controller: ctrl, promise: jobPromise });
    events.emit('run:update', { runId: pendingRun.id, module: 'pelican', run: pendingRun }, `run:${pendingRun.id}`);
    emitSummaryRefresh();

    sendJson(res, 202, { run: pendingRun, accepted: true }, corsOrigin);
    return;
  }

  const retryPelicanMatch = pathname.match(/^\/api\/runs\/pelican\/([^/]+)\/retry$/);
  if (method === 'POST' && retryPelicanMatch) {
    const existing = store.getRun(retryPelicanMatch[1]);
    if (!existing || existing.module !== 'pelican') {
      sendJson(res, 404, { error: '未找到对应的鹈鹕测试记录。' }, corsOrigin);
      return;
    }
    if (activeJobs.has(existing.id)) {
      sendJson(res, 409, { error: '该批次正在运行中，请先等待完成或取消。' }, corsOrigin);
      return;
    }
    const body = await readJsonBody<{ itemIds?: string[] }>(req);
    const ctrl = new AbortController();
    const jobPromise = executePelicanRun({
      gatewayUrl: config.gatewayUrl,
      apiKey: config.apiKey,
      store,
      events,
      targets: existing.items.map((i) => i.target),
      existingRun: existing,
      retryItemIds: body.itemIds ?? [],
      signal: ctrl.signal,
    })
      .catch(() => {})
      .finally(() => {
        activeJobs.delete(existing.id);
        emitSummaryRefresh();
      });
    activeJobs.set(existing.id, { controller: ctrl, promise: jobPromise });
    emitSummaryRefresh();

    sendJson(res, 202, { run: existing, accepted: true }, corsOrigin);
    return;
  }

  const judgeMatch = pathname.match(/^\/api\/runs\/pelican\/([^/]+)\/items\/([^/]+)\/visual-judge$/);
  if (method === 'POST' && judgeMatch) {
    const existing = store.getRun(judgeMatch[1]);
    if (!existing || existing.module !== 'pelican') {
      sendJson(res, 404, { error: '未找到鹈鹕运行记录。' }, corsOrigin);
      return;
    }
    const pelRun = existing as PelicanRun;
    const item = pelRun.items.find((i) => i.id === judgeMatch[2]);
    if (!item || !item.previewId) {
      sendJson(res, 404, { error: '未找到对应的作品条目。' }, corsOrigin);
      return;
    }
    const body = await readJsonBody<{
      judgeTarget?: AccountTarget;
      frames?: string[];
      captureMode?: 'browser-svg' | 'headless-cdp';
    }>(req);

    if (!body.judgeTarget?.model) {
      sendJson(res, 400, { error: '请先选择独立的视觉评委模型。' }, corsOrigin);
      return;
    }

    let frames = Array.isArray(body.frames) ? body.frames : [];
    let captureMode: 'browser-svg' | 'headless-cdp' = body.captureMode || 'browser-svg';

    if (frames.length === 0) {
      const art = store.getPreview(item.previewId);
      if (!art) {
        sendJson(res, 404, { error: '预览内容缺失，无法抽帧。' }, corsOrigin);
        return;
      }
      const htmlDoc =
        art.kind === 'svg'
          ? `<!doctype html><html><body style="margin:0;background:#111;display:grid;place-items:center;height:100vh">${art.code}</body></html>`
          : art.code;
      const cap = await captureFramesHeadlessCdp(htmlDoc, 6);
      if (!cap.available || cap.frames.length === 0) {
        sendJson(res, 400, { error: cap.reason || '无法自动抽帧，请在浏览器前端抽帧后提交。' }, corsOrigin);
        return;
      }
      frames = cap.frames;
      captureMode = 'headless-cdp';
    }

    const result = await runVisualJudge({
      gatewayUrl: config.gatewayUrl,
      apiKey: config.apiKey,
      judgeTarget: body.judgeTarget,
      testedTarget: item.target,
      sceneTitle: pelRun.sceneTitle,
      challengeCode: pelRun.challengeCode,
      frames,
      captureMode,
      audit: item.audit,
      store,
    });

    item.visualJudge = result;
    await store.upsertRun(pelRun);
    events.emit('run:update', { runId: pelRun.id, module: 'pelican', run: pelRun }, `run:${pelRun.id}`);
    emitSummaryRefresh();
    sendJson(res, 200, { visualJudge: result, run: pelRun }, corsOrigin);
    return;
  }

  // Async 202 Reasoning Run
  if (method === 'POST' && pathname === '/api/runs/reasoning') {
    const body = await readJsonBody<{ targets?: AccountTarget[]; suiteId?: string; seed?: number }>(req);
    const targets = Array.isArray(body.targets) ? body.targets : [];
    if (!targets.length) {
      sendJson(res, 400, { error: '请至少选择一个测试目标模型。' }, corsOrigin);
      return;
    }
    const { run: pendingRun } = createPendingReasoningRun({
      targets,
      suiteId: body.suiteId,
      seed: body.seed,
    });
    await store.upsertRun(pendingRun);
    const ctrl = new AbortController();
    const jobPromise = executeReasoningRun({
      gatewayUrl: config.gatewayUrl,
      apiKey: config.apiKey,
      store,
      events,
      targets,
      existingRun: pendingRun,
      signal: ctrl.signal,
    })
      .catch(() => {})
      .finally(() => {
        activeJobs.delete(pendingRun.id);
        emitSummaryRefresh();
      });
    activeJobs.set(pendingRun.id, { controller: ctrl, promise: jobPromise });
    events.emit('run:update', { runId: pendingRun.id, module: 'reasoning', run: pendingRun }, `run:${pendingRun.id}`);
    emitSummaryRefresh();

    sendJson(res, 202, { run: pendingRun, accepted: true }, corsOrigin);
    return;
  }

  // Async 202 Fingerprint + Tokenizer Run
  if (method === 'POST' && pathname === '/api/runs/fingerprint') {
    const body = await readJsonBody<{
      targets?: AccountTarget[];
      snapshotSha256?: string;
      strictMode?: boolean;
      earlyStop?: boolean;
      includeTokenizer?: boolean;
    }>(req);
    const targets = Array.isArray(body.targets) ? body.targets : [];
    if (!targets.length) {
      sendJson(res, 400, { error: '请至少选择一个测试目标模型。' }, corsOrigin);
      return;
    }
    const snapshot = await bankManager.loadSnapshot(body.snapshotSha256);
    const strictMode = Boolean(body.strictMode);
    const earlyStop = strictMode ? false : body.earlyStop !== false;
    const pendingRun = createPendingFingerprintRun({
      targets,
      snapshotSha256: snapshot.meta.sha256,
      snapshotBuiltAt: snapshot.meta.builtAt,
      strictMode,
      earlyStop,
      includeTokenizer: Boolean(body.includeTokenizer),
    });
    await store.upsertRun(pendingRun);
    const ctrl = new AbortController();
    const jobPromise = executeFingerprintRun({
      gatewayUrl: config.gatewayUrl,
      apiKey: config.apiKey,
      store,
      events,
      bankManager,
      targets,
      snapshotSha256: snapshot.meta.sha256,
      strictMode,
      earlyStop,
      includeTokenizer: Boolean(body.includeTokenizer),
      existingRun: pendingRun,
      signal: ctrl.signal,
    })
      .catch(() => {})
      .finally(() => {
        activeJobs.delete(pendingRun.id);
        emitSummaryRefresh();
      });
    activeJobs.set(pendingRun.id, { controller: ctrl, promise: jobPromise });
    events.emit('run:update', { runId: pendingRun.id, module: 'fingerprint', run: pendingRun }, `run:${pendingRun.id}`);
    emitSummaryRefresh();

    sendJson(res, 202, { run: pendingRun, accepted: true }, corsOrigin);
    return;
  }

  if (method === 'GET' && pathname === '/api/fingerprint/bank') {
    const [snapshots, current] = await Promise.all([
      bankManager.listSnapshots(),
      bankManager.getCurrentMeta(),
    ]);
    sendJson(res, 200, { snapshots, current }, corsOrigin);
    return;
  }

  if (method === 'POST' && pathname === '/api/fingerprint/bank/refresh') {
    const loaded = await bankManager.refreshFromRemote();
    const snapshots = await bankManager.listSnapshots();
    sendJson(res, 200, { current: loaded.meta, snapshots }, corsOrigin);
    return;
  }

  const protectMatch = pathname.match(/^\/api\/runs\/([^/]+)\/protect$/);
  if (method === 'POST' && protectMatch) {
    const body = await readJsonBody<{ protected?: boolean }>(req);
    const updated = await store.setRunProtected(protectMatch[1], Boolean(body.protected));
    if (!updated) {
      sendJson(res, 404, { error: '记录不存在。' }, corsOrigin);
      return;
    }
    sendJson(res, 200, { run: updated }, corsOrigin);
    return;
  }

  const deleteRunMatch = pathname.match(/^\/api\/runs\/([^/]+)$/);
  if (method === 'DELETE' && deleteRunMatch) {
    const ok = await store.deleteRun(deleteRunMatch[1]);
    if (!ok) {
      sendJson(res, 404, { error: '记录不存在。' }, corsOrigin);
      return;
    }
    emitSummaryRefresh();
    sendJson(res, 200, { ok: true }, corsOrigin);
    return;
  }

  if (method === 'POST' && pathname === '/api/plans') {
    const body = await readJsonBody<Partial<MonitorPlan>>(req);
    const id = body.id || `plan-${Date.now()}-${randomBytes(3).toString('hex')}`;
    const plan: MonitorPlan = {
      id,
      name: String(body.name || '定时巡检计划').trim(),
      module: body.module === 'reasoning' || body.module === 'fingerprint' ? body.module : 'pelican',
      enabled: Boolean(body.enabled),
      intervalMinutes: parseFiniteInt(body.intervalMinutes, 120, 60, 10080),
      jitterMinutes: parseFiniteInt(body.jitterMinutes, 10, 0, 15),
      quietWindow: {
        enabled: Boolean(body.quietWindow?.enabled),
        start: String(body.quietWindow?.start || '23:30'),
        end: String(body.quietWindow?.end || '07:30'),
      },
      holidayRegion:
        body.holidayRegion === 'US' || body.holidayRegion === 'WEEKEND_ONLY'
          ? body.holidayRegion
          : 'CN',
      restDaySamples: parseFiniteInt(body.restDaySamples, 3, 0, 8),
      targets: Array.isArray(body.targets) ? body.targets : [],
      options: body.options || {},
      lastRunAt: body.lastRunAt,
    };
    plan.nextRunAt = plan.enabled ? computeNextScheduledTime(plan).toISOString() : undefined;
    await store.upsertPlan(plan);
    emitSummaryRefresh();
    sendJson(res, 200, { plan }, corsOrigin);
    return;
  }

  const deletePlanMatch = pathname.match(/^\/api\/plans\/([^/]+)$/);
  if (method === 'DELETE' && deletePlanMatch) {
    const ok = await store.deletePlan(deletePlanMatch[1]);
    if (!ok) {
      sendJson(res, 404, { error: '计划不存在。' }, corsOrigin);
      return;
    }
    emitSummaryRefresh();
    sendJson(res, 200, { ok: true }, corsOrigin);
    return;
  }

  const runNowPlanMatch = pathname.match(/^\/api\/plans\/([^/]+)\/run-now$/);
  if (method === 'POST' && runNowPlanMatch) {
    const planId = runNowPlanMatch[1];
    const plan = store.getPlans().find((p) => p.id === planId);
    if (!plan) {
      sendJson(res, 404, { error: `未找到巡检计划 ${planId}` }, corsOrigin);
      return;
    }
    void scheduler
      .triggerNow(planId)
      .catch(() => {})
      .finally(() => emitSummaryRefresh());
    sendJson(res, 202, { accepted: true, planId }, corsOrigin);
    return;
  }

  if (method === 'POST' && pathname === '/api/settings') {
    const body = await readJsonBody<{
      retentionMaxRuns?: number;
      maskAccountsByDefault?: boolean;
      visualJudgeEnabled?: boolean;
      defaultJudgeTargetId?: string;
    }>(req);
    const settings = await store.updateSettings(body);
    sendJson(res, 200, { settings }, corsOrigin);
    return;
  }

  if (method === 'GET' && pathname === '/api/export') {
    sendJson(res, 200, store.exportSnapshot(), corsOrigin);
    return;
  }

  sendJson(res, 404, { error: `Unknown API route: ${method} ${pathname}` }, corsOrigin);
}
