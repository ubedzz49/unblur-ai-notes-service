import { LlmClient, parseLenientJson } from "../llm/client.js";

export const MIN_CLIP_SECONDS = 30;
export const MAX_CLIP_SECONDS = 180;

export interface Segment {
  startSeconds: number;
  endSeconds: number;
  title: string;
  summary: string;
}

const PROMPT = `You pick the moment a doubt gets answered in a recorded 1:1 tutoring session on Unblur.
You get the learner's doubt and the session transcript, one line per remark, each starting with [mm:ss] and the speaker's name.
Choose the single continuous part where the doubt is actually explained, between ${MIN_CLIP_SECONDS} and ${MAX_CLIP_SECONDS} seconds long.
Respond with only a JSON object with these keys:
"start": the [mm:ss] time of the first line of that part, as "mm:ss"
"end": the time the part ends, as "mm:ss" (the time of the line after it, or the last line plus a few seconds)
"title": a short title for the explanation, at most 70 characters, no names
"summary": two plain sentences on what is explained, no names
Use only what is in the transcript.`;

// "[01:05]" -> 65, "1:02:03" -> 3723
export function parseClock(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string") return null;
  const parts = value.replace(/[[\]\s]/g, "").split(":").map(Number);
  if (parts.length < 2 || parts.length > 3 || parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
  return parts.reduce((total, n) => total * 60 + n, 0);
}

// seconds of each transcript line, to keep a chosen window inside the session
export function lineTimes(transcript: string): number[] {
  return [...transcript.matchAll(/^\[(\d+(?::\d+){1,2})\]/gm)].map((m) => parseClock(m[1])!).filter((n) => n !== null);
}

// Keeps the window inside the session and between the length limits, so a sloppy answer from a
// small model still produces a usable clip instead of failing.
export function clampWindow(start: number, end: number, sessionEnd: number): { start: number; end: number } {
  let s = Math.max(0, Math.min(start, sessionEnd));
  let e = Math.max(s, Math.min(end, sessionEnd));
  if (e - s > MAX_CLIP_SECONDS) e = s + MAX_CLIP_SECONDS;
  if (e - s < MIN_CLIP_SECONDS) {
    e = Math.min(sessionEnd, s + MIN_CLIP_SECONDS);
    s = Math.max(0, e - MIN_CLIP_SECONDS);
  }
  return { start: s, end: e };
}

export class SegmentPicker {
  constructor(private readonly llm: LlmClient) {}

  async pick(doubt: { title: string; description: string | null }, transcript: string): Promise<Segment> {
    const times = lineTimes(transcript);
    if (times.length === 0) throw new Error("transcript has no timed lines");
    // the last remark plus a little, since a line's time is when it starts
    const sessionEnd = Math.max(...times) + 15;
    const question = `Doubt: ${doubt.title}${doubt.description ? `\nDetails: ${doubt.description}` : ""}\n\nTranscript:\n${transcript}`;

    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const reply = parseLenientJson(await this.llm.chat(PROMPT, question)) as Record<string, unknown>;
        const start = parseClock(reply.start);
        const end = parseClock(reply.end);
        const title = typeof reply.title === "string" ? reply.title.trim().slice(0, 90) : "";
        const summary = typeof reply.summary === "string" ? reply.summary.trim().slice(0, 400) : "";
        if (start === null || end === null || !title || !summary) throw new Error("segment reply is missing fields");
        const window = clampWindow(start, end, sessionEnd);
        return { startSeconds: window.start, endSeconds: window.end, title, summary };
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError;
  }
}
