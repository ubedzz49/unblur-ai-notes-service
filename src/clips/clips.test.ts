import { describe, expect, it } from "vitest";
import { buildApp, notesSummary } from "../app.js";
import { InMemoryDeliveriesRepository } from "../deliveries/repository.js";
import { FakeUserClient } from "../users/client.js";
import { FakeAuditLogClient } from "../admin/audit-log-client.js";
import { FakeLlmClient } from "../llm/client.js";
import { FakeNotificationClient } from "../notifications/client.js";
import { InMemoryClipRepository } from "./repository.js";
import { FakeClipPayments, FakeClipSearch, FakeDoubts, FakeSessions } from "./peers.js";
import { ClipService } from "./service.js";
import { ClipMaker, ClipNotReadyError, SessionAudio } from "./maker.js";
import { SegmentPicker, clampWindow, parseClock } from "./segment.js";
import { Track } from "./cutter.js";
import { InMemoryBoardRepository } from "../boards/repository.js";
import { BoardService } from "../boards/service.js";

const LEARNER = "11111111-1111-1111-1111-111111111111";
const HELPER = "22222222-2222-2222-2222-222222222222";
const BUYER = "33333333-3333-3333-3333-333333333333";
const BOOKING = "44444444-4444-4444-4444-444444444444";
const DOUBT = "55555555-5555-5555-5555-555555555555";
const LEVEL = "66666666-6666-6666-6666-666666666666";
const TRANSCRIPT = ["[00:05] Ravi: hi", "[00:20] Asha: why does this improper integral diverge", "[00:40] Ravi: compare it with one over x", "[02:10] Asha: thanks"].join("\n");

// recordings under each room (what the retention sweep deletes) and the copies held per booking
class FakeAudio implements SessionAudio {
  tracksByRoom = new Map<string, Track[]>();
  held = new Map<string, Track[]>();
  released: string[] = [];
  transcribed = 0;
  async hold(room: string, bookingId: string) {
    const recordings = this.tracksByRoom.get(room) ?? [];
    if (recordings.length > 0 && !this.held.has(bookingId)) this.held.set(bookingId, recordings);
    return this.held.get(bookingId)?.length ?? 0;
  }
  async transcript() {
    this.transcribed++;
    return TRANSCRIPT;
  }
  async tracks(bookingId: string) {
    return this.held.get(bookingId) ?? [];
  }
  startMs = 1_000_000;
  async startedAtMs(bookingId: string) {
    return this.held.has(bookingId) ? this.startMs : null;
  }
  async release(bookingId: string) {
    this.released.push(bookingId);
    this.held.delete(bookingId);
  }
}

