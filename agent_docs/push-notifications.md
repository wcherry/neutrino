# Push notifications

**Issue:** #394. Browsers are done. The phone apps need the relay (below).

## How a message travels

1. Something happens: a reminder is due, or a notification goes into the inbox.
2. The server writes a row in `push_messages` for the user, if they have a device and want that type.
3. Every three seconds `src/push/sender.rs` looks for devices with messages they haven't been told
   of, and sends each **one empty push**.
4. The device wakes, calls `POST /api/v1/push/fetch` with its own token, and shows what comes back.

So Google, Apple, Mozilla and Microsoft learn that a device has news, and nothing else. The token
only fetches notifications; it isn't a session. The server keeps its hash.

| Part | Where |
|---|---|
| Devices, messages, settings, quiet hours | `src/push/store.rs`, migration `00175` |
| Who may be sent to, retries | `src/push/sender.rs` |
| The server's signing key (VAPID) | `src/push/vapid.rs`, made on first use and kept in `server_keys` |
| Reminders | `src/calendar/reminder_engine` |
| Everything else | `NotificationService`, with the same wording and link as the email |
| Browser | `web/apps/web/public/sw.js`, `src/lib/push.ts`, Settings → Notifications |

## Rules

- **Types:** reminders, invitations, sharing, comments, access requests. Each can be turned off.
- **Quiet hours** hold back everything but reminders, whose time the user chose. When they end, the
  held messages are sent together.
- **Reminders** found more than 12 hours late (the server was down) are not sent. Nor are those of a
  deleted event or a hidden calendar; the phones do the same. A reminder on a repeating event fires
  once, at its own time, as it does on the phones.
- **A browser belongs to whoever signed in on it last.** Signing out removes it, and so does
  anything that ends every session: signing out everywhere, a password reset, a disabled account.
- **Endpoints are an allow-list.** A push endpoint is a URL the client gives and the server sends
  requests to, so only the browser makers' push services are accepted. `PUSH_ENDPOINT_HOSTS` (hosts,
  separated by commas) adds others. Redirects are not followed.
- A push service answering 404 or 410 means the browser unsubscribed: the device is removed. Other
  failures are tried six times over about six hours, then wait for the next message.
- Messages nobody fetched are deleted after three days.

The site has to be served over HTTPS; browsers offer no push without it. On iPhone and iPad it only
works for a web app added to the Home Screen.

If the database is lost, so is the signing key, and every browser has to be signed up again.
