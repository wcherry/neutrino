# Push relay

Apple and Google only take pushes from whoever publishes an app. Someone who hosts their own
Neutrino server installs the published apps but doesn't have the publisher's keys, so their server
asks this relay, which the publisher runs.

The relay is told an app and a device's push token, and nothing else: no account, no server name,
no text. What it sends on is always the same: "You have something new." The app then fetches the
notification from its own server. The relay stores nothing and never logs a token.

## Run it

```sh
docker build -f push-relay/Dockerfile -t neutrino-push-relay .   # from the repository's root
docker run -p 8090:8090 --env-file relay.env -v /path/to/keys:/keys:ro neutrino-push-relay
```

Put it behind HTTPS, then give each Neutrino server `PUSH_RELAY_URL=https://push.example.org`.

| Variable | |
|---|---|
| `APNS_KEY_FILE` | The `.p8` key from Apple Developer → Certificates, IDs & Profiles → Keys, with Apple Push Notifications service on |
| `APNS_KEY_ID`, `APNS_TEAM_ID` | The key's id, and the team's |
| `APNS_TOPICS` | The apps that may be sent to: `com.neutrino.calendar,com.neutrino.drive` |
| `APNS_SANDBOX` | `1` for apps run from Xcode. TestFlight and App Store apps need it off |
| `FCM_KEY_FILE` | The service account's JSON key, from Firebase → Project settings → Service accounts |
| `CLIENT_IP_HEADER` | The header your proxy puts the caller's address in, such as `X-Real-IP`. Without it, everyone behind the proxy shares one limit |
| `PORT` | 8090 |

Either half can be left out. Keep both key files out of the repository.

## The request

`POST /v1/push` with `{"platform": "apns" | "fcm", "app": "com.neutrino.calendar", "token": "…"}`

| Answer | |
|---|---|
| 202 | Handed to Apple or Google |
| 400 | Not an app or platform this relay serves, or not a token |
| 410 | The app was removed from the device. Forget the token |
| 429 | Too many: 20 a minute for a device, 600 a minute for a caller |
| 502 | Apple or Google refused or couldn't be reached. Try later |

There is no sign-in: a device's token is itself a secret between the device and its server, and the
worst anyone can do with one is make it say "You have something new" twenty times a minute.