function setup() {
  const clips = new InMemoryClipRepository();
  const sessions = new FakeSessions();
  sessions.sessions.set(BOOKING, { id: BOOKING, doubtId: DOUBT, posterUserId: LEARNER, resolverUserId: HELPER, providerRoomId: "room-1", status: "completed" });
  const doubts = new FakeDoubts();
  doubts.doubts.set(DOUBT, { id: DOUBT, title: "Why does this improper integral diverge?", description: null, expertiseLevelIds: [LEVEL] });
  const users = new FakeUserClient();
  users.seed({ id: LEARNER, email: "a@x", name: "Asha", aiNotesAndTranscriptsEnabled: true, ageGroup: "18_24" });
  users.seed({ id: HELPER, email: "r@x", name: "Ravi", aiNotesAndTranscriptsEnabled: true, answerClipsEnabled: true });
  const search = new FakeClipSearch();
  const payments = new FakeClipPayments();
  const stored = new Map<string, Uint8Array>();
  const enqueued: string[] = [];
  const audio = new FakeAudio();
  const boards = new InMemoryBoardRepository();
  audio.tracksByRoom.set("room-1", [{ audio: new Uint8Array([1]), offsetSeconds: 0 }]);
  const service = new ClipService({
    clips,
    sessions,
    doubts,
    users,
    search,
    payments,
    store: { read: async (key) => stored.get(key)! },
    audio,
    enqueue: async (id) => {
      enqueued.push(id);
    },
  });
  const deliveries = new InMemoryDeliveriesRepository();
  const llm = new FakeLlmClient();
  llm.chatReply = JSON.stringify({ start: "00:20", end: "02:10", title: "Comparing with 1/x", summary: "Compare with 1/x. It diverges too." });
  const notifications = new FakeNotificationClient();
  const cuts: { start: number; end: number }[] = [];
  const maker = new ClipMaker({
    clips,
    deliveries,
    doubts,
    audio,
    picker: new SegmentPicker(llm),
    cutter: { cut: async (_t, start, end) => (cuts.push({ start, end }), new Uint8Array([9, 9])) },
    store: { write: async (key, bytes) => void stored.set(key, bytes) },
    search,
    notifications,
    boards,
  });
  const app = buildApp(new InMemoryDeliveriesRepository(), users, "tok", undefined, new FakeAuditLogClient(), {
    clips: service,
    boards: new BoardService({ boards, sessions }),
  });
  return { app, service, maker, clips, sessions, users, search, payments, enqueued, audio, deliveries, cuts, notifications, llm, boards, stored };
}

const as = (userId: string) => ({ "x-user-id": userId });

async function sharedAndPublished(t: ReturnType<typeof setup>) {
  const res = await t.app.inject({ method: "POST", url: "/clips", headers: as(LEARNER), payload: { bookingId: BOOKING } });
  await t.maker.make(res.json().id, false);
  return res.json().id as string;
}

describe("segment helpers", () => {
  it("reads clock times and keeps windows between 30 s and 3 min inside the session", () => {
    expect(parseClock("[01:05]")).toBe(65);
    expect(parseClock("1:02:03")).toBe(3723);
    expect(parseClock("soon")).toBeNull();
    expect(clampWindow(10, 15, 400)).toEqual({ start: 10, end: 40 });
    expect(clampWindow(0, 500, 600)).toEqual({ start: 0, end: 180 });
    expect(clampWindow(95, 99, 100)).toEqual({ start: 70, end: 100 });
  });
});

describe("sharing a session as a clip", () => {
  it("needs the learner, a completed session and the helper's consent", async () => {
    const t = setup();
    expect((await t.app.inject({ method: "POST", url: "/clips", headers: as(HELPER), payload: { bookingId: BOOKING } })).statusCode).toBe(403);

    t.users.seed({ id: HELPER, email: "r@x", name: "Ravi", aiNotesAndTranscriptsEnabled: true, answerClipsEnabled: false });
    const noConsent = await t.app.inject({ method: "POST", url: "/clips", headers: as(LEARNER), payload: { bookingId: BOOKING } });
    expect(noConsent.statusCode).toBe(409);
    expect(noConsent.json().code).toBe("helper_not_sharing");

    t.users.seed({ id: HELPER, email: "r@x", name: "Ravi", aiNotesAndTranscriptsEnabled: true, answerClipsEnabled: true });
    t.sessions.sessions.set(BOOKING, { ...t.sessions.sessions.get(BOOKING)!, status: "scheduled" });
    expect((await t.app.inject({ method: "POST", url: "/clips", headers: as(LEARNER), payload: { bookingId: BOOKING } })).statusCode).toBe(409);
  });

  it("does not let an under-13 learner share", async () => {
    const t = setup();
    t.users.seed({ id: LEARNER, email: "a@x", name: "Asha", aiNotesAndTranscriptsEnabled: true, ageGroup: "under13" });
    expect((await t.app.inject({ method: "POST", url: "/clips", headers: as(LEARNER), payload: { bookingId: BOOKING } })).statusCode).toBe(403);
  });

  it("queues one clip per session, however often it is shared", async () => {
    const t = setup();
    const first = await t.app.inject({ method: "POST", url: "/clips", headers: as(LEARNER), payload: { bookingId: BOOKING } });
    const second = await t.app.inject({ method: "POST", url: "/clips", headers: as(LEARNER), payload: { bookingId: BOOKING } });
    expect(first.statusCode).toBe(202);
    expect(second.json().id).toBe(first.json().id);
    expect(t.enqueued).toEqual([first.json().id]);
  });
});

