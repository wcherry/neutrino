-- The people in somebody's photos, sealed (agent_docs/faces-on-device.md).
--
-- Faces are found and grouped on the user's own device. What comes out (where each face is, which
-- faces are the same person, the names) is one document per account, encrypted there with a fresh
-- key that is sealed to the user's public key. The bytes are in the private store; this row says
-- which version they are and holds the sealed key. The server can open neither.
--
-- `version` is what a write must name, so two devices cannot overwrite each other's work.
CREATE TABLE photo_people (
    user_id     TEXT PRIMARY KEY NOT NULL,
    version     INTEGER NOT NULL,
    size_bytes  BIGINT NOT NULL,
    wrapped_key TEXT NOT NULL,
    -- Which of the user's keys `wrapped_key` is sealed to, so it still opens after a key change.
    key_version INTEGER NOT NULL,
    updated_at  TEXT NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

-- Registering a photo queued these two for a worker that has never had a handler for either.
DELETE FROM worker_jobs WHERE job_type IN ('face_detect', 'thumbnail');
