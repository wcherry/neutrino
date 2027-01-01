-- The tables come back empty; what they held is gone.
CREATE TABLE faces (
    id                  TEXT NOT NULL PRIMARY KEY,
    photo_id            TEXT NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
    bounding_box        TEXT NOT NULL,
    thumbnail           TEXT,
    thumbnail_mime_type TEXT,
    person_id           TEXT,
    embedding           TEXT,
    created_at          TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_faces_photo_id ON faces (photo_id);

CREATE TABLE persons (
    id TEXT NOT NULL PRIMARY KEY,
    user_id TEXT NOT NULL,
    cover_face_id TEXT,
    cover_thumbnail TEXT,
    cover_thumbnail_mime_type TEXT,
    face_count INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_persons_user_id ON persons (user_id);

ALTER TABLE persons ADD COLUMN name TEXT;

CREATE TABLE face_suggestions (
    id          TEXT NOT NULL PRIMARY KEY,
    face_id     TEXT NOT NULL,
    person_id   TEXT NOT NULL,
    confidence  REAL NOT NULL,
    status      TEXT NOT NULL DEFAULT 'pending',
    created_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_face_suggestions_face_id ON face_suggestions (face_id);
CREATE UNIQUE INDEX idx_face_suggestions_face_person ON face_suggestions (face_id, person_id);

CREATE TABLE training_signals (
    id TEXT NOT NULL PRIMARY KEY,
    user_id TEXT NOT NULL,
    face_id TEXT NOT NULL,
    person_id TEXT NOT NULL,
    action TEXT NOT NULL CHECK(action IN ('accepted', 'rejected')),
    processed INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_training_signals_user_id ON training_signals(user_id);
CREATE INDEX idx_training_signals_processed ON training_signals(processed);

CREATE TABLE user_recognition_thresholds (
    user_id TEXT NOT NULL PRIMARY KEY,
    auto_tag_threshold REAL NOT NULL DEFAULT 0.30,
    suggest_threshold REAL NOT NULL DEFAULT 0.55,
    total_accepts INTEGER NOT NULL DEFAULT 0,
    total_rejects INTEGER NOT NULL DEFAULT 0,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
