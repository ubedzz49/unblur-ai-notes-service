import { Pool } from "pg";

export type ClipStatus = "processing" | "published" | "failed" | "withdrawn";

export interface Clip {
  id: string;
  bookingId: string;
  doubtId: string;
  learnerUserId: string;
  helperUserId: string;
  providerRoomId: string | null;
  expertiseLevelIds: string[];
  status: ClipStatus;
  title: string | null;
  summary: string | null;
  startSeconds: number | null;
  endSeconds: number | null;
  storageKey: string | null;
  // the board replay, when the whiteboard was used
  boardStorageKey: string | null;
  priceCents: number;
  failureReason: string | null;
  createdAt: string;
  publishedAt: string | null;
}

export type NewClip = Pick<Clip, "bookingId" | "doubtId" | "learnerUserId" | "helperUserId" | "providerRoomId" | "expertiseLevelIds">;

export interface PublishedClip {
  title: string;
  summary: string;
  startSeconds: number;
  endSeconds: number;
  storageKey: string;
  boardStorageKey?: string | null;
}

export interface Unlock {
  clipId: string;
  userId: string;
  paymentId: string | null;
  paid: boolean;
}

export interface ClipRepository {
  // one clip per booking: a second call returns the existing clip
  createForBooking(input: NewClip): Promise<{ clip: Clip; created: boolean }>;
  getById(id: string): Promise<Clip | null>;
  getByIds(ids: string[]): Promise<Clip[]>;
  listForUser(userId: string): Promise<Clip[]>;
  markPublished(id: string, published: PublishedClip): Promise<void>;
  markFailed(id: string, reason: string): Promise<void>;
  markWithdrawn(id: string): Promise<void>;
  // processing again after a failure (a retry)
  markProcessing(id: string): Promise<void>;
  getUnlock(clipId: string, userId: string): Promise<Unlock | null>;
  setUnlockPayment(clipId: string, userId: string, paymentId: string): Promise<void>;
  markUnlockPaid(clipId: string, userId: string): Promise<void>;
  // which of these clips the person has paid for
  paidClipIds(userId: string, clipIds: string[]): Promise<Set<string>>;
  // paid unlocks per clip
  unlockCounts(clipIds: string[]): Promise<Map<string, number>>;
}

export class InMemoryClipRepository implements ClipRepository {
  private clips = new Map<string, Clip>();
  private unlocks = new Map<string, Unlock>();

  async createForBooking(input: NewClip) {
    const existing = [...this.clips.values()].find((c) => c.bookingId === input.bookingId);
    if (existing) return { clip: existing, created: false };
    const clip: Clip = {
      ...input,
      id: crypto.randomUUID(),
      status: "processing",
      title: null,
      summary: null,
      startSeconds: null,
      endSeconds: null,
      storageKey: null,
      boardStorageKey: null,
      priceCents: 1000,
      failureReason: null,
      createdAt: new Date().toISOString(),
      publishedAt: null,
    };
    this.clips.set(clip.id, clip);
    return { clip, created: true };
  }

  async getById(id: string) {
    return this.clips.get(id) ?? null;
  }

  async getByIds(ids: string[]) {
    return ids.map((id) => this.clips.get(id)).filter((c): c is Clip => !!c);
  }

