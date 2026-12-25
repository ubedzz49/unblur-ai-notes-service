import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_LLM_URL,
  DEFAULT_MAX_TOKENS,
  DEFAULT_MODEL,
  OpenAICompatibleLlmClient,
  llmConfigFromEnv,
  parseLenientJson,
} from "./client.js";

const config = {
  url: "https://example.test/v1/chat/completions",
  apiKey: "test-key",
  model: "@cf/openai/gpt-oss-20b",
  maxTokens: 4096,
};

function reply(content: string | null, finishReason = "stop"): Response {
  return new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: finishReason }] }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function client(fetchFn: ReturnType<typeof vi.fn>, overrides = {}) {
  return new OpenAICompatibleLlmClient({ ...config, ...overrides }, fetchFn as unknown as typeof fetch);
}

describe("llmConfigFromEnv", () => {
  it("defaults to OpenRouter and still accepts the old OPENROUTER_API_KEY", () => {
    expect(llmConfigFromEnv({ OPENROUTER_API_KEY: "k" })).toEqual({
      url: DEFAULT_LLM_URL,
      apiKey: "k",
      model: DEFAULT_MODEL,
      maxTokens: DEFAULT_MAX_TOKENS,
      reasoningEffort: undefined,
    });
  });

  it("uses the configured provider, preferring LLM_API_KEY", () => {
    expect(
      llmConfigFromEnv({
        LLM_API_URL: config.url,
        LLM_API_KEY: "new",
        OPENROUTER_API_KEY: "old",
        AI_NOTES_LLM_MODEL: config.model,
        AI_NOTES_LLM_MAX_TOKENS: "2048",
        AI_NOTES_LLM_REASONING_EFFORT: "low",
      }),
    ).toEqual({ url: config.url, apiKey: "new", model: config.model, maxTokens: 2048, reasoningEffort: "low" });
  });

  it("throws when no key is set", () => {
    expect(() => llmConfigFromEnv({})).toThrow("LLM_API_KEY is not set");
  });

  it.each(["0", "-5", "abc", "1.5"])("rejects a bad max token value %s", (value) => {
    expect(() => llmConfigFromEnv({ LLM_API_KEY: "k", AI_NOTES_LLM_MAX_TOKENS: value })).toThrow(
      "AI_NOTES_LLM_MAX_TOKENS",
    );
  });
});

