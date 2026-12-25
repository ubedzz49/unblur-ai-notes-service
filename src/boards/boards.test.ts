import { describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { InMemoryDeliveriesRepository } from "../deliveries/repository.js";
import { FakeUserClient } from "../users/client.js";
import { FakeAuditLogClient } from "../admin/audit-log-client.js";
import { FakeSessions } from "../clips/peers.js";
import { InMemoryBoardRepository } from "./repository.js";
import { BoardService } from "./service.js";
import { FRAME_MS, buildBoardTimeline } from "./timeline.js";

const LEARNER = "11111111-1111-1111-1111-111111111111";
const HELPER = "22222222-2222-2222-2222-222222222222";
const STRANGER = "33333333-3333-3333-3333-333333333333";
const BOOKING = "44444444-4444-4444-4444-444444444444";
const ROOM = `resolution-${BOOKING}-ab12cd`;

const el = (id: string, version: number, extra: Record<string, unknown> = {}) => ({ id, version, type: "arrow", ...extra });

describe("board timeline", () => {
  const start = 1_000_000;

  it("starts from the board as it was and replays the changes inside the clip, newest per quarter second", () => {
    const timeline = buildBoardTimeline(
      [
        { atMs: start + 5_000, elements: [el("a", 1)] },
        { atMs: start + 8_000, elements: [el("b", 1)] },
        { atMs: start + 9_000, elements: [el("b", 2, { isDeleted: true })] },
        // inside the clip (10 s to 40 s): a stroke sent twice in one quarter second, then text
        { atMs: start + 12_000, elements: [el("s", 3, { points: [[0, 0]] })] },
        { atMs: start + 12_100, elements: [el("s", 4, { points: [[0, 0], [5, 5]] })] },
        { atMs: start + 20_000, elements: [el("t", 1, { type: "text" })] },
        // after the clip
        { atMs: start + 45_000, elements: [el("late", 1)] },
      ],
      start,
      10,
      40,
    )!;
    expect(timeline.initial.map((e) => e.id)).toEqual(["a"]);
    expect(timeline.frames).toEqual([
      { t: 2, elements: [el("s", 4, { points: [[0, 0], [5, 5]] })] },
      { t: 10, elements: [el("t", 1, { type: "text" })] },
    ]);
    expect(FRAME_MS).toBe(250);
  });

  it("an older copy arriving late never replaces a newer one", () => {
    const timeline = buildBoardTimeline(
      [
        { atMs: start + 1_000, elements: [el("a", 5, { x: 9 })] },
        { atMs: start + 2_000, elements: [el("a", 2, { x: 1 })] },
      ],
      start,
      10,
      40,
    )!;
    expect(timeline.initial).toEqual([el("a", 5, { x: 9 })]);
  });

  it("is null when the board was never used before the clip ended", () => {
    expect(buildBoardTimeline([], start, 0, 30)).toBeNull();
    expect(buildBoardTimeline([{ atMs: start + 50_000, elements: [el("a", 1)] }], start, 0, 30)).toBeNull();
  });
});

function setup(now = 5_000_000) {
  const boards = new InMemoryBoardRepository();
  const sessions = new FakeSessions();
  sessions.sessions.set(BOOKING, { id: BOOKING, doubtId: "d", posterUserId: LEARNER, resolverUserId: HELPER, providerRoomId: ROOM, status: "scheduled" });
  let lookups = 0;
  const counting = { get: async (id: string) => (lookups++, sessions.get(id)) };
  const service = new BoardService({ boards, sessions: counting, now: () => now });
  const app = buildApp(new InMemoryDeliveriesRepository(), new FakeUserClient(), "tok", undefined, new FakeAuditLogClient(), { boards: service });
  return { app, boards, sessions, lookups: () => lookups };
}

const post = (t: ReturnType<typeof setup>, userId: string, room: string, payload: unknown) =>
  t.app.inject({ method: "POST", url: `/boards/${room}/events`, headers: { "x-user-id": userId }, payload: payload as object });

describe("recording the whiteboard", () => {
  it("stores each side's changes on this server's clock", async () => {
    const t = setup(5_000_000);
    // the learner's clock runs 3 s behind the server
    const res = await post(t, LEARNER, ROOM, { sentAt: 4_997_000, changes: [{ at: 4_995_000, elements: [el("a", 1)] }] });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ saved: 1 });
    expect(await t.boards.eventsForRoom(ROOM)).toEqual([{ atMs: 4_998_000, elements: [el("a", 1)] }]);
    expect(t.boards.rows[0]).toMatchObject({ bookingId: BOOKING, authorUserId: LEARNER });
  });

  it("only the two people in the session can write to its board", async () => {
    const t = setup();
    expect((await post(t, STRANGER, ROOM, { sentAt: 5_000_000, changes: [] })).statusCode).toBe(403);
    expect((await post(t, LEARNER, `resolution-${BOOKING}-ffff`, { sentAt: 5_000_000, changes: [] })).statusCode).toBe(404);
    expect((await post(t, LEARNER, "gd-whatever", { sentAt: 5_000_000, changes: [] })).statusCode).toBe(404);
    expect(t.boards.rows).toHaveLength(0);
  });

  it("asks who is in the room once, not on every batch", async () => {
    const t = setup();
    for (let i = 0; i < 3; i++) await post(t, HELPER, ROOM, { sentAt: 5_000_000, changes: [{ at: 5_000_000, elements: [el("x", i)] }] });
    expect(t.lookups()).toBe(1);
  });

  it("drops what isn't a board element and refuses broken batches", async () => {
    const t = setup();
    const res = await post(t, HELPER, ROOM, { sentAt: 5_000_000, changes: [{ at: 5_000_000, elements: [{ id: 3 }, "x", el("ok", 1)] }] });
    expect(res.json()).toEqual({ saved: 1 });
    expect((await post(t, HELPER, ROOM, { changes: [] })).statusCode).toBe(400);
    expect((await post(t, HELPER, ROOM, { sentAt: 5_000_000 + 2 * 86_400_000, changes: [] })).statusCode).toBe(400);
    expect((await post(t, HELPER, ROOM, { sentAt: 5_000_000, changes: Array(201).fill({ at: 1, elements: [] }) })).statusCode).toBe(413);
  });

  it("the sweep deletes boards past retention but keeps one a clip is being made from", async () => {
    const boards = new InMemoryBoardRepository();
    const now = 10 * 60 * 60_000;
    await boards.append({ roomName: "old", bookingId: BOOKING, authorUserId: LEARNER, events: [{ atMs: now - 90 * 60_000, elements: [el("a", 1)] }] });
    await boards.append({ roomName: "held", bookingId: BOOKING, authorUserId: LEARNER, events: [{ atMs: now - 90 * 60_000, elements: [el("a", 1)] }] });
    await boards.append({ roomName: "live", bookingId: BOOKING, authorUserId: LEARNER, events: [{ atMs: now - 5 * 60_000, elements: [el("a", 1)] }] });
    boards.held.add("held");
    expect(await boards.sweep(60, now)).toBe(1);
    expect(new Set(boards.rows.map((r) => r.roomName))).toEqual(new Set(["held", "live"]));
  });
});