  async listForUser(userId: string) {
    return [...this.clips.values()]
      .filter((c) => c.helperUserId === userId || c.learnerUserId === userId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  private update(id: string, patch: Partial<Clip>) {
    const c = this.clips.get(id);
    if (c) this.clips.set(id, { ...c, ...patch });
  }

  async markPublished(id: string, p: PublishedClip) {
    this.update(id, { ...p, boardStorageKey: p.boardStorageKey ?? null, status: "published", failureReason: null, publishedAt: new Date().toISOString() });
  }

  async markFailed(id: string, reason: string) {
    this.update(id, { status: "failed", failureReason: reason });
  }

  async markWithdrawn(id: string) {
    this.update(id, { status: "withdrawn" });
  }

  async markProcessing(id: string) {
    this.update(id, { status: "processing", failureReason: null });
  }

  async getUnlock(clipId: string, userId: string) {
    return this.unlocks.get(`${clipId}:${userId}`) ?? null;
  }

  async setUnlockPayment(clipId: string, userId: string, paymentId: string) {
    const key = `${clipId}:${userId}`;
    this.unlocks.set(key, { clipId, userId, paymentId, paid: this.unlocks.get(key)?.paid ?? false });
  }

  async markUnlockPaid(clipId: string, userId: string) {
    const u = this.unlocks.get(`${clipId}:${userId}`);
    if (u) this.unlocks.set(`${clipId}:${userId}`, { ...u, paid: true });
  }

  async paidClipIds(userId: string, clipIds: string[]) {
    return new Set(clipIds.filter((id) => this.unlocks.get(`${id}:${userId}`)?.paid));
  }

  async unlockCounts(clipIds: string[]) {
    const counts = new Map<string, number>();
    for (const u of this.unlocks.values()) if (u.paid && clipIds.includes(u.clipId)) counts.set(u.clipId, (counts.get(u.clipId) ?? 0) + 1);
    return counts;
  }
}

interface ClipRow {
  id: string;
  booking_id: string;
  doubt_id: string;
  learner_user_id: string;
  helper_user_id: string;
  provider_room_id: string | null;
  expertise_level_ids: string[];
  status: ClipStatus;
  title: string | null;
  summary: string | null;
  start_seconds: string | null;
  end_seconds: string | null;
  storage_key: string | null;
  board_storage_key: string | null;
  price_cents: number;
  failure_reason: string | null;
  created_at: Date;
  published_at: Date | null;
}

const num = (v: string | null) => (v === null ? null : Number(v));

function toClip(r: ClipRow): Clip {
  return {
    id: r.id,
    bookingId: r.booking_id,
    doubtId: r.doubt_id,
    learnerUserId: r.learner_user_id,
    helperUserId: r.helper_user_id,
    providerRoomId: r.provider_room_id,
    expertiseLevelIds: r.expertise_level_ids,
    status: r.status,
    title: r.title,
    summary: r.summary,
    startSeconds: num(r.start_seconds),
    endSeconds: num(r.end_seconds),
    storageKey: r.storage_key,
    boardStorageKey: r.board_storage_key,
    priceCents: r.price_cents,
    failureReason: r.failure_reason,
    createdAt: r.created_at.toISOString(),
    publishedAt: r.published_at ? r.published_at.toISOString() : null,
  };
}

export class PostgresClipRepository implements ClipRepository {
  constructor(private readonly pool: Pool) {}

  async createForBooking(input: NewClip) {
    const inserted = await this.pool.query<ClipRow>(
      `INSERT INTO answer_clips (booking_id, doubt_id, learner_user_id, helper_user_id, provider_room_id, expertise_level_ids)
       VALUES ($1, $2, $3, $4, $5, $6::uuid[])
       ON CONFLICT (booking_id) DO NOTHING
       RETURNING *`,
      [input.bookingId, input.doubtId, input.learnerUserId, input.helperUserId, input.providerRoomId, input.expertiseLevelIds],
    );
    if (inserted.rows[0]) return { clip: toClip(inserted.rows[0]), created: true };
    const { rows } = await this.pool.query<ClipRow>(`SELECT * FROM answer_clips WHERE booking_id = $1`, [input.bookingId]);
    return { clip: toClip(rows[0]), created: false };
  }

  async getById(id: string) {
    const { rows } = await this.pool.query<ClipRow>(`SELECT * FROM answer_clips WHERE id = $1`, [id]);
    return rows[0] ? toClip(rows[0]) : null;
  }

  async getByIds(ids: string[]) {
    if (ids.length === 0) return [];
    const { rows } = await this.pool.query<ClipRow>(`SELECT * FROM answer_clips WHERE id = ANY($1::uuid[])`, [ids]);
    return rows.map(toClip);
  }

  async listForUser(userId: string) {
    // two index scans joined by UNION, instead of an OR that can't use either index
    const { rows } = await this.pool.query<ClipRow>(
      `SELECT * FROM answer_clips WHERE helper_user_id = $1
       UNION
       SELECT * FROM answer_clips WHERE learner_user_id = $1
       ORDER BY created_at DESC LIMIT 100`,
      [userId],
    );
    return rows.map(toClip);
  }

  async markPublished(id: string, p: PublishedClip) {
    await this.pool.query(
      `UPDATE answer_clips SET status = 'published', title = $2, summary = $3, start_seconds = $4, end_seconds = $5,
         storage_key = $6, board_storage_key = $7, failure_reason = NULL, published_at = now()
       WHERE id = $1 AND status = 'processing'`,
      [id, p.title, p.summary, p.startSeconds, p.endSeconds, p.storageKey, p.boardStorageKey ?? null],
    );
  }

  async markFailed(id: string, reason: string) {
    await this.pool.query(`UPDATE answer_clips SET status = 'failed', failure_reason = $2 WHERE id = $1 AND status = 'processing'`, [id, reason.slice(0, 500)]);
  }

  async markWithdrawn(id: string) {
    await this.pool.query(`UPDATE answer_clips SET status = 'withdrawn' WHERE id = $1`, [id]);
  }

  async markProcessing(id: string) {
    await this.pool.query(`UPDATE answer_clips SET status = 'processing', failure_reason = NULL WHERE id = $1 AND status = 'failed'`, [id]);
  }

  async getUnlock(clipId: string, userId: string) {
    const { rows } = await this.pool.query<{ payment_id: string | null; paid: boolean }>(
      `SELECT payment_id, paid FROM answer_clip_unlocks WHERE clip_id = $1 AND user_id = $2`,
      [clipId, userId],
    );
    return rows[0] ? { clipId, userId, paymentId: rows[0].payment_id, paid: rows[0].paid } : null;
  }

  async setUnlockPayment(clipId: string, userId: string, paymentId: string) {
    await this.pool.query(
      `INSERT INTO answer_clip_unlocks (clip_id, user_id, payment_id) VALUES ($1, $2, $3)
       ON CONFLICT (clip_id, user_id) DO UPDATE SET payment_id = $3`,
      [clipId, userId, paymentId],
    );
  }

  async markUnlockPaid(clipId: string, userId: string) {
    await this.pool.query(`UPDATE answer_clip_unlocks SET paid = true WHERE clip_id = $1 AND user_id = $2`, [clipId, userId]);
  }

  async paidClipIds(userId: string, clipIds: string[]) {
    if (clipIds.length === 0) return new Set<string>();
    const { rows } = await this.pool.query<{ clip_id: string }>(
      `SELECT clip_id FROM answer_clip_unlocks WHERE user_id = $1 AND paid AND clip_id = ANY($2::uuid[])`,
      [userId, clipIds],
    );
    return new Set(rows.map((r) => r.clip_id));
  }

  async unlockCounts(clipIds: string[]) {
    if (clipIds.length === 0) return new Map<string, number>();
    const { rows } = await this.pool.query<{ clip_id: string; n: string }>(
      `SELECT clip_id, count(*) AS n FROM answer_clip_unlocks WHERE paid AND clip_id = ANY($1::uuid[]) GROUP BY clip_id`,
      [clipIds],
    );
    return new Map(rows.map((r) => [r.clip_id, Number(r.n)]));
  }
}
