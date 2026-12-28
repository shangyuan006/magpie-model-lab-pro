import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  normalizeGatewayUrl,
  readCallerKeyFromConfigDir,
  resolveConfig,
  resolveMagpieConfigDir,
} from '../src/magpie/config.ts';
import { discoverMagpieTargets } from '../src/magpie/accounts.ts';
import { callMagpieGateway, extractPartialUsage, isRestrictedTemperatureModel } from '../src/magpie/gateway.ts';

test('normalizeGatewayUrl rewrites Docker 0.0.0.0 and [::] addresses to loopback', () => {
  assert.equal(normalizeGatewayUrl('0.0.0.0:3425'), 'http://127.0.0.1:3425');
  assert.equal(normalizeGatewayUrl('http://0.0.0.0:3425/v1/'), 'http://127.0.0.1:3425');
  assert.equal(normalizeGatewayUrl('[::]:3425'), 'http://[::1]:3425');
  assert.equal(normalizeGatewayUrl('http://127.0.0.1:3425/v1'), 'http://127.0.0.1:3425');
});

test('config resolves ~/.config/magpie on all OS, reads secret/off, honors gatewayKeyName, and protects non-loopback hosts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mlp-cfg-test-'));
  try {
    // Even if APPDATA is set on Windows, default config dir must be ~/.config/magpie
    const defDir = resolveMagpieConfigDir({ APPDATA: 'C:\\FakeAppData' });
    assert.equal(defDir, join(homedir(), '.config', 'magpie'));

    await writeFile(
      join(dir, 'caller-keys.json'),
      JSON.stringify([
        { name: 'disabled-key', secret: 'sec-off', off: true },
        { name: 'readonly-key', secret: 'sec-ro', readOnly: true },
        { name: 'no-models', secret: 'sec-none', models: ['-'] },
        { name: 'lab-key', secret: 'sec-lab-real', off: false },
      ]),
      'utf8',
    );

    assert.equal(readCallerKeyFromConfigDir(dir, 'lab-key'), 'sec-lab-real');
    assert.equal(readCallerKeyFromConfigDir(dir, 'disabled-key'), '');

    // Explicit gatewayKeyName MUST take priority over host MAGPIE_LOCAL_KEY
    const cfgNamed = resolveConfig(
      { gatewayKeyName: 'lab-key' },
      { MAGPIE_CONFIG_DIR: dir, MAGPIE_LOCAL_KEY: 'host-default-key' },
    );
    assert.equal(cfgNamed.apiKey, 'sec-lab-real');

    // Non-loopback gateway URL without explicit apiKey must NOT leak local MAGPIE_LOCAL_KEY
    const cfgRemote = resolveConfig(
      { gatewayUrl: 'https://remote-gateway.example.com' },
      { MAGPIE_CONFIG_DIR: dir, MAGPIE_LOCAL_KEY: 'secret-local-only' },
    );
    assert.equal(cfgRemote.apiKey, '');

    assert.equal(isRestrictedTemperatureModel('o3'), true);
    assert.equal(isRestrictedTemperatureModel('gpt-5.2'), true);
    assert.equal(isRestrictedTemperatureModel('claude-sonnet-5'), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('discoverMagpieTargets expands local accounts, disambiguates labels, and excludes Remote/auto/group', async () => {
  const mockGateway = http.createServer((req, res) => {
    if (req.url === '/v1/models') {
      assert.equal(req.headers['x-magpie-drawers'], '1');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [
            { id: 'claude-sonnet-5', provider: 'anthropic', pricing: { input: 3, output: 15 } },
            { id: 'gpt-5.2', provider: 'openai', pricing: null },
            { id: 'auto/best', provider: 'auto' },
            { id: 'group/coding', provider: 'group' },
            { id: 'remote-claude', provider: 'anthropic', magpie_via: 'remote-node-1' },
          ],
        }),
      );
      return;
    }
    if (req.url === '/v1/magpie/accounts?models=full') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          accounts: [
            {
              id: 'acc-1111aaaa',
              provider: 'anthropic',
              pin: 'anthropic/acc-1111aaaa',
              label: 'Pro',
              models: ['claude-sonnet-5', 'auto/best', 'remote-claude'],
            },
            {
              id: 'acc-2222bbbb',
              provider: 'anthropic',
              pin: 'anthropic/acc-2222bbbb',
              label: 'Pro',
              models: ['claude-sonnet-5'],
            },
            {
              id: 'rem-999',
              provider: 'remote',
              remote: true,
              models: ['claude-sonnet-5'],
            },
            {
              id: 'key-1',
              provider: 'openai',
              pin: 'openai/key-1',
              label: 'OpenAI Key',
              models: [{ id: 'gpt-5.2', pricing: null }],
            },
          ],
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const port = await new Promise<number>((resolvePort) => {
    mockGateway.listen(0, '127.0.0.1', () => {
      const addr = mockGateway.address();
      resolvePort(typeof addr === 'object' && addr ? addr.port : 0);
    });
  });

  try {
    const { targets } = await discoverMagpieTargets({
      gatewayUrl: `http://127.0.0.1:${port}`,
      apiKey: 'test-key',
    });

    assert.equal(targets.length, 3);
    assert.ok(targets.every((t) => !t.model.startsWith('auto/') && t.model !== 'remote-claude'));
    // Duplicate "Pro" labels should be disambiguated with id suffix
    const proLabels = targets.filter((t) => t.provider === 'anthropic').map((t) => t.accountLabel);
    assert.notEqual(proLabels[0], proLabels[1]);
    assert.ok(proLabels[0].includes('acc-1111'));
    // Pricing null preserved cleanly
    const gpt = targets.find((t) => t.model === 'gpt-5.2');
    assert.equal(gpt?.pricing, null);
  } finally {
    await new Promise<void>((r) => mockGateway.close(() => r()));
  }
});

test('callMagpieGateway handles UTF-8 headers, clean-stop [DONE] normalization, and 4-tier route verification', async () => {
  let routeDrift = false;
  let capturedAccountHeader = '';

  const mockGateway = http.createServer((req, res) => {
    if (req.url === '/v1/chat/completions') {
      capturedAccountHeader = String(req.headers['x-magpie-account'] || '');
      const utf8Provider = Buffer.from('测试供应商', 'utf8').toString('latin1');
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'x-magpie-provider': utf8Provider,
        'x-magpie-model': routeDrift ? 'gpt-4o-mini' : 'claude-sonnet-5',
      });
      res.write(`data: ${JSON.stringify({ model: routeDrift ? 'gpt-4o-mini' : 'claude-sonnet-5', choices: [{ delta: { content: 'Hello ' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'World' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
      // Intentionally omit [DONE] after clean stop to verify stream normalization
      res.end();
      return;
    }
    if (req.url?.startsWith('/v1/magpie/route')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          provider: '测试供应商',
          account: '测试供应商/主号',
          model: routeDrift ? 'gpt-4o-mini' : 'claude-sonnet-5',
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const port = await new Promise<number>((resolvePort) => {
    mockGateway.listen(0, '127.0.0.1', () => {
      const addr = mockGateway.address();
      resolvePort(typeof addr === 'object' && addr ? addr.port : 0);
    });
  });

  const target = {
    id: 't1',
    provider: '测试供应商',
    providerLabel: '测试供应商',
    accountPin: '测试供应商/主号',
    accountLabel: '主号',
    model: 'claude-sonnet-5',
    displayModel: 'claude-sonnet-5',
    protocol: 'chat' as const,
    pricing: { inputPer1M: 3, outputPer1M: 15 },
    source: 'accounts' as const,
  };

  try {
    const okRes = await callMagpieGateway({
      gatewayUrl: `http://127.0.0.1:${port}`,
      apiKey: 'k',
      target,
      messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(okRes.text, 'Hello World');
    assert.equal(okRes.routeVerification.status, 'verified');
    assert.equal(okRes.routeVerification.observedProvider, '测试供应商');
    assert.equal(okRes.routeVerification.streamNormalized, 'chat-done-after-stop');
    assert.equal(decodeURIComponent(capturedAccountHeader), '测试供应商/主号');

    // Now simulate route violation
    routeDrift = true;
    const driftRes = await callMagpieGateway({
      gatewayUrl: `http://127.0.0.1:${port}`,
      apiKey: 'k',
      target,
      messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(driftRes.routeVerification.status, 'violation');
  } finally {
    await new Promise<void>((r) => mockGateway.close(() => r()));
  }
});

test('callMagpieGateway appends omitted Responses tail and preserves partial usage on content_filter/incomplete', async () => {
  let mode: 'tail' | 'incomplete' | 'chat_filter' = 'tail';
  const mockGateway = http.createServer((req, res) => {
    if (req.url === '/v1/responses') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (mode === 'tail') {
        res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: '<svg>' })}\n\n`);
        res.write(
          `data: ${JSON.stringify({
            type: 'response.completed',
            response: {
              status: 'completed',
              model: 'gpt-5.2',
              usage: { input_tokens: 15, output_tokens: 25, total_tokens: 40 },
              output: [{ type: 'message', content: [{ type: 'output_text', text: '<svg></svg>' }] }],
            },
          })}\n\n`,
        );
      } else {
        res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'partial' })}\n\n`);
        res.write(
          `data: ${JSON.stringify({
            type: 'response.incomplete',
            response: {
              status: 'incomplete',
              incomplete_details: { reason: 'content_filter' },
              usage: { input_tokens: 12, output_tokens: 8, total_tokens: 20 },
            },
          })}\n\n`,
        );
      }
      res.end();
      return;
    }
    if (req.url === '/v1/chat/completions') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(
        `data: ${JSON.stringify({
          model: 'gpt-5.2',
          choices: [{ delta: { content: 'cut' }, finish_reason: 'content_filter' }],
          usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 },
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((r) => mockGateway.listen(0, '127.0.0.1', () => r()));
  const port = (mockGateway.address() as { port: number }).port;
  const target = {
    id: 'openai/main::gpt-5.2',
    provider: 'openai',
    providerLabel: 'OpenAI',
    accountLabel: 'main',
    model: 'gpt-5.2',
    displayModel: 'gpt-5.2',
    protocol: 'responses' as const,
    pricing: { inputPer1M: 2, outputPer1M: 8 },
    source: 'accounts' as const,
  };

  try {
    const tailRes = await callMagpieGateway({
      gatewayUrl: `http://127.0.0.1:${port}`,
      apiKey: 'k',
      target,
      messages: [{ role: 'user', content: 'draw' }],
    });
    assert.equal(tailRes.text, '<svg></svg>');
    assert.equal(tailRes.usage.totalTokens, 40);

    mode = 'incomplete';
    let caughtResp: unknown;
    try {
      await callMagpieGateway({
        gatewayUrl: `http://127.0.0.1:${port}`,
        apiKey: 'k',
        target,
        messages: [{ role: 'user', content: 'draw' }],
      });
    } catch (err) {
      caughtResp = err;
    }
    assert.ok(caughtResp instanceof Error);
    assert.match(caughtResp.message, /content_filter/);
    assert.equal(extractPartialUsage(caughtResp)?.totalTokens, 20);

    mode = 'chat_filter';
    let caughtChat: unknown;
    try {
      await callMagpieGateway({
        gatewayUrl: `http://127.0.0.1:${port}`,
        apiKey: 'k',
        target: { ...target, protocol: 'chat' },
        messages: [{ role: 'user', content: 'hi' }],
      });
    } catch (err) {
      caughtChat = err;
    }
    assert.ok(caughtChat instanceof Error);
    assert.match(caughtChat.message, /content_filter/);
    assert.equal(extractPartialUsage(caughtChat)?.totalTokens, 13);
  } finally {
    await new Promise<void>((r) => mockGateway.close(() => r()));
  }
});
