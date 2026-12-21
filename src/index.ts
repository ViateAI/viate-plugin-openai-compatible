import {
  INBOUND_HEADER_ALLOWLIST,
  OUTBOUND_HEADER_ALLOWLIST,
  modelList,
  pickAllowedHeaders,
  toModelList,
  type CredentialsWrite,
  type HttpExchange,
  type JsonGetRequest,
  type JsonPostRequest,
  type ModelList,
  type PluginContext,
  type ProviderConnection,
  type ViatePlugin,
} from "@viateai/sdk";

const EXTRA_INBOUND_HEADERS = [
  "session-id",
  "session_id",
  "x-session-id",
  "x-session-affinity",
  "conversation_id",
  "conversation-id",
  "thread-id",
  "x-client-request-id",
  "originator",
  "version",
  "user-agent",
  "x-codex-turn-state",
  "x-codex-turn-metadata",
  "x-codex-window-id",
  "x-openai-internal-codex-responses-lite",
] as const;

const EXTRA_OUTBOUND_HEADERS = [
  "retry-after",
  "x-codex-turn-state",
] as const;

const INBOUND_HEADERS = [...new Set([...INBOUND_HEADER_ALLOWLIST, ...EXTRA_INBOUND_HEADERS])];
const OUTBOUND_HEADERS = [...new Set([...OUTBOUND_HEADER_ALLOWLIST, ...EXTRA_OUTBOUND_HEADERS])];
const DEFAULT_ACCEPT = "application/json, text/event-stream";
const SPEECH_ACCEPT = "audio/*, application/octet-stream, application/json";

const PROVIDER_ID = "openai-compatible";
const UPSTREAM_PROVIDER_SETTING_KEY = "upstreamProvider";
const CONTROL_CHAR_RE = /[\r\n\t\v\f\u0000-\u001f\u007f]/;
const MAX_UPSTREAM_LENGTH = 120;
const PRINTABLE_ASCII_RE = /^[\x20-\x7E]+$/;

export type OpenAiCompatibleCredentials = {
  baseUrl: string;
  apiKey?: string;
};

export type OpenAiCompatibleUpstreamIdentity = {
  id: string;
  label?: string;
};

export type OpenAiCompatibleResolveUpstreamInput = {
  connectionId: string;
  providerId: string;
  credentials: unknown;
  settings: Record<string, unknown>;
};

type OpenAiCompatibleSettingField = {
  key: string;
  label: string;
  description?: string;
  placeholder?: string;
  defaultValue: string;
  kind: "string";
  maxLength?: number;
};

type OpenAiCompatibleProviderHandler = Parameters<PluginContext["registerProvider"]>[0] & {
  connectionSettings?: OpenAiCompatibleSettingField[];
  resolveUpstream?(input: OpenAiCompatibleResolveUpstreamInput): OpenAiCompatibleUpstreamIdentity | null;
};

export const plugin: ViatePlugin = {
  id: PROVIDER_ID,
  register(ctx: PluginContext) {
    const provider: OpenAiCompatibleProviderHandler = {
      id: PROVIDER_ID,
      credentialsForm: [
        { key: "baseUrl", label: "Base URL", kind: "url", required: true },
        { key: "apiKey", label: "API Key", kind: "secret" },
      ],
      connectionSettings: [
        {
          key: UPSTREAM_PROVIDER_SETTING_KEY,
          label: "Upstream provider",
          description:
            "Optional override for channel grouping. Leave blank to derive from the Base URL host and non-default port. Connections with the same upstream provider share one pool.",
          placeholder: "Leave blank to use Base URL host",
          kind: "string",
          defaultValue: "",
          maxLength: MAX_UPSTREAM_LENGTH,
        },
      ],
      parseCredentials,
      normalizeCredentials,
      resolveUpstream,
      chatCompletions,
      listModels,
      embeddings,
      responses,
      audioSpeech,
    };
    ctx.registerProvider(provider);
  },
};

export default plugin;

