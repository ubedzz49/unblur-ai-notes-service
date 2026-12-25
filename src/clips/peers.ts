import { InternalHttpClient } from "../http/internal-client.js";

// The other services an answer clip needs, each behind a small interface so the clip code and
// its tests don't depend on HTTP.

export interface SessionInfo {
  id: string;
  doubtId: string;
  posterUserId: string;
  resolverUserId: string;
  providerRoomId: string | null;
  status: string;
  completedAt?: string | null;
}

export interface DoubtInfo {
  id: string;
  title: string;
  description: string | null;
  expertiseLevelIds: string[];
}

export interface PaymentInfo {
  id: string;
  userId: string;
  status: string;
  type: string;
  referenceId: string;
}

export interface Sessions {
  get(bookingId: string): Promise<SessionInfo | null>;
}

export interface Doubts {
  get(doubtId: string): Promise<DoubtInfo | null>;
}

export interface ClipSearch {
  index(clipId: string, text: string, expertiseLevelIds: string[]): Promise<void>;
  remove(clipId: string): Promise<void>;
  search(text: string, expertiseLevelIds: string[], limit: number): Promise<string[]>;
}

export interface ClipPayments {
  // starts the payment for an unlock; the learner then confirms it on the payment page
  collect(input: { userId: string; amountCents: number; unlockKey: string; helperUserId: string }): Promise<string>;
  get(paymentId: string): Promise<PaymentInfo | null>;
}

function notFoundAsNull(err: unknown): null {
  if ((err as { status?: number }).status === 404) return null;
  throw err;
}

export class HttpSessions extends InternalHttpClient implements Sessions {
  constructor(baseUrl = process.env.RESOLUTION_SERVICE_URL ?? "") {
    super(baseUrl);
  }
  get(bookingId: string) {
    return this.getJson<SessionInfo>(`/internal/bookings/${encodeURIComponent(bookingId)}`).catch(notFoundAsNull);
  }
}

export class HttpDoubts extends InternalHttpClient implements Doubts {
  constructor(baseUrl = process.env.DOUBT_SERVICE_URL ?? "") {
    super(baseUrl);
  }
  get(doubtId: string) {
    return this.getJson<DoubtInfo>(`/doubts/${encodeURIComponent(doubtId)}`).catch(notFoundAsNull);
  }
}

export class HttpClipSearch extends InternalHttpClient implements ClipSearch {
  constructor(baseUrl = process.env.MATCHING_SERVICE_URL ?? "") {
    // embedding the query can take a few seconds on a local model
    super(baseUrl, { timeoutMs: 15_000 });
  }
  async index(clipId: string, text: string, expertiseLevelIds: string[]) {
    await this.putJson(`/internal/clips/${clipId}`, { text, expertiseLevelIds });
  }
  async remove(clipId: string) {
    await this.deleteJson(`/internal/clips/${clipId}`);
  }
  async search(text: string, expertiseLevelIds: string[], limit: number) {
    const res = await this.postJson<{ matches: { clipId: string }[] }>("/internal/clips/search", { text, expertiseLevelIds, limit });
    return res.matches.map((m) => m.clipId);
  }
}

export class HttpClipPayments extends InternalHttpClient implements ClipPayments {
  constructor(baseUrl = process.env.PAYMENT_SERVICE_URL ?? "") {
    super(baseUrl, { timeoutMs: 8000 });
  }
  async collect(input: { userId: string; amountCents: number; unlockKey: string; helperUserId: string }) {
    const res = await this.postJson<{ paymentId: string }>("/internal/payments/collect", {
      userId: input.userId,
      amountCents: input.amountCents,
      type: "answer_clip",
      referenceType: "clip_purchase",
      referenceId: input.unlockKey,
      recipientUserId: input.helperUserId,
    });
    return res.paymentId;
  }
  get(paymentId: string) {
    return this.getJson<PaymentInfo>(`/internal/payments/${encodeURIComponent(paymentId)}`).catch(notFoundAsNull);
  }
}

// test fakes

export class FakeSessions implements Sessions {
  sessions = new Map<string, SessionInfo>();
  async get(id: string) {
    return this.sessions.get(id) ?? null;
  }
}

export class FakeDoubts implements Doubts {
  doubts = new Map<string, DoubtInfo>();
  async get(id: string) {
    return this.doubts.get(id) ?? null;
  }
}

export class FakeClipSearch implements ClipSearch {
  indexed = new Map<string, { text: string; levels: string[] }>();
  async index(clipId: string, text: string, levels: string[]) {
    this.indexed.set(clipId, { text, levels });
  }
  async remove(clipId: string) {
    this.indexed.delete(clipId);
  }
  // shares a level and a word longer than four letters
  async search(text: string, levels: string[], limit: number) {
    const words = new Set(text.toLowerCase().split(/\W+/).filter((w) => w.length > 4));
    return [...this.indexed.entries()]
      .filter(([, c]) => c.levels.some((l) => levels.includes(l)) && c.text.toLowerCase().split(/\W+/).some((w) => words.has(w)))
      .map(([id]) => id)
      .slice(0, limit);
  }
}

export class FakeClipPayments implements ClipPayments {
  payments = new Map<string, PaymentInfo>();
  collected: { userId: string; amountCents: number; unlockKey: string; helperUserId: string }[] = [];
  async collect(input: { userId: string; amountCents: number; unlockKey: string; helperUserId: string }) {
    this.collected.push(input);
    const id = `pay-${this.collected.length}`;
    this.payments.set(id, { id, userId: input.userId, status: "pending", type: "answer_clip", referenceId: input.unlockKey });
    return id;
  }
  async get(id: string) {
    return this.payments.get(id) ?? null;
  }
  complete(id: string) {
    const p = this.payments.get(id);
    if (p) this.payments.set(id, { ...p, status: "completed" });
  }
}
