-- How long before the event a reminder linked to a repeating event goes off, in seconds (negative:
-- after it starts). NULL until the server has worked it out, and for every other reminder.
ALTER TABLE reminders ADD COLUMN lead_seconds BIGINT;
