-- Every photo and Drive listing asks which photos are locked. There are few, so this answers from
-- those rows alone.
CREATE INDEX IF NOT EXISTS idx_photos_locked ON photos (user_id, file_id) WHERE is_locked <> 0;
