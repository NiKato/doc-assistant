/** Edits to the text of a .env file that keep its order and comments. */
import { parseEnv } from "node:util";

export function setEnv(text: string, values: Record<string, string>): string {
  for (const [name, value] of Object.entries(values)) {
    const line = `${name}=${value}`;
    // The setting itself, or its commented-out example ("# RETRIEVAL_MIN_SCORE=").
    const at = [new RegExp(`^${name}=.*$`, "m"), new RegExp(`^# ${name}=.*$`, "m")].find((re) => re.test(text));
    if (at) text = text.replace(at, () => line);
    else text = `${text}${text === "" || text.endsWith("\n") ? "" : "\n"}${line}\n`;
  }
  return text;
}

const SEARCH_MODEL = "bge-m3";

/** True while the settings still ask for the cloud models of the template, without the keys they need. */
export function needsModels(text: string): boolean {
  const env = parseEnv(text);
  return (env.EMBEDDING_PROVIDER ?? "voyage") === "voyage" && !env.VOYAGE_API_KEY && !env.ANTHROPIC_API_KEY;
}

/** Settings for the local models, or the ones still to download. `installed` is null if Ollama doesn't answer. */
export function localModels(text: string, installed: string[] | null): { settings: Record<string, string> } | { missing: string[] } {
  const model = parseEnv(text).OLLAMA_MODEL || "qwen2.5:7b";
  const has = (name: string) => installed?.some((i) => i === name || i === `${name}:latest`) ?? false;
  const missing = [model, SEARCH_MODEL].filter((m) => !has(m));
  if (missing.length) return { missing };
  return { settings: { LLM_PROVIDER: "ollama", OLLAMA_MODEL: model, EMBEDDING_PROVIDER: "ollama", OLLAMA_EMBED_MODEL: SEARCH_MODEL, RETRIEVAL_MIN_SCORE: "0.35" } };
}

/** The fictional sample documents, and a folder for your own that git ignores. Each has its own index and register. */
export const SAMPLES = { DOCS_DIR: "data/docs", INDEX_PATH: "data/index/index.json" };
export const OWN = { DOCS_DIR: "data/own/docs", INDEX_PATH: "data/own/index.json" };