describe("OpenAICompatibleLlmClient", () => {
  it("sends the model, token cap and transcript, and parses the JSON answer", async () => {
    const fetchFn = vi.fn().mockResolvedValue(reply('{"cleanedTranscript":"clean","notesText":"Summary:\\n- x"}'));
    const notes = await client(fetchFn).generateNotes("raw transcript");

    expect(notes).toEqual({ cleanedTranscript: "clean", notesText: "Summary:\n- x" });
    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe(config.url);
    expect(init.headers.Authorization).toBe("Bearer test-key");
    const body = JSON.parse(init.body);
    expect(body.model).toBe(config.model);
    expect(body.max_tokens).toBe(4096);
    expect(body.reasoning_effort).toBeUndefined();
    expect(body.messages[1]).toEqual({ role: "user", content: "raw transcript" });
  });

  it("sends reasoning_effort only when configured", async () => {
    const fetchFn = vi.fn().mockResolvedValue(reply('{"cleanedTranscript":"a","notesText":"b"}'));
    await client(fetchFn, { reasoningEffort: "low" }).generateNotes("t");
    expect(JSON.parse(fetchFn.mock.calls[0][1].body).reasoning_effort).toBe("low");
  });

  it("strips a code fence around the JSON", async () => {
    const fetchFn = vi.fn().mockResolvedValue(reply('```json\n{"cleanedTranscript":"a","notesText":"b"}\n```'));
    await expect(client(fetchFn).generateNotes("t")).resolves.toEqual({ cleanedTranscript: "a", notesText: "b" });
  });

  it("joins notes a smaller model returned as a list of sections", async () => {
    const fetchFn = vi.fn().mockResolvedValue(reply('{"cleanedTranscript":["l1","l2"],"notesText":["Summary: x","Key Points: y"]}'));
    await expect(client(fetchFn).generateNotes("t")).resolves.toEqual({
      cleanedTranscript: "l1\nl2",
      notesText: "Summary: x\n\nKey Points: y",
    });
  });

  it("explains an empty answer caused by the token limit", async () => {
    const fetchFn = vi.fn().mockResolvedValue(reply("", "length"));
    await expect(client(fetchFn).generateNotes("t")).rejects.toThrow("hit the token limit");
  });

  it("rejects JSON without notes", async () => {
    const fetchFn = vi.fn().mockResolvedValue(reply('{"cleanedTranscript":"only transcript"}'));
    await expect(client(fetchFn).generateNotes("t")).rejects.toThrow("missing cleanedTranscript or notesText");
  });

  it("keeps the raw transcript when the model leaves out the cleaned one", async () => {
    const fetchFn = vi.fn().mockResolvedValue(reply('{"notesText":"only notes"}'));
    await expect(client(fetchFn).generateNotes("raw words")).resolves.toEqual({ cleanedTranscript: "raw words", notesText: "only notes" });
  });

  it("renders notes a model returned as an object of sections", async () => {
    const fetchFn = vi.fn().mockResolvedValue(
      reply('{"cleanedTranscript":"t","notesText":{"Summary":"Dot products","Key Points":["zero means perpendicular","cos 90 is 0"]}}'),
    );
    await expect(client(fetchFn).generateNotes("t")).resolves.toEqual({
      cleanedTranscript: "t",
      notesText: "Summary:\nDot products\n\nKey Points:\n- zero means perpendicular\n- cos 90 is 0",
    });
  });

  it("asks three times, then rejects an answer that is not JSON at all", async () => {
    const fetchFn = vi.fn().mockImplementation(async () => reply("Here are your notes: ..."));
    await expect(client(fetchFn).generateNotes("t")).rejects.toThrow(SyntaxError);
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  it("asks again when an answer is broken JSON and uses the next good one", async () => {
    const answers = ['{"notesText": "a" "b"}', JSON.stringify({ cleanedTranscript: "c", notesText: "n" })];
    const fetchFn = vi.fn().mockImplementation(async () => reply(answers.shift() ?? null));
    await expect(client(fetchFn).generateNotes("t")).resolves.toEqual({ cleanedTranscript: "c", notesText: "n" });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("does not retry a provider error", async () => {
    const fetchFn = vi.fn().mockImplementation(async () => new Response("down", { status: 500 }));
    await expect(client(fetchFn).generateNotes("t")).rejects.toThrow("500");
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("surfaces the provider's status on a failed call", async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response("quota exceeded", { status: 429 }));
    await expect(client(fetchFn).generateNotes("t")).rejects.toThrow("429");
  });
});

describe("parseLenientJson", () => {
  it("escapes real line breaks and tabs inside strings", () => {
    expect(parseLenientJson('{"notesText": "Summary:\n- one\tdone", "x": "a\\"b"}')).toEqual({
      notesText: "Summary:\n- one\tdone",
      x: 'a"b',
    });
  });

  it("keeps line breaks between properties as they are", () => {
    expect(parseLenientJson('{\n  "a": "1",\n  "b": "2"\n}')).toEqual({ a: "1", b: "2" });
  });

  it("drops text and fences around the object", () => {
    expect(parseLenientJson('Sure! ```json\n{"a": 1}\n``` Hope this helps')).toEqual({ a: 1 });
  });

  it("still throws on JSON it cannot repair", () => {
    expect(() => parseLenientJson('{"a": "1" "b": 2}')).toThrow(SyntaxError);
  });
});
