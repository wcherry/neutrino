DROP TABLE calendar_links;
ALTER TABLE calendar_connections DROP COLUMN write_error;
ALTER TABLE calendar_connections DROP COLUMN pushed_at;
ALTER TABLE calendar_connections DROP COLUMN can_write;
ALTER TABLE calendar_connections DROP COLUMN two_way;
