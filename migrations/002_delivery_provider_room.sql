-- the video room a delivery's transcript comes from, so an admin retry can find it again
ALTER TABLE ai_notes_deliveries ADD COLUMN IF NOT EXISTS provider_room_id text;
