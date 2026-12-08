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
 * Config (opt-in; nothing changes unless SPORTSCLAW_LLM_GATEWAY=vercel):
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

/** Gateway settings from env, or undefined when the gateway is not requested or not usable. */
export function resolveGatewaySettings(
  env: Record<string, string | undefined> = process.env,
  warn: (msg: string) => void = (m) => process.stderr.write(m),
): GatewaySettings | undefined {
  if ((env.SPORTSCLAW_LLM_GATEWAY ?? "").trim().toLowerCase() !== "vercel") return undefined;
  const apiKey = env.AI_GATEWAY_API_KEY?.trim();
  if (!apiKey) {
    if (!warnedMissingKey) {
      warnedMissingKey = true;
      warn("[sportsclaw] SPORTSCLAW_LLM_GATEWAY=vercel but AI_GATEWAY_API_KEY is not set; calling the provider directly\n");
    }
    return undefined;
  }
  const baseURL = env.SPORTSCLAW_GATEWAY_BASE_URL?.trim();
  return {
    apiKey,
    ...(baseURL ? { baseURL } : {}),
    fallbackModels: list(env.SPORTSCLAW_GATEWAY_FALLBACK_MODELS),
    order: list(env.SPORTSCLAW_GATEWAY_PROVIDER_ORDER).filter((s) => !s.includes("/")),
  };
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
  const gateway = createGateway({
    apiKey: settings.apiKey,
    ...(settings.baseURL ? { baseURL: settings.baseURL } : {}),
  });
  const primary = gatewayModelId(provider, modelId);
  const routing = { models: gatewayFallbacks(provider, primary, settings.fallbackModels), order: settings.order };
  return wrapLanguageModel({
    model: gateway(primary),
    middleware: {
      specificationVersion: "v3",
      transformParams: async ({ params }) => mergeGatewayOptions(params, routing),
    },
  });
}
