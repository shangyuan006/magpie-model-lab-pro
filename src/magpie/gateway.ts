import { randomUUID } from 'node:crypto';
import type { AccountTarget, ProtocolMode, RouteVerification, TokenUsage } from '../types.ts';
import { decodeUtf8HeaderValue, encodeHeaderAccountPin, loopbackFetch } from './loopback.ts';

export const DEFAULT_SINGLE_MODEL_CHAR_BUDGET = 1_000_000;
export const DEFAULT_ROUND_CHAR_BUDGET = 6_000_000;
export const USER_AGENT = 'magpie-model-lab-pro/0.2.4';

export class GatewayCallError extends Error {
  readonly usage?: TokenUsage;
  readonly latencyMs?: number;
  readonly finishReason?: string | null;

  constructor(
    message: string,
    opts?: { name?: string; usage?: TokenUsage; latencyMs?: number; finishReason?: string | null; cause?: unknown },
  ) {
    super(message);
    this.name = opts?.name || 'GatewayCallError';
    this.usage = opts?.usage;
    this.latencyMs = opts?.latencyMs;
    this.finishReason = opts?.finishReason;
    if (opts?.cause !== undefined) {
      (this as { cause?: unknown }).cause = opts.cause;
    }
  }
}

export function extractPartialUsage(err: unknown): TokenUsage | null {
  if (!err || typeof err !== 'object') return null;
  const u = (err as { usage?: TokenUsage }).usage;
  if (!u || typeof u !== 'object') return null;
  const total = u.totalTokens || (u.promptTokens || 0) + (u.completionTokens || 0);
  if (total <= 0) return null;
  return {
    promptTokens: u.promptTokens || 0,
    completionTokens: u.completionTokens || 0,
    totalTokens: total,
    estimatedCostUsd: u.estimatedCostUsd ?? null,
  };
}

/**
 * Models that reject or ignore explicit `temperature` parameters on OpenAI/Magpie endpoints.
 */
export function isRestrictedTemperatureModel(model: string): boolean {
  const low = String(model || '').toLowerCase();
  return /\bo[134](?:-|$)/.test(low) || /\bgpt-5\b|\bgpt-5[.-]/.test(low) || low.includes('codex');
}

export interface GatewayContentPart {
  type: 'text' | 'image_url';
  text?: string;
  image_url?: { url: string; detail?: 'low' | 'high' | 'auto' };
}

export interface GatewayCallOptions {
  gatewayUrl: string;
  apiKey: string;
  target: AccountTarget;
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string | GatewayContentPart[] }>;
  protocol?: ProtocolMode;
  stream?: boolean;
  maxTokens?: number;
  temperature?: number;
  charBudget?: number;
  roundBudget?: { remaining: number };
  timeoutMs?: number;
  signal?: AbortSignal;
  onTextDelta?: (delta: string, accumulated: string, controls: { abortEarly: () => void }) => void;
}

export interface GatewayCallResult {
  text: string;
  reasoningText: string;
  finishReason: string | null;
  truncatedEarly: boolean;
  latencyMs: number;
  usage: TokenUsage;
  routeVerification: RouteVerification;
  responseModel?: string;
}

export function estimateCostUsd(
  promptTokens: number,
  completionTokens: number,
  pricing: AccountTarget['pricing'],
): number | null {
  if (!pricing) return null;
  const cost = (promptTokens / 1_000_000) * pricing.inputPer1M + (completionTokens / 1_000_000) * pricing.outputPer1M;
  return Math.round(cost * 1_000_000) / 1_000_000;
}

/**
 * Classifies gateway failures into safe, secret-redacted user messages.
 */
export function classifyGatewayError(status: number, err?: unknown, secret?: string): string {
  const redact = (msg: string) => (secret ? msg.replaceAll(secret, '[REDACTED]') : msg);
  if (status === 401 || status === 403) return '网关鉴权失败（HTTP 401/403），请检查 Magpie 网关密钥或受限 Key 权限。';
  if (status === 404) return '目标模型或协议端点不存在（HTTP 404），请确认模型 ID 与协议类型（chat / responses）。';
  if (status === 429) return '上游触发限流（HTTP 429），已按防重复扣费策略停止而非静默重试。';
  if (status >= 500 && status < 600) return `上游或 Magpie 网关返回服务端错误（HTTP ${status}）。`;
  if (err instanceof Error) {
    if (err.name === 'AbortError') return '请求已取消或超时中断。';
    return redact(`网关请求失败：${err.message.slice(0, 240)}`);
  }
  return `网关请求失败（HTTP ${status}）。`;
}