export function resolveUpstream(
  input: OpenAiCompatibleResolveUpstreamInput,
): OpenAiCompatibleUpstreamIdentity | null {
  const rawOverride =
    input.settings && typeof input.settings === "object" && !Array.isArray(input.settings)
      ? (input.settings as Record<string, unknown>)[UPSTREAM_PROVIDER_SETTING_KEY]
      : undefined;
  if (typeof rawOverride === "string") {
    const trimmed = rawOverride.trim();
    if (trimmed) {
      if (trimmed.length > MAX_UPSTREAM_LENGTH || CONTROL_CHAR_RE.test(trimmed)) {
        return null;
      }
      return { id: trimmed.toLowerCase(), label: trimmed };
    }
  }
  if (!input.credentials || typeof input.credentials !== "object" || Array.isArray(input.credentials)) {
    return null;
  }
  const rawBaseUrl =
    "baseUrl" in input.credentials && typeof (input.credentials as { baseUrl?: unknown }).baseUrl === "string"
      ? (input.credentials as { baseUrl: string }).baseUrl.trim()
      : "";
  if (!rawBaseUrl) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(rawBaseUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return null;
  }
  const host = url.hostname.replace(/\.$/, "").toLowerCase();
  if (!host) {
    return null;
  }
  const normalized = url.port ? `${host}:${url.port}` : host;
  if (normalized.length > 200 || CONTROL_CHAR_RE.test(normalized)) {
    return null;
  }
  return { id: normalized, label: normalized };
}

export function parseCredentials(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) {
    throw new Error("credentials are required");
  }
  if (trimmed.startsWith("{")) {
    return JSON.parse(trimmed) as unknown;
  }
  return { baseUrl: trimmed };
}

export function normalizeCredentials(input: unknown): CredentialsWrite {
  if (!input || typeof input !== "object") {
    throw new Error("credentials must be an object");
  }
  const baseUrl = "baseUrl" in input && typeof input.baseUrl === "string" ? input.baseUrl.trim() : "";
  if (!baseUrl) {
    throw new Error("baseUrl is required");
  }
  const url = new URL(baseUrl);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("baseUrl must use http or https");
  }
  const apiKey = "apiKey" in input && typeof input.apiKey === "string" ? input.apiKey.trim() : "";
  const credentials: OpenAiCompatibleCredentials = {
    baseUrl: url.toString().replace(/\/$/, ""),
    ...(apiKey ? { apiKey } : {}),
  };
  return { credentials, displayLabel: url.host };
}

export async function chatCompletions(
  request: JsonPostRequest,
  connection: ProviderConnection,
): Promise<HttpExchange> {
  return jsonRequest("POST", "chat/completions", request, connection);
}

export async function embeddings(
  request: JsonPostRequest,
  connection: ProviderConnection,
): Promise<HttpExchange> {
  return jsonRequest("POST", "embeddings", request, connection);
}

export async function responses(
  request: JsonPostRequest,
  connection: ProviderConnection,
): Promise<HttpExchange> {
  return jsonRequest("POST", "responses", request, connection);
}

export async function audioSpeech(
  request: JsonPostRequest,
  connection: ProviderConnection,
): Promise<HttpExchange> {
  return jsonRequest("POST", "audio/speech", request, connection, SPEECH_ACCEPT);
}

export async function listModels(
  request: JsonGetRequest,
  connection: ProviderConnection,
): Promise<ModelList> {
  const exchange = await jsonRequest("GET", "models", request, connection);
  if (exchange.status === 404 || exchange.status === 405) {
    await exchange.body?.cancel().catch(() => {});
    const fallback = await fetchTeiInfoModels(request, connection);
    if (fallback) {
      return fallback;
    }
    throw Object.assign(new Error(`upstream models request failed (${exchange.status})`), { statusCode: 502 });
  }
  if (exchange.status >= 400) {
    throw Object.assign(new Error(`upstream models request failed (${exchange.status})`), { statusCode: 502 });
  }
  if (!exchange.body) {
    throw Object.assign(new Error("upstream models response was empty"), { statusCode: 502 });
  }
  const payload = JSON.parse(await new Response(exchange.body).text()) as unknown;
  return toModelList(payload);
}

async function fetchTeiInfoModels(
  request: JsonGetRequest,
  connection: ProviderConnection,
): Promise<ModelList | null> {
  const credentials = readCredentials(connection.credentials);
  const headers: Record<string, string> = {
    accept: "application/json",
  };
  if (credentials.apiKey) {
    headers.authorization = `Bearer ${credentials.apiKey}`;
  }
  let upstream: Response;
  try {
    upstream = await fetch(teiInfoUrl(credentials.baseUrl), {
      method: "GET",
      headers,
      signal: request.signal,
    });
  } catch (error) {
    if (isAbortError(error)) {
      throw error;
    }
    return null;
  }
  if (upstream.status !== 200) {
    await upstream.body?.cancel().catch(() => {});
    return null;
  }
  let payload: unknown;
  try {
    payload = JSON.parse(await upstream.text()) as unknown;
  } catch {
    return null;
  }
  return parseTeiInfoModels(payload);
}

