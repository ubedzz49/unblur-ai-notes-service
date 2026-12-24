import { describe, expect, it, vi } from "vitest";
import {
  AudioStore,
  CloudflareWhisper,
  RecordedAudioTranscriptProvider,
  SpeechToText,
  formatOffset,
  parseRecordingKey,
} from "./recorded-audio.js";

const ROOM = "resolution-room-1";
const ASHA = "7d66cf34-0000-4000-8000-000000000001";
const RAVI = "a479a375-0000-4000-8000-000000000002";

function store(files: Record<string, string>): AudioStore {
  return {
    list: async (prefix) => Object.keys(files).filter((k) => k.startsWith(prefix)),
    read: async (key) => new TextEncoder().encode(files[key]),
  };
}

// the "audio" in these tests is the text itself, split into "<seconds>|<words>" lines
const fakeSpeech: SpeechToText = {
  transcribe: async (audio) =>
    new TextDecoder()
      .decode(audio)
      .split("\n")
      .map((line) => line.split("|"))
      .map(([start, text]) => ({ start: Number(start), text })),
};

const names = async () =>
  new Map([
    [ASHA, "Asha"],
    [RAVI, "Ravi"],
  ]);

describe("parseRecordingKey", () => {
  it("reads the start time and user id out of an Egress file name", () => {
    expect(parseRecordingKey(`recordings/${ROOM}/1700000000000-${ASHA}-TR_AMabc123.ogg`)).toEqual({
      key: `recordings/${ROOM}/1700000000000-${ASHA}-TR_AMabc123.ogg`,
      startedAtMs: 1700000000000,
      userId: ASHA,
    });
  });

  it("ignores anything else in the folder", () => {
    expect(parseRecordingKey(`recordings/${ROOM}/manifest.json`)).toBeNull();
  });
});

describe("formatOffset", () => {
  it("shows minutes and seconds, and hours only when needed", () => {
    expect(formatOffset(5.7)).toBe("00:05");
    expect(formatOffset(754)).toBe("12:34");
    expect(formatOffset(3725)).toBe("1:02:05");
  });
});

describe("RecordedAudioTranscriptProvider", () => {
  it("has no transcript until the room has a recording", async () => {
    const provider = new RecordedAudioTranscriptProvider(store({}), fakeSpeech, names);
    expect(await provider.listTranscripts(ROOM)).toEqual([]);
  });

  it("merges each person's recording into one time-ordered transcript with their names", async () => {
    const files = {
      [`recordings/${ROOM}/1000000-${ASHA}-TR_A1.ogg`]: "0|Why does entropy increase?\n20|Got it, thanks.",
      // Ravi joined 4 s after Asha, so his offsets move by 4 s
      [`recordings/${ROOM}/1004000-${RAVI}-TR_R1.ogg`]: "6|Because there are more disordered states.",
      [`recordings/other-room/1000000-${RAVI}-TR_R9.ogg`]: "0|not this room",
    };
    const provider = new RecordedAudioTranscriptProvider(store(files), fakeSpeech, names);

    expect(await provider.listTranscripts(ROOM)).toEqual([{ transcriptId: ROOM, status: "finished" }]);
    expect(await provider.getTranscriptText(ROOM)).toBe(
      [
        "[00:00] Asha: Why does entropy increase?",
        "[00:10] Ravi: Because there are more disordered states.",
        "[00:20] Asha: Got it, thanks.",
      ].join("\n"),
    );
  });

  it("labels a speaker it can't name as Participant and skips empty segments", async () => {
    const files = { [`recordings/${ROOM}/1000-unknown-user-TR_X.ogg`]: "0|Hello\n3|   " };
    const provider = new RecordedAudioTranscriptProvider(store(files), fakeSpeech, async () => new Map());
    expect(await provider.getTranscriptText(ROOM)).toBe("[00:00] Participant: Hello");
  });

  it("only looks up names for real accounts, not anonymous guests", async () => {
    const files = {
      [`recordings/${ROOM}/1000-guest-476c96c3-TR_G.ogg`]: "0|Hi",
      [`recordings/${ROOM}/2000-${RAVI}-TR_R.ogg`]: "0|Hello",
    };
    const lookup = vi.fn(names);
    const provider = new RecordedAudioTranscriptProvider(store(files), fakeSpeech, lookup);
    expect(await provider.getTranscriptText(ROOM)).toBe("[00:00] Participant: Hi\n[00:01] Ravi: Hello");
    expect(lookup).toHaveBeenCalledWith([RAVI]);
  });
});

describe("CloudflareWhisper", () => {
  const config = { accountId: "acct", apiToken: "token", model: "@cf/openai/whisper-large-v3-turbo" };

  it("posts base64 audio with the silence filter on and returns timed segments", async () => {
    const fetchFn = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ result: { text: "hi there", segments: [{ start: 1.5, text: "hi there" }] } })),
    );
    const whisper = new CloudflareWhisper(config, fetchFn as unknown as typeof fetch);

    expect(await whisper.transcribe(new Uint8Array([1, 2, 3]))).toEqual([{ start: 1.5, text: "hi there" }]);
    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe("https://api.cloudflare.com/client/v4/accounts/acct/ai/run/@cf/openai/whisper-large-v3-turbo");
    expect(JSON.parse(init.body)).toEqual({ audio: "AQID", vad_filter: true });
    expect(init.headers.Authorization).toBe("Bearer token");
  });

  it("splits a large file and offsets each piece by its position", async () => {
    const fetchFn = vi
      .fn()
      .mockImplementation(async () => new Response(JSON.stringify({ result: { segments: [{ start: 2, text: "x" }] } })));
    const split = vi.fn().mockResolvedValue([new Uint8Array([1]), new Uint8Array([2])]);
    const whisper = new CloudflareWhisper(config, fetchFn as unknown as typeof fetch, split);

    const segments = await whisper.transcribe(new Uint8Array(5 * 1024 * 1024));
    expect(split).toHaveBeenCalledOnce();
    expect(segments).toEqual([
      { start: 2, text: "x" },
      { start: 602, text: "x" },
    ]);
  });

  it("throws on an API error so the delivery is marked failed", async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response("daily limit reached", { status: 429 }));
    const whisper = new CloudflareWhisper(config, fetchFn as unknown as typeof fetch);
    await expect(whisper.transcribe(new Uint8Array([1]))).rejects.toThrow("429");
  });
});