function buildRequestBody(opts: GatewayCallOptions, protocol: ProtocolMode, stream: boolean): Record<string, unknown> {
  const allowTemp = opts.temperature !== undefined && !isRestrictedTemperatureModel(opts.target.model);
  if (protocol === 'responses') {
    const input = opts.messages.map((m) => ({
      role: m.role,
      content:
        typeof m.content === 'string'
          ? m.content
          : m.content.map((part) =>
              part.type === 'text'
                ? { type: 'input_text', text: part.text ?? '' }
                : { type: 'input_image', image_url: part.image_url?.url ?? '' },
            ),
    }));
    const body: Record<string, unknown> = {
      model: opts.target.model,
      input,
      stream,
      store: false,
    };
    if (opts.maxTokens && opts.maxTokens > 0) body.max_output_tokens = opts.maxTokens;
    if (allowTemp) body.temperature = opts.temperature;
    if (opts.target.reasoningEffort) body.reasoning = { effort: opts.target.reasoningEffort };
    return body;
  }

  const body: Record<string, unknown> = {
    model: opts.target.model,
    messages: opts.messages,
    stream,
  };
  if (stream) {
    body.stream_options = { include_usage: true };
  }
  if (opts.maxTokens && opts.maxTokens > 0) body.max_tokens = opts.maxTokens;
  if (allowTemp) body.temperature = opts.temperature;
  if (opts.target.reasoningEffort) body.reasoning_effort = opts.target.reasoningEffort;
  return body;
}

/**
 * Verifies actual route against requested target using response headers + /v1/magpie/route + /v1/magpie/trace.
 * Produces Zelayan-style 4-tier verdict: verified / partial / violation / unverified.
 */
