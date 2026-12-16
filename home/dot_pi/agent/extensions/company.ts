import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, ModelRuntime, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createProvider, envApiKeyAuth, hasApi, type Api, type Model, type ModelsStoreEntry } from "@earendil-works/pi-ai";
import { anthropicMessagesApi, googleGenerativeAIApi, openAICompletionsApi, openAIResponsesApi } from "@earendil-works/pi-ai/compat";
import { getBuiltinModels, getBuiltinProviders, type BuiltinProvider } from "@earendil-works/pi-ai/providers/all";

const id = "company";
const protocols = {
  "anthropic-messages": { endpoint: "anthropic-messages", path: "" },
  "openai-responses": { endpoint: "openai-responses", path: "/v1" },
  "openai-completions": { endpoint: "openai-chat-completions", path: "/v1" },
  "google-generative-ai": { endpoint: "gemini-generate-content", path: "/v1beta" },
};
type Protocol = keyof typeof protocols;

// Prefer the original vendor over another gateway carrying the same ID.
const vendors = new Set<BuiltinProvider>([
  "anthropic", "openai", "google", "deepseek", "xai", "moonshotai", "zai", "minimax",
  "mistral", "qwen-token-plan", ...getBuiltinProviders(),
]);
const catalog = new Map<string, Model<Protocol>[]>();
for (const vendor of vendors) {
  for (const model of getBuiltinModels(vendor)) {
    if (!Object.hasOwn(protocols, model.api)) continue;
    const key = model.id.toLowerCase();
    const candidates = catalog.get(key) ?? [];
    candidates.push(model as Model<Protocol>);
    catalog.set(key, candidates);
  }
}

// Copy capabilities, not vendor URLs, auth headers or request routing.
function compatibility(model: Model<Protocol>): Model<Api>["compat"] {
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

function mapCatalog(payload: unknown, origin: string): Model<Api>[] {
  if (!payload || typeof payload !== "object" || !("data" in payload) || !Array.isArray(payload.data)) {
    throw new Error("Company: invalid model catalog");
  }
  const models = new Map<string, Model<Api>>();
  for (const row of payload.data) {
    if (!row || typeof row.id !== "string" || !Array.isArray(row.endpoints) || models.has(row.id)) continue;
    const match = catalog.get(row.id.toLowerCase())?.find(m => row.endpoints.includes(protocols[m.api].endpoint));
    if (!match) continue;
    const limit = row.contextWindowLimit;
    const contextWindow = Number.isSafeInteger(limit) && limit > 0 ? limit : match.contextWindow;
    models.set(row.id, {
      type: "chat", provider: id, id: row.id, name: match.name, api: match.api,
      baseUrl: origin + protocols[match.api].path,
      contextWindow, maxTokens: Math.min(contextWindow, match.maxTokens),
      reasoning: match.reasoning, thinkingLevelMap: match.thinkingLevelMap,
      input: match.input, inputLimits: match.inputLimits, compat: compatibility(match),
      cost: match.cost, // Vendor rates are estimates, not company billing.
    });
  }
  if (!models.size) throw new Error("Company: no compatible chat models; keeping previous catalog");
  return [...models.values()];
}

function validSnapshot(entry: ModelsStoreEntry | undefined, origin: string): boolean {
  return Array.isArray(entry?.models) && entry.models.length > 0 && entry.models.every(m =>
    m?.provider === id && Object.hasOwn(protocols, m.api) &&
    m.baseUrl === origin + protocols[m.api as Protocol].path);
}

function companyProvider(origin: string) {
  const provider = createProvider({
    id, name: "Company", baseUrl: origin, models: [],
    auth: { apiKey: envApiKeyAuth("Company API key", []) },
    api: {
      "anthropic-messages": anthropicMessagesApi(),
      "openai-responses": openAIResponsesApi(),
      "openai-completions": openAICompletionsApi(),
      "google-generative-ai": googleGenerativeAIApi(),
    },
    async fetchModels({ credential, signal }) {
      if (credential?.type !== "api_key" || !credential.key) throw new Error("Use /login company");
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
  const dir = getAgentDir();
  const { baseUrl } = JSON.parse(readFileSync(join(dir, "company.json"), "utf8"));
  const url = new URL(baseUrl);
  if (url.protocol !== "https:" || url.href !== url.origin + "/" || url.username || url.password) {
    throw new Error("company.json: baseUrl must be an HTTPS origin without a path or credentials");
  }
  const provider = companyProvider(url.origin);
  pi.registerProvider(provider);

  // If Pi couldn't resolve the company default, don't send a prompt to a
  // different account until the user has explicitly selected a model.
  let needsSelection = false;
  const warning = "Company default unavailable. Use /login company or select a model with /model before sending.";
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
    const saved = JSON.parse(readFileSync(join(dir, "models-store.json"), "utf8"));
    if (validSnapshot(saved[id], url.origin)) return;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const runtime = await ModelRuntime.create({ allowModelNetwork: false });
  runtime.registerNativeProvider(provider);
  await runtime.refresh({ providers: [id], allowNetwork: true, signal: AbortSignal.timeout(10000) });
}
