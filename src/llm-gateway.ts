/**
 * Optional Vercel AI Gateway transport for the google, anthropic and openai
 * providers.
 *
 * The engine keeps its provider (so provider-keyed behaviour such as Gemini
 * thinking options is unchanged; the gateway forwards `providerOptions` as-is)
 * and only swaps the transport: the model becomes `<provider>/<modelId>` on the
 * gateway, with model fallbacks and provider order taken from env and merged
 * into `providerOptions.gateway` on every call.
 *
 * It is also a provider of its own: SPORTSCLAW_PROVIDER=gateway with
 * SPORTSCLAW_MODEL set to any gateway id ("creator/model", e.g.
 * "deepseek/deepseek-v4.1-flash-1017") runs every model call on the gateway,
 * open-weight models included. See `resolveGatewayProviderModel`.
 *
 * Config (opt-in; nothing changes unless SPORTSCLAW_LLM_GATEWAY=vercel or
 * SPORTSCLAW_PROVIDER=gateway):
 *   SPORTSCLAW_LLM_GATEWAY            "vercel" to route through the gateway
 *   AI_GATEWAY_API_KEY                gateway key (required; read by the SDK)
 *   SPORTSCLAW_GATEWAY_FALLBACK_MODELS comma list, tried in order when the
 *                                      primary fails ("creator/model"; a bare
 *                                      id gets the primary's creator prefix)
 *   SPORTSCLAW_GATEWAY_PROVIDER_ORDER comma list of gateway providers to try
 *                                      per model, e.g. "vertex,google"
 *   SPORTSCLAW_GATEWAY_BASE_URL       override the gateway endpoint
 *
 * If the gateway is requested but AI_GATEWAY_API_KEY is missing, the engine
 * warns on stderr and calls the provider directly rather than failing turns.
 */

import { createGateway, wrapLanguageModel } from "ai";

export const GATEWAY_PROVIDERS = ["google", "anthropic", "openai"] as const;
export type GatewayRoutedProvider = (typeof GATEWAY_PROVIDERS)[number];

export interface GatewaySettings {
  apiKey: string;
  baseURL?: string;
  fallbackModels: string[];
  order: string[];
}

const ID = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)?$/;

function list(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && ID.test(s));
}

let warnedMissingKey = false;

/** True when the env asks for the gateway: the transport switch or the gateway provider. */
export function gatewayRequested(env: Record<string, string | undefined> = process.env): boolean {
  return (
    (env.SPORTSCLAW_LLM_GATEWAY ?? "").trim().toLowerCase() === "vercel" ||
    (env.SPORTSCLAW_PROVIDER ?? "").trim().toLowerCase() === "gateway"
  );
}

/** Settings read from env without checking whether the gateway was asked for. */
function readGatewaySettings(env: Record<string, string | undefined>, apiKey: string): GatewaySettings {
  const baseURL = env.SPORTSCLAW_GATEWAY_BASE_URL?.trim();
  return {
    apiKey,
    ...(baseURL ? { baseURL } : {}),
    fallbackModels: list(env.SPORTSCLAW_GATEWAY_FALLBACK_MODELS),
    order: list(env.SPORTSCLAW_GATEWAY_PROVIDER_ORDER).filter((s) => !s.includes("/")),
  };
}

/** Gateway settings from env, or undefined when the gateway is not requested or not usable. */
export function resolveGatewaySettings(
  env: Record<string, string | undefined> = process.env,
  warn: (msg: string) => void = (m) => process.stderr.write(m),
): GatewaySettings | undefined {
  if (!gatewayRequested(env)) return undefined;
  const apiKey = env.AI_GATEWAY_API_KEY?.trim();
  if (!apiKey) {
    if (!warnedMissingKey) {
      warnedMissingKey = true;
      warn("[sportsclaw] SPORTSCLAW_LLM_GATEWAY=vercel but AI_GATEWAY_API_KEY is not set; calling the provider directly\n");
    }
    return undefined;
  }
  return readGatewaySettings(env, apiKey);
}

