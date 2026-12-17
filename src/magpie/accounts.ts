import type { AccountTarget, ProtocolMode, TargetPricing } from '../types.ts';
import { loopbackFetch } from './loopback.ts';

interface RawModelEntry {
  id: string;
  owned_by?: string;
  provider?: string;
  magpie_via?: string;
  from?: string;
  remote?: boolean;
  gateway_key?: string;
  gatewayKey?: string;
  pricing?: {
    input?: number;
    output?: number;
    input_per_1m?: number;
    output_per_1m?: number;
  } | null;
}

interface RawAccountEntry {
  id?: string;
  pin?: string;
  name?: string;
  label?: string;
  email?: string;
  provider?: string;
  provider_name?: string;
  providerName?: string;
  enabled?: boolean;
  disabled?: boolean;
  remote?: boolean;
  magpie_via?: string;
  from?: string;
  gatewayKey?: string;
  models?: Array<string | RawModelEntry>;
}

const AGGREGATE_PREFIXES = ['auto/', 'group/', 'router/', 'fallback/'];

export function isExcludedModelOrRoute(entry: {
  id?: string;
  provider?: string;
  remote?: boolean;
  magpie_via?: string;
  from?: string;
  gatewayKey?: string;
  gateway_key?: string;
}): boolean {
  if (entry.remote === true) return true;
  if (entry.magpie_via && String(entry.magpie_via).trim() !== '') return true;
  if (entry.from && /^remote/i.test(String(entry.from).trim())) return true;
  if (entry.gatewayKey || entry.gateway_key) return true;
  const idLower = String(entry.id ?? '').toLowerCase().trim();
  const providerLower = String(entry.provider ?? '').toLowerCase().trim();
  if (providerLower === 'remote' || providerLower.startsWith('remote:')) return true;
  if (AGGREGATE_PREFIXES.some((prefix) => idLower.startsWith(prefix))) return true;
  if (idLower === 'auto' || idLower === 'group') return true;
  return false;
}

function parsePricing(raw: RawModelEntry['pricing']): TargetPricing | null {
  if (!raw || typeof raw !== 'object') return null;
  const input = raw.input_per_1m ?? raw.input;
  const output = raw.output_per_1m ?? raw.output;
  if (typeof input === 'number' && Number.isFinite(input) && typeof output === 'number' && Number.isFinite(output)) {
    return { inputPer1M: input, outputPer1M: output };
  }
  return null;
}

function defaultProtocolForModel(provider: string, model: string): ProtocolMode {
  const combined = `${provider} ${model}`.toLowerCase();
  if (
    combined.includes('codex') ||
    /\bo[134](?:-|$)/.test(combined) ||
    /\bgpt-5(?:\.\d+)?-pro\b/.test(combined)
  ) {
    return 'responses';
  }
  return 'chat';
}

export interface DiscoverTargetsOptions {
  gatewayUrl: string;
  apiKey: string;
  signal?: AbortSignal;
}

/**
 * Discovers local Magpie providers, subscription accounts, API-key accounts, and their models.
 * Priority:
 *   1) GET /v1/magpie/accounts?models=full (plus /v1/models with X-Magpie-Drawers: 1 for pricing/filtering)
 *   2) Fallback: GET /v1/magpie/quotas?kept=1 + /v1/models
 * Strictly excludes Remote Magpie nodes and auto/* / group/* aggregate routes.
 */
