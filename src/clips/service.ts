import { AudioStore } from "../transcripts/recorded-audio.js";
import { UserClient } from "../users/client.js";
import { Clip, ClipRepository } from "./repository.js";
import { ClipPayments, ClipSearch, Doubts, Sessions } from "./peers.js";
import type { SessionAudio } from "./maker.js";

export class ClipError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

export interface ClipView {
  id: string;
  title: string | null;
  summary: string | null;
  status: string;
  durationSeconds: number | null;
  priceCents: number;
  helperName: string | null;
  // the caller's part in the session the clip came from, if any
  role: "helper" | "learner" | null;
  unlocked: boolean;
  // the clip replays the session's whiteboard alongside the audio
  hasBoard: boolean;
  unlockCount?: number;
  failureReason?: string | null;
  createdAt: string;
}

export interface ClipServiceDeps {
  clips: ClipRepository;
  sessions: Sessions;
  doubts: Doubts;
  users: UserClient;
  search: ClipSearch;
  payments: ClipPayments;
  store: Pick<AudioStore, "read">;
  audio: Pick<SessionAudio, "hold">;
  enqueue: (clipId: string) => Promise<void>;
  // how long recordings are kept after a session ends (the recording service's retention)
  recordingRetentionMins?: number;
  now?: () => number;
}


const roleOf = (clip: Clip, userId: string) =>
  clip.helperUserId === userId ? "helper" : clip.learnerUserId === userId ? "learner" : null;

// The rules for answer clips: both sides consent, no under-13 learner shares, only published
// clips are found, and the audio plays only for the two people in the session and for buyers.
export class ClipService {
  constructor(private readonly deps: ClipServiceDeps) {}

  async share(callerId: string, bookingId: string): Promise<ClipView> {
    const session = await this.deps.sessions.get(bookingId);
    if (!session || (session.posterUserId !== callerId && session.resolverUserId !== callerId)) throw new ClipError(404, "session not found");
    if (session.posterUserId !== callerId) throw new ClipError(403, "only the learner who asked the doubt can share the session");
    if (session.status !== "completed") throw new ClipError(409, "a session can be shared once it is completed");

    const profiles = new Map((await this.deps.users.getProfiles([session.posterUserId, session.resolverUserId])).map((p) => [p.id, p]));
    if (profiles.get(session.posterUserId)?.ageGroup === "under13") throw new ClipError(403, "answer clips are not available for under-13s");
    if (!profiles.get(session.resolverUserId)?.answerClipsEnabled) {
      throw new ClipError(409, "your helper has not allowed answer clips from their sessions", "helper_not_sharing");
    }
    const doubt = await this.deps.doubts.get(session.doubtId);
    if (!doubt) throw new ClipError(404, "the doubt for this session no longer exists");

    const { clip, created } = await this.deps.clips.createForBooking({
      bookingId,
      doubtId: session.doubtId,
      learnerUserId: session.posterUserId,
      helperUserId: session.resolverUserId,
      providerRoomId: session.providerRoomId,
      expertiseLevelIds: doubt.expertiseLevelIds,
    });
    if (!created && clip.status === "withdrawn") throw new ClipError(409, "this session's clip was withdrawn");
    if (created || clip.status === "failed") {
      // hold the recording now, before the retention sweep can delete it while the clip waits in the queue
      const held = session.providerRoomId ? await this.deps.audio.hold(session.providerRoomId, bookingId) : 0;
      if (held === 0 && this.recordingGone(session.completedAt)) {
        // built inline so the web's string extractor finds it and it gets translated
        const gone = new ClipError(
          409,
          `this session's recording has already been deleted. A session can be shared as a clip within ${this.retentionMins()} minutes of ending`,
          "recording_deleted",
        );
        await this.deps.clips.markFailed(clip.id, gone.message);
        throw gone;
      }
      await this.deps.clips.markProcessing(clip.id);
      await this.deps.enqueue(clip.id);
    }
    return this.view((await this.deps.clips.getById(clip.id))!, callerId);
  }

  private retentionMins(): number {
    return this.deps.recordingRetentionMins ?? 15;
  }

  // nothing held and the session ended longer ago than recordings are kept: it will never arrive
  private recordingGone(completedAt: string | null | undefined): boolean {
    if (!completedAt) return false;
    const retentionMs = this.retentionMins() * 60_000;
    return (this.deps.now ?? Date.now)() - Date.parse(completedAt) > retentionMs;
  }

  // published clips that answer a doubt (or a doubt being written), best match first
  async similar(callerId: string, query: { doubtId?: string; text?: string; expertiseLevelIds?: string[] }, limit = 3): Promise<ClipView[]> {
    let text = query.text?.trim() ?? "";
    let levels = query.expertiseLevelIds ?? [];
    if (query.doubtId) {
      const doubt = await this.deps.doubts.get(query.doubtId);
      if (!doubt) throw new ClipError(404, "doubt not found");
      text = `${doubt.title}\n${doubt.description ?? ""}`;
      levels = doubt.expertiseLevelIds;
    }
    if (!text || levels.length === 0) return [];
    const ids = await this.deps.search.search(text, levels, limit + 2);
    const byId = new Map((await this.deps.clips.getByIds(ids)).map((c) => [c.id, c]));
    const clips = ids.map((id) => byId.get(id)).filter((c): c is Clip => !!c && c.status === "published").slice(0, limit);
    return this.views(clips, callerId);
  }

