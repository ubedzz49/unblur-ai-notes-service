import { DeliveriesRepository } from "../deliveries/repository.js";
import { NotificationClient } from "../notifications/client.js";
import path from "node:path";
import { RecordedAudioTranscriptProvider, WritableAudioStore } from "../transcripts/recorded-audio.js";
import { logger } from "../logger.js";
import { ClipRepository } from "./repository.js";
import { ClipSearch, Doubts } from "./peers.js";
import { SegmentPicker, lineTimes } from "./segment.js";
import { ClipCutter, Track } from "./cutter.js";
import { BoardRepository } from "../boards/repository.js";
import { buildBoardTimeline } from "../boards/timeline.js";

// The recordings sweep deletes a session's audio 15 minutes after it ends. A clip can take longer
// than that to make (the queue runs one at a time), so sharing first copies the recordings to a
// held prefix the sweep never looks at, and the copy is deleted once the clip is made or fails.
export const heldPrefix = (bookingId: string) => `clip-sources/${bookingId}/`;

// A session's audio: its transcript (with [mm:ss] Name: lines) and each speaker's track.
export interface SessionAudio {
  // copies the room's recordings into the held prefix; returns how many recordings are held
  hold(roomName: string, bookingId: string): Promise<number>;
  transcript(bookingId: string): Promise<string>;
  tracks(bookingId: string): Promise<Track[]>;
  // wall-clock time (ms) of the session's time zero, the start of its first recording; null if none
  startedAtMs(bookingId: string): Promise<number | null>;
  release(bookingId: string): Promise<void>;
}

export class RecordedSessionAudio implements SessionAudio {
  constructor(
    private readonly provider: RecordedAudioTranscriptProvider,
    private readonly store: WritableAudioStore,
  ) {}

  async hold(roomName: string, bookingId: string): Promise<number> {
    const prefix = heldPrefix(bookingId);
    const held = new Set((await this.store.list(prefix)).map((key) => path.posix.basename(key)));
    for (const recording of await this.provider.recordings(roomName)) {
      const name = path.posix.basename(recording.key);
      if (held.has(name)) continue;
      await this.store.write(prefix + name, await this.store.read(recording.key), "audio/ogg");
      held.add(name);
    }
    return held.size;
  }

  async transcript(bookingId: string) {
    return this.provider.transcriptOf(await this.provider.recordingsUnder(heldPrefix(bookingId)));
  }

  async tracks(bookingId: string): Promise<Track[]> {
    const recordings = await this.provider.recordingsUnder(heldPrefix(bookingId));
    if (recordings.length === 0) return [];
    const start = Math.min(...recordings.map((r) => r.startedAtMs));
    return Promise.all(
      recordings.map(async (r) => ({ audio: await this.store.read(r.key), offsetSeconds: (r.startedAtMs - start) / 1000 })),
    );
  }

  async startedAtMs(bookingId: string): Promise<number | null> {
    const recordings = await this.provider.recordingsUnder(heldPrefix(bookingId));
    return recordings.length === 0 ? null : Math.min(...recordings.map((r) => r.startedAtMs));
  }

  async release(bookingId: string): Promise<void> {
    for (const key of await this.store.list(heldPrefix(bookingId))) await this.store.remove(key);
  }
}

export interface ClipMakerDeps {
  clips: ClipRepository;
  deliveries: DeliveriesRepository;
  doubts: Doubts;
  audio: SessionAudio;
  picker: SegmentPicker;
  cutter: ClipCutter;
  store: Pick<WritableAudioStore, "write">;
  search: ClipSearch;
  notifications: NotificationClient;
  // the call's whiteboard log; without it clips are audio only
  boards?: Pick<BoardRepository, "eventsForRoom">;
}

export class ClipNotReadyError extends Error {}

// Turns one consented session into a published clip. Runs as a queued job; a recording that
// isn't in the bucket yet throws ClipNotReadyError so the queue tries again later, and any other
// failure marks the clip failed with the reason.
export class ClipMaker {
  constructor(private readonly deps: ClipMakerDeps) {}

