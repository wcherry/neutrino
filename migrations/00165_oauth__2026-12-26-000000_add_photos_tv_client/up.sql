-- Register Neutrino Photos for TV as an OAuth client (agent_docs/photos-tv.md). Its client id is
-- declared in neutrino_shared_android (`NeutrinoApps.photosTv`) and allowed as a pairing target in
-- neutrino_shared_ios (`TVPairing`); without this row a phone cannot authorise a TV.
INSERT OR IGNORE INTO oauth_clients (id, name, redirect_uris)
VALUES ('neutrino-photos-tv', 'Neutrino Photos TV', '["neutrino://oauth/callback"]');
