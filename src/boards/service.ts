import { Sessions } from "../clips/peers.js";
import { BoardRepository } from "./repository.js";
import { BoardEvent, isBoardElement } from "./timeline.js";

export class BoardError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

// meeting-service names a 1:1 call's room "resolution-<bookingId>-<random hex>"
const RESOLUTION_ROOM = /^resolution-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-[0-9a-f]+$/i;

export const MAX_CHANGES_PER_BATCH = 200;
export const MAX_ELEMENTS_PER_CHANGE = 500;
// a whiteboard log is only written during a call; a client clock this far off is broken, not slow
const MAX_CLOCK_SKEW_MS = 24 * 60 * 60 * 1000;

export interface BoardBatch {
  // the sender's clock when it sent the batch, to correct each change's time to this server's clock
  sentAt: number;
  changes: { at: number; elements: unknown[] }[];
}

export interface BoardServiceDeps {
  boards: BoardRepository;
  sessions: Sessions;
  now?: () => number;
  // how long a room's members are remembered, so a call's batches don't each ask resolution-service
  membershipTtlMs?: number;
}

// Records what the two people in a 1:1 call draw on its whiteboard. Each side sends only its own
// changes, a batch every few seconds; the clip maker later replays the log next to the audio.
export class BoardService {
  private members = new Map<string, { bookingId: string; userIds: Set<string>; expiresAt: number }>();

  constructor(private readonly deps: BoardServiceDeps) {}

  private now() {
    return (this.deps.now ?? Date.now)();
  }

  async record(callerId: string, roomName: string, batch: BoardBatch): Promise<number> {
    const bookingId = await this.bookingFor(callerId, roomName);
    if (!Number.isFinite(batch?.sentAt) || !Array.isArray(batch?.changes)) throw new BoardError(400, "sentAt and changes are required");
    if (batch.changes.length > MAX_CHANGES_PER_BATCH) throw new BoardError(413, "too many changes in one batch");

    const now = this.now();
    const skew = now - batch.sentAt;
    if (Math.abs(skew) > MAX_CLOCK_SKEW_MS) throw new BoardError(400, "sentAt is not a current time");
    const events: BoardEvent[] = [];
    for (const change of batch.changes) {
      if (!change || !Number.isFinite(change.at) || !Array.isArray(change.elements)) throw new BoardError(400, "each change needs at and elements");
      if (change.elements.length > MAX_ELEMENTS_PER_CHANGE) throw new BoardError(413, "too many elements in one change");
      const elements = change.elements.filter(isBoardElement);
      // never later than now: a change can't have happened after it arrived
      if (elements.length > 0) events.push({ atMs: Math.min(change.at + skew, now), elements });
    }
    await this.deps.boards.append({ roomName, bookingId, authorUserId: callerId, events });
    return events.length;
  }

  // the booking behind the room, once the caller is known to be one of its two people
  private async bookingFor(callerId: string, roomName: string): Promise<string> {
    const match = RESOLUTION_ROOM.exec(roomName);
    if (!match) throw new BoardError(404, "whiteboard not found");
    let known = this.members.get(roomName);
    if (!known || known.expiresAt < this.now()) {
      const session = await this.deps.sessions.get(match[1]);
      if (!session || session.providerRoomId !== roomName) throw new BoardError(404, "whiteboard not found");
      known = {
        bookingId: session.id,
        userIds: new Set([session.posterUserId, session.resolverUserId]),
        expiresAt: this.now() + (this.deps.membershipTtlMs ?? 10 * 60_000),
      };
      this.members.set(roomName, known);
      // a small map: drop expired rooms whenever it grows
      if (this.members.size > 1000) for (const [room, m] of this.members) if (m.expiresAt < this.now()) this.members.delete(room);
    }
    if (!known.userIds.has(callerId)) throw new BoardError(403, "only the two people in this session can draw on its whiteboard");
    return known.bookingId;
  }
}