  async make(clipId: string, finalAttempt: boolean): Promise<void> {
    const { clips } = this.deps;
    const clip = await clips.getById(clipId);
    if (!clip || clip.status !== "processing") return;
    try {
      if (!clip.providerRoomId) throw new Error("the session has no recording room");
      const doubt = await this.deps.doubts.get(clip.doubtId);
      if (!doubt) throw new Error("the doubt no longer exists");

      // the recording lands a little after the room closes, so each try holds whatever is there now
      if ((await this.deps.audio.hold(clip.providerRoomId, clip.bookingId)) === 0) {
        if (!finalAttempt) throw new ClipNotReadyError("recording not in the bucket yet");
        throw new Error("the session has no recording");
      }
      const tracks = await this.deps.audio.tracks(clip.bookingId);

      // the notes already transcribed this session; reuse that rather than transcribing again
      let transcript = await this.deps.deliveries.findTranscript("booking", clip.bookingId);
      if (!transcript || lineTimes(transcript).length === 0) transcript = await this.deps.audio.transcript(clip.bookingId);

      const segment = await this.deps.picker.pick(doubt, transcript);
      const audio = await this.deps.cutter.cut(tracks, segment.startSeconds, segment.endSeconds);
      const storageKey = `clips/${clip.id}.ogg`;
      await this.deps.store.write(storageKey, audio, "audio/ogg");
      const boardStorageKey = await this.saveBoard(clip.id, clip.bookingId, clip.providerRoomId, segment.startSeconds, segment.endSeconds);
      await this.deps.search.index(clip.id, `${segment.title}\n${segment.summary}\n${doubt.title}\n${doubt.description ?? ""}`, clip.expertiseLevelIds);
      await clips.markPublished(clip.id, { ...segment, storageKey, boardStorageKey });
      logger.info({ clipId, seconds: segment.endSeconds - segment.startSeconds, board: !!boardStorageKey }, "answer clip published");

      await Promise.allSettled(
        [clip.helperUserId, clip.learnerUserId].map((userId) =>
          this.deps.notifications.sendClipNotice({
            userId,
            referenceId: clip.id,
            title: "Your session is now an answer clip",
            body: `"${segment.title}" can now help others with the same doubt.`,
          }),
        ),
      );
    } catch (err) {
      if (err instanceof ClipNotReadyError) throw err;
      logger.warn({ clipId, err: String(err).slice(0, 300) }, "answer clip failed");
      await clips.markFailed(clip.id, String((err as Error).message ?? err));
    }
    // published or failed, the held copy has done its job; a failed release is retried by nothing,
    // so log it loudly rather than lose track of audio that should be gone
    await this.deps.audio.release(clip.bookingId).catch((err) => {
      logger.error({ clipId, err: String(err).slice(0, 300) }, "could not delete a clip's held recording");
    });
  }

  // The whiteboard part of the clip, stored next to its audio. A board that can't be built never
  // costs the clip: it is published audio only.
  private async saveBoard(clipId: string, bookingId: string, roomName: string, startSeconds: number, endSeconds: number): Promise<string | null> {
    if (!this.deps.boards) return null;
    try {
      const events = await this.deps.boards.eventsForRoom(roomName);
      if (events.length === 0) return null;
      const sessionStartMs = await this.deps.audio.startedAtMs(bookingId);
      if (sessionStartMs === null) return null;
      const timeline = buildBoardTimeline(events, sessionStartMs, startSeconds, endSeconds);
      if (!timeline) return null;
      const key = `clips/${clipId}.board.json`;
      await this.deps.store.write(key, new TextEncoder().encode(JSON.stringify(timeline)), "application/json");
      return key;
    } catch (err) {
      logger.warn({ clipId, err: String(err).slice(0, 300) }, "answer clip board replay failed, publishing audio only");
      return null;
    }
  }
}
