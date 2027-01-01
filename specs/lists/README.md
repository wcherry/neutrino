# Lists on phones

The Notes apps run an open list with the web's own code. The source is `phoneSession.ts` in
`web/apps/web/src/app/(apps)/lists/editor/`, over `live.ts`, `model.ts` and `relayClient.ts`. `engine.js` is that
code bundled as plain ES5: iOS runs it in JavaScriptCore, Android in Rhino. Merging two people's changes has to
come out the same everywhere, or their lists drift apart for good.

The list itself is described in `agent_docs/lists-app.md`.

## Changing the engine

1. Change the web's source. The types `Event` and `Command` in `phoneSession.ts` are the contract below.
2. `node web/scripts/build-list-engine.mjs` writes `engine.js`. A web unit test fails if it is out of date.
3. In each Notes app, `scripts/sync-list-engine.sh` copies it. Never edit the copies.

Write for ES5 plus `Map`, `Set`, `Promise` and ES6 string methods. The build turns syntax into ES5, but it can't
add what an engine lacks.

## Running it

One script engine for each open list. Before the script runs, define a global `NeutrinoHost` with three functions,
all of them on base64 text:

- `seal(plain)` and `open(sealed)`: encrypt and decrypt with the file's key, in the same form as a stored file.
  `open` gives `""` for what this key can't open.
- `random(n)`: `n` random bytes.

Then three calls, each of which answers a JSON array of commands to carry out in order:

- `NeutrinoLists.start(config)`: `{"id", "me": {"id", "name"}, "local": {"body", "dirty"} | null, "sync": false}`
- `NeutrinoLists.event(event)`: something happened.
- `NeutrinoLists.rest()`: call it after each of the other two, once promises have run. (Rhino needs
  `processMicrotasks()` first. JavaScriptCore runs them when a call returns.)

Make all calls from one thread. Never call in from inside a command: queue the event.

## Commands and events

| Command | The app | and then sends |
|---|---|---|
| `list` | shows `list`, with only the items in `visible`, in that order | |
| `state` | shows whether it is saved, who is here, what can be done | |
| `load` | reads the file's info, **then** its content, and decrypts it | `loaded`, or `loadFailed` |
| `save` | encrypts `body` and stores it, with `expectedContentVersion` = `contentVersion` | `saved`, or `saveFailed` |
| `keep` | encrypts `body` and puts it on the phone, with `dirty`. This is the next `local` | |
| `connect` | opens a WebSocket to `path`, with the access token | `socketOpen`, or `socketClosed` |
| `send`, `disconnect` | does that, if the socket is still open | |
| (a message arrives, or a socket closes) | | `socketText`, `socketClosed` |
| `timer`, `cancelTimer` | | `timer`, after `ms` |
| `notice` | shows `text` for a moment | |
| `closed` | lets go of the engine. With `dirty`, the copy on the phone has something to send | nothing more |

The app also sends `edit` for what someone does, `focus` when an item's details open or close, `online` when the
network or the app comes back, `pause` when the app is about to be suspended, and `close` when the list is left.

To send what waits in a list that isn't open, start it with `"sync": true`. It ends by itself.
Only one engine may have a list at a time, so wait for `closed` before starting another.
