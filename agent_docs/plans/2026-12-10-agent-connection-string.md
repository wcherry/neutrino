# Plan: Access token connection string

## Summary
An agent given a Drive-scoped access token needs three things from the owner: the token, the API
address and the agent key file. The "token created" panel now also shows one **connection string**
(`ntpc1_` + base64url JSON) that carries all three plus the Drive folders the token can use, so an
agent (first: the Jeeves assistant) is set up with a single paste. Web only; no server or
wire-format change.

## Affected Repos
- neutrino — `web/apps/web` Settings → Access tokens panel; `agent_docs/personal-access-tokens.md`.

## Tasks
1. `settings/agentConnection.ts`: build and parse the string; derive folders from the scopes.
2. `AccessTokensSection.tsx`: show it under the token with a copy button; copying counts as saving the key.
3. `CalendarAppsSection.tsx` `Detail`: optional `onCopy`.
4. Docs: the format in `personal-access-tokens.md` §7.

## Test Plan
- Unit (vitest): round trip with and without a key, non-ASCII, rejection of non-strings, folders
  from scopes; the panel shows a string that decodes to the token, API, key and folder, and copying
  it lets Done close without the key-file warning.
- E2E: skipped. The panel is covered by the component test, and nothing server-side changed.

## Open Questions
None.
