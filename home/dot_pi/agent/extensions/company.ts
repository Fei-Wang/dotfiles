import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, ModelRuntime, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  calculateCost, createProvider, envApiKeyAuth, getIdentityHeaders, getModelType, hasApi,
  type AssistantImages, type ImagesContext, type ImagesOptions, type ModelTypeMap,
  type ModelsStoreEntry, type ProviderImages, type Usage,
} from "@earendil-works/pi-ai";
import { anthropicMessagesApi, googleGenerativeAIApi, openAICompletionsApi, openAIResponsesApi } from "@earendil-works/pi-ai/compat";
import { getAllBuiltinModels, getBuiltinProviders, type BuiltinProvider } from "@earendil-works/pi-ai/providers/all";

const id = "company";
const authHint = "Set COMPANY_API_KEY or use /login company";
const protocols = new Map([
  ["anthropic-messages", { endpoint: "anthropic-messages", path: "" }],
  ["openai-responses", { endpoint: "openai-responses", path: "/v1" }],
  ["openai-completions", { endpoint: "openai-chat-completions", path: "/v1" }],
  ["google-generative-ai", { endpoint: "gemini-generate-content", path: "/v1beta" }],
  ["openai-images", { endpoint: "openai-images", path: "/v1" }],
  ["gemini-images", { endpoint: "gemini-generate-content", path: "/v1beta" }],
]);
type CompanyModel = ModelTypeMap["chat" | "image"];

