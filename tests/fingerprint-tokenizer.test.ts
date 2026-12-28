import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { generateChallenges } from '../src/engines/dubias/challenge.js';
import { packGroup, rerank } from '../src/engines/dubias/rerank.ts';
import { rankingTemperature, type SharedDetector } from '../src/engines/dubias/shared-detector.ts';
import { parseNumbers } from '../src/engines/dubias/fingerprint-core.js';
import { FingerprintBankManager, precheckZstdBuffer } from '../src/engines/fingerprint-bank.ts';
import { detectPromptLanguage, runDifferentialTokenizerProbe } from '../src/engines/fingerprint-runner.ts';

test('precheckZstdBuffer rejects invalid headers, 32-bit window overflow, unbounded frames, and multi-frame bombs', () => {
  assert.throws(() => precheckZstdBuffer(new Uint8Array([1, 2, 3, 4])), /Invalid Zstd magic/);

  // Single-frame 200 MiB bomb
  const bomb = new Uint8Array(12);
  const view = new DataView(bomb.buffer);
  view.setUint32(0, 0xfd2fb528, true);
  bomb[4] = (2 << 6) | (1 << 5); // fcsFlag=2 (4 bytes), singleSegment=1
  view.setUint32(5, 200 * 1024 * 1024, true);
  assert.throws(() => precheckZstdBuffer(bomb), /exceeds 128 MiB/);

  // Window descriptor with exponent=21 (2 GiB window — previously overflowed 1 << 31 to negative!)
  const hugeWin = new Uint8Array(12);
  const wv = new DataView(hugeWin.buffer);
  wv.setUint32(0, 0xfd2fb528, true);
  hugeWin[4] = 1 << 6; // fcsFlag=1 (2 bytes), singleSegment=0 -> has window descriptor
  hugeWin[5] = 21 << 3; // exponent=21 -> 2^31 = 2 GiB
  assert.throws(() => precheckZstdBuffer(hugeWin), /window size.*exceeds 128 MiB/i);

  // Unbounded streaming frame (fcsFlag=0, singleSegment=0 -> fcsSize=0)
  const unbounded = new Uint8Array(10);
  new DataView(unbounded.buffer).setUint32(0, 0xfd2fb528, true);
  unbounded[4] = 0; // fcsFlag=0, singleSegment=0
  unbounded[5] = 0; // small window
  assert.throws(() => precheckZstdBuffer(unbounded), /unbounded streaming frame/);

  // Multi-frame bomb: valid 0-byte frame #1 followed by 200 MiB bomb frame #2
  // Frame #1: magic(4) + fhd(singleSegment=1, fcsFlag=0 -> 1-byte FCS=0) + last raw block(3 bytes: 0x01,0,0) = 9 bytes
  const frame1 = new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x20, 0x00, 0x01, 0x00, 0x00]);
  const multiBomb = new Uint8Array(frame1.length + bomb.length);
  multiBomb.set(frame1, 0);
  multiBomb.set(bomb, frame1.length);
  assert.throws(() => precheckZstdBuffer(multiBomb), /exceeds 128 MiB/);

  // Valid 2-frame Zstd stream passes
  const validTwoFrames = new Uint8Array(frame1.length * 2);
  validTwoFrames.set(frame1, 0);
  validTwoFrames.set(frame1, frame1.length);
  const res = precheckZstdBuffer(validTwoFrames);
  assert.equal(res.frames, 2);
  assert.equal(res.declaredTotalBytes, 0);
});

test('detectPromptLanguage accurately distinguishes all 11 Dubias languages without French false positives', () => {
  assert.equal(detectPromptLanguage('Bitte wähle 300 ganze Zahlen für diesen Test.'), 'de');
  assert.equal(detectPromptLanguage('Chọn 300 số nguyên không theo quy luật.'), 'vi');
  assert.equal(detectPromptLanguage('Elige 300 números enteros sin patrón.'), 'es');
  assert.equal(detectPromptLanguage('Escolha 300 números inteiros sem padrão.'), 'pt');
  assert.equal(detectPromptLanguage('Scegli 300 numeri interi senza sequenza.'), 'it');
  assert.equal(detectPromptLanguage('Choisis 300 nombres entiers sans motif.'), 'fr');
  assert.equal(detectPromptLanguage('请直接写出 300 个整数。'), 'zh');
  assert.equal(detectPromptLanguage('1から355までの整数を300個書いてください。'), 'ja');
  assert.equal(detectPromptLanguage('Write 300 integers between 1 and 355.'), 'en');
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
    assert.equal(matchRes.summary.status, 'done');
    assert.equal(matchRes.summary.baselineDrift, false);
    assert.equal(matchRes.summary.verdict?.topClass, o200k.id);
    assert.ok(matchRes.summary.answeredProbes >= 4 && matchRes.summary.answeredProbes <= 24);
    assert.ok(matchRes.usage.promptTokens > 0);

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
    assert.equal(mismatchRes.summary.status, 'done');
    assert.equal(mismatchRes.summary.baselineDrift, true);
    assert.equal(mismatchRes.summary.verdict?.status, 'mismatch');
  } finally {
    await new Promise<void>((r) => mockGateway.close(() => r()));
    await rm(dir, { recursive: true, force: true });
  }
});

test('Dubias b721cd5 WASM rerank kernel v2 and rankingTemperature select transition_tau accurately', () => {
  const mkSeq = (seed: number) =>
    Array.from({ length: 100 }, (_, i) => ((seed * 37 + i * 73 + (i % 7) * 19) % 355) + 1);
  const groupA = [mkSeq(1), mkSeq(2), mkSeq(3)];
  const groupB = [mkSeq(11), mkSeq(12), mkSeq(13)];
  const groupC = [mkSeq(21), mkSeq(22), mkSeq(23)];
  const groupD = [mkSeq(31), mkSeq(32), mkSeq(33)];

  const references = [groupA, groupB, groupC, groupD].map((g) => [1, ...packGroup(g)]);
  const baseScores = [0.5, 0.4, 0.3, 0.2];
  const adjusted = rerank(baseScores, groupA, references, 2);
  assert.equal(adjusted.length, 4);
  assert.ok(adjusted.every(Number.isFinite));
  assert.ok(adjusted[0] > adjusted[1]);

  const stubCal = {
    schema: 'shared-confidence-v2' as const,
    method: 'ranking-temperature' as const,
    tau: 1.5,
    rerank_tau: 2.2,
    transition_tau: 2.8,
    binding: { base_sha256: 'a', reference_sha256: 'b', model_ids: ['m1'] },
    calibration_run: 'r1',
  };
  assert.equal(rankingTemperature({ calibration: stubCal } as SharedDetector), 1.5);
  assert.equal(rankingTemperature({ calibration: stubCal, rerank: references, rerank_version: 1 } as SharedDetector), 2.2);
  assert.equal(rankingTemperature({ calibration: stubCal, rerank: references, rerank_version: 2 } as SharedDetector), 2.8);
});