describe("making a clip", () => {
  it("cuts the chosen moment, stores it, indexes it, publishes and tells both people", async () => {
    const t = setup();
    const id = await sharedAndPublished(t);
    expect(t.cuts).toEqual([{ start: 20, end: 130 }]);
    const clip = await t.clips.getById(id);
    expect(clip).toMatchObject({ status: "published", title: "Comparing with 1/x", storageKey: `clips/${id}.ogg` });
    expect(t.search.indexed.get(id)?.levels).toEqual([LEVEL]);
    expect(t.notifications.calls.map((c) => c.userId).sort()).toEqual([LEARNER, HELPER].sort());
  });

  it("reuses the notes' transcript instead of transcribing again", async () => {
    const t = setup();
    const d = await t.deliveries.findOrCreate({ userId: LEARNER, referenceType: "booking", referenceId: BOOKING });
    await t.deliveries.markGenerated(d.id, TRANSCRIPT, "notes");
    await sharedAndPublished(t);
    expect(t.audio.transcribed).toBe(0);
  });

  it("waits for a recording that isn't uploaded yet, and fails with a reason on the last try", async () => {
    const t = setup();
    t.audio.tracksByRoom.clear();
    const id = (await t.app.inject({ method: "POST", url: "/clips", headers: as(LEARNER), payload: { bookingId: BOOKING } })).json().id;
    await expect(t.maker.make(id, false)).rejects.toBeInstanceOf(ClipNotReadyError);
    await t.maker.make(id, true);
    expect(await t.clips.getById(id)).toMatchObject({ status: "failed", failureReason: "the session has no recording" });
  });

  it("holds the recording when shared, so the retention sweep can't take it before the clip is made", async () => {
    const t = setup();
    const id = (await t.app.inject({ method: "POST", url: "/clips", headers: as(LEARNER), payload: { bookingId: BOOKING } })).json().id;
    expect(t.audio.held.has(BOOKING)).toBe(true);
    t.audio.tracksByRoom.clear(); // the sweep deletes the room's recordings while the clip waits
    await t.maker.make(id, false);
    expect(await t.clips.getById(id)).toMatchObject({ status: "published" });
    expect(t.audio.released).toEqual([BOOKING]);
    expect(t.audio.held.has(BOOKING)).toBe(false);
  });

  it("deletes the held copy when the clip fails too", async () => {
    const t = setup();
    t.llm.chatReply = "not json";
    const id = (await t.app.inject({ method: "POST", url: "/clips", headers: as(LEARNER), payload: { bookingId: BOOKING } })).json().id;
    await t.maker.make(id, true);
    expect((await t.clips.getById(id))?.status).toBe("failed");
    expect(t.audio.released).toEqual([BOOKING]);
  });

  it("says straight away when the session ended too long ago and its recording is gone", async () => {
    const t = setup();
    t.audio.tracksByRoom.clear();
    t.sessions.sessions.get(BOOKING)!.completedAt = new Date(Date.now() - 60 * 60_000).toISOString();
    const res = await t.app.inject({ method: "POST", url: "/clips", headers: as(LEARNER), payload: { bookingId: BOOKING } });
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe("recording_deleted");
    expect(res.json().error).toContain("within 15 minutes"); // the configured retention, 15 by default
    expect(t.enqueued).toEqual([]);
  });

  it("still waits for a recording when the session only just ended", async () => {
    const t = setup();
    t.audio.tracksByRoom.clear();
    t.sessions.sessions.get(BOOKING)!.completedAt = new Date(Date.now() - 60_000).toISOString();
    const res = await t.app.inject({ method: "POST", url: "/clips", headers: as(LEARNER), payload: { bookingId: BOOKING } });
    expect(res.statusCode).toBe(202);
    expect(t.enqueued).toHaveLength(1);
  });

  it("marks the clip failed when the model never gives a usable answer", async () => {
    const t = setup();
    t.llm.chatReply = "no idea";
    const id = await sharedAndPublished(t);
    expect((await t.clips.getById(id))?.status).toBe("failed");
  });
});

