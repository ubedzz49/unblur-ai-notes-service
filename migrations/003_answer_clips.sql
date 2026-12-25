-- Answer clips: a short piece of a 1:1 session's recording, the moment the doubt was answered,
-- shared with consent from both sides so the next learner with the same doubt can unlock it.
CREATE TABLE IF NOT EXISTS answer_clips (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- one clip per session; soft references to resolution-service / doubt-service / user-service
  booking_id UUID NOT NULL UNIQUE,
  doubt_id UUID NOT NULL,
  learner_user_id UUID NOT NULL,
  helper_user_id UUID NOT NULL,
  provider_room_id TEXT NULL,
  expertise_level_ids UUID[] NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'processing'
    CHECK (status IN ('processing', 'published', 'failed', 'withdrawn')),
  title TEXT NULL,
  summary TEXT NULL,
  start_seconds NUMERIC NULL,
  end_seconds NUMERIC NULL,
  storage_key TEXT NULL,
  price_cents INTEGER NOT NULL DEFAULT 1000 CHECK (price_cents >= 0),
  failure_reason TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_at TIMESTAMPTZ NULL
);
-- "my clips" for either side of the session
CREATE INDEX IF NOT EXISTS idx_answer_clips_helper ON answer_clips (helper_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_answer_clips_learner ON answer_clips (learner_user_id, created_at DESC);

-- who unlocked which clip; payment_id is the payment-service payment for it
CREATE TABLE IF NOT EXISTS answer_clip_unlocks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  clip_id UUID NOT NULL REFERENCES answer_clips(id) ON DELETE CASCADE,
  user_id UUID NOT NULL,
  payment_id TEXT NULL,
  paid BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (clip_id, user_id)
);
-- the unique (clip_id, user_id) serves "did this person unlock this clip"; this one serves
-- "which of these clips has this person unlocked" for search results
CREATE INDEX IF NOT EXISTS idx_answer_clip_unlocks_user ON answer_clip_unlocks (user_id) WHERE paid;

-- Deliveries: lists are per person, newest first, so (user_id, created_at) serves both the
-- filter and the sort; a clip looks up a session's transcript by reference; the status index
-- only ever needs the rows still waiting or failed (admin list), not the sent majority.
CREATE INDEX IF NOT EXISTS idx_ai_notes_deliveries_user_created ON ai_notes_deliveries (user_id, created_at DESC);
DROP INDEX IF EXISTS idx_ai_notes_deliveries_user;
CREATE INDEX IF NOT EXISTS idx_ai_notes_deliveries_reference ON ai_notes_deliveries (reference_type, reference_id);
