import { Fallback } from "../fallback/with-fallback.js";

export interface GeneratedNotes {
  cleanedTranscript: string;
  notesText: string;
}

export interface LlmClient {
  generateNotes(rawTranscript: string): Promise<GeneratedNotes>;
}

// Any OpenAI-compatible /chat/completions endpoint works (OpenRouter, Cloudflare Workers AI,
// OpenAI itself). Which one is used is config only, set via LLM_API_URL / LLM_API_KEY /
// AI_NOTES_LLM_MODEL, so switching providers never needs a code change.
export const DEFAULT_LLM_URL = "https://openrouter.ai/api/v1/chat/completions";
// claude-3.5-haiku on OpenRouter -- fast/cheap, good enough for a summarize-and-structure task
export const DEFAULT_MODEL = "anthropic/claude-3.5-haiku";
// reasoning models spend part of this on thinking before the answer, and some providers
// default to a very small cap, which cuts the JSON off half-way -- so always send one
export const DEFAULT_MAX_TOKENS = 4096;

export interface LlmConfig {
  url: string;
  apiKey: string;
  model: string;
  maxTokens: number;
  reasoningEffort?: string;
  // ask for a JSON-only reply (OpenAI-style response_format); set for the local fallback, whose
  // smaller model otherwise sometimes adds prose around the JSON
  jsonMode?: boolean;
}

export function llmConfigFromEnv(env: NodeJS.ProcessEnv = process.env): LlmConfig {
  // OPENROUTER_API_KEY is still accepted so existing deployments keep working unchanged
  const apiKey = env.LLM_API_KEY || env.OPENROUTER_API_KEY;
  if (!apiKey) throw new Error("LLM_API_KEY is not set");
  const maxTokens = Number(env.AI_NOTES_LLM_MAX_TOKENS || DEFAULT_MAX_TOKENS);
  if (!Number.isInteger(maxTokens) || maxTokens <= 0) {
    throw new Error("AI_NOTES_LLM_MAX_TOKENS must be a positive whole number");
  }
  return {
    url: env.LLM_API_URL || DEFAULT_LLM_URL,
    apiKey,
    model: env.AI_NOTES_LLM_MODEL || DEFAULT_MODEL,
    maxTokens,
    reasoningEffort: env.AI_NOTES_LLM_REASONING_EFFORT || undefined,
  };
}

// A second OpenAI-compatible host (e.g. a local Ollama) used when the main one fails, so notes
// still go out when a free daily quota runs out. Off unless LLM_FALLBACK_API_URL is set.
export function fallbackLlmConfigFromEnv(env: NodeJS.ProcessEnv = process.env): LlmConfig | null {
  const url = env.LLM_FALLBACK_API_URL;
  if (!url) return null;
  const model = env.AI_NOTES_LLM_FALLBACK_MODEL;
  if (!model) throw new Error("AI_NOTES_LLM_FALLBACK_MODEL is not set");
  return {
    url,
    // local servers ignore the key, but the header is still sent
    apiKey: env.LLM_FALLBACK_API_KEY || "none",
    model,
    maxTokens: Number(env.AI_NOTES_LLM_MAX_TOKENS || DEFAULT_MAX_TOKENS),
    jsonMode: true,
  };
}

const SYSTEM_PROMPT = `You clean up raw session transcripts and produce structured notes for Unblur, a peer doubt-resolution platform. Given a raw transcript, respond with a JSON object with exactly two keys:
"cleanedTranscript": the transcript with filler words and false starts cleaned up, but no content removed or invented. When lines start with a time and a speaker name, like "[02:15] Asha:", keep both on every line.
"notesText": structured notes as plain text with these sections: Summary, Key Points, Action Items, Definitions/Formulas (if any topic-specific terms came up). Use short bullet lines under each heading.
Never invent facts not present in the transcript. Respond with only the JSON object, no other text.`;

export class OpenAICompatibleLlmClient implements LlmClient {
  constructor(
    private readonly config: LlmConfig = llmConfigFromEnv(),
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async generateNotes(rawTranscript: string): Promise<GeneratedNotes> {
    const res = await this.fetchFn(this.config.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.config.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: this.config.model,
        max_tokens: this.config.maxTokens,
        ...(this.config.reasoningEffort ? { reasoning_effort: this.config.reasoningEffort } : {}),
        ...(this.config.jsonMode ? { response_format: { type: "json_object" } } : {}),
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: rawTranscript },
        ],
      }),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`llm chat completion failed: ${res.status} ${body.slice(0, 300)}`);
    }

    const data = (await res.json()) as {
      choices?: { message?: { content?: string | null }; finish_reason?: string }[];
    };
    const choice = data.choices?.[0];
    const content = choice?.message?.content;
    if (!content) {
      // an empty answer with finish_reason "length" means the token cap ran out mid-thought
      const hint = choice?.finish_reason === "length" ? " (hit the token limit, raise AI_NOTES_LLM_MAX_TOKENS)" : "";
      throw new Error(`llm response had no message content${hint}`);
    }

    // the prompt asks for JSON-only, but models sometimes wrap it in a code fence anyway --
    // strip that before parsing rather than failing the whole delivery on a formatting quirk
    const jsonText = content.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim();
    const parsed = JSON.parse(jsonText) as { cleanedTranscript?: unknown; notesText?: unknown };
    const notesText = asText(parsed.notesText, "\n\n");
    if (notesText === null) throw new Error("llm response JSON is missing cleanedTranscript or notesText");
    // the cleaned transcript is a nicety; without one, the raw transcript is still correct
    const cleanedTranscript = asText(parsed.cleanedTranscript, "\n") ?? rawTranscript;
    return { cleanedTranscript, notesText };
  }
}

// Smaller models sometimes return a list of lines, or an object of sections ({"Summary": [...],
// "Key Points": [...]}), instead of one string. Rendering those as text keeps the notes instead of
// failing the delivery.
function asText(value: unknown, joiner: string): string | null {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === "string")) return value.join(joiner);
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const sections = Object.entries(value as Record<string, unknown>).map(([heading, body]) => {
      if (typeof body === "string") return `${heading}:\n${body}`;
      if (Array.isArray(body)) return `${heading}:\n${body.map((b) => `- ${String(b)}`).join("\n")}`;
      return null;
    });
    return sections.every((x) => x !== null) && sections.length > 0 ? sections.join("\n\n") : null;
  }
  return null;
}

export class FallbackLlmClient implements LlmClient {
  constructor(private readonly chain: Fallback<LlmClient>) {}

  generateNotes(rawTranscript: string): Promise<GeneratedNotes> {
    return this.chain.run((client) => client.generateNotes(rawTranscript));
  }
}

// test-only -- deterministic output, no network call, no real API key needed
export class FakeLlmClient implements LlmClient {
  calls: string[] = [];

  async generateNotes(rawTranscript: string): Promise<GeneratedNotes> {
    this.calls.push(rawTranscript);
    return {
      cleanedTranscript: rawTranscript.trim(),
      notesText: `Summary:\n- fake summary of the session\n\nKey Points:\n- fake key point\n\nAction Items:\n- fake action item`,
    };
  }
}

// test-only -- simulates the LLM call failing, to prove the worker marks the delivery failed
// rather than crashing
export class ThrowingLlmClient implements LlmClient {
  async generateNotes(): Promise<GeneratedNotes> {
    throw new Error("llm provider unreachable");
  }
}