  async detail(callerId: string, clipId: string): Promise<ClipView> {
    const clip = await this.deps.clips.getById(clipId);
    if (!clip || (clip.status !== "published" && !roleOf(clip, callerId))) throw new ClipError(404, "clip not found");
    // a buyer coming back from paying: record the confirmed payment before showing the clip
    await this.hasAccess(clip, callerId);
    return this.view(clip, callerId);
  }

  async mine(callerId: string): Promise<ClipView[]> {
    const clips = await this.deps.clips.listForUser(callerId);
    const counts = await this.deps.clips.unlockCounts(clips.map((c) => c.id));
    const views = await this.views(clips, callerId);
    return views.map((v) => ({ ...v, unlockCount: counts.get(v.id) ?? 0 }));
  }

  // starts (or resumes) paying for a clip; returns the payment to confirm, or unlocked
  async unlock(callerId: string, clipId: string): Promise<{ unlocked: true } | { paymentId: string }> {
    const clip = await this.deps.clips.getById(clipId);
    if (!clip || clip.status !== "published") throw new ClipError(404, "clip not found");
    if (roleOf(clip, callerId)) return { unlocked: true };
    if (await this.hasAccess(clip, callerId)) return { unlocked: true };

    const existing = await this.deps.clips.getUnlock(clip.id, callerId);
    if (existing?.paymentId) {
      const payment = await this.deps.payments.get(existing.paymentId);
      if (payment?.status === "pending") return { paymentId: payment.id };
    }
    const paymentId = await this.deps.payments.collect({
      userId: callerId,
      amountCents: clip.priceCents,
      unlockKey: crypto.randomUUID(),
      helperUserId: clip.helperUserId,
    });
    await this.deps.clips.setUnlockPayment(clip.id, callerId, paymentId);
    return { paymentId };
  }

  async audio(callerId: string, clipId: string): Promise<Uint8Array> {
    const clip = await this.deps.clips.getById(clipId);
    if (!clip || !clip.storageKey || (clip.status !== "published" && !roleOf(clip, callerId))) throw new ClipError(404, "clip not found");
    if (!(await this.hasAccess(clip, callerId))) throw new ClipError(403, "unlock this clip to listen", "locked");
    return this.deps.store.read(clip.storageKey);
  }

  // the board replay, with the same access rule as the audio
  async board(callerId: string, clipId: string): Promise<Uint8Array> {
    const clip = await this.deps.clips.getById(clipId);
    if (!clip || !clip.boardStorageKey || (clip.status !== "published" && !roleOf(clip, callerId))) throw new ClipError(404, "clip not found");
    if (!(await this.hasAccess(clip, callerId))) throw new ClipError(403, "unlock this clip to listen", "locked");
    return this.deps.store.read(clip.boardStorageKey);
  }

  // either person in the session can take the clip down at any time
  async withdraw(callerId: string, clipId: string): Promise<void> {
    const clip = await this.deps.clips.getById(clipId);
    if (!clip || !roleOf(clip, callerId)) throw new ClipError(404, "clip not found");
    await this.deps.clips.markWithdrawn(clip.id);
    await this.deps.search.remove(clip.id);
  }

  private async hasAccess(clip: Clip, userId: string): Promise<boolean> {
    if (roleOf(clip, userId)) return true;
    const unlock = await this.deps.clips.getUnlock(clip.id, userId);
    if (!unlock) return false;
    if (unlock.paid) return true;
    if (!unlock.paymentId) return false;
    // the payment page confirms with payment-service directly, so the first check after it
    // records the unlock here
    const payment = await this.deps.payments.get(unlock.paymentId);
    if (payment?.status !== "completed" || payment.userId !== userId) return false;
    await this.deps.clips.markUnlockPaid(clip.id, userId);
    return true;
  }

  private async view(clip: Clip, callerId: string): Promise<ClipView> {
    return (await this.views([clip], callerId))[0];
  }

  // batched: one name lookup and one unlock lookup for the whole list
  private async views(clips: Clip[], callerId: string): Promise<ClipView[]> {
    if (clips.length === 0) return [];
    const [names, paid] = await Promise.all([
      this.deps.users.getNames([...new Set(clips.map((c) => c.helperUserId))]).catch(() => new Map<string, string>()),
      this.deps.clips.paidClipIds(callerId, clips.map((c) => c.id)),
    ]);
    return clips.map((c) => {
      const role = roleOf(c, callerId);
      return {
        id: c.id,
        title: c.title,
        summary: c.summary,
        status: c.status,
        durationSeconds: c.startSeconds !== null && c.endSeconds !== null ? Math.round(c.endSeconds - c.startSeconds) : null,
        priceCents: c.priceCents,
        helperName: names.get(c.helperUserId) ?? null,
        role,
        unlocked: role !== null || paid.has(c.id),
        hasBoard: !!c.boardStorageKey,
        ...(role ? { failureReason: c.failureReason } : {}),
        createdAt: c.createdAt,
      };
    });
  }
}
