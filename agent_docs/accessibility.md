# Accessibility of the web app

The target is WCAG 2.2, level AA, for every core workflow (#124). The phone and desktop apps are at the end (#406).

## Core workflows

Each has to work with the keyboard alone, and show where the focus is at every step:

- sign in, register, reset a password
- find, open, rename, share, download, move and delete a file; upload; change folder
- write a document; open every editor's menus and dialogs
- add an event and a reminder
- change settings, delete the account

## What checks it

| Check | What it holds | Runs |
|---|---|---|
| `e2e/tests/cross-cutting/accessibility-scan.spec.ts` | axe-core (WCAG A and AA rules, 2.0 to 2.2) over the public pages, 26 screens, 7 editors, and 12 menus and dialogs, in every look, light and dark. Tab reaches things, shows a ring on each, and gets stuck nowhere. Each browser tab is named for what it shows. | public pages, Classic light and Blended Flow dark on every pull request; the rest, tagged `@full`, with the whole browser suite |
| `e2e/tests/cross-cutting/accessibility.spec.ts` | with key presses only: sign in; skip to the content; rename, share, preview and delete a file; write a document and use its menu; add an event | every pull request |
| `web/apps/web/src/__tests__/themeContrast.test.ts` | text, accent and status colours of all eight themes against every surface they are drawn on, 4.5:1 | every pull request |
| `accent.test.ts`, `src/branding/color.rs` | a custom or brand accent is made dark or light enough, with text on it that can be read | every pull request |

## How it is built

- **Colour.** Text on an accent fill is `--color-text-on-accent`, never white: the dark themes' accents
  are light. A filled danger, success or warning is `--color-…-solid`. Fixed `--palette-…` colours are for
  things that are the same in every theme (paper, sheet cells, canvases), not for the interface.
- **Focus.** `tokens/src/a11y.css` draws the ring on every control and brings out one that is hidden
  until the pointer is over it. Don't write `outline: none` for a control without a replacement.
- **Menus and dialogs.** `packages/commands/src/menus.ts` handles both for the whole app. Anything with
  `role="menu"` and `role="menuitem"` gets arrow keys, Home, End and first letters; anything with
  `aria-modal="true"` gets the focus when it opens, keeps Tab inside and gives the focus back. A component
  has to set the roles, and close on Escape with `useDismiss`.
- **Tab in an editor.** Where Tab types or indents, Escape hands the next Tab back to the browser.
- **Names.** Every field has a `<label htmlFor>` or an `aria-label`. A control with visible text is named
  by that text, so that someone using speech can say what they see.
- **Page titles.** `lib/pageTitle.ts`. An editor calls `useFileTitle`.

## Known gaps

Severity: *high* stops someone finishing a core workflow, *medium* makes it hard, *low* is a nuisance.

| Gap | Severity | Target |
|---|---|---|
| No one has yet gone through the app with VoiceOver or NVDA. The checks above can't tell whether what is announced makes sense. | high until done | 2027-01-31 |
| Slides, Diagrams and Drawings: objects on the canvas can't be selected, moved or read from the keyboard or by a screen reader. Creating a deck and its text boxes needs a pointer. | high | 2027-04-30 |
| Sheets: the grid isn't exposed as a table, so a screen reader doesn't announce the cell, its row and its column as the selection moves. Keyboard editing works. | high | 2027-03-31 |
| Photos: a face or an object in the photo editor can only be marked with a pointer. | medium | 2027-04-30 |
| A calendar event, a slide or a layer is reordered or moved by dragging; events can also be moved by editing their times. | medium | 2027-04-30 |
| An event or team colour chosen by a person can be too light for the white text on it. | medium | 2027-02-28 |
| Another person's edit in a live document isn't announced. | low | 2027-04-30 |

The dates are proposals until the owner confirms them.

## Checking by hand

With VoiceOver (Safari) and NVDA (Firefox), do each core workflow above with the screen off. Note anything
that is announced without a name, announced twice, or not announced at all: errors in a form, a finished
save, an upload's progress, a new notification. Then zoom to 200% and 400% and do it again looking.

## Phones and desktops

The target is the same: each app's main tasks work with VoiceOver, TalkBack or Narrator, at the largest
text size, and with motion reduced.

### What checks it

| App | Check | How to run it |
|---|---|---|
| iPhone | `NeutrinoAudit` (in `neutrino_shared_ios`), Apple's accessibility audit over sign-in, registration, the key screens and every tab, at the usual and the largest text size. Each app has a `Neutrino<App>Audit` target of a few lines. | Its own scheme, apart from the unit tests: `TEST_RUNNER_AUDIT_SERVER=http://localhost:8080 xcodebuild test -scheme Neutrino<App>Audit …`, on a simulator where the app isn't signed in. Without a server only the screens before sign-in are checked |
| Sheets and Slides, iPhone and Android | Unit tests of what the drawn grid and the slide say, and of the actions that replace dragging | with the app's tests |
| Windows | axe over every screen and dialog, light, dark and at twice the size; tabs and dialogs by key press | `npm test` in `app/` |
| Android, Mac | Android's lint, and nothing more. Neither has a system audit that a test can call as simply. | |

The iPhone audit attaches a screenshot of every screen. Look at them: it can't see an icon drawn over a
word, and its check for cut-off text reported so many rows that fit that it is turned off.

### How it is built

- **The grid and the slide are drawn by hand,** so nothing in them exists for a screen reader unless we add
  it. `GridAccessibility.swift` and `GridSemantics.kt` lay an item over each visible cell and header;
  `ElementAccessibility.swift` does it for a slide's objects. Whatever takes a drag (fill, move, resize)
  is also an action on the item.
- **Codes** (the recovery kit, a pairing number) are read character by character: `.accessibleCode`,
  `spelledOut()`.
- **Large text.** Names wrap instead of ending in "…": `lineLimitUnlessLarge(_:)`, `linesUnlessLarge()`.
  A centred column goes in `CenteredScrollView`, or its button ends up off the screen.
- **One item for each row.** A switch, checkbox or radio button takes its row's label, and the row takes
  the tap. A row that can be tapped is a `Button`, never a tap gesture.
- **Colour.** An app's accent as text comes from `NeutrinoBrand`, which makes it readable on the background.
- **Motion.** On an iPhone, `accessibilityReduceMotion` turns slide and slideshow transitions into fades.
  Android's "Remove animations" does this for Compose by itself.

### Known gaps

| Gap | Severity |
|---|---|
| No one has gone through the apps with VoiceOver, TalkBack or Narrator by ear, on a real device. | high until done |
| Calendar's week view stops growing early, because seven columns don't fit larger text. The day view and the agenda do grow. | low |
| The editors' toolbars (Docs, Sheets, Slides) keep their icon size at the largest text sizes. Their names are read. | low |
| At the largest sizes, iOS shortens a long value in a settings menu ("Mon…paced"). VoiceOver reads it whole. | low |
| Connecting objects and drawing freehand on a slide need a finger or a pointer. | medium |