export async function verifyGatewayRoute(params: {
  gatewayUrl: string;
  apiKey: string;
  sessionId: string;
  target: AccountTarget;
  headerProvider?: string;
  headerModel?: string;
  streamNormalized?: string;
  signal?: AbortSignal;
}): Promise<RouteVerification> {
  const requestedProvider = params.target.provider;
  const requestedAccount = params.target.accountPin;
  const requestedModel = params.target.model;

  let observedProvider = params.headerProvider;
  let observedAccount: string | undefined;
  let observedModel = params.headerModel;
  let routeEndpointReachable = false;

  const authHeaders = {
    authorization: `Bearer ${params.apiKey}`,
    'user-agent': USER_AGENT,
  };

  try {
    const routeRes = await loopbackFetch(
      `${params.gatewayUrl}/v1/magpie/route?session=${encodeURIComponent(params.sessionId)}`,
      { headers: authHeaders, timeoutMs: 4_000, signal: params.signal },
    );
    if (routeRes.ok) {
      routeEndpointReachable = true;
      const data = await routeRes.json<Record<string, unknown>>();
      if (typeof data.provider === 'string' && data.provider) observedProvider = data.provider;
      if (typeof data.account === 'string' && data.account) observedAccount = data.account;
      if (typeof data.account_pin === 'string' && data.account_pin) observedAccount = data.account_pin;
      if (typeof data.model === 'string' && data.model) observedModel = data.model;
    }
  } catch {
    // Route endpoint optional on older gateways
  }

  // Fallback trace query when account wasn't returned by /route
  if (requestedAccount && !observedAccount) {
    try {
      const traceRes = await loopbackFetch(
        `${params.gatewayUrl}/v1/magpie/trace?session=${encodeURIComponent(params.sessionId)}`,
        { headers: authHeaders, timeoutMs: 3_000, signal: params.signal },
      );
      if (traceRes.ok) {
        routeEndpointReachable = true;
        const data = await traceRes.json<Record<string, unknown>>();
        if (typeof data.provider === 'string' && data.provider) observedProvider ??= data.provider;
        if (typeof data.account === 'string' && data.account) observedAccount = data.account;
        if (typeof data.model === 'string' && data.model) observedModel ??= data.model;
      }
    } catch {
      // Optional trace endpoint
    }
  }

  const norm = (s?: string) => String(s ?? '').trim().toLowerCase();
  const providerMatches =
    !observedProvider ||
    !requestedProvider ||
    requestedProvider === 'gateway' ||
    norm(observedProvider) === norm(requestedProvider);

  const modelMatches =
    !observedModel ||
    norm(observedModel) === norm(requestedModel) ||
    norm(observedModel).startsWith(`${norm(requestedModel)}-`) ||
    norm(observedModel).endsWith(`/${norm(requestedModel)}`);

  const accountMatches =
    !requestedAccount ||
    !observedAccount ||
    norm(observedAccount) === norm(requestedAccount) ||
    norm(observedAccount).endsWith(`/${norm(requestedAccount.split('/').pop())}`);

  if (!providerMatches || !modelMatches || !accountMatches) {
    const reasons: string[] = [];
    if (!providerMatches) reasons.push(`provider ${observedProvider} != ${requestedProvider}`);
    if (!modelMatches) reasons.push(`model ${observedModel} != ${requestedModel}`);
    if (!accountMatches) reasons.push(`account ${observedAccount} != ${requestedAccount}`);
    return {
      status: 'violation',
      sessionId: params.sessionId,
      requestedProvider,
      requestedAccount,
      requestedModel,
      observedProvider,
      observedAccount,
      observedModel,
      streamNormalized: params.streamNormalized,
      reason: reasons.join('; '),
    };
  }

  if (observedProvider || observedModel || observedAccount) {
    const fullyVerified = Boolean(
      (!requestedAccount || observedAccount) && (observedProvider || routeEndpointReachable) && observedModel,
    );
    return {
      status: fullyVerified ? 'verified' : 'partial',
      sessionId: params.sessionId,
      requestedProvider,
      requestedAccount,
      requestedModel,
      observedProvider,
      observedAccount,
      observedModel,
      streamNormalized: params.streamNormalized,
      reason: fullyVerified ? undefined : '仅获取到部分响应头/路由证据',
    };
  }

  return {
    status: 'unverified',
    sessionId: params.sessionId,
    requestedProvider,
    requestedAccount,
    requestedModel,
    streamNormalized: params.streamNormalized,
    reason: '网关未返回路由响应头或 /v1/magpie/route 追踪记录',
  };
}

/**
 * Executes a single non-retrying gateway completion call (chat or responses)
 * with dual-layer character budgets, Responses output_index prefix verification,
 * chat clean-stop [DONE] normalization, UTF-8 header decoding, and 4-tier route check.
 */
