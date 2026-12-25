import { DeliveriesRepository } from "../deliveries/repository.js";
import { NotificationClient } from "../notifications/client.js";
import { AudioStore, RecordedAudioTranscriptProvider, WritableAudioStore } from "../transcripts/recorded-audio.js";
import { logger } from "../logger.js";
import { ClipRepository } from "./repository.js";
import { ClipSearch, Doubts } from "./peers.js";
import { SegmentPicker, lineTimes } from "./segment.js";
import { ClipCutter, Track } from "./cutter.js";

// A session's audio: its transcript (with [mm:ss] Name: lines) and each speaker's track.
export interface SessionAudio {
  transcript(roomName: string): Promise<string>;
  tracks(roomName: string): Promise<Track[]>;
}

export class RecordedSessionAudio implements SessionAudio {
  constructor(
    private readonly provider: RecordedAudioTranscriptProvider,
    private readonly store: AudioStore,
  ) {}

  transcript(roomName: string) {
    return this.provider.getTranscriptText(roomName);
  }

  async tracks(roomName: string): Promise<Track[]> {
    const recordings = await this.provider.recordings(roomName);
    if (recordings.length === 0) return [];
    const start = Math.min(...recordings.map((r) => r.startedAtMs));
    return Promise.all(
      recordings.map(async (r) => ({ audio: await this.store.read(r.key), offsetSeconds: (r.startedAtMs - start) / 1000 })),
    );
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

      const tracks = await this.deps.audio.tracks(clip.providerRoomId);
      if (tracks.length === 0) {
        if (!finalAttempt) throw new ClipNotReadyError("recording not in the bucket yet");
        throw new Error("the session has no recording");
      }

      // the notes already transcribed this session; reuse that rather than transcribing again
      let transcript = await this.deps.deliveries.findTranscript("booking", clip.bookingId);
      if (!transcript || lineTimes(transcript).length === 0) transcript = await this.deps.audio.transcript(clip.providerRoomId);

      const segment = await this.deps.picker.pick(doubt, transcript);
      const audio = await this.deps.cutter.cut(tracks, segment.startSeconds, segment.endSeconds);
      const storageKey = `clips/${clip.id}.ogg`;
      await this.deps.store.write(storageKey, audio, "audio/ogg");
      await this.deps.search.index(clip.id, `${segment.title}\n${segment.summary}\n${doubt.title}\n${doubt.description ?? ""}`, clip.expertiseLevelIds);
      await clips.markPublished(clip.id, { ...segment, storageKey });
      logger.info({ clipId, seconds: segment.endSeconds - segment.startSeconds }, "answer clip published");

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
  }
}
