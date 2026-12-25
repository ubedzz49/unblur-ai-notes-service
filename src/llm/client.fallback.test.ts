import { describe, expect, it } from "vitest";
import { fallbackLlmConfigFromEnv } from "./client.js";

describe("fallbackLlmConfigFromEnv", () => {
  it("is off unless a fallback URL is set", () => {
    expect(fallbackLlmConfigFromEnv({})).toBeNull();
  });

  it("needs a model and defaults the key", () => {
    expect(() => fallbackLlmConfigFromEnv({ LLM_FALLBACK_API_URL: "http://ollama" })).toThrow("AI_NOTES_LLM_FALLBACK_MODEL");
    expect(fallbackLlmConfigFromEnv({ LLM_FALLBACK_API_URL: "http://ollama", AI_NOTES_LLM_FALLBACK_MODEL: "qwen2.5:3b" })).toMatchObject({
      url: "http://ollama",
      model: "qwen2.5:3b",
      apiKey: "none",
      jsonMode: true,
    });
  });
});