export async function callMagpieGateway(opts: GatewayCallOptions): Promise<GatewayCallResult> {
  const protocol = opts.protocol ?? opts.target.protocol ?? 'chat';
  const stream = opts.stream !== false;
  const sessionId = `mlp-${randomUUID()}`;
  const endpoint = protocol === 'responses' ? `${opts.gatewayUrl}/v1/responses` : `${opts.gatewayUrl}/v1/chat/completions`;
  const body = buildRequestBody(opts, protocol, stream);

  const headers: Record<string, string> = {
    'content-type': 'application/json',
    authorization: `Bearer ${opts.apiKey}`,
    'user-agent': USER_AGENT,
    'x-magpie-session': sessionId,
  };
  if (opts.target.accountPin) {
    headers['x-magpie-account'] = encodeHeaderAccountPin(opts.target.accountPin);
  }

  const startedAt = Date.now();
  const innerAbort = new AbortController();
  let abortedEarly = false;
  const onParentAbort = () => innerAbort.abort();
  if (opts.signal) {
    if (opts.signal.aborted) {
      throw Object.assign(new Error('Request aborted'), { name: 'AbortError' });
    }
    opts.signal.addEventListener('abort', onParentAbort, { once: true });
  }

  try {
    const res = await loopbackFetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: innerAbort.signal,
      timeoutMs: opts.timeoutMs ?? 180_000,
    });

    const headerProvider = decodeUtf8HeaderValue(res.headers['x-magpie-provider']);
    const headerModel = decodeUtf8HeaderValue(res.headers['x-magpie-model']);

    if (!res.ok) {
      throw new Error(classifyGatewayError(res.status, undefined, opts.apiKey));
    }

    let text = '';
    let reasoningText = '';
    let finishReason: string | null = null;
    let promptTokens = 0;
    let completionTokens = 0;
    let totalTokens = 0;
    let responseModel = headerModel;
    let streamNormalized: string | undefined;

    const currentPartialUsage = (): TokenUsage | undefined => {
      const total = totalTokens || promptTokens + completionTokens;
      if (total <= 0) return undefined;
      return {
        promptTokens,
        completionTokens,
        totalTokens: total,
        estimatedCostUsd: estimateCostUsd(promptTokens, completionTokens, opts.target.pricing),
      };
    };

    const failWithUsage = (message: string, errName?: string, cause?: unknown): never => {
      throw new GatewayCallError(message, {
        name: errName,
        usage: currentPartialUsage(),
        latencyMs: Math.max(0, Date.now() - startedAt),
        finishReason,
        cause,
      });
    };

    const singleBudget = opts.charBudget ?? DEFAULT_SINGLE_MODEL_CHAR_BUDGET;
    let consumedChars = 0;

    const checkBudget = (deltaLen: number) => {
      consumedChars += deltaLen;
      if (opts.roundBudget) {
        opts.roundBudget.remaining -= deltaLen;
        if (opts.roundBudget.remaining < 0) {
          innerAbort.abort();
          failWithUsage('整轮输出超过 6M 字符安全预算，已自动熔断。');
        }
      }
      if (consumedChars > singleBudget) {
        innerAbort.abort();
        failWithUsage(`单模型输出超过 ${singleBudget} 字符安全预算，已自动熔断。`);
      }
    };

    if (!stream) {
      const json = await res.json<Record<string, unknown>>();
      const extracted = extractNonStreamPayload(json, protocol);
      text = extracted.text;
      reasoningText = extracted.reasoningText;
      finishReason = extracted.finishReason;
      promptTokens = extracted.promptTokens;
      completionTokens = extracted.completionTokens;
      totalTokens = extracted.totalTokens || promptTokens + completionTokens;
      if (extracted.responseModel) responseModel = extracted.responseModel;
      if (protocol === 'responses' && finishReason && finishReason !== 'completed') {
        failWithUsage(`Responses 终态异常（status=${finishReason}），已拒绝计入评分。`);
      }
      if (finishReason === 'content_filter') {
        failWithUsage('上游触发内容安全过滤（content_filter），已拒绝计入评分。');
      }
      checkBudget(text.length + reasoningText.length);
    } else {
      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      let sawDone = false;
      let sawCompletedEvent = false;
      const responseSegments = new Map<string, string>();

      const ingestUsageObj = (usageObj?: Record<string, number>) => {
        if (!usageObj) return;
        promptTokens = usageObj.input_tokens ?? usageObj.prompt_tokens ?? promptTokens;
        completionTokens = usageObj.output_tokens ?? usageObj.completion_tokens ?? completionTokens;
        totalTokens = usageObj.total_tokens ?? promptTokens + completionTokens;
      };

      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? '';

          for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line || line.startsWith(':') || !line.startsWith('data:')) continue;
            const dataStr = line.slice(5).trim();
            if (dataStr === '[DONE]') {
              sawDone = true;
              continue;
            }
            let evt: Record<string, unknown>;
            try {
              evt = JSON.parse(dataStr) as Record<string, unknown>;
            } catch {
              continue;
            }

            if (protocol === 'responses') {
              const type = String(evt.type || '');
              if (type === 'response.output_text.delta' && typeof evt.delta === 'string') {
                const segKey = `${evt.output_index ?? 0}:${evt.content_index ?? 0}`;
                if (responseSegments.size <= 128 || responseSegments.has(segKey)) {
                  responseSegments.set(segKey, (responseSegments.get(segKey) || '') + evt.delta);
                }
                checkBudget(evt.delta.length);
                text += evt.delta;
                opts.onTextDelta?.(evt.delta, text, {
                  abortEarly: () => {
                    abortedEarly = true;
                    innerAbort.abort();
                  },
                });
              } else if (type === 'response.reasoning_summary_text.delta' && typeof evt.delta === 'string') {
                checkBudget(evt.delta.length);
                reasoningText += evt.delta;
              } else if (type === 'response.failed' || type === 'response.incomplete' || type === 'response.cancelled') {
                const respObj = (evt.response && typeof evt.response === 'object'
                  ? evt.response
                  : evt) as Record<string, unknown>;
                if (typeof respObj.model === 'string') responseModel = respObj.model;
                ingestUsageObj(respObj.usage as Record<string, number> | undefined);
                const st = String(respObj.status || type.replace('response.', ''));
                finishReason = st;
                const incReason = (respObj.incomplete_details as Record<string, unknown> | undefined)?.reason;
                const errMsg = (respObj.error as Record<string, unknown> | undefined)?.message;
                const detail =
                  typeof errMsg === 'string' && errMsg
                    ? errMsg
                    : typeof incReason === 'string' && incReason
                      ? incReason
                      : st;
                failWithUsage(`Responses 流异常终止（${detail}），已保留已上报用量并拒绝误评分。`);
              } else if (type === 'error') {
                const errObj = (evt.error && typeof evt.error === 'object' ? evt.error : evt) as Record<string, unknown>;
                const errMsg = typeof errObj.message === 'string' ? errObj.message : 'Responses 流返回错误事件';
                failWithUsage(errMsg);
              } else if (type === 'response.completed' && evt.response && typeof evt.response === 'object') {
                sawCompletedEvent = true;
                const respObj = evt.response as Record<string, unknown>;
                if (typeof respObj.model === 'string') responseModel = respObj.model;
                ingestUsageObj(respObj.usage as Record<string, number> | undefined);
                const respStatus = typeof respObj.status === 'string' ? respObj.status : 'completed';
                finishReason = respStatus;
                if (respStatus !== 'completed') {
                  const incReason = (respObj.incomplete_details as Record<string, unknown> | undefined)?.reason;
                  failWithUsage(
                    `Responses 终态为 ${respStatus}${typeof incReason === 'string' ? ` (${incReason})` : ''}，已拒绝计入评分。`,
                  );
                }
                // Verify streamed segment prefixes against completed output_text and append any omitted tail
                const outputArr = Array.isArray(respObj.output) ? (respObj.output as Array<Record<string, unknown>>) : [];
                let sawRefusal = false;
                let completedFullText = '';
                outputArr.forEach((outItem, outIdx) => {
                  const contentArr = Array.isArray(outItem.content) ? (outItem.content as Array<Record<string, unknown>>) : [];
                  contentArr.forEach((cItem, cIdx) => {
                    if (cItem.type === 'refusal') {
                      sawRefusal = true;
                    }
                    if (cItem.type === 'output_text' && typeof cItem.text === 'string') {
                      completedFullText += cItem.text;
                      const segKey = `${outIdx}:${cIdx}`;
                      const seg = responseSegments.get(segKey);
                      if (seg && !cItem.text.startsWith(seg)) {
                        failWithUsage('Responses 流增量与 response.completed 终态文本前缀不一致，已判失败。');
                      }
                      if (seg && cItem.text.length > seg.length) {
                        const tail = cItem.text.slice(seg.length);
                        checkBudget(tail.length);
                        text += tail;
                        responseSegments.set(segKey, cItem.text);
                      }
                    }
                  });
                });
                if (!text && completedFullText) {
                  checkBudget(completedFullText.length);
                  text = completedFullText;
                }
                if (!text && sawRefusal) {
                  failWithUsage('上游返回 refusal 拒答，已保留已上报用量并拒绝计入评分。');
                }
              }
            } else {
              if (typeof evt.model === 'string') responseModel = evt.model;
              ingestUsageObj(evt.usage as Record<string, number> | undefined);
              const choices = Array.isArray(evt.choices) ? (evt.choices as Array<Record<string, unknown>>) : [];
              for (const choice of choices) {
                if (typeof choice.finish_reason === 'string' && choice.finish_reason) {
                  finishReason = choice.finish_reason;
                }
                const delta = choice.delta as Record<string, unknown> | undefined;
                if (delta) {
                  const contentDelta = typeof delta.content === 'string' ? delta.content : '';
                  const reasonDelta =
                    typeof delta.reasoning_content === 'string'
                      ? delta.reasoning_content
                      : typeof delta.reasoning === 'string'
                        ? delta.reasoning
                        : '';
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
                      },
                    });
                  }
                }
              }
            }
            if (abortedEarly) break;
          }
          if (abortedEarly) break;
        }
      } catch (err) {
        if (!abortedEarly) {
          if (err instanceof GatewayCallError) throw err;
          const partial = currentPartialUsage();
          if (partial) {
            const e = err as Error;
            throw new GatewayCallError(e?.message || String(err), {
              name: e?.name || 'GatewayCallError',
              usage: partial,
              latencyMs: Math.max(0, Date.now() - startedAt),
              finishReason,
              cause: err,
            });
          }
          throw err;
        }
      } finally {
        reader.releaseLock();
      }

      if (!abortedEarly && finishReason === 'content_filter') {
        failWithUsage('上游触发内容安全过滤（content_filter），已保留已上报用量并拒绝计入评分。');
      }
      if (!abortedEarly && protocol === 'chat' && !sawDone && finishReason === 'stop') {
        streamNormalized = 'chat-done-after-stop';
      }
      if (!abortedEarly && protocol === 'responses' && !sawCompletedEvent && !text) {
        failWithUsage('Responses 流未收到 response.completed 事件。');
      }
    }

    const latencyMs = Date.now() - startedAt;
    const usage: TokenUsage = {
      promptTokens,
      completionTokens,
      totalTokens: totalTokens || promptTokens + completionTokens,
      estimatedCostUsd: estimateCostUsd(promptTokens, completionTokens, opts.target.pricing),
    };

    const routeVerification = await verifyGatewayRoute({
      gatewayUrl: opts.gatewayUrl,
      apiKey: opts.apiKey,
      sessionId,
      target: opts.target,
      headerProvider,
      headerModel: responseModel,
      streamNormalized,
      signal: opts.signal,
    });

    return {
      text,
      reasoningText,
      finishReason,
      truncatedEarly: abortedEarly,
      latencyMs,
      usage,
      routeVerification,
      responseModel,
    };
  } finally {
    opts.signal?.removeEventListener('abort', onParentAbort);
  }
}

