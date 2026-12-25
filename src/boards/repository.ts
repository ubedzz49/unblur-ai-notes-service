import { Pool } from "pg";
import { BoardEvent } from "./timeline.js";

export interface NewBoardEvents {
  roomName: string;
  bookingId: string;
  authorUserId: string;
  events: BoardEvent[];
}

export interface BoardRepository {
  append(input: NewBoardEvents): Promise<void>;
  // the room's whole log, oldest first
  eventsForRoom(roomName: string): Promise<BoardEvent[]>;
  // deletes the logs of rooms nobody has drawn in for this long, except a room whose clip is
  // still being made; returns how many changes were deleted
  sweep(idleMins: number): Promise<number>;
}

export class InMemoryBoardRepository implements BoardRepository {
  rows: (NewBoardEvents["events"][number] & { roomName: string; bookingId: string; authorUserId: string })[] = [];
  // rooms with a clip in progress, set by tests
  held = new Set<string>();

  async append(input: NewBoardEvents) {
    for (const e of input.events) this.rows.push({ ...e, roomName: input.roomName, bookingId: input.bookingId, authorUserId: input.authorUserId });
  }

  async eventsForRoom(roomName: string) {
    return this.rows
      .filter((r) => r.roomName === roomName)
      .sort((a, b) => a.atMs - b.atMs)
      .map(({ atMs, elements }) => ({ atMs, elements }));
  }

  async sweep(idleMins: number, nowMs = Date.now()) {
    const last = new Map<string, number>();
    for (const r of this.rows) last.set(r.roomName, Math.max(last.get(r.roomName) ?? 0, r.atMs));
    const idle = new Set([...last].filter(([room, at]) => at < nowMs - idleMins * 60_000 && !this.held.has(room)).map(([room]) => room));
    const before = this.rows.length;
    this.rows = this.rows.filter((r) => !idle.has(r.roomName));
    return before - this.rows.length;
  }
}

export class PostgresBoardRepository implements BoardRepository {
  constructor(private readonly pool: Pool) {}

  // one statement for the whole batch, whatever its size
  async append(input: NewBoardEvents) {
    if (input.events.length === 0) return;
    await this.pool.query(
      `INSERT INTO board_events (room_name, booking_id, author_user_id, at, elements)
       SELECT $1, $2, $3, to_timestamp((e->>'atMs')::double precision / 1000), e->'elements'
       FROM jsonb_array_elements($4::jsonb) AS e`,
      [input.roomName, input.bookingId, input.authorUserId, JSON.stringify(input.events)],
    );
  }

  async eventsForRoom(roomName: string) {
    const { rows } = await this.pool.query<{ at_ms: string; elements: BoardEvent["elements"] }>(
      `SELECT (extract(epoch FROM at) * 1000)::bigint AS at_ms, elements FROM board_events WHERE room_name = $1 ORDER BY at, id`,
      [roomName],
    );
    return rows.map((r) => ({ atMs: Number(r.at_ms), elements: r.elements }));
  }

  async sweep(idleMins: number) {
    const { rowCount } = await this.pool.query(
      `DELETE FROM board_events b
       WHERE b.room_name IN (SELECT room_name FROM board_events GROUP BY room_name HAVING max(at) < now() - make_interval(mins => $1))
         AND NOT EXISTS (SELECT 1 FROM answer_clips c WHERE c.provider_room_id = b.room_name AND c.status = 'processing')`,
      [idleMins],
    );
    return rowCount ?? 0;
  }
}
