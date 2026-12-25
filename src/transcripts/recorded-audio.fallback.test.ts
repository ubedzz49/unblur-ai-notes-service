import { describe, expect, it } from "vitest";
import { OpenAICompatibleWhisper } from "./recorded-audio.js";

describe("OpenAICompatibleWhisper", () => {
  it("posts the audio as a multipart file and reads verbose_json segments", async () => {
    let sent: FormData | null = null;
    const fetchFn = (async (_url: string, init: RequestInit) => {
      sent = init.body as FormData;
      return new Response(JSON.stringify({ segments: [{ start: 1.5, text: " Hello " }, { start: 3, text: "  " }, { start: 4, text: "there" }] }));
    }) as unknown as typeof fetch;

    const segments = await new OpenAICompatibleWhisper("http://whisper/v1/audio/transcriptions", fetchFn).transcribe(new Uint8Array([1, 2, 3]));

    expect(segments).toEqual([{ start: 1.5, text: "Hello" }, { start: 4, text: "there" }]);
    expect(sent!.get("response_format")).toBe("verbose_json");
    expect(sent!.get("file")).toBeInstanceOf(Blob);
  });

  it("falls back to the plain text when there are no segments", async () => {
    const fetchFn = (async () => new Response(JSON.stringify({ text: " all of it " }))) as unknown as typeof fetch;
    expect(await new OpenAICompatibleWhisper("http://w", fetchFn).transcribe(new Uint8Array([1]))).toEqual([{ start: 0, text: "all of it" }]);
  });

  it("throws on an error status so the caller can try the next provider", async () => {
    const fetchFn = (async () => new Response("busy", { status: 503 })) as unknown as typeof fetch;
    await expect(new OpenAICompatibleWhisper("http://w", fetchFn).transcribe(new Uint8Array([1]))).rejects.toThrow("503");
  });
});