describe("finding and unlocking clips", () => {
  it("finds a published clip for a similar doubt, locked until paid", async () => {
    const t = setup();
    const id = await sharedAndPublished(t);
    const res = await t.app.inject({ method: "POST", url: "/clips/similar", headers: as(BUYER), payload: { text: "my improper integral diverges?", expertiseLevelIds: [LEVEL] } });
    expect(res.json().clips).toEqual([expect.objectContaining({ id, helperName: "Ravi", unlocked: false, priceCents: 1000, durationSeconds: 110 })]);
    expect((await t.app.inject({ method: "GET", url: `/clips/${id}/audio`, headers: as(BUYER) })).statusCode).toBe(403);
  });

  it("collects ₹10 for the helper, then plays once the payment is confirmed", async () => {
    const t = setup();
    const id = await sharedAndPublished(t);
    const unlock = await t.app.inject({ method: "POST", url: `/clips/${id}/unlock`, headers: as(BUYER) });
    const { paymentId } = unlock.json();
    expect(t.payments.collected[0]).toMatchObject({ userId: BUYER, amountCents: 1000, helperUserId: HELPER });
    // asking again before paying reuses the same payment
    expect((await t.app.inject({ method: "POST", url: `/clips/${id}/unlock`, headers: as(BUYER) })).json().paymentId).toBe(paymentId);

    t.payments.complete(paymentId);
    const audio = await t.app.inject({ method: "GET", url: `/clips/${id}/audio`, headers: as(BUYER) });
    expect(audio.statusCode).toBe(200);
    expect(audio.headers["content-type"]).toBe("audio/ogg");
    const mine = await t.app.inject({ method: "GET", url: "/clips/mine", headers: as(HELPER) });
    expect(mine.json()[0]).toMatchObject({ id, role: "helper", unlockCount: 1 });
  });

  it("shows the clip as unlocked straight after the payment page confirms it", async () => {
    const t = setup();
    const id = await sharedAndPublished(t);
    const { paymentId } = (await t.app.inject({ method: "POST", url: `/clips/${id}/unlock`, headers: as(BUYER) })).json();
    expect((await t.app.inject({ method: "GET", url: `/clips/${id}`, headers: as(BUYER) })).json().unlocked).toBe(false);
    t.payments.complete(paymentId); // confirmed with payment-service, not through this service
    expect((await t.app.inject({ method: "GET", url: `/clips/${id}`, headers: as(BUYER) })).json().unlocked).toBe(true);
  });

  it("plays for both people in the session without paying", async () => {
    const t = setup();
    const id = await sharedAndPublished(t);
    for (const who of [LEARNER, HELPER]) {
      expect((await t.app.inject({ method: "POST", url: `/clips/${id}/unlock`, headers: as(who) })).json()).toEqual({ unlocked: true });
      expect((await t.app.inject({ method: "GET", url: `/clips/${id}/audio`, headers: as(who) })).statusCode).toBe(200);
    }
  });

  it("can be withdrawn by either side and is then no longer found", async () => {
    const t = setup();
    const id = await sharedAndPublished(t);
    expect((await t.app.inject({ method: "DELETE", url: `/clips/${id}`, headers: as(BUYER) })).statusCode).toBe(404);
    expect((await t.app.inject({ method: "DELETE", url: `/clips/${id}`, headers: as(HELPER) })).statusCode).toBe(204);
    expect(t.search.indexed.has(id)).toBe(false);
    expect((await t.app.inject({ method: "GET", url: `/clips/${id}`, headers: as(BUYER) })).statusCode).toBe(404);
  });
});

