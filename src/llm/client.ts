import { Fallback } from "../fallback/with-fallback.js";

export interface GeneratedNotes {
  cleanedTranscript: string;
  notesText: string;
}

export interface LlmClient {
  generateNotes(rawTranscript: string): Promise<GeneratedNotes>;
  // one chat completion with a given system prompt; returns the reply text
  chat(systemPrompt: string, userMessage: string): Promise<string>;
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
    // smaller models now and then return JSON that is broken beyond repair; asking again
    // usually gives a clean answer, so a bad reply is retried before the delivery fails
    for (let attempt = 1; ; attempt++) {
      const content = await this.chat(SYSTEM_PROMPT, rawTranscript);
      try {
        return notesFromContent(content, rawTranscript);
      } catch (err) {
        if (!(err instanceof SyntaxError) || attempt >= PARSE_ATTEMPTS) throw err;
      }
    }
  }

  async chat(systemPrompt: string, userMessage: string): Promise<string> {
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
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userMessage },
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
    return content;
  }
}

const PARSE_ATTEMPTS = 3;

export function notesFromContent(content: string, rawTranscript: string): GeneratedNotes {
  const parsed = parseLenientJson(content) as { cleanedTranscript?: unknown; notesText?: unknown };
  const notesText = asText(parsed?.notesText, "\n\n");
  if (notesText === null) throw new Error("llm response JSON is missing cleanedTranscript or notesText");
  // the cleaned transcript is a nicety; without one, the raw transcript is still correct
  const cleanedTranscript = asText(parsed.cleanedTranscript, "\n") ?? rawTranscript;
  return { cleanedTranscript, notesText };
}

// The prompt asks for JSON only, but models wrap it in a code fence, add a sentence around it, or
// put real line breaks inside strings (invalid JSON). Those are repaired here; anything else still
// throws a SyntaxError so the caller can ask again.
export function parseLenientJson(content: string): unknown {
  let text = content.replace(/^\s*```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start >= 0 && end > start) text = text.slice(start, end + 1);
  try {
    return JSON.parse(text);
  } catch {
    return JSON.parse(escapeControlCharsInStrings(text));
  }
}

function escapeControlCharsInStrings(text: string): string {
  const named: Record<string, string> = { "\n": "\\n", "\r": "\\r", "\t": "\\t" };
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString && ch === "\\") {
      out += ch + (text[i + 1] ?? "");
      i++;
      continue;
    }
    if (ch === '"') inString = !inString;
    if (inString && ch < " ") {
      out += named[ch] ?? `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`;
      continue;
    }
    out += ch;
  }
  return out;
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

  chat(systemPrompt: string, userMessage: string): Promise<string> {
    return this.chain.run((client) => client.chat(systemPrompt, userMessage));
  }
}

// test-only -- deterministic output, no network call, no real API key needed
export class FakeLlmClient implements LlmClient {
  calls: string[] = [];
  chatReply = "{}";

  async chat(_systemPrompt: string, userMessage: string): Promise<string> {
    this.calls.push(userMessage);
    return this.chatReply;
  }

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

  async chat(): Promise<string> {
    throw new Error("llm provider unreachable");
  }
}
