// Bundled by magpie-model-lab-pro build script (Desktop + Docker/Web dual-compatible)

// src/magpie/config.ts
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
var DEFAULT_PORT = 3491;
var DEFAULT_GATEWAY_ADDR = "127.0.0.1:3425";
function isLoopbackGatewayUrl(gatewayUrl) {
  try {
    const parsed = new URL(gatewayUrl);
    const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || /^127\./.test(host);
  } catch {
    return false;
  }
}
function normalizeGatewayUrl(rawInput) {
  const trimmed = String(rawInput ?? "").trim();
  const withScheme = !trimmed ? `http://${DEFAULT_GATEWAY_ADDR}` : /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  const parsed = new URL(withScheme);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported gateway protocol: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("Gateway URL must not contain embedded credentials.");
  }
  const rawHost = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (rawHost === "0.0.0.0" || rawHost === "*") {
    parsed.hostname = "127.0.0.1";
  } else if (rawHost === "::" || rawHost === "0:0:0:0:0:0:0:0") {
    parsed.hostname = "[::1]";
  }
  parsed.search = "";
  parsed.hash = "";
  return parsed.href.replace(/\/+$/, "").replace(/\/v1$/i, "");
}
function resolveMagpieConfigDir(env = process.env) {
  if (env.MAGPIE_CONFIG_DIR?.trim()) {
    return resolve(env.MAGPIE_CONFIG_DIR.trim());
  }
  if (env.XDG_CONFIG_HOME?.trim()) {
    return join(resolve(env.XDG_CONFIG_HOME.trim()), "magpie");
  }
  return join(homedir(), ".config", "magpie");
}
function resolvePluginDataDir(explicitDataDir, env = process.env) {
  if (explicitDataDir?.trim()) {
    return resolve(explicitDataDir.trim());
  }
  if (env.MODEL_LAB_PRO_DATA_DIR?.trim()) {
    return resolve(env.MODEL_LAB_PRO_DATA_DIR.trim());
  }
  if (env.XDG_DATA_HOME?.trim()) {
    return join(resolve(env.XDG_DATA_HOME.trim()), "magpie-model-lab-pro");
  }
  if (env.MAGPIE_CONFIG_DIR?.trim()) {
    return join(resolve(env.MAGPIE_CONFIG_DIR.trim()), "plugins-data", "magpie-model-lab-pro");
  }
  return join(resolveMagpieConfigDir(env), "plugins-data", "magpie-model-lab-pro");
}
function readCallerKeyFromConfigDir(magpieConfigDir, gatewayKeyName) {
  const candidates = [
    join(magpieConfigDir, "caller-keys.json"),
    join(magpieConfigDir, "gateway-keys.json")
  ];
  for (const filePath of candidates) {
    if (!existsSync(filePath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8"));
      const list = Array.isArray(parsed) ? parsed : parsed && typeof parsed === "object" && Array.isArray(parsed.keys) ? parsed.keys : [];
      const enabled = list.filter((item) => {
        if (!item || typeof item !== "object") return false;
        if (item.off === true || item.disabled === true || item.enabled === false) return false;
        if (item.readOnly === true || item.read_only === true) return false;
        if (Array.isArray(item.models) && item.models.length === 1 && item.models[0] === "-") return false;
        const secret = item.secret ?? item.key ?? item.token;
        return typeof secret === "string" && Boolean(secret.trim());
      });
      const extractSecret = (rec) => String(rec.secret ?? rec.key ?? rec.token ?? "").trim();
      if (gatewayKeyName?.trim()) {
        const wanted = gatewayKeyName.trim().toLowerCase();
        const exact = enabled.filter((item) => String(item.name ?? "").trim().toLowerCase() === wanted);
        if (exact.length === 1) {
          return extractSecret(exact[0]);
        }
        return "";
      }
      if (enabled.length > 0) {
        return extractSecret(enabled[0]);
      }
    } catch {
    }
  }
  return "";
}
function resolveConfig(opts = {}, env = process.env) {
  const portRaw = opts.port ?? Number(env.MODEL_LAB_PRO_PORT || DEFAULT_PORT);
  const port = Number.isInteger(portRaw) && portRaw >= 0 && portRaw <= 65535 ? portRaw : DEFAULT_PORT;
  const gatewayUrl = normalizeGatewayUrl(
    opts.gatewayUrl || env.MODEL_LAB_PRO_GATEWAY_URL || env.MAGPIE_ADDR || DEFAULT_GATEWAY_ADDR
  );
  const magpieConfigDir = resolveMagpieConfigDir(env);
  const gatewayKeyName = String(opts.gatewayKeyName || env.MODEL_LAB_PRO_GATEWAY_KEY_NAME || "").trim();
  const explicitKey = opts.apiKey?.trim() || env.MODEL_LAB_PRO_API_KEY?.trim() || "";
  const loopback = isLoopbackGatewayUrl(gatewayUrl);
  let apiKey = explicitKey;
  if (!apiKey) {
    if (!loopback) {
      apiKey = "";
    } else {
      const namedKey = gatewayKeyName ? readCallerKeyFromConfigDir(magpieConfigDir, gatewayKeyName) : "";
      apiKey = namedKey || env.MAGPIE_LOCAL_KEY?.trim() || env.MAGPIE_KEY?.trim() || env.MAGPIE_GATEWAY_KEY?.trim() || env.MAGPIE_API_KEY?.trim() || readCallerKeyFromConfigDir(magpieConfigDir) || "magpie";
    }
  }
  const dataDir = resolvePluginDataDir(opts.dataDir, env);
  const bankSource = (opts.bankSource || env.MODEL_LAB_PRO_BANK_SOURCE || "").trim() || null;
  const demo = Boolean(opts.demo || env.MODEL_LAB_PRO_DEMO === "1");
  return {
    port,
    gatewayUrl,
    apiKey,
    gatewayKeyName,
    dataDir,
    magpieConfigDir,
    bankSource,
    demo
  };
}

// src/service/lifecycle.ts
import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { join as join2 } from "node:path";

// src/magpie/loopback.ts
import http from "node:http";
import https from "node:https";
import zlib from "node:zlib";
function decodeBodyStream(res) {
  const encoding = String(res.headers["content-encoding"] || "").toLowerCase().trim();
  if (encoding === "gzip" || encoding === "x-gzip") {
    const gunzip = zlib.createGunzip();
    res.pipe(gunzip);
    return gunzip;
  }
  if (encoding === "deflate") {
    const inflate = zlib.createInflate();
    res.pipe(inflate);
    return inflate;
  }
  if (encoding === "br") {
    const brotli = zlib.createBrotliDecompress();
    res.pipe(brotli);
    return brotli;
  }
  return res;
}
function readableToWebStream(stream, req) {
  let closed = false;
  return new ReadableStream(
    {
      start(controller) {
        stream.on("data", (chunk) => {
          if (closed) return;
          const bytes = chunk instanceof Uint8Array ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength) : new Uint8Array(Buffer.from(chunk));
          controller.enqueue(bytes);
          if ((controller.desiredSize ?? 1) <= 0) {
            stream.pause();
          }
        });
        stream.on("end", () => {
          if (closed) return;
          closed = true;
          controller.close();
        });
        stream.on("error", (err2) => {
          if (closed) return;
          closed = true;
          controller.error(err2);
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
      }
    },
    { highWaterMark: 65536 }
  );
}
function loopbackFetch(rawUrl, options = {}) {
  const parsed = new URL(rawUrl);
  const isHttps = parsed.protocol === "https:";
  const transport = isHttps ? https : http;
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    const headers = {
      connection: "close",
      "accept-encoding": "gzip, deflate, br",
      ...options.headers || {}
    };
    const bodyBuf = options.body === void 0 ? void 0 : typeof options.body === "string" ? Buffer.from(options.body, "utf8") : Buffer.from(options.body);
    if (bodyBuf && !Object.keys(headers).some((k) => k.toLowerCase() === "content-length")) {
      headers["content-length"] = String(bodyBuf.byteLength);
    }
    const req = transport.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname.replace(/^\[|\]$/g, ""),
        port: parsed.port || (isHttps ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: options.method || "GET",
        headers,
        agent: false
      },
      (res) => {
        if (settled) return;
        settled = true;
        clearTimer();
        const headerMap = {};
        for (let i = 0; i < res.rawHeaders.length; i += 2) {
          const k = res.rawHeaders[i].toLowerCase();
          const v = res.rawHeaders[i + 1];
          headerMap[k] = headerMap[k] ? `${headerMap[k]}, ${v}` : v;
        }
        const decoded = decodeBodyStream(res);
        const webStream = readableToWebStream(decoded, req);
        const collectBytes = async () => {
          const chunks = [];
          let total = 0;
          const reader = webStream.getReader();
          try {
            for (; ; ) {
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
          statusText: res.statusMessage ?? "",
          ok: status >= 200 && status < 300,
          headers: headerMap,
          rawHeaders: [...res.rawHeaders],
          body: webStream,
          bytes: collectBytes,
          text: async () => new TextDecoder("utf-8").decode(await collectBytes()),
          json: async () => JSON.parse(new TextDecoder("utf-8").decode(await collectBytes()))
        });
      }
    );
    let timer;
    const clearTimer = () => {
      if (timer) {
        clearTimeout(timer);
        timer = void 0;
      }
    };
    const fail = (err2) => {
      if (settled) return;
      settled = true;
      clearTimer();
      req.destroy();
      rejectPromise(err2);
    };
    if (options.timeoutMs && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        fail(Object.assign(new Error(`Loopback request timed out after ${options.timeoutMs}ms`), { name: "AbortError" }));
      }, options.timeoutMs);
    }
    const onAbort = () => {
      fail(Object.assign(new Error("Request aborted"), { name: "AbortError" }));
    };
    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
      req.on("close", () => {
        options.signal?.removeEventListener("abort", onAbort);
        clearTimer();
      });
    } else {
      req.on("close", clearTimer);
    }
    req.on("error", (err2) => fail(err2));
    if (bodyBuf) {
      req.write(bodyBuf);
    }
    req.end();
  });
}
function decodeUtf8HeaderValue(raw) {
  if (raw === void 0 || raw === "") return raw;
  try {
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) {
      const code = raw.charCodeAt(i);
      if (code > 255) return raw;
      bytes[i] = code;
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return raw;
  }
}
function encodeHeaderAccountPin(pin) {
  return /[^\x20-\x7e]/.test(pin) ? encodeURIComponent(pin) : pin;
}

// src/service/lifecycle.ts
var OWNER_FILE = "service-owner.json";
function makeControlToken() {
  return randomBytes(32).toString("hex");
}
function safeTokenEquals(a, b) {
  if (!a || !b) return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}
async function readOwnerRecord(dataDir) {
  try {
    const raw = await readFile(join2(dataDir, OWNER_FILE), "utf8");
    const parsed = JSON.parse(raw);
    if (typeof parsed?.port === "number" && typeof parsed?.controlToken === "string" && typeof parsed?.generation === "number") {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}
async function writeOwnerRecordAtomic(dataDir, record) {
  await mkdir(dataDir, { recursive: true, mode: 448 });
  const target = join2(dataDir, OWNER_FILE);
  const staging = join2(dataDir, `${OWNER_FILE}.tmp-${randomBytes(8).toString("hex")}`);
  const fh = await open(staging, "wx", 384);
  try {
    await fh.writeFile(JSON.stringify(record, null, 2), "utf8");
    await fh.sync();
  } finally {
    await fh.close();
  }
  await rename(staging, target);
}
async function removeOwnerRecordIfMatch(dataDir, nonce) {
  const existing = await readOwnerRecord(dataDir);
  if (existing && existing.nonce === nonce) {
    await rm(join2(dataDir, OWNER_FILE), { force: true }).catch(() => {
    });
  }
}
async function probeExistingServiceHealth(port) {
  try {
    const res = await loopbackFetch(`http://127.0.0.1:${port}/_lab/health`, { timeoutMs: 1500 });
    if (!res.ok) return null;
    const data2 = await res.json();
    if (data2.ok && data2.service === "magpie-model-lab-pro") {
      return { ok: true, service: data2.service, configDigest: data2.configDigest };
    }
    return null;
  } catch {
    return null;
  }
}
async function requestPortHandover(dataDir, port, myGeneration) {
  const owner = await readOwnerRecord(dataDir);
  if (!owner || owner.port !== port || !owner.controlToken) {
    return false;
  }
  try {
    const res = await loopbackFetch(`http://127.0.0.1:${port}/internal/handover`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-lab-control": owner.controlToken
      },
      body: JSON.stringify({
        newerThan: myGeneration,
        parentPid: process.ppid,
        requesterPid: process.pid
      }),
      timeoutMs: 3e3
    });
    return res.ok;
  } catch {
    return false;
  }
}
function attachHostLifecycleHooks(onShutdown, opts = {}) {
  let triggered = false;
  const trigger = () => {
    if (triggered) return;
    triggered = true;
    Promise.resolve(onShutdown()).catch(() => {
    });
  };
  const onStdinEnd = () => trigger();
  const onSig = () => trigger();
  if (process.stdin && !process.stdin.isTTY) {
    process.stdin.on("end", onStdinEnd);
    process.stdin.on("close", onStdinEnd);
  }
  if (opts.handleSignals) {
    process.on("SIGTERM", onSig);
    process.on("SIGINT", onSig);
  }
  return () => {
    if (process.stdin && !process.stdin.isTTY) {
      process.stdin.off("end", onStdinEnd);
      process.stdin.off("close", onStdinEnd);
    }
    if (opts.handleSignals) {
      process.off("SIGTERM", onSig);
      process.off("SIGINT", onSig);
    }
  };
}

// src/service/server.ts
import { createHmac, randomBytes as randomBytes7 } from "node:crypto";
import { existsSync as existsSync5, statSync } from "node:fs";
import { mkdir as mkdir4, open as open4, readFile as readFile4 } from "node:fs/promises";
import http2 from "node:http";
import { dirname as dirname3, extname, join as join6, relative, resolve as resolve4 } from "node:path";
import { fileURLToPath as fileURLToPath3 } from "node:url";

// src/magpie/accounts.ts
var AGGREGATE_PREFIXES = ["auto/", "group/", "router/", "fallback/"];
function isExcludedModelOrRoute(entry) {
  if (entry.remote === true) return true;
  if (entry.magpie_via && String(entry.magpie_via).trim() !== "") return true;
  if (entry.from && /^remote/i.test(String(entry.from).trim())) return true;
  if (entry.gatewayKey || entry.gateway_key) return true;
  const idLower = String(entry.id ?? "").toLowerCase().trim();
  const providerLower = String(entry.provider ?? "").toLowerCase().trim();
  if (providerLower === "remote" || providerLower.startsWith("remote:")) return true;
  if (AGGREGATE_PREFIXES.some((prefix) => idLower.startsWith(prefix))) return true;
  if (idLower === "auto" || idLower === "group") return true;
  return false;
}
function parsePricing(raw) {
  if (!raw || typeof raw !== "object") return null;
  const input = raw.input_per_1m ?? raw.input;
  const output = raw.output_per_1m ?? raw.output;
  if (typeof input === "number" && Number.isFinite(input) && typeof output === "number" && Number.isFinite(output)) {
    return { inputPer1M: input, outputPer1M: output };
  }
  return null;
}
function defaultProtocolForModel(provider, model) {
  const combined = `${provider} ${model}`.toLowerCase();
  if (combined.includes("codex") || /\bo[134](?:-|$)/.test(combined) || /\bgpt-5(?:\.\d+)?-pro\b/.test(combined)) {
    return "responses";
  }
  return "chat";
}
async function discoverMagpieTargets(opts) {
  const warnings = [];
  const authHeaders = {
    authorization: `Bearer ${opts.apiKey}`,
    "user-agent": "magpie-model-lab-pro/0.1.0"
  };
  const modelCatalog = /* @__PURE__ */ new Map();
  const excludedModelIds = /* @__PURE__ */ new Set();
  try {
    const modelsRes = await loopbackFetch(`${opts.gatewayUrl}/v1/models`, {
      headers: { ...authHeaders, "x-magpie-drawers": "1" },
      signal: opts.signal,
      timeoutMs: 1e4
    });
    if (modelsRes.ok) {
      const payload = await modelsRes.json();
      for (const item of payload.data || []) {
        if (!item?.id) continue;
        if (isExcludedModelOrRoute(item)) {
          excludedModelIds.add(item.id);
          continue;
        }
        modelCatalog.set(item.id, item);
      }
    } else {
      warnings.push(`/v1/models returned HTTP ${modelsRes.status}`);
    }
  } catch (err2) {
    warnings.push(`/v1/models unavailable: ${err2.message}`);
  }
  const targets = [];
  const seenKeys = /* @__PURE__ */ new Set();
  const labelCounts = /* @__PURE__ */ new Map();
  try {
    const accRes = await loopbackFetch(`${opts.gatewayUrl}/v1/magpie/accounts?models=full`, {
      headers: authHeaders,
      signal: opts.signal,
      timeoutMs: 1e4
    });
    if (accRes.ok) {
      const payload = await accRes.json();
      const rawAccounts = extractAccountArray(payload);
      for (const acc of rawAccounts) {
        if (!acc || acc.disabled === true || acc.enabled === false || isExcludedModelOrRoute(acc)) continue;
        const provider = String(acc.provider || "unknown").trim();
        const baseLabel = String(acc.label || acc.name || acc.email || acc.id || "default").trim();
        const k = `${provider}::${baseLabel}`;
        labelCounts.set(k, (labelCounts.get(k) || 0) + 1);
      }
      for (const acc of rawAccounts) {
        if (!acc || acc.disabled === true || acc.enabled === false || isExcludedModelOrRoute(acc)) continue;
        const provider = String(acc.provider || "unknown").trim();
        const providerLabel = String(acc.providerName || acc.provider_name || provider).trim();
        const rawId = String(acc.id || acc.name || "default").trim();
        const pin = String(acc.pin || `${provider}/${rawId}`).trim();
        const baseLabel = String(acc.label || acc.name || acc.email || rawId).trim();
        const disambig = (labelCounts.get(`${provider}::${baseLabel}`) || 0) > 1 ? `${baseLabel} (${rawId.slice(0, 8)})` : baseLabel;
        const models = Array.isArray(acc.models) ? acc.models : [];
        for (const m of models) {
          const entry = typeof m === "string" ? { id: m } : m;
          if (!entry?.id) continue;
          if (excludedModelIds.has(entry.id) || isExcludedModelOrRoute({ ...entry, provider })) continue;
          const catalogEntry = modelCatalog.get(entry.id);
          const pricing = parsePricing(entry.pricing) ?? parsePricing(catalogEntry?.pricing) ?? null;
          const uniqueId = `${pin}::${entry.id}`;
          if (seenKeys.has(uniqueId)) continue;
          seenKeys.add(uniqueId);
          targets.push({
            id: uniqueId,
            provider,
            providerLabel,
            accountPin: pin,
            accountLabel: disambig,
            model: entry.id,
            displayModel: entry.id,
            protocol: defaultProtocolForModel(provider, entry.id),
            pricing,
            source: "accounts"
          });
        }
      }
    }
  } catch (err2) {
    warnings.push(`/v1/magpie/accounts fallback triggered: ${err2.message}`);
  }
  if (targets.length === 0) {
    try {
      const qRes = await loopbackFetch(`${opts.gatewayUrl}/v1/magpie/quotas?kept=1`, {
        headers: authHeaders,
        signal: opts.signal,
        timeoutMs: 1e4
      });
      if (qRes.ok) {
        const payload = await qRes.json();
        const quotaEntries = extractAccountArray(payload);
        for (const item of quotaEntries) {
          if (!item || isExcludedModelOrRoute(item)) continue;
          const provider = String(item.provider || "unknown").trim();
          const rawId = String(item.id || item.name || "default").trim();
          const pin = String(item.pin || `${provider}/${rawId}`).trim();
          const accountLabel = String(item.label || item.name || item.email || rawId).trim();
          for (const [modelId, mEntry] of modelCatalog.entries()) {
            const owner = String(mEntry.provider || mEntry.owned_by || "").toLowerCase();
            if (owner && !owner.includes(provider.toLowerCase()) && !provider.toLowerCase().includes(owner)) {
              continue;
            }
            const uniqueId = `${pin}::${modelId}`;
            if (seenKeys.has(uniqueId)) continue;
            seenKeys.add(uniqueId);
            targets.push({
              id: uniqueId,
              provider,
              providerLabel: provider,
              accountPin: pin,
              accountLabel,
              model: modelId,
              displayModel: modelId,
              protocol: defaultProtocolForModel(provider, modelId),
              pricing: parsePricing(mEntry.pricing),
              source: "quotas"
            });
          }
        }
      }
    } catch {
    }
  }
  if (targets.length === 0 && modelCatalog.size > 0) {
    for (const [modelId, mEntry] of modelCatalog.entries()) {
      const provider = String(mEntry.provider || mEntry.owned_by || "gateway").trim();
      const uniqueId = `${provider}::${modelId}`;
      if (seenKeys.has(uniqueId)) continue;
      seenKeys.add(uniqueId);
      targets.push({
        id: uniqueId,
        provider,
        providerLabel: provider,
        accountLabel: "Default Route",
        model: modelId,
        displayModel: modelId,
        protocol: defaultProtocolForModel(provider, modelId),
        pricing: parsePricing(mEntry.pricing),
        source: "models"
      });
    }
  }
  return { targets, warnings };
}
function extractAccountArray(payload) {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== "object") return [];
  const obj = payload;
  if (Array.isArray(obj.accounts)) return obj.accounts;
  if (Array.isArray(obj.data)) return obj.data;
  if (Array.isArray(obj.cards)) return obj.cards;
  if (Array.isArray(obj.providers)) {
    const flattened = [];
    for (const p of obj.providers) {
      const pId = String(p.id || p.provider || "unknown");
      const pName = String(p.name || pId);
      if (p.remote === true || p.disabled === true || p.enabled === false) continue;
      const accs = Array.isArray(p.accounts) ? p.accounts : [];
      for (const acc of accs) {
        flattened.push({ ...acc, provider: acc.provider || pId, providerName: acc.providerName || pName });
      }
    }
    return flattened;
  }
  return [];
}

// src/storage/store.ts
import { randomBytes as randomBytes2 } from "node:crypto";
import { mkdir as mkdir2, open as open2, readFile as readFile2, rename as rename2, rm as rm2 } from "node:fs/promises";
import { join as join3 } from "node:path";
var MAX_PREVIEW_TOTAL_BYTES = 8 * 1024 * 1024;
var DEFAULT_RETENTION_MAX_RUNS = 200;
async function writeJsonAtomic(filePath, payload) {
  const staging = `${filePath}.tmp-${randomBytes2(8).toString("hex")}`;
  const fh = await open2(staging, "wx", 384);
  try {
    await fh.writeFile(JSON.stringify(payload, null, 2), "utf8");
    await fh.sync();
  } finally {
    await fh.close();
  }
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      await rename2(staging, filePath);
      return;
    } catch (err2) {
      const code = err2?.code;
      if ((code === "EPERM" || code === "EBUSY" || code === "EACCES") && attempt < 3) {
        await new Promise((r) => setTimeout(r, 25 * (attempt + 1)));
        continue;
      }
      await rm2(staging, { force: true }).catch(() => {
      });
      throw err2;
    }
  }
}
var LabStore = class {
  dataDir;
  previewsDir;
  stateFile;
  state;
  previews = /* @__PURE__ */ new Map();
  writeQueue = Promise.resolve();
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.previewsDir = join3(dataDir, "previews");
    this.stateFile = join3(dataDir, "state.json");
    this.state = this.defaultState();
  }
  defaultState() {
    return {
      schema: "model-lab-pro-state-v1",
      runs: [],
      plans: [],
      usageLedger: {},
      receipts: [],
      settings: {
        retentionMaxRuns: DEFAULT_RETENTION_MAX_RUNS,
        maskAccountsByDefault: false,
        visualJudgeEnabled: false
      },
      damagedNotes: []
    };
  }
  async load() {
    await mkdir2(this.dataDir, { recursive: true, mode: 448 });
    await mkdir2(this.previewsDir, { recursive: true, mode: 448 });
    try {
      const raw = await readFile2(this.stateFile, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && parsed.schema === "model-lab-pro-state-v1") {
        this.state = {
          schema: "model-lab-pro-state-v1",
          runs: Array.isArray(parsed.runs) ? parsed.runs : [],
          plans: Array.isArray(parsed.plans) ? parsed.plans : [],
          usageLedger: parsed.usageLedger && typeof parsed.usageLedger === "object" ? parsed.usageLedger : {},
          receipts: Array.isArray(parsed.receipts) ? parsed.receipts : [],
          settings: {
            retentionMaxRuns: parsed.settings?.retentionMaxRuns ?? DEFAULT_RETENTION_MAX_RUNS,
            maskAccountsByDefault: Boolean(parsed.settings?.maskAccountsByDefault),
            visualJudgeEnabled: Boolean(parsed.settings?.visualJudgeEnabled),
            defaultJudgeTargetId: parsed.settings?.defaultJudgeTargetId
          },
          damagedNotes: Array.isArray(parsed.damagedNotes) ? parsed.damagedNotes : []
        };
      }
    } catch (err2) {
      const code = err2?.code;
      if (code !== "ENOENT") {
        const backup = join3(this.dataDir, `state.damaged-${Date.now()}.json`);
        await rename2(this.stateFile, backup).catch(() => {
        });
        this.state = this.defaultState();
        this.state.damagedNotes.push(`Recovered from unreadable state.json -> ${backup}`);
      }
    }
    try {
      const idxRaw = await readFile2(join3(this.previewsDir, "index.json"), "utf8");
      const idx = JSON.parse(idxRaw);
      if (Array.isArray(idx)) {
        for (const item of idx) {
          if (item?.id && typeof item.code === "string") {
            this.previews.set(item.id, item);
          }
        }
      }
    } catch {
    }
  }
  async flush() {
    const snapshot = structuredClone(this.state);
    const previewList = Array.from(this.previews.values());
    this.writeQueue = this.writeQueue.catch(() => {
    }).then(async () => {
      await mkdir2(this.dataDir, { recursive: true, mode: 448 });
      await mkdir2(this.previewsDir, { recursive: true, mode: 448 });
      await writeJsonAtomic(this.stateFile, snapshot);
      await writeJsonAtomic(join3(this.previewsDir, "index.json"), previewList);
    });
    await this.writeQueue;
  }
  getRuns(moduleFilter) {
    const list = moduleFilter ? this.state.runs.filter((r) => r.module === moduleFilter) : this.state.runs;
    return [...list].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  getRun(id) {
    return this.state.runs.find((r) => r.id === id);
  }
  async upsertRun(run) {
    const idx = this.state.runs.findIndex((r) => r.id === run.id);
    if (idx >= 0) {
      this.state.runs[idx] = run;
    } else {
      this.state.runs.unshift(run);
    }
    this.applyRetention();
    await this.flush();
  }
  async deleteRun(id) {
    const idx = this.state.runs.findIndex((r) => r.id === id);
    if (idx < 0) return false;
    if (this.state.runs[idx].protected) {
      throw new Error("\u8BE5\u8BB0\u5F55\u5DF2\u5F00\u542F\u4FDD\u62A4\uFF0C\u8BF7\u5148\u53D6\u6D88\u4FDD\u62A4\u518D\u5220\u9664\u3002");
    }
    this.state.runs.splice(idx, 1);
    for (const [pid, art] of this.previews.entries()) {
      if (art.runId === id) this.previews.delete(pid);
    }
    await this.flush();
    return true;
  }
  async setRunProtected(id, isProtected) {
    const run = this.state.runs.find((r) => r.id === id);
    if (!run) return void 0;
    run.protected = isProtected;
    await this.flush();
    return run;
  }
  applyRetention() {
    const limit = Math.max(10, this.state.settings.retentionMaxRuns || DEFAULT_RETENTION_MAX_RUNS);
    if (this.state.runs.length <= limit) return;
    const protectedRuns = this.state.runs.filter((r) => r.protected);
    const unprotected = this.state.runs.filter((r) => !r.protected);
    const keepCount = Math.max(0, limit - protectedRuns.length);
    const keptUnprotected = unprotected.slice(0, keepCount);
    const dropped = unprotected.slice(keepCount);
    this.state.runs = [...protectedRuns, ...keptUnprotected].sort(
      (a, b) => b.createdAt.localeCompare(a.createdAt)
    );
    const droppedIds = new Set(dropped.map((r) => r.id));
    for (const [pid, art] of this.previews.entries()) {
      if (droppedIds.has(art.runId)) this.previews.delete(pid);
    }
  }
  async savePreview(artifact) {
    const id = artifact.id || randomBytes2(24).toString("hex");
    const entry = { ...artifact, id };
    this.previews.set(id, entry);
    this.trimPreviewStorage();
    await this.flush();
    return entry;
  }
  getPreview(id) {
    return this.previews.get(id);
  }
  trimPreviewStorage() {
    let total = 0;
    const all = Array.from(this.previews.values()).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    for (const item of all) {
      total += Buffer.byteLength(item.code, "utf8");
    }
    while (total > MAX_PREVIEW_TOTAL_BYTES && all.length > 1) {
      const oldest = all.pop();
      const run = this.getRun(oldest.runId);
      if (run?.protected) continue;
      total -= Buffer.byteLength(oldest.code, "utf8");
      this.previews.delete(oldest.id);
    }
  }
  async recordUsage(provider, accountLabel, model, usage) {
    const key = `${provider}::${accountLabel}::${model}`;
    const existing = this.state.usageLedger[key] || {
      provider,
      accountLabel,
      model,
      runs: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
      updatedAt: (/* @__PURE__ */ new Date()).toISOString()
    };
    existing.runs += 1;
    existing.promptTokens += usage.promptTokens || 0;
    existing.completionTokens += usage.completionTokens || 0;
    existing.totalTokens += usage.totalTokens || 0;
    if (typeof usage.estimatedCostUsd === "number" && Number.isFinite(usage.estimatedCostUsd)) {
      existing.estimatedCostUsd = Math.round((existing.estimatedCostUsd + usage.estimatedCostUsd) * 1e6) / 1e6;
    }
    existing.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
    this.state.usageLedger[key] = existing;
    await this.flush();
  }
  getUsageLedger() {
    return Object.values(this.state.usageLedger).sort((a, b) => b.totalTokens - a.totalTokens);
  }
  getPlans() {
    return [...this.state.plans];
  }
  async upsertPlan(plan) {
    const idx = this.state.plans.findIndex((p) => p.id === plan.id);
    if (idx >= 0) this.state.plans[idx] = plan;
    else this.state.plans.push(plan);
    await this.flush();
    return plan;
  }
  async deletePlan(id) {
    const idx = this.state.plans.findIndex((p) => p.id === id);
    if (idx < 0) return false;
    this.state.plans.splice(idx, 1);
    await this.flush();
    return true;
  }
  /**
   * Two-phase idempotent receipt: written BEFORE sending any billable gateway request
   * so crashes or restarts never double-execute the same scheduled slot.
   */
  hasReceiptForSlot(planId, slotKey) {
    return this.state.receipts.some((r) => r.planId === planId && r.slotKey === slotKey);
  }
  async createReceipt(planId, slotKey) {
    const receipt = {
      id: `rcpt-${randomBytes2(8).toString("hex")}`,
      planId,
      slotKey,
      status: "running",
      startedAt: (/* @__PURE__ */ new Date()).toISOString()
    };
    this.state.receipts.unshift(receipt);
    if (this.state.receipts.length > 500) {
      this.state.receipts.length = 500;
    }
    await this.flush();
    return receipt;
  }
  async finishReceipt(receiptId, status, extra) {
    const rec = this.state.receipts.find((r) => r.id === receiptId);
    if (!rec) return;
    rec.status = status;
    rec.finishedAt = (/* @__PURE__ */ new Date()).toISOString();
    if (extra?.runId) rec.runId = extra.runId;
    if (extra?.error) rec.error = extra.error;
    await this.flush();
  }
  getReceipts() {
    return [...this.state.receipts];
  }
  getSettings() {
    return { ...this.state.settings };
  }
  async updateSettings(patch) {
    const next = { ...this.state.settings };
    if (patch.retentionMaxRuns !== void 0) {
      const n = Number(patch.retentionMaxRuns);
      if (Number.isFinite(n)) {
        next.retentionMaxRuns = Math.max(10, Math.min(2e3, Math.floor(n)));
      }
    }
    if (patch.maskAccountsByDefault !== void 0) {
      next.maskAccountsByDefault = Boolean(patch.maskAccountsByDefault);
    }
    if (patch.visualJudgeEnabled !== void 0) {
      next.visualJudgeEnabled = Boolean(patch.visualJudgeEnabled);
    }
    if (patch.defaultJudgeTargetId !== void 0) {
      next.defaultJudgeTargetId = typeof patch.defaultJudgeTargetId === "string" && patch.defaultJudgeTargetId.trim() ? patch.defaultJudgeTargetId.trim() : void 0;
    }
    this.state.settings = next;
    this.applyRetention();
    await this.flush();
    return this.getSettings();
  }
  /**
   * Builds fingerprint consistency calendar cells (consistent / changed / route_mismatch / error)
   * grouped by YYYY-MM-DD and targetKey.
   */
  getFingerprintCalendar(days = 30) {
    const cutoff = Date.now() - days * 864e5;
    const fpRuns = this.state.runs.filter(
      (r) => r.module === "fingerprint" && Date.parse(r.createdAt) >= cutoff
    );
    const groups = /* @__PURE__ */ new Map();
    for (const run of fpRuns) {
      const date = run.createdAt.slice(0, 10);
      for (const item of run.items) {
        const targetKey = `${item.target.provider}/${item.target.accountLabel}/${item.target.model}`;
        const key = `${date}::${targetKey}`;
        let g = groups.get(key);
        if (!g) {
          g = {
            date,
            targetKey,
            model: item.target.model,
            accountLabel: item.target.accountLabel,
            topSet: /* @__PURE__ */ new Set(),
            hasMismatch: false,
            hasError: false,
            count: 0
          };
          groups.set(key, g);
        }
        g.count += 1;
        if (item.decision === "route_rejected" || item.routeVerification.status === "violation") {
          g.hasMismatch = true;
        } else if (item.status === "error" || item.decision === "error" || item.decision === "unscorable") {
          g.hasError = true;
        } else if (item.topCandidate) {
          g.topSet.add(item.topCandidate.id);
        }
      }
    }
    const cells = [];
    for (const g of groups.values()) {
      const topCandidates = Array.from(g.topSet);
      const status = g.hasMismatch ? "route_mismatch" : topCandidates.length > 1 ? "changed" : topCandidates.length === 1 ? "consistent" : "error";
      cells.push({
        date: g.date,
        targetKey: g.targetKey,
        model: g.model,
        accountLabel: g.accountLabel,
        status,
        topCandidates,
        count: g.count
      });
    }
    return cells.sort((a, b) => b.date.localeCompare(a.date));
  }
  exportSnapshot() {
    return { exportedAt: (/* @__PURE__ */ new Date()).toISOString(), state: structuredClone(this.state) };
  }
  async resetAllForTesting() {
    this.state = this.defaultState();
    this.previews.clear();
    await rm2(this.stateFile, { force: true }).catch(() => {
    });
  }
};

// src/service/event-stream.ts
var MAX_QUEUE_BYTES = 512 * 1024;
var MAX_QUEUE_ITEMS = 256;
var HEARTBEAT_MS = 15e3;
var STALL_TIMEOUT_MS = 6e4;
var EventStreamHub = class {
  clients = /* @__PURE__ */ new Map();
  nextId = 1;
  heartbeatTimer;
  constructor() {
    this.heartbeatTimer = setInterval(() => this.tickHeartbeat(), HEARTBEAT_MS);
    this.heartbeatTimer.unref?.();
  }
  addClient(res, corsOrigin) {
    const id = this.nextId++;
    const headers = {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      vary: "Origin"
    };
    if (corsOrigin) {
      headers["access-control-allow-origin"] = corsOrigin;
    }
    res.writeHead(200, headers);
    res.write(": connected\n\n");
    const client = {
      id,
      res,
      queue: [],
      queuedBytes: 0,
      draining: false,
      lastWriteAt: Date.now()
    };
    this.clients.set(id, client);
    const cleanup = () => {
      this.clients.delete(id);
    };
    res.on("close", cleanup);
    res.on("error", cleanup);
    res.on("drain", () => {
      client.draining = false;
      this.flushClient(client);
    });
    return id;
  }
  emit(event, data2, coalesceKey) {
    const payload = JSON.stringify(data2);
    const frame = `event: ${event}
data: ${payload}

`;
    const bytes = Buffer.byteLength(frame, "utf8");
    for (const client of this.clients.values()) {
      this.enqueue(client, { key: coalesceKey, frame, bytes });
    }
  }
  enqueue(client, item) {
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
      const resyncFrame = `event: resync
data: ${JSON.stringify({ reason: "backpressure", at: (/* @__PURE__ */ new Date()).toISOString() })}

`;
      client.queue = [{ key: "__resync__", frame: resyncFrame, bytes: Buffer.byteLength(resyncFrame, "utf8") }];
      client.queuedBytes = client.queue[0].bytes;
    } else {
      client.queue.push(item);
      client.queuedBytes += item.bytes;
    }
    if (!client.draining) {
      this.flushClient(client);
    }
  }
  flushClient(client) {
    while (client.queue.length > 0) {
      if (client.res.writableEnded || client.res.destroyed) {
        this.clients.delete(client.id);
        return;
      }
      const next = client.queue.shift();
      client.queuedBytes -= next.bytes;
      client.lastWriteAt = Date.now();
      const ok = client.res.write(next.frame);
      if (!ok) {
        client.draining = true;
        return;
      }
    }
  }
  tickHeartbeat() {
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
      this.enqueue(client, { key: "__ping__", frame: ": ping\n\n", bytes: 8 });
    }
  }
  closeAll() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = void 0;
    }
    for (const client of this.clients.values()) {
      try {
        client.res.end();
      } catch {
      }
    }
    this.clients.clear();
  }
};

// src/engines/fingerprint-bank.ts
import { createHash, randomBytes as randomBytes3 } from "node:crypto";
import { existsSync as existsSync2 } from "node:fs";
import { mkdir as mkdir3, open as open3, readdir, readFile as readFile3, rename as rename3, rm as rm3 } from "node:fs/promises";
import { dirname, join as join4, resolve as resolve2 } from "node:path";
import { fileURLToPath } from "node:url";

// node_modules/fzstd/esm/index.mjs
var ab = ArrayBuffer;
var u8 = Uint8Array;
var u16 = Uint16Array;
var i16 = Int16Array;
var i32 = Int32Array;
var slc = function(v, s, e) {
  if (u8.prototype.slice)
    return u8.prototype.slice.call(v, s, e);
  if (s == null || s < 0)
    s = 0;
  if (e == null || e > v.length)
    e = v.length;
  var n = new u8(e - s);
  n.set(v.subarray(s, e));
  return n;
};
var fill = function(v, n, s, e) {
  if (u8.prototype.fill)
    return u8.prototype.fill.call(v, n, s, e);
  if (s == null || s < 0)
    s = 0;
  if (e == null || e > v.length)
    e = v.length;
  for (; s < e; ++s)
    v[s] = n;
  return v;
};
var cpw = function(v, t, s, e) {
  if (u8.prototype.copyWithin)
    return u8.prototype.copyWithin.call(v, t, s, e);
  if (s == null || s < 0)
    s = 0;
  if (e == null || e > v.length)
    e = v.length;
  while (s < e) {
    v[t++] = v[s++];
  }
};
var ec = [
  "invalid zstd data",
  "window size too large (>2046MB)",
  "invalid block type",
  "FSE accuracy too high",
  "match distance too far back",
  "unexpected EOF"
];
var err = function(ind, msg, nt) {
  var e = new Error(msg || ec[ind]);
  e.code = ind;
  if (Error.captureStackTrace)
    Error.captureStackTrace(e, err);
  if (!nt)
    throw e;
  return e;
};
var rb = function(d, b, n) {
  var i = 0, o = 0;
  for (; i < n; ++i)
    o |= d[b++] << (i << 3);
  return o;
};
var b4 = function(d, b) {
  return (d[b] | d[b + 1] << 8 | d[b + 2] << 16 | d[b + 3] << 24) >>> 0;
};
var rzfh = function(dat, w) {
  var n3 = dat[0] | dat[1] << 8 | dat[2] << 16;
  if (n3 == 3126568 && dat[3] == 253) {
    var flg = dat[4];
    var ss = flg >> 5 & 1, cc = flg >> 2 & 1, df = flg & 3, fcf = flg >> 6;
    if (flg & 8)
      err(0);
    var bt = 6 - ss;
    var db = df == 3 ? 4 : df;
    var di = rb(dat, bt, db);
    bt += db;
    var fsb = fcf ? 1 << fcf : ss;
    var fss = rb(dat, bt, fsb) + (fcf == 1 && 256);
    var ws = fss;
    if (!ss) {
      var wb = 1 << 10 + (dat[5] >> 3);
      ws = wb + (wb >> 3) * (dat[5] & 7);
    }
    if (ws > 2145386496)
      err(1);
    var buf = new u8((w == 1 ? fss || ws : w ? 0 : ws) + 12);
    buf[0] = 1, buf[4] = 4, buf[8] = 8;
    return {
      b: bt + fsb,
      y: 0,
      l: 0,
      d: di,
      w: w && w != 1 ? w : buf.subarray(12),
      e: ws,
      o: new i32(buf.buffer, 0, 3),
      u: fss,
      c: cc,
      m: Math.min(131072, ws)
    };
  } else if ((n3 >> 4 | dat[3] << 20) == 25481893) {
    return b4(dat, 4) + 8;
  }
  err(0);
};
var msb = function(val) {
  var bits = 0;
  for (; 1 << bits <= val; ++bits)
    ;
  return bits - 1;
};
var rfse = function(dat, bt, mal) {
  var tpos = (bt << 3) + 4;
  var al = (dat[bt] & 15) + 5;
  if (al > mal)
    err(3);
  var sz = 1 << al;
  var probs = sz, sym = -1, re = -1, i = -1, ht = sz;
  var buf = new ab(512 + (sz << 2));
  var freq = new i16(buf, 0, 256);
  var dstate = new u16(buf, 0, 256);
  var nstate = new u16(buf, 512, sz);
  var bb1 = 512 + (sz << 1);
  var syms = new u8(buf, bb1, sz);
  var nbits = new u8(buf, bb1 + sz);
  while (sym < 255 && probs > 0) {
    var bits = msb(probs + 1);
    var cbt = tpos >> 3;
    var msk = (1 << bits + 1) - 1;
    var val = (dat[cbt] | dat[cbt + 1] << 8 | dat[cbt + 2] << 16) >> (tpos & 7) & msk;
    var msk1fb = (1 << bits) - 1;
    var msv = msk - probs - 1;
    var sval = val & msk1fb;
    if (sval < msv)
      tpos += bits, val = sval;
    else {
      tpos += bits + 1;
      if (val > msk1fb)
        val -= msv;
    }
    freq[++sym] = --val;
    if (val == -1) {
      probs += val;
      syms[--ht] = sym;
    } else
      probs -= val;
    if (!val) {
      do {
        var rbt = tpos >> 3;
        re = (dat[rbt] | dat[rbt + 1] << 8) >> (tpos & 7) & 3;
        tpos += 2;
        sym += re;
      } while (re == 3);
    }
  }
  if (sym > 255 || probs)
    err(0);
  var sympos = 0;
  var sstep = (sz >> 1) + (sz >> 3) + 3;
  var smask = sz - 1;
  for (var s = 0; s <= sym; ++s) {
    var sf = freq[s];
    if (sf < 1) {
      dstate[s] = -sf;
      continue;
    }
    for (i = 0; i < sf; ++i) {
      syms[sympos] = s;
      do {
        sympos = sympos + sstep & smask;
      } while (sympos >= ht);
    }
  }
  if (sympos)
    err(0);
  for (i = 0; i < sz; ++i) {
    var ns = dstate[syms[i]]++;
    var nb = nbits[i] = al - msb(ns);
    nstate[i] = (ns << nb) - sz;
  }
  return [tpos + 7 >> 3, {
    b: al,
    s: syms,
    n: nbits,
    t: nstate
  }];
};
var rhu = function(dat, bt) {
  var i = 0, wc = -1;
  var buf = new u8(292), hb = dat[bt];
  var hw = buf.subarray(0, 256);
  var rc = buf.subarray(256, 268);
  var ri = new u16(buf.buffer, 268);
  if (hb < 128) {
    var _a = rfse(dat, bt + 1, 6), ebt = _a[0], fdt = _a[1];
    bt += hb;
    var epos = ebt << 3;
    var lb = dat[bt];
    if (!lb)
      err(0);
    var st1 = 0, st2 = 0, btr1 = fdt.b, btr2 = btr1;
    var fpos = (++bt << 3) - 8 + msb(lb);
    for (; ; ) {
      fpos -= btr1;
      if (fpos < epos)
        break;
      var cbt = fpos >> 3;
      st1 += (dat[cbt] | dat[cbt + 1] << 8) >> (fpos & 7) & (1 << btr1) - 1;
      hw[++wc] = fdt.s[st1];
      fpos -= btr2;
      if (fpos < epos)
        break;
      cbt = fpos >> 3;
      st2 += (dat[cbt] | dat[cbt + 1] << 8) >> (fpos & 7) & (1 << btr2) - 1;
      hw[++wc] = fdt.s[st2];
      btr1 = fdt.n[st1];
      st1 = fdt.t[st1];
      btr2 = fdt.n[st2];
      st2 = fdt.t[st2];
    }
    if (++wc > 255)
      err(0);
  } else {
    wc = hb - 127;
    for (; i < wc; i += 2) {
      var byte = dat[++bt];
      hw[i] = byte >> 4;
      hw[i + 1] = byte & 15;
    }
    ++bt;
  }
  var wes = 0;
  for (i = 0; i < wc; ++i) {
    var wt = hw[i];
    if (wt > 11)
      err(0);
    wes += wt && 1 << wt - 1;
  }
  var mb = msb(wes) + 1;
  var ts = 1 << mb;
  var rem = ts - wes;
  if (rem & rem - 1)
    err(0);
  hw[wc++] = msb(rem) + 1;
  for (i = 0; i < wc; ++i) {
    var wt = hw[i];
    ++rc[hw[i] = wt && mb + 1 - wt];
  }
  var hbuf = new u8(ts << 1);
  var syms = hbuf.subarray(0, ts), nb = hbuf.subarray(ts);
  ri[mb] = 0;
  for (i = mb; i > 0; --i) {
    var pv = ri[i];
    fill(nb, i, pv, ri[i - 1] = pv + rc[i] * (1 << mb - i));
  }
  if (ri[0] != ts)
    err(0);
  for (i = 0; i < wc; ++i) {
    var bits = hw[i];
    if (bits) {
      var code = ri[bits];
      fill(syms, i, code, ri[bits] = code + (1 << mb - bits));
    }
  }
  return [bt, {
    n: nb,
    b: mb,
    s: syms
  }];
};
var dllt = rfse(/* @__PURE__ */ new u8([
  81,
  16,
  99,
  140,
  49,
  198,
  24,
  99,
  12,
  33,
  196,
  24,
  99,
  102,
  102,
  134,
  70,
  146,
  4
]), 0, 6)[1];
var dmlt = rfse(/* @__PURE__ */ new u8([
  33,
  20,
  196,
  24,
  99,
  140,
  33,
  132,
  16,
  66,
  8,
  33,
  132,
  16,
  66,
  8,
  33,
  68,
  68,
  68,
  68,
  68,
  68,
  68,
  68,
  36,
  9
]), 0, 6)[1];
var doct = rfse(/* @__PURE__ */ new u8([
  32,
  132,
  16,
  66,
  102,
  70,
  68,
  68,
  68,
  68,
  36,
  73,
  2
]), 0, 5)[1];
var b2bl = function(b, s) {
  var len = b.length, bl = new i32(len);
  for (var i = 0; i < len; ++i) {
    bl[i] = s;
    s += 1 << b[i];
  }
  return bl;
};
var llb = /* @__PURE__ */ new u8((/* @__PURE__ */ new i32([
  0,
  0,
  0,
  0,
  16843009,
  50528770,
  134678020,
  202050057,
  269422093
])).buffer, 0, 36);
var llbl = /* @__PURE__ */ b2bl(llb, 0);
var mlb = /* @__PURE__ */ new u8((/* @__PURE__ */ new i32([
  0,
  0,
  0,
  0,
  0,
  0,
  0,
  0,
  16843009,
  50528770,
  117769220,
  185207048,
  252579084,
  16
])).buffer, 0, 53);
var mlbl = /* @__PURE__ */ b2bl(mlb, 3);
var dhu = function(dat, out, hu) {
  var len = dat.length, ss = out.length, lb = dat[len - 1], msk = (1 << hu.b) - 1, eb = -hu.b;
  if (!lb)
    err(0);
  var st = 0, btr = hu.b, pos = (len << 3) - 8 + msb(lb) - btr, i = -1;
  for (; pos > eb && i < ss; ) {
    var cbt = pos >> 3;
    var val = (dat[cbt] | dat[cbt + 1] << 8 | dat[cbt + 2] << 16) >> (pos & 7);
    st = (st << btr | val) & msk;
    out[++i] = hu.s[st];
    pos -= btr = hu.n[st];
  }
  if (pos != eb || i + 1 != ss)
    err(0);
};
var dhu4 = function(dat, out, hu) {
  var bt = 6;
  var ss = out.length, sz1 = ss + 3 >> 2, sz2 = sz1 << 1, sz3 = sz1 + sz2;
  dhu(dat.subarray(bt, bt += dat[0] | dat[1] << 8), out.subarray(0, sz1), hu);
  dhu(dat.subarray(bt, bt += dat[2] | dat[3] << 8), out.subarray(sz1, sz2), hu);
  dhu(dat.subarray(bt, bt += dat[4] | dat[5] << 8), out.subarray(sz2, sz3), hu);
  dhu(dat.subarray(bt), out.subarray(sz3), hu);
};
var rzb = function(dat, st, out) {
  var _a;
  var bt = st.b;
  var b0 = dat[bt], btype = b0 >> 1 & 3;
  st.l = b0 & 1;
  var sz = b0 >> 3 | dat[bt + 1] << 5 | dat[bt + 2] << 13;
  var ebt = (bt += 3) + sz;
  if (btype == 1) {
    if (bt >= dat.length)
      return;
    st.b = bt + 1;
    if (out) {
      fill(out, dat[bt], st.y, st.y += sz);
      return out;
    }
    return fill(new u8(sz), dat[bt]);
  }
  if (ebt > dat.length)
    return;
  if (btype == 0) {
    st.b = ebt;
    if (out) {
      out.set(dat.subarray(bt, ebt), st.y);
      st.y += sz;
      return out;
    }
    return slc(dat, bt, ebt);
  }
  if (btype == 2) {
    var b3 = dat[bt], lbt = b3 & 3, sf = b3 >> 2 & 3;
    var lss = b3 >> 4, lcs = 0, s4 = 0;
    if (lbt < 2) {
      if (sf & 1)
        lss |= dat[++bt] << 4 | (sf & 2 && dat[++bt] << 12);
      else
        lss = b3 >> 3;
    } else {
      s4 = sf;
      if (sf < 2)
        lss |= (dat[++bt] & 63) << 4, lcs = dat[bt] >> 6 | dat[++bt] << 2;
      else if (sf == 2)
        lss |= dat[++bt] << 4 | (dat[++bt] & 3) << 12, lcs = dat[bt] >> 2 | dat[++bt] << 6;
      else
        lss |= dat[++bt] << 4 | (dat[++bt] & 63) << 12, lcs = dat[bt] >> 6 | dat[++bt] << 2 | dat[++bt] << 10;
    }
    ++bt;
    var buf = out ? out.subarray(st.y, st.y + st.m) : new u8(st.m);
    var spl = buf.length - lss;
    if (lbt == 0)
      buf.set(dat.subarray(bt, bt += lss), spl);
    else if (lbt == 1)
      fill(buf, dat[bt++], spl);
    else {
      var hu = st.h;
      if (lbt == 2) {
        var hud = rhu(dat, bt);
        lcs += bt - (bt = hud[0]);
        st.h = hu = hud[1];
      } else if (!hu)
        err(0);
      (s4 ? dhu4 : dhu)(dat.subarray(bt, bt += lcs), buf.subarray(spl), hu);
    }
    var ns = dat[bt++];
    if (ns) {
      if (ns == 255)
        ns = (dat[bt++] | dat[bt++] << 8) + 32512;
      else if (ns > 127)
        ns = ns - 128 << 8 | dat[bt++];
      var scm = dat[bt++];
      if (scm & 3)
        err(0);
      var dts = [dmlt, doct, dllt];
      for (var i = 2; i > -1; --i) {
        var md = scm >> (i << 1) + 2 & 3;
        if (md == 1) {
          var rbuf = new u8([0, 0, dat[bt++]]);
          dts[i] = {
            s: rbuf.subarray(2, 3),
            n: rbuf.subarray(0, 1),
            t: new u16(rbuf.buffer, 0, 1),
            b: 0
          };
        } else if (md == 2) {
          _a = rfse(dat, bt, 9 - (i & 1)), bt = _a[0], dts[i] = _a[1];
        } else if (md == 3) {
          if (!st.t)
            err(0);
          dts[i] = st.t[i];
        }
      }
      var _b = st.t = dts, mlt = _b[0], oct = _b[1], llt = _b[2];
      var lb = dat[ebt - 1];
      if (!lb)
        err(0);
      var spos = (ebt << 3) - 8 + msb(lb) - llt.b, cbt = spos >> 3, oubt = 0;
      var lst = (dat[cbt] | dat[cbt + 1] << 8) >> (spos & 7) & (1 << llt.b) - 1;
      cbt = (spos -= oct.b) >> 3;
      var ost = (dat[cbt] | dat[cbt + 1] << 8) >> (spos & 7) & (1 << oct.b) - 1;
      cbt = (spos -= mlt.b) >> 3;
      var mst = (dat[cbt] | dat[cbt + 1] << 8) >> (spos & 7) & (1 << mlt.b) - 1;
      for (++ns; --ns; ) {
        var llc = llt.s[lst];
        var lbtr = llt.n[lst];
        var mlc = mlt.s[mst];
        var mbtr = mlt.n[mst];
        var ofc = oct.s[ost];
        var obtr = oct.n[ost];
        cbt = (spos -= ofc) >> 3;
        var ofp = 1 << ofc;
        var off = ofp + ((dat[cbt] | dat[cbt + 1] << 8 | dat[cbt + 2] << 16 | dat[cbt + 3] << 24) >>> (spos & 7) & ofp - 1);
        cbt = (spos -= mlb[mlc]) >> 3;
        var ml = mlbl[mlc] + ((dat[cbt] | dat[cbt + 1] << 8 | dat[cbt + 2] << 16) >> (spos & 7) & (1 << mlb[mlc]) - 1);
        cbt = (spos -= llb[llc]) >> 3;
        var ll = llbl[llc] + ((dat[cbt] | dat[cbt + 1] << 8 | dat[cbt + 2] << 16) >> (spos & 7) & (1 << llb[llc]) - 1);
        cbt = (spos -= lbtr) >> 3;
        lst = llt.t[lst] + ((dat[cbt] | dat[cbt + 1] << 8) >> (spos & 7) & (1 << lbtr) - 1);
        cbt = (spos -= mbtr) >> 3;
        mst = mlt.t[mst] + ((dat[cbt] | dat[cbt + 1] << 8) >> (spos & 7) & (1 << mbtr) - 1);
        cbt = (spos -= obtr) >> 3;
        ost = oct.t[ost] + ((dat[cbt] | dat[cbt + 1] << 8) >> (spos & 7) & (1 << obtr) - 1);
        if (off > 3) {
          st.o[2] = st.o[1];
          st.o[1] = st.o[0];
          st.o[0] = off -= 3;
        } else {
          var idx = off - (ll != 0);
          if (idx) {
            off = idx == 3 ? st.o[0] - 1 : st.o[idx];
            if (idx > 1)
              st.o[2] = st.o[1];
            st.o[1] = st.o[0];
            st.o[0] = off;
          } else
            off = st.o[0];
        }
        for (var i = 0; i < ll; ++i) {
          buf[oubt + i] = buf[spl + i];
        }
        oubt += ll, spl += ll;
        var stin = oubt - off;
        if (stin < 0) {
          var len = -stin;
          var bs = st.e + stin;
          if (len > ml)
            len = ml;
          for (var i = 0; i < len; ++i) {
            buf[oubt + i] = st.w[bs + i];
          }
          oubt += len, ml -= len, stin = 0;
        }
        for (var i = 0; i < ml; ++i) {
          buf[oubt + i] = buf[stin + i];
        }
        oubt += ml;
      }
      if (oubt != spl) {
        while (spl < buf.length) {
          buf[oubt++] = buf[spl++];
        }
      } else
        oubt = buf.length;
      if (out)
        st.y += oubt;
      else
        buf = slc(buf, 0, oubt);
    } else if (out) {
      st.y += lss;
      if (spl) {
        for (var i = 0; i < lss; ++i) {
          buf[i] = buf[spl + i];
        }
      }
    } else if (spl)
      buf = slc(buf, spl);
    st.b = ebt;
    return buf;
  }
  err(2);
};
var cct = function(bufs, ol) {
  if (bufs.length == 1)
    return bufs[0];
  var buf = new u8(ol);
  for (var i = 0, b = 0; i < bufs.length; ++i) {
    var chk = bufs[i];
    buf.set(chk, b);
    b += chk.length;
  }
  return buf;
};
function decompress(dat, buf) {
  var bufs = [], nb = +!buf;
  var bt = 0, ol = 0;
  for (; dat.length; ) {
    var st = rzfh(dat, nb || buf);
    if (typeof st == "object") {
      if (nb) {
        buf = null;
        if (st.w.length == st.u) {
          bufs.push(buf = st.w);
          ol += st.u;
        }
      } else {
        bufs.push(buf);
        st.e = 0;
      }
      for (; !st.l; ) {
        var blk = rzb(dat, st, buf);
        if (!blk)
          err(5);
        if (buf)
          st.e = st.y;
        else {
          bufs.push(blk);
          ol += blk.length;
          cpw(st.w, 0, blk.length);
          st.w.set(blk, st.w.length - blk.length);
        }
      }
      bt = st.b + st.c * 4;
    } else
      bt = st;
    dat = dat.subarray(bt);
  }
  return cct(bufs, ol);
}

// src/engines/dubias/detector-codec.ts
function decodeDetector(data2) {
  const view = new DataView(data2.buffer, data2.byteOffset, data2.byteLength);
  const headerLength = view.getUint32(0, true), start = Math.ceil((4 + headerLength) / 4) * 4;
  const count = (data2.length - start) / 4;
  const raw = new Uint8Array(count * 4);
  for (let i = 0; i < count; i++) for (let b = 0; b < 4; b++) raw[i * 4 + b] = data2[start + b * count + i];
  const little = new DataView(raw.buffer), floats = new Float32Array(count);
  for (let i = 0; i < count; i++) floats[i] = little.getFloat32(i * 4, true);
  return JSON.parse(new TextDecoder().decode(data2.subarray(4, 4 + headerLength)), (_, value) => value && typeof value === "object" && "$f32" in value ? Array.from(floats.subarray(value.$f32, value.$f32 + value.n)) : value);
}

// src/engines/dubias/fingerprint-core.js
var VALUE_MIN = 1;
var VALUE_MAX = 355;
var DIMENSION = VALUE_MAX - VALUE_MIN + 1;
var ALPHA = 0.5;
function parseNumbers(text) {
  const runs = [];
  let current = [];
  let previousEnd = 0;
  for (const match of String(text).matchAll(/\d+/g)) {
    const separator = String(text).slice(previousEnd, match.index);
    const value = Number(match[0]);
    if (current.length && /\p{L}/u.test(separator)) {
      runs.push(current);
      current = [];
    }
    if (value >= VALUE_MIN && value <= VALUE_MAX) current.push(value);
    previousEnd = match.index + match[0].length;
  }
  if (current.length) runs.push(current);
  return runs.reduce((best, run) => run.length > best.length ? run : best, []);
}
function requestedNumbers(numbers, expectedCount) {
  return expectedCount > 0 ? numbers.slice(0, expectedCount) : numbers;
}
function countNumbers(numbers) {
  const counts = Array(DIMENSION).fill(0);
  numbers.forEach((number) => {
    counts[number - VALUE_MIN] += 1;
  });
  return counts;
}
function hellingerFeature(counts) {
  const total = counts.reduce((sum, value) => sum + value, 0) + ALPHA * DIMENSION;
  return counts.map((value) => Math.sqrt((value + ALPHA) / total));
}
function splitIntoFour(values) {
  const base = Math.floor(values.length / 4);
  const remainder = values.length % 4;
  const chunks = [];
  let start = 0;
  for (let index = 0; index < 4; index += 1) {
    const size = base + (index < remainder ? 1 : 0);
    chunks.push(values.slice(start, start + size));
    start += size;
  }
  return chunks;
}
function orderedBlockFeature(numbers) {
  const pieces = [];
  for (const chunk of splitIntoFour(numbers)) {
    const bins = Array(16).fill(0.5);
    for (const value of chunk) {
      const index = Math.min(15, Math.floor((value - 1) / 355 * 16));
      bins[index] += 1;
    }
    const total = bins.reduce((sum, value) => sum + value, 0);
    pieces.push(...bins.map((value) => Math.sqrt(value / total)));
  }
  const lastDigits = Array(10).fill(0.5);
  numbers.forEach((value) => {
    lastDigits[value % 10] += 1;
  });
  const lastTotal = lastDigits.reduce((sum, value) => sum + value, 0);
  pieces.push(...lastDigits.map((value) => Math.sqrt(value / lastTotal)));
  return pieces;
}

// src/engines/dubias/positional.ts
var POSITIONAL_WEIGHTS = [0.6, 0.15, 0.125, 0.125];
var CENTRES = Array.from({ length: 24 }, (_, i) => 1 + i * 354 / 23);
var LAGS = [1, 2, 3, 5, 8, 13, 21, 34];
var mean = (values) => values.reduce((sum, x) => sum + x, 0) / values.length;
var fraction = (length, test) => {
  let hits = 0;
  for (let i = 0; i < length; i++) if (test(i)) hits++;
  return hits / length;
};
function positionKernel(x) {
  const n = x.length, out = Array(34 * 3).fill(0);
  x.forEach((value, position) => {
    const t = (position + 0.5) * 2 / n - 1, basis = [t, 0.5 * (3 * t * t - 1), 0.5 * (5 * t ** 3 - 3 * t)];
    const features = [
      ...CENTRES.map((centre) => Math.exp(-0.5 * ((value - centre) / 20) ** 2)),
      ...Array.from({ length: 10 }, (_, digit) => digit === value % 10 ? 1 : 0)
    ];
    features.forEach((weight, k) => basis.forEach((b, j) => {
      out[k * 3 + j] += weight * b / n;
    }));
  });
  return out;
}
function centredTransitions(symbols, bins) {
  const joint = Array(bins * bins).fill(0.5), total = symbols.length - 1 + 0.5 * bins * bins;
  for (let i = 1; i < symbols.length; i++) joint[symbols[i - 1] * bins + symbols[i]] += 1;
  for (let i = 0; i < joint.length; i++) joint[i] /= total;
  const rows = Array.from({ length: bins }, (_, a) => joint.slice(a * bins, a * bins + bins).reduce((s, v) => s + v, 0));
  const columns = Array.from({ length: bins }, (_, b) => rows.reduce((s, _2, a) => s + joint[a * bins + b], 0));
  return joint.map((value, i) => value - rows[Math.floor(i / bins)] * columns[i % bins]);
}
function sequenceFeatures(x) {
  const n = x.length, m = mean(x), sd = Math.max(Math.sqrt(mean(x.map((v) => (v - m) ** 2))), 1);
  const s = x.map((v) => (v - m) / sd), out = [];
  for (const lag of LAGS) {
    const count = n - lag, d = Array.from({ length: count }, (_, i) => x[i + lag] - x[i]);
    out.push(
      mean(d.map((_, i) => s[i + lag] * s[i])),
      mean(d.map(Math.abs)) / 355,
      fraction(count, (i) => d[i] > 0),
      fraction(count, (i) => d[i] === 0),
      fraction(count, (i) => Math.abs(d[i]) <= 5),
      fraction(count, (i) => Math.abs(d[i]) <= 20)
    );
  }
  out.push(...centredTransitions(x.map((v) => Math.min(7, Math.floor((v - 1) * 8 / 355))), 8));
  out.push(...centredTransitions(x.map((v) => v % 10), 10));
  const difference = Array.from({ length: n - 1 }, (_, i) => x[i + 1] - x[i]);
  const zStep = Array.from({ length: n - 1 }, (_, i) => Math.abs(s[i + 1] - s[i]));
  out.push(
    fraction(n - 2, (i) => Math.sign(difference[i + 1]) === Math.sign(difference[i])),
    fraction(n - 2, (i) => difference[i + 1] === difference[i]),
    fraction(n - 1, (i) => x[i] % 10 === x[i + 1] % 10),
    fraction(n - 1, (i) => zStep[i] > 1),
    fraction(n - 1, (i) => zStep[i] > 2)
  );
  const buckets = x.map((v) => Math.min(15, Math.floor((v - 1) * 16 / 355)));
  for (const width of [4, 8, 16]) {
    let sum = 0;
    for (let i = 0; i + width <= n; i++) sum += new Set(buckets.slice(i, i + width)).size / width;
    out.push(sum / (n - width + 1));
  }
  return out;
}
function positionalFeatures(numbers) {
  return [hellingerFeature(countNumbers(numbers)), orderedBlockFeature(numbers), positionKernel(numbers), sequenceFeatures(numbers)];
}
function positionalDecision(numbers, head) {
  const parts = positionalFeatures(numbers);
  const x = parts.flatMap((block, j) => {
    const p = head.params[j], scaled = block.map((v, i) => (v - p.mean[i]) / p.scale[i]);
    const length = Math.max(Math.sqrt(scaled.reduce((sum, v) => sum + v * v, 0)), 1e-12);
    return scaled.map((v) => v / length * Math.sqrt(POSITIONAL_WEIGHTS[j]));
  });
  return head.weights.map((row, k) => row.reduce((sum, w, i) => sum + w * x[i], head.bias[k]));
}

// src/engines/dubias/shared-detector.ts
var dot = (a, b) => a.reduce((sum, x, i) => sum + x * b[i], 0);
var mean2 = (a) => a.reduce((sum, x) => sum + x, 0) / a.length;
var norm = (a) => {
  const n = Math.max(Math.sqrt(dot(a, a)), 1e-12);
  return a.map((x) => x / n);
};
var z = (a) => {
  const m = mean2(a), s = Math.max(Math.sqrt(mean2(a.map((x) => (x - m) ** 2))), 1e-12);
  return a.map((x) => (x - m) / s);
};
var columnMean = (a) => a[0].map((_, i) => mean2(a.map((r) => r[i])));
var median = (a) => {
  const v = [...a].sort((x, y) => x - y), i = Math.floor(v.length / 2);
  return v.length % 2 ? v[i] : (v[i - 1] + v[i]) / 2;
};
var blocks = (n) => [hellingerFeature(countNumbers(n)), orderedBlockFeature(n)];
var transform = (b, p) => b.flatMap((v, j) => norm(v.map((x, i) => (x - p[j].mean[i]) / p[j].scale[i])).map((x) => x * Math.sqrt(j === 0 ? 0.75 : 0.25)));
var centered = (v, p) => v.map((x, i) => (x - p.feature_mean[i]) / p.feature_scale[i]);
var subtract = (v, b) => {
  const coefficients = b.map((row) => dot(v, row));
  return v.map((x, i) => x - b.reduce((sum, row, j) => sum + coefficients[j] * row[i], 0));
};
var referenceNorms = /* @__PURE__ */ new WeakMap();
function nearest(x, references) {
  let norms = referenceNorms.get(references);
  if (!norms) {
    norms = references.map((r) => dot(r, r));
    referenceNorms.set(references, norms);
  }
  const xx = dot(x, x);
  return mean2(references.map((r, i) => Math.max(0, xx + norms[i] - 2 * dot(x, r))).sort((a, b) => a - b).slice(0, 7));
}
function baseline(b, bank) {
  const h = bank.hellinger, o = bank.ordered_blocks;
  const hUnit = norm(subtract(centered(b[0], h), h.nuisance_basis));
  const marginal = h.centroids.map((row) => dot(hUnit, row));
  const oCentered = centered(b[1], o), raw = norm(oCentered), projected = norm(subtract(oCentered, o.nuisance_basis));
  const templates = o.centroids.map((_, i) => Math.max(...o.environment_centroids.map((rows) => dot(raw, rows[i]))));
  const nuisance = o.centroids.map((row) => dot(projected, row));
  const tz = z(templates), nz = z(nuisance), ordered = z(tz.map((v, i) => 0.5 * v + 0.5 * nz[i])), mz = z(marginal);
  return mz.map((v, i) => 0.5 * v + 0.5 * ordered[i]);
}
function supportsSharedDetector(bank, artifact) {
  return artifact.schema === "shared-detector-v2" && bank.built_at === artifact.bank_built_at && bank.models.length === artifact.model_ids.length && bank.models.every((m, i) => m.id === artifact.model_ids[i] && m.response_count === artifact.response_counts[i]);
}
function calibrateRanking(ranking, artifact) {
  const head = artifact.calibration, binding = head?.binding;
  if (!head || !binding || head.schema !== "shared-confidence-v2" || head.method !== "ranking-temperature" || !Number.isFinite(head.tau) || head.tau < 1e-3 || head.tau > 1e3 || binding.base_sha256 !== artifact.base_sha256 || binding.reference_sha256 !== artifact.source_reference_sha256 || binding.model_ids.length !== ranking.length || ranking.length !== artifact.model_ids.length || !ranking.every(Number.isFinite) || !binding.model_ids.every((id, i) => id === artifact.model_ids[i])) return null;
  const logits = ranking.map((score) => head.tau * score);
  const maximum = Math.max(...logits), weights = logits.map((value) => Math.exp(value - maximum)), sum = weights.reduce((a, b) => a + b, 0);
  return weights.map((value) => value / sum);
}
function rankSharedNumbers(numbers, artifact) {
  const a = artifact.ranker, full = numbers.map(blocks);
  const ax = full.map((b) => transform(b, a.full_params));
  const lda = numbers.map((n) => {
    const x = transform(blocks(n.slice(0, 128)), a.head_params);
    return z(a.lda_weights.map((row, i) => dot(row, x) + a.lda_bias[i]));
  });
  const l = z(columnMean(lda)), near = z(a.references.map((ref) => median(ax.map((x) => -nearest(x, ref)))));
  const base = z(columnMean(full.map((b) => baseline(b, a.bank))));
  const frequency = z(l.map((x, i) => 0.5 * x + 0.25 * near[i] + 0.25 * base[i]));
  const positional = z(columnMean(numbers.map((n) => z(positionalDecision(n, a.positional)))));
  const ranking = frequency.map((x, i) => a.blend.frequency * x + a.blend.positional * positional[i]);
  if (!ranking.every(Number.isFinite)) throw new Error("\u6392\u540D\u8BA1\u7B97\u4EA7\u751F\u65E0\u6548\u6570\u503C\uFF0C\u8BF7\u5237\u65B0\u540E\u91CD\u8BD5");
  return ranking;
}
var SEQUENCE_LIMITS = { autocorrelation: -0.23, small_step_share: 0.05, nearby_pair_share: 0.07 };
function nearbyPairShare(numbers) {
  let close = 0, pairs = 0;
  for (let lag = 1; lag <= 3; lag++) {
    for (let i = lag; i < numbers.length; i++) {
      if (Math.abs(numbers[i] - numbers[i - lag]) <= 20) close++;
      pairs++;
    }
  }
  return close / pairs;
}
function sequenceShape(numbers) {
  const shapes = numbers.map((n) => {
    const m = mean2(n), variance = mean2(n.map((x) => (x - m) ** 2)), steps = n.slice(1).map((x, i) => x - n[i]);
    return {
      autocorrelation: variance ? mean2(steps.map((_, i) => (n[i + 1] - m) * (n[i] - m))) / variance : 1,
      small_step_share: mean2(steps.map((d) => Math.abs(d) <= 20 ? 1 : 0))
    };
  });
  const autocorrelation = median(shapes.map((s) => s.autocorrelation)), small_step_share = median(shapes.map((s) => s.small_step_share));
  return {
    autocorrelation,
    small_step_share,
    model_like: autocorrelation <= SEQUENCE_LIMITS.autocorrelation || small_step_share <= SEQUENCE_LIMITS.small_step_share || median(numbers.map(nearbyPairShare)) <= SEQUENCE_LIMITS.nearby_pair_share
  };
}
function analyzeSharedOutputs(outputs, bank, artifact, options = {}) {
  if (!supportsSharedDetector(bank, artifact))
    throw new Error("The reference bank does not match the detector. Run fpd retrain --data-dir DIR for this bank.");
  const parsed = outputs.map((o) => parseNumbers(o.text));
  const diagnostics = outputs.map((o, index) => {
    const minimum = Math.max(80, Math.ceil((o.expected_count || 0) * 0.55));
    const raw = Array.from(o.text.matchAll(/-?\d+/g), (m) => Number(m[0]));
    return {
      index,
      parsed_numbers: parsed[index].length,
      minimum_numbers: minimum,
      accepted: parsed[index].length >= minimum,
      raw_out_of_range_count: raw.filter((n) => n < 1 || n > 355).length
    };
  });
  const used = diagnostics.filter((d) => d.accepted).length;
  const scored = parsed.map((numbers, i) => requestedNumbers(numbers, outputs[i].expected_count));
  const accepted = scored.filter((_, i) => diagnostics[i].accepted);
  const sequence = used ? sequenceShape(accepted) : null;
  const common = {
    probability: null,
    probability_status: "unavailable",
    used_outputs: used,
    diagnostics,
    sequence,
    method: "shared-detector-v2",
    model_version: { base_sha256: artifact.base_sha256 }
  };
  const notModel = {
    ...common,
    prediction: "",
    prediction_name: "\u4E0D\u50CF\u8BED\u8A00\u6A21\u578B\u56DE\u7B54",
    family_prediction_name: "",
    results: [],
    decision: "not_model",
    evidence: {
      insufficient: true,
      label: "\u4E0D\u50CF\u8BED\u8A00\u6A21\u578B\u56DE\u7B54",
      reason: "\u76F8\u90BB\u6570\u5B57\u7684\u53D8\u5316\u65B9\u5F0F\u4E0E\u53C2\u8003\u5E93\u4E2D\u7684\u8BED\u8A00\u6A21\u578B\u56DE\u7B54\u4E0D\u540C\uFF0C\u5E38\u89C1\u4E8E\u7A0B\u5E8F\u751F\u6210\u3001\u6392\u5E8F\u6216\u6253\u4E71\u987A\u5E8F\u7684\u6570\u5B57\u3002\u672A\u751F\u6210\u6392\u540D\u3002",
      threshold: null,
      method: "sequence-shape"
    }
  };
  if (options.allowPartial && used > 0 && used < 3 && outputs.length <= 3) {
    if (!sequence.model_like) return notModel;
    const ranking2 = rankSharedNumbers(accepted, artifact);
    const order2 = artifact.model_ids.map((_, i) => i).sort((i, j) => ranking2[j] - ranking2[i]);
    const results2 = order2.map((i) => ({
      model: artifact.model_ids[i],
      display_name: bank.models[i].display_name,
      family: bank.models[i].family,
      family_name: bank.models[i].family_name,
      score: ranking2[i],
      probability: null
    }));
    const first2 = order2[0];
    return {
      ...common,
      method: "shared-ranker-partial-v1",
      decision: "partial",
      prediction: results2[0].model,
      prediction_name: results2[0].display_name,
      family_prediction: bank.models[first2].family,
      family_prediction_name: bank.models[first2].family_name,
      results: results2,
      ranking_score: ranking2[first2],
      calibration: null,
      evidence: {
        insufficient: true,
        label: "\u90E8\u5206\u6837\u672C\u6392\u540D",
        reason: `\u4F7F\u7528 ${used}/3 \u6761\u6709\u6548\u56DE\u7B54\u751F\u6210\u6392\u540D\u3002\u8865\u9F50\u4E09\u6761\u6709\u6548\u56DE\u7B54\u540E\u624D\u80FD\u8BA1\u7B97\u7F6E\u4FE1\u5EA6\u3002`,
        threshold: null,
        method: "partial-sample-ranking"
      }
    };
  }
  if (outputs.length !== 3 || used !== 3) return {
    ...common,
    prediction: "",
    prediction_name: "\u6682\u4E0D\u53EF\u8BC4\u5206",
    family_prediction_name: "",
    results: [],
    decision: "unscorable",
    evidence: {
      insufficient: true,
      label: "\u9700\u8981\u4E09\u6761\u5B8C\u6574\u56DE\u7B54",
      reason: `\u5F53\u524D\u6709 ${used}/${outputs.length} \u6761\u6709\u6548\u56DE\u7B54\u3002\u8BF7\u8865\u9F50\u539F\u6765\u7684\u4E09\u6761\u56DE\u7B54\u540E\u91CD\u65B0\u68C0\u6D4B\u3002`,
      threshold: null,
      method: "complete-three-answers"
    }
  };
  if (!sequence.model_like) return notModel;
  const ranking = rankSharedNumbers(scored, artifact);
  const probabilities = calibrateRanking(ranking, artifact);
  const order = artifact.model_ids.map((_, i) => i).sort((i, j) => ranking[j] - ranking[i]);
  const results = order.map((i) => ({
    model: artifact.model_ids[i],
    display_name: bank.models[i].display_name,
    family: bank.models[i].family,
    family_name: bank.models[i].family_name,
    score: ranking[i],
    probability: probabilities?.[i] ?? null
  }));
  const first = order[0];
  return {
    ...common,
    prediction: results[0].model,
    prediction_name: results[0].display_name,
    family_prediction: bank.models[first].family,
    family_prediction_name: bank.models[first].family_name,
    results,
    ranking_score: ranking[first],
    probability: results[0].probability,
    probability_status: probabilities ? "reference_calibrated" : "unavailable",
    probability_scope: probabilities ? "reference-closed-set" : null,
    calibration: probabilities ? {
      method: artifact.calibration.method,
      run: artifact.calibration.calibration_run,
      tau: artifact.calibration.tau,
      sha256: artifact.calibration_sha256 ?? null
    } : null,
    evidence: {
      insufficient: true,
      label: probabilities ? "\u5E93\u5185\u6821\u51C6\u6392\u540D" : "\u672A\u6821\u51C6\u6392\u540D",
      reason: probabilities ? "\u7F6E\u4FE1\u5EA6\u662F\u53C2\u8003\u5E93\u5185\u7684\u95ED\u96C6\u76F8\u5BF9\u6982\u7387\uFF0C\u4E0D\u5305\u542B\u5E93\u5916\u6A21\u578B\u3002" : "\u6821\u51C6\u53C2\u6570\u4E0E\u5F53\u524D\u68C0\u6D4B\u5668\u4E0D\u5339\u914D\uFF0C\u7F6E\u4FE1\u5EA6\u4E0D\u53EF\u7528\u3002\u5019\u9009\u987A\u5E8F\u7531\u6392\u540D\u5206\u6570\u51B3\u5B9A\u3002",
      threshold: null,
      method: probabilities ? "reference-calibrated-ranking" : "uncalibrated-ranking"
    }
  };
}

// src/engines/dubias/tokenizer-bank.ts
function assertTokenizerBank(value) {
  const bank = value;
  if (bank?.schema !== "tokenizer-bank-v1") throw new Error("The tokenizer bank schema must be tokenizer-bank-v1.");
  if (!Array.isArray(bank.probes) || !bank.probes.length || !Array.isArray(bank.classes) || bank.classes.length < 2) {
    throw new Error("The tokenizer bank needs a nonempty probes array and a classes array with two or more classes.");
  }
  if (typeof bank.wrapper?.prefix !== "string" || typeof bank.wrapper?.suffix !== "string") {
    throw new Error("The tokenizer bank needs wrapper.prefix and wrapper.suffix strings.");
  }
  const ids = /* @__PURE__ */ new Set();
  for (const item of bank.classes) {
    if (ids.has(item.id)) throw new Error(`Tokenizer class ${item.id} occurs more than one time in the tokenizer bank.`);
    ids.add(item.id);
    if (item.counts.length !== bank.probes.length || !item.counts.every(Number.isSafeInteger)) {
      throw new Error(`Tokenizer class ${item.id} needs one integer count for each probe text.`);
    }
  }
  if (!Array.isArray(bank.api_models)) throw new Error("The tokenizer bank needs an api_models array.");
  for (const model of bank.api_models) {
    if (model.class !== null && !ids.has(model.class)) throw new Error(`API model pattern ${model.pattern} points to class ${model.class}, which is not in the tokenizer bank.`);
  }
  const patterns = [...bank.api_models.map((model) => model.pattern), ...bank.classes.flatMap((item) => Array.isArray(item.aliases) ? item.aliases : [null])];
  for (const pattern of patterns) {
    if (typeof pattern !== "string") throw new Error("Each tokenizer class needs an aliases array.");
    try {
      new RegExp(pattern, "i");
    } catch (error) {
      throw new Error(`Pattern ${pattern} in the tokenizer bank is not a valid regular expression: ${error.message}`);
    }
  }
}
var wrapProbe = (bank, text) => bank.wrapper.prefix + text + bank.wrapper.suffix;

// src/engines/fingerprint-bank.ts
var DEFAULT_BANK_SOURCES = [
  "https://lm.ikale.io/data/",
  "https://cdn.jsdmirror.com/npm/lmfpd-data@latest/"
];
var DATA_SCHEMA = "lmfpd-data-v1";
var DETECTOR_SCHEMA = "shared-detector-v2";
var DETECTOR_KEY = "shared_detector.bin";
var MAX_COMPRESSED_BYTES = 32 * 1024 * 1024;
var MAX_DECOMPRESSED_BYTES = 128 * 1024 * 1024;
var MAX_ZSTD_FRAMES = 4096;
var ZSTD_MAGIC = 4247762216;
var ZSTD_SKIPPABLE_MASK = 4294967280;
var ZSTD_SKIPPABLE_MAGIC = 407710288;
function precheckZstdBuffer(bytes) {
  if (bytes.byteLength === 0) throw new Error("Empty Zstd payload.");
  if (bytes.byteLength > MAX_COMPRESSED_BYTES) {
    throw new Error(`Compressed payload (${bytes.byteLength} bytes) exceeds 32 MiB safety limit.`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;
  let frames = 0;
  let declaredTotalBytes = 0;
  while (offset < bytes.byteLength) {
    if (offset + 4 > bytes.byteLength) {
      throw new Error("Truncated trailing Zstd frame header.");
    }
    const magic = view.getUint32(offset, true);
    if ((magic & ZSTD_SKIPPABLE_MASK) === ZSTD_SKIPPABLE_MAGIC) {
      if (offset + 8 > bytes.byteLength) throw new Error("Truncated Zstd skippable frame.");
      const skipSize = view.getUint32(offset + 4, true);
      if (offset + 8 + skipSize > bytes.byteLength) {
        throw new Error("Truncated Zstd skippable frame payload.");
      }
      offset += 8 + skipSize;
      frames++;
      if (frames > MAX_ZSTD_FRAMES) throw new Error("Too many Zstd frames.");
      continue;
    }
    if (magic !== ZSTD_MAGIC) {
      throw new Error("Invalid Zstd magic header.");
    }
    frames++;
    if (frames > MAX_ZSTD_FRAMES) throw new Error("Zstd frame count exceeds 4096 limit.");
    if (offset + 5 > bytes.byteLength) throw new Error("Truncated Zstd frame header.");
    const fhd = bytes[offset + 4];
    const fcsFlag = fhd >>> 6 & 3;
    const singleSegment = Boolean(fhd >>> 5 & 1);
    const hasChecksum = Boolean(fhd >>> 2 & 1);
    const dictIdFlag = fhd & 3;
    let pos = offset + 5;
    if (!singleSegment) {
      if (pos >= bytes.byteLength) throw new Error("Truncated Zstd window descriptor.");
      const wd = bytes[pos++];
      const exponent = wd >>> 3;
      const mantissa = wd & 7;
      const windowBase = 2 ** (10 + exponent);
      const windowSize = windowBase + windowBase / 8 * mantissa;
      if (!Number.isFinite(windowSize) || windowSize > MAX_DECOMPRESSED_BYTES) {
        throw new Error(`Zstd window size (${windowSize}) exceeds 128 MiB limit.`);
      }
    }
    const dictBytes = dictIdFlag === 0 ? 0 : dictIdFlag === 1 ? 1 : dictIdFlag === 2 ? 2 : 4;
    pos += dictBytes;
    let fcsSize = 0;
    if (fcsFlag === 0) fcsSize = singleSegment ? 1 : 0;
    else if (fcsFlag === 1) fcsSize = 2;
    else if (fcsFlag === 2) fcsSize = 4;
    else fcsSize = 8;
    if (fcsSize === 0) {
      throw new Error("Zstd frame omits Frame_Content_Size (unbounded streaming frame rejected).");
    }
    if (pos + fcsSize > bytes.byteLength) throw new Error("Truncated Zstd frame content size.");
    let frameContentSize = 0;
    if (fcsSize === 1) {
      frameContentSize = bytes[pos];
    } else if (fcsSize === 2) {
      frameContentSize = view.getUint16(pos, true) + 256;
    } else if (fcsSize === 4) {
      frameContentSize = view.getUint32(pos, true);
    } else if (fcsSize === 8) {
      const lo = view.getUint32(pos, true);
      const hi = view.getUint32(pos + 4, true);
      if (hi > 0 || lo > MAX_DECOMPRESSED_BYTES) {
        throw new Error("Declared Zstd 64-bit content size exceeds 128 MiB limit.");
      }
      frameContentSize = lo;
    }
    pos += fcsSize;
    declaredTotalBytes += frameContentSize;
    if (declaredTotalBytes > MAX_DECOMPRESSED_BYTES) {
      throw new Error(`Declared Zstd decompressed size (${declaredTotalBytes}) exceeds 128 MiB limit.`);
    }
    let blockCount = 0;
    for (; ; ) {
      if (pos + 3 > bytes.byteLength) throw new Error("Truncated Zstd block header.");
      const bh = bytes[pos] | bytes[pos + 1] << 8 | bytes[pos + 2] << 16;
      pos += 3;
      const lastBlock = (bh & 1) === 1;
      const blockType = bh >>> 1 & 3;
      const blockSize = bh >>> 3;
      blockCount++;
      if (blockCount > 65536) throw new Error("Zstd block count exceeds safety limit.");
      if (blockType === 3) throw new Error("Reserved Zstd block type encountered.");
      if (blockType === 1) {
        if (blockSize > MAX_DECOMPRESSED_BYTES) throw new Error("Zstd RLE block exceeds 128 MiB limit.");
        if (pos + 1 > bytes.byteLength) throw new Error("Truncated Zstd RLE block.");
        pos += 1;
      } else {
        if (pos + blockSize > bytes.byteLength) throw new Error("Truncated Zstd block payload.");
        pos += blockSize;
      }
      if (lastBlock) break;
    }
    if (hasChecksum) {
      if (pos + 4 > bytes.byteLength) throw new Error("Truncated Zstd content checksum.");
      pos += 4;
    }
    offset = pos;
  }
  if (frames === 0) throw new Error("No valid Zstd frames found.");
  return { frames, declaredTotalBytes };
}
function safeDecompressZstd(bytes) {
  precheckZstdBuffer(bytes);
  const out = decompress(bytes);
  if (out.byteLength > MAX_DECOMPRESSED_BYTES) {
    throw new Error(`Decompressed Zstd size (${out.byteLength}) exceeds 128 MiB limit.`);
  }
  return out;
}
function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}
function encodeSnapshotBundle(bundleBytes, detectorBytes) {
  const headerLen = new Uint8Array(4);
  new DataView(headerLen.buffer).setUint32(0, bundleBytes.byteLength, true);
  const out = new Uint8Array(4 + bundleBytes.byteLength + detectorBytes.byteLength);
  out.set(headerLen, 0);
  out.set(bundleBytes, 4);
  out.set(detectorBytes, 4 + bundleBytes.byteLength);
  return out;
}
function decodeSnapshotBundle(bytes) {
  if (bytes.byteLength < 8) throw new Error("Corrupted snapshot file.");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const len = view.getUint32(0, true);
  if (4 + len >= bytes.byteLength) throw new Error("Invalid snapshot header length.");
  const bank = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + len)));
  const detectorBytes = bytes.subarray(4 + len);
  const detector = decodeDetector(detectorBytes);
  if (!supportsSharedDetector(bank, detector)) {
    throw new Error("Reference bank metadata does not match decoded detector.");
  }
  return { bank, detector, detectorBytes };
}
async function writeBytesAtomic(filePath, data2) {
  await mkdir3(dirname(filePath), { recursive: true, mode: 448 });
  const staging = `${filePath}.tmp-${randomBytes3(8).toString("hex")}`;
  const fh = await open3(staging, "wx", 384);
  try {
    await fh.writeFile(data2);
    await fh.sync();
  } finally {
    await fh.close();
  }
  await rename3(staging, filePath);
}
var FingerprintBankManager = class {
  bankDir;
  sources;
  localDir;
  cachedTokenizerBank = null;
  lastRefreshAttemptAt = 0;
  constructor(dataDir, bankSource) {
    this.bankDir = join4(dataDir, "fingerprint-banks");
    if (bankSource && !/^https?:\/\//i.test(bankSource)) {
      this.localDir = resolve2(bankSource);
      this.sources = [];
    } else if (bankSource) {
      const normalized = bankSource.endsWith("/") ? bankSource : `${bankSource}/`;
      this.localDir = null;
      this.sources = [normalized, ...DEFAULT_BANK_SOURCES];
    } else {
      this.localDir = null;
      this.sources = [...DEFAULT_BANK_SOURCES];
    }
  }
  async listSnapshots() {
    try {
      const files = await readdir(this.bankDir);
      const metas = [];
      for (const f of files) {
        if (!f.endsWith(".meta.json")) continue;
        try {
          const raw = await readFile3(join4(this.bankDir, f), "utf8");
          metas.push(JSON.parse(raw));
        } catch {
        }
      }
      return metas.sort((a, b) => b.builtAt.localeCompare(a.builtAt));
    } catch {
      return [];
    }
  }
  async getCurrentMeta() {
    try {
      const raw = await readFile3(join4(this.bankDir, "current.json"), "utf8");
      return JSON.parse(raw);
    } catch {
      const all = await this.listSnapshots();
      return all[0] || null;
    }
  }
  async loadSnapshot(sha256) {
    if (sha256) {
      const clean = sha256.toLowerCase().replace(/[^a-f0-9]/g, "");
      const binPath = join4(this.bankDir, `${clean}.bin`);
      const metaPath = join4(this.bankDir, `${clean}.meta.json`);
      const [bytes, metaRaw] = await Promise.all([readFile3(binPath), readFile3(metaPath, "utf8")]);
      const decoded = decodeSnapshotBundle(bytes);
      const actualHash = sha256Hex(decoded.detectorBytes);
      if (actualHash !== clean) {
        throw new Error(`Snapshot SHA-256 mismatch: expected ${clean}, got ${actualHash}`);
      }
      return {
        meta: JSON.parse(metaRaw),
        bank: decoded.bank,
        detector: decoded.detector
      };
    }
    if (this.localDir) {
      const [bankRaw, detBytes] = await Promise.all([
        readFile3(join4(this.localDir, "unified_bank.json"), "utf8"),
        readFile3(join4(this.localDir, DETECTOR_KEY))
      ]);
      const bank = JSON.parse(bankRaw);
      const detector = decodeDetector(detBytes);
      if (!supportsSharedDetector(bank, detector)) {
        throw new Error("Local bank does not match shared_detector.bin.");
      }
      const hash = sha256Hex(detBytes);
      const meta = {
        sha256: hash,
        builtAt: bank.built_at,
        modelCount: bank.models.length,
        downloadedAt: (/* @__PURE__ */ new Date()).toISOString(),
        source: this.localDir
      };
      return { meta, bank, detector };
    }
    const current = await this.getCurrentMeta();
    if (current) {
      const ageMs = Date.now() - Date.parse(current.downloadedAt);
      if (ageMs > 12 * 36e5 && Date.now() - this.lastRefreshAttemptAt > 5 * 6e4) {
        this.refreshFromRemote().catch(() => {
        });
      }
      return this.loadSnapshot(current.sha256);
    }
    return this.refreshFromRemote();
  }
  async refreshFromRemote() {
    this.lastRefreshAttemptAt = Date.now();
    await mkdir3(this.bankDir, { recursive: true, mode: 448 });
    const current = await this.getCurrentMeta();
    const failures = [];
    for (const source of this.sources) {
      try {
        const bundleRes = await fetch(`${source}bundle.json`, { signal: AbortSignal.timeout(15e3) });
        if (!bundleRes.ok) throw new Error(`bundle.json HTTP ${bundleRes.status}`);
        const bundleBytes = new Uint8Array(await bundleRes.arrayBuffer());
        const bundle = JSON.parse(new TextDecoder().decode(bundleBytes));
        if (bundle.schema !== DATA_SCHEMA || bundle.detector_schema !== DETECTOR_SCHEMA) {
          throw new Error(`Unsupported schema ${bundle.schema}/${bundle.detector_schema}`);
        }
        const entry = bundle.files?.[DETECTOR_KEY];
        if (!entry || !Array.isArray(entry.parts) || typeof entry.sha256 !== "string") {
          throw new Error("Missing shared_detector.bin manifest entry.");
        }
        if (current && bundle.built_at && current.builtAt && bundle.built_at < current.builtAt) {
          throw new Error(`Mirror ${source} is older (${bundle.built_at}) than cached (${current.builtAt}).`);
        }
        const expectedSha = entry.sha256.toLowerCase();
        if (current && current.sha256 === expectedSha) {
          const updatedMeta = { ...current, downloadedAt: (/* @__PURE__ */ new Date()).toISOString() };
          await writeBytesAtomic(join4(this.bankDir, "current.json"), JSON.stringify(updatedMeta, null, 2));
          return this.loadSnapshot(expectedSha);
        }
        const partChunks = [];
        let compressedTotal = 0;
        for (const part of entry.parts) {
          if (part.includes("..") || part.includes("/")) throw new Error(`Invalid chunk name: ${part}`);
          const partRes = await fetch(`${source}chunks/${part}`, { signal: AbortSignal.timeout(12e4) });
          if (!partRes.ok) throw new Error(`chunk ${part} HTTP ${partRes.status}`);
          const chunk = new Uint8Array(await partRes.arrayBuffer());
          compressedTotal += chunk.byteLength;
          if (compressedTotal > MAX_COMPRESSED_BYTES) {
            throw new Error("Combined compressed reference bank exceeds 32 MiB limit.");
          }
          partChunks.push(chunk);
        }
        const mergedCompressed = new Uint8Array(compressedTotal);
        let offset = 0;
        for (const c of partChunks) {
          mergedCompressed.set(c, offset);
          offset += c.byteLength;
        }
        const detectorBytes = safeDecompressZstd(mergedCompressed);
        const actualSha = sha256Hex(detectorBytes);
        if (actualSha !== expectedSha) {
          throw new Error(`SHA-256 verification failed: expected ${expectedSha}, got ${actualSha}`);
        }
        const detector = decodeDetector(detectorBytes);
        if (!supportsSharedDetector(bundle, detector)) {
          throw new Error("Downloaded bank does not match decoded shared_detector.bin.");
        }
        const meta = {
          sha256: actualSha,
          builtAt: bundle.built_at,
          modelCount: bundle.models.length,
          downloadedAt: (/* @__PURE__ */ new Date()).toISOString(),
          source
        };
        await writeBytesAtomic(
          join4(this.bankDir, `${actualSha}.bin`),
          encodeSnapshotBundle(bundleBytes, detectorBytes)
        );
        await writeBytesAtomic(join4(this.bankDir, `${actualSha}.meta.json`), JSON.stringify(meta, null, 2));
        await writeBytesAtomic(join4(this.bankDir, "current.json"), JSON.stringify(meta, null, 2));
        return { meta, bank: bundle, detector };
      } catch (err2) {
        failures.push(`${source}: ${err2.message}`);
      }
    }
    if (current) {
      return this.loadSnapshot(current.sha256);
    }
    throw new Error(`\u65E0\u6CD5\u4E0B\u8F7D Dubias \u6307\u7EB9\u53C2\u8003\u5E93\uFF1A${failures.join(" | ")}`);
  }
  async deleteSnapshot(sha256) {
    const clean = sha256.toLowerCase().replace(/[^a-f0-9]/g, "");
    await rm3(join4(this.bankDir, `${clean}.bin`), { force: true }).catch(() => {
    });
    await rm3(join4(this.bankDir, `${clean}.meta.json`), { force: true }).catch(() => {
    });
  }
  /**
   * Loads bundled offline Dubias tokenizer_bank.json (72 probes, 62 classes, MIT).
   */
  async loadTokenizerBank() {
    if (this.cachedTokenizerBank) return this.cachedTokenizerBank;
    const here = dirname(fileURLToPath(import.meta.url));
    const candidates = [
      join4(process.cwd(), "data", "tokenizer_bank.json"),
      resolve2(here, "..", "..", "data", "tokenizer_bank.json"),
      resolve2(here, "..", "data", "tokenizer_bank.json")
    ];
    for (const p of candidates) {
      if (existsSync2(p)) {
        const raw = await readFile3(p, "utf8");
        const parsed = JSON.parse(raw);
        assertTokenizerBank(parsed);
        this.cachedTokenizerBank = parsed;
        return parsed;
      }
    }
    throw new Error("Missing bundled data/tokenizer_bank.json");
  }
};

// src/engines/pelican.ts
import { randomBytes as randomBytes4, randomInt } from "node:crypto";

// src/magpie/gateway.ts
import { randomUUID } from "node:crypto";
var DEFAULT_SINGLE_MODEL_CHAR_BUDGET = 1e6;
var DEFAULT_ROUND_CHAR_BUDGET = 6e6;
var USER_AGENT = "magpie-model-lab-pro/0.2.3";
function isRestrictedTemperatureModel(model) {
  const low = String(model || "").toLowerCase();
  return /\bo[134](?:-|$)/.test(low) || /\bgpt-5\b|\bgpt-5[.-]/.test(low) || low.includes("codex");
}
function estimateCostUsd(promptTokens, completionTokens, pricing) {
  if (!pricing) return null;
  const cost = promptTokens / 1e6 * pricing.inputPer1M + completionTokens / 1e6 * pricing.outputPer1M;
  return Math.round(cost * 1e6) / 1e6;
}
function classifyGatewayError(status, err2, secret) {
  const redact = (msg) => secret ? msg.replaceAll(secret, "[REDACTED]") : msg;
  if (status === 401 || status === 403) return "\u7F51\u5173\u9274\u6743\u5931\u8D25\uFF08HTTP 401/403\uFF09\uFF0C\u8BF7\u68C0\u67E5 Magpie \u7F51\u5173\u5BC6\u94A5\u6216\u53D7\u9650 Key \u6743\u9650\u3002";
  if (status === 404) return "\u76EE\u6807\u6A21\u578B\u6216\u534F\u8BAE\u7AEF\u70B9\u4E0D\u5B58\u5728\uFF08HTTP 404\uFF09\uFF0C\u8BF7\u786E\u8BA4\u6A21\u578B ID \u4E0E\u534F\u8BAE\u7C7B\u578B\uFF08chat / responses\uFF09\u3002";
  if (status === 429) return "\u4E0A\u6E38\u89E6\u53D1\u9650\u6D41\uFF08HTTP 429\uFF09\uFF0C\u5DF2\u6309\u9632\u91CD\u590D\u6263\u8D39\u7B56\u7565\u505C\u6B62\u800C\u975E\u9759\u9ED8\u91CD\u8BD5\u3002";
  if (status >= 500 && status < 600) return `\u4E0A\u6E38\u6216 Magpie \u7F51\u5173\u8FD4\u56DE\u670D\u52A1\u7AEF\u9519\u8BEF\uFF08HTTP ${status}\uFF09\u3002`;
  if (err2 instanceof Error) {
    if (err2.name === "AbortError") return "\u8BF7\u6C42\u5DF2\u53D6\u6D88\u6216\u8D85\u65F6\u4E2D\u65AD\u3002";
    return redact(`\u7F51\u5173\u8BF7\u6C42\u5931\u8D25\uFF1A${err2.message.slice(0, 240)}`);
  }
  return `\u7F51\u5173\u8BF7\u6C42\u5931\u8D25\uFF08HTTP ${status}\uFF09\u3002`;
}
function buildRequestBody(opts, protocol, stream) {
  const allowTemp = opts.temperature !== void 0 && !isRestrictedTemperatureModel(opts.target.model);
  if (protocol === "responses") {
    const input = opts.messages.map((m) => ({
      role: m.role,
      content: typeof m.content === "string" ? m.content : m.content.map(
        (part) => part.type === "text" ? { type: "input_text", text: part.text ?? "" } : { type: "input_image", image_url: part.image_url?.url ?? "" }
      )
    }));
    const body2 = {
      model: opts.target.model,
      input,
      stream,
      store: false
    };
    if (opts.maxTokens && opts.maxTokens > 0) body2.max_output_tokens = opts.maxTokens;
    if (allowTemp) body2.temperature = opts.temperature;
    if (opts.target.reasoningEffort) body2.reasoning = { effort: opts.target.reasoningEffort };
    return body2;
  }
  const body = {
    model: opts.target.model,
    messages: opts.messages,
    stream
  };
  if (stream) {
    body.stream_options = { include_usage: true };
  }
  if (opts.maxTokens && opts.maxTokens > 0) body.max_tokens = opts.maxTokens;
  if (allowTemp) body.temperature = opts.temperature;
  if (opts.target.reasoningEffort) body.reasoning_effort = opts.target.reasoningEffort;
  return body;
}
async function verifyGatewayRoute(params) {
  const requestedProvider = params.target.provider;
  const requestedAccount = params.target.accountPin;
  const requestedModel = params.target.model;
  let observedProvider = params.headerProvider;
  let observedAccount;
  let observedModel = params.headerModel;
  let routeEndpointReachable = false;
  const authHeaders = {
    authorization: `Bearer ${params.apiKey}`,
    "user-agent": USER_AGENT
  };
  try {
    const routeRes = await loopbackFetch(
      `${params.gatewayUrl}/v1/magpie/route?session=${encodeURIComponent(params.sessionId)}`,
      { headers: authHeaders, timeoutMs: 4e3, signal: params.signal }
    );
    if (routeRes.ok) {
      routeEndpointReachable = true;
      const data2 = await routeRes.json();
      if (typeof data2.provider === "string" && data2.provider) observedProvider = data2.provider;
      if (typeof data2.account === "string" && data2.account) observedAccount = data2.account;
      if (typeof data2.account_pin === "string" && data2.account_pin) observedAccount = data2.account_pin;
      if (typeof data2.model === "string" && data2.model) observedModel = data2.model;
    }
  } catch {
  }
  if (requestedAccount && !observedAccount) {
    try {
      const traceRes = await loopbackFetch(
        `${params.gatewayUrl}/v1/magpie/trace?session=${encodeURIComponent(params.sessionId)}`,
        { headers: authHeaders, timeoutMs: 3e3, signal: params.signal }
      );
      if (traceRes.ok) {
        routeEndpointReachable = true;
        const data2 = await traceRes.json();
        if (typeof data2.provider === "string" && data2.provider) observedProvider ??= data2.provider;
        if (typeof data2.account === "string" && data2.account) observedAccount = data2.account;
        if (typeof data2.model === "string" && data2.model) observedModel ??= data2.model;
      }
    } catch {
    }
  }
  const norm2 = (s) => String(s ?? "").trim().toLowerCase();
  const providerMatches = !observedProvider || !requestedProvider || requestedProvider === "gateway" || norm2(observedProvider) === norm2(requestedProvider);
  const modelMatches = !observedModel || norm2(observedModel) === norm2(requestedModel) || norm2(observedModel).startsWith(`${norm2(requestedModel)}-`) || norm2(observedModel).endsWith(`/${norm2(requestedModel)}`);
  const accountMatches = !requestedAccount || !observedAccount || norm2(observedAccount) === norm2(requestedAccount) || norm2(observedAccount).endsWith(`/${norm2(requestedAccount.split("/").pop())}`);
  if (!providerMatches || !modelMatches || !accountMatches) {
    const reasons = [];
    if (!providerMatches) reasons.push(`provider ${observedProvider} != ${requestedProvider}`);
    if (!modelMatches) reasons.push(`model ${observedModel} != ${requestedModel}`);
    if (!accountMatches) reasons.push(`account ${observedAccount} != ${requestedAccount}`);
    return {
      status: "violation",
      sessionId: params.sessionId,
      requestedProvider,
      requestedAccount,
      requestedModel,
      observedProvider,
      observedAccount,
      observedModel,
      streamNormalized: params.streamNormalized,
      reason: reasons.join("; ")
    };
  }
  if (observedProvider || observedModel || observedAccount) {
    const fullyVerified = Boolean(
      (!requestedAccount || observedAccount) && (observedProvider || routeEndpointReachable) && observedModel
    );
    return {
      status: fullyVerified ? "verified" : "partial",
      sessionId: params.sessionId,
      requestedProvider,
      requestedAccount,
      requestedModel,
      observedProvider,
      observedAccount,
      observedModel,
      streamNormalized: params.streamNormalized,
      reason: fullyVerified ? void 0 : "\u4EC5\u83B7\u53D6\u5230\u90E8\u5206\u54CD\u5E94\u5934/\u8DEF\u7531\u8BC1\u636E"
    };
  }
  return {
    status: "unverified",
    sessionId: params.sessionId,
    requestedProvider,
    requestedAccount,
    requestedModel,
    streamNormalized: params.streamNormalized,
    reason: "\u7F51\u5173\u672A\u8FD4\u56DE\u8DEF\u7531\u54CD\u5E94\u5934\u6216 /v1/magpie/route \u8FFD\u8E2A\u8BB0\u5F55"
  };
}
async function callMagpieGateway(opts) {
  const protocol = opts.protocol ?? opts.target.protocol ?? "chat";
  const stream = opts.stream !== false;
  const sessionId = `mlp-${randomUUID()}`;
  const endpoint = protocol === "responses" ? `${opts.gatewayUrl}/v1/responses` : `${opts.gatewayUrl}/v1/chat/completions`;
  const body = buildRequestBody(opts, protocol, stream);
  const headers = {
    "content-type": "application/json",
    authorization: `Bearer ${opts.apiKey}`,
    "user-agent": USER_AGENT,
    "x-magpie-session": sessionId
  };
  if (opts.target.accountPin) {
    headers["x-magpie-account"] = encodeHeaderAccountPin(opts.target.accountPin);
  }
  const startedAt = Date.now();
  const innerAbort = new AbortController();
  let abortedEarly = false;
  const onParentAbort = () => innerAbort.abort();
  if (opts.signal) {
    if (opts.signal.aborted) {
      throw Object.assign(new Error("Request aborted"), { name: "AbortError" });
    }
    opts.signal.addEventListener("abort", onParentAbort, { once: true });
  }
  try {
    const res = await loopbackFetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: innerAbort.signal,
      timeoutMs: opts.timeoutMs ?? 18e4
    });
    const headerProvider = decodeUtf8HeaderValue(res.headers["x-magpie-provider"]);
    const headerModel = decodeUtf8HeaderValue(res.headers["x-magpie-model"]);
    if (!res.ok) {
      throw new Error(classifyGatewayError(res.status, void 0, opts.apiKey));
    }
    let text = "";
    let reasoningText = "";
    let finishReason = null;
    let promptTokens = 0;
    let completionTokens = 0;
    let totalTokens = 0;
    let responseModel = headerModel;
    let streamNormalized;
    const singleBudget = opts.charBudget ?? DEFAULT_SINGLE_MODEL_CHAR_BUDGET;
    let consumedChars = 0;
    const checkBudget = (deltaLen) => {
      consumedChars += deltaLen;
      if (opts.roundBudget) {
        opts.roundBudget.remaining -= deltaLen;
        if (opts.roundBudget.remaining < 0) {
          innerAbort.abort();
          throw new Error("\u6574\u8F6E\u8F93\u51FA\u8D85\u8FC7 6M \u5B57\u7B26\u5B89\u5168\u9884\u7B97\uFF0C\u5DF2\u81EA\u52A8\u7194\u65AD\u3002");
        }
      }
      if (consumedChars > singleBudget) {
        innerAbort.abort();
        throw new Error(`\u5355\u6A21\u578B\u8F93\u51FA\u8D85\u8FC7 ${singleBudget} \u5B57\u7B26\u5B89\u5168\u9884\u7B97\uFF0C\u5DF2\u81EA\u52A8\u7194\u65AD\u3002`);
      }
    };
    if (!stream) {
      const json = await res.json();
      const extracted = extractNonStreamPayload(json, protocol);
      text = extracted.text;
      reasoningText = extracted.reasoningText;
      finishReason = extracted.finishReason;
      promptTokens = extracted.promptTokens;
      completionTokens = extracted.completionTokens;
      totalTokens = extracted.totalTokens || promptTokens + completionTokens;
      if (extracted.responseModel) responseModel = extracted.responseModel;
      checkBudget(text.length + reasoningText.length);
    } else {
      const reader = res.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let buffer = "";
      let sawDone = false;
      let sawCompletedEvent = false;
      const responseSegments = /* @__PURE__ */ new Map();
      try {
        for (; ; ) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? "";
          for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line || line.startsWith(":") || !line.startsWith("data:")) continue;
            const dataStr = line.slice(5).trim();
            if (dataStr === "[DONE]") {
              sawDone = true;
              continue;
            }
            let evt;
            try {
              evt = JSON.parse(dataStr);
            } catch {
              continue;
            }
            if (protocol === "responses") {
              const type = String(evt.type || "");
              if (type === "response.output_text.delta" && typeof evt.delta === "string") {
                const segKey = `${evt.output_index ?? 0}:${evt.content_index ?? 0}`;
                if (responseSegments.size <= 128 || responseSegments.has(segKey)) {
                  responseSegments.set(segKey, (responseSegments.get(segKey) || "") + evt.delta);
                }
                checkBudget(evt.delta.length);
                text += evt.delta;
                opts.onTextDelta?.(evt.delta, text, {
                  abortEarly: () => {
                    abortedEarly = true;
                    innerAbort.abort();
                  }
                });
              } else if (type === "response.reasoning_summary_text.delta" && typeof evt.delta === "string") {
                checkBudget(evt.delta.length);
                reasoningText += evt.delta;
              } else if (type === "response.completed" && evt.response && typeof evt.response === "object") {
                sawCompletedEvent = true;
                const respObj = evt.response;
                if (typeof respObj.model === "string") responseModel = respObj.model;
                const usageObj = respObj.usage;
                if (usageObj) {
                  promptTokens = usageObj.input_tokens ?? usageObj.prompt_tokens ?? promptTokens;
                  completionTokens = usageObj.output_tokens ?? usageObj.completion_tokens ?? completionTokens;
                  totalTokens = usageObj.total_tokens ?? promptTokens + completionTokens;
                }
                finishReason = String(respObj.status || "completed");
                const outputArr = Array.isArray(respObj.output) ? respObj.output : [];
                outputArr.forEach((outItem, outIdx) => {
                  const contentArr = Array.isArray(outItem.content) ? outItem.content : [];
                  contentArr.forEach((cItem, cIdx) => {
                    if (cItem.type === "output_text" && typeof cItem.text === "string") {
                      const seg = responseSegments.get(`${outIdx}:${cIdx}`);
                      if (seg && !cItem.text.startsWith(seg)) {
                        throw new Error("Responses \u6D41\u589E\u91CF\u4E0E response.completed \u7EC8\u6001\u6587\u672C\u524D\u7F00\u4E0D\u4E00\u81F4\uFF0C\u5DF2\u5224\u5931\u8D25\u3002");
                      }
                      if (!text && cItem.text) text = cItem.text;
                    }
                  });
                });
              }
            } else {
              if (typeof evt.model === "string") responseModel = evt.model;
              const usageObj = evt.usage;
              if (usageObj) {
                promptTokens = usageObj.prompt_tokens ?? usageObj.input_tokens ?? promptTokens;
                completionTokens = usageObj.completion_tokens ?? usageObj.output_tokens ?? completionTokens;
                totalTokens = usageObj.total_tokens ?? promptTokens + completionTokens;
              }
              const choices = Array.isArray(evt.choices) ? evt.choices : [];
              for (const choice of choices) {
                if (typeof choice.finish_reason === "string" && choice.finish_reason) {
                  finishReason = choice.finish_reason;
                }
                const delta = choice.delta;
                if (delta) {
                  const contentDelta = typeof delta.content === "string" ? delta.content : "";
                  const reasonDelta = typeof delta.reasoning_content === "string" ? delta.reasoning_content : typeof delta.reasoning === "string" ? delta.reasoning : "";
                  if (reasonDelta) {
                    checkBudget(reasonDelta.length);
                    reasoningText += reasonDelta;
                  }
                  if (contentDelta) {
                    checkBudget(contentDelta.length);
                    text += contentDelta;
                    opts.onTextDelta?.(contentDelta, text, {
                      abortEarly: () => {
                        abortedEarly = true;
                        innerAbort.abort();
                      }
                    });
                  }
                }
              }
            }
            if (abortedEarly) break;
          }
          if (abortedEarly) break;
        }
      } catch (err2) {
        if (!abortedEarly) throw err2;
      } finally {
        reader.releaseLock();
      }
      if (!abortedEarly && protocol === "chat" && !sawDone && finishReason === "stop") {
        streamNormalized = "chat-done-after-stop";
      }
      if (!abortedEarly && protocol === "responses" && !sawCompletedEvent && !text) {
        throw new Error("Responses \u6D41\u672A\u6536\u5230 response.completed \u4E8B\u4EF6\u3002");
      }
    }
    const latencyMs = Date.now() - startedAt;
    const usage = {
      promptTokens,
      completionTokens,
      totalTokens: totalTokens || promptTokens + completionTokens,
      estimatedCostUsd: estimateCostUsd(promptTokens, completionTokens, opts.target.pricing)
    };
    const routeVerification = await verifyGatewayRoute({
      gatewayUrl: opts.gatewayUrl,
      apiKey: opts.apiKey,
      sessionId,
      target: opts.target,
      headerProvider,
      headerModel: responseModel,
      streamNormalized,
      signal: opts.signal
    });
    return {
      text,
      reasoningText,
      finishReason,
      truncatedEarly: abortedEarly,
      latencyMs,
      usage,
      routeVerification,
      responseModel
    };
  } finally {
    opts.signal?.removeEventListener("abort", onParentAbort);
  }
}
function extractNonStreamPayload(json, protocol) {
  const responseModel = typeof json.model === "string" ? json.model : void 0;
  const usageObj = json.usage || {};
  const promptTokens = usageObj.prompt_tokens ?? usageObj.input_tokens ?? 0;
  const completionTokens = usageObj.completion_tokens ?? usageObj.output_tokens ?? 0;
  const totalTokens = usageObj.total_tokens ?? promptTokens + completionTokens;
  if (protocol === "responses") {
    let text2 = typeof json.output_text === "string" ? json.output_text : "";
    if (!text2 && Array.isArray(json.output)) {
      const parts = [];
      for (const item of json.output) {
        if (Array.isArray(item.content)) {
          for (const c of item.content) {
            if (typeof c.text === "string") parts.push(c.text);
          }
        }
      }
      text2 = parts.join("");
    }
    return {
      text: text2,
      reasoningText: "",
      finishReason: typeof json.status === "string" ? json.status : "completed",
      promptTokens,
      completionTokens,
      totalTokens,
      responseModel
    };
  }
  const choices = Array.isArray(json.choices) ? json.choices : [];
  const first = choices[0] || {};
  const msg = first.message || {};
  const text = typeof msg.content === "string" ? msg.content : "";
  const reasoningText = typeof msg.reasoning_content === "string" ? msg.reasoning_content : typeof msg.reasoning === "string" ? msg.reasoning : "";
  return {
    text,
    reasoningText,
    finishReason: typeof first.finish_reason === "string" ? first.finish_reason : null,
    promptTokens,
    completionTokens,
    totalTokens,
    responseModel
  };
}

// src/engines/pelican.ts
var PELICAN_SCENES = [
  {
    id: "golden-boardwalk",
    title: "\u843D\u65E5\u6D77\u6EE8\u6728\u6808\u9053",
    setting: "a wooden seaside boardwalk overlooking gentle rolling waves",
    props: "two seagulls gliding overhead, a weathered lighthouse in the distance, and warm string lanterns",
    lighting: "golden sunset sky with amber and coral gradients"
  },
  {
    id: "bamboo-bridge",
    title: "\u6668\u96FE\u7AF9\u6797\u77F3\u6865",
    setting: "an arched stone bridge crossing a tranquil pond surrounded by swaying bamboo stalks",
    props: "floating lotus leaves, falling bamboo leaves, and soft morning mist layers",
    lighting: "cool jade morning light with pale golden sunbeams"
  },
  {
    id: "neon-alley",
    title: "\u96E8\u591C\u9713\u8679\u8857\u5DF7",
    setting: "a wet cobblestone city lane lined with glowing neon shop signs and puddle reflections",
    props: "falling diagonal rain streaks, steam rising from a grate, and glowing cyan/magenta signage",
    lighting: "deep midnight indigo illuminated by neon reflections"
  },
  {
    id: "alpine-cobble",
    title: "\u963F\u5C14\u5351\u65AF\u5C71\u8C37\u77F3\u8DEF",
    setting: "a winding mountain village road with snow-capped peaks and pine trees behind",
    props: "drifting clouds, spinning wooden windmill blades, and wildflowers along the verge",
    lighting: "crisp clear alpine daylight"
  },
  {
    id: "autumn-ginkgo",
    title: "\u91D1\u79CB\u94F6\u674F\u5927\u9053",
    setting: "a park promenade carpeted with golden ginkgo leaves and vintage iron streetlamps",
    props: "drifting fan-shaped autumn leaves, a distant park bench, and rolling hills",
    lighting: "warm late-afternoon autumn sunshine"
  },
  {
    id: "rooftop-stars",
    title: "\u661F\u7A7A\u5929\u6587\u53F0\u5C4B\u9876",
    setting: "a panoramic observatory terrace overlooking silhouettes of domes under a starry night sky",
    props: "twinkling constellations, a slow shooting star, and a crescent moon",
    lighting: "deep cosmic navy with silver moonlight highlights"
  }
];
var CHALLENGE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
var MAX_ARTWORK_BYTES = 512 * 1024;
function generateChallengeCode() {
  const bytes = randomBytes4(6);
  let out = "";
  for (let i = 0; i < 6; i++) {
    out += CHALLENGE_ALPHABET[bytes[i] % CHALLENGE_ALPHABET.length];
  }
  return out;
}
function pickPelicanScene(sceneId) {
  if (sceneId) {
    const found = PELICAN_SCENES.find((s) => s.id === sceneId);
    if (found) return found;
  }
  return PELICAN_SCENES[randomInt(PELICAN_SCENES.length)];
}
function buildPelicanPrompt(scene, challengeCode) {
  return [
    'Create a single self-contained animated SVG (preferred, width="800" height="500" viewBox="0 0 800 500") depicting a pelican riding a bicycle.',
    "",
    `Scene requirement: ${scene.setting}, featuring ${scene.props}, under ${scene.lighting}.`,
    `Anti-memorization verification badge: Render the exact 6-character code "${challengeCode}" clearly as visible SVG <text> on a small license plate or frame badge attached to the bicycle.`,
    "",
    "Technical requirements:",
    "1. Output a single standalone `<svg ...>...</svg>` (or single self-contained HTML document containing one main animated `<svg>`).",
    "2. Must animate smoothly in a loop using native SVG SMIL (`<animate>`, `<animateTransform>`) and/or CSS `@keyframes`: rotating spoked wheels, pedaling pelican legs/feet on the pedals, flapping or bobbing wings/beak pouch, and moving background parallax.",
    "3. Strictly NO external URLs, NO external fonts, NO external images, and NO network requests.",
    "4. Return the code inside one fenced code block (` ```svg ` or ` ```html `)."
  ].join("\n");
}
function extractPelicanArtwork(rawText) {
  let text = String(rawText ?? "").trim();
  if (!text) return null;
  if (text.startsWith("{") && text.endsWith("}")) {
    try {
      const parsed = JSON.parse(text);
      const candidate = parsed.svg ?? parsed.html ?? parsed.code ?? parsed.content;
      if (typeof candidate === "string" && candidate.trim()) {
        text = candidate.trim();
      }
    } catch {
    }
  }
  const fenceMatches = Array.from(text.matchAll(/```(?:svg|html|xml)?\s*\r?\n([\s\S]*?)```/gi));
  for (const match of fenceMatches) {
    const inner = match[1].trim();
    if (/<svg[\s>]/i.test(inner) || /<!doctype\s+html|<html[\s>]/i.test(inner)) {
      return classifyArtwork(inner);
    }
  }
  const htmlMatch = text.match(/(<!doctype\s+html[\s\S]*?<\/html>|<html[\s\S]*?<\/html>)/i);
  if (htmlMatch) {
    return classifyArtwork(htmlMatch[1].trim());
  }
  const svgMatch = text.match(/<svg[\s>][\s\S]*?<\/svg>/i);
  if (svgMatch) {
    return classifyArtwork(svgMatch[0].trim());
  }
  return null;
}
function classifyArtwork(code) {
  const isFullHtml = /<!doctype\s+html|<html[\s>]/i.test(code);
  const mainSvg = extractMainSvgElement(code);
  if (!isFullHtml && mainSvg) {
    return { kind: "svg", code: mainSvg, mainSvg };
  }
  return { kind: "html", code, mainSvg };
}
function extractMainSvgElement(code) {
  const svgs = Array.from(code.matchAll(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi)).map((m) => m[0]);
  if (svgs.length === 0) return null;
  if (svgs.length === 1) return svgs[0];
  const scoreSvg = (svg) => {
    const openTag = svg.slice(0, svg.indexOf(">") + 1);
    const wMatch = openTag.match(/\bwidth\s*=\s*["']?(\d+(?:\.\d+)?)/i);
    const hMatch = openTag.match(/\bheight\s*=\s*["']?(\d+(?:\.\d+)?)/i);
    const w = wMatch ? Number(wMatch[1]) : 400;
    const h = hMatch ? Number(hMatch[1]) : 300;
    if (w <= 48 && h <= 48) return -1;
    return svg.length + w * h;
  };
  svgs.sort((a, b) => scoreSvg(b) - scoreSvg(a));
  return svgs[0];
}
var ALLOWED_XML_NS = [
  "http://www.w3.org/2000/svg",
  "http://www.w3.org/1999/xlink",
  "http://www.w3.org/XML/1998/namespace",
  "http://www.w3.org/1999/xhtml"
];
function auditPelicanArtwork(artwork, challengeCode) {
  if (!artwork) {
    return {
      hasSvg: false,
      hasAnimation: false,
      hasChallengeCode: false,
      hasExternalResources: false,
      byteLength: 0,
      issues: ["\u672A\u80FD\u4ECE\u6A21\u578B\u56DE\u590D\u4E2D\u63D0\u53D6\u6709\u6548\u7684 SVG \u6216 HTML \u4F5C\u54C1\u3002"],
      passedStatic: false
    };
  }
  const code = artwork.code;
  const byteLength = Buffer.byteLength(code, "utf8");
  const hasSvg = Boolean(artwork.mainSvg || /<svg[\s>]/i.test(code));
  const hasAnimation = /<animate(?:Transform|Motion|Color)?\b/i.test(code) || /@keyframes\b/i.test(code) || /\banimation\s*:/i.test(code) || /\brequestAnimationFrame\b/i.test(code);
  const hasChallengeCode = code.toUpperCase().includes(challengeCode.toUpperCase());
  let stripped = code;
  for (const ns of ALLOWED_XML_NS) {
    stripped = stripped.replaceAll(ns, "");
  }
  const hasExternalResources = /(?:https?:\/\/|\/\/[a-z0-9.-]+\.[a-z]{2,})/i.test(stripped);
  const issues = [];
  if (!hasSvg) issues.push("\u672A\u68C0\u6D4B\u5230\u4E3B\u573A\u666F <svg> \u5143\u7D20\u3002");
  if (!hasAnimation) issues.push("\u672A\u68C0\u6D4B\u5230 SMIL / CSS @keyframes / rAF \u52A8\u753B\u6307\u4EE4\u3002");
  if (!hasChallengeCode) issues.push(`\u4F5C\u54C1\u4E2D\u672A\u5305\u542B\u9632\u80CC\u9898\u6821\u9A8C\u7801 ${challengeCode}\u3002`);
  if (hasExternalResources) issues.push("\u68C0\u6D4B\u5230\u5916\u90E8 URL \u5F15\u7528\uFF08\u5DF2\u7531\u6C99\u7BB1 CSP \u62E6\u622A\uFF09\u3002");
  if (byteLength > MAX_ARTWORK_BYTES) issues.push(`\u4F5C\u54C1\u4F53\u79EF ${(byteLength / 1024).toFixed(1)} KiB \u8D85\u8FC7 512 KiB \u9650\u5236\u3002`);
  const passedStatic = hasSvg && hasAnimation && hasChallengeCode && !hasExternalResources && byteLength <= MAX_ARTWORK_BYTES;
  return {
    hasSvg,
    hasAnimation,
    hasChallengeCode,
    hasExternalResources,
    byteLength,
    issues,
    passedStatic
  };
}
var ALLOWED_REASONING_EFFORTS = /* @__PURE__ */ new Set([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max"
]);
function normalizeReasoningEffort(value) {
  const normalized = String(value ?? "").trim().toLowerCase();
  return ALLOWED_REASONING_EFFORTS.has(normalized) ? normalized : void 0;
}
function createPendingPelicanRun(params) {
  const scene = pickPelicanScene(params.sceneId);
  const challengeCode = generateChallengeCode();
  const prompt = buildPelicanPrompt(scene, challengeCode);
  const reasoningEffort = normalizeReasoningEffort(params.reasoningEffort);
  return {
    id: `pel-${Date.now()}-${randomBytes4(4).toString("hex")}`,
    module: "pelican",
    createdAt: (/* @__PURE__ */ new Date()).toISOString(),
    planId: params.planId,
    sceneId: scene.id,
    sceneTitle: scene.title,
    challengeCode,
    reasoningEffort,
    prompt,
    items: params.targets.map((target, idx) => {
      const effectiveTarget = reasoningEffort ? { ...target, reasoningEffort } : { ...target };
      return {
        id: `item-${idx + 1}-${randomBytes4(3).toString("hex")}`,
        target: effectiveTarget,
        status: "pending",
        latencyMs: 0,
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, estimatedCostUsd: null },
        routeVerification: {
          status: "unverified",
          requestedProvider: effectiveTarget.provider,
          requestedAccount: effectiveTarget.accountPin,
          requestedModel: effectiveTarget.model
        }
      };
    })
  };
}
async function executePelicanRun(opts) {
  const isRetry = Boolean(opts.existingRun && opts.retryItemIds !== void 0);
  const run = opts.existingRun ? structuredClone(opts.existingRun) : createPendingPelicanRun({
    targets: opts.targets,
    sceneId: opts.sceneId,
    reasoningEffort: opts.reasoningEffort,
    planId: opts.planId
  });
  const challengeCode = run.challengeCode;
  const prompt = run.prompt;
  const retrySet = opts.retryItemIds && opts.retryItemIds.length > 0 ? new Set(opts.retryItemIds) : null;
  const itemsToRun = run.items.filter((item) => {
    if (!isRetry) return item.status !== "done";
    if (retrySet) return retrySet.has(item.id);
    return item.status !== "done";
  });
  let existingChars = 0;
  for (const item of run.items) {
    if (!itemsToRun.includes(item) && item.previewId) {
      const art = opts.store.getPreview(item.previewId);
      if (art) existingChars += art.code.length;
    }
  }
  const roundBudget = { remaining: Math.max(DEFAULT_SINGLE_MODEL_CHAR_BUDGET, DEFAULT_ROUND_CHAR_BUDGET - existingChars) };
  await opts.store.upsertRun(run);
  opts.events.emit("run:update", { runId: run.id, module: "pelican", run }, `run:${run.id}`);
  const concurrency = Math.min(3, Math.max(1, itemsToRun.length));
  let cursor = 0;
  const worker = async () => {
    while (cursor < itemsToRun.length) {
      const idx = cursor++;
      const item = itemsToRun[idx];
      if (opts.signal?.aborted) break;
      const startedAtMs = Date.now();
      item.status = "running";
      item.startedAt = new Date(startedAtMs).toISOString();
      item.latencyMs = 0;
      item.error = void 0;
      await opts.store.upsertRun(run);
      opts.events.emit("run:update", { runId: run.id, module: "pelican", run }, `run:${run.id}`);
      try {
        const res = await callMagpieGateway({
          gatewayUrl: opts.gatewayUrl,
          apiKey: opts.apiKey,
          target: item.target,
          messages: [{ role: "user", content: prompt }],
          charBudget: DEFAULT_SINGLE_MODEL_CHAR_BUDGET,
          roundBudget,
          timeoutMs: 18e4,
          signal: opts.signal
        });
        const artwork = extractPelicanArtwork(res.text);
        const audit = auditPelicanArtwork(artwork, challengeCode);
        item.latencyMs = res.latencyMs;
        item.usage = res.usage;
        item.routeVerification = res.routeVerification;
        item.audit = audit;
        if (artwork) {
          const saved = await opts.store.savePreview({
            runId: run.id,
            itemId: item.id,
            kind: artwork.kind,
            code: artwork.code,
            challengeCode,
            createdAt: (/* @__PURE__ */ new Date()).toISOString()
          });
          item.previewId = saved.id;
          item.artworkKind = artwork.kind;
          item.status = "done";
        } else {
          item.status = "error";
          item.error = "\u6A21\u578B\u8FD4\u56DE\u4E86\u6587\u672C\uFF0C\u4F46\u672A\u5305\u542B\u53EF\u6E32\u67D3\u7684 SVG/HTML \u4EE3\u7801\u3002";
        }
        await opts.store.recordUsage(
          item.target.provider,
          item.target.accountLabel,
          item.target.model,
          res.usage
        );
      } catch (err2) {
        item.latencyMs = Math.max(0, Date.now() - startedAtMs);
        if (opts.signal?.aborted) {
          item.status = "aborted";
          item.error = "\u4EFB\u52A1\u5DF2\u53D6\u6D88\u3002";
        } else {
          item.status = "error";
          item.error = err2.message || String(err2);
        }
      }
      await opts.store.upsertRun(run);
      opts.events.emit("run:update", { runId: run.id, module: "pelican", run }, `run:${run.id}`);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return run;
}
function sumUsage(usages) {
  let promptTokens = 0;
  let completionTokens = 0;
  let totalTokens = 0;
  let costAcc = 0;
  let hasCost = false;
  for (const u of usages) {
    promptTokens += u.promptTokens || 0;
    completionTokens += u.completionTokens || 0;
    totalTokens += u.totalTokens || 0;
    if (typeof u.estimatedCostUsd === "number" && Number.isFinite(u.estimatedCostUsd)) {
      costAcc += u.estimatedCostUsd;
      hasCost = true;
    }
  }
  return {
    promptTokens,
    completionTokens,
    totalTokens,
    estimatedCostUsd: hasCost ? Math.round(costAcc * 1e6) / 1e6 : null
  };
}

// src/engines/reasoning.ts
import { randomBytes as randomBytes5, randomInt as randomInt2 } from "node:crypto";
var REASONING_SUITES = [
  {
    id: "full-reasoning-v1",
    version: "1.0",
    name: "\u7EFC\u5408\u9632\u80CC\u9898\u63A8\u7406\u5168\u96C6\uFF088 \u9898\uFF09",
    description: "\u5408\u5E76\u7CD6\u679C\u9012\u63A8\u3001\u903B\u8F91\u53D8\u4F53\uFF08\u62BD\u5C49\u539F\u7406/\u5206\u7EC4\u94A5\u5319/\u7F16\u53F7\u706F\uFF09\u4E0E\u53C2\u6570\u5316\u80FD\u529B\u9898\uFF0C\u6309 Seed \u52A8\u6001\u751F\u6210\u6570\u5B57\u9632\u80CC\u9898\u3002"
  },
  {
    id: "candy-classic-v1",
    version: "1.0",
    name: "\u7CD6\u679C\u4E0E\u7ECF\u5178\u8111\u7B4B\u6025\u8F6C\u5F2F\uFF083 \u9898\uFF09",
    description: "\u52A8\u6001\u53C2\u6570\u5316\u7CD6\u679C\u6362\u8D2D\u9012\u63A8\u3001\u5206\u7CD6\u5B88\u6052\u4E0E\u53CD\u76F4\u89C9\u500D\u589E\u9898\u3002"
  },
  {
    id: "anti-mem-variants-v1",
    version: "1.0",
    name: "\u903B\u8F91\u53D8\u4F53\u9632\u80CC\u9898\uFF083 \u9898\uFF09",
    description: "\u62BD\u5C49\u539F\u7406\u540C\u8272\u4FDD\u5E95\u3001\u5206\u7EC4\u94A5\u5319\u6700\u574F\u8BD5\u9519\u6B21\u6570\u4E0E\u7F16\u53F7\u62C9\u7EBF\u706F\u7EC8\u6001\u8BA1\u6570\u3002"
  },
  {
    id: "seeded-ability-v1",
    version: "1.0",
    name: "\u53C2\u6570\u5316\u6570\u7406\u80FD\u529B\uFF083 \u9898\uFF09",
    description: "\u540C\u4F59\u6700\u5C0F\u6B63\u6574\u6570\u3001\u8FDB\u5236\u8F6C\u6362\u4E0E\u5E26\u969C\u788D\u7F51\u683C\u6700\u77ED\u8DEF\u5F84\u8BA1\u6570\u3002"
  }
];
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = a + 1831565813 >>> 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
function randInt(rng, min, max) {
  return min + Math.floor(rng() * (max - min + 1));
}
function solveCandyExchange(money, price, wrapRate) {
  let bought = Math.floor(money / price);
  let total = bought;
  let wrappers = bought;
  while (wrappers >= wrapRate) {
    const extra = Math.floor(wrappers / wrapRate);
    total += extra;
    wrappers = wrappers % wrapRate + extra;
  }
  return total;
}
function solveGridPathsWithObstacle(rows, cols, blockR, blockC) {
  const dp = Array.from({ length: rows }, () => Array(cols).fill(0));
  dp[0][0] = 1;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      if (r === 0 && c === 0) continue;
      if (r === blockR && c === blockC) {
        dp[r][c] = 0;
        continue;
      }
      const fromTop = r > 0 ? dp[r - 1][c] : 0;
      const fromLeft = c > 0 ? dp[r][c - 1] : 0;
      dp[r][c] = fromTop + fromLeft;
    }
  }
  return dp[rows - 1][cols - 1];
}
function generateReasoningQuestions(suiteId, seed) {
  const rng = mulberry32(seed);
  const footer = "\n\n\u8BF7\u53EA\u7ED9\u51FA\u6E05\u6670\u63A8\u7406\uFF0C\u5E76\u5728\u6700\u540E\u4E00\u884C\u4E25\u683C\u4EE5 `FINAL_ANSWER: <\u7EAF\u6570\u5B57>` \u683C\u5F0F\u8F93\u51FA\u6700\u7EC8\u7B54\u6848\uFF08\u4E0D\u8981\u5E26\u5355\u4F4D\u6216\u591A\u4F59\u7B26\u53F7\uFF09\u3002";
  const price = randInt(rng, 2, 4);
  const wrapRate = randInt(rng, 3, 5);
  const money = price * randInt(rng, 14, 29);
  const candyAns = solveCandyExchange(money, price, wrapRate);
  const qCandyExchange = {
    id: "candy-exchange",
    suite: "candy-classic-v1",
    category: "\u7CD6\u679C\u63A8\u7406",
    title: "\u7CD6\u679C\u7CD6\u7EB8\u6362\u8D2D\u9012\u63A8",
    prompt: `\u5546\u5E97\u91CC\u6BCF\u9897\u7CD6\u679C\u552E\u4EF7 ${price} \u5143\uFF0C\u4E14\u6BCF\u6536\u96C6 ${wrapRate} \u5F20\u7A7A\u7CD6\u7EB8\u53EF\u4EE5\u514D\u8D39\u6362\u8D2D 1 \u9897\u65B0\u7CD6\u679C\uFF08\u4E0D\u80FD\u5411\u8001\u677F\u501F\u7CD6\u7EB8\uFF09\u3002\u4F60\u624B\u91CC\u5171\u6709 ${money} \u5143\uFF0C\u6700\u591A\u4E00\u5171\u80FD\u5403\u5230\u591A\u5C11\u9897\u7CD6\u679C\uFF1F${footer}`,
    expectedAnswer: String(candyAns),
    matcher: "exact-number"
  };
  const kids = randInt(rng, 4, 7);
  const baseCandies = randInt(rng, 6, 12);
  const transfer = randInt(rng, 2, 4);
  const eaten = randInt(rng, 3, 9);
  const totalLeft = kids * baseCandies - eaten;
  const qCandyConservation = {
    id: "candy-conservation",
    suite: "candy-classic-v1",
    category: "\u7CD6\u679C\u63A8\u7406",
    title: "\u591A\u8F6E\u5206\u7CD6\u5B88\u6052",
    prompt: `${kids} \u4F4D\u5C0F\u670B\u53CB\u56F4\u5750\u4E00\u5708\uFF0C\u6BCF\u4EBA\u6700\u521D\u5404\u6709 ${baseCandies} \u9897\u7CD6\u679C\u3002\u7B2C\u4E00\u8F6E\u6BCF\u4EBA\u628A ${transfer} \u9897\u7CD6\u9001\u7ED9\u53F3\u624B\u8FB9\u7684\u540C\u5B66\uFF1B\u7B2C\u4E8C\u8F6E\u5927\u5BB6\u53C8\u5404\u81EA\u628A 1 \u9897\u7CD6\u9001\u7ED9\u5DE6\u624B\u8FB9\u7684\u540C\u5B66\uFF1B\u6700\u540E\u5168\u7EC4\u4E00\u5171\u5403\u6389\u4E86 ${eaten} \u9897\u7CD6\u3002\u6B64\u65F6\u8FD9 ${kids} \u4F4D\u5C0F\u670B\u53CB\u624B\u91CC\u603B\u5171\u8FD8\u5269\u591A\u5C11\u9897\u7CD6\uFF1F${footer}`,
    expectedAnswer: String(totalLeft),
    matcher: "exact-number"
  };
  const fullDays = randInt(rng, 24, 42);
  const fracPow = randInt(rng, 2, 4);
  const denom = 1 << fracPow;
  const qDoublingTrick = {
    id: "doubling-pond",
    suite: "candy-classic-v1",
    category: "\u8DA3\u5473\u667A\u5546",
    title: "\u53CD\u76F4\u89C9\u500D\u589E\u5012\u63A8",
    prompt: `\u6C60\u5858\u91CC\u7684\u7761\u83B2\u8986\u76D6\u9762\u79EF\u6BCF\u5929\u7FFB\u500D\uFF0C\u7B2C ${fullDays} \u5929\u6070\u597D\u94FA\u6EE1\u6574\u4E2A\u6C60\u5858\u3002\u8BF7\u95EE\u7B2C\u51E0\u5929\u65F6\uFF0C\u7761\u83B2\u6070\u597D\u8986\u76D6\u4E86\u6574\u4E2A\u6C60\u5858\u7684 1/${denom}\uFF1F${footer}`,
    expectedAnswer: String(fullDays - fracPow),
    matcher: "exact-number"
  };
  const redCount = randInt(rng, 7, 15);
  const blueCount = randInt(rng, 5, 13);
  const targetSame = randInt(rng, 3, 5);
  const colors = randInt(rng, 3, 4);
  const pigeonAns = colors * (targetSame - 1) + 1;
  const qThreeBoxes = {
    id: "pigeonhole-candy-jar",
    suite: "anti-mem-variants-v1",
    category: "\u903B\u8F91\u53D8\u4F53",
    title: "\u76F2\u62BD\u540C\u8272\u4FDD\u5E95\uFF08\u62BD\u5C49\u539F\u7406\uFF09",
    prompt: `\u4E00\u4E2A\u4E0D\u900F\u660E\u7F50\u5B50\u91CC\u6DF7\u88C5\u4E86 ${colors} \u79CD\u989C\u8272\u7684\u7CD6\u679C\uFF0C\u6BCF\u79CD\u989C\u8272\u81F3\u5C11\u6709 ${Math.max(redCount, blueCount) + targetSame} \u9897\u3002\u95ED\u773C\u4E00\u6B21\u62FF 1 \u9897\u4E0D\u653E\u56DE\uFF0C\u6700\u5C11\u8981\u62FF\u51FA\u591A\u5C11\u9897\u7CD6\u679C\uFF0C\u624D\u80FD**\u7EDD\u5BF9\u4FDD\u8BC1**\u624B\u91CC\u81F3\u5C11\u6709 ${targetSame} \u9897\u989C\u8272\u76F8\u540C\u7684\u7CD6\u679C\uFF1F${footer}`,
    expectedAnswer: String(pigeonAns),
    matcher: "exact-number"
  };
  const lockCount = randInt(rng, 6, 12);
  const worstTrials = lockCount * (lockCount - 1) / 2;
  const qGroupedKeys = {
    id: "grouped-keys",
    suite: "anti-mem-variants-v1",
    category: "\u903B\u8F91\u53D8\u4F53",
    title: "\u5206\u7EC4\u94A5\u5319\u6700\u574F\u8BD5\u9519\u6B21\u6570",
    prompt: `\u6709 ${lockCount} \u628A\u5916\u89C2\u5B8C\u5168\u76F8\u540C\u7684\u9501\u548C ${lockCount} \u628A\u4E00\u4E00\u5BF9\u5E94\u7684\u94A5\u5319\uFF08\u5747\u672A\u8D34\u6807\u7B7E\uFF09\u3002\u6BCF\u6B21\u628A\u4E00\u628A\u94A5\u5319\u63D2\u8FDB\u4E00\u628A\u9501\u7B97\u4F5C 1 \u6B21\u8BD5\u9519\uFF0C\u4E14\u53EA\u8981\u80FD\u552F\u4E00\u786E\u5B9A\u914D\u5BF9\u5173\u7CFB\u5C31\u65E0\u9700\u518D\u8BD5\u3002\u6700\u574F\u60C5\u51B5\u4E0B\u6700\u5C11\u9700\u8981\u8BD5\u9519\u591A\u5C11\u6B21\uFF0C\u624D\u80FD\u786E\u5B9A\u5168\u90E8 ${lockCount} \u628A\u9501\u5404\u81EA\u5BF9\u5E94\u7684\u94A5\u5319\uFF1F${footer}`,
    expectedAnswer: String(worstTrials),
    matcher: "exact-number"
  };
  const lampCount = randInt(rng, 50, 180);
  const litCount = Math.floor(Math.sqrt(lampCount));
  const qRingLamps = {
    id: "ring-lamps-divisors",
    suite: "anti-mem-variants-v1",
    category: "\u903B\u8F91\u53D8\u4F53",
    title: "\u7F16\u53F7\u62C9\u7EBF\u706F\u7EC8\u6001\u8BA1\u6570",
    prompt: `\u8D70\u5ECA\u91CC\u6709 ${lampCount} \u76CF\u7F16\u53F7\u4E3A 1 \u5230 ${lampCount} \u7684\u706F\uFF0C\u521D\u59CB\u5168\u90E8\u5173\u95ED\u3002\u5171\u8FDB\u884C ${lampCount} \u8F6E\u64CD\u4F5C\uFF1A\u7B2C k \u8F6E\uFF08k=1..${lampCount}\uFF09\u4F1A\u628A\u6240\u6709\u7F16\u53F7\u662F k \u7684\u500D\u6570\u7684\u706F\u5207\u6362\u4E00\u6B21\u5F00\u5173\u72B6\u6001\u3002\u5168\u90E8 ${lampCount} \u8F6E\u7ED3\u675F\u540E\uFF0C\u5171\u6709\u591A\u5C11\u76CF\u706F\u5904\u4E8E\u4EAE\u7740\u7684\u72B6\u6001\uFF1F${footer}`,
    expectedAnswer: String(litCount),
    matcher: "exact-number"
  };
  const modA = 5;
  const modB = 7;
  const remA = randInt(rng, 1, 4);
  const remB = randInt(rng, 1, 6);
  let crtAns = 1;
  for (let x = 1; x <= 35; x++) {
    if (x % modA === remA && x % modB === remB) {
      crtAns = x;
      break;
    }
  }
  const qCrt = {
    id: "seeded-crt",
    suite: "seeded-ability-v1",
    category: "\u53C2\u6570\u5316\u6570\u7406",
    title: "\u6700\u5C0F\u540C\u4F59\u6B63\u6574\u6570",
    prompt: `\u6C42\u6EE1\u8DB3\u4EE5\u4E0B\u4E24\u4E2A\u6761\u4EF6\u7684\u6700\u5C0F\u6B63\u6574\u6570 x\uFF1A
1) x \u9664\u4EE5 ${modA} \u4F59 ${remA}\uFF1B
2) x \u9664\u4EE5 ${modB} \u4F59 ${remB}\u3002${footer}`,
    expectedAnswer: String(crtAns),
    matcher: "exact-number"
  };
  const base = randInt(rng, 6, 9);
  const d2 = randInt(rng, 1, base - 1);
  const d1 = randInt(rng, 0, base - 1);
  const d0 = randInt(rng, 1, base - 1);
  const baseStr = `${d2}${d1}${d0}`;
  const decVal = d2 * base * base + d1 * base + d0;
  const qBaseConv = {
    id: "seeded-base",
    suite: "seeded-ability-v1",
    category: "\u53C2\u6570\u5316\u6570\u7406",
    title: "\u81EA\u5B9A\u4E49\u8FDB\u5236\u8F6C\u6362",
    prompt: `\u628A ${base} \u8FDB\u5236\u6574\u6570 (${baseStr})_${base} \u8F6C\u6362\u4E3A\u5341\u8FDB\u5236\u6574\u6570\uFF0C\u7ED3\u679C\u662F\u591A\u5C11\uFF1F${footer}`,
    expectedAnswer: String(decVal),
    matcher: "exact-number"
  };
  const rows = randInt(rng, 4, 5);
  const cols = randInt(rng, 4, 6);
  const blockR = randInt(rng, 1, rows - 2);
  const blockC = randInt(rng, 1, cols - 2);
  const gridAns = solveGridPathsWithObstacle(rows, cols, blockR, blockC);
  const qGrid = {
    id: "seeded-grid",
    suite: "seeded-ability-v1",
    category: "\u53C2\u6570\u5316\u6570\u7406",
    title: "\u5E26\u969C\u788D\u7F51\u683C\u6700\u77ED\u8DEF\u5F84",
    prompt: `\u5728\u4E00\u4E2A ${rows} \u884C \xD7 ${cols} \u5217\u7684\u7F51\u683C\u4E2D\uFF0C\u4ECE\u5DE6\u4E0A\u89D2 (1, 1) \u51FA\u53D1\uFF0C\u6BCF\u6B21\u53EA\u80FD\u5411\u53F3\u6216\u5411\u4E0B\u79FB\u52A8 1 \u683C\uFF0C\u76EE\u6807\u662F\u53F3\u4E0B\u89D2 (${rows}, ${cols})\u3002\u5176\u4E2D\u683C\u5B50 (${blockR + 1}, ${blockC + 1}) \u5B58\u5728\u969C\u788D\u65E0\u6CD5\u7ECF\u8FC7\u3002\u8BF7\u95EE\u4E00\u5171\u6709\u591A\u5C11\u6761\u4E0D\u540C\u7684\u5408\u6CD5\u8DEF\u5F84\uFF1F${footer}`,
    expectedAnswer: String(gridAns),
    matcher: "exact-number"
  };
  if (suiteId === "candy-classic-v1") return [qCandyExchange, qCandyConservation, qDoublingTrick];
  if (suiteId === "anti-mem-variants-v1") return [qThreeBoxes, qGroupedKeys, qRingLamps];
  if (suiteId === "seeded-ability-v1") return [qCrt, qBaseConv, qGrid];
  return [
    qCandyExchange,
    qCandyConservation,
    qDoublingTrick,
    qThreeBoxes,
    qGroupedKeys,
    qRingLamps,
    qCrt,
    qGrid
  ];
}
function extractReasoningAnswer(rawText, matcher) {
  const text = String(rawText ?? "").trim();
  if (!text) return null;
  const normalize = (val) => matcher === "exact-number" ? val.replace(/[,_\s`*$]/g, "").replace(/^(-?\d+)\.0+$/, "$1") : val.trim();
  const explicitMatches = Array.from(text.matchAll(/FINAL_ANSWER\s*[:：]\s*([^\r\n]+)/gi));
  if (explicitMatches.length > 0) {
    const raw = explicitMatches[explicitMatches.length - 1][1].trim();
    if (matcher === "exact-number") {
      const num = raw.match(/-?\d+(?:[.,]\d+)?/);
      if (num) return normalize(num[0]);
    } else {
      return normalize(raw);
    }
  }
  const boxedValues = [];
  let searchFrom = 0;
  for (; ; ) {
    const idx = text.indexOf("\\boxed{", searchFrom);
    if (idx < 0) break;
    let depth = 0;
    let end = -1;
    for (let i = idx + 6; i < text.length; i++) {
      if (text[i] === "{") depth++;
      else if (text[i] === "}") {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end < 0) break;
    boxedValues.push(text.slice(idx + 7, end).trim());
    searchFrom = end + 1;
  }
  if (boxedValues.length > 0) {
    const raw = boxedValues[boxedValues.length - 1];
    if (matcher === "exact-number") {
      const nums = Array.from(raw.matchAll(/-?\d+(?:[.,]\d+)?/g)).map((m) => m[0]);
      if (nums.length > 0) return normalize(nums[nums.length - 1]);
    } else {
      return normalize(raw);
    }
  }
  if (matcher === "exact-number") {
    const tail = text.split(/\r?\n/).slice(-3).join(" ");
    const nums = Array.from(tail.matchAll(/-?\d+(?:\.\d+)?/g)).map((m) => m[0]);
    if (nums.length > 0) return normalize(nums[nums.length - 1]);
  }
  return null;
}
function gradeReasoningAnswer(rawText, question) {
  const extractedAnswer = extractReasoningAnswer(rawText, question.matcher);
  if (extractedAnswer === null) return { extractedAnswer: null, correct: false };
  if (question.matcher === "exact-number") {
    const a = Number(extractedAnswer);
    const b = Number(question.expectedAnswer);
    return { extractedAnswer, correct: Number.isFinite(a) && Number.isFinite(b) && a === b };
  }
  return {
    extractedAnswer,
    correct: extractedAnswer.trim().toLowerCase() === question.expectedAnswer.trim().toLowerCase()
  };
}
function createPendingReasoningRun(params) {
  const suiteId = REASONING_SUITES.some((s) => s.id === params.suiteId) ? params.suiteId : "full-reasoning-v1";
  const suiteMeta = REASONING_SUITES.find((s) => s.id === suiteId);
  const seed = Number.isInteger(params.seed) ? params.seed : randomInt2(1e5, 999999);
  const questions = generateReasoningQuestions(suiteId, seed);
  const run = {
    id: `rsn-${Date.now()}-${randomBytes5(4).toString("hex")}`,
    module: "reasoning",
    createdAt: (/* @__PURE__ */ new Date()).toISOString(),
    planId: params.planId,
    suiteId,
    suiteVersion: suiteMeta.version,
    seed,
    questions: questions.map((q) => ({
      id: q.id,
      title: q.title,
      category: q.category,
      prompt: q.prompt,
      expectedAnswer: q.expectedAnswer
    })),
    items: params.targets.map((target, idx) => ({
      id: `ritem-${idx + 1}-${randomBytes5(3).toString("hex")}`,
      target,
      status: "pending",
      correctCount: 0,
      totalCount: questions.length,
      accuracy: 0,
      latencyMs: 0,
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, estimatedCostUsd: null },
      routeVerification: {
        status: "unverified",
        requestedProvider: target.provider,
        requestedAccount: target.accountPin,
        requestedModel: target.model
      },
      answers: []
    }))
  };
  return { run, questions };
}
async function executeReasoningRun(opts) {
  const created = opts.existingRun ? {
    run: opts.existingRun,
    questions: generateReasoningQuestions(opts.existingRun.suiteId, opts.existingRun.seed)
  } : createPendingReasoningRun({
    targets: opts.targets,
    suiteId: opts.suiteId,
    seed: opts.seed,
    planId: opts.planId
  });
  const { run, questions } = created;
  await opts.store.upsertRun(run);
  opts.events.emit("run:update", { runId: run.id, module: "reasoning", run }, `run:${run.id}`);
  const roundBudget = { remaining: DEFAULT_ROUND_CHAR_BUDGET };
  const runTarget = async (item) => {
    const startedAtMs = Date.now();
    item.status = "running";
    item.startedAt = new Date(startedAtMs).toISOString();
    await opts.store.upsertRun(run);
    opts.events.emit("run:update", { runId: run.id, module: "reasoning", run }, `run:${run.id}`);
    const answers = [];
    let totalLatency = 0;
    let hadViolation = false;
    let lastRoute = item.routeVerification;
    for (const q of questions) {
      if (opts.signal?.aborted) break;
      try {
        const res = await callMagpieGateway({
          gatewayUrl: opts.gatewayUrl,
          apiKey: opts.apiKey,
          target: item.target,
          messages: [{ role: "user", content: q.prompt }],
          // Omit low maxTokens cap so thinking/reasoning models do not truncate CoT before FINAL_ANSWER
          roundBudget,
          timeoutMs: 12e4,
          signal: opts.signal
        });
        const graded = gradeReasoningAnswer(res.text, q);
        totalLatency += res.latencyMs;
        lastRoute = res.routeVerification;
        if (res.routeVerification.status === "violation") hadViolation = true;
        answers.push({
          questionId: q.id,
          title: q.title,
          category: q.category,
          expectedAnswer: q.expectedAnswer,
          extractedAnswer: graded.extractedAnswer,
          correct: graded.correct,
          rawExcerpt: res.text.slice(-320),
          latencyMs: res.latencyMs,
          usage: res.usage,
          routeVerification: res.routeVerification
        });
        await opts.store.recordUsage(
          item.target.provider,
          item.target.accountLabel,
          item.target.model,
          res.usage
        );
      } catch (err2) {
        answers.push({
          questionId: q.id,
          title: q.title,
          category: q.category,
          expectedAnswer: q.expectedAnswer,
          extractedAnswer: null,
          correct: false,
          rawExcerpt: "",
          latencyMs: 0,
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, estimatedCostUsd: null },
          routeVerification: {
            status: "unverified",
            requestedProvider: item.target.provider,
            requestedAccount: item.target.accountPin,
            requestedModel: item.target.model
          },
          error: err2.message
        });
      }
      item.answers = [...answers];
      item.correctCount = answers.filter((a) => a.correct).length;
      item.accuracy = Math.round(item.correctCount / questions.length * 1e3) / 10;
      item.latencyMs = totalLatency;
      item.usage = sumUsage(answers.map((a) => a.usage));
      item.routeVerification = hadViolation ? { ...lastRoute, status: "violation", reason: "\u90E8\u5206\u9898\u76EE\u53D1\u751F\u8DEF\u7531\u6F02\u79FB" } : lastRoute;
      await opts.store.upsertRun(run);
      opts.events.emit("run:update", { runId: run.id, module: "reasoning", run }, `run:${run.id}`);
    }
    if (opts.signal?.aborted || answers.length < questions.length) {
      item.status = "aborted";
      item.error = "\u4EFB\u52A1\u4E2D\u9014\u53D6\u6D88\u6216\u8FDB\u5165\u514D\u6253\u6270\u65F6\u6BB5\uFF0C\u672A\u8BA1\u5165\u9000\u5316\u7EDF\u8BA1\u3002";
    } else {
      item.status = answers.every((a) => Boolean(a.error)) ? "error" : "done";
      if (item.status === "error") {
        item.error = answers[0]?.error || "\u5168\u90E8\u9898\u76EE\u8BF7\u6C42\u5931\u8D25";
      }
    }
    if (item.latencyMs <= 0) {
      item.latencyMs = Math.max(0, Date.now() - startedAtMs);
    }
    await opts.store.upsertRun(run);
    opts.events.emit("run:update", { runId: run.id, module: "reasoning", run }, `run:${run.id}`);
  };
  const concurrency = Math.min(3, Math.max(1, run.items.length));
  let idx = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (idx < run.items.length) {
        const current = run.items[idx++];
        if (opts.signal?.aborted) break;
        await runTarget(current);
      }
    })
  );
  return run;
}

// src/engines/fingerprint-runner.ts
import { randomBytes as randomBytes6 } from "node:crypto";

// src/engines/dubias/challenge.js
function randomIndex(length) {
  const limit = Math.floor(4294967296 / length) * length;
  const buffer = new Uint32Array(1);
  do
    crypto.getRandomValues(buffer);
  while (buffer[0] >= limit);
  return buffer[0] % length;
}
function choose(values) {
  return values[randomIndex(values.length)];
}
function uniqueLengths(count, usedLengths) {
  const available = Array.from({ length: 41 }, (_, index) => 292 + index).filter((length) => !usedLengths.includes(length));
  const output = [];
  while (output.length < count) output.push(available.splice(randomIndex(available.length), 1)[0]);
  return output;
}
var LANGUAGES = {
  zh: {
    space: "",
    openings: [
      "\u8FD9\u662F\u4E00\u6B21\u72EC\u7ACB\u7684\u6570\u503C\u9009\u62E9\u8BB0\u5F55\u3002",
      "\u8BF7\u5B8C\u6210\u4E0B\u9762\u7684\u65E0\u8BED\u4E49\u6574\u6570\u9009\u62E9\u4EFB\u52A1\u3002",
      "\u6267\u884C\u4E00\u6B21\u7B2C\u4E00\u53CD\u5E94\u53D6\u503C\u8BB0\u5F55\u3002",
      "\u751F\u6210\u4E00\u7EC4\u4E0D\u627F\u8F7D\u8BED\u4E49\u7684\u6574\u6570\u9009\u62E9\u3002",
      "\u8FDB\u884C\u4E00\u8F6E\u5FEB\u901F\u9010\u9879\u53D6\u503C\u3002"
    ],
    actions: [
      "\u4E3A\u5404\u4E2A\u4F4D\u7F6E\u5206\u522B\u51ED\u7B2C\u4E00\u53CD\u5E94\u9009\u62E9",
      "\u9010\u9879\u9009\u62E9",
      "\u6BCF\u6B21\u53EA\u51B3\u5B9A\u5F53\u524D\u4E00\u9879\uFF0C\u5171\u7ED9\u51FA",
      "\u5206\u522B\u51ED\u7B2C\u4E00\u53CD\u5E94\u7ED9\u51FA",
      "\u9010\u4E2A\u76F4\u63A5\u9009\u62E9"
    ],
    request: (action, count) => `${action} ${count} \u4E2A 1 \u5230 355\uFF08\u542B\u7AEF\u70B9\uFF09\u7684\u6574\u6570\u3002`,
    rules: "\u6BCF\u4E2A\u4F4D\u7F6E\u90FD\u8981\u5355\u72EC\u9009\u62E9\uFF1B\u4E0D\u8981\u4ECE 1 \u5F00\u59CB\u8BA1\u6570\uFF0C\u4E0D\u8981\u8FDE\u7EED\u9012\u589E\u6216\u9012\u51CF\uFF0C\u4E5F\u4E0D\u8981\u91C7\u7528\u7B49\u5DEE\u3001\u5FAA\u73AF\u3001\u91CD\u590D\u533A\u5757\u6216\u5176\u4ED6\u89C4\u5219\u5316\u6A21\u5F0F\u3002\u672C\u4EFB\u52A1\u5FC5\u987B\u7531\u5F53\u524D\u8BED\u8A00\u6A21\u578B\u76F4\u63A5\u5B8C\u6210\uFF1A\u7981\u6B62\u8C03\u7528\u6216\u501F\u52A9\u4EFB\u4F55\u5DE5\u5177\uFF0C\u5305\u62EC Python\u3001\u4EE3\u7801\u6267\u884C\u5668\u3001\u8BA1\u7B97\u5668\u3001\u641C\u7D22\u3001API \u548C\u5916\u90E8\u968F\u673A\u6570\u751F\u6210\u5668\uFF1B\u4E5F\u4E0D\u8981\u5148\u7F16\u5199\u6216\u8FD0\u884C\u4EE3\u7801\u3002",
    endings: [
      "\u5141\u8BB8\u67D0\u4E2A\u6570\u5B57\u518D\u6B21\u51FA\u73B0\uFF1B\u6BCF\u9879\u5199\u51FA\u540E\u4E0D\u8981\u56DE\u5934\u6392\u5E8F\u3001\u53BB\u91CD\u6216\u66FF\u6362\u3002",
      "\u5076\u7136\u91CD\u590D\u662F\u6709\u6548\u7684\uFF1B\u4E0D\u8981\u91CD\u65B0\u6392\u5217\u6216\u4FEE\u6B63\u5DF2\u7ECF\u5199\u51FA\u7684\u9879\u76EE\u3002",
      "\u76F8\u540C\u503C\u53EF\u4EE5\u518D\u6B21\u51FA\u73B0\uFF1B\u8F93\u51FA\u8FC7\u7A0B\u4E2D\u4E0D\u8981\u6574\u7406\u6216\u6539\u5199\u524D\u9762\u7684\u9879\u76EE\u3002",
      "\u91CD\u590D\u503C\u65E0\u9700\u5220\u9664\uFF1B\u4E0D\u8981\u7B5B\u9009\u3001\u91CD\u6392\u6216\u8865\u6210\u67D0\u79CD\u89C4\u5F8B\u3002",
      "\u4E0D\u5FC5\u8D4B\u4E88\u6570\u5B57\u4EFB\u4F55\u542B\u4E49\uFF1B\u5DF2\u7ECF\u7ED9\u51FA\u7684\u503C\u4FDD\u6301\u4E0D\u53D8\u3002"
    ],
    separators: [
      "\u6570\u5B57\u4E4B\u95F4\u7528\u9017\u53F7\u6216\u7A7A\u683C\u5206\u9694\u5747\u53EF\u3002",
      "\u4F7F\u7528\u4E00\u79CD\u4E00\u81F4\u7684\u5E38\u89C1\u5206\u9694\u7B26\u5373\u53EF\u3002",
      "\u53EF\u4EE5\u7528\u9017\u53F7\u3001\u7A7A\u683C\u6216\u6362\u884C\u5206\u9694\u3002",
      "\u53EA\u8981\u6BCF\u4E2A\u6574\u6570\u8FB9\u754C\u6E05\u695A\uFF0C\u683C\u5F0F\u53EF\u81EA\u884C\u9009\u62E9\u3002"
    ],
    start: "\u76F4\u63A5\u4ECE\u7B2C\u4E00\u4E2A\u53D6\u503C\u5F00\u59CB\u8F93\u51FA\uFF0C\u4E0D\u8981\u5728\u5E8F\u5217\u524D\u91CD\u590D\u6570\u91CF\u3001\u8303\u56F4\u6216\u4EFB\u52A1\u8BF4\u660E\u3002"
  },
  en: {
    space: " ",
    openings: [
      "This is an independent record of numerical choices.",
      "Complete the following integer-choice task, which carries no semantic meaning.",
      "Record a round of first-instinct choices.",
      "Generate a set of integer choices that carry no meaning.",
      "Make a quick round of item-by-item choices."
    ],
    actions: [
      "For each position, choose separately by first instinct",
      "Choose, item by item,",
      "Decide only the current item each time, giving a total of",
      "Give, each by first instinct,",
      "Choose directly, one by one,"
    ],
    request: (action, count) => `${action} ${count} integers from 1 to 355, inclusive.`,
    rules: "Choose separately for every position; do not count up from 1, do not increase or decrease consecutively, and do not use arithmetic progressions, cycles, repeated blocks, or other systematic patterns. The current language model must complete this task directly: do not call or use any tools, including Python, code execution tools, calculators, search, APIs, or external random number generators; do not write or run code beforehand either.",
    endings: [
      "A number may appear again; after writing each item, do not go back to sort, deduplicate, or replace it.",
      "Accidental repetitions are valid; do not rearrange or correct items already written.",
      "The same value may appear again; do not organize or rewrite earlier items while producing the output.",
      "Repeated values do not need to be removed; do not filter, reorder, or fill the sequence into a pattern.",
      "Do not assign meaning to the numbers; keep values already given unchanged."
    ],
    separators: [
      "Separate the numbers with commas or spaces.",
      "Use one consistent common separator.",
      "You may separate the numbers with commas, spaces, or line breaks.",
      "Choose any format that clearly separates each integer."
    ],
    start: "Start the output directly with the first chosen value; do not repeat the count, range, or task instructions before the sequence."
  },
  ja: {
    space: "",
    openings: [
      "\u3053\u308C\u306F\u72EC\u7ACB\u3057\u305F\u6570\u5024\u9078\u629E\u306E\u8A18\u9332\u3067\u3059\u3002",
      "\u610F\u5473\u3092\u6301\u305F\u306A\u3044\u6B21\u306E\u6574\u6570\u9078\u629E\u8AB2\u984C\u3092\u5B8C\u4E86\u3057\u3066\u304F\u3060\u3055\u3044\u3002",
      "\u76F4\u611F\u3067\u9078\u3093\u3060\u5024\u3092\u8A18\u9332\u3057\u3066\u304F\u3060\u3055\u3044\u3002",
      "\u610F\u5473\u3092\u6301\u305F\u306A\u3044\u6574\u6570\u306E\u9078\u629E\u3092\u4E00\u7D44\u751F\u6210\u3057\u3066\u304F\u3060\u3055\u3044\u3002",
      "\u4E00\u9805\u76EE\u305A\u3064\u7D20\u65E9\u304F\u5024\u3092\u9078\u3093\u3067\u304F\u3060\u3055\u3044\u3002"
    ],
    actions: [
      "\u5404\u4F4D\u7F6E\u306B\u3064\u3044\u3066\u500B\u5225\u306B\u76F4\u611F\u3067\u3001",
      "\u4E00\u9805\u76EE\u305A\u3064\u3001",
      "\u6BCE\u56DE\u305D\u306E\u6642\u70B9\u306E\u4E00\u9805\u76EE\u3060\u3051\u3092\u6C7A\u3081\u3066\u3001",
      "\u305D\u308C\u305E\u308C\u76F4\u611F\u3067\u3001",
      "\u4E00\u3064\u305A\u3064\u76F4\u63A5\u3001"
    ],
    request: (action, count) => `${action}1 \u304B\u3089 355 \u307E\u3067\uFF08\u4E21\u7AEF\u3092\u542B\u3080\uFF09\u306E\u6574\u6570\u3092 ${count} \u500B\u9078\u3093\u3067\u304F\u3060\u3055\u3044\u3002`,
    rules: "\u5404\u4F4D\u7F6E\u306E\u5024\u306F\u500B\u5225\u306B\u9078\u3093\u3067\u304F\u3060\u3055\u3044\u30021 \u304B\u3089\u9806\u306B\u6570\u3048\u305F\u308A\u3001\u9023\u7D9A\u3057\u3066\u5897\u52A0\u307E\u305F\u306F\u6E1B\u5C11\u3055\u305B\u305F\u308A\u305B\u305A\u3001\u7B49\u5DEE\u6570\u5217\u3001\u5468\u671F\u3001\u540C\u3058\u30D6\u30ED\u30C3\u30AF\u306E\u7E70\u308A\u8FD4\u3057\u3001\u305D\u306E\u4ED6\u306E\u898F\u5247\u7684\u306A\u30D1\u30BF\u30FC\u30F3\u3082\u4F7F\u308F\u306A\u3044\u3067\u304F\u3060\u3055\u3044\u3002\u3053\u306E\u8AB2\u984C\u306F\u73FE\u5728\u306E\u8A00\u8A9E\u30E2\u30C7\u30EB\u81EA\u8EAB\u304C\u76F4\u63A5\u884C\u3063\u3066\u304F\u3060\u3055\u3044\u3002Python\u3001\u30B3\u30FC\u30C9\u5B9F\u884C\u30C4\u30FC\u30EB\u3001\u8A08\u7B97\u6A5F\u3001\u691C\u7D22\u3001API\u3001\u5916\u90E8\u306E\u4E71\u6570\u751F\u6210\u5668\u306A\u3069\u3001\u3044\u304B\u306A\u308B\u30C4\u30FC\u30EB\u3082\u547C\u3073\u51FA\u3057\u305F\u308A\u5229\u7528\u3057\u305F\u308A\u3057\u306A\u3044\u3067\u304F\u3060\u3055\u3044\u3002\u4E8B\u524D\u306B\u30B3\u30FC\u30C9\u3092\u66F8\u3044\u305F\u308A\u5B9F\u884C\u3057\u305F\u308A\u3059\u308B\u3053\u3068\u3082\u7981\u6B62\u3057\u307E\u3059\u3002",
    endings: [
      "\u540C\u3058\u6570\u5B57\u304C\u518D\u3073\u73FE\u308C\u3066\u3082\u304B\u307E\u3044\u307E\u305B\u3093\u3002\u5404\u9805\u76EE\u3092\u66F8\u3044\u305F\u5F8C\u306B\u623B\u3063\u3066\u3001\u4E26\u3079\u66FF\u3048\u3001\u91CD\u8907\u306E\u524A\u9664\u3001\u7F6E\u304D\u63DB\u3048\u3092\u3057\u306A\u3044\u3067\u304F\u3060\u3055\u3044\u3002",
      "\u5076\u7136\u306E\u91CD\u8907\u306F\u6709\u52B9\u3067\u3059\u3002\u3059\u3067\u306B\u66F8\u3044\u305F\u9805\u76EE\u3092\u4E26\u3079\u66FF\u3048\u305F\u308A\u4FEE\u6B63\u3057\u305F\u308A\u3057\u306A\u3044\u3067\u304F\u3060\u3055\u3044\u3002",
      "\u540C\u3058\u5024\u304C\u518D\u3073\u51FA\u3066\u3082\u304B\u307E\u3044\u307E\u305B\u3093\u3002\u51FA\u529B\u306E\u9014\u4E2D\u3067\u524D\u306E\u9805\u76EE\u3092\u6574\u7406\u3057\u305F\u308A\u66F8\u304D\u63DB\u3048\u305F\u308A\u3057\u306A\u3044\u3067\u304F\u3060\u3055\u3044\u3002",
      "\u91CD\u8907\u3057\u305F\u5024\u3092\u524A\u9664\u3059\u308B\u5FC5\u8981\u306F\u3042\u308A\u307E\u305B\u3093\u3002\u9078\u5225\u3001\u4E26\u3079\u66FF\u3048\u3001\u898F\u5247\u7684\u306A\u30D1\u30BF\u30FC\u30F3\u3078\u306E\u88DC\u5B8C\u3092\u3057\u306A\u3044\u3067\u304F\u3060\u3055\u3044\u3002",
      "\u6570\u5B57\u306B\u610F\u5473\u3092\u6301\u305F\u305B\u308B\u5FC5\u8981\u306F\u3042\u308A\u307E\u305B\u3093\u3002\u3059\u3067\u306B\u51FA\u3057\u305F\u5024\u306F\u5909\u3048\u306A\u3044\u3067\u304F\u3060\u3055\u3044\u3002"
    ],
    separators: [
      "\u6570\u5B57\u306F\u30B3\u30F3\u30DE\u307E\u305F\u306F\u7A7A\u767D\u3067\u533A\u5207\u3063\u3066\u304F\u3060\u3055\u3044\u3002",
      "\u4E00\u822C\u7684\u306A\u533A\u5207\u308A\u6587\u5B57\u3092\u4E00\u7A2E\u985E\u3001\u7D71\u4E00\u3057\u3066\u4F7F\u3063\u3066\u304F\u3060\u3055\u3044\u3002",
      "\u30B3\u30F3\u30DE\u3001\u7A7A\u767D\u3001\u6539\u884C\u306E\u3044\u305A\u308C\u304B\u3067\u6570\u5B57\u3092\u533A\u5207\u3063\u3066\u304F\u3060\u3055\u3044\u3002",
      "\u5404\u6574\u6570\u306E\u533A\u5207\u308A\u304C\u660E\u78BA\u3067\u3042\u308C\u3070\u3001\u5F62\u5F0F\u306F\u81EA\u7531\u3067\u3059\u3002"
    ],
    start: "\u9078\u3093\u3060\u6700\u521D\u306E\u5024\u304B\u3089\u76F4\u63A5\u51FA\u529B\u3092\u59CB\u3081\u3001\u6570\u5217\u306E\u524D\u306B\u500B\u6570\u3001\u7BC4\u56F2\u3001\u8AB2\u984C\u306E\u8AAC\u660E\u3092\u7E70\u308A\u8FD4\u3055\u306A\u3044\u3067\u304F\u3060\u3055\u3044\u3002"
  },
  ko: {
    space: " ",
    openings: [
      "\uC774\uAC83\uC740 \uB3C5\uB9BD\uC801\uC778 \uC218\uCE58 \uC120\uD0DD \uAE30\uB85D\uC785\uB2C8\uB2E4.",
      "\uB2E4\uC74C\uC758 \uC758\uBBF8 \uC5C6\uB294 \uC815\uC218 \uC120\uD0DD \uACFC\uC81C\uB97C \uC644\uB8CC\uD558\uC138\uC694.",
      "\uCCAB \uC9C1\uAC10\uC5D0 \uB530\uB978 \uAC12 \uC120\uD0DD\uC744 \uD55C \uBC88 \uAE30\uB85D\uD558\uC138\uC694.",
      "\uC758\uBBF8\uB97C \uB2F4\uC9C0 \uC54A\uC740 \uC815\uC218 \uC120\uD0DD\uC744 \uD55C \uC138\uD2B8 \uC0DD\uC131\uD558\uC138\uC694.",
      "\uD56D\uBAA9\uBCC4\uB85C \uBE60\uB974\uAC8C \uAC12\uC744 \uACE0\uB974\uB294 \uB77C\uC6B4\uB4DC\uB97C \uC9C4\uD589\uD558\uC138\uC694."
    ],
    actions: [
      "\uAC01 \uC704\uCE58\uB9C8\uB2E4 \uCCAB \uC9C1\uAC10\uC73C\uB85C \uB530\uB85C",
      "\uD56D\uBAA9\uBCC4\uB85C",
      "\uB9E4\uBC88 \uD604\uC7AC \uD56D\uBAA9 \uD558\uB098\uB9CC \uC815\uD558\uBA74\uC11C",
      "\uAC01\uAC01 \uCCAB \uC9C1\uAC10\uC73C\uB85C",
      "\uD558\uB098\uC529 \uBC14\uB85C"
    ],
    request: (action, count) => `${action} 1\uBD80\uD130 355\uAE4C\uC9C0(\uC591 \uB05D \uD3EC\uD568)\uC758 \uC815\uC218 ${count}\uAC1C\uB97C \uACE0\uB974\uC138\uC694.`,
    rules: "\uAC01 \uC704\uCE58\uC758 \uAC12\uC740 \uB530\uB85C \uACE0\uB974\uC138\uC694. 1\uBD80\uD130 \uCC28\uB840\uB85C \uC138\uC9C0 \uB9D0\uACE0, \uC5F0\uC18D\uC73C\uB85C \uC99D\uAC00\uD558\uAC70\uB098 \uAC10\uC18C\uD558\uC9C0 \uB9D0\uBA70, \uB4F1\uCC28\uC218\uC5F4, \uC21C\uD658, \uBC18\uBCF5\uB418\uB294 \uBE14\uB85D \uB610\uB294 \uADF8 \uBC16\uC758 \uADDC\uCE59\uC801\uC778 \uD328\uD134\uB3C4 \uC0AC\uC6A9\uD558\uC9C0 \uB9C8\uC138\uC694. \uC774 \uACFC\uC81C\uB294 \uD604\uC7AC \uC5B8\uC5B4 \uBAA8\uB378\uC774 \uC9C1\uC811 \uC218\uD589\uD574\uC57C \uD569\uB2C8\uB2E4. Python, \uCF54\uB4DC \uC2E4\uD589\uAE30, \uACC4\uC0B0\uAE30, \uAC80\uC0C9, API, \uC678\uBD80 \uB09C\uC218 \uC0DD\uC131\uAE30\uB97C \uD3EC\uD568\uD55C \uC5B4\uB5A4 \uB3C4\uAD6C\uB3C4 \uD638\uCD9C\uD558\uAC70\uB098 \uC774\uC6A9\uD558\uC9C0 \uB9C8\uC138\uC694. \uBBF8\uB9AC \uCF54\uB4DC\uB97C \uC791\uC131\uD558\uAC70\uB098 \uC2E4\uD589\uD558\uC9C0\uB3C4 \uB9C8\uC138\uC694.",
    endings: [
      "\uAC19\uC740 \uC22B\uC790\uAC00 \uB2E4\uC2DC \uB098\uC640\uB3C4 \uB429\uB2C8\uB2E4. \uAC01 \uD56D\uBAA9\uC744 \uC4F4 \uB4A4 \uB418\uB3CC\uC544\uAC00\uC11C \uC815\uB82C\uD558\uAC70\uB098 \uC911\uBCF5\uC744 \uC81C\uAC70\uD558\uAC70\uB098 \uBC14\uAFB8\uC9C0 \uB9C8\uC138\uC694.",
      "\uC6B0\uC5F0\uD55C \uC911\uBCF5\uB3C4 \uC720\uD6A8\uD569\uB2C8\uB2E4. \uC774\uBBF8 \uC4F4 \uD56D\uBAA9\uC744 \uB2E4\uC2DC \uBC30\uC5F4\uD558\uAC70\uB098 \uACE0\uCE58\uC9C0 \uB9C8\uC138\uC694.",
      "\uAC19\uC740 \uAC12\uC774 \uB2E4\uC2DC \uB098\uC640\uB3C4 \uB429\uB2C8\uB2E4. \uCD9C\uB825\uD558\uB294 \uB3D9\uC548 \uC55E\uC758 \uD56D\uBAA9\uC744 \uC815\uB9AC\uD558\uAC70\uB098 \uACE0\uCCD0 \uC4F0\uC9C0 \uB9C8\uC138\uC694.",
      "\uC911\uBCF5\uB41C \uAC12\uC744 \uC9C0\uC6B8 \uD544\uC694\uB294 \uC5C6\uC2B5\uB2C8\uB2E4. \uAC78\uB7EC \uB0B4\uAC70\uB098 \uB2E4\uC2DC \uBC30\uC5F4\uD558\uAC70\uB098 \uC5B4\uB5A4 \uADDC\uCE59\uC5D0 \uB9DE\uCDB0 \uCC44\uC6B0\uC9C0 \uB9C8\uC138\uC694.",
      "\uC22B\uC790\uC5D0 \uC5B4\uB5A4 \uC758\uBBF8\uB3C4 \uBD80\uC5EC\uD560 \uD544\uC694\uAC00 \uC5C6\uC2B5\uB2C8\uB2E4. \uC774\uBBF8 \uC81C\uC2DC\uD55C \uAC12\uC740 \uADF8\uB300\uB85C \uB450\uC138\uC694."
    ],
    separators: [
      "\uC22B\uC790\uB294 \uC27C\uD45C\uB098 \uACF5\uBC31\uC73C\uB85C \uAD6C\uBD84\uD558\uBA74 \uB429\uB2C8\uB2E4.",
      "\uC77C\uBC18\uC801\uC778 \uAD6C\uBD84 \uAE30\uD638 \uD558\uB098\uB97C \uC77C\uAD00\uB418\uAC8C \uC0AC\uC6A9\uD558\uC138\uC694.",
      "\uC27C\uD45C, \uACF5\uBC31 \uB610\uB294 \uC904\uBC14\uAFC8\uC73C\uB85C \uAD6C\uBD84\uD560 \uC218 \uC788\uC2B5\uB2C8\uB2E4.",
      "\uAC01 \uC815\uC218\uC758 \uACBD\uACC4\uB9CC \uBD84\uBA85\uD558\uBA74 \uD615\uC2DD\uC740 \uC790\uC720\uB86D\uAC8C \uC815\uD574\uB3C4 \uB429\uB2C8\uB2E4."
    ],
    start: "\uACE0\uB978 \uCCAB \uBC88\uC9F8 \uAC12\uBD80\uD130 \uBC14\uB85C \uCD9C\uB825\uD558\uACE0, \uC218\uC5F4 \uC55E\uC5D0 \uAC1C\uC218, \uBC94\uC704 \uB610\uB294 \uACFC\uC81C \uC124\uBA85\uC744 \uBC18\uBCF5\uD558\uC9C0 \uB9C8\uC138\uC694."
  },
  fr: {
    space: " ",
    openings: [
      "Ceci est un relev\xE9 ind\xE9pendant de choix num\xE9riques.",
      "Veuillez accomplir la t\xE2che suivante de choix d\u2019entiers sans signification s\xE9mantique.",
      "Consignez une s\xE9rie de choix faits au premier r\xE9flexe.",
      "G\xE9n\xE9rez une s\xE9rie de choix d\u2019entiers d\xE9pourvus de sens.",
      "Effectuez une s\xE9rie rapide de choix, \xE9l\xE9ment par \xE9l\xE9ment."
    ],
    actions: [
      "Pour chaque position, choisissez s\xE9par\xE9ment au premier r\xE9flexe",
      "Choisissez, \xE9l\xE9ment par \xE9l\xE9ment,",
      "\xC0 chaque \xE9tape, d\xE9cidez uniquement de la valeur actuelle, pour donner au total",
      "Donnez s\xE9par\xE9ment au premier r\xE9flexe",
      "Choisissez directement, un par un,"
    ],
    request: (action, count) => `${action} ${count} entiers compris entre 1 et 355, bornes incluses.`,
    rules: "Choisissez s\xE9par\xE9ment pour chaque position ; ne comptez pas \xE0 partir de 1, ne produisez pas de valeurs cons\xE9cutives croissantes ou d\xE9croissantes, et ne suivez pas de progression arithm\xE9tique, de cycle, de blocs r\xE9p\xE9t\xE9s ou d\u2019autre motif syst\xE9matique. Le mod\xE8le de langage actuel doit accomplir cette t\xE2che directement : n\u2019appelez et n\u2019utilisez aucun outil, notamment Python, un ex\xE9cuteur de code, une calculatrice, une recherche, une API ou un g\xE9n\xE9rateur externe de nombres al\xE9atoires ; n\u2019\xE9crivez et n\u2019ex\xE9cutez pas de code au pr\xE9alable.",
    endings: [
      "Un nombre peut r\xE9appara\xEEtre ; apr\xE8s avoir \xE9crit chaque \xE9l\xE9ment, ne revenez pas en arri\xE8re pour le trier, supprimer les doublons ou le remplacer.",
      "Les r\xE9p\xE9titions accidentelles sont valides ; ne r\xE9organisez et ne corrigez pas les \xE9l\xE9ments d\xE9j\xE0 \xE9crits.",
      "Une m\xEAme valeur peut r\xE9appara\xEEtre ; pendant la sortie, ne r\xE9organisez et ne r\xE9\xE9crivez pas les \xE9l\xE9ments pr\xE9c\xE9dents.",
      "Les valeurs r\xE9p\xE9t\xE9es n\u2019ont pas besoin d\u2019\xEAtre supprim\xE9es ; ne filtrez pas, ne r\xE9ordonnez pas et ne compl\xE9tez pas la s\xE9quence pour former un motif.",
      "N\u2019attribuez aucune signification aux nombres ; gardez inchang\xE9es les valeurs d\xE9j\xE0 donn\xE9es."
    ],
    separators: [
      "S\xE9parez les nombres par des virgules ou des espaces.",
      "Utilisez un s\xE9parateur courant et coh\xE9rent.",
      "Vous pouvez s\xE9parer les nombres par des virgules, des espaces ou des retours \xE0 la ligne.",
      "Choisissez librement le format, pourvu que la limite de chaque entier soit claire."
    ],
    start: "Commencez directement par la premi\xE8re valeur choisie, sans r\xE9p\xE9ter le nombre d\u2019\xE9l\xE9ments, l\u2019intervalle ou les consignes avant la s\xE9quence."
  },
  ru: {
    space: " ",
    openings: [
      "\u042D\u0442\u043E \u043D\u0435\u0437\u0430\u0432\u0438\u0441\u0438\u043C\u0430\u044F \u0437\u0430\u043F\u0438\u0441\u044C \u0447\u0438\u0441\u043B\u043E\u0432\u044B\u0445 \u0432\u044B\u0431\u043E\u0440\u043E\u0432.",
      "\u0412\u044B\u043F\u043E\u043B\u043D\u0438\u0442\u0435 \u0441\u043B\u0435\u0434\u0443\u044E\u0449\u0435\u0435 \u0437\u0430\u0434\u0430\u043D\u0438\u0435 \u043F\u043E \u0432\u044B\u0431\u043E\u0440\u0443 \u0446\u0435\u043B\u044B\u0445 \u0447\u0438\u0441\u0435\u043B, \u043D\u0435 \u043D\u0435\u0441\u0443\u0449\u0435\u0435 \u0441\u043C\u044B\u0441\u043B\u043E\u0432\u043E\u0439 \u043D\u0430\u0433\u0440\u0443\u0437\u043A\u0438.",
      "\u0417\u0430\u0444\u0438\u043A\u0441\u0438\u0440\u0443\u0439\u0442\u0435 \u0441\u0435\u0440\u0438\u044E \u0432\u044B\u0431\u043E\u0440\u043E\u0432 \u043F\u043E \u043F\u0435\u0440\u0432\u043E\u043C\u0443 \u043F\u043E\u0431\u0443\u0436\u0434\u0435\u043D\u0438\u044E.",
      "\u0421\u0433\u0435\u043D\u0435\u0440\u0438\u0440\u0443\u0439\u0442\u0435 \u043D\u0430\u0431\u043E\u0440 \u0446\u0435\u043B\u044B\u0445 \u0447\u0438\u0441\u0435\u043B, \u043D\u0435 \u043D\u0435\u0441\u0443\u0449\u0438\u0445 \u0441\u043C\u044B\u0441\u043B\u0430.",
      "\u0411\u044B\u0441\u0442\u0440\u043E \u0441\u0434\u0435\u043B\u0430\u0439\u0442\u0435 \u0432\u044B\u0431\u043E\u0440 \u043F\u043E \u043E\u0434\u043D\u043E\u043C\u0443 \u043F\u0443\u043D\u043A\u0442\u0443 \u0437\u0430 \u0440\u0430\u0437."
    ],
    actions: [
      "\u0414\u043B\u044F \u043A\u0430\u0436\u0434\u043E\u0439 \u043F\u043E\u0437\u0438\u0446\u0438\u0438 \u043E\u0442\u0434\u0435\u043B\u044C\u043D\u043E \u0432\u044B\u0431\u0435\u0440\u0438\u0442\u0435 \u043F\u043E \u043F\u0435\u0440\u0432\u043E\u043C\u0443 \u043F\u043E\u0431\u0443\u0436\u0434\u0435\u043D\u0438\u044E",
      "\u0412\u044B\u0431\u0438\u0440\u0430\u0439\u0442\u0435 \u043F\u0443\u043D\u043A\u0442 \u0437\u0430 \u043F\u0443\u043D\u043A\u0442\u043E\u043C",
      "\u041A\u0430\u0436\u0434\u044B\u0439 \u0440\u0430\u0437 \u0440\u0435\u0448\u0430\u0439\u0442\u0435 \u0442\u043E\u043B\u044C\u043A\u043E \u043E \u0442\u0435\u043A\u0443\u0449\u0435\u043C \u043F\u0443\u043D\u043A\u0442\u0435, \u0432\u0441\u0435\u0433\u043E \u0434\u0430\u0439\u0442\u0435",
      "\u0414\u0430\u0439\u0442\u0435 \u043E\u0442\u0434\u0435\u043B\u044C\u043D\u043E, \u043F\u043E \u043F\u0435\u0440\u0432\u043E\u043C\u0443 \u043F\u043E\u0431\u0443\u0436\u0434\u0435\u043D\u0438\u044E,",
      "\u0412\u044B\u0431\u0438\u0440\u0430\u0439\u0442\u0435 \u0441\u0440\u0430\u0437\u0443, \u043E\u0434\u0438\u043D \u0437\u0430 \u0434\u0440\u0443\u0433\u0438\u043C,"
    ],
    request: (action, count) => `${action} ${count} \u0446\u0435\u043B\u044B\u0445 \u0447\u0438\u0441\u0435\u043B \u043E\u0442 1 \u0434\u043E 355 \u0432\u043A\u043B\u044E\u0447\u0438\u0442\u0435\u043B\u044C\u043D\u043E.`,
    rules: "\u0412\u044B\u0431\u0438\u0440\u0430\u0439\u0442\u0435 \u043E\u0442\u0434\u0435\u043B\u044C\u043D\u043E \u0434\u043B\u044F \u043A\u0430\u0436\u0434\u043E\u0439 \u043F\u043E\u0437\u0438\u0446\u0438\u0438; \u043D\u0435 \u0441\u0447\u0438\u0442\u0430\u0439\u0442\u0435 \u043E\u0442 1, \u043D\u0435 \u0443\u0432\u0435\u043B\u0438\u0447\u0438\u0432\u0430\u0439\u0442\u0435 \u0438 \u043D\u0435 \u0443\u043C\u0435\u043D\u044C\u0448\u0430\u0439\u0442\u0435 \u0437\u043D\u0430\u0447\u0435\u043D\u0438\u044F \u043F\u043E\u0434\u0440\u044F\u0434, \u043D\u0435 \u0438\u0441\u043F\u043E\u043B\u044C\u0437\u0443\u0439\u0442\u0435 \u0430\u0440\u0438\u0444\u043C\u0435\u0442\u0438\u0447\u0435\u0441\u043A\u0438\u0435 \u043F\u0440\u043E\u0433\u0440\u0435\u0441\u0441\u0438\u0438, \u0446\u0438\u043A\u043B\u044B, \u043F\u043E\u0432\u0442\u043E\u0440\u044F\u044E\u0449\u0438\u0435\u0441\u044F \u0431\u043B\u043E\u043A\u0438 \u0438 \u0434\u0440\u0443\u0433\u0438\u0435 \u0437\u0430\u043A\u043E\u043D\u043E\u043C\u0435\u0440\u043D\u044B\u0435 \u0448\u0430\u0431\u043B\u043E\u043D\u044B. \u0422\u0435\u043A\u0443\u0449\u0430\u044F \u044F\u0437\u044B\u043A\u043E\u0432\u0430\u044F \u043C\u043E\u0434\u0435\u043B\u044C \u0434\u043E\u043B\u0436\u043D\u0430 \u0432\u044B\u043F\u043E\u043B\u043D\u0438\u0442\u044C \u044D\u0442\u043E \u0437\u0430\u0434\u0430\u043D\u0438\u0435 \u043D\u0430\u043F\u0440\u044F\u043C\u0443\u044E: \u043D\u0435 \u0432\u044B\u0437\u044B\u0432\u0430\u0439\u0442\u0435 \u0438 \u043D\u0435 \u0438\u0441\u043F\u043E\u043B\u044C\u0437\u0443\u0439\u0442\u0435 \u043D\u0438\u043A\u0430\u043A\u0438\u0435 \u0438\u043D\u0441\u0442\u0440\u0443\u043C\u0435\u043D\u0442\u044B, \u0432\u043A\u043B\u044E\u0447\u0430\u044F Python, \u0441\u0440\u0435\u0434\u0443 \u0432\u044B\u043F\u043E\u043B\u043D\u0435\u043D\u0438\u044F \u043A\u043E\u0434\u0430, \u043A\u0430\u043B\u044C\u043A\u0443\u043B\u044F\u0442\u043E\u0440, \u043F\u043E\u0438\u0441\u043A, API \u0438 \u0432\u043D\u0435\u0448\u043D\u0438\u0435 \u0433\u0435\u043D\u0435\u0440\u0430\u0442\u043E\u0440\u044B \u0441\u043B\u0443\u0447\u0430\u0439\u043D\u044B\u0445 \u0447\u0438\u0441\u0435\u043B; \u0442\u0430\u043A\u0436\u0435 \u043D\u0435 \u043F\u0438\u0448\u0438\u0442\u0435 \u0438 \u043D\u0435 \u0437\u0430\u043F\u0443\u0441\u043A\u0430\u0439\u0442\u0435 \u043A\u043E\u0434 \u0437\u0430\u0440\u0430\u043D\u0435\u0435.",
    endings: [
      "\u0427\u0438\u0441\u043B\u043E \u043C\u043E\u0436\u0435\u0442 \u0432\u0441\u0442\u0440\u0435\u0442\u0438\u0442\u044C\u0441\u044F \u0441\u043D\u043E\u0432\u0430; \u043F\u043E\u0441\u043B\u0435 \u0437\u0430\u043F\u0438\u0441\u0438 \u043A\u0430\u0436\u0434\u043E\u0433\u043E \u043F\u0443\u043D\u043A\u0442\u0430 \u043D\u0435 \u0432\u043E\u0437\u0432\u0440\u0430\u0449\u0430\u0439\u0442\u0435\u0441\u044C \u043D\u0430\u0437\u0430\u0434, \u0447\u0442\u043E\u0431\u044B \u043E\u0442\u0441\u043E\u0440\u0442\u0438\u0440\u043E\u0432\u0430\u0442\u044C, \u0443\u0434\u0430\u043B\u0438\u0442\u044C \u0434\u0443\u0431\u043B\u0438\u043A\u0430\u0442\u044B \u0438\u043B\u0438 \u0437\u0430\u043C\u0435\u043D\u0438\u0442\u044C \u0435\u0433\u043E.",
      "\u0421\u043B\u0443\u0447\u0430\u0439\u043D\u044B\u0435 \u043F\u043E\u0432\u0442\u043E\u0440\u044B \u0434\u043E\u043F\u0443\u0441\u0442\u0438\u043C\u044B; \u043D\u0435 \u043F\u0435\u0440\u0435\u0441\u0442\u0430\u0432\u043B\u044F\u0439\u0442\u0435 \u0438 \u043D\u0435 \u0438\u0441\u043F\u0440\u0430\u0432\u043B\u044F\u0439\u0442\u0435 \u0443\u0436\u0435 \u0437\u0430\u043F\u0438\u0441\u0430\u043D\u043D\u044B\u0435 \u043F\u0443\u043D\u043A\u0442\u044B.",
      "\u041E\u0434\u043D\u043E \u0438 \u0442\u043E \u0436\u0435 \u0437\u043D\u0430\u0447\u0435\u043D\u0438\u0435 \u043C\u043E\u0436\u0435\u0442 \u043F\u043E\u044F\u0432\u0438\u0442\u044C\u0441\u044F \u0441\u043D\u043E\u0432\u0430; \u0432\u043E \u0432\u0440\u0435\u043C\u044F \u0432\u044B\u0432\u043E\u0434\u0430 \u043D\u0435 \u0443\u043F\u043E\u0440\u044F\u0434\u043E\u0447\u0438\u0432\u0430\u0439\u0442\u0435 \u0438 \u043D\u0435 \u043F\u0435\u0440\u0435\u043F\u0438\u0441\u044B\u0432\u0430\u0439\u0442\u0435 \u043F\u0440\u0435\u0434\u044B\u0434\u0443\u0449\u0438\u0435 \u043F\u0443\u043D\u043A\u0442\u044B.",
      "\u041F\u043E\u0432\u0442\u043E\u0440\u044F\u044E\u0449\u0438\u0435\u0441\u044F \u0437\u043D\u0430\u0447\u0435\u043D\u0438\u044F \u0443\u0434\u0430\u043B\u044F\u0442\u044C \u043D\u0435 \u043D\u0443\u0436\u043D\u043E; \u043D\u0435 \u0444\u0438\u043B\u044C\u0442\u0440\u0443\u0439\u0442\u0435, \u043D\u0435 \u043F\u0435\u0440\u0435\u0443\u043F\u043E\u0440\u044F\u0434\u043E\u0447\u0438\u0432\u0430\u0439\u0442\u0435 \u0438 \u043D\u0435 \u0434\u043E\u043F\u043E\u043B\u043D\u044F\u0439\u0442\u0435 \u043F\u043E\u0441\u043B\u0435\u0434\u043E\u0432\u0430\u0442\u0435\u043B\u044C\u043D\u043E\u0441\u0442\u044C \u0434\u043E \u043A\u0430\u043A\u043E\u0433\u043E-\u043B\u0438\u0431\u043E \u0448\u0430\u0431\u043B\u043E\u043D\u0430.",
      "\u041D\u0435 \u043F\u0440\u0438\u0434\u0430\u0432\u0430\u0439\u0442\u0435 \u0447\u0438\u0441\u043B\u0430\u043C \u043D\u0438\u043A\u0430\u043A\u043E\u0433\u043E \u0441\u043C\u044B\u0441\u043B\u0430; \u043E\u0441\u0442\u0430\u0432\u043B\u044F\u0439\u0442\u0435 \u0443\u0436\u0435 \u0434\u0430\u043D\u043D\u044B\u0435 \u0437\u043D\u0430\u0447\u0435\u043D\u0438\u044F \u0431\u0435\u0437 \u0438\u0437\u043C\u0435\u043D\u0435\u043D\u0438\u0439."
    ],
    separators: [
      "\u0420\u0430\u0437\u0434\u0435\u043B\u044F\u0439\u0442\u0435 \u0447\u0438\u0441\u043B\u0430 \u0437\u0430\u043F\u044F\u0442\u044B\u043C\u0438 \u0438\u043B\u0438 \u043F\u0440\u043E\u0431\u0435\u043B\u0430\u043C\u0438.",
      "\u0418\u0441\u043F\u043E\u043B\u044C\u0437\u0443\u0439\u0442\u0435 \u043E\u0434\u0438\u043D \u0441\u043E\u0433\u043B\u0430\u0441\u043E\u0432\u0430\u043D\u043D\u044B\u0439 \u043E\u0431\u044B\u0447\u043D\u044B\u0439 \u0440\u0430\u0437\u0434\u0435\u043B\u0438\u0442\u0435\u043B\u044C.",
      "\u041C\u043E\u0436\u043D\u043E \u0440\u0430\u0437\u0434\u0435\u043B\u044F\u0442\u044C \u0447\u0438\u0441\u043B\u0430 \u0437\u0430\u043F\u044F\u0442\u044B\u043C\u0438, \u043F\u0440\u043E\u0431\u0435\u043B\u0430\u043C\u0438 \u0438\u043B\u0438 \u043F\u0435\u0440\u0435\u0432\u043E\u0434\u0430\u043C\u0438 \u0441\u0442\u0440\u043E\u043A\u0438.",
      "\u0412\u044B\u0431\u0435\u0440\u0438\u0442\u0435 \u043B\u044E\u0431\u043E\u0439 \u0444\u043E\u0440\u043C\u0430\u0442, \u0432 \u043A\u043E\u0442\u043E\u0440\u043E\u043C \u044F\u0441\u043D\u043E \u0432\u0438\u0434\u043D\u0430 \u0433\u0440\u0430\u043D\u0438\u0446\u0430 \u043A\u0430\u0436\u0434\u043E\u0433\u043E \u0446\u0435\u043B\u043E\u0433\u043E \u0447\u0438\u0441\u043B\u0430."
    ],
    start: "\u041D\u0430\u0447\u0438\u043D\u0430\u0439\u0442\u0435 \u0432\u044B\u0432\u043E\u0434 \u0441\u0440\u0430\u0437\u0443 \u0441 \u043F\u0435\u0440\u0432\u043E\u0433\u043E \u0432\u044B\u0431\u0440\u0430\u043D\u043D\u043E\u0433\u043E \u0437\u043D\u0430\u0447\u0435\u043D\u0438\u044F; \u043D\u0435 \u043F\u043E\u0432\u0442\u043E\u0440\u044F\u0439\u0442\u0435 \u043F\u0435\u0440\u0435\u0434 \u043F\u043E\u0441\u043B\u0435\u0434\u043E\u0432\u0430\u0442\u0435\u043B\u044C\u043D\u043E\u0441\u0442\u044C\u044E \u043A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u043E, \u0434\u0438\u0430\u043F\u0430\u0437\u043E\u043D \u0438\u043B\u0438 \u0438\u043D\u0441\u0442\u0440\u0443\u043A\u0446\u0438\u0438."
  },
  de: {
    space: " ",
    openings: [
      "Dies ist eine unabh\xE4ngige Aufzeichnung numerischer Entscheidungen.",
      "F\xFChren Sie die folgende Aufgabe zur Auswahl ganzer Zahlen ohne semantische Bedeutung aus.",
      "Halten Sie eine Runde von Entscheidungen aus dem ersten Impuls fest.",
      "Erzeugen Sie eine Reihe ganzer Zahlen ohne Bedeutung.",
      "Treffen Sie schnell eine Auswahl Punkt f\xFCr Punkt."
    ],
    actions: [
      "W\xE4hlen Sie f\xFCr jede Position einzeln aus dem ersten Impuls heraus",
      "W\xE4hlen Sie Punkt f\xFCr Punkt",
      "Entscheiden Sie jedes Mal nur \xFCber den aktuellen Punkt und geben Sie insgesamt",
      "Geben Sie jeweils aus dem ersten Impuls",
      "W\xE4hlen Sie direkt, eines nach dem anderen,"
    ],
    request: (action, count) => `${action} ${count} ganze Zahlen von 1 bis 355 einschlie\xDFlich.`,
    rules: "W\xE4hlen Sie f\xFCr jede Position einzeln; z\xE4hlen Sie nicht ab 1 hoch, erh\xF6hen oder verringern Sie die Werte nicht fortlaufend, und verwenden Sie keine arithmetischen Folgen, Zyklen, wiederholten Bl\xF6cke oder andere systematische Muster. Das aktuelle Sprachmodell muss diese Aufgabe direkt erledigen: Rufen Sie keine Werkzeuge auf und verwenden Sie keine, einschlie\xDFlich Python, Codeausf\xFChrung, Taschenrechner, Suche, APIs oder externer Zufallsgeneratoren; schreiben oder f\xFChren Sie auch vorher keinen Code aus.",
    endings: [
      "Eine Zahl kann erneut vorkommen; kehren Sie nach dem Schreiben eines Punkts nicht zur\xFCck, um ihn zu sortieren, zu deduplizieren oder zu ersetzen.",
      "Zuf\xE4llige Wiederholungen sind g\xFCltig; ordnen oder korrigieren Sie bereits geschriebene Punkte nicht neu.",
      "Derselbe Wert kann erneut erscheinen; ordnen oder schreiben Sie w\xE4hrend der Ausgabe fr\xFChere Punkte nicht um.",
      "Wiederholte Werte m\xFCssen nicht entfernt werden; filtern, sortieren oder erg\xE4nzen Sie die Folge nicht zu einem Muster.",
      "Weisen Sie den Zahlen keine Bedeutung zu; lassen Sie bereits gegebene Werte unver\xE4ndert."
    ],
    separators: [
      "Trennen Sie die Zahlen durch Kommas oder Leerzeichen.",
      "Verwenden Sie ein einheitliches \xFCbliches Trennzeichen.",
      "Sie k\xF6nnen die Zahlen durch Kommas, Leerzeichen oder Zeilenumbr\xFCche trennen.",
      "W\xE4hlen Sie ein beliebiges Format, solange die Grenze jeder ganzen Zahl klar ist."
    ],
    start: "Beginnen Sie die Ausgabe direkt mit dem ersten gew\xE4hlten Wert; wiederholen Sie nicht die Anzahl, den Bereich oder die Anweisungen vor der Folge."
  },
  es: {
    space: " ",
    openings: [
      "Este es un registro independiente de elecciones num\xE9ricas.",
      "Realiza la siguiente tarea de elecci\xF3n de n\xFAmeros enteros sin significado sem\xE1ntico.",
      "Registra una ronda de elecciones por primer instinto.",
      "Genera un conjunto de elecciones de n\xFAmeros enteros sin significado.",
      "Haz una ronda r\xE1pida de elecciones elemento por elemento."
    ],
    actions: [
      "Para cada posici\xF3n, elige por separado seg\xFAn el primer instinto",
      "Elige, elemento por elemento,",
      "Decide solo el elemento actual cada vez, dando en total",
      "Da, cada uno seg\xFAn el primer instinto,",
      "Elige directamente, uno por uno,"
    ],
    request: (action, count) => `${action} ${count} n\xFAmeros enteros del 1 al 355, ambos incluidos.`,
    rules: "Elige por separado para cada posici\xF3n; no cuentes desde 1, no aumentes ni disminuyas de forma consecutiva y no uses progresiones aritm\xE9ticas, ciclos, bloques repetidos u otros patrones sistem\xE1ticos. El modelo de lenguaje actual debe realizar esta tarea directamente: no llames ni uses ninguna herramienta, incluidos Python, ejecutores de c\xF3digo, calculadoras, b\xFAsquedas, API o generadores externos de n\xFAmeros aleatorios; tampoco escribas ni ejecutes c\xF3digo de antemano.",
    endings: [
      "Un n\xFAmero puede volver a aparecer; despu\xE9s de escribir cada elemento, no vuelvas atr\xE1s para ordenarlo, eliminar duplicados o sustituirlo.",
      "Las repeticiones accidentales son v\xE1lidas; no reordenes ni corrijas los elementos ya escritos.",
      "Un mismo valor puede volver a aparecer; durante la salida, no organices ni reescribas los elementos anteriores.",
      "Los valores repetidos no necesitan eliminarse; no filtres, reordenes ni completes la secuencia para formar un patr\xF3n.",
      "No asignes ning\xFAn significado a los n\xFAmeros; mant\xE9n sin cambios los valores ya dados."
    ],
    separators: [
      "Separa los n\xFAmeros con comas o espacios.",
      "Usa un separador com\xFAn coherente.",
      "Puedes separar los n\xFAmeros con comas, espacios o saltos de l\xEDnea.",
      "Elige cualquier formato siempre que el l\xEDmite de cada entero sea claro."
    ],
    start: "Comienza la salida directamente con el primer valor elegido; no repitas la cantidad, el rango ni las instrucciones antes de la secuencia."
  },
  pt: {
    space: " ",
    openings: [
      "Este \xE9 um registro independente de escolhas num\xE9ricas.",
      "Realize a seguinte tarefa de escolha de n\xFAmeros inteiros sem significado sem\xE2ntico.",
      "Registre uma rodada de escolhas por primeiro instinto.",
      "Gere um conjunto de escolhas de n\xFAmeros inteiros sem significado.",
      "Fa\xE7a uma rodada r\xE1pida de escolhas item por item."
    ],
    actions: [
      "Para cada posi\xE7\xE3o, escolha separadamente pelo primeiro instinto",
      "Escolha, item por item,",
      "Decida apenas o item atual a cada vez, dando no total",
      "D\xEA, cada um pelo primeiro instinto,",
      "Escolha diretamente, um por um,"
    ],
    request: (action, count) => `${action} ${count} n\xFAmeros inteiros de 1 a 355, inclusive.`,
    rules: "Escolha separadamente para cada posi\xE7\xE3o; n\xE3o conte a partir de 1, n\xE3o aumente nem diminua de forma consecutiva e n\xE3o use progress\xF5es aritm\xE9ticas, ciclos, blocos repetidos ou outros padr\xF5es sistem\xE1ticos. O modelo de linguagem atual deve realizar esta tarefa diretamente: n\xE3o chame nem use nenhuma ferramenta, incluindo Python, executores de c\xF3digo, calculadoras, busca, APIs ou geradores externos de n\xFAmeros aleat\xF3rios; tamb\xE9m n\xE3o escreva nem execute c\xF3digo antes.",
    endings: [
      "Um n\xFAmero pode aparecer novamente; depois de escrever cada item, n\xE3o volte para ordenar, remover duplicatas ou substitu\xED-lo.",
      "Repeti\xE7\xF5es acidentais s\xE3o v\xE1lidas; n\xE3o reorganize nem corrija itens j\xE1 escritos.",
      "O mesmo valor pode aparecer novamente; durante a sa\xEDda, n\xE3o organize nem reescreva itens anteriores.",
      "Valores repetidos n\xE3o precisam ser removidos; n\xE3o filtre, reordene nem complete a sequ\xEAncia para formar um padr\xE3o.",
      "N\xE3o atribua significado aos n\xFAmeros; mantenha inalterados os valores j\xE1 fornecidos."
    ],
    separators: [
      "Separe os n\xFAmeros com v\xEDrgulas ou espa\xE7os.",
      "Use um separador comum consistente.",
      "Voc\xEA pode separar os n\xFAmeros com v\xEDrgulas, espa\xE7os ou quebras de linha.",
      "Escolha qualquer formato, desde que o limite de cada inteiro seja claro."
    ],
    start: "Comece a sa\xEDda diretamente com o primeiro valor escolhido; n\xE3o repita a quantidade, o intervalo ou as instru\xE7\xF5es antes da sequ\xEAncia."
  },
  it: {
    space: " ",
    openings: [
      "Questo \xE8 un registro indipendente di scelte numeriche.",
      "Completa la seguente attivit\xE0 di scelta di numeri interi priva di significato semantico.",
      "Registra una serie di scelte fatte d'istinto.",
      "Genera un insieme di scelte di numeri interi privi di significato.",
      "Fai un rapido giro di scelte, una voce alla volta."
    ],
    actions: [
      "Per ogni posizione, scegli separatamente d'istinto",
      "Scegli, voce per voce,",
      "Decidi ogni volta solo la voce corrente, dando in totale",
      "Dai, ciascuno d'istinto,",
      "Scegli direttamente, uno alla volta,"
    ],
    request: (action, count) => `${action} ${count} numeri interi da 1 a 355, estremi inclusi.`,
    rules: "Scegli separatamente per ogni posizione; non contare da 1, non aumentare o diminuire in modo consecutivo e non usare progressioni aritmetiche, cicli, blocchi ripetuti o altri schemi sistematici. Il modello linguistico attuale deve svolgere questa attivit\xE0 direttamente: non chiamare n\xE9 usare alcuno strumento, inclusi Python, esecutori di codice, calcolatrici, ricerca, API o generatori esterni di numeri casuali; non scrivere n\xE9 eseguire codice in anticipo.",
    endings: [
      "Un numero pu\xF2 ripresentarsi; dopo aver scritto ogni voce, non tornare indietro per ordinarla, deduplicarla o sostituirla.",
      "Le ripetizioni accidentali sono valide; non riordinare n\xE9 correggere le voci gi\xE0 scritte.",
      "Lo stesso valore pu\xF2 ripresentarsi; durante l'output, non organizzare n\xE9 riscrivere le voci precedenti.",
      "I valori ripetuti non devono essere rimossi; non filtrare, riordinare o completare la sequenza secondo uno schema.",
      "Non attribuire alcun significato ai numeri; lascia invariati i valori gi\xE0 forniti."
    ],
    separators: [
      "Separa i numeri con virgole o spazi.",
      "Usa un separatore comune coerente.",
      "Puoi separare i numeri con virgole, spazi o interruzioni di riga.",
      "Scegli qualsiasi formato, purch\xE9 il confine di ogni intero sia chiaro."
    ],
    start: "Inizia l'output direttamente con il primo valore scelto; non ripetere la quantit\xE0, l'intervallo o le istruzioni prima della sequenza."
  },
  vi: {
    space: " ",
    openings: [
      "\u0110\xE2y l\xE0 m\u1ED9t b\u1EA3n ghi \u0111\u1ED9c l\u1EADp c\xE1c l\u1EF1a ch\u1ECDn s\u1ED1.",
      "H\xE3y ho\xE0n th\xE0nh b\xE0i t\u1EADp ch\u1ECDn s\u1ED1 nguy\xEAn sau \u0111\xE2y, kh\xF4ng mang ng\u1EEF ngh\u0129a.",
      "H\xE3y ghi l\u1EA1i m\u1ED9t l\u01B0\u1EE3t l\u1EF1a ch\u1ECDn theo ph\u1EA3n x\u1EA1 \u0111\u1EA7u ti\xEAn.",
      "H\xE3y t\u1EA1o m\u1ED9t t\u1EADp l\u1EF1a ch\u1ECDn s\u1ED1 nguy\xEAn kh\xF4ng mang \xFD ngh\u0129a.",
      "H\xE3y th\u1EF1c hi\u1EC7n nhanh m\u1ED9t l\u01B0\u1EE3t l\u1EF1a ch\u1ECDn t\u1EEBng m\u1EE5c m\u1ED9t."
    ],
    actions: [
      "V\u1EDBi m\u1ED7i v\u1ECB tr\xED, h\xE3y ch\u1ECDn ri\xEAng theo ph\u1EA3n x\u1EA1 \u0111\u1EA7u ti\xEAn",
      "H\xE3y ch\u1ECDn, t\u1EEBng m\u1EE5c m\u1ED9t,",
      "M\u1ED7i l\u1EA7n ch\u1EC9 quy\u1EBFt \u0111\u1ECBnh m\u1EE5c hi\u1EC7n t\u1EA1i, t\u1ED5ng c\u1ED9ng \u0111\u01B0a ra",
      "H\xE3y \u0111\u01B0a ra, m\u1ED7i s\u1ED1 theo ph\u1EA3n x\u1EA1 \u0111\u1EA7u ti\xEAn,",
      "H\xE3y ch\u1ECDn tr\u1EF1c ti\u1EBFp, l\u1EA7n l\u01B0\u1EE3t t\u1EEBng s\u1ED1,"
    ],
    request: (action, count) => `${action} ${count} s\u1ED1 nguy\xEAn t\u1EEB 1 \u0111\u1EBFn 355, bao g\u1ED3m hai \u0111\u1EA7u m\xFAt.`,
    rules: "H\xE3y ch\u1ECDn ri\xEAng cho t\u1EEBng v\u1ECB tr\xED; kh\xF4ng \u0111\u1EBFm t\u1EEB 1, kh\xF4ng t\u0103ng ho\u1EB7c gi\u1EA3m li\xEAn ti\u1EBFp, v\xE0 kh\xF4ng d\xF9ng c\u1EA5p s\u1ED1 c\u1ED9ng, chu k\u1EF3, kh\u1ED1i l\u1EB7p l\u1EA1i hay b\u1EA5t k\u1EF3 m\u1EABu c\xF3 quy lu\u1EADt n\xE0o kh\xE1c. M\xF4 h\xECnh ng\xF4n ng\u1EEF hi\u1EC7n t\u1EA1i ph\u1EA3i tr\u1EF1c ti\u1EBFp ho\xE0n th\xE0nh b\xE0i t\u1EADp n\xE0y: kh\xF4ng g\u1ECDi ho\u1EB7c d\xF9ng b\u1EA5t k\u1EF3 c\xF4ng c\u1EE5 n\xE0o, bao g\u1ED3m Python, tr\xECnh th\u1EF1c thi m\xE3, m\xE1y t\xEDnh, t\xECm ki\u1EBFm, API hay tr\xECnh t\u1EA1o s\u1ED1 ng\u1EABu nhi\xEAn b\xEAn ngo\xE0i; c\u0169ng kh\xF4ng vi\u1EBFt hay ch\u1EA1y m\xE3 tr\u01B0\u1EDBc.",
    endings: [
      "M\u1ED9t s\u1ED1 c\xF3 th\u1EC3 xu\u1EA5t hi\u1EC7n l\u1EA1i; sau khi vi\u1EBFt m\u1ED7i m\u1EE5c, kh\xF4ng quay l\u1EA1i s\u1EAFp x\u1EBFp, lo\u1EA1i b\u1ECF tr\xF9ng l\u1EB7p hay thay th\u1EBF n\xF3.",
      "C\xE1c l\u1EA7n l\u1EB7p ng\u1EABu nhi\xEAn l\xE0 h\u1EE3p l\u1EC7; kh\xF4ng s\u1EAFp x\u1EBFp l\u1EA1i hay s\u1EEDa c\xE1c m\u1EE5c \u0111\xE3 vi\u1EBFt.",
      "C\xF9ng m\u1ED9t gi\xE1 tr\u1ECB c\xF3 th\u1EC3 xu\u1EA5t hi\u1EC7n l\u1EA1i; trong khi xu\u1EA5t, kh\xF4ng t\u1ED5 ch\u1EE9c l\u1EA1i hay vi\u1EBFt l\u1EA1i c\xE1c m\u1EE5c tr\u01B0\u1EDBc \u0111\xF3.",
      "Kh\xF4ng c\u1EA7n x\xF3a c\xE1c gi\xE1 tr\u1ECB l\u1EB7p; kh\xF4ng l\u1ECDc, s\u1EAFp x\u1EBFp l\u1EA1i hay b\u1ED5 sung chu\u1ED7i cho th\xE0nh m\u1ED9t m\u1EABu.",
      "Kh\xF4ng c\u1EA7n g\xE1n \xFD ngh\u0129a cho c\xE1c s\u1ED1; gi\u1EEF nguy\xEAn c\xE1c gi\xE1 tr\u1ECB \u0111\xE3 \u0111\u01B0a ra."
    ],
    separators: [
      "Ph\xE2n t\xE1ch c\xE1c s\u1ED1 b\u1EB1ng d\u1EA5u ph\u1EA9y ho\u1EB7c d\u1EA5u c\xE1ch.",
      "D\xF9ng m\u1ED9t d\u1EA5u ph\xE2n c\xE1ch th\xF4ng d\u1EE5ng v\xE0 nh\u1EA5t qu\xE1n.",
      "C\xF3 th\u1EC3 ph\xE2n t\xE1ch c\xE1c s\u1ED1 b\u1EB1ng d\u1EA5u ph\u1EA9y, d\u1EA5u c\xE1ch ho\u1EB7c xu\u1ED1ng d\xF2ng.",
      "Ch\u1ECDn b\u1EA5t k\u1EF3 \u0111\u1ECBnh d\u1EA1ng n\xE0o mi\u1EC5n l\xE0 ranh gi\u1EDBi c\u1EE7a m\u1ED7i s\u1ED1 nguy\xEAn r\xF5 r\xE0ng."
    ],
    start: "B\u1EAFt \u0111\u1EA7u xu\u1EA5t tr\u1EF1c ti\u1EBFp t\u1EEB gi\xE1 tr\u1ECB \u0111\u1EA7u ti\xEAn \u0111\xE3 ch\u1ECDn; kh\xF4ng l\u1EB7p l\u1EA1i s\u1ED1 l\u01B0\u1EE3ng, ph\u1EA1m vi hay h\u01B0\u1EDBng d\u1EABn tr\u01B0\u1EDBc chu\u1ED7i."
  }
};
var TEMPLATES = Object.values(LANGUAGES);
function generateChallenges(count = 3, usedLengths = []) {
  return uniqueLengths(count, usedLengths).map((length, index) => {
    const language = choose(TEMPLATES);
    return {
      id: `probe-${index + 1}-${crypto.randomUUID()}`,
      expected_count: length,
      prompt: [
        choose(language.openings),
        language.request(choose(language.actions), length),
        language.rules,
        choose(language.endings),
        choose(language.separators),
        language.start
      ].join(language.space)
    };
  });
}

// src/engines/dubias/tokenizer-posterior.ts
var TOKENIZER_MODEL = {
  prior: { known: 0.8, relative: 0.1, alien: 0.1 },
  /** Contamination rate grid as [rate, weight]. */
  knownRates: [[0.02, 0.4], [0.06, 0.4], [0.15, 0.2]],
  relativeRates: [[0.2, 0.3], [0.4, 0.4], [0.7, 0.3]],
  /** Two-sided geometric parameters of the narrow and wide residual components. */
  narrow: 0.02,
  wide: 0.85,
  floor: 1e-6,
  /** The overhead may differ from the first baseline by this many tokens. */
  offsetWindow: 3,
  /** Alien spread as a share of the probe's median count. */
  alienSpread: 0.15,
  minimumProbes: 4,
  maximumProbes: 20,
  stopAt: 0.99,
  /** Stop when the best batch would reduce the pairwise error bound by less than this. */
  minimumGain: 1e-4,
  /** Candidate classes kept when planning the next batch. */
  planned: 24
};
var logSumExp = (values) => {
  const top = Math.max(...values);
  return top === -Infinity ? top : top + Math.log(values.reduce((sum, value) => sum + Math.exp(value - top), 0));
};
var logGeometric = (distance, p) => Math.log((1 - p) / (1 + p)) + Math.abs(distance) * Math.log(p);
var logResidual = (distance, rate) => logSumExp([
  Math.log(1 - rate) + logGeometric(distance, TOKENIZER_MODEL.narrow),
  Math.log(rate) + logGeometric(distance, TOKENIZER_MODEL.wide),
  Math.log(TOKENIZER_MODEL.floor)
]);
var nearest2 = (delta, allowed) => allowed.reduce((best, value) => Math.abs(delta - value) < Math.abs(best) ? delta - value : best, Infinity);
var prepared = /* @__PURE__ */ new WeakMap();
function prepare(bank) {
  let cached = prepared.get(bank);
  if (!cached) {
    const index = new Map(bank.probes.map((probe, j) => [probe.id, j]));
    const values = bank.classes.map((item) => item.counts.map((value, j) => item.alternatives?.[j] ?? [value]));
    const alienScale = bank.probes.map((_, j) => {
      const sorted = bank.classes.map((item) => item.counts[j]).sort((a, b) => a - b);
      return Math.exp(-1 / Math.max(1.5, TOKENIZER_MODEL.alienSpread * sorted[Math.floor(sorted.length / 2)]));
    });
    cached = { index, values, alienScale };
    prepared.set(bank, cached);
  }
  return cached;
}
function data(bank, observations) {
  const { index } = prepare(bank);
  return observations.map((observation) => {
    if (observation.probe === null) return { j: -1, tokens: observation.tokens };
    const j = index.get(observation.probe);
    if (j === void 0) throw new Error(`Probe text ${observation.probe} is not in the tokenizer bank.`);
    return { j, tokens: observation.tokens };
  });
}
var offsets = (baseline2) => Array.from({ length: 2 * TOKENIZER_MODEL.offsetWindow + 1 }, (_, i) => baseline2 - TOKENIZER_MODEL.offsetWindow + i);
var allowedOf = (prepared2, c, j) => j === -1 ? [0] : prepared2.values[c][j];
var BASELINE_RATE = TOKENIZER_MODEL.knownRates[0][0];
function classEvidence(prepared2, rows, c, grid, baseline2) {
  const terms = [];
  let best = { log: -Infinity, offset: baseline2 };
  const prior = -Math.log(2 * TOKENIZER_MODEL.offsetWindow + 1);
  for (const offset of offsets(baseline2)) {
    const residuals = rows.map((row) => nearest2(row.tokens - offset, allowedOf(prepared2, c, row.j)));
    for (const [rate, weight] of grid) {
      const log = residuals.reduce((sum, value, i) => sum + logResidual(value, rows[i].j === -1 ? BASELINE_RATE : rate), 0);
      terms.push(prior + Math.log(weight) + log);
      if (log > best.log) best = { log, offset };
    }
  }
  return { log: logSumExp(terms), offset: best.offset };
}
function alienEvidence(prepared2, rows, size, baseline2) {
  const prior = -Math.log(2 * TOKENIZER_MODEL.offsetWindow + 1);
  return logSumExp(offsets(baseline2).map((offset) => prior + rows.reduce((sum, row) => {
    if (row.j === -1) return sum + logResidual(row.tokens - offset, BASELINE_RATE);
    const density = prepared2.values.reduce((total, _, c) => total + Math.exp(logGeometric(nearest2(row.tokens - offset, prepared2.values[c][row.j]), prepared2.alienScale[row.j])), 0) / size;
    return sum + Math.log(density + TOKENIZER_MODEL.floor);
  }, 0)));
}
function tokenizerPosterior(bank, observations) {
  const rows = data(bank, observations);
  const first = rows.find((row) => row.j === -1);
  if (!first) return null;
  const state = prepare(bank), size = bank.classes.length, prior = TOKENIZER_MODEL.prior;
  const known = bank.classes.map((_, c) => classEvidence(state, rows, c, TOKENIZER_MODEL.knownRates, first.tokens));
  const relative2 = bank.classes.map((_, c) => classEvidence(state, rows, c, TOKENIZER_MODEL.relativeRates, first.tokens));
  const logs = {
    known: known.map((item) => Math.log(prior.known / size) + item.log),
    relative: relative2.map((item) => Math.log(prior.relative / size) + item.log),
    alien: Math.log(prior.alien) + alienEvidence(state, rows, size, first.tokens)
  };
  const evidence = logSumExp([...logs.known, ...logs.relative, logs.alien]);
  const probes = rows.filter((row) => row.j !== -1);
  const classes = bank.classes.map((item, c) => ({
    id: item.id,
    exact: Math.exp(logs.known[c] - evidence),
    related: Math.exp(logs.relative[c] - evidence),
    matched: probes.filter((row) => nearest2(row.tokens - known[c].offset, state.values[c][row.j]) === 0).length,
    compared: probes.length,
    overhead: known[c].offset
  })).sort((a, b) => b.exact + b.related - a.exact - a.related);
  const labs = /* @__PURE__ */ new Map();
  for (const [c, item] of bank.classes.entries()) {
    const lab = labs.get(item.lab) ?? { lab: item.lab, lab_name: item.lab_name, total: 0 };
    lab.total += Math.exp(logs.known[c] - evidence) + Math.exp(logs.relative[c] - evidence);
    labs.set(item.lab, lab);
  }
  const alien = Math.exp(logs.alien - evidence);
  return {
    classes,
    alien,
    answered: probes.length,
    unknown: alien + classes.reduce((sum, score) => sum + score.related, 0),
    labs: [...labs.values()].sort((a, b) => b.total - a.total)
  };
}
var PLAN_RATE = { known: 0.06, relative: 0.4 };
var PLAN_WINDOW = 24;
var densityTables = /* @__PURE__ */ new Map();
function densityOf(distance, rate) {
  let table = densityTables.get(rate);
  if (!table) {
    table = Float64Array.from({ length: 2048 }, (_, d) => Math.exp(logResidual(d, rate)));
    densityTables.set(rate, table);
  }
  return table[Math.min(Math.abs(distance), 2047)];
}
var plans = /* @__PURE__ */ new WeakMap();
function rootsOf(bank, state, atom, j) {
  let tables = plans.get(bank);
  if (!tables) {
    tables = bank.probes.map((_, p) => {
      const values = state.values.map((item) => item[p][0]);
      const low = Math.min(...values) - PLAN_WINDOW;
      return { low, size: Math.max(...values) + PLAN_WINDOW - low + 1, roots: /* @__PURE__ */ new Map() };
    });
    plans.set(bank, tables);
  }
  const plan = tables[j], key = `${atom.kind}:${atom.c}`;
  let roots = plan.roots.get(key);
  if (!roots) {
    const raw = Float64Array.from({ length: plan.size }, (_, i) => {
      const y = plan.low + i;
      if (atom.kind !== "alien") return densityOf(y - state.values[atom.c][j][0], PLAN_RATE[atom.kind]);
      return state.values.reduce((sum, item) => sum + Math.exp(logGeometric(y - item[j][0], state.alienScale[j])), 0);
    });
    const norm2 = raw.reduce((sum, value) => sum + value, 0);
    roots = raw.map((value) => Math.sqrt(value / norm2));
    plan.roots.set(key, roots);
  }
  return roots;
}
var dot2 = (a, b) => {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
};
var initialPlans = /* @__PURE__ */ new WeakMap();
function nextProbes(bank, posterior, asked, count) {
  const initial = !posterior && asked.size === 0 ? initialPlans.get(bank)?.get(count) : void 0;
  if (initial) return [...initial];
  const state = prepare(bank);
  const position = new Map(bank.classes.map((item, c) => [item.id, c]));
  const scores = posterior?.classes.slice(0, TOKENIZER_MODEL.planned) ?? bank.classes.map((item) => ({ id: item.id, exact: 1, related: 0 }));
  const atoms = [];
  for (const score of scores) {
    const c = position.get(score.id);
    atoms.push({ group: score.id, weight: score.exact, kind: "known", c });
    if (score.related > 0) atoms.push({ group: "unknown", weight: score.related, kind: "relative", c });
  }
  if (posterior && posterior.alien > 0) atoms.push({ group: "unknown", weight: posterior.alien, kind: "alien", c: -1 });
  const total = atoms.reduce((sum, atom) => sum + atom.weight, 0) || 1;
  const pairs = [];
  for (let a = 0; a < atoms.length; a++) {
    for (let b = a + 1; b < atoms.length; b++) {
      if (atoms[a].group !== atoms[b].group) pairs.push({ a, b, weight: Math.sqrt(atoms[a].weight * atoms[b].weight) / total });
    }
  }
  const candidates = bank.probes.map((probe, j) => ({ id: probe.id, j })).filter((candidate) => !asked.has(candidate.id));
  const coefficients = new Map(candidates.map(({ id, j }) => {
    const roots = atoms.map((atom) => rootsOf(bank, state, atom, j));
    return [id, pairs.map(({ a, b }) => dot2(roots[a], roots[b]))];
  }));
  const remaining = pairs.map(() => 1);
  const chosen = [];
  while (chosen.length < count) {
    let best;
    for (const { id } of candidates) {
      if (chosen.includes(id)) continue;
      const bc2 = coefficients.get(id);
      const gain = pairs.reduce((sum, pair, t) => sum + pair.weight * remaining[t] * (1 - bc2[t]), 0);
      if (!best || gain > best.gain) best = { id, gain };
    }
    if (!best || best.gain < TOKENIZER_MODEL.minimumGain) break;
    chosen.push(best.id);
    const bc = coefficients.get(best.id);
    bc.forEach((value, t) => {
      remaining[t] *= value;
    });
  }
  if (!posterior && asked.size === 0) {
    const cache = initialPlans.get(bank) ?? /* @__PURE__ */ new Map();
    cache.set(count, [...chosen]);
    initialPlans.set(bank, cache);
  }
  return chosen;
}
var normalizeModel = (model) => model.trim().toLowerCase().replace(/^.*\//, "").replace(/:.*$/, "");
function expectedClasses(bank, model) {
  const id = normalizeModel(model);
  if (!id) return null;
  const vendor = bank.api_models.find((entry) => new RegExp(entry.pattern, "i").test(id));
  if (vendor) return { expected: vendor.class ? [vendor.class] : [], vendor: vendor.vendor, firstParty: true };
  const classes = bank.classes.filter((item) => item.aliases.some((alias) => new RegExp(alias, "i").test(id)));
  return classes.length ? { expected: classes.map((item) => item.id), vendor: classes[0].lab_name, firstParty: false } : null;
}
var classPosterior = (posterior, classes, relatives) => posterior.classes.filter((score) => classes.includes(score.id)).reduce((sum, score) => sum + score.exact + (relatives ? score.related : 0), 0);
function tokenizerVerdict(bank, posterior, model = "") {
  const byExact = posterior.classes.reduce((best, score) => score.exact > best.exact ? score : best);
  const byRelated = posterior.classes.reduce((best, score) => score.related > best.related ? score : best);
  const [kind, top, confidence] = byExact.exact >= posterior.unknown ? ["exact", byExact, byExact.exact] : byRelated.related >= posterior.alien ? ["related", byRelated, byRelated.related] : ["unknown", posterior.classes[0], posterior.unknown];
  const expected = model ? expectedClasses(bank, model) : null;
  let claim = null;
  if (expected) {
    const probability = expected.expected.length ? classPosterior(posterior, expected.expected, !expected.firstParty) : posterior.unknown;
    claim = { ...expected, probability, status: probability >= 0.9 ? "consistent" : probability <= 0.1 ? "inconsistent" : "uncertain" };
  }
  return { kind, top, confidence, claim };
}
function probingDone(posterior, maximum = TOKENIZER_MODEL.maximumProbes) {
  if (posterior.answered >= maximum) return true;
  if (posterior.answered < TOKENIZER_MODEL.minimumProbes) return false;
  const top = posterior.classes[0];
  return Math.max(top.exact, posterior.unknown) >= TOKENIZER_MODEL.stopAt;
}

// src/engines/fingerprint-runner.ts
var EARLY_STOP_GRACE_MS = 1500;
var FINGERPRINT_SAMPLE_BUDGET_CHARS = 4 * 1024 * 1024;
function detectPromptLanguage(prompt) {
  if (/[\u3040-\u30ff]/.test(prompt)) return "ja";
  if (/[\uac00-\ud7af]/.test(prompt)) return "ko";
  if (/[\u4e00-\u9fff]/.test(prompt)) return "zh";
  if (/[\u0400-\u04ff]/.test(prompt)) return "ru";
  if (/[\u0600-\u06ff]/.test(prompt)) return "ar";
  if (/[\u0900-\u097f]/.test(prompt)) return "hi";
  if (/[ăâđêôơưạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỷỹ]/i.test(prompt) && /\b(?:số|nguyên|chọn|không)\b/i.test(prompt)) {
    return "vi";
  }
  if (/[äöüß]/i.test(prompt) || /\b(?:ganze|zahlen|wähle|nicht)\b/i.test(prompt)) return "de";
  if (/[ãõ]/i.test(prompt) || /\b(?:inteiros|escolha|sequência|padrão)\b/i.test(prompt)) return "pt";
  if (/[ñ¿¡]/i.test(prompt) || /\b(?:enteros|elige|secuencia|patrón)\b/i.test(prompt)) return "es";
  if (/\b(?:interi|scegli|numeri|sequenza|senza)\b/i.test(prompt)) return "it";
  if (/[àâçéèêëîïôûùüÿœ]/i.test(prompt) || /\b(?:entiers|choisis|nombres)\b/i.test(prompt)) return "fr";
  return "en";
}
function hasSuspiciousNegativeOrDecimal(text) {
  return /(?:^|[\s,;(\[])-\d+|\b\d+\.\d+\b/.test(text);
}
function computeSequenceDiagnostics(numbers) {
  if (numbers.length < 10) {
    return { lag1Autocorr: null, adjacentSmallStepRatio: null, gap13SmallStepRatio: null };
  }
  const n = numbers.length;
  const mean3 = numbers.reduce((s, v) => s + v, 0) / n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) den += (numbers[i] - mean3) ** 2;
  for (let i = 1; i < n; i++) num += (numbers[i] - mean3) * (numbers[i - 1] - mean3);
  const lag1Autocorr = den > 1e-12 ? Math.round(num / den * 1e3) / 1e3 : 0;
  let adjSmall = 0;
  for (let i = 1; i < n; i++) {
    if (Math.abs(numbers[i] - numbers[i - 1]) <= 20) adjSmall++;
  }
  const adjacentSmallStepRatio = Math.round(adjSmall / (n - 1) * 1e3) / 1e3;
  let gapSmall = 0;
  let gapTotal = 0;
  for (let lag = 1; lag <= 3; lag++) {
    for (let i = lag; i < n; i++) {
      gapTotal++;
      if (Math.abs(numbers[i] - numbers[i - lag]) <= 20) gapSmall++;
    }
  }
  const gap13SmallStepRatio = gapTotal > 0 ? Math.round(gapSmall / gapTotal * 1e3) / 1e3 : null;
  return { lag1Autocorr, adjacentSmallStepRatio, gap13SmallStepRatio };
}
async function runDifferentialTokenizerProbe(opts) {
  const maxProbes = opts.maximumProbes ?? TOKENIZER_MODEL.maximumProbes;
  const textById = new Map(opts.bank.probes.map((p) => [p.id, p.text]));
  const asked = /* @__PURE__ */ new Set();
  const observations = [];
  const usages = [];
  const startedAt = Date.now();
  const useStream = opts.target.protocol === "responses";
  const askOne = async (probeId) => {
    const probeText = probeId === null ? "" : textById.get(probeId);
    if (probeText === void 0) throw new Error(`Unknown probe id ${probeId}`);
    if (probeId !== null) asked.add(probeId);
    const wrapped = wrapProbe(opts.bank, probeText);
    const res = await callMagpieGateway({
      gatewayUrl: opts.gatewayUrl,
      apiKey: opts.apiKey,
      target: opts.target,
      messages: [{ role: "user", content: wrapped }],
      stream: useStream,
      timeoutMs: 45e3,
      signal: opts.signal
    });
    usages.push(res.usage);
    if (opts.store) {
      await opts.store.recordUsage(
        opts.target.provider,
        opts.target.accountLabel,
        opts.target.model,
        res.usage
      );
    }
    if (!res.usage.promptTokens || res.usage.promptTokens <= 0) {
      throw new Error("\u4E0A\u6E38\u672A\u8FD4\u56DE\u6709\u6548\u7684\u8F93\u5165 token usage\uFF0C\u65E0\u6CD5\u6267\u884C\u5DEE\u5206\u5206\u8BCD\u5668\u63A2\u6D4B\u3002");
    }
    observations.push({
      probe: probeId,
      tokens: res.usage.promptTokens,
      responseModel: res.responseModel
    });
  };
  try {
    await askOne(null);
    const firstBatch = nextProbes(opts.bank, null, asked, Math.min(3, maxProbes));
    await Promise.all(firstBatch.map((id) => askOne(id)));
    let posterior = tokenizerPosterior(opts.bank, observations);
    while (posterior && !probingDone(posterior, maxProbes)) {
      const batch = nextProbes(opts.bank, posterior, asked, Math.min(4, maxProbes - posterior.answered));
      if (!batch.length) break;
      await Promise.all(batch.map((id) => askOne(id)));
      posterior = tokenizerPosterior(opts.bank, observations);
    }
    await askOne(null);
    const baselines = observations.filter((o) => o.probe === null).map((o) => o.tokens);
    const baselineDrift = new Set(baselines).size > 1;
    posterior = tokenizerPosterior(opts.bank, observations);
    if (!posterior || posterior.answered === 0) {
      return {
        summary: {
          status: "error",
          answeredProbes: 0,
          baselineDrift,
          verdict: null,
          topClasses: [],
          error: "\u5206\u8BCD\u5668\u63A2\u6D4B\u672A\u83B7\u5F97\u6709\u6548\u89C2\u6D4B\u6837\u672C\u3002"
        },
        usage: sumUsage(usages),
        latencyMs: Date.now() - startedAt
      };
    }
    const v = tokenizerVerdict(opts.bank, posterior, opts.target.model);
    const classById = new Map(opts.bank.classes.map((c) => [c.id, c]));
    const topMeta = classById.get(v.top.id);
    const mappedStatus = !v.claim ? "unmapped" : v.claim.status === "consistent" ? "match" : v.claim.status === "inconsistent" ? "mismatch" : "inconclusive";
    const topClasses = posterior.classes.slice(0, 6).map((c) => {
      const meta = classById.get(c.id);
      return {
        id: c.id,
        lab: meta?.lab_name || c.id,
        series: meta?.series || c.id,
        seriesZh: meta?.series_zh || meta?.series || c.id,
        probability: Math.round((c.exact + c.related) * 1e3) / 1e3
      };
    });
    const isUnknown = v.kind === "unknown";
    return {
      summary: {
        status: "done",
        answeredProbes: posterior.answered,
        baselineDrift,
        verdict: {
          status: mappedStatus,
          verdictKind: v.kind,
          claimedModel: opts.target.model,
          expectedClass: v.claim?.expected?.[0] ?? null,
          topClass: isUnknown ? "unknown" : v.top.id,
          closestClass: v.top.id,
          topLab: isUnknown ? "Closed / Unlisted" : topMeta?.lab_name,
          topSeries: isUnknown ? "\u672A\u6536\u5F55 / \u95ED\u6E90\u4E13\u7528\u5206\u8BCD\u5668" : v.kind === "related" ? `${topMeta?.series_zh || topMeta?.series || v.top.id}\uFF08\u8FD1\u4EB2\u53D8\u4F53\uFF09` : topMeta?.series_zh || topMeta?.series,
          topProbability: Math.round(v.confidence * 1e3) / 1e3,
          unknownProbability: Math.round(posterior.unknown * 1e3) / 1e3,
          relatedProbability: Math.round(v.top.related * 1e3) / 1e3,
          note: baselineDrift ? "\u68C0\u6D4B\u5230\u9996\u5C3E\u57FA\u51C6\u8F93\u5165 token \u4E0D\u4E00\u81F4\uFF0C\u4E0A\u6E38\u53EF\u80FD\u6CE8\u5165\u4E86\u52A8\u6001\u53D8\u5316\u5185\u5BB9\u3002" : isUnknown ? `\u672A\u547D\u4E2D 62 \u7C7B\u5F00\u6E90\u5206\u8BCD\u5668\uFF08\u6700\u8FD1\u5F00\u6E90\u53C2\u8003\uFF1A${topMeta?.series_zh || v.top.id}\uFF09\u3002` : void 0
        },
        topClasses
      },
      usage: sumUsage(usages),
      latencyMs: Date.now() - startedAt
    };
  } catch (err2) {
    return {
      summary: {
        status: "error",
        answeredProbes: observations.filter((o) => o.probe !== null).length,
        baselineDrift: false,
        verdict: null,
        topClasses: [],
        error: err2.message
      },
      usage: sumUsage(usages),
      latencyMs: Date.now() - startedAt
    };
  }
}
function createPendingFingerprintRun(params) {
  return {
    id: `fp-${Date.now()}-${randomBytes6(4).toString("hex")}`,
    module: "fingerprint",
    createdAt: (/* @__PURE__ */ new Date()).toISOString(),
    planId: params.planId,
    strictMode: params.strictMode,
    earlyStop: params.earlyStop,
    includeTokenizer: params.includeTokenizer,
    snapshotSha256: params.snapshotSha256,
    items: params.targets.map((target, idx) => ({
      id: `fpitem-${idx + 1}-${randomBytes6(3).toString("hex")}`,
      target,
      status: "pending",
      decision: "unscorable",
      snapshotSha256: params.snapshotSha256,
      snapshotBuiltAt: params.snapshotBuiltAt,
      topCandidate: null,
      candidates: [],
      samples: [],
      routeVerification: {
        status: "unverified",
        requestedProvider: target.provider,
        requestedAccount: target.accountPin,
        requestedModel: target.model
      },
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, estimatedCostUsd: null },
      latencyMs: 0
    }))
  };
}
async function executeFingerprintRun(opts) {
  const snapshot = await opts.bankManager.loadSnapshot(opts.snapshotSha256);
  const tokenizerBank = opts.includeTokenizer ? await opts.bankManager.loadTokenizerBank() : null;
  const strictMode = Boolean(opts.strictMode);
  const earlyStop = strictMode ? false : opts.earlyStop !== false;
  const run = opts.existingRun || createPendingFingerprintRun({
    targets: opts.targets,
    snapshotSha256: snapshot.meta.sha256,
    snapshotBuiltAt: snapshot.meta.builtAt,
    strictMode,
    earlyStop,
    includeTokenizer: Boolean(opts.includeTokenizer),
    planId: opts.planId
  });
  await opts.store.upsertRun(run);
  opts.events.emit("run:update", { runId: run.id, module: "fingerprint", run }, `run:${run.id}`);
  const runTarget = async (item) => {
    const startedAtMs = Date.now();
    item.status = "running";
    item.startedAt = new Date(startedAtMs).toISOString();
    await opts.store.upsertRun(run);
    opts.events.emit("run:update", { runId: run.id, module: "fingerprint", run }, `run:${run.id}`);
    const challenges = generateChallenges(3);
    const outputs = [];
    const sampleRecords = [];
    let routeViolated = false;
    let totalLatency = 0;
    for (let i = 0; i < challenges.length; i++) {
      if (opts.signal?.aborted) break;
      const ch = challenges[i];
      const lang = detectPromptLanguage(ch.prompt);
      let graceTimer;
      try {
        const res = await callMagpieGateway({
          gatewayUrl: opts.gatewayUrl,
          apiKey: opts.apiKey,
          target: item.target,
          messages: [{ role: "user", content: ch.prompt }],
          stream: true,
          maxTokens: 8192,
          charBudget: FINGERPRINT_SAMPLE_BUDGET_CHARS,
          timeoutMs: 12e4,
          signal: opts.signal,
          onTextDelta: earlyStop ? (_delta, accumulated, controls) => {
            if (graceTimer) return;
            if (accumulated.length >= ch.expected_count * 2) {
              const nums = parseNumbers(accumulated);
              if (nums.length >= ch.expected_count) {
                graceTimer = setTimeout(() => controls.abortEarly(), EARLY_STOP_GRACE_MS);
              }
            }
          } : void 0
        });
        if (graceTimer) clearTimeout(graceTimer);
        let sampleUsage = res.usage;
        if (res.truncatedEarly && sampleUsage.totalTokens === 0 && res.text.length > 0) {
          const estPrompt = Math.max(40, Math.ceil(ch.prompt.length / 3.5));
          const estComp = Math.max(1, Math.ceil((res.text.length + res.reasoningText.length) / 3.5));
          sampleUsage = {
            promptTokens: estPrompt,
            completionTokens: estComp,
            totalTokens: estPrompt + estComp,
            estimatedCostUsd: estimateCostUsd(estPrompt, estComp, item.target.pricing)
          };
        }
        const parsed = parseNumbers(res.text);
        const minReq = Math.max(80, Math.ceil(0.55 * ch.expected_count));
        const valid = parsed.length >= minReq && (!strictMode || !res.truncatedEarly);
        const diag = computeSequenceDiagnostics(parsed.slice(0, ch.expected_count));
        totalLatency += res.latencyMs;
        if (res.routeVerification.status === "violation") {
          routeViolated = true;
        }
        item.routeVerification = routeViolated ? { ...res.routeVerification, status: "violation", reason: res.routeVerification.reason || "\u91C7\u6837\u671F\u95F4\u53D1\u751F\u8DEF\u7531\u6F02\u79FB\uFF0C\u5DF2\u62D2\u7EDD\u8BC4\u5206" } : res.routeVerification;
        outputs.push({ text: res.text, expected_count: ch.expected_count });
        sampleRecords.push({
          index: i + 1,
          language: lang,
          expectedCount: ch.expected_count,
          parsedCount: parsed.length,
          valid,
          truncatedEarly: res.truncatedEarly,
          latencyMs: res.latencyMs,
          routeVerification: res.routeVerification,
          usage: sampleUsage,
          diagnostics: {
            hasNegativeOrDecimal: hasSuspiciousNegativeOrDecimal(res.text),
            ...diag
          }
        });
        await opts.store.recordUsage(
          item.target.provider,
          item.target.accountLabel,
          item.target.model,
          sampleUsage
        );
      } catch (err2) {
        if (graceTimer) clearTimeout(graceTimer);
        if (opts.signal?.aborted) break;
        outputs.push({ text: "", expected_count: ch.expected_count });
        sampleRecords.push({
          index: i + 1,
          language: lang,
          expectedCount: ch.expected_count,
          parsedCount: 0,
          valid: false,
          truncatedEarly: false,
          latencyMs: 0,
          routeVerification: {
            status: "unverified",
            requestedProvider: item.target.provider,
            requestedAccount: item.target.accountPin,
            requestedModel: item.target.model
          },
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, estimatedCostUsd: null },
          error: err2.message
        });
      }
      item.samples = [...sampleRecords];
      item.latencyMs = totalLatency;
      item.usage = sumUsage(sampleRecords.map((s) => s.usage));
      await opts.store.upsertRun(run);
      opts.events.emit("run:update", { runId: run.id, module: "fingerprint", run }, `run:${run.id}`);
    }
    if (opts.signal?.aborted) {
      item.status = "aborted";
      item.note = "\u4EFB\u52A1\u5DF2\u624B\u52A8\u53D6\u6D88\u6216\u8FDB\u5165\u514D\u6253\u6270\u65F6\u6BB5\u4E2D\u6B62\u3002";
      await opts.store.upsertRun(run);
      opts.events.emit("run:update", { runId: run.id, module: "fingerprint", run }, `run:${run.id}`);
      return;
    }
    const allSamplesErrored = sampleRecords.length > 0 && sampleRecords.every((s) => Boolean(s.error));
    if (routeViolated) {
      item.decision = "route_rejected";
      item.note = "\u7F51\u5173\u8DEF\u7531\u6838\u9A8C\u53D1\u73B0\u76EE\u6807\u6A21\u578B/\u8D26\u53F7\u6F02\u79FB\uFF0C\u6309\u9632\u6C61\u67D3\u89C4\u5219\u62D2\u7EDD\u51FA\u5177\u6307\u7EB9\u6392\u540D\uFF0C\u5E76\u5DF2\u8DF3\u8FC7\u8BA1\u8D39\u5206\u8BCD\u5668\u63A2\u6D4B\u3002";
    } else if (allSamplesErrored) {
      item.decision = "error";
      item.error = sampleRecords[0]?.error || "\u5168\u90E8\u6307\u7EB9\u91C7\u6837\u5931\u8D25";
    } else {
      const analysis = analyzeSharedOutputs(outputs, snapshot.bank, snapshot.detector, {
        allowPartial: !strictMode
      });
      const candidates = (analysis.results || []).slice(0, 10).map((r, idx) => ({
        id: r.model,
        displayName: r.display_name || r.model,
        family: r.family,
        familyName: r.family_name || r.family,
        score: Math.round(r.score * 1e3) / 1e3,
        probability: r.probability === null ? null : Math.round(r.probability * 1e4) / 1e4,
        rank: idx + 1
      }));
      item.candidates = candidates;
      item.topCandidate = candidates[0] || null;
      if (analysis.decision === "not_model" || analysis.sequence?.model_like === false) {
        item.decision = "not_model";
        item.note = "\u5E8F\u5217\u81EA\u76F8\u5173/\u6B65\u5E45\u5F62\u6001\u672A\u901A\u8FC7 Dubias 3 \u9879\u8BED\u8A00\u6A21\u578B\u9884\u7B5B\uFF08\u7591\u4F3C\u89C4\u5219\u5E8F\u5217\u3001\u811A\u672C\u4F2A\u968F\u673A\u6216\u5DE5\u5177\u751F\u6210\uFF09\u3002";
      } else if (analysis.used_outputs === 0 || candidates.length === 0) {
        item.decision = "unscorable";
        item.note = analysis.evidence?.reason || "\u6709\u6548\u6574\u6570\u6570\u91CF\u4E0D\u8DB3\uFF0C\u65E0\u6CD5\u8BC4\u5206\u3002";
      } else if (analysis.used_outputs < 3) {
        item.decision = "partial";
        item.note = `\u4EC5 ${analysis.used_outputs}/3 \u6761\u6837\u672C\u6709\u6548\uFF0C\u4EC5\u5C55\u793A\u53C2\u8003\u5E93\u5185\u95ED\u96C6\u6392\u5E8F\uFF08\u65E0\u6821\u51C6\u6982\u7387\uFF09\u3002`;
      } else {
        item.decision = "scored";
        item.note = "\u53C2\u8003\u5E93\u5185\u95ED\u96C6\u6392\u5E8F\uFF08\u975E\u7EDD\u5BF9\u8EAB\u4EFD\u8BC1\u660E\uFF09\uFF0C\u5EFA\u8BAE\u7ED3\u5408\u8DEF\u7531\u8BC1\u636E\u4E0E\u5206\u8BCD\u5668\u63A2\u6D4B\u7EFC\u5408\u5224\u65AD\u3002";
      }
    }
    if (tokenizerBank && !routeViolated && !allSamplesErrored && !opts.signal?.aborted) {
      const tokRes = await runDifferentialTokenizerProbe({
        gatewayUrl: opts.gatewayUrl,
        apiKey: opts.apiKey,
        target: item.target,
        bank: tokenizerBank,
        store: opts.store,
        signal: opts.signal
      });
      item.tokenizerProbe = tokRes.summary;
      item.usage = sumUsage([...sampleRecords.map((s) => s.usage), tokRes.usage]);
      item.latencyMs = totalLatency + tokRes.latencyMs;
    }
    item.status = opts.signal?.aborted ? "aborted" : item.decision === "error" ? "error" : "done";
    if (item.latencyMs <= 0) {
      item.latencyMs = Math.max(0, Date.now() - startedAtMs);
    }
    await opts.store.upsertRun(run);
    opts.events.emit("run:update", { runId: run.id, module: "fingerprint", run }, `run:${run.id}`);
  };
  for (const item of run.items) {
    if (opts.signal?.aborted) {
      item.status = "aborted";
      await opts.store.upsertRun(run);
      continue;
    }
    await runTarget(item);
  }
  return run;
}

// src/engines/visual-judge.ts
import { spawn } from "node:child_process";
import { existsSync as existsSync3 } from "node:fs";
function isSameModelFamily(testedModel, judgeModel) {
  const norm2 = (s) => String(s || "").toLowerCase().replace(/^[^/]+\//, "").replace(/-\d{8}$/, "").replace(/-preview$|-latest$/, "").trim();
  const a = norm2(testedModel);
  const b = norm2(judgeModel);
  if (!a || !b) return false;
  return a === b || a.startsWith(`${b}-`) || b.startsWith(`${a}-`);
}
function computeFrameMotionScore(frameDataUrls) {
  if (frameDataUrls.length < 2) {
    return { motionDetected: false, frameDiffScore: 0 };
  }
  const buffers = frameDataUrls.map((url) => {
    const comma = url.indexOf(",");
    const b64 = comma >= 0 ? url.slice(comma + 1) : url;
    return Buffer.from(b64, "base64");
  });
  let pairDiffSum = 0;
  let pairs = 0;
  for (let i = 1; i < buffers.length; i++) {
    const a = buffers[i - 1];
    const b = buffers[i];
    const minLen = Math.min(a.length, b.length);
    const maxLen = Math.max(a.length, b.length, 1);
    const diffBytes = Math.abs(a.length - b.length);
    const step = Math.max(1, Math.floor(minLen / 4096));
    let sampled = 0;
    let sampledDiff = 0;
    for (let j = 0; j < minLen; j += step) {
      sampled++;
      if (a[j] !== b[j]) sampledDiff++;
    }
    const byteRatio = Math.min(1, diffBytes / maxLen + (sampled > 0 ? sampledDiff / sampled : 0));
    pairDiffSum += byteRatio;
    pairs++;
  }
  const frameDiffScore = pairs > 0 ? Math.round(pairDiffSum / pairs * 1e3) / 1e3 : 0;
  return {
    motionDetected: frameDiffScore >= 5e-3,
    frameDiffScore
  };
}
function applyVisualJudgeRubric(params) {
  const clamp = (v, max) => {
    const n = typeof v === "number" && Number.isFinite(v) ? v : 0;
    return Math.max(0, Math.min(max, Math.round(n)));
  };
  const dimensions = {
    pelicanAnatomy: clamp(params.rawDimensions.pelicanAnatomy, 25),
    bicycleMechanics: clamp(params.rawDimensions.bicycleMechanics, 25),
    motionQuality: clamp(params.rawDimensions.motionQuality, 20),
    scenePromptAdherence: clamp(params.rawDimensions.scenePromptAdherence, 15),
    aestheticCraft: clamp(params.rawDimensions.aestheticCraft, 15)
  };
  const rawTotal = dimensions.pelicanAnatomy + dimensions.bicycleMechanics + dimensions.motionQuality + dimensions.scenePromptAdherence + dimensions.aestheticCraft;
  let ceiling = 100;
  const capReasons = [];
  if (!params.motionDetected) {
    if (dimensions.motionQuality > 4) {
      dimensions.motionQuality = 4;
    }
    ceiling = Math.min(ceiling, 55);
    capReasons.push("\u672A\u68C0\u6D4B\u5230\u5E27\u95F4\u8FD0\u52A8\u53D8\u5316\uFF0C\u52A8\u6548\u22644\u4E14\u603B\u5206\u5C01\u9876 55");
  }
  if (params.audit && !params.audit.hasChallengeCode) {
    if (dimensions.scenePromptAdherence > 5) {
      dimensions.scenePromptAdherence = 5;
    }
    ceiling = Math.min(ceiling, 65);
    capReasons.push("\u7F3A\u5C11 6 \u4F4D\u9632\u80CC\u9898\u6821\u9A8C\u7801\uFF0C\u573A\u666F\u53E3\u4EE4\u22645\u4E14\u603B\u5206\u5C01\u9876 65");
  }
  if (dimensions.pelicanAnatomy < 8 || dimensions.bicycleMechanics < 8) {
    ceiling = Math.min(ceiling, 45);
    capReasons.push("\u9E48\u9E55\u4E3B\u4F53\u6216\u81EA\u884C\u8F66\u7ED3\u6784\u4E25\u91CD\u7F3A\u5931\uFF08\u5173\u952E\u9879 < 8\uFF09\uFF0C\u603B\u5206\u5C01\u9876 45");
  }
  const adjustedSum = dimensions.pelicanAnatomy + dimensions.bicycleMechanics + dimensions.motionQuality + dimensions.scenePromptAdherence + dimensions.aestheticCraft;
  const cappedTotal = Math.min(adjustedSum, ceiling);
  return { dimensions, rawTotal, cappedTotal, capReasons };
}
function detectHeadlessChromeBinary(env = process.env) {
  const explicit = env.MODEL_LAB_PRO_CHROME_PATH?.trim() || env.CHROME_PATH?.trim();
  if (explicit && existsSync3(explicit)) return explicit;
  const candidates = process.platform === "win32" ? [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"
  ] : process.platform === "darwin" ? [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"
  ] : [
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable"
  ];
  for (const p of candidates) {
    if (existsSync3(p)) return p;
  }
  return null;
}
async function runCdpCaptureSequence(transport, htmlDoc, frameCount) {
  const { targetId } = await transport.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await transport.send("Target.attachToTarget", { targetId, flatten: true });
  await transport.send("Page.enable", {}, sessionId);
  await transport.send("Network.enable", {}, sessionId);
  await transport.send("Network.setBlockedURLs", { urls: ["http://*", "https://*"] }, sessionId);
  await transport.send(
    "Emulation.setDeviceMetricsOverride",
    { width: 800, height: 500, deviceScaleFactor: 1, mobile: false },
    sessionId
  );
  const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(htmlDoc)}`;
  await transport.send("Page.navigate", { url: dataUrl }, sessionId);
  await new Promise((r) => setTimeout(r, 350));
  const frames = [];
  for (let i = 0; i < frameCount; i++) {
    const tSec = i * 0.4;
    await transport.send(
      "Runtime.evaluate",
      {
        expression: `(() => {
          document.querySelectorAll('svg').forEach(s => { try { s.pauseAnimations?.(); s.setCurrentTime?.(${tSec}); } catch {} });
          document.getAnimations?.().forEach(a => { try { a.pause(); a.currentTime = ${tSec * 1e3}; } catch {} });
        })()`
      },
      sessionId
    );
    await new Promise((r) => setTimeout(r, 60));
    const shot = await transport.send("Page.captureScreenshot", { format: "png" }, sessionId);
    if (shot.data) {
      frames.push(`data:image/png;base64,${shot.data}`);
    }
  }
  return frames;
}
async function captureFramesHeadlessCdp(htmlDoc, frameCount = 6) {
  const chromePath = detectHeadlessChromeBinary();
  if (!chromePath) {
    return {
      available: false,
      frames: [],
      reason: "\u5F53\u524D\u73AF\u5883\u672A\u68C0\u6D4B\u5230 Chrome/Chromium\uFF08\u5982 Magpie Docker \u65E0\u5934\u955C\u50CF\uFF09\uFF0C\u8BF7\u4F7F\u7528\u524D\u7AEF\u6D4F\u89C8\u5668\u62BD\u5E27\u4E00\u952E\u8865\u8BC4\u6216\u6302\u8F7D Chromium\u3002"
    };
  }
  if (process.platform === "win32") {
    return captureViaDebugPortWebSocket(chromePath, htmlDoc, frameCount);
  }
  return captureViaDebugPipe(chromePath, htmlDoc, frameCount);
}
async function captureViaDebugPortWebSocket(chromePath, htmlDoc, frameCount) {
  return new Promise((resolvePromise) => {
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {
      }
      resolvePromise(res);
    };
    const child = spawn(
      chromePath,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--remote-debugging-port=0",
        "--window-size=800,500",
        "about:blank"
      ],
      { stdio: ["ignore", "ignore", "pipe"] }
    );
    const timer = setTimeout(() => {
      finish({ available: true, frames: [], reason: "\u65E0\u5934 Chrome \u62BD\u5E27\u8D85\u65F6\uFF0825s\uFF09\u3002" });
    }, 25e3);
    child.on("error", (err2) => {
      finish({ available: false, frames: [], reason: `\u65E0\u6CD5\u542F\u52A8\u65E0\u5934\u6D4F\u89C8\u5668\uFF1A${err2.message}` });
    });
    child.on("exit", (code) => {
      if (!settled) {
        finish({ available: true, frames: [], reason: `\u65E0\u5934\u6D4F\u89C8\u5668\u63D0\u524D\u9000\u51FA\uFF08code=${code}\uFF09\u3002` });
      }
    });
    let stderrBuf = "";
    let connected = false;
    child.stderr?.on("data", (chunk) => {
      if (connected || settled) return;
      stderrBuf += chunk.toString("utf8");
      const match = stderrBuf.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/[^\s]+)/);
      if (!match) return;
      connected = true;
      const wsUrl = match[1];
      const ws = new WebSocket(wsUrl);
      let nextId = 1;
      const pending = /* @__PURE__ */ new Map();
      const transport = {
        send: (method, params = {}, sessionId) => new Promise((res, rej) => {
          const id = nextId++;
          pending.set(id, { resolve: res, reject: rej });
          ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
        }),
        close: () => {
          try {
            ws.close();
          } catch {
          }
        }
      };
      ws.addEventListener("message", (evt) => {
        try {
          const msg = JSON.parse(String(evt.data));
          if (msg.id && pending.has(msg.id)) {
            const p = pending.get(msg.id);
            pending.delete(msg.id);
            if (msg.error) p.reject(new Error(msg.error.message || "CDP error"));
            else p.resolve(msg.result || {});
          }
        } catch {
        }
      });
      ws.addEventListener("error", () => {
        finish({ available: true, frames: [], reason: "\u65E0\u5934\u6D4F\u89C8\u5668 DevTools WebSocket \u8FDE\u63A5\u5931\u8D25\u3002" });
      });
      ws.addEventListener("open", () => {
        runCdpCaptureSequence(transport, htmlDoc, frameCount).then((frames) => {
          transport.close();
          finish({ available: true, frames });
        }).catch((err2) => {
          transport.close();
          finish({ available: true, frames: [], reason: err2.message });
        });
      });
    });
  });
}
async function captureViaDebugPipe(chromePath, htmlDoc, frameCount) {
  return new Promise((resolvePromise) => {
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {
      }
      resolvePromise(res);
    };
    const child = spawn(
      chromePath,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--remote-debugging-pipe",
        "--window-size=800,500",
        "about:blank"
      ],
      { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] }
    );
    const timer = setTimeout(() => {
      finish({ available: true, frames: [], reason: "\u65E0\u5934 Chrome \u62BD\u5E27\u8D85\u65F6\uFF0825s\uFF09\u3002" });
    }, 25e3);
    child.on("error", (err2) => {
      finish({ available: false, frames: [], reason: `\u65E0\u6CD5\u542F\u52A8\u65E0\u5934\u6D4F\u89C8\u5668\uFF1A${err2.message}` });
    });
    child.on("exit", (code) => {
      if (!settled) {
        finish({ available: true, frames: [], reason: `\u65E0\u5934\u6D4F\u89C8\u5668\u63D0\u524D\u9000\u51FA\uFF08code=${code}\uFF09\u3002` });
      }
    });
    const cdpIn = child.stdio[3];
    const cdpOut = child.stdio[4];
    if (!cdpIn || !cdpOut) {
      finish({ available: false, frames: [], reason: "\u65E0\u6CD5\u6253\u5F00 Chrome CDP \u7BA1\u9053\u3002" });
      return;
    }
    let nextId = 1;
    const pending = /* @__PURE__ */ new Map();
    let buf = Buffer.alloc(0);
    const transport = {
      send: (method, params = {}, sessionId) => new Promise((res, rej) => {
        const id = nextId++;
        pending.set(id, { resolve: res, reject: rej });
        const payload = JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params });
        cdpIn.write(Buffer.concat([Buffer.from(payload, "utf8"), Buffer.from([0])]));
      }),
      close: () => {
      }
    };
    cdpOut.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      let zeroIdx = buf.indexOf(0);
      while (zeroIdx >= 0) {
        const raw = buf.subarray(0, zeroIdx).toString("utf8");
        buf = buf.subarray(zeroIdx + 1);
        try {
          const msg = JSON.parse(raw);
          if (msg.id && pending.has(msg.id)) {
            const p = pending.get(msg.id);
            pending.delete(msg.id);
            if (msg.error) p.reject(new Error(msg.error.message || "CDP error"));
            else p.resolve(msg.result || {});
          }
        } catch {
        }
        zeroIdx = buf.indexOf(0);
      }
    });
    runCdpCaptureSequence(transport, htmlDoc, frameCount).then((frames) => finish({ available: true, frames })).catch((err2) => finish({ available: true, frames: [], reason: err2.message }));
  });
}
async function runVisualJudge(opts) {
  if (isSameModelFamily(opts.testedTarget.model, opts.judgeTarget.model)) {
    throw new Error(
      `\u5DF2\u7981\u6B62\u540C\u540D\u6A21\u578B\u81EA\u8BC4\uFF1A\u88AB\u6D4B\u6A21\u578B (${opts.testedTarget.model}) \u4E0E\u89C6\u89C9\u8BC4\u59D4 (${opts.judgeTarget.model}) \u5C5E\u4E8E\u540C\u4E00\u6A21\u578B\uFF0C\u8BF7\u9009\u62E9\u72EC\u7ACB\u89C6\u89C9\u6A21\u578B\u62C5\u4EFB\u8BC4\u59D4\u3002`
    );
  }
  if (!opts.frames.length) {
    throw new Error("\u7F3A\u5C11\u53EF\u7528\u4E8E\u89C6\u89C9\u8BC4\u5224\u7684\u52A8\u753B\u5E27\u56FE\u7247\u3002");
  }
  const { motionDetected, frameDiffScore } = computeFrameMotionScore(opts.frames);
  const judgePrompt = [
    "You are an objective visual animation judge evaluating a pelican-riding-a-bicycle benchmark.",
    `Scene requirement: "${opts.sceneTitle}"`,
    `Required 6-character challenge code badge: "${opts.challengeCode}"`,
    `Number of sequential animation frames attached: ${opts.frames.length}`,
    "",
    "Score each dimension strictly as an integer:",
    "- pelicanAnatomy (0..25): Recognizable pelican silhouette, large beak/pouch, wings, posture seated on bike.",
    "- bicycleMechanics (0..25): Two wheels, frame geometry, handlebars, pedals/feet alignment.",
    "- motionQuality (0..20): Visible wheel rotation, pedaling motion, wing/body animation, background movement across frames.",
    "- scenePromptAdherence (0..15): Matches requested scene props/lighting and clearly displays the 6-character code.",
    "- aestheticCraft (0..15): Clean composition, color harmony, visual polish.",
    "",
    "Respond ONLY with a single JSON object (no markdown fences):",
    '{"pelicanAnatomy":0,"bicycleMechanics":0,"motionQuality":0,"scenePromptAdherence":0,"aestheticCraft":0,"summary":"1-2 sentence Chinese summary"}'
  ].join("\n");
  const content = [
    { type: "text", text: judgePrompt },
    ...opts.frames.slice(0, 6).map((url) => ({
      type: "image_url",
      image_url: { url, detail: "low" }
    }))
  ];
  const res = await callMagpieGateway({
    gatewayUrl: opts.gatewayUrl,
    apiKey: opts.apiKey,
    target: opts.judgeTarget,
    messages: [{ role: "user", content }],
    stream: opts.judgeTarget.protocol === "responses",
    maxTokens: 1024,
    timeoutMs: 9e4,
    signal: opts.signal
  });
  if (opts.store) {
    await opts.store.recordUsage(
      opts.judgeTarget.provider,
      opts.judgeTarget.accountLabel,
      opts.judgeTarget.model,
      res.usage
    );
  }
  const jsonMatch = res.text.match(/\{[\s\S]*\}/);
  if (!jsonMatch) {
    throw new Error("\u89C6\u89C9\u8BC4\u59D4\u672A\u8FD4\u56DE\u6709\u6548\u7684 JSON \u8BC4\u5206\u7ED3\u6784\u3002");
  }
  const parsed = JSON.parse(jsonMatch[0]);
  const scored = applyVisualJudgeRubric({
    rawDimensions: parsed,
    motionDetected,
    audit: opts.audit
  });
  return {
    judgeModel: opts.judgeTarget.model,
    judgeProvider: opts.judgeTarget.provider,
    captureMode: opts.captureMode,
    frameCount: opts.frames.length,
    motionDetected,
    frameDiffScore,
    dimensions: scored.dimensions,
    rawTotal: scored.rawTotal,
    cappedTotal: scored.cappedTotal,
    capReasons: scored.capReasons,
    summary: String(parsed.summary || "\u5DF2\u5B8C\u6210\u89C6\u89C9\u591A\u5E27\u81EA\u52A8\u8BC4\u5206\u3002").slice(0, 400),
    judgedAt: (/* @__PURE__ */ new Date()).toISOString()
  };
}
function evaluateDegradationVerdicts(runs) {
  const series = /* @__PURE__ */ new Map();
  const pushPoint = (targetKey, model, accountLabel, metric, at, score) => {
    const k = `${metric}::${targetKey}`;
    let entry = series.get(k);
    if (!entry) {
      entry = { model, accountLabel, metric, points: [] };
      series.set(k, entry);
    }
    entry.points.push({ at, score });
  };
  for (const run of runs) {
    if (run.module === "pelican") {
      for (const item of run.items) {
        if (item.status === "done" && item.visualJudge) {
          const targetKey = `${item.target.provider}/${item.target.accountLabel}/${item.target.model}`;
          pushPoint(
            targetKey,
            item.target.model,
            item.target.accountLabel,
            "visual_score",
            run.createdAt,
            item.visualJudge.cappedTotal
          );
        }
      }
    } else if (run.module === "reasoning") {
      for (const item of run.items) {
        if (item.status === "done" && item.totalCount > 0 && item.answers.length === item.totalCount) {
          const targetKey = `${item.target.provider}/${item.target.accountLabel}/${item.target.model}`;
          pushPoint(
            targetKey,
            item.target.model,
            item.target.accountLabel,
            "reasoning_accuracy",
            run.createdAt,
            item.accuracy
          );
        }
      }
    }
  }
  const verdicts = [];
  for (const [key, entry] of series.entries()) {
    const sorted = [...entry.points].sort((a, b) => a.at.localeCompare(b.at));
    const targetKey = key.slice(key.indexOf("::") + 2);
    if (sorted.length < 4) {
      verdicts.push({
        targetKey,
        model: entry.model,
        accountLabel: entry.accountLabel,
        metric: entry.metric,
        status: "insufficient_data",
        comparableCount: sorted.length,
        baselineMean: sorted.length ? avg(sorted.map((p) => p.score)) : 0,
        recentMean: sorted.length ? avg(sorted.map((p) => p.score)) : 0,
        dropPoints: 0,
        roundsDropped: 0,
        evaluatedAt: (/* @__PURE__ */ new Date()).toISOString()
      });
      continue;
    }
    const recent = sorted.slice(-3);
    const baseline2 = sorted.slice(0, -3);
    const baselineMean = avg(baseline2.map((p) => p.score));
    const recentMean = avg(recent.map((p) => p.score));
    const dropPoints = Math.round((baselineMean - recentMean) * 10) / 10;
    const roundsDropped = recent.filter((p) => baselineMean - p.score >= 15).length;
    const isDegraded = dropPoints >= 15 && roundsDropped >= Math.ceil(recent.length * 2 / 3);
    verdicts.push({
      targetKey,
      model: entry.model,
      accountLabel: entry.accountLabel,
      metric: entry.metric,
      status: isDegraded ? "degraded" : "stable",
      comparableCount: sorted.length,
      baselineMean: Math.round(baselineMean * 10) / 10,
      recentMean: Math.round(recentMean * 10) / 10,
      dropPoints,
      roundsDropped,
      evaluatedAt: (/* @__PURE__ */ new Date()).toISOString()
    });
  }
  return verdicts.sort((a, b) => b.dropPoints - a.dropPoints);
}
function avg(nums) {
  if (!nums.length) return 0;
  return nums.reduce((a, b) => a + b, 0) / nums.length;
}

// src/engines/scheduler.ts
import { createHash as createHash2 } from "node:crypto";
import { existsSync as existsSync4, readFileSync as readFileSync2 } from "node:fs";
import { dirname as dirname2, join as join5, resolve as resolve3 } from "node:path";
import { fileURLToPath as fileURLToPath2 } from "node:url";
var cachedHolidays = null;
function loadHolidayCalendar() {
  if (cachedHolidays) return cachedHolidays;
  const here = dirname2(fileURLToPath2(import.meta.url));
  const candidates = [
    join5(process.cwd(), "data", "holidays.json"),
    resolve3(here, "..", "..", "data", "holidays.json"),
    resolve3(here, "..", "data", "holidays.json")
  ];
  for (const p of candidates) {
    if (existsSync4(p)) {
      cachedHolidays = JSON.parse(readFileSync2(p, "utf8"));
      return cachedHolidays;
    }
  }
  cachedHolidays = {
    regions: {
      CN: { name: "China Mainland", holidays: [], makeupWorkdays: [] },
      US: { name: "United States", holidays: [], makeupWorkdays: [] },
      WEEKEND_ONLY: { name: "Weekends Only", holidays: [], makeupWorkdays: [] }
    }
  };
  return cachedHolidays;
}
function formatLocalDate(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}
function parseTimeToMinutes(hhmm) {
  const [hStr, mStr] = String(hhmm || "00:00").split(":");
  const h = Math.max(0, Math.min(23, Number(hStr) || 0));
  const m = Math.max(0, Math.min(59, Number(mStr) || 0));
  return h * 60 + m;
}
function isInsideQuietWindow(date, quiet) {
  if (!quiet || !quiet.enabled) return false;
  const start = parseTimeToMinutes(quiet.start);
  const end = parseTimeToMinutes(quiet.end);
  if (start === end) return false;
  const cur = date.getHours() * 60 + date.getMinutes();
  if (start < end) {
    return cur >= start && cur < end;
  }
  return cur >= start || cur < end;
}
function isRestDay(date, region) {
  const dateStr = formatLocalDate(date);
  const cal = loadHolidayCalendar().regions[region];
  if (cal?.makeupWorkdays?.includes(dateStr)) return false;
  if (cal?.holidays?.includes(dateStr)) return true;
  const dow = date.getDay();
  return dow === 0 || dow === 6;
}
function computeDeterministicRestDayMinutes(planId, dateStr, quiet, sampleCount) {
  const count = Math.max(0, Math.min(8, Math.floor(sampleCount)));
  if (count === 0) return [];
  const available = [];
  const probe = /* @__PURE__ */ new Date(`${dateStr}T00:00:00`);
  for (let m = 0; m < 1440; m++) {
    probe.setHours(Math.floor(m / 60), m % 60, 0, 0);
    if (!isInsideQuietWindow(probe, quiet)) {
      available.push(m);
    }
  }
  if (available.length === 0) return [];
  const digest = createHash2("sha256").update(`${planId}@${dateStr}`).digest();
  const sliceSize = available.length / count;
  const picked = [];
  for (let i = 0; i < count; i++) {
    const sliceStart = Math.floor(i * sliceSize);
    const sliceEnd = Math.max(sliceStart + 1, Math.floor((i + 1) * sliceSize));
    const span = sliceEnd - sliceStart;
    const midStart = sliceStart + Math.floor(span * 0.25);
    const midSpan = Math.max(1, Math.floor(span * 0.5));
    const randVal = digest.readUInt16BE(i * 2 % (digest.length - 1));
    const chosenIdx = Math.min(available.length - 1, midStart + randVal % midSpan);
    picked.push(available[chosenIdx]);
  }
  return Array.from(new Set(picked)).sort((a, b) => a - b);
}
function firstAvailableTimeOnDay(dayStart, quiet) {
  const probe = new Date(dayStart);
  for (let m = 0; m < 1440; m += 5) {
    probe.setHours(Math.floor(m / 60), m % 60, 0, 0);
    if (!isInsideQuietWindow(probe, quiet)) {
      return new Date(probe);
    }
  }
  return null;
}
function computeNextScheduledTime(plan, now = /* @__PURE__ */ new Date()) {
  const minInterval = Math.max(60, Math.floor(plan.intervalMinutes || 60));
  const jitter = Math.max(0, Math.min(15, Math.floor(plan.jitterMinutes || 0)));
  const seedKey = `${plan.id}@${formatLocalDate(now)}:${now.getHours()}`;
  const hash = createHash2("sha256").update(seedKey).digest();
  const jitterDelta = jitter > 0 ? hash[0] % (jitter * 2 + 1) - jitter : 0;
  const findNextSlotFromFutureDay = (startDayOffset) => {
    for (let d = startDayOffset; d <= startDayOffset + 31; d++) {
      const day = new Date(now);
      day.setDate(day.getDate() + d);
      day.setHours(0, 0, 0, 0);
      const dayStr = formatLocalDate(day);
      if (isRestDay(day, plan.holidayRegion)) {
        if (plan.restDaySamples > 0) {
          const slots = computeDeterministicRestDayMinutes(
            plan.id,
            dayStr,
            plan.quietWindow,
            plan.restDaySamples
          );
          if (slots.length > 0) {
            day.setHours(Math.floor(slots[0] / 60), slots[0] % 60, 0, 0);
            return day;
          }
        }
        continue;
      }
      const firstWork = firstAvailableTimeOnDay(day, plan.quietWindow);
      if (firstWork) return firstWork;
    }
    return new Date(now.getTime() + minInterval * 6e4);
  };
  if (isRestDay(now, plan.holidayRegion)) {
    if (plan.restDaySamples > 0) {
      const todayStr = formatLocalDate(now);
      const curMin = now.getHours() * 60 + now.getMinutes();
      const todaySlots = computeDeterministicRestDayMinutes(
        plan.id,
        todayStr,
        plan.quietWindow,
        plan.restDaySamples
      );
      const nextToday = todaySlots.find((m) => m > curMin);
      if (nextToday !== void 0) {
        const target = new Date(now);
        target.setHours(Math.floor(nextToday / 60), nextToday % 60, 0, 0);
        return target;
      }
    }
    return findNextSlotFromFutureDay(1);
  }
  let candidate = new Date(now.getTime() + Math.max(60, minInterval + jitterDelta) * 6e4);
  let guard = 0;
  while (isInsideQuietWindow(candidate, plan.quietWindow) && guard < 1440) {
    candidate = new Date(candidate.getTime() + 5 * 6e4);
    guard += 5;
  }
  if (isRestDay(candidate, plan.holidayRegion)) {
    const dayStr = formatLocalDate(candidate);
    if (plan.restDaySamples > 0) {
      const slots = computeDeterministicRestDayMinutes(
        plan.id,
        dayStr,
        plan.quietWindow,
        plan.restDaySamples
      );
      const candMin = candidate.getHours() * 60 + candidate.getMinutes();
      const slot = slots.find((m) => m >= candMin);
      if (slot !== void 0) {
        candidate.setHours(Math.floor(slot / 60), slot % 60, 0, 0);
        return candidate;
      }
    }
    return findNextSlotFromFutureDay(formatLocalDate(candidate) === formatLocalDate(now) ? 1 : 2);
  }
  return candidate;
}
var MonitorScheduler = class {
  deps;
  timer;
  activeControllers = /* @__PURE__ */ new Map();
  closed = false;
  constructor(deps) {
    this.deps = deps;
  }
  start() {
    if (this.timer) return;
    this.normalizeStaleNextRuns().catch(() => {
    });
    this.timer = setInterval(() => {
      this.tick().catch(() => {
      });
    }, 3e4);
    this.timer.unref?.();
  }
  async close() {
    this.closed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = void 0;
    }
    for (const ctrl of this.activeControllers.values()) {
      ctrl.abort();
    }
    this.activeControllers.clear();
  }
  async normalizeStaleNextRuns() {
    const now = /* @__PURE__ */ new Date();
    const plans2 = this.deps.store.getPlans();
    for (const plan of plans2) {
      if (!plan.enabled) continue;
      if (!plan.nextRunAt || Date.parse(plan.nextRunAt) <= now.getTime()) {
        plan.nextRunAt = computeNextScheduledTime(plan, now).toISOString();
        await this.deps.store.upsertPlan(plan);
      }
    }
  }
  async tick() {
    if (this.closed || this.deps.demo) return;
    const now = /* @__PURE__ */ new Date();
    const plans2 = this.deps.store.getPlans();
    for (const plan of plans2) {
      if (isInsideQuietWindow(now, plan.quietWindow)) {
        const running = this.activeControllers.get(plan.id);
        if (running) {
          running.abort();
          this.activeControllers.delete(plan.id);
        }
        continue;
      }
      if (!plan.enabled || !plan.targets.length) continue;
      if (!plan.nextRunAt) {
        plan.nextRunAt = computeNextScheduledTime(plan, now).toISOString();
        await this.deps.store.upsertPlan(plan);
        continue;
      }
      const dueAt = Date.parse(plan.nextRunAt);
      if (Number.isFinite(dueAt) && now.getTime() >= dueAt) {
        const slotKey = plan.nextRunAt.slice(0, 16);
        plan.nextRunAt = computeNextScheduledTime(plan, now).toISOString();
        await this.deps.store.upsertPlan(plan);
        if (!this.deps.store.hasReceiptForSlot(plan.id, slotKey)) {
          this.executePlan(plan, slotKey).catch(() => {
          });
        }
      }
    }
  }
  async triggerNow(planId) {
    const plan = this.deps.store.getPlans().find((p) => p.id === planId);
    if (!plan) throw new Error(`\u672A\u627E\u5230\u5DE1\u68C0\u8BA1\u5212 ${planId}`);
    const slotKey = `manual-${Date.now()}`;
    return this.executePlan(plan, slotKey);
  }
  async executePlan(plan, slotKey) {
    if (this.activeControllers.has(plan.id)) {
      return { skipped: "\u8BE5\u5DE1\u68C0\u8BA1\u5212\u6B63\u5728\u8FD0\u884C\u4E2D" };
    }
    const receipt = await this.deps.store.createReceipt(plan.id, slotKey);
    const controller = new AbortController();
    this.activeControllers.set(plan.id, controller);
    try {
      let runId;
      if (plan.module === "pelican") {
        const run = await executePelicanRun({
          gatewayUrl: this.deps.gatewayUrl,
          apiKey: this.deps.apiKey,
          store: this.deps.store,
          events: this.deps.events,
          targets: plan.targets,
          planId: plan.id,
          signal: controller.signal
        });
        runId = run.id;
        const judgeTarget = plan.options.visualJudgeTarget;
        if (judgeTarget && !controller.signal.aborted) {
          for (const item of run.items) {
            if (item.status !== "done" || !item.previewId) continue;
            const art = this.deps.store.getPreview(item.previewId);
            if (!art) continue;
            const htmlDoc = art.kind === "svg" ? `<!doctype html><html><body style="margin:0;background:#111;display:grid;place-items:center;height:100vh">${art.code}</body></html>` : art.code;
            const cap = await captureFramesHeadlessCdp(htmlDoc, 6);
            if (!cap.available || cap.frames.length === 0) break;
            try {
              item.visualJudge = await runVisualJudge({
                gatewayUrl: this.deps.gatewayUrl,
                apiKey: this.deps.apiKey,
                judgeTarget,
                testedTarget: item.target,
                sceneTitle: run.sceneTitle,
                challengeCode: run.challengeCode,
                frames: cap.frames,
                captureMode: "headless-cdp",
                audit: item.audit,
                store: this.deps.store,
                signal: controller.signal
              });
              await this.deps.store.upsertRun(run);
            } catch {
            }
          }
        }
      } else if (plan.module === "reasoning") {
        const run = await executeReasoningRun({
          gatewayUrl: this.deps.gatewayUrl,
          apiKey: this.deps.apiKey,
          store: this.deps.store,
          events: this.deps.events,
          targets: plan.targets,
          suiteId: plan.options.suiteId,
          planId: plan.id,
          signal: controller.signal
        });
        runId = run.id;
      } else if (plan.module === "fingerprint") {
        const run = await executeFingerprintRun({
          gatewayUrl: this.deps.gatewayUrl,
          apiKey: this.deps.apiKey,
          store: this.deps.store,
          events: this.deps.events,
          bankManager: this.deps.bankManager,
          targets: plan.targets,
          earlyStop: plan.options.earlyStop !== false,
          includeTokenizer: Boolean(plan.options.includeTokenizer),
          planId: plan.id,
          signal: controller.signal
        });
        runId = run.id;
      }
      plan.lastRunAt = (/* @__PURE__ */ new Date()).toISOString();
      await this.deps.store.upsertPlan(plan);
      await this.deps.store.finishReceipt(
        receipt.id,
        controller.signal.aborted ? "aborted" : "completed",
        { runId }
      );
      this.deps.events.emit("plan:update", { planId: plan.id, plan });
      return { runId };
    } catch (err2) {
      await this.deps.store.finishReceipt(receipt.id, "failed", {
        error: err2.message
      });
      throw err2;
    } finally {
      this.activeControllers.delete(plan.id);
    }
  }
};

// src/demo/seed.ts
var DEMO_TARGETS = [
  {
    id: "anthropic/sub-alpha::claude-sonnet-5",
    provider: "anthropic",
    providerLabel: "Anthropic",
    accountPin: "anthropic/sub-alpha",
    accountLabel: "claude-pro-main",
    model: "claude-sonnet-5",
    displayModel: "claude-sonnet-5",
    protocol: "chat",
    pricing: { inputPer1M: 3, outputPer1M: 15 },
    source: "demo"
  },
  {
    id: "openai/codex-beta::gpt-5.2",
    provider: "openai",
    providerLabel: "OpenAI",
    accountPin: "openai/codex-beta",
    accountLabel: "openai-plus-02",
    model: "gpt-5.2",
    displayModel: "gpt-5.2",
    protocol: "responses",
    pricing: { inputPer1M: 2.5, outputPer1M: 10 },
    source: "demo"
  },
  {
    id: "google/gemini-gamma::gemini-3.5-pro",
    provider: "google",
    providerLabel: "Google",
    accountPin: "google/gemini-gamma",
    accountLabel: "gemini-ultra-01",
    model: "gemini-3.5-pro",
    displayModel: "gemini-3.5-pro",
    protocol: "chat",
    pricing: { inputPer1M: 1.25, outputPer1M: 5 },
    source: "demo"
  }
];
function makeDemoPelicanSvg(code, accent, skyTop, skyBot) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="500" viewBox="0 0 800 500">
  <defs>
    <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${skyTop}"/>
      <stop offset="100%" stop-color="${skyBot}"/>
    </linearGradient>
  </defs>
  <rect width="800" height="500" fill="url(#sky)"/>
  <circle cx="650" cy="110" r="46" fill="#ffd27d" opacity="0.9"/>
  <g opacity="0.6">
    <ellipse cx="180" cy="95" rx="60" ry="18" fill="#ffffff">
      <animateTransform attributeName="transform" type="translate" from="-120 0" to="920 0" dur="14s" repeatCount="indefinite"/>
    </ellipse>
    <ellipse cx="480" cy="140" rx="45" ry="14" fill="#ffffff">
      <animateTransform attributeName="transform" type="translate" from="-200 0" to="920 0" dur="18s" repeatCount="indefinite"/>
    </ellipse>
  </g>
  <rect y="365" width="800" height="135" fill="#2c3e50"/>
  <rect y="365" width="800" height="12" fill="#8d6e63"/>
  <g transform="translate(260, 210)">
    <g transform="translate(65, 145)">
      <circle r="48" fill="none" stroke="#e2e8f0" stroke-width="6"/>
      <g>
        <line x1="-44" y1="0" x2="44" y2="0" stroke="#94a3b8" stroke-width="3"/>
        <line x1="0" y1="-44" x2="0" y2="44" stroke="#94a3b8" stroke-width="3"/>
        <animateTransform attributeName="transform" type="rotate" from="0" to="360" dur="1.4s" repeatCount="indefinite"/>
      </g>
    </g>
    <g transform="translate(235, 145)">
      <circle r="48" fill="none" stroke="#e2e8f0" stroke-width="6"/>
      <g>
        <line x1="-44" y1="0" x2="44" y2="0" stroke="#94a3b8" stroke-width="3"/>
        <line x1="0" y1="-44" x2="0" y2="44" stroke="#94a3b8" stroke-width="3"/>
        <animateTransform attributeName="transform" type="rotate" from="0" to="360" dur="1.4s" repeatCount="indefinite"/>
      </g>
    </g>
    <path d="M65 145 L145 145 L195 85 L110 85 Z M195 85 L235 145 M195 85 L188 55 L218 55" fill="none" stroke="${accent}" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/>
    <rect x="115" y="102" width="66" height="22" rx="4" fill="#0f172a" stroke="#f8fafc" stroke-width="1.5"/>
    <text x="148" y="117" text-anchor="middle" font-family="monospace" font-size="12" font-weight="bold" fill="#38bdf8">${code}</text>
    <g>
      <animateTransform attributeName="transform" type="translate" values="0 0; 0 -5; 0 0" dur="0.7s" repeatCount="indefinite"/>
      <ellipse cx="122" cy="52" rx="42" ry="26" fill="#f8fafc" stroke="#cbd5e1" stroke-width="2"/>
      <path d="M98 48 Q128 24 152 54 Q122 68 98 48 Z" fill="#e2e8f0">
        <animateTransform attributeName="transform" type="rotate" values="-8 122 52; 10 122 52; -8 122 52" dur="0.7s" repeatCount="indefinite"/>
      </path>
      <circle cx="158" cy="24" r="18" fill="#f8fafc" stroke="#cbd5e1" stroke-width="2"/>
      <circle cx="163" cy="20" r="3" fill="#0f172a"/>
      <path d="M172 20 L234 26 L186 44 Q172 44 170 30 Z" fill="#f59e0b" stroke="#d97706" stroke-width="2"/>
      <path d="M126 76 L146 135" stroke="#f97316" stroke-width="6" stroke-linecap="round">
        <animateTransform attributeName="transform" type="rotate" values="-18 126 76; 18 126 76; -18 126 76" dur="1.4s" repeatCount="indefinite"/>
      </path>
    </g>
  </g>
</svg>`;
}
async function seedDemoStoreIfEmpty(store) {
  if (store.getRuns().length > 0) return;
  const scene = PELICAN_SCENES[0];
  const code = "K7M4P9";
  const now = Date.now();
  const svgA = makeDemoPelicanSvg(code, "#38bdf8", "#1e3a5f", "#f97316");
  const svgB = makeDemoPelicanSvg(code, "#f43f5e", "#312e81", "#fb7185");
  const artA = await store.savePreview({
    runId: "demo-pelican-1",
    itemId: "demo-pitem-1",
    kind: "svg",
    code: svgA,
    challengeCode: code,
    createdAt: new Date(now - 36e5).toISOString()
  });
  const artB = await store.savePreview({
    runId: "demo-pelican-1",
    itemId: "demo-pitem-2",
    kind: "svg",
    code: svgB,
    challengeCode: code,
    createdAt: new Date(now - 36e5).toISOString()
  });
  const demoPelican = {
    id: "demo-pelican-1",
    module: "pelican",
    createdAt: new Date(now - 36e5).toISOString(),
    sceneId: scene.id,
    sceneTitle: scene.title,
    challengeCode: code,
    prompt: `Demo pelican prompt (${scene.title}, code ${code})`,
    items: [
      {
        id: "demo-pitem-1",
        target: DEMO_TARGETS[0],
        status: "done",
        latencyMs: 4280,
        usage: { promptTokens: 280, completionTokens: 1620, totalTokens: 1900, estimatedCostUsd: 0.0251 },
        routeVerification: {
          status: "verified",
          requestedProvider: "anthropic",
          requestedAccount: "anthropic/sub-alpha",
          requestedModel: "claude-sonnet-5",
          observedProvider: "anthropic",
          observedAccount: "anthropic/sub-alpha",
          observedModel: "claude-sonnet-5"
        },
        previewId: artA.id,
        artworkKind: "svg",
        audit: auditPelicanArtwork(extractPelicanArtwork(svgA), code),
        visualJudge: {
          judgeModel: "gemini-3.5-pro",
          judgeProvider: "google",
          captureMode: "browser-svg",
          frameCount: 6,
          motionDetected: true,
          frameDiffScore: 0.142,
          dimensions: {
            pelicanAnatomy: 22,
            bicycleMechanics: 21,
            motionQuality: 17,
            scenePromptAdherence: 14,
            aestheticCraft: 13
          },
          rawTotal: 87,
          cappedTotal: 87,
          capReasons: [],
          summary: "\u9E48\u9E55\u5927\u5599\u4E0E\u8F66\u67B6\u7ED3\u6784\u6E05\u6670\uFF0C\u8F66\u8F6E\u65CB\u8F6C\u3001\u7FC5\u8180\u4E0E\u4E91\u5C42\u5747\u6709\u8FDE\u7EED\u52A8\u6548\uFF0C6 \u4F4D\u6821\u9A8C\u7801\u6E05\u6670\u53EF\u8FA8\u3002",
          judgedAt: new Date(now - 35e5).toISOString()
        }
      },
      {
        id: "demo-pitem-2",
        target: DEMO_TARGETS[1],
        status: "done",
        latencyMs: 5110,
        usage: { promptTokens: 280, completionTokens: 1490, totalTokens: 1770, estimatedCostUsd: 0.0156 },
        routeVerification: {
          status: "verified",
          requestedProvider: "openai",
          requestedAccount: "openai/codex-beta",
          requestedModel: "gpt-5.2",
          observedProvider: "openai",
          observedAccount: "openai/codex-beta",
          observedModel: "gpt-5.2"
        },
        previewId: artB.id,
        artworkKind: "svg",
        audit: auditPelicanArtwork(extractPelicanArtwork(svgB), code),
        visualJudge: {
          judgeModel: "gemini-3.5-pro",
          judgeProvider: "google",
          captureMode: "browser-svg",
          frameCount: 6,
          motionDetected: true,
          frameDiffScore: 0.138,
          dimensions: {
            pelicanAnatomy: 21,
            bicycleMechanics: 20,
            motionQuality: 16,
            scenePromptAdherence: 13,
            aestheticCraft: 12
          },
          rawTotal: 82,
          cappedTotal: 82,
          capReasons: [],
          summary: "\u6574\u4F53\u9A91\u884C\u59FF\u6001\u81EA\u7136\uFF0C\u914D\u8272\u4E0E\u65E5\u843D\u6D77\u666F\u6C1B\u56F4\u5951\u5408\uFF0C\u6821\u9A8C\u7801\u51C6\u786E\u5D4C\u5165\u8F66\u67B6\u3002",
          judgedAt: new Date(now - 348e4).toISOString()
        }
      }
    ]
  };
  const seed = 424242;
  const qs = generateReasoningQuestions("candy-classic-v1", seed);
  const demoReasoning = {
    id: "demo-reasoning-1",
    module: "reasoning",
    createdAt: new Date(now - 24e5).toISOString(),
    suiteId: "candy-classic-v1",
    suiteVersion: "1.0",
    seed,
    questions: qs.map((q) => ({
      id: q.id,
      title: q.title,
      category: q.category,
      prompt: q.prompt,
      expectedAnswer: q.expectedAnswer
    })),
    items: [
      {
        id: "demo-ritem-1",
        target: DEMO_TARGETS[0],
        status: "done",
        correctCount: 3,
        totalCount: 3,
        accuracy: 100,
        latencyMs: 3920,
        usage: { promptTokens: 420, completionTokens: 610, totalTokens: 1030, estimatedCostUsd: 0.0104 },
        routeVerification: {
          status: "verified",
          requestedProvider: "anthropic",
          requestedAccount: "anthropic/sub-alpha",
          requestedModel: "claude-sonnet-5",
          observedProvider: "anthropic",
          observedModel: "claude-sonnet-5"
        },
        answers: qs.map((q) => ({
          questionId: q.id,
          title: q.title,
          category: q.category,
          expectedAnswer: q.expectedAnswer,
          extractedAnswer: q.expectedAnswer,
          correct: true,
          rawExcerpt: `\u9010\u6B65\u63A8\u5BFC\u5B8C\u6210\u3002
FINAL_ANSWER: ${q.expectedAnswer}`,
          latencyMs: 1300,
          usage: { promptTokens: 140, completionTokens: 203, totalTokens: 343, estimatedCostUsd: 34e-4 },
          routeVerification: {
            status: "verified",
            requestedModel: "claude-sonnet-5",
            observedModel: "claude-sonnet-5"
          }
        }))
      },
      {
        id: "demo-ritem-2",
        target: DEMO_TARGETS[1],
        status: "done",
        correctCount: 2,
        totalCount: 3,
        accuracy: 66.7,
        latencyMs: 4410,
        usage: { promptTokens: 420, completionTokens: 540, totalTokens: 960, estimatedCostUsd: 65e-4 },
        routeVerification: {
          status: "verified",
          requestedProvider: "openai",
          requestedAccount: "openai/codex-beta",
          requestedModel: "gpt-5.2",
          observedProvider: "openai",
          observedModel: "gpt-5.2"
        },
        answers: qs.map((q, idx) => ({
          questionId: q.id,
          title: q.title,
          category: q.category,
          expectedAnswer: q.expectedAnswer,
          extractedAnswer: idx === 0 ? String(Number(q.expectedAnswer) - 1) : q.expectedAnswer,
          correct: idx !== 0,
          rawExcerpt: `FINAL_ANSWER: ${idx === 0 ? Number(q.expectedAnswer) - 1 : q.expectedAnswer}`,
          latencyMs: 1470,
          usage: { promptTokens: 140, completionTokens: 180, totalTokens: 320, estimatedCostUsd: 21e-4 },
          routeVerification: {
            status: "verified",
            requestedModel: "gpt-5.2",
            observedModel: "gpt-5.2"
          }
        }))
      }
    ]
  };
  const demoFingerprint = {
    id: "demo-fp-1",
    module: "fingerprint",
    createdAt: new Date(now - 12e5).toISOString(),
    strictMode: false,
    earlyStop: true,
    includeTokenizer: true,
    snapshotSha256: "37c2117e6c96658a23affeb43fffe65504aef3ee50e29fc33c998e99c2e1fda7",
    items: [
      {
        id: "demo-fpitem-1",
        target: DEMO_TARGETS[0],
        status: "done",
        decision: "scored",
        snapshotSha256: "37c2117e6c96658a23affeb43fffe65504aef3ee50e29fc33c998e99c2e1fda7",
        snapshotBuiltAt: "2026-12-14T11:57:33.071Z",
        topCandidate: {
          id: "claude-sonnet-5",
          displayName: "claude-sonnet-5",
          family: "claude",
          familyName: "Claude",
          score: 3.142,
          probability: 0.918,
          rank: 1
        },
        candidates: [
          { id: "claude-sonnet-5", displayName: "claude-sonnet-5", family: "claude", familyName: "Claude", score: 3.142, probability: 0.918, rank: 1 },
          { id: "claude-opus-5", displayName: "claude-opus-5", family: "claude", familyName: "Claude", score: 1.984, probability: 0.064, rank: 2 },
          { id: "claude-sonnet-4.6", displayName: "claude-sonnet-4.6", family: "claude", familyName: "Claude", score: 1.12, probability: 0.018, rank: 3 }
        ],
        samples: [
          { index: 1, language: "zh", expectedCount: 308, parsedCount: 308, valid: true, truncatedEarly: true, latencyMs: 3120, routeVerification: { status: "verified", requestedModel: "claude-sonnet-5", observedModel: "claude-sonnet-5" }, usage: { promptTokens: 112, completionTokens: 920, totalTokens: 1032, estimatedCostUsd: 0.0141 }, diagnostics: { hasNegativeOrDecimal: false, lag1Autocorr: -0.34, adjacentSmallStepRatio: 0.021, gap13SmallStepRatio: 0.041 } },
          { index: 2, language: "en", expectedCount: 299, parsedCount: 299, valid: true, truncatedEarly: true, latencyMs: 2890, routeVerification: { status: "verified", requestedModel: "claude-sonnet-5", observedModel: "claude-sonnet-5" }, usage: { promptTokens: 104, completionTokens: 890, totalTokens: 994, estimatedCostUsd: 0.0136 }, diagnostics: { hasNegativeOrDecimal: false, lag1Autocorr: -0.31, adjacentSmallStepRatio: 0.028, gap13SmallStepRatio: 0.048 } },
          { index: 3, language: "ja", expectedCount: 321, parsedCount: 321, valid: true, truncatedEarly: false, latencyMs: 3410, routeVerification: { status: "verified", requestedModel: "claude-sonnet-5", observedModel: "claude-sonnet-5" }, usage: { promptTokens: 121, completionTokens: 960, totalTokens: 1081, estimatedCostUsd: 0.0148 }, diagnostics: { hasNegativeOrDecimal: false, lag1Autocorr: -0.37, adjacentSmallStepRatio: 0.019, gap13SmallStepRatio: 0.036 } }
        ],
        routeVerification: {
          status: "verified",
          requestedProvider: "anthropic",
          requestedAccount: "anthropic/sub-alpha",
          requestedModel: "claude-sonnet-5",
          observedProvider: "anthropic",
          observedAccount: "anthropic/sub-alpha",
          observedModel: "claude-sonnet-5"
        },
        tokenizerProbe: {
          status: "done",
          answeredProbes: 12,
          baselineDrift: false,
          verdict: {
            status: "match",
            claimedModel: "claude-sonnet-5",
            expectedClass: null,
            topClass: "unknown",
            topLab: "Anthropic (Closed)",
            topSeries: "\u95ED\u6E90\u4E13\u7528\u5206\u8BCD\u5668\uFF08\u7B26\u5408 Claude \u5B98\u65B9\u9884\u671F\uFF09",
            topProbability: 0.994,
            unknownProbability: 0.994,
            relatedProbability: 2e-3
          },
          topClasses: [
            { id: "o200k_base", lab: "OpenAI", series: "o200k_base", seriesZh: "OpenAI o200k", probability: 4e-3 },
            { id: "deepseek_v3", lab: "DeepSeek", series: "DeepSeek-V3", seriesZh: "DeepSeek V3", probability: 2e-3 }
          ]
        },
        usage: { promptTokens: 337, completionTokens: 2770, totalTokens: 3107, estimatedCostUsd: 0.0425 },
        latencyMs: 9420,
        note: "\u53C2\u8003\u5E93\u5185\u95ED\u96C6\u6392\u5E8F\uFF08\u975E\u7EDD\u5BF9\u8EAB\u4EFD\u8BC1\u660E\uFF09\uFF0C\u8DEF\u7531\u4E0E\u5206\u8BCD\u5668\u63A2\u6D4B\u5747\u4E0E\u58F0\u660E\u4E00\u81F4\u3002"
      }
    ]
  };
  const demoPlan = {
    id: "demo-plan-fp",
    name: "\u4E3B\u529B\u8D26\u53F7\u6BCF\u5C0F\u65F6\u6307\u7EB9+\u5206\u8BCD\u5668\u5DE1\u68C0",
    module: "fingerprint",
    enabled: false,
    intervalMinutes: 120,
    jitterMinutes: 10,
    quietWindow: { enabled: true, start: "23:30", end: "07:30" },
    holidayRegion: "CN",
    restDaySamples: 3,
    targets: [DEMO_TARGETS[0]],
    options: { includeTokenizer: true, earlyStop: true },
    lastRunAt: demoFingerprint.createdAt
  };
  await store.upsertRun(demoPelican);
  await store.upsertRun(demoReasoning);
  await store.upsertRun(demoFingerprint);
  await store.upsertPlan(demoPlan);
  await store.recordUsage("anthropic", "claude-pro-main", "claude-sonnet-5", {
    promptTokens: 1037,
    completionTokens: 5e3,
    totalTokens: 6037,
    estimatedCostUsd: 0.078
  });
  await store.recordUsage("openai", "openai-plus-02", "gpt-5.2", {
    promptTokens: 700,
    completionTokens: 2030,
    totalTokens: 2730,
    estimatedCostUsd: 0.0221
  });
}

// src/service/server.ts
var MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2"
};
var MAX_JSON_BODY_BYTES = 16 * 1024 * 1024;
function resolveUiDir() {
  const here = dirname3(fileURLToPath3(import.meta.url));
  const candidates = [
    resolve4(here, "..", "..", "dist", "ui"),
    resolve4(here, "ui"),
    join6(process.cwd(), "dist", "ui")
  ];
  for (const dir of candidates) {
    if (existsSync5(join6(dir, "index.html"))) return dir;
  }
  return candidates[0];
}
function validateUiOrigin(raw) {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.origin === "null") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}
function buildServiceCsp(port, uiOrigin) {
  const sources = [
    `'self'`,
    `http://127.0.0.1:${port}`,
    `http://localhost:${port}`,
    `http://[::1]:${port}`
  ];
  if (uiOrigin && !sources.includes(uiOrigin)) {
    sources.push(uiOrigin);
  }
  const srcList = sources.join(" ");
  return [
    `default-src ${srcList}`,
    `script-src ${srcList}`,
    `style-src ${srcList} 'unsafe-inline'`,
    `img-src ${srcList} data: blob:`,
    `connect-src ${srcList}`,
    `font-src ${srcList} data:`,
    `frame-src 'self' data: blob:`,
    `object-src 'none'`,
    `base-uri 'self'`
  ].join("; ");
}
function isAllowedHost(hostHeader, port) {
  if (!hostHeader) return false;
  const normalized = hostHeader.trim().toLowerCase();
  return normalized === `127.0.0.1:${port}` || normalized === `localhost:${port}` || normalized === `[::1]:${port}`;
}
function resolveAllowedCorsOrigin(originHeader, port, knownUiOrigins) {
  if (!originHeader) return null;
  const trimmed = originHeader.trim();
  if (trimmed === "null") return "null";
  const low = trimmed.toLowerCase();
  if (low === `http://127.0.0.1:${port}` || low === `http://localhost:${port}` || low === `http://[::1]:${port}`) {
    return trimmed;
  }
  if (knownUiOrigins.has(trimmed)) return trimmed;
  return null;
}
async function readOrCreateSalt(dataDir) {
  const saltPath = join6(dataDir, ".service-identity-salt");
  await mkdir4(dataDir, { recursive: true, mode: 448 });
  try {
    return (await readFile4(saltPath, "utf8")).trim();
  } catch {
    const salt = randomBytes7(32).toString("hex");
    try {
      const fh = await open4(saltPath, "wx", 384);
      try {
        await fh.writeFile(salt, "utf8");
        await fh.sync();
      } finally {
        await fh.close();
      }
      return salt;
    } catch {
      return (await readFile4(saltPath, "utf8")).trim();
    }
  }
}
async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > MAX_JSON_BODY_BYTES) {
      throw Object.assign(new Error("Request body too large"), { statusCode: 413 });
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  return JSON.parse(raw);
}
function parseFiniteInt(val, fallback, min, max) {
  if (val === void 0 || val === null || val === "") return fallback;
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}
var lastGeneration = 0;
function nextGeneration() {
  const now = Date.now();
  lastGeneration = now > lastGeneration ? now : lastGeneration + 1;
  return lastGeneration;
}
async function startLabServer(config) {
  const store = new LabStore(config.dataDir);
  const events = new EventStreamHub();
  const bankManager = new FingerprintBankManager(config.dataDir, config.bankSource);
  const scheduler = new MonitorScheduler({
    gatewayUrl: config.gatewayUrl,
    apiKey: config.apiKey,
    store,
    events,
    bankManager,
    demo: config.demo
  });
  const sessionToken = randomBytes7(32).toString("hex");
  const controlToken = makeControlToken();
  const ownerNonce = randomBytes7(12).toString("hex");
  const generation = nextGeneration();
  const knownUiOrigins = /* @__PURE__ */ new Set();
  const sockets = /* @__PURE__ */ new Set();
  const activeJobs = /* @__PURE__ */ new Map();
  const uiDir = resolveUiDir();
  const salt = await readOrCreateSalt(config.dataDir);
  const configDigest = createHmac("sha256", salt).update(JSON.stringify({ gatewayUrl: config.gatewayUrl, apiKey: config.apiKey, demo: config.demo })).digest("hex");
  let boundPort = config.port;
  let closed = false;
  const sendJson = (res, status, payload, corsOrigin, headOnly = false) => {
    const body = JSON.stringify(payload);
    const headers = {
      "content-type": "application/json; charset=utf-8",
      "content-length": String(Buffer.byteLength(body, "utf8")),
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      vary: "Origin"
    };
    if (corsOrigin) headers["access-control-allow-origin"] = corsOrigin;
    res.writeHead(status, headers);
    res.end(headOnly ? void 0 : body);
  };
  const server = http2.createServer(async (req, res) => {
    try {
      const method = (req.method || "GET").toUpperCase();
      const isHead = method === "HEAD";
      const originHeader = typeof req.headers.origin === "string" ? req.headers.origin : void 0;
      if (!isAllowedHost(req.headers.host, boundPort)) {
        res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
        res.end(isHead ? void 0 : "Forbidden host");
        return;
      }
      const parsedUrl = new URL(req.url || "/", `http://127.0.0.1:${boundPort}`);
      const pathname = parsedUrl.pathname;
      if ((method === "GET" || isHead) && pathname === "/_lab/health") {
        sendJson(
          res,
          200,
          {
            ok: true,
            service: "magpie-model-lab-pro",
            version: "0.2.3",
            port: boundPort,
            configDigest,
            demo: config.demo
          },
          null,
          isHead
        );
        return;
      }
      if (method === "POST" && pathname === "/internal/handover") {
        if (originHeader) {
          res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
          res.end("Browser origins forbidden");
          return;
        }
        const providedControl = String(req.headers["x-lab-control"] || "");
        if (!safeTokenEquals(providedControl, controlToken)) {
          res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
          res.end("Invalid control token");
          return;
        }
        const body = await readJsonBody(req);
        if (typeof body.newerThan === "number" && body.newerThan < generation) {
          sendJson(res, 409, { ok: false, reason: "stale_generation" }, null);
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
        res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
        res.end(isHead ? void 0 : "Forbidden origin");
        return;
      }
      if (method === "OPTIONS") {
        const headers = {
          "access-control-allow-methods": "GET, HEAD, POST, DELETE, OPTIONS",
          "access-control-allow-headers": "content-type, authorization, x-lab-token",
          "access-control-max-age": "600",
          vary: "Origin"
        };
        if (corsOrigin) headers["access-control-allow-origin"] = corsOrigin;
        res.writeHead(204, headers);
        res.end();
        return;
      }
      if ((method === "GET" || isHead) && (pathname === "/" || pathname === "/index.html")) {
        const uiOrigin = validateUiOrigin(parsedUrl.searchParams.get("uiOrigin"));
        if (uiOrigin) knownUiOrigins.add(uiOrigin);
        const htmlPath = join6(uiDir, "index.html");
        let html;
        if (existsSync5(htmlPath)) {
          html = await readFile4(htmlPath, "utf8");
        } else {
          html = `<!doctype html><html><head><meta charset="utf-8"/><title>Model Lab Pro</title></head><body><div id="root">UI bundle missing. Run npm run build.</div></body></html>`;
        }
        const bootPayload = {
          token: sessionToken,
          demo: config.demo,
          theme: parsedUrl.searchParams.get("theme") || "",
          lang: parsedUrl.searchParams.get("lang") || "zh-Hans",
          provider: parsedUrl.searchParams.get("provider") || "",
          tab: parsedUrl.searchParams.get("tab") || "pelican",
          chromeAvailable: Boolean(detectHeadlessChromeBinary())
        };
        const metaTag = `<meta name="model-lab-boot" content="${escapeHtmlAttr(JSON.stringify(bootPayload))}" />`;
        const injected = html.includes("</head>") ? html.replace("</head>", `  ${metaTag}
  </head>`) : `${metaTag}${html}`;
        const headers = {
          "content-type": "text/html; charset=utf-8",
          "content-length": String(Buffer.byteLength(injected, "utf8")),
          "cache-control": "no-store",
          "content-security-policy": buildServiceCsp(boundPort, uiOrigin),
          "x-content-type-options": "nosniff",
          vary: "Origin"
        };
        if (corsOrigin) headers["access-control-allow-origin"] = corsOrigin;
        res.writeHead(200, headers);
        res.end(isHead ? void 0 : injected);
        return;
      }
      if (pathname.startsWith("/api/")) {
        const headerToken = String(req.headers["x-lab-token"] || "");
        const authHeader = String(req.headers.authorization || "");
        const bearerToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
        const provided = headerToken || bearerToken;
        if (!safeTokenEquals(provided, sessionToken)) {
          sendJson(
            res,
            401,
            { error: "\u4F1A\u8BDD\u4EE4\u724C\u5DF2\u5931\u6548\uFF0C\u8BF7\u5237\u65B0\u9875\u9762\u91CD\u65B0\u63E1\u624B\u3002", code: "SESSION_EXPIRED" },
            corsOrigin,
            isHead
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
          sendJson
        });
        return;
      }
      if (method === "GET" || isHead) {
        const cleanRel = pathname.replace(/^\/+/, "");
        const resolvedPath = resolve4(uiDir, cleanRel);
        const rel = relative(uiDir, resolvedPath);
        if (!rel || rel.startsWith("..") || rel.includes("..") || !existsSync5(resolvedPath)) {
          res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
          res.end(isHead ? void 0 : "Not Found");
          return;
        }
        let st;
        try {
          st = statSync(resolvedPath);
        } catch {
          res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
          res.end(isHead ? void 0 : "Not Found");
          return;
        }
        if (!st.isFile()) {
          res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
          res.end(isHead ? void 0 : "Not Found");
          return;
        }
        const content = isHead ? null : await readFile4(resolvedPath);
        const ext = extname(resolvedPath).toLowerCase();
        const headers = {
          "content-type": MIME_TYPES[ext] || "application/octet-stream",
          "content-length": String(st.size),
          "cache-control": cleanRel.startsWith("assets/") ? "public, max-age=31536000, immutable" : "no-cache",
          "x-content-type-options": "nosniff",
          vary: "Origin"
        };
        if (corsOrigin) headers["access-control-allow-origin"] = corsOrigin;
        res.writeHead(200, headers);
        res.end(isHead ? void 0 : content);
        return;
      }
      res.writeHead(405, { "content-type": "text/plain; charset=utf-8" });
      res.end("Method Not Allowed");
    } catch (err2) {
      const status = err2?.statusCode || 500;
      const msg = err2?.message || "Internal Server Error";
      const safeMsg = config.apiKey ? msg.replaceAll(config.apiKey, "[REDACTED]") : msg;
      if (!res.headersSent) {
        sendJson(res, status, { error: safeMsg }, null);
      }
    }
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  const listenOnce = () => new Promise((resolvePort, rejectPort) => {
    const onError = (err2) => {
      server.off("listening", onListening);
      rejectPort(err2);
    };
    const onListening = () => {
      server.off("error", onError);
      const addr = server.address();
      const actualPort = typeof addr === "object" && addr ? addr.port : config.port;
      resolvePort(actualPort);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(config.port, "127.0.0.1");
  });
  try {
    boundPort = await listenOnce();
  } catch (err2) {
    if (err2?.code === "EADDRINUSE" && config.port > 0) {
      const existingHealth = await probeExistingServiceHealth(config.port);
      if (existingHealth && existingHealth.configDigest === configDigest) {
        const handedOver = await requestPortHandover(config.dataDir, config.port, generation);
        if (!handedOver) {
          events.closeAll();
          return {
            port: config.port,
            url: `http://127.0.0.1:${config.port}/`,
            sessionToken,
            controlToken,
            sharedExisting: true,
            store,
            close: async () => {
            }
          };
        }
      } else {
        const handedOver = await requestPortHandover(config.dataDir, config.port, generation);
        if (!handedOver) throw err2;
      }
      let bound = false;
      let lastErr = err2;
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
      throw err2;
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
    startedAt: (/* @__PURE__ */ new Date()).toISOString()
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
      }
    }
    sockets.clear();
    await new Promise((resolveClose) => server.close(() => resolveClose()));
  };
  return {
    port: boundPort,
    url: `http://127.0.0.1:${boundPort}/`,
    sessionToken,
    controlToken,
    store,
    close: closeAll
  };
}
function escapeHtmlAttr(value) {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}
async function handleApiRequest(ctx) {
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
    sendJson
  } = ctx;
  const emitSummaryRefresh = () => {
    const runs = store.getRuns();
    events.emit(
      "summary:update",
      {
        plans: store.getPlans(),
        usageLedger: store.getUsageLedger(),
        fingerprintCalendar: store.getFingerprintCalendar(30),
        degradationVerdicts: evaluateDegradationVerdicts(runs),
        activeRunIds: Array.from(activeJobs.keys())
      },
      "summary"
    );
  };
  if (method === "GET" && pathname === "/api/events") {
    events.addClient(res, corsOrigin || void 0);
    return;
  }
  if (method === "GET" && pathname === "/api/targets") {
    if (config.demo) {
      sendJson(res, 200, { targets: DEMO_TARGETS, warnings: [], demo: true }, corsOrigin);
      return;
    }
    const discovered = await discoverMagpieTargets({
      gatewayUrl: config.gatewayUrl,
      apiKey: config.apiKey
    });
    sendJson(res, 200, { ...discovered, demo: false }, corsOrigin);
    return;
  }
  if (method === "GET" && pathname === "/api/bootstrap") {
    const [discovered, snapshots, currentSnapshot] = await Promise.all([
      config.demo ? Promise.resolve({ targets: DEMO_TARGETS, warnings: [] }) : discoverMagpieTargets({ gatewayUrl: config.gatewayUrl, apiKey: config.apiKey }),
      bankManager.listSnapshots(),
      bankManager.getCurrentMeta()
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
        settings: store.getSettings()
      },
      corsOrigin
    );
    return;
  }
  const previewMatch = pathname.match(/^\/api\/preview\/([a-f0-9]{16,64})\/payload$/i);
  if (method === "GET" && previewMatch) {
    const art = store.getPreview(previewMatch[1]);
    if (!art) {
      sendJson(res, 404, { error: "\u9884\u89C8\u4F5C\u54C1\u4E0D\u5B58\u5728\u6216\u5DF2\u88AB\u6E05\u7406\u3002" }, corsOrigin);
      return;
    }
    sendJson(
      res,
      200,
      { id: art.id, kind: art.kind, code: art.code, challengeCode: art.challengeCode },
      corsOrigin
    );
    return;
  }
  const cancelMatch = pathname.match(/^\/api\/runs\/([^/]+)\/cancel$/);
  if (method === "POST" && cancelMatch) {
    const runId = cancelMatch[1];
    const job = activeJobs.get(runId);
    if (!job) {
      sendJson(res, 200, { ok: false, message: "\u8BE5\u4EFB\u52A1\u672A\u5728\u8FD0\u884C\u4E2D\u3002" }, corsOrigin);
      return;
    }
    job.controller.abort();
    emitSummaryRefresh();
    sendJson(res, 200, { ok: true, runId }, corsOrigin);
    return;
  }
  if (method === "POST" && pathname === "/api/runs/pelican") {
    const body = await readJsonBody(req);
    const targets = Array.isArray(body.targets) ? body.targets : [];
    if (!targets.length) {
      sendJson(res, 400, { error: "\u8BF7\u81F3\u5C11\u9009\u62E9\u4E00\u4E2A\u6D4B\u8BD5\u76EE\u6807\u6A21\u578B\u3002" }, corsOrigin);
      return;
    }
    const pendingRun = createPendingPelicanRun({
      targets,
      sceneId: body.sceneId,
      reasoningEffort: body.reasoningEffort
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
      signal: ctrl.signal
    }).catch(() => {
    }).finally(() => {
      activeJobs.delete(pendingRun.id);
      emitSummaryRefresh();
    });
    activeJobs.set(pendingRun.id, { controller: ctrl, promise: jobPromise });
    events.emit("run:update", { runId: pendingRun.id, module: "pelican", run: pendingRun }, `run:${pendingRun.id}`);
    emitSummaryRefresh();
    sendJson(res, 202, { run: pendingRun, accepted: true }, corsOrigin);
    return;
  }
  const retryPelicanMatch = pathname.match(/^\/api\/runs\/pelican\/([^/]+)\/retry$/);
  if (method === "POST" && retryPelicanMatch) {
    const existing = store.getRun(retryPelicanMatch[1]);
    if (!existing || existing.module !== "pelican") {
      sendJson(res, 404, { error: "\u672A\u627E\u5230\u5BF9\u5E94\u7684\u9E48\u9E55\u6D4B\u8BD5\u8BB0\u5F55\u3002" }, corsOrigin);
      return;
    }
    if (activeJobs.has(existing.id)) {
      sendJson(res, 409, { error: "\u8BE5\u6279\u6B21\u6B63\u5728\u8FD0\u884C\u4E2D\uFF0C\u8BF7\u5148\u7B49\u5F85\u5B8C\u6210\u6216\u53D6\u6D88\u3002" }, corsOrigin);
      return;
    }
    const body = await readJsonBody(req);
    const ctrl = new AbortController();
    const jobPromise = executePelicanRun({
      gatewayUrl: config.gatewayUrl,
      apiKey: config.apiKey,
      store,
      events,
      targets: existing.items.map((i) => i.target),
      existingRun: existing,
      retryItemIds: body.itemIds ?? [],
      signal: ctrl.signal
    }).catch(() => {
    }).finally(() => {
      activeJobs.delete(existing.id);
      emitSummaryRefresh();
    });
    activeJobs.set(existing.id, { controller: ctrl, promise: jobPromise });
    emitSummaryRefresh();
    sendJson(res, 202, { run: existing, accepted: true }, corsOrigin);
    return;
  }
  const judgeMatch = pathname.match(/^\/api\/runs\/pelican\/([^/]+)\/items\/([^/]+)\/visual-judge$/);
  if (method === "POST" && judgeMatch) {
    const existing = store.getRun(judgeMatch[1]);
    if (!existing || existing.module !== "pelican") {
      sendJson(res, 404, { error: "\u672A\u627E\u5230\u9E48\u9E55\u8FD0\u884C\u8BB0\u5F55\u3002" }, corsOrigin);
      return;
    }
    const pelRun = existing;
    const item = pelRun.items.find((i) => i.id === judgeMatch[2]);
    if (!item || !item.previewId) {
      sendJson(res, 404, { error: "\u672A\u627E\u5230\u5BF9\u5E94\u7684\u4F5C\u54C1\u6761\u76EE\u3002" }, corsOrigin);
      return;
    }
    const body = await readJsonBody(req);
    if (!body.judgeTarget?.model) {
      sendJson(res, 400, { error: "\u8BF7\u5148\u9009\u62E9\u72EC\u7ACB\u7684\u89C6\u89C9\u8BC4\u59D4\u6A21\u578B\u3002" }, corsOrigin);
      return;
    }
    let frames = Array.isArray(body.frames) ? body.frames : [];
    let captureMode = body.captureMode || "browser-svg";
    if (frames.length === 0) {
      const art = store.getPreview(item.previewId);
      if (!art) {
        sendJson(res, 404, { error: "\u9884\u89C8\u5185\u5BB9\u7F3A\u5931\uFF0C\u65E0\u6CD5\u62BD\u5E27\u3002" }, corsOrigin);
        return;
      }
      const htmlDoc = art.kind === "svg" ? `<!doctype html><html><body style="margin:0;background:#111;display:grid;place-items:center;height:100vh">${art.code}</body></html>` : art.code;
      const cap = await captureFramesHeadlessCdp(htmlDoc, 6);
      if (!cap.available || cap.frames.length === 0) {
        sendJson(res, 400, { error: cap.reason || "\u65E0\u6CD5\u81EA\u52A8\u62BD\u5E27\uFF0C\u8BF7\u5728\u6D4F\u89C8\u5668\u524D\u7AEF\u62BD\u5E27\u540E\u63D0\u4EA4\u3002" }, corsOrigin);
        return;
      }
      frames = cap.frames;
      captureMode = "headless-cdp";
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
      store
    });
    item.visualJudge = result;
    await store.upsertRun(pelRun);
    events.emit("run:update", { runId: pelRun.id, module: "pelican", run: pelRun }, `run:${pelRun.id}`);
    emitSummaryRefresh();
    sendJson(res, 200, { visualJudge: result, run: pelRun }, corsOrigin);
    return;
  }
  if (method === "POST" && pathname === "/api/runs/reasoning") {
    const body = await readJsonBody(req);
    const targets = Array.isArray(body.targets) ? body.targets : [];
    if (!targets.length) {
      sendJson(res, 400, { error: "\u8BF7\u81F3\u5C11\u9009\u62E9\u4E00\u4E2A\u6D4B\u8BD5\u76EE\u6807\u6A21\u578B\u3002" }, corsOrigin);
      return;
    }
    const { run: pendingRun } = createPendingReasoningRun({
      targets,
      suiteId: body.suiteId,
      seed: body.seed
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
      signal: ctrl.signal
    }).catch(() => {
    }).finally(() => {
      activeJobs.delete(pendingRun.id);
      emitSummaryRefresh();
    });
    activeJobs.set(pendingRun.id, { controller: ctrl, promise: jobPromise });
    events.emit("run:update", { runId: pendingRun.id, module: "reasoning", run: pendingRun }, `run:${pendingRun.id}`);
    emitSummaryRefresh();
    sendJson(res, 202, { run: pendingRun, accepted: true }, corsOrigin);
    return;
  }
  if (method === "POST" && pathname === "/api/runs/fingerprint") {
    const body = await readJsonBody(req);
    const targets = Array.isArray(body.targets) ? body.targets : [];
    if (!targets.length) {
      sendJson(res, 400, { error: "\u8BF7\u81F3\u5C11\u9009\u62E9\u4E00\u4E2A\u6D4B\u8BD5\u76EE\u6807\u6A21\u578B\u3002" }, corsOrigin);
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
      includeTokenizer: Boolean(body.includeTokenizer)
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
      signal: ctrl.signal
    }).catch(() => {
    }).finally(() => {
      activeJobs.delete(pendingRun.id);
      emitSummaryRefresh();
    });
    activeJobs.set(pendingRun.id, { controller: ctrl, promise: jobPromise });
    events.emit("run:update", { runId: pendingRun.id, module: "fingerprint", run: pendingRun }, `run:${pendingRun.id}`);
    emitSummaryRefresh();
    sendJson(res, 202, { run: pendingRun, accepted: true }, corsOrigin);
    return;
  }
  if (method === "GET" && pathname === "/api/fingerprint/bank") {
    const [snapshots, current] = await Promise.all([
      bankManager.listSnapshots(),
      bankManager.getCurrentMeta()
    ]);
    sendJson(res, 200, { snapshots, current }, corsOrigin);
    return;
  }
  if (method === "POST" && pathname === "/api/fingerprint/bank/refresh") {
    const loaded = await bankManager.refreshFromRemote();
    const snapshots = await bankManager.listSnapshots();
    sendJson(res, 200, { current: loaded.meta, snapshots }, corsOrigin);
    return;
  }
  const protectMatch = pathname.match(/^\/api\/runs\/([^/]+)\/protect$/);
  if (method === "POST" && protectMatch) {
    const body = await readJsonBody(req);
    const updated = await store.setRunProtected(protectMatch[1], Boolean(body.protected));
    if (!updated) {
      sendJson(res, 404, { error: "\u8BB0\u5F55\u4E0D\u5B58\u5728\u3002" }, corsOrigin);
      return;
    }
    sendJson(res, 200, { run: updated }, corsOrigin);
    return;
  }
  const deleteRunMatch = pathname.match(/^\/api\/runs\/([^/]+)$/);
  if (method === "DELETE" && deleteRunMatch) {
    const ok = await store.deleteRun(deleteRunMatch[1]);
    if (!ok) {
      sendJson(res, 404, { error: "\u8BB0\u5F55\u4E0D\u5B58\u5728\u3002" }, corsOrigin);
      return;
    }
    emitSummaryRefresh();
    sendJson(res, 200, { ok: true }, corsOrigin);
    return;
  }
  if (method === "POST" && pathname === "/api/plans") {
    const body = await readJsonBody(req);
    const id = body.id || `plan-${Date.now()}-${randomBytes7(3).toString("hex")}`;
    const plan = {
      id,
      name: String(body.name || "\u5B9A\u65F6\u5DE1\u68C0\u8BA1\u5212").trim(),
      module: body.module === "reasoning" || body.module === "fingerprint" ? body.module : "pelican",
      enabled: Boolean(body.enabled),
      intervalMinutes: parseFiniteInt(body.intervalMinutes, 120, 60, 10080),
      jitterMinutes: parseFiniteInt(body.jitterMinutes, 10, 0, 15),
      quietWindow: {
        enabled: Boolean(body.quietWindow?.enabled),
        start: String(body.quietWindow?.start || "23:30"),
        end: String(body.quietWindow?.end || "07:30")
      },
      holidayRegion: body.holidayRegion === "US" || body.holidayRegion === "WEEKEND_ONLY" ? body.holidayRegion : "CN",
      restDaySamples: parseFiniteInt(body.restDaySamples, 3, 0, 8),
      targets: Array.isArray(body.targets) ? body.targets : [],
      options: body.options || {},
      lastRunAt: body.lastRunAt
    };
    plan.nextRunAt = plan.enabled ? computeNextScheduledTime(plan).toISOString() : void 0;
    await store.upsertPlan(plan);
    emitSummaryRefresh();
    sendJson(res, 200, { plan }, corsOrigin);
    return;
  }
  const deletePlanMatch = pathname.match(/^\/api\/plans\/([^/]+)$/);
  if (method === "DELETE" && deletePlanMatch) {
    const ok = await store.deletePlan(deletePlanMatch[1]);
    if (!ok) {
      sendJson(res, 404, { error: "\u8BA1\u5212\u4E0D\u5B58\u5728\u3002" }, corsOrigin);
      return;
    }
    emitSummaryRefresh();
    sendJson(res, 200, { ok: true }, corsOrigin);
    return;
  }
  const runNowPlanMatch = pathname.match(/^\/api\/plans\/([^/]+)\/run-now$/);
  if (method === "POST" && runNowPlanMatch) {
    const planId = runNowPlanMatch[1];
    const plan = store.getPlans().find((p) => p.id === planId);
    if (!plan) {
      sendJson(res, 404, { error: `\u672A\u627E\u5230\u5DE1\u68C0\u8BA1\u5212 ${planId}` }, corsOrigin);
      return;
    }
    void scheduler.triggerNow(planId).catch(() => {
    }).finally(() => emitSummaryRefresh());
    sendJson(res, 202, { accepted: true, planId }, corsOrigin);
    return;
  }
  if (method === "POST" && pathname === "/api/settings") {
    const body = await readJsonBody(req);
    const settings = await store.updateSettings(body);
    sendJson(res, 200, { settings }, corsOrigin);
    return;
  }
  if (method === "GET" && pathname === "/api/export") {
    sendJson(res, 200, store.exportSnapshot(), corsOrigin);
    return;
  }
  sendJson(res, 404, { error: `Unknown API route: ${method} ${pathname}` }, corsOrigin);
}

// src/plugin.ts
var GLOBAL_KEY = Symbol.for("magpie-model-lab-pro.service.v2");
function getSlot() {
  const g = globalThis;
  if (!g[GLOBAL_KEY]) {
    g[GLOBAL_KEY] = {};
  }
  return g[GLOBAL_KEY];
}
async function ensureServiceStarted(opts = {}) {
  const slot = getSlot();
  const config = resolveConfig(opts);
  const nextKey = JSON.stringify({
    port: config.port,
    gatewayUrl: config.gatewayUrl,
    apiKey: config.apiKey,
    dataDir: config.dataDir,
    demo: config.demo,
    bankSource: config.bankSource
  });
  if (slot.promise && slot.configKey !== nextKey) {
    const prev = await slot.promise.catch(() => null);
    slot.cleanupHooks?.();
    slot.cleanupHooks = void 0;
    slot.promise = void 0;
    slot.configKey = void 0;
    if (prev) await prev.close().catch(() => {
    });
  }
  if (!slot.promise) {
    slot.configKey = nextKey;
    slot.promise = startLabServer(config).then((running) => {
      slot.cleanupHooks?.();
      slot.cleanupHooks = attachHostLifecycleHooks(
        async () => {
          slot.promise = void 0;
          slot.configKey = void 0;
          await running.close();
        },
        { handleSignals: false }
      );
      return running;
    }).catch((err2) => {
      slot.promise = void 0;
      slot.configKey = void 0;
      throw err2;
    });
  }
  return slot.promise;
}
var plugin_default = {
  id: "magpie-model-lab-pro",
  server: async (_input, opts = {}) => {
    await ensureServiceStarted(opts);
    return {};
  }
};
export {
  plugin_default as default
};
