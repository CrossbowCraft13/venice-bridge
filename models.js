/**
 * models.js — free web-model catalogue (ids from venice.ai's web catalogue,
 * flagged `usesCredits: false`). Used as the fallback for GET /v1/models when
 * the live catalogue cannot be fetched through the hidden browser session.
 */
const MODELS = {
  "deepseek-v4-1-flash-free": { name: "DeepSeek V4.1 Flash Uncensored (web)", context: 524288, output: 32768, reasoning: true, vision: true },
  "qwen-3-8-27b": { name: "Qwen 3.8 27B (web)", context: 262144, output: 65536, reasoning: true, vision: true },
  "qwen3-6-27b": { name: "Qwen 3.6 27B (web)", context: 256000, output: 65536, reasoning: true, vision: true },
  "qwen3-5-35b-a3b": { name: "Qwen 3.5 35B A3B (web)", context: 256000, output: 16384, reasoning: true, vision: true },
  "zai-org-glm-5.2": { name: "GLM 5.2 (web)", context: 1000000, output: 131072, reasoning: true, vision: true },
  "zai-org-glm-4.6": { name: "GLM 4.6 (web)", context: 198000, output: 16384, reasoning: false, vision: true },
  "venice-uncensored-1-2": { name: "Venice Uncensored 1.2 (web)", context: 128000, output: 8192, reasoning: false, vision: true },
  "google-gemma-4-31b-it": { name: "Gemma 4 31B Instruct (web)", context: 256000, output: 8192, reasoning: true, vision: true },
  "google-gemma-4-26b-a4b-it": { name: "Gemma 4 26B A4B Instruct (web)", context: 256000, output: 8192, reasoning: true, vision: true },
  "gemma4-uncensored": { name: "Gemma 4 Uncensored (web)", context: 256000, output: 8192, reasoning: false, vision: true },
  "aion-labs-aion-3-0": { name: "Aion 3.0 (web)", context: 128000, output: 32768, reasoning: true, vision: true },
  "aion-labs-aion-3-0-mini": { name: "Aion 3.0 Mini (web)", context: 128000, output: 32768, reasoning: true, vision: true },
  "deepseek-ai-DeepSeek-V3.2": { name: "DeepSeek V3.2 (web)", context: 160000, output: 32768, reasoning: true, vision: true },
  "e2ee-qwen3-8-27b": { name: "Qwen 3.8 27B TEE (web)", context: 262144, output: 8192, reasoning: true, vision: true },
  "e2ee-gpt-oss-120b-p": { name: "GPT OSS 120B TEE (web)", context: 128000, output: 32768, reasoning: true, vision: true },
  "e2ee-qwen3-6-35b-a3b": { name: "Qwen 3.6 35B A3B FP8 TEE (web)", context: 32000, output: 4096, reasoning: true, vision: true },
  "e2ee-gemma-4-26b-a4b-uncensored-p": { name: "Gemma 4 26B A4B Uncensored TEE (web)", context: 64000, output: 4096, reasoning: false, vision: true },
  "e2ee-qwen-2-5-7b-p": { name: "Qwen 2.5 7B TEE (web)", context: 32000, output: 4096, reasoning: false, vision: true },
  "e2ee-qwen3-vl-30b-a3b-p": { name: "Qwen3 VL 30B A3B TEE (web)", context: 128000, output: 4096, reasoning: false, vision: true },
};

/**
 * Normalize client model names ("GLM 5.2", "deepseek-v4-1-flash", ...) to web
 * ids. `extraIds` are the ids from the live catalogue — a model picked in the
 * chat window must resolve to itself, so those win first. Returns null when
 * nothing matches: there is no default model to fall back to.
 */
function resolveModelId(requested, extraIds) {
  if (!requested || typeof requested !== "string") return null;
  const id = requested.trim();
  if (!id) return null;
  const live = Array.isArray(extraIds) ? extraIds : [];
  if (live.includes(id)) return id;
  if (MODELS[id]) return id;
  const stripped = id.replace(/\s*\(web\)\s*$/i, "").toLowerCase().replace(/\s+/g, "-");
  const loose = stripped.replace(/\.(\d+)/g, "-$1").replace(/-free$/, "");
  for (const candidate of [stripped, loose]) {
    if (live.includes(candidate)) return candidate;
    if (MODELS[candidate]) return candidate;
  }
  for (const [key, meta] of Object.entries(MODELS)) {
    if (meta.name.toLowerCase().replace(/\s*\(web\)\s*$/i, "") === id.toLowerCase()) return key;
  }
  for (const key of Object.keys(MODELS)) {
    if (key === loose || key.replace(/-free$/, "") === loose) return key;
  }
  return null;
}

module.exports = { MODELS, resolveModelId };