function parseTeiInfoModels(payload: unknown): ModelList | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }
  const record = payload as Record<string, unknown>;
  const servedModelName = typeof record.served_model_name === "string" ? record.served_model_name.trim() : "";
  const modelId = typeof record.model_id === "string" ? record.model_id.trim() : "";
  const maxInputLength =
    typeof record.max_input_length === "number" &&
    Number.isFinite(record.max_input_length) &&
    record.max_input_length > 0
      ? Math.trunc(record.max_input_length)
      : undefined;
  const hasModelType = "model_type" in record && record.model_type !== undefined;
  const isTeiInfo = Boolean(servedModelName) || (Boolean(modelId) && (hasModelType || maxInputLength !== undefined));
  if (!isTeiInfo) {
    return null;
  }
  const id = servedModelName || modelId;
  if (!id) {
    return null;
  }
  return modelList([{ id, ...(maxInputLength !== undefined ? { context_length: maxInputLength } : {}) }]);
}

function teiInfoUrl(baseUrl: string): string {
  const trimmed = baseUrl
    .replace(/\/+$/, "")
    .replace(/\/v1\/models$/, "")
    .replace(/\/v1$/, "");
  return `${trimmed}/info`;
}

async function jsonRequest(
  method: "GET" | "POST",
  path: string,
  request: JsonGetRequest | JsonPostRequest,
  connection: ProviderConnection,
  accept: string = DEFAULT_ACCEPT,
): Promise<HttpExchange> {
  const credentials = readCredentials(connection.credentials);
  const allowedInbound = effectiveAllowlist(request.headers, INBOUND_HEADERS);
  const headers: Record<string, string> = {
    ...pickAllowedHeaders(request.headers, allowedInbound),
    accept,
  };
  if (path === "responses" && allowedInbound.includes("session-id")) {
    applyFallbackSessionIdHeader(headers, "body" in request ? request.body : undefined);
  }
  if (method === "POST") {
    headers["content-type"] = "application/json";
  }
  if (credentials.apiKey) {
    headers.authorization = `Bearer ${credentials.apiKey}`;
  }

  let upstream: Response;
  try {
    upstream = await fetch(providerUrl(credentials.baseUrl, path), {
      method,
      headers,
      ...(method === "POST" && "body" in request
        ? { body: JSON.stringify(request.body ?? {}) }
        : {}),
      signal: request.signal,
    });
  } catch (error) {
    if (isAbortError(error)) {
      throw error;
    }
    throw new Error(`upstream request failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  return {
    status: upstream.status,
    headers: pickAllowedHeaders(upstream.headers, effectiveAllowlist(upstream.headers, OUTBOUND_HEADERS)),
    body: upstream.body,
  };
}

function readCredentials(input: unknown): OpenAiCompatibleCredentials {
  const normalized = normalizeCredentials(input);
  return normalized.credentials as OpenAiCompatibleCredentials;
}

function providerUrl(baseUrl: string, path: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  if (trimmed.endsWith(`/${path}`)) {
    return trimmed;
  }
  if (trimmed.endsWith("/v1")) {
    return `${trimmed}/${path}`;
  }
  return `${trimmed}/v1/${path}`;
}

function effectiveAllowlist(
  headers: Headers | Record<string, string | string[] | undefined>,
  allowlist: readonly string[],
): string[] {
  const blocked = new Set<string>();
  const values: string[] =
    typeof Headers !== "undefined" && headers instanceof Headers
      ? [headers.get("connection") ?? ""]
      : Object.entries(headers).flatMap(([name, value]) => {
          if (name.toLowerCase() !== "connection" || !value) {
            return [];
          }
          return Array.isArray(value) ? value : [value];
        });
  for (const raw of values) {
    for (const part of raw.split(",")) {
      const token = part.trim().toLowerCase();
      if (token) {
        blocked.add(token);
      }
    }
  }
  return blocked.size === 0 ? [...allowlist] : allowlist.filter((name) => !blocked.has(name.toLowerCase()));
}

function applyFallbackSessionIdHeader(headers: Record<string, string>, body: unknown): void {
  if (headers["session-id"]?.trim()) {
    return;
  }
  const bodyCacheKey =
    body !== null && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>).prompt_cache_key
      : undefined;
  const fallback =
    validSessionHeaderValue(headers["x-session-id"]) ??
    validSessionHeaderValue(headers.session_id) ??
    validSessionHeaderValue(bodyCacheKey);
  if (fallback) {
    headers["session-id"] = fallback;
  } else {
    delete headers["session-id"];
  }
}

function validSessionHeaderValue(value: unknown): string | undefined {
  if (typeof value !== "string" || !PRINTABLE_ASCII_RE.test(value)) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof Error && error.name === "AbortError") ||
    (typeof error === "object" && error !== null && "name" in error && error.name === "AbortError")
  );
}
