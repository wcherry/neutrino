-- Where a CalDAV server keeps the event (its path): the server is asked for it by that, not by its
-- UID. NULL for the providers that are asked by id.
ALTER TABLE calendar_links ADD COLUMN href TEXT;
