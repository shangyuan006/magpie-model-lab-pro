import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { generateChallenges } from '../src/engines/dubias/challenge.js';
import { parseNumbers } from '../src/engines/dubias/fingerprint-core.js';
import { FingerprintBankManager, precheckZstdBuffer } from '../src/engines/fingerprint-bank.ts';
import { runDifferentialTokenizerProbe } from '../src/engines/fingerprint-runner.ts';

test('precheckZstdBuffer rejects invalid headers and decompression bombs (>128 MiB)', () => {
  assert.throws(() => precheckZstdBuffer(new Uint8Array([1, 2, 3, 4])), /Invalid Zstd magic/);

  // Craft a Zstd frame header declaring 200 MiB uncompressed size (single segment, 4-byte FCS)
  const bomb = new Uint8Array(12);
  const view = new DataView(bomb.buffer);
  view.setUint32(0, 0xfd2fb528, true); // ZSTD_MAGIC
  bomb[4] = (2 << 6) | (1 << 5); // fcsFlag=2 (4 bytes), singleSegment=1
  view.setUint32(5, 200 * 1024 * 1024, true);
  assert.throws(() => precheckZstdBuffer(bomb), /exceeds 128 MiB/);
});

test('Dubias 11-language challenge generator produces 3 unique counts in [292, 332]', () => {
  const challenges = generateChallenges(3);
  assert.equal(challenges.length, 3);
  const counts = new Set(challenges.map((c) => c.expected_count));
  assert.equal(counts.size, 3);
  for (const c of challenges) {
    assert.ok(c.expected_count >= 292 && c.expected_count <= 332);
    assert.ok(c.prompt.length > 40);
  }
  // Verify parseNumbers cuts sequences at letters
  assert.deepEqual(parseNumbers('12 45 99 text 7 8 9 10 11'), [7, 8, 9, 10, 11]);
});

test('Dubias Differential Tokenizer Active-Learning Probe identifies o200k_base and detects mismatch & baseline drift', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mlp-tok-test-'));
  const manager = new FingerprintBankManager(dir);
  const bank = await manager.loadTokenizerBank();
  assert.equal(bank.probes.length, 72);
  assert.equal(bank.classes.length, 62);

  const o200k = bank.classes.find((c) => c.id.includes('o200k')) || bank.classes[0];
  const probeIdxByText = new Map(bank.probes.map((p, idx) => [p.text, idx]));

  let simulateDrift = false;
  let baselineCalls = 0;

  const mockGateway = http.createServer(async (req, res) => {
    if (req.url === '/v1/chat/completions') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        messages: Array<{ content: string }>;
      };
      const content = body.messages[0].content;
      const inner = content.slice(bank.wrapper.prefix.length, content.length - bank.wrapper.suffix.length);
      let promptTokens = 25;
      if (inner === '') {
        baselineCalls += 1;
        promptTokens = simulateDrift && baselineCalls > 1 ? 31 : 25;
      } else {
        const idx = probeIdxByText.get(inner);
        assert.notEqual(idx, undefined, 'Probe text must match bank probe');
        promptTokens = 25 + o200k.counts[idx!];
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          model: body,
          choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: promptTokens, completion_tokens: 1, total_tokens: promptTokens + 1 },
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
    // 1. Accurate claim for gpt-4o (o200k_base) -> consistent / match
    const matchRes = await runDifferentialTokenizerProbe({
      gatewayUrl: `http://127.0.0.1:${port}`,
      apiKey: 'k',
      bank,
      target: {
        id: 't-o200k',
        provider: 'openai',
        providerLabel: 'OpenAI',
        accountLabel: 'acc',
        model: 'gpt-4o',
        displayModel: 'gpt-4o',
        protocol: 'chat',
        pricing: null,
        source: 'demo',
      },
    });
    assert.equal(matchRes.status, 'done');
    assert.equal(matchRes.baselineDrift, false);
    assert.equal(matchRes.verdict?.topClass, o200k.id);
    assert.ok(matchRes.answeredProbes >= 4 && matchRes.answeredProbes <= 24);

    // 2. False claim claiming deepseek-v3 while actually serving o200k -> mismatch!
    simulateDrift = true;
    baselineCalls = 0;
    const mismatchRes = await runDifferentialTokenizerProbe({
      gatewayUrl: `http://127.0.0.1:${port}`,
      apiKey: 'k',
      bank,
      target: {
        id: 't-fake',
        provider: 'proxy',
        providerLabel: 'Proxy',
        accountLabel: 'acc',
        model: 'deepseek-v3',
        displayModel: 'deepseek-v3',
        protocol: 'chat',
        pricing: null,
        source: 'demo',
      },
    });
    assert.equal(mismatchRes.status, 'done');
    assert.equal(mismatchRes.baselineDrift, true);
    assert.equal(mismatchRes.verdict?.status, 'mismatch');
  } finally {
    await new Promise<void>((r) => mockGateway.close(() => r()));
    await rm(dir, { recursive: true, force: true });
  }
});
