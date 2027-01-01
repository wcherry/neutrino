# The web app's session

| | Where | Lasts |
|---|---|---|
| Access token | `localStorage` (`access_token`) | 15 minutes |
| Refresh token | cookie `neutrino_session`: `HttpOnly`, `SameSite=Strict`, `Path=/api/v1/auth`, `Secure` over HTTPS | 7 days, renewed on every use |

The refresh token used to be in `localStorage` too, where any script running in the page could take
it and keep the account's session. Now such a script gets an access token that soon runs out.

- The web app sends `X-Session-Cookie: 1` with sign-in, refresh and sign-out. Then the server sets
  the cookie and leaves `refreshToken` out of the answer. Clients that don't send it (every phone and
  desktop app) see no change.
- The cookie counts only together with that header, which another site's page can't send.
- `Secure` follows the page's own address, so a home server without HTTPS still works.
- **Moving over:** a browser with a token in `localStorage` sends it at the next refresh and gets the
  cookie back. Nobody is signed out.
- **Signing out** calls `POST /api/v1/auth/logout`, which ends the session on the server. Before this
  the web app called that address but it didn't exist, so the token stayed valid until it expired.
- A web build made for another origin (`NEXT_PUBLIC_API_URL`) can't use the cookie and keeps the
  token in `localStorage`.

Code: `src/auth/session_cookie.rs`, `web/packages/api-core/src/client.ts`.

## Never in an address

Addresses end up in logs, histories and copied links, so the access token is never put in one:

- **WebSockets:** phone and desktop apps send `Authorization: Bearer <token>`. A browser can't, so it
  offers the subprotocols `neutrino` and `bearer.<token>`, and the server picks `neutrino`. Use
  `openSocket` on the web and `shared::auth::socket` on the server.
- **Pictures:** an `<img>` can't sign in either. `StoredImage` fetches the picture with the header and
  shows it from memory. Folder links pass it a loader that uses the link's own session.
- **Links with a password:** the browser opens the file itself, so the visitor's session also comes as
  an `HttpOnly` cookie, `neutrino_link`, sent only to that link's own addresses.
- **The request log** leaves out queries, which also hold password reset and invitation codes.

The server still accepts `?token=` for apps that haven't been updated. The browser tests fail if the
web app ever does it (`e2e/fixtures/base.ts`).
