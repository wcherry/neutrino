# Push notifications

**Issue:** #394. Browsers are done, and so is the server's side of the phones. The apps are left.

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

## Phones

Apple and Google take pushes only from an app's publisher. So there is one **relay**
(`push-relay/`, with its own README), run by whoever publishes the apps and holding their keys. A
Neutrino server with `PUSH_RELAY_URL` set asks it to wake a phone, and tells it the app and the
phone's push token: not who it is for or what about, and the relay keeps nothing. Without
`PUSH_RELAY_URL` a server offers phones no notifications, and `GET /push` says `phones: false`.

An app signs up with `POST /push/devices` and `{kind: "apns" | "fcm", address: <push token>, app:
<bundle id or package>, name}`, and keeps the token it gets back.

- **Android** gets a data message, wakes, calls `/push/fetch` and shows what comes back.
- **iOS** shows "You have something new" unless the app has a notification service extension, which
  calls `/push/fetch` and puts the real text in. The extension needs the token and the server's
  address, so both go in the shared Keychain group. The same extension must not touch the session.
- The calendar apps already schedule their own reminders on the phone. Once they sign up for pushes,
  a reminder must be shown once: drop the pushed one if the phone has scheduled it itself.

What is missing: an APNs key, a Firebase project, and the code in the apps.

## Rules

- **Types:** reminders, invitations, sharing, comments, access requests. Each can be turned off.
- **Quiet hours** hold back everything but reminders, whose time the user chose. When they end, the
  held messages are sent together.
- **Reminders** found more than 12 hours late (the server was down) are not sent. Nor are those of a
  deleted event or a hidden calendar; the phones do the same. A reminder on a repeating event is
  moved to the next time the event takes place (`recurrence-exceptions.md`).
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
