# How a presentation is stored

A presentation is a `.pptx` that holds the whole deck as standard PowerPoint content (#399). The web app
(`web/apps/web/src/lib/ooxml/pptx/`) and the iOS app (`NeutrinoSlides/Deck/OOXML/`) have the same mapping,
once in TypeScript and once in Swift. Change both together: the tests share a deck, written by each and
read by the other.

## What maps to what

| In the deck | In the file |
|---|---|
| Text box | `p:sp` with `txBox`, no insets, one style for the box |
| Font size, spacing | points = pixels × 0.75 |
| Line height | percent of 1.2 × the size, which is a line at 100% in PowerPoint |
| Shape | the preset of the same form; a left chevron is a right one, mirrored |
| Line, arrows | `p:cxnSp`; the flips say which corners it runs between |
| Picture | bytes in `ppt/media/`; cover is a crop, contain a margin; opacity, brightness and contrast are PowerPoint's |
| Background | a colour, a gradient or a picture |
| Theme | `theme1.xml`: text `dk1`, background `lt1`, primary `accent1`, accent `accent2`, font |
| Master | its background, and the title and body styles |
| Transition | the PowerPoint one; flip, cube and gallery fall back to a fade before PowerPoint 2010 |
| Notes | a notes page |
| Embedded sheet | a table of the values it showed |
| Video | a black box that links to it |
| Embedded diagram or drawing | in an export, a picture of it; in the stored file, a box with its name |

## What PowerPoint has no form for

Element ids, animations, a picture's tint, saturation and warmth, a list of fallback fonts, the theme's
gradient and default transition, and which Drive file an element shows. These are in **tags**, PowerPoint's
own place for what an add-in knows about a shape, a slide or a presentation (`p:custDataLst` → `ppt/tags/`).
A tag named `NEUTRINO` holds the original element as JSON, without its text and without the bytes of its
picture. PowerPoint keeps a tag through a save and copies it with its shape.

**An edit made in PowerPoint wins.** Reading takes what the slides say, and uses a remembered value only
where the slides still say what writing that value says. That is worked out by writing the remembered
element again and reading it, so there is no list of properties to keep up to date.

**A picture is recognised by a hash of its bytes.** While it is the one that was written, the element keeps
its reference to the Drive file. If a picture can't be fetched, a transparent pixel takes its place, and the
tag still says which it is. A phone can't fetch one, so it writes back the bytes that came with the file.

Pictures PowerPoint may not show (WebP, SVG) are redrawn as PNG. A photograph from Drive over 1.5 MB is
made at most 2560 pixels wide in the file; the original in Drive isn't touched.

## The second copy

`neutrino/model.json`, the deck as JSON, is still written, because phone apps released before this read
nothing else. It is used on opening while nothing has changed the file since. That is also how older decks
migrate: their next save writes everything into the slides. Once the updated apps are out, it can go.

## What a deck from elsewhere loses

One text style for each box; no tables, charts or SmartArt; nothing a layout or a master draws besides the
background; no animations. Words inside a shape become a text box on top of it.

## Tests

- `__tests__/ooxml/pptxRoundTrip.test.ts`: a deck comes back exactly; the same without the tags, for what
  PowerPoint shows; edits as PowerPoint would leave them; what the iOS app writes.
- `PptxCodecTests.swift`: the same from the other side.
- `e2e/tests/slides/slide-powerpoint.spec.ts`: pictures and the export in a real browser.
