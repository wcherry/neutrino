# Security headers and cross-origin access

Code: `src/shared/security_headers.rs`, applied to every answer in `src/main.rs`.

| Header | Value | Where |
|---|---|---|
| `Content-Security-Policy-Report-Only` | the page policy below | pages |
| `Content-Security-Policy` | `frame-ancestors 'self'; base-uri 'self'` | pages, `/swagger-ui`, `/dav` |
| `Content-Security-Policy` | show itself, run nothing | `/api/…` |
| `X-Frame-Options` | `SAMEORIGIN` | all |
| `X-Content-Type-Options` | `nosniff` | all |
| `Referrer-Policy` | `strict-origin-when-cross-origin` | all |
| `Strict-Transport-Security` | 180 days, this host only | all, when `PUBLIC_URL` is `https://` |

## The page policy

What it protects against is somebody's text becoming code that reads what the page decrypted. So
scripts are the strict part:

- the app's own files, and each page's own inline scripts by hash, worked out as the page is sent;
- WebAssembly (`wasm-unsafe-eval`), for the encryption and HEIC;
- Cloudflare Turnstile on the sign-up page.

No `unsafe-inline`, no `unsafe-eval`. Uploaded files share the origin, so the API also refuses to
answer a request a browser makes for a script or worker (`Sec-Fetch-Dest`).

Pictures, media and requests may go to any site. Documents and slides hold addresses people chose,
and "insert from a URL" downloads from wherever it points. The policy is therefore not a barrier to
sending data out; it is one to foreign code running at all. Inline styles are allowed, because the
editors depend on them.

**It only reports for now.** Browsers send what it would have blocked to `POST /api/v1/csp-report`,
and the server logs each different problem once: `content policy: script-src-elem blocked
https://… on /docs`. Only the first part of the page's address and the blocked host are kept, since
a full address can be a share link. To enforce it, set `ENFORCE_PAGE_POLICY` to `true`.

### When adding something

- An inline script in a page is fine if it is in the exported HTML. One written at run time is not,
  nor is an `onclick="…"` attribute or a library that uses `eval`. Many have a second build without
  it, as `heic-to/csp` does.
- A new outside player goes in `frame-src`.
- Any violation fails a browser test (`e2e/fixtures/base.ts`).
- `scripts/join-inline-scripts.mjs` joins each page's inline scripts after the build. Otherwise the
  hashes push the headers past the 4 KB nginx allows by default.

## Which sites may read the API

Pages on `PUBLIC_URL`, on any origin in `CORS_ALLOWED_ORIGINS` (separated by commas), and apps loaded
from a file (`null`, `file://`), which is what Photos for LG TVs is. Before this, any site could.
Cookies are never allowed along, and everything but sign-in needs a token.

Pages opened at the server's other addresses, such as an IP on the local network, are same-origin
and unaffected. The phone and desktop apps aren't pages, so none of this applies to them.