export async function discoverMagpieTargets(
  opts: DiscoverTargetsOptions,
): Promise<{ targets: AccountTarget[]; warnings: string[] }> {
  const warnings: string[] = [];
  const authHeaders = {
    authorization: `Bearer ${opts.apiKey}`,
    'user-agent': 'magpie-model-lab-pro/0.1.0',
  };

  // 1. Fetch /v1/models with X-Magpie-Drawers: 1 to inspect pricing and identify remote/aggregate entries.
  const modelCatalog = new Map<string, RawModelEntry>();
  const excludedModelIds = new Set<string>();
  try {
    const modelsRes = await loopbackFetch(`${opts.gatewayUrl}/v1/models`, {
      headers: { ...authHeaders, 'x-magpie-drawers': '1' },
      signal: opts.signal,
      timeoutMs: 10_000,
    });
    if (modelsRes.ok) {
      const payload = await modelsRes.json<{ data?: RawModelEntry[] }>();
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
  } catch (err) {
    warnings.push(`/v1/models unavailable: ${(err as Error).message}`);
  }

  // 2. Primary path: GET /v1/magpie/accounts?models=full
  const targets: AccountTarget[] = [];
  const seenKeys = new Set<string>();
  const labelCounts = new Map<string, number>();

  try {
    const accRes = await loopbackFetch(`${opts.gatewayUrl}/v1/magpie/accounts?models=full`, {
      headers: authHeaders,
      signal: opts.signal,
      timeoutMs: 10_000,
    });
    if (accRes.ok) {
      const payload = await accRes.json<unknown>();
      const rawAccounts = extractAccountArray(payload);

      // Count duplicate labels per provider for disambiguation
      for (const acc of rawAccounts) {
        if (!acc || acc.disabled === true || acc.enabled === false || isExcludedModelOrRoute(acc)) continue;
        const provider = String(acc.provider || 'unknown').trim();
        const baseLabel = String(acc.label || acc.name || acc.email || acc.id || 'default').trim();
        const k = `${provider}::${baseLabel}`;
        labelCounts.set(k, (labelCounts.get(k) || 0) + 1);
      }

      for (const acc of rawAccounts) {
        if (!acc || acc.disabled === true || acc.enabled === false || isExcludedModelOrRoute(acc)) continue;
        const provider = String(acc.provider || 'unknown').trim();
        const providerLabel = String(acc.providerName || acc.provider_name || provider).trim();
        const rawId = String(acc.id || acc.name || 'default').trim();
        const pin = String(acc.pin || `${provider}/${rawId}`).trim();
        const baseLabel = String(acc.label || acc.name || acc.email || rawId).trim();
        const disambig = (labelCounts.get(`${provider}::${baseLabel}`) || 0) > 1 ? `${baseLabel} (${rawId.slice(0, 8)})` : baseLabel;

        const models = Array.isArray(acc.models) ? acc.models : [];
        for (const m of models) {
          const entry: RawModelEntry = typeof m === 'string' ? { id: m } : m;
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
            source: 'accounts',
          });
        }
      }
    }
  } catch (err) {
    warnings.push(`/v1/magpie/accounts fallback triggered: ${(err as Error).message}`);
  }

  // 3. Fallback path: GET /v1/magpie/quotas?kept=1 (zero upstream probing)
  if (targets.length === 0) {
    try {
      const qRes = await loopbackFetch(`${opts.gatewayUrl}/v1/magpie/quotas?kept=1`, {
        headers: authHeaders,
        signal: opts.signal,
        timeoutMs: 10_000,
      });
      if (qRes.ok) {
        const payload = await qRes.json<unknown>();
        const quotaEntries = extractAccountArray(payload);
        for (const item of quotaEntries) {
          if (!item || isExcludedModelOrRoute(item)) continue;
          const provider = String(item.provider || 'unknown').trim();
          const rawId = String(item.id || item.name || 'default').trim();
          const pin = String(item.pin || `${provider}/${rawId}`).trim();
          const accountLabel = String(item.label || item.name || item.email || rawId).trim();

          for (const [modelId, mEntry] of modelCatalog.entries()) {
            const owner = String(mEntry.provider || mEntry.owned_by || '').toLowerCase();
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
              source: 'quotas',
            });
          }
        }
      }
    } catch {
      // Fall through to pure /v1/models fallback
    }
  }

  // 4. Last fallback: pure /v1/models (no account pin)
  if (targets.length === 0 && modelCatalog.size > 0) {
    for (const [modelId, mEntry] of modelCatalog.entries()) {
      const provider = String(mEntry.provider || mEntry.owned_by || 'gateway').trim();
      const uniqueId = `${provider}::${modelId}`;
      if (seenKeys.has(uniqueId)) continue;
      seenKeys.add(uniqueId);
      targets.push({
        id: uniqueId,
        provider,
        providerLabel: provider,
        accountLabel: 'Default Route',
        model: modelId,
        displayModel: modelId,
        protocol: defaultProtocolForModel(provider, modelId),
        pricing: parsePricing(mEntry.pricing),
        source: 'models',
      });
    }
  }

  return { targets, warnings };
}

function extractAccountArray(payload: unknown): RawAccountEntry[] {
  if (Array.isArray(payload)) return payload as RawAccountEntry[];
  if (!payload || typeof payload !== 'object') return [];
  const obj = payload as Record<string, unknown>;
  if (Array.isArray(obj.accounts)) return obj.accounts as RawAccountEntry[];
  if (Array.isArray(obj.data)) return obj.data as RawAccountEntry[];
  if (Array.isArray(obj.cards)) return obj.cards as RawAccountEntry[];
  if (Array.isArray(obj.providers)) {
    const flattened: RawAccountEntry[] = [];
    for (const p of obj.providers as Array<Record<string, unknown>>) {
      const pId = String(p.id || p.provider || 'unknown');
      const pName = String(p.name || pId);
      if (p.remote === true || p.disabled === true || p.enabled === false) continue;
      const accs = Array.isArray(p.accounts) ? (p.accounts as RawAccountEntry[]) : [];
      for (const acc of accs) {
        flattened.push({ ...acc, provider: acc.provider || pId, providerName: acc.providerName || pName });
      }
    }
    return flattened;
  }
  return [];
}
