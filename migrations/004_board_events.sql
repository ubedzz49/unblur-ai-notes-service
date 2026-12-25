-- The shared whiteboard of a 1:1 call, as a log of drawing changes with the time each happened,
-- so an answer clip can replay the board alongside its audio. Kept only as long as the session's
-- recording (the retention sweep in index.ts), unless a clip is being made from it.
CREATE TABLE IF NOT EXISTS board_events (
  id BIGSERIAL PRIMARY KEY,
  -- the call's LiveKit room; soft reference to resolution-service's booking
  room_name TEXT NOT NULL,
  booking_id UUID NOT NULL,
  author_user_id UUID NOT NULL,
  at TIMESTAMPTZ NOT NULL,
  -- the Excalidraw elements that changed at this moment
  elements JSONB NOT NULL
);
-- read a room's whole log in time order (clip maker), and group by room (sweep)
CREATE INDEX IF NOT EXISTS idx_board_events_room_at ON board_events (room_name, at);

-- where a clip's board replay is stored, when the session used the whiteboard
ALTER TABLE answer_clips ADD COLUMN IF NOT EXISTS board_storage_key TEXT NULL;
