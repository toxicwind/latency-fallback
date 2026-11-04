import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { parse, stringify } from "yaml";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const CONFIG_PATH = "/home/toxic/.tau/agent/config.yml";
const STATE_PATH = join(__dirname, "latency-state.json");
const POLL_INTERVAL_MS = 6 * 60 * 1000; // 6 minutes

interface LatencyData {
  models: Record<string, { p50: number; p95: number; last_poll: string; success: boolean }>;
  updated_at: string;
}

interface ModelEndpoint {
  provider: string;
  model: string;
  baseUrl: string;
  apiKey?: string;
}

// Known providers and their base URLs from config
const PROVIDER_BASE_URLS: Record<string, string> = {
  freeinference: "http://127.0.0.1:25109/freeinference",
  openrouter: "https://openrouter.ai/api/v1",
  nvidia: "https://integrate.api.nvidia.com/v1",
  google: "http://127.0.0.1:25109/gemini-eap-interactions",
  github: "https://models.github.ai/inference",
  // Add more as needed
};

function loadConfig(): any {
  const content = await readFile(CONFIG_PATH, "utf-8");
  return parse(content);
}

function saveConfig(config: any): void {
  const content = stringify(config);
  await writeFile(CONFIG_PATH + ".tmp", content, "utf-8");
  await rename(CONFIG_PATH + ".tmp", CONFIG_PATH);
}

function loadState(): LatencyData {
  try {
    const content = await readFile(STATE_PATH, "utf-8");
    return JSON.parse(content);
  } catch {
    return { models: {}, updated_at: new Date().toISOString() };
  }
}

function saveState(state: LatencyData): void {
  state.updated_at = new Date().toISOString();
  await writeFile(STATE_PATH + ".tmp", JSON.stringify(state, null, 2), "utf-8");
  await rename(STATE_PATH + ".tmp", STATE_PATH);
}

async function measureLatency(model: string, provider: string): Promise<{ p50: number; p95: number; success: boolean }> {
  const baseUrl = PROVIDER_BASE_URLS[provider];
  if (!baseUrl) return { p50: 999999, p95: 999999, success: false };

  const apiKey = process.env[`${provider.toUpperCase()}_API_KEY`];
  const latencies: number[] = [];

  for (let i = 0; i < 3; i++) {
    const start = performance.now();
    try {
      const response = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(apiKey && { "Authorization": `Bearer ${apiKey}` }),
        },
        body: JSON.stringify({
          model,
          messages: [{ role: "user", content: "ping" }],
          max_tokens: 1,
        }),
        signal: AbortSignal.timeout(10000),
      });

      const latency = performance.now() - start;
      if (response.ok) {
        latencies.push(latency);
      }
    } catch {
      // Ignore failed attempts
    }
  }

  if (latencies.length === 0) {
    return { p50: 999999, p95: 999999, success: false };
  }

  latencies.sort((a, b) => a - b);
  return {
    p50: latencies[Math.floor(latencies.length / 2)],
    p95: latencies[Math.floor(latencies.length * 0.95)],
    success: true,
  };
}

function extractModelsFromConfig(config: any): ModelEndpoint[] {
  const models: ModelEndpoint[] = [];

  // From modelRoles
  if (config.modelRoles) {
    for (const [role, modelStr] of Object.entries(config.modelRoles)) {
      if (typeof modelStr === "string" && modelStr.includes("/")) {
        const [provider, ...rest] = modelStr.split("/");
        models.push({ provider, model: rest.join("/"), baseUrl: PROVIDER_BASE_URLS[provider] || "" });
      }
    }
  }

  // From retry.fallbackChains
  if (config.retry?.fallbackChains) {
    for (const chain of Object.values(config.retry.fallbackChains)) {
      if (Array.isArray(chain)) {
        for (const modelStr of chain) {
          if (typeof modelStr === "string" && modelStr.includes("/")) {
            const [provider, ...rest] = modelStr.split("/");
            models.push({ provider, model: rest.join("/"), baseUrl: PROVIDER_BASE_URLS[provider] || "" });
          }
        }
      }
    }
  }

  // Deduplicate
  const seen = new Set<string>();
  return models.filter(m => {
    const key = `${m.provider}/${m.model}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function reorderChainsByLatency(config: any, state: LatencyData): any {
  if (!config.retry?.fallbackChains) return config;

  for (const [chainName, chain] of Object.entries(config.retry.fallbackChains)) {
    if (!Array.isArray(chain)) continue;

    const reordered = [...chain].sort((a, b) => {
      if (typeof a !== "string" || typeof b !== "string") return 0;
      const latencyA = state.models[a]?.p50 || 999999;
      const latencyB = state.models[b]?.p50 || 999999;
      return latencyA - latencyB;
    });

    config.retry.fallbackChains[chainName] = reordered;
  }

  return config;
}

async function pollCycle(): Promise<void> {
  console.log(`[${new Date().toISOString()}] Starting latency poll cycle...`);

  const config = loadConfig();
  const models = extractModelsFromConfig(config);
  const state = loadState();

  console.log(`Polling ${models.length} models...`);

  for (const model of models) {
    console.log(`  Measuring ${model.provider}/${model.model}...`);
    const result = await measureLatency(model.model, model.provider);

    state.models[`${model.provider}/${model.model}`] = {
      p50: result.p50,
      p95: result.p95,
      last_poll: new Date().toISOString(),
      success: result.success,
    };

    console.log(`    p50: ${result.p50}ms, p95: ${result.p95}ms, success: ${result.success}`);
  }

  // Update config with new latency ordering
  const updatedConfig = reorderChainsByLatency(config, state);
  saveConfig(updatedConfig);
  saveState(state);

  console.log(`[${new Date().toISOString()}] Poll cycle complete. Config updated.`);
}

async function main(): Promise<void> {
  console.log("Starting latency-based fallback reorderer...");

  // Initial poll
  await pollCycle();

  // Schedule recurring polls
  setInterval(pollCycle, POLL_INTERVAL_MS);

  console.log(`Polling every ${POLL_INTERVAL_MS / 1000 / 60} minutes.`);
}

main().catch(console.error);