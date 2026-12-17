import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveConfig } from '../src/magpie/config.ts';
import { loopbackFetch } from '../src/magpie/loopback.ts';
import { startLabServer } from '../src/service/server.ts';

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'mlp-srv-test-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('Dual-compat HTTP server works both directly and behind simulated Magpie Docker /_magpie/service/ proxy', async () => {
  await withTempDir(async (dataDir) => {
    const config = resolveConfig({ port: 0, dataDir, demo: true, gatewayUrl: 'http://127.0.0.1:1' });
    const lab = await startLabServer(config);

    // Simulated Magpie Web / Docker reverse proxy mounted at /_magpie/plugin/tok123/_magpie/service/
    const proxyPrefix = '/_magpie/plugin/tok123/_magpie/service';
    const proxy = http.createServer(async (req, res) => {
      const url = req.url || '/';
      if (!url.startsWith(`${proxyPrefix}/`)) {
        res.writeHead(404);
        res.end('Escaped _magpie/service/ prefix!');
        return;
      }
      const upstreamPath = url.slice(proxyPrefix.length);
      const fwdHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (!v) continue;
        const low = k.toLowerCase();
        // Match yetone/magpie pageservice.go: strip Cookie, rewrite Host to 127.0.0.1:<port>
        if (low === 'cookie' || low === 'host') continue;
        fwdHeaders[low] = Array.isArray(v) ? v.join(', ') : v;
      }
      fwdHeaders.host = `127.0.0.1:${lab.port}`;

      const upstream = await loopbackFetch(`http://127.0.0.1:${lab.port}${upstreamPath}`, {
        method: req.method,
        headers: fwdHeaders,
      });
      const outHeaders: Record<string, string> = { ...upstream.headers };
      delete outHeaders['transfer-encoding'];
      delete outHeaders['content-encoding'];
      res.writeHead(upstream.status, outHeaders);
      const body = await upstream.bytes();
      res.end(body);
    });

    const proxyPort = await new Promise<number>((resolvePort) => {
      proxy.listen(0, '127.0.0.1', () => {
        const addr = proxy.address();
        resolvePort(typeof addr === 'object' && addr ? addr.port : 0);
      });
    });

    try {
      // 1. Load root HTML via Docker subpath proxy with Origin: null & uiOrigin
      const uiOrigin = 'https://magpie.example.com';
      const rootRes = await loopbackFetch(
        `http://127.0.0.1:${proxyPort}${proxyPrefix}/?uiOrigin=${encodeURIComponent(uiOrigin)}`,
        { headers: { origin: 'null', cookie: 'session=should-be-stripped' } },
      );
      assert.equal(rootRes.status, 200);
      const csp = rootRes.headers['content-security-policy'] || '';
      assert.ok(csp.includes(uiOrigin), `CSP must include uiOrigin, got: ${csp}`);
      assert.ok(csp.includes(`http://127.0.0.1:${lab.port}`), 'CSP must include loopback origin for WebKitGTK');
      assert.ok(!csp.includes('frame-ancestors'), 'Root HTML must NOT emit frame-ancestors');

      const html = await rootRes.text();
      const metaMatch = html.match(/name="model-lab-boot"\s+content="([^"]+)"/);
      assert.ok(metaMatch, 'Boot metadata must be injected');
      const bootJson = JSON.parse(
        metaMatch[1].replaceAll('&quot;', '"').replaceAll('&amp;', '&'),
      ) as { token: string; demo: boolean };
      assert.equal(bootJson.demo, true);
      assert.ok(bootJson.token.length >= 32);

      // 2. Verify EVERY relative script/stylesheet asset resolves through subpath proxy with ACAO: null
      const assetUrls = Array.from(html.matchAll(/(?:src|href)="([^"]+)"/g)).map((m) => m[1]);
      assert.ok(assetUrls.length >= 2, 'Expected built JS and CSS assets in dist/ui/index.html');
      for (const rel of assetUrls) {
        assert.ok(rel.startsWith('./'), `Asset URL must start with ./, got ${rel}`);
        const resolved = new URL(rel, `http://127.0.0.1:${proxyPort}${proxyPrefix}/`).href;
        const assetRes = await loopbackFetch(resolved, { headers: { origin: 'null' } });
        assert.equal(assetRes.status, 200, `Asset ${rel} failed via Docker proxy`);
        assert.equal(assetRes.headers['access-control-allow-origin'], 'null');
      }

      // 3. Unauthorized API call -> 401
      const unauth = await loopbackFetch(`http://127.0.0.1:${proxyPort}${proxyPrefix}/api/bootstrap`, {
        headers: { origin: 'null' },
      });
      assert.equal(unauth.status, 401);

      // 4. Authorized API bootstrap via Docker subpath proxy with Origin: null -> 200 + demo data
      const bootApi = await loopbackFetch(`http://127.0.0.1:${proxyPort}${proxyPrefix}/api/bootstrap`, {
        headers: { origin: 'null', 'x-lab-token': bootJson.token },
      });
      assert.equal(bootApi.status, 200);
      assert.equal(bootApi.headers['access-control-allow-origin'], 'null');
      const data = await bootApi.json<{ targets: unknown[]; runs: Array<{ module: string; items: Array<{ previewId?: string }> }> }>();
      assert.ok(data.targets.length >= 3);
      const pelRun = data.runs.find((r) => r.module === 'pelican');
      assert.ok(pelRun?.items[0]?.previewId);

      // 5. Preview capability payload works via subpath proxy
      const prevRes = await loopbackFetch(
        `http://127.0.0.1:${proxyPort}${proxyPrefix}/api/preview/${pelRun!.items[0].previewId}/payload`,
        { headers: { origin: 'null', 'x-lab-token': bootJson.token } },
      );
      assert.equal(prevRes.status, 200);
      const prevPayload = await prevRes.json<{ kind: string; code: string }>();
      assert.equal(prevPayload.kind, 'svg');
      assert.ok(prevPayload.code.includes('<svg'));

      // 6. Security checks: forbidden Host -> 403, /internal/handover with browser Origin -> 403
      const badHost = await loopbackFetch(`http://127.0.0.1:${lab.port}/_lab/health`, {
        headers: { host: 'evil.example.com' },
      });
      assert.equal(badHost.status, 403);

      const badHandover = await loopbackFetch(`http://127.0.0.1:${lab.port}/internal/handover`, {
        method: 'POST',
        headers: { origin: 'null', 'x-lab-control': lab.controlToken },
      });
      assert.equal(badHandover.status, 403);

      // 7. P1-9 regression: GET /assets directory returns 404 (NOT EISDIR 500), HEAD / and /_lab/health return 200
      const dirReq = await loopbackFetch(`http://127.0.0.1:${lab.port}/assets`);
      assert.equal(dirReq.status, 404);
      const headRoot = await loopbackFetch(`http://127.0.0.1:${lab.port}/`, { method: 'HEAD' });
      assert.equal(headRoot.status, 200);
      assert.ok((headRoot.headers['content-security-policy'] || '').includes(`http://[::1]:${lab.port}`));
      const headHealth = await loopbackFetch(`http://127.0.0.1:${lab.port}/_lab/health`, { method: 'HEAD' });
      assert.equal(headHealth.status, 200);

      // 8. P0-6 regression: POST /api/plans preserves explicit 0 for jitterMinutes and restDaySamples
      const planRes = await loopbackFetch(`http://127.0.0.1:${lab.port}/api/plans`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-lab-token': bootJson.token },
        body: JSON.stringify({
          name: 'Zero Jitter & Rest Plan',
          module: 'fingerprint',
          enabled: false,
          intervalMinutes: 60,
          jitterMinutes: 0,
          restDaySamples: 0,
          targets: [],
        }),
      });
      assert.equal(planRes.status, 200);
      const savedPlan = (await planRes.json<{ plan: { jitterMinutes: number; restDaySamples: number } }>()).plan;
      assert.equal(savedPlan.jitterMinutes, 0);
      assert.equal(savedPlan.restDaySamples, 0);

      // 9. P1-1 regression: POST /api/runs/reasoning returns 202 Accepted immediately + cancel works
      const asyncRunRes = await loopbackFetch(`http://127.0.0.1:${lab.port}/api/runs/reasoning`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-lab-token': bootJson.token },
        body: JSON.stringify({
          targets: [
            {
              id: 't-async',
              provider: 'openai',
              providerLabel: 'OpenAI',
              accountLabel: 'acc',
              model: 'gpt-5.2',
              displayModel: 'gpt-5.2',
              protocol: 'chat',
              pricing: null,
              source: 'demo',
            },
          ],
          suiteId: 'candy-classic-v1',
          seed: 99999,
        }),
      });
      assert.equal(asyncRunRes.status, 202);
      const asyncRun = (await asyncRunRes.json<{ run: { id: string } }>()).run;
      const cancelRes = await loopbackFetch(`http://127.0.0.1:${lab.port}/api/runs/${asyncRun.id}/cancel`, {
        method: 'POST',
        headers: { 'x-lab-token': bootJson.token },
      });
      assert.equal(cancelRes.status, 200);
    } finally {
      await new Promise<void>((r) => proxy.close(() => r()));
      await lab.close();
    }
  });
});

test('Collaborative port handover gracefully transfers port ownership to newer instance', async () => {
  await withTempDir(async (dataDir) => {
    const first = await startLabServer(resolveConfig({ port: 0, dataDir, demo: true, gatewayUrl: 'http://127.0.0.1:1' }));
    const port = first.port;
    let second: Awaited<ReturnType<typeof startLabServer>> | undefined;
    try {
      second = await startLabServer(resolveConfig({ port, dataDir, demo: true, gatewayUrl: 'http://127.0.0.1:1' }));
      assert.equal(second.port, port);
      const health = await loopbackFetch(`http://127.0.0.1:${port}/_lab/health`);
      assert.equal(health.status, 200);
    } finally {
      if (second) await second.close();
      await first.close();
    }
  });
});
