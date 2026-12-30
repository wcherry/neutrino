# Sign-in limits

Status: **server and web done.** Code: `src/auth/attempts.rs`.

Repeated wrong passwords or two-factor codes have to wait. Always on, nothing to configure, and
never permanent: the longest wait is 15 minutes.

## What is counted

| Run of wrong tries | Free tries | Stops |
|---|---|---|
| One account from one address | 5 | Guessing at a password or code |
| One address, over all accounts | 50 | A list of leaked passwords tried on everyone |
| One account, from all addresses | 50 | Guesses spread over many machines |

After the free tries the next waits 30 seconds, then twice as long after each wrong one, up to 15
minutes. The answer is **429 `TOO_MANY_ATTEMPTS`**, and its message says how long. A refused try is
not checked and doesn't count. A run is forgotten an hour after its last wrong try.

- **The owner isn't kept out.** The third limit is the one an outsider could use against somebody, so
  it isn't asked of an address the account has a session from. Resetting the password by email
  doesn't pass through it either, unless the account also needs a code.
- **A right password with the code still to come** neither counts nor clears anything. Only a
  complete sign-in ends an account's runs, and it never ends the address's own.
- **Unknown emails count as real ones do**, so a 429 doesn't say an account exists.
- Tries are counted before the check, so many at once can't slip in under the limit.
- Counts are kept in memory, per process: a restart clears them.

## Where

Sign-in, changing a password, resetting one (the code), and turning two-factor on or off all share
the counts. OAuth has no check of its own; the apps sign in through `/auth/login` first. App
passwords (CalDAV) keep their own (`caldav.md`).

## Behind a proxy

Set `CLIENT_IP_HEADER` (`signup-abuse-protection.md`). Without it every request seems to come from
the proxy. The server notices that (a private peer with a forwarding header) and then counts per
account only, because otherwise one person's wrong guesses would keep everybody out. It logs a
warning once.

## The administrator's lockout

`lockoutThreshold` in the password policy is separate and unchanged: off by default, and when set, an
account stays locked until an administrator or a password reset opens it. Wrong two-factor codes now
count towards it, and the count is cleared only by a complete sign-in. Anyone who knows an email can
lock that account with it, which is why it stays off by default.
