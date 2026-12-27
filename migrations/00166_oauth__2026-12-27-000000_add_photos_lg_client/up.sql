-- Register Neutrino Photos for LG TVs as an OAuth client (agent_docs/photos-lg-tv.md). Its client id
-- is declared in web/apps/photos-lg and allowed as a pairing target in neutrino_shared_ios
-- (`TVPairing`); without this row a phone cannot authorise the TV.
INSERT OR IGNORE INTO oauth_clients (id, name, redirect_uris)
VALUES ('neutrino-photos-lg', 'Neutrino Photos LG', '["neutrino://oauth/callback"]');