export function isGatewayRoutable(provider: string): provider is GatewayRoutedProvider {
  return (GATEWAY_PROVIDERS as readonly string[]).includes(provider);
}

/** Gateway model id for an engine provider + model ("google" + "gemini-x" -> "google/gemini-x"). */
export function gatewayModelId(provider: GatewayRoutedProvider, modelId: string): string {
  return modelId.includes("/") ? modelId : `${provider}/${modelId}`;
}

/** The fallback list as gateway ids, without the primary itself. */
export function gatewayFallbacks(provider: GatewayRoutedProvider, primary: string, fallbacks: string[]): string[] {
  const out: string[] = [];
  for (const f of fallbacks) {
    const id = gatewayModelId(provider, f);
    if (id !== primary && !out.includes(id)) out.push(id);
  }
  return out;
}

/** Merge gateway routing into a call's providerOptions; per-call gateway options win. */
export function mergeGatewayOptions<T extends { providerOptions?: Record<string, unknown> }>(
  params: T,
  routing: { models: string[]; order: string[] },
): T {
  const extra: Record<string, unknown> = {};
  if (routing.models.length > 0) extra.models = routing.models;
  if (routing.order.length > 0) extra.order = routing.order;
  if (Object.keys(extra).length === 0) return params;
  const existing = (params.providerOptions?.gateway ?? {}) as Record<string, unknown>;
  return {
    ...params,
    providerOptions: { ...(params.providerOptions ?? {}), gateway: { ...extra, ...existing } },
  };
}

/** A gateway-backed model for the provider + model, with env routing applied to every call. */
export function resolveGatewayModel(
  provider: GatewayRoutedProvider,
  modelId: string,
  settings: GatewaySettings,
): ReturnType<typeof wrapLanguageModel> {
  const primary = gatewayModelId(provider, modelId);
  return gatewayModel(primary, gatewayFallbacks(provider, primary, settings.fallbackModels), settings);
}

/** A full gateway model id: "creator/model". */
export const GATEWAY_MODEL_ID = /^[a-z0-9][a-z0-9._-]*\/[A-Za-z0-9._:-]+$/;

/**
 * The model for SPORTSCLAW_PROVIDER=gateway. `modelId` must be a full gateway id
 * ("creator/model"); fallbacks must be too (bare ids are dropped, since there is
 * no provider prefix to give them). Throws when AI_GATEWAY_API_KEY is missing:
 * with the gateway as the only provider there is nothing to fall back to.
 */
export function resolveGatewayProviderModel(
  modelId: string,
  env: Record<string, string | undefined> = process.env,
): ReturnType<typeof wrapLanguageModel> {
  const apiKey = env.AI_GATEWAY_API_KEY?.trim();
  if (!apiKey) throw new Error('provider "gateway" needs AI_GATEWAY_API_KEY');
  if (!GATEWAY_MODEL_ID.test(modelId)) {
    throw new Error(`provider "gateway" needs SPORTSCLAW_MODEL as "creator/model" (got "${modelId}")`);
  }
  const settings = readGatewaySettings(env, apiKey);
  const fallbacks: string[] = [];
  for (const f of settings.fallbackModels) {
    if (f.includes("/") && f !== modelId && !fallbacks.includes(f)) fallbacks.push(f);
  }
  return gatewayModel(modelId, fallbacks, settings);
}

function gatewayModel(
  primary: string,
  fallbacks: string[],
  settings: GatewaySettings,
): ReturnType<typeof wrapLanguageModel> {
  const gateway = createGateway({
    apiKey: settings.apiKey,
    ...(settings.baseURL ? { baseURL: settings.baseURL } : {}),
  });
  const routing = { models: fallbacks, order: settings.order };
  return wrapLanguageModel({
    model: gateway(primary),
    middleware: {
      specificationVersion: "v3",
      transformParams: async ({ params }) => mergeGatewayOptions(params, routing),
    },
  });
}
