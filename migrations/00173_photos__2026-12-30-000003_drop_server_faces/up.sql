-- Deletes the server's readable record of who is in people's photos (agent_docs/faces-on-device.md).
--
-- People are found on the user's device now and kept sealed in `photo_people`. The web app copied
-- what was here into that the first time each user opened Photos. Names not copied by then are lost,
-- so this must not run until the query in that document says nobody is left.

-- The albums made for a named person carry the name in their title. The web shows these from the
-- sealed record. Albums people made themselves have no person_id and stay.
DELETE FROM album_photos WHERE album_id IN (SELECT id FROM albums WHERE person_id IS NOT NULL);
DELETE FROM albums WHERE person_id IS NOT NULL;

DROP TABLE face_suggestions;
DROP TABLE training_signals;
DROP TABLE user_recognition_thresholds;
DROP TABLE faces;
DROP TABLE persons;

DELETE FROM worker_jobs WHERE job_type = 'face_scan';
