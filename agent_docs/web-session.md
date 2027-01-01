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
