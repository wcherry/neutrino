-- A photo backup asks which of the device's photos are uploaded already, a batch at a time.
CREATE INDEX IF NOT EXISTS idx_files_import_source ON files (user_id, import_source) WHERE import_source IS NOT NULL;
