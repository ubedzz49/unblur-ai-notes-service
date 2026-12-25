import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { DeleteObjectCommand, GetObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { TranscriptProvider, TranscriptSummary } from "./provider.js";
import { Fallback } from "../fallback/with-fallback.js";

// Transcripts for self-hosted LiveKit calls. LiveKit's Egress service records each person's
// audio to its own file in the recordings bucket (see meeting-service's recordingPath):
//   recordings/<room>/<start ms>-<user id>-<track sid>.ogg
// Each file is transcribed on its own, so every line can say who spoke it, and the lines are
// then merged in time order into one transcript.

export interface StoredAudio {
  key: string;
  // when the recording started, from the file name
  startedAtMs: number;
  userId: string;
}

export interface AudioStore {
  list(prefix: string): Promise<string[]>;
  read(key: string): Promise<Uint8Array>;
}

// an AudioStore that can also save and delete files (answer clips are written next to the recordings)
export interface WritableAudioStore extends AudioStore {
  write(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
  remove(key: string): Promise<void>;
}

export interface SpeechSegment {
  // seconds from the start of the audio passed in
  start: number;
  text: string;
}

export interface SpeechToText {
  transcribe(audio: Uint8Array): Promise<SpeechSegment[]>;
}

export type NameLookup = (userIds: string[]) => Promise<Map<string, string>>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FILE_NAME = /^(\d+)-(.+)-(TR_[A-Za-z0-9]+)\.ogg$/;

export function parseRecordingKey(key: string): StoredAudio | null {
  const match = FILE_NAME.exec(path.posix.basename(key));
  if (!match) return null;
  return { key, startedAtMs: Number(match[1]), userId: match[2] };
}

// [mm:ss] from the earliest recording's start, or [h:mm:ss] past an hour
export function formatOffset(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mmss = `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return h > 0 ? `${h}:${mmss}` : mmss;
}

export class RecordedAudioTranscriptProvider implements TranscriptProvider {
  constructor(
    private readonly store: AudioStore,
    private readonly speechToText: SpeechToText,
    private readonly names: NameLookup,
  ) {}

  async recordings(roomName: string): Promise<StoredAudio[]> {
    return this.recordingsUnder(`recordings/${roomName}/`);
  }

  // recordings kept under another prefix keep their file names, so they parse the same way
  async recordingsUnder(prefix: string): Promise<StoredAudio[]> {
    const keys = await this.store.list(prefix);
    return keys.map(parseRecordingKey).filter((r): r is StoredAudio => r !== null);
  }

  async listTranscripts(roomName: string): Promise<TranscriptSummary[]> {
    // one transcript per room, built from all of its recordings; the room name is its id
    return (await this.recordings(roomName)).length > 0 ? [{ transcriptId: roomName, status: "finished" }] : [];
  }

  async getTranscriptText(roomName: string): Promise<string> {
    const recordings = await this.recordings(roomName);
    if (recordings.length === 0) throw new Error(`no recordings for room ${roomName}`);
    return this.transcriptOf(recordings);
  }

  async transcriptOf(recordings: StoredAudio[]): Promise<string> {
    // guests (an anonymous link) have no account to look up
    const accountIds = [...new Set(recordings.map((r) => r.userId))].filter((id) => UUID.test(id));
    const names = accountIds.length > 0 ? await this.names(accountIds) : new Map<string, string>();
    const sessionStartMs = Math.min(...recordings.map((r) => r.startedAtMs));

    const lines: { at: number; line: string }[] = [];
    for (const recording of recordings) {
      const speaker = names.get(recording.userId) ?? "Participant";
      const segments = await this.speechToText.transcribe(await this.store.read(recording.key));
      for (const segment of segments) {
        const text = segment.text.trim();
        if (!text) continue;
        const at = (recording.startedAtMs - sessionStartMs) / 1000 + segment.start;
        lines.push({ at, line: `[${formatOffset(at)}] ${speaker}: ${text}` });
      }
    }
    lines.sort((a, b) => a.at - b.at);
    return lines.map((l) => l.line).join("\n");
  }
}

export interface S3AudioStoreConfig {
  bucket: string;
  endpoint?: string;
}

export class S3AudioStore implements WritableAudioStore {
  private readonly client: S3Client;

  constructor(private readonly config: S3AudioStoreConfig) {
    this.client = new S3Client({
      region: process.env.AWS_REGION ?? "us-east-1",
      ...(config.endpoint ? { endpoint: config.endpoint, forcePathStyle: true } : {}),
    });
  }

  async list(prefix: string): Promise<string[]> {
    const keys: string[] = [];
    let token: string | undefined;
    do {
      const page = await this.client.send(
        new ListObjectsV2Command({ Bucket: this.config.bucket, Prefix: prefix, ContinuationToken: token }),
      );
      for (const item of page.Contents ?? []) if (item.Key) keys.push(item.Key);
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    return keys;
  }

  async write(key: string, bytes: Uint8Array, contentType: string): Promise<void> {
    await this.client.send(new PutObjectCommand({ Bucket: this.config.bucket, Key: key, Body: bytes, ContentType: contentType }));
  }

  async remove(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.config.bucket, Key: key }));
  }

  async read(key: string): Promise<Uint8Array> {
    const res = await this.client.send(new GetObjectCommand({ Bucket: this.config.bucket, Key: key }));
    if (!res.Body) throw new Error(`recording ${key} has no body`);
    return await res.Body.transformToByteArray();
  }
}

const run = promisify(execFile);

// Whisper is sent one piece of audio at a time; anything longer than this is split first, so a
// long session never exceeds the request size the API accepts
const CHUNK_SECONDS = 600;
const SPLIT_ABOVE_BYTES = 4 * 1024 * 1024;

export interface WhisperConfig {
  accountId: string;
  apiToken: string;
  model: string;
}

export function whisperConfigFromEnv(env: NodeJS.ProcessEnv = process.env): WhisperConfig {
  const accountId = env.CLOUDFLARE_ACCOUNT_ID;
  const apiToken = env.WHISPER_API_TOKEN;
  if (!accountId || !apiToken) throw new Error("CLOUDFLARE_ACCOUNT_ID and WHISPER_API_TOKEN must be set");
  return { accountId, apiToken, model: env.WHISPER_MODEL || "@cf/openai/whisper-large-v3-turbo" };
}

// Cloudflare Workers AI's hosted Whisper: free within the account's daily allowance
export class CloudflareWhisper implements SpeechToText {
  constructor(
    private readonly config: WhisperConfig = whisperConfigFromEnv(),
    private readonly fetchFn: typeof fetch = fetch,
    private readonly split: (audio: Uint8Array) => Promise<Uint8Array[]> = splitAudio,
  ) {}

  async transcribe(audio: Uint8Array): Promise<SpeechSegment[]> {
    const chunks = audio.byteLength > SPLIT_ABOVE_BYTES ? await this.split(audio) : [audio];
    const segments: SpeechSegment[] = [];
    for (const [i, chunk] of chunks.entries()) {
      for (const s of await this.transcribeChunk(chunk)) segments.push({ start: s.start + i * CHUNK_SECONDS, text: s.text });
    }
    return segments;
  }

  private async transcribeChunk(audio: Uint8Array): Promise<SpeechSegment[]> {
    const url = `https://api.cloudflare.com/client/v4/accounts/${this.config.accountId}/ai/run/${this.config.model}`;
    const res = await this.fetchFn(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.config.apiToken}`, "Content-Type": "application/json" },
      // vad_filter drops the long silences of a muted mic, where Whisper otherwise invents words
      body: JSON.stringify({ audio: Buffer.from(audio).toString("base64"), vad_filter: true }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`whisper transcription failed: ${res.status} ${body.slice(0, 300)}`);
    }
    const json = (await res.json()) as {
      result?: { text?: string; segments?: { start?: number; text?: string }[] };
    };
    const result = json.result ?? {};
    if (result.segments?.length) {
      return result.segments.map((s) => ({ start: Number(s.start ?? 0), text: String(s.text ?? "") }));
    }
    return result.text ? [{ start: 0, text: result.text }] : [];
  }
}

// Any server with the OpenAI-style POST /audio/transcriptions (multipart "file"), such as
// whisper.cpp's whisper-server run with --inference-path /v1/audio/transcriptions --convert.
// Used as the fallback when Cloudflare's daily allowance runs out.
export class OpenAICompatibleWhisper implements SpeechToText {
  constructor(
    private readonly url: string,
    private readonly fetchFn: typeof fetch = fetch,
    private readonly split: (audio: Uint8Array) => Promise<Uint8Array[]> = splitAudio,
  ) {}

  async transcribe(audio: Uint8Array): Promise<SpeechSegment[]> {
    const chunks = audio.byteLength > SPLIT_ABOVE_BYTES ? await this.split(audio) : [audio];
    const segments: SpeechSegment[] = [];
    for (const [i, chunk] of chunks.entries()) {
      for (const s of await this.transcribeChunk(chunk)) segments.push({ start: s.start + i * CHUNK_SECONDS, text: s.text });
    }
    return segments;
  }

  private async transcribeChunk(audio: Uint8Array): Promise<SpeechSegment[]> {
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(audio)], { type: "audio/ogg" }), "audio.ogg");
    form.append("response_format", "verbose_json");
    const res = await this.fetchFn(this.url, { method: "POST", body: form });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`whisper fallback failed: ${res.status} ${body.slice(0, 300)}`);
    }
    const json = (await res.json()) as { text?: string; segments?: { start?: number; text?: string }[] };
    if (json.segments?.length) {
      return json.segments
        .map((s) => ({ start: Number(s.start ?? 0), text: String(s.text ?? "").trim() }))
        .filter((s) => s.text.length > 0);
    }
    return json.text?.trim() ? [{ start: 0, text: json.text.trim() }] : [];
  }
}

export class FallbackSpeechToText implements SpeechToText {
  constructor(private readonly chain: Fallback<SpeechToText>) {}

  transcribe(audio: Uint8Array): Promise<SpeechSegment[]> {
    return this.chain.run((stt) => stt.transcribe(audio));
  }
}

// cuts an Ogg file into CHUNK_SECONDS pieces without re-encoding, using ffmpeg
async function splitAudio(audio: Uint8Array): Promise<Uint8Array[]> {
  const dir = await mkdtemp(path.join(tmpdir(), "ai-notes-"));
  try {
    const input = path.join(dir, "in.ogg");
    await writeFile(input, audio);
    await run("ffmpeg", [
      "-loglevel", "error", "-i", input, "-f", "segment", "-segment_time", String(CHUNK_SECONDS),
      "-c", "copy", path.join(dir, "part-%03d.ogg"),
    ]);
    const parts = (await readdir(dir)).filter((f) => f.startsWith("part-")).sort();
    return await Promise.all(parts.map((f) => readFile(path.join(dir, f))));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
