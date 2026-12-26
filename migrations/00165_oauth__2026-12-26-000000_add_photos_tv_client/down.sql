-- Authorization codes reference the client, so they go first.
DELETE FROM oauth_authorization_codes WHERE client_id = 'neutrino-photos-tv';
DELETE FROM oauth_clients WHERE id = 'neutrino-photos-tv';
