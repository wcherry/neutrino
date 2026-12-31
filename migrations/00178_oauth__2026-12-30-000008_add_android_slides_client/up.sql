-- Register the Neutrino Slides Android app as an OAuth client. Its client id is declared in
-- neutrino_shared_android (`NeutrinoApps.slides`); without this row its sign-in is rejected as an
-- unknown client.
INSERT OR IGNORE INTO oauth_clients (id, name, redirect_uris)
VALUES ('neutrino-slides-android', 'Neutrino Slides Android', '["neutrino://oauth/callback"]');
