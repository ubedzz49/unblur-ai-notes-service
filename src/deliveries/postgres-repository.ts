import { Pool } from "pg";
import {
  CreateDeliveryInput,
  Delivery,
  DeliveriesRepository,
  DeliveryStatus,
  ReferenceType,
} from "./repository.js";

interface DeliveryRow {
  id: string;
  user_id: string;
  reference_type: ReferenceType;
  reference_id: string;
  transcript_text: string | null;
  notes_text: string | null;
  status: DeliveryStatus;
  sent_at: string | null;
  created_at: string;
  provider_room_id: string | null;
}

function toDelivery(row: DeliveryRow): Delivery {
  return {
    id: row.id,
    userId: row.user_id,
    referenceType: row.reference_type,
    referenceId: row.reference_id,
    transcriptText: row.transcript_text,
    notesText: row.notes_text,
    status: row.status,
    sentAt: row.sent_at,
    createdAt: row.created_at,
    providerRoomId: row.provider_room_id ?? null,
  };
}

export class PostgresDeliveriesRepository implements DeliveriesRepository {
  constructor(private readonly pool: Pool) {}

  async findOrCreate(input: CreateDeliveryInput): Promise<Delivery> {
    // ON CONFLICT DO NOTHING + a follow-up select rather than a raw catch on the unique
    // violation -- avoids a round trip through an exception for what's a routine, expected path
    // (a session's trigger firing more than once), same idempotency shape as the retry logic
    // elsewhere in this org
    const inserted = await this.pool.query<DeliveryRow>(
      `INSERT INTO ai_notes_deliveries (user_id, reference_type, reference_id, provider_room_id)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, reference_type, reference_id) DO NOTHING
       RETURNING *`,
      [input.userId, input.referenceType, input.referenceId, input.providerRoomId ?? null],
    );
    if (inserted.rows[0]) return toDelivery(inserted.rows[0]);

    // the row exists already: fill in the room id if it arrived only now
    const { rows } = await this.pool.query<DeliveryRow>(
      `UPDATE ai_notes_deliveries SET provider_room_id = COALESCE(provider_room_id, $4)
       WHERE user_id = $1 AND reference_type = $2 AND reference_id = $3 RETURNING *`,
      [input.userId, input.referenceType, input.referenceId, input.providerRoomId ?? null],
    );
    return toDelivery(rows[0]);
  }

  async getById(id: string): Promise<Delivery | null> {
    const { rows } = await this.pool.query<DeliveryRow>("SELECT * FROM ai_notes_deliveries WHERE id = $1", [id]);
    return rows[0] ? toDelivery(rows[0]) : null;
  }

  async listByUser(userId: string): Promise<Delivery[]> {
    const { rows } = await this.pool.query<DeliveryRow>(
      "SELECT * FROM ai_notes_deliveries WHERE user_id = $1 ORDER BY created_at DESC",
      [userId],
    );
    return rows.map(toDelivery);
  }

  async findTranscript(referenceType: ReferenceType, referenceId: string): Promise<string | null> {
    const { rows } = await this.pool.query<{ transcript_text: string }>(
      `SELECT transcript_text FROM ai_notes_deliveries
       WHERE reference_type = $1 AND reference_id = $2 AND transcript_text IS NOT NULL
       LIMIT 1`,
      [referenceType, referenceId],
    );
    return rows[0]?.transcript_text ?? null;
  }

  async listSent(userId: string, limit: number): Promise<Delivery[]> {
    const { rows } = await this.pool.query<DeliveryRow>(
      `SELECT * FROM ai_notes_deliveries WHERE user_id = $1 AND status = 'sent' ORDER BY created_at DESC LIMIT $2`,
      [userId, limit],
    );
    return rows.map(toDelivery);
  }

  async listAll(status?: DeliveryStatus): Promise<Delivery[]> {
    const { rows } = status
      ? await this.pool.query<DeliveryRow>(
          "SELECT * FROM ai_notes_deliveries WHERE status = $1 ORDER BY created_at DESC",
          [status],
        )
      : await this.pool.query<DeliveryRow>("SELECT * FROM ai_notes_deliveries ORDER BY created_at DESC");
    return rows.map(toDelivery);
  }

  async markGenerated(id: string, transcriptText: string, notesText: string): Promise<Delivery | null> {
    const { rows } = await this.pool.query<DeliveryRow>(
      `UPDATE ai_notes_deliveries SET transcript_text = $2, notes_text = $3, status = 'generated'
       WHERE id = $1 RETURNING *`,
      [id, transcriptText, notesText],
    );
    return rows[0] ? toDelivery(rows[0]) : null;
  }

  async markSent(id: string): Promise<Delivery | null> {
    const { rows } = await this.pool.query<DeliveryRow>(
      `UPDATE ai_notes_deliveries SET status = 'sent', sent_at = now() WHERE id = $1 RETURNING *`,
      [id],
    );
    return rows[0] ? toDelivery(rows[0]) : null;
  }

  async markFailed(id: string): Promise<Delivery | null> {
    const { rows } = await this.pool.query<DeliveryRow>(
      `UPDATE ai_notes_deliveries SET status = 'failed' WHERE id = $1 RETURNING *`,
      [id],
    );
    return rows[0] ? toDelivery(rows[0]) : null;
  }
}