describe("notes summaries for the parent view", () => {
  it("takes the Summary section of the notes", () => {
    expect(notesSummary("Summary:\n- Integrals that diverge\n\nKey Points:\n- one")).toBe("Integrals that diverge");
    expect(notesSummary(null)).toBeNull();
  });

  it("lists only delivered notes, behind the internal token", async () => {
    const deliveries = new InMemoryDeliveriesRepository();
    const d = await deliveries.findOrCreate({ userId: LEARNER, referenceType: "booking", referenceId: BOOKING });
    await deliveries.markGenerated(d.id, "t", "Summary:\n- Limits\n\nKey Points:\n- x");
    await deliveries.markSent(d.id);
    await deliveries.findOrCreate({ userId: LEARNER, referenceType: "gd", referenceId: DOUBT });
    const app = buildApp(deliveries, new FakeUserClient(), "tok");
    const res = await app.inject({ method: "GET", url: `/internal/users/${LEARNER}/notes-summaries`, headers: { "x-internal-service-token": "tok" } });
    expect(res.json()).toEqual([expect.objectContaining({ id: d.id, referenceType: "booking", summary: "Limits" })]);
    expect((await app.inject({ method: "GET", url: `/internal/users/${LEARNER}/notes-summaries` })).statusCode).toBe(401);
  });
});

describe("board replay", () => {
  const arrow = { id: "arrow-1", version: 3, type: "arrow" };

  it("a clip from a session that used the whiteboard carries its board, unlocked like the audio", async () => {
    const t = setup();
    // the session starts at 1,000,000 ms; the clip is 00:20 to 02:10, and the arrow is drawn at 00:30
    await t.boards.append({ roomName: "room-1", bookingId: BOOKING, authorUserId: HELPER, events: [{ atMs: 1_030_000, elements: [arrow] }] });
    const id = await sharedAndPublished(t);
    const clip = await t.clips.getById(id);
    expect(clip?.boardStorageKey).toBe(`clips/${id}.board.json`);
    expect(JSON.parse(new TextDecoder().decode(t.stored.get(clip!.boardStorageKey!)))).toEqual({ version: 1, initial: [], frames: [{ t: 10, elements: [arrow] }] });

    expect((await t.app.inject({ method: "GET", url: `/clips/${id}`, headers: as(BUYER) })).json().hasBoard).toBe(true);
    const locked = await t.app.inject({ method: "GET", url: `/clips/${id}/board`, headers: as(BUYER) });
    expect(locked.statusCode).toBe(403);
    const own = await t.app.inject({ method: "GET", url: `/clips/${id}/board`, headers: as(LEARNER) });
    expect(own.statusCode).toBe(200);
    expect(own.headers["content-type"]).toContain("application/json");
    expect(own.json().frames).toHaveLength(1);
  });

  it("a session without whiteboard use is an audio-only clip", async () => {
    const t = setup();
    const id = await sharedAndPublished(t);
    expect((await t.clips.getById(id))?.boardStorageKey).toBeNull();
    expect((await t.app.inject({ method: "GET", url: `/clips/${id}`, headers: as(LEARNER) })).json().hasBoard).toBe(false);
    expect((await t.app.inject({ method: "GET", url: `/clips/${id}/board`, headers: as(LEARNER) })).statusCode).toBe(404);
  });

  it("a board that can't be read never stops the clip being published", async () => {
    const t = setup();
    t.boards.eventsForRoom = async () => {
      throw new Error("db down");
    };
    const id = await sharedAndPublished(t);
    const clip = await t.clips.getById(id);
    expect(clip?.status).toBe("published");
    expect(clip?.boardStorageKey).toBeNull();
  });
});