function extractNonStreamPayload(
  json: Record<string, unknown>,
  protocol: ProtocolMode,
): {
  text: string;
  reasoningText: string;
  finishReason: string | null;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  responseModel?: string;
} {
  const responseModel = typeof json.model === 'string' ? json.model : undefined;
  const usageObj = (json.usage || {}) as Record<string, number>;
  const promptTokens = usageObj.prompt_tokens ?? usageObj.input_tokens ?? 0;
  const completionTokens = usageObj.completion_tokens ?? usageObj.output_tokens ?? 0;
  const totalTokens = usageObj.total_tokens ?? promptTokens + completionTokens;

  if (protocol === 'responses') {
    let text = typeof json.output_text === 'string' ? json.output_text : '';
    if (!text && Array.isArray(json.output)) {
      const parts: string[] = [];
      for (const item of json.output as Array<Record<string, unknown>>) {
        if (Array.isArray(item.content)) {
          for (const c of item.content as Array<Record<string, unknown>>) {
            if (typeof c.text === 'string') parts.push(c.text);
          }
        }
      }
      text = parts.join('');
    }
    return {
      text,
      reasoningText: '',
      finishReason: typeof json.status === 'string' ? json.status : 'completed',
      promptTokens,
      completionTokens,
      totalTokens,
      responseModel,
    };
  }

  const choices = Array.isArray(json.choices) ? (json.choices as Array<Record<string, unknown>>) : [];
  const first = choices[0] || {};
  const msg = (first.message || {}) as Record<string, unknown>;
  const text = typeof msg.content === 'string' ? msg.content : '';
  const reasoningText =
    typeof msg.reasoning_content === 'string'
      ? msg.reasoning_content
      : typeof msg.reasoning === 'string'
        ? msg.reasoning
        : '';
  return {
    text,
    reasoningText,
    finishReason: typeof first.finish_reason === 'string' ? first.finish_reason : null,
    promptTokens,
    completionTokens,
    totalTokens,
    responseModel,
  };
}
