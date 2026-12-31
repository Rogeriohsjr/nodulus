import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { inspectWorkflow } from "./inspect-workflow.js";

const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

type ProbeResult = { status: "ready" | "failed" | "unverified"; code?: string; message?: string };
type Group = { model: string | null; nodeIds: string[]; profiles: Set<string>; endpoint?: URL };

export async function preflightWorkflow(projectRoot: string, workflow: string, live: boolean) {
  const inspection = await inspectWorkflow(projectRoot, workflow);
  if (!live) return { ready: true, result: inspection };
  const deadline = performance.now() + 15_000;
  const ollama = await projectOllamaRoute(projectRoot);
  const groups = new Map<string, Group>();
  for (const entry of inspection.nodes as unknown[]) {
    const node = record(entry);
    const profile = record(node.effectiveProfile);
    const name = String(node.providerProfile);
    const model = typeof profile.model === "string" ? profile.model : null;
    const ollamaModel = profile.kind === "opencode" && model?.startsWith("ollama/") ? model.slice(7) : "";
    const route = profile.enabled === true && ollamaModel && ollama?.models.has(ollamaModel) ? ollama.endpoint : undefined;
    const key = route ? JSON.stringify([route.href, model]) : `profile:${name}`;
    const group = groups.get(key) ?? { model, nodeIds: [], profiles: new Set<string>(), endpoint: route };
    group.nodeIds.push(String(node.id));
    group.profiles.add(name);
    groups.set(key, group);
  }
  const results = [];
  for (const group of groups.values()) {
    const remainingMs = Math.floor(deadline - performance.now());
    const outcome: ProbeResult = group.endpoint && group.model && remainingMs > 0
      ? await probe(group.endpoint, group.model.slice(7), Math.min(5_000, remainingMs))
      : { status: "unverified", code: "PREFLIGHT_LIVE_UNVERIFIED", message: "No supported tool-free probe for this profile or the live preflight budget was exhausted." };
    results.push({ model: group.model, nodeIds: group.nodeIds, profiles: [...group.profiles], ...outcome });
  }
  const ready = results.every(({ status }) => status === "ready");
  return { ready, result: { ...inspection, live: { status: ready ? "ready" : "not_ready", groups: results } } };
}

async function projectOllamaRoute(root: string): Promise<{ endpoint: URL; models: Set<string> } | undefined> {
  if (["OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR", "OPENCODE_CONFIG_CONTENT", "OPENCODE_DISABLE_PROJECT_CONFIG", "OLLAMA_API_KEY"].some((name) => process.env[name])) return undefined;
  try {
    try {
      await lstat(path.join(root, "opencode.jsonc"));
      return undefined;
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined; }
    const file = await open(path.join(root, "opencode.json"), constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    let config: Record<string, unknown>;
    try {
      if (!(await file.stat()).isFile()) return undefined;
      const buffer = Buffer.alloc(65_537);
      let size = 0;
      while (size < buffer.length) {
        const { bytesRead } = await file.read(buffer, size, buffer.length - size, size);
        if (bytesRead === 0) break;
        size += bytesRead;
      }
      if (size >= buffer.length) return undefined;
      config = record(JSON.parse(buffer.subarray(0, size).toString("utf8")));
    } finally { await file.close(); }
    if (config.enabled_providers !== undefined && (!Array.isArray(config.enabled_providers) || !config.enabled_providers.includes("ollama"))) return undefined;
    if (config.disabled_providers !== undefined && (!Array.isArray(config.disabled_providers) || config.disabled_providers.includes("ollama"))) return undefined;
    const provider = record(record(config.provider).ollama);
    const options = record(provider.options);
    if (config.plugin !== undefined || provider.npm !== "@ai-sdk/openai-compatible" || Object.keys(provider).some((key) => !["name", "npm", "options", "models"].includes(key)) ||
        typeof options.baseURL !== "string" || Object.keys(options).some((key) => key !== "baseURL") ||
        options.baseURL.includes("{") || options.baseURL.includes("}")) return undefined;
    const base = new URL(options.baseURL);
    if (!["http:", "https:"].includes(base.protocol) || base.username || base.password || base.search || base.hash || !/^\/v1\/?$/.test(base.pathname)) return undefined;
    const models = new Set(Object.entries(record(provider.models)).filter(([, definition]) => {
      const model = record(definition);
      return typeof model.name === "string" && Object.keys(model).every((key) => key === "name");
    }).map(([id]) => id));
    return { endpoint: new URL("/v1/chat/completions", base), models };
  } catch {
    return undefined;
  }
}

async function probe(endpoint: URL, model: string, timeoutMs: number): Promise<ProbeResult> {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const body = JSON.stringify({ model, messages: [{ role: "user", content: "Reply with OK." }], stream: false, max_tokens: 16 });
    const response = await new Promise<{ status: number; text: string }>((resolve, reject) => {
      const transport = endpoint.protocol === "https:" ? https : http;
      const request = transport.request(endpoint, { method: "POST", agent: false, signal, headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, (incoming) => {
        if ((incoming.statusCode ?? 0) >= 300 && (incoming.statusCode ?? 0) < 400) { incoming.destroy(); reject(new Error("redirect")); return; }
        let bytes = 0; const chunks: Buffer[] = [];
        incoming.on("data", (chunk: Buffer) => { bytes += chunk.length; if (bytes > 32_768) { incoming.destroy(new Error("oversized")); return; } chunks.push(chunk); });
        incoming.on("end", () => resolve({ status: incoming.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
        incoming.on("error", reject);
      });
      request.on("error", reject); request.end(body);
    });
    if (response.status < 200 || response.status >= 300) {
      switch (response.status) {
        case 401: case 403: return { status: "failed", code: "PREFLIGHT_AUTH_FAILED", message: "The endpoint rejected authentication or access." };
        case 404: return { status: "failed", code: "PREFLIGHT_MODEL_OR_ENDPOINT_UNAVAILABLE", message: "Check that the configured model is installed and the Ollama chat endpoint exists." };
        case 429: return { status: "failed", code: "PREFLIGHT_RATE_LIMITED", message: "The endpoint rate-limited the probe." };
        default: return { status: "failed", code: "PREFLIGHT_REQUEST_FAILED", message: `The endpoint returned HTTP ${response.status}.` };
      }
    }
    const data = record(JSON.parse(response.text));
    const choices = Array.isArray(data.choices) ? data.choices : [];
    const message = record(record(choices[0]).message);
    if (data.model !== model || message.role !== "assistant" || typeof message.content !== "string" || !message.content.trim() || data.error !== undefined || message.tool_calls !== undefined || message.function_call !== undefined) {
      return { status: "failed", code: "PREFLIGHT_INVALID_RESPONSE", message: "The endpoint did not return a plain model response." };
    }
    return { status: "ready" };
  } catch {
    return signal.aborted
      ? { status: "failed", code: "PREFLIGHT_TIMEOUT", message: "The model did not respond before the probe deadline." }
      : { status: "failed", code: "PREFLIGHT_REQUEST_FAILED", message: "Could not complete the tool-free endpoint request." };
  }
}