// Prefer the original vendor over another gateway carrying the same ID.
const vendors = new Set<BuiltinProvider>([
  "anthropic", "openai", "google", "deepseek", "xai", "moonshotai", "zai", "minimax",
  "mistral", "qwen-token-plan", ...getBuiltinProviders(),
]);
// Some Pi catalogs prefix image IDs with the vendor. Company uses the bare ID.
const catalog = Map.groupBy(
  [...vendors].flatMap(getAllBuiltinModels).filter(m => m.type !== "classifier"),
  m => (m.type === "image" ? m.id.replace(/^.*\//, "") : m.id).toLowerCase(),
);

// Copy capabilities, not vendor URLs, auth headers or request routing.
function compatibility(model: ModelTypeMap["chat"]): ModelTypeMap["chat"]["compat"] {
  if (hasApi(model, "anthropic-messages")) {
    const c = model.compat;
    return { forceAdaptiveThinking: c?.forceAdaptiveThinking, supportsTemperature: c?.supportsTemperature };
  }
  if (hasApi(model, "openai-completions")) {
    const c = model.compat;
    return {
      supportsStore: false,
      maxTokensField: c?.maxTokensField,
      supportsReasoningEffort: c?.supportsReasoningEffort,
      requiresReasoningContentOnAssistantMessages: c?.requiresReasoningContentOnAssistantMessages,
      thinkingFormat: c?.thinkingFormat,
      thinkingTokenBudgetField: c?.thinkingTokenBudgetField,
    };
  }
  return undefined;
}

function mapCatalog(payload: unknown, origin: string): CompanyModel[] {
  if (!payload || typeof payload !== "object" || !("data" in payload) || !Array.isArray(payload.data)) {
    throw new Error("Company: invalid model catalog");
  }
  const models = new Map<string, CompanyModel>();
  for (const row of payload.data) {
    if (!row || typeof row.id !== "string" || !Array.isArray(row.endpoints)) continue;
    const imageProtocol = row.endpoints.includes("openai-images") ? "openai-images" : "gemini-images";
    for (const match of catalog.get(row.id.toLowerCase()) ?? []) {
      // Pi distinguishes operations even when their model IDs are identical.
      const key = `${getModelType(match)}:${row.id}`;
      if (models.has(key)) continue;
      const api = match.type === "image" ? imageProtocol : match.api;
      const route = protocols.get(api);
      if (!route || !row.endpoints.includes(route.endpoint)) continue;
      const base = {
        provider: id, id: row.id, name: match.name, api, baseUrl: origin + route.path,
        input: match.input, inputLimits: match.inputLimits, cost: match.cost,
      };
      if (match.type === "image") {
        models.set(key, { ...base, type: "image", output: match.output });
      } else {
        const limit = row.contextWindowLimit;
        const contextWindow = Number.isSafeInteger(limit) && limit > 0 ? limit : match.contextWindow;
        models.set(key, {
          ...base, type: "chat", contextWindow, maxTokens: Math.min(contextWindow, match.maxTokens),
          reasoning: match.reasoning, thinkingLevelMap: match.thinkingLevelMap, compat: compatibility(match),
        });
      }
    }
  }
  if (!models.size) throw new Error("Company: no compatible models; keeping previous catalog");
  return [...models.values()];
}

function validSnapshot(entry: ModelsStoreEntry | undefined, origin: string): boolean {
  return Array.isArray(entry?.models) && entry.models.length > 0 && entry.models.every(m =>
    m?.provider === id && protocols.has(m.api) && m.baseUrl === origin + protocols.get(m.api)?.path);
}

// GPT Image takes pixel dimensions (16px grid, up to 3840px per edge and 4K total).
function openAISize({ size, aspectRatio }: ImagesOptions) {
  if (!size && !aspectRatio) return undefined;
  const ratio = aspectRatio ?? (size === "4K" ? "16:9" : "1:1");
  const [w, h] = ratio.split(":").map(Number);
  if (size && !["1K", "2K", "4K"].includes(size)) throw new Error("Expected size 1K, 2K or 4K");
  if (!/^\d{1,5}:\d{1,5}$/.test(ratio) || !(w / h >= 1 / 3 && w / h <= 3)) {
    throw new Error("Expected aspect ratio from 1:3 to 3:1");
  }
  const edge = size === "4K" ? 3840 : size === "2K" ? 2048 : w === h ? 1024 : 1536;
  const scale = Math.min(edge / Math.max(w, h), Math.sqrt(8_294_400 / (w * h)));
  return [w, h].map(n => 16 * Math.floor(n * scale / 16)).join("x");
}

function imageRequest({ api, id }: ModelTypeMap["image"], { input }: ImagesContext, options: ImagesOptions) {
  const { apiKey, aspectRatio, size } = options;
  if (!apiKey) throw new Error(authHint);
  if (api === "openai-images") {
    const prompt = input.filter(b => b.type === "text").map(b => b.text).join("\n").trim();
    if (!prompt) throw new Error("GPT Image requires a text prompt");
    const images = input.filter(b => b.type === "image").map(b => ({ image_url: `data:${b.mimeType};base64,${b.data}` }));
    return {
      path: images.length ? "images/edits" : "images/generations",
      auth: { Authorization: `Bearer ${apiKey}` },
      body: { model: id, prompt, size: openAISize(options), images: images.length ? images : undefined },
    };
  }
  const parts = input.map(b => b.type === "text" ? { text: b.text } : { inlineData: { mimeType: b.mimeType, data: b.data } });
  const imageConfig = aspectRatio || size ? { aspectRatio, imageSize: size } : undefined;
  return {
    path: `models/${encodeURIComponent(id)}:generateContent`,
    auth: { "X-Goog-Api-Key": apiKey },
    body: { contents: [{ role: "user", parts }], generationConfig: { responseModalities: ["TEXT", "IMAGE"], imageConfig } },
  };
}

interface GeminiPart {
  text?: string;
  thought?: boolean;
  inlineData?: { data: string; mimeType: string };
}

interface ImageResponse {
  data?: { b64_json: string }[];
  candidates?: { content?: { parts?: GeminiPart[] }; finishReason?: string }[];
  promptFeedback?: { blockReason?: string };
  usage?: { input_tokens: number; output_tokens: number; output_tokens_details?: { image_tokens?: number } };
  usageMetadata?: {
    promptTokenCount: number; candidatesTokenCount?: number; cachedContentTokenCount?: number; thoughtsTokenCount?: number;
    candidatesTokensDetails?: { modality: string; tokenCount: number }[];
  };
}

// Pi's catalog rates are estimates, not Company billing.
function imageUsage(model: ModelTypeMap["image"], { usage: openai, usageMetadata: gemini }: ImageResponse) {
  if (!openai && !gemini) return undefined;
  const cacheRead = gemini?.cachedContentTokenCount ?? 0;
  const input = (openai?.input_tokens ?? gemini?.promptTokenCount ?? 0) - cacheRead;
  const output = openai?.output_tokens ?? (gemini?.candidatesTokenCount ?? 0) + (gemini?.thoughtsTokenCount ?? 0);
  const usage: Usage = {
    input, output, cacheRead, cacheWrite: 0, totalTokens: input + output + cacheRead,
    imageOutput: openai?.output_tokens_details?.image_tokens
      ?? gemini?.candidatesTokensDetails?.find(t => t.modality === "IMAGE")?.tokenCount,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  calculateCost(model, usage);
  return usage;
}

const imageApi: ProviderImages = {
  async generateImages(model, context, options = {}) {
    const { api, provider, id, baseUrl } = model;
    const result: AssistantImages = { api, provider, model: id, output: [], stopReason: "stop", timestamp: Date.now() };
    const { signal } = options;
    try {
      const { path, auth, body } = imageRequest(model, context, options);
      const headers = new Headers({ ...getIdentityHeaders(model, options.identity), ...model.headers, "Content-Type": "application/json" });
      for (const [name, value] of Object.entries({ ...options.headers, ...auth })) {
        if (value === null) headers.delete(name);
        else headers.set(name, value);
      }

      // A retry could bill twice. Do not follow redirects with the gateway key.
      const payload = await options.onPayload?.(body, model);
      const timeout = AbortSignal.timeout(options.timeoutMs ?? 300_000);
      const response = await (options.fetch ?? fetch)(`${baseUrl}/${path}`, {
        method: "POST", headers, redirect: "error", body: JSON.stringify(payload ?? body),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      await options.onResponse?.({ status: response.status, headers: Object.fromEntries(response.headers) }, model);
      if (!response.ok) throw new Error(`Company: ${id} HTTP ${response.status}`);
      const data = await response.json() as ImageResponse;
      for (const item of data.data ?? []) {
        if (item.b64_json) result.output.push({ type: "image", data: item.b64_json, mimeType: "image/png" });
      }
      const candidate = data.candidates?.[0];
      for (const part of candidate?.content?.parts ?? []) {
        if (part.thought) continue;
        if (part.text) result.output.push({ type: "text", text: part.text });
        if (part.inlineData?.data) result.output.push({ type: "image", data: part.inlineData.data, mimeType: part.inlineData.mimeType });
      }
      result.usage = imageUsage(model, data);
      if (!result.output.some(b => b.type === "image")) {
        throw new Error(`Company: ${id} returned no image (${data.promptFeedback?.blockReason ?? candidate?.finishReason ?? "empty response"})`);
      }
    } catch (error) {
      result.stopReason = signal?.aborted ? "aborted" : "error";
      result.errorMessage = error instanceof Error ? error.message : String(error);
    }
    return result;
  },
};

function companyProvider(origin: string) {
  const provider = createProvider({
    id, name: "Company", baseUrl: origin, models: [],
    auth: { apiKey: envApiKeyAuth("Company API key", ["COMPANY_API_KEY"]) },
    api: {
      "anthropic-messages": anthropicMessagesApi(),
      "openai-responses": openAIResponsesApi(),
      "openai-completions": openAICompletionsApi(),
      "google-generative-ai": googleGenerativeAIApi(),
    },
    images: { "openai-images": imageApi, "gemini-images": imageApi },
    async fetchModels({ credential, signal }) {
      if (credential?.type !== "api_key" || !credential.key) throw new Error(authHint);
      const response = await fetch(`${origin}/v1/models`, {
        headers: { Accept: "application/json", Authorization: `Bearer ${credential.key}` },
        redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
      });
      if (!response.ok) throw new Error(`Company: catalog HTTP ${response.status}`);
      return mapCatalog(await response.json(), origin);
    },
  });
  // Pi indexes persisted catalogs by provider ID, not gateway URL.
  const refresh = provider.refreshModels!;
  provider.refreshModels = ctx => refresh({ ...ctx, stored: validSnapshot(ctx.stored, origin) ? ctx.stored : undefined });
  return provider;
}

export default async function company(pi: ExtensionAPI) {
  const url = URL.parse(process.env.COMPANY_BASE_URL ?? "");
  if (!url || url.protocol !== "https:" || url.href !== url.origin + "/") {
    throw new Error("COMPANY_BASE_URL must be an HTTPS origin without a path or credentials");
  }
  const provider = companyProvider(url.origin);
  pi.registerProvider(provider);

  // If Pi couldn't resolve the company default, don't send a prompt to a
  // different account until the user has explicitly selected a model.
  let needsSelection = false;
  const warning = `Company default unavailable. ${authHint}, or select another model with /model.`;
  pi.on("session_start", (_, ctx) => {
    const { defaultProvider, defaultModel } = pi.getSettings();
    if (defaultProvider !== id || ctx.model?.provider === id) return;
    const wanted = defaultModel && ctx.modelRegistry.find(id, defaultModel);
    if (wanted && ctx.modelRegistry.hasConfiguredAuth(wanted)) return;
    needsSelection = true;
    ctx.ui.notify(warning, "warning");
  });
  pi.on("model_select", () => { needsSelection = false; });
  pi.on("input", (_, ctx) => {
    if (!needsSelection || ctx.model?.provider === id) return;
    ctx.ui.notify(warning, "error");
    return { action: "handled" };
  });

  // Initial model selection precedes Pi's background refresh. On a cold start only,
  // ask Pi to authenticate and populate its own store before the factory returns.
  if (process.env.PI_OFFLINE !== undefined) return;
  try {
    const saved = JSON.parse(readFileSync(join(getAgentDir(), "models-store.json"), "utf8"));
    if (validSnapshot(saved[id], url.origin)) return;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const runtime = await ModelRuntime.create({ refreshOnCreate: false });
  runtime.registerNativeProvider(provider);
  await runtime.refresh({ providers: [id], allowNetwork: true, signal: AbortSignal.timeout(10000) });
}
