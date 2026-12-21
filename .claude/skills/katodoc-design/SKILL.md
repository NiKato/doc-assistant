---
name: katodoc-design
description: Visual and UX identity for KatoDoc (the document Q&A, citation-checking and extraction product, and its public page katodoc.vercel.app). Use when creating, restyling or reviewing any KatoDoc page, screen, component, diagram or copy. Not for katocode.com, which has its own look.
---

# KatoDoc design

KatoDoc answers from documents, checks every quote word for word, and says so when the documents don't answer. Its design does the same job: it shows the evidence, marks what was checked, and leaves out everything else.

## 1. Direction: a forensic document instrument

KatoDoc looks like a workbench for verifying, citation-auditing and extracting. It does not look like a SaaS landing page or an AI product.

- **The picture is always evidence.** A source page with the quoted sentence marked, a quote compared with its original, a record with its checks. Never an abstract illustration, a stock photo or a chat bubble.
- **Surfaces are paper on stone.** High contrast, flat, divided by crisp 1px rules.
- **Four voices, never confused:**

| Voice | Looks like | Used for |
|---|---|---|
| Narrative | Atkinson Next, ink | explanation |
| Source | Atkinson Mono, verbatim, with a locator | text copied from a document |
| Status | tag (section 4) | the outcome of a check |
| Structured output | Atkinson Mono field names in a ruled table | records, schema fields, JSON |

- **Distinct from katocode.com.** Don't use its slate palette, dark default, Bricolage Grotesque, Instrument Sans, uppercase wordmark, centred 900px column or offset-shadow button. KatoDoc credits KatoCode in plain text and links to it.

## 2. Palette

Use the custom properties. Never write a raw colour in a component.

```css
:root {
  --ground: #efeeea;   /* page: stone */
  --sheet: #fbfaf7;    /* document and record surfaces */
  --ink: #1b1d1a;      /* text, strong rules, buttons */
  --ink-2: #55584f;    /* secondary text */
  --rule: #cbc9c0;     /* 1px structural rules */
  --mark: #dbe582;     /* THE accent: the examiner's highlighter */
  --mark-line: #66720f;/* the accent as a line: link underlines, locators */
  --fail: #9c2a1e;     /* a failed check, and nothing else */
  color-scheme: light;
}
[data-theme="dark"] {
  --ground: #181916; --sheet: #20221e; --ink: #edece5; --ink-2: #abada1;
  --rule: #3b3d36; --mark: #4d5716; --mark-line: #bccb52; --fail: #f29385;
  color-scheme: dark;
}
```

- **Light is the default.** Dark is the same sheet under a lamp, and is only used when the reader picks it.
- **One accent.** `--mark` means "this text was checked against the source". It goes behind verified quotes, verified and passed tags, passed units in a measure, and hover or active states. It is never decoration, never a section background, and never behind text that wasn't checked.
- **One semantic colour.** `--fail` is for rejected quotes, invalid fields and failed cases. A decline or a clarifying question is a correct outcome, so neither is coloured as a warning.
- **Contrast:** body and secondary text at least 4.5:1 on both `--ground` and `--sheet`, and ink at least 4.5:1 on `--mark`, in both themes. Status never depends on colour alone.

**Forbidden:** purple, violet or indigo anywhere; colour gradients (a single-colour `linear-gradient` used to draw a mark is fine); neon or glow; box shadows on surfaces; glass or backdrop blur; navy-and-cyan "tech" palettes.

## 3. Type

| Role | Font | Setting |
|---|---|---|
| Headings | Atkinson Hyperlegible Next, weight 700 | tight line height (1.04–1.15), sentence case |
| Text | Atkinson Hyperlegible Next, 400 and 600 | 17px/1.6, at most 68 characters a line |
| Evidence | Atkinson Hyperlegible Mono, 400 and 600 | 14–15px, never below 13px |

- **Why Atkinson Hyperlegible:** made by the Braille Institute for readers with low vision, so letters that are easy to confuse (I l 1, O 0, rn m) are drawn to look different. A product about checking quotes exactly should be read exactly. It also keeps KatoDoc away from the fonts most AI product pages use (Inter, Geist, Space Grotesk, IBM Plex). Both are variable fonts (weights 200–800), about 52 KB together.
- **The zero is slashed** in both, on purpose, and the served subset has no plain zero. Keep it.

- **Mono is reserved** for page and section markers, verbatim quotes, JSON and schema fields, and status tags. Not for eyebrows, navigation, buttons, body text or "technical" flavour.
- Figures that are compared use `font-variant-numeric: tabular-nums`.
- No all-caps labels, no letter-spaced eyebrows, no coloured word in a headline.
- Fonts are self-hosted (`fonts/`, SIL Open Font License, licence files beside them). No third-party requests.

## 4. Components

**Status tag.** Atkinson Mono 600, 13px, sentence case, square. Shape and words carry the meaning:

| State | Tag | Why |
|---|---|---|
| Verified quote, passed check | `--mark` fill, ink text | marked as checked |
| Declined, not in the documents | ink fill, sheet text | a firm, final answer |
| Clarification needed | dashed ink outline | still open |
| Rejected, invalid, failed | `--fail` outline and text | the only red |

**Locator.** Where a quote comes from: `equipment-policy.pdf, page 2`. Atkinson Mono, always next to the quote. Pages for PDFs, section headings for everything else.

**Source sheet.** A `--sheet` surface with a 1px ink border: locator on top, the passage with its real surrounding text, the quoted words in `<mark>`. Say when the document is fictional.

**Quote comparison.** The document's sentence above, the model's quote below, in mono. Skipped words are struck through in `--fail` in the original.

**Record.** A ruled table: field, value, check. Name the check that really ran ("real date", "quote matches"). If only a field's format is enforced, say "Format only". Never show a pass for a check the code doesn't do. Show every field the system returned, including empty ones.

**Measure.** One unit per test case, passed units filled, failed ones outlined and named. Don't replace counts with a lone percentage, and always print the count.

**Pick a question.** A list of questions beside one source sheet; on a phone each answer opens under its question. The answers are recorded, never live, and the page says so. They come from `scripts/site/answers.json` (copied from the accepted test run), keep the time each one took, and always include a refusal, a clarifying question and the case that still fails. Don't fake typing or waiting.

**Button.** Ink fill, sheet text, 2px radius, no shadow. One primary action per view. Everything else is an underlined link.

### The app (`server/ui/`)

Same palette, type, tags and sheets as the public page, arranged as a workbench:

- **Two parts on every tab:** what you do on the left (320px), what comes back on the right. Below 1000px they stack.
- **A result is a sheet** with its outcome on the top edge: marked, solid, dashed or red. The verdict tag sits directly under the evidence it is about, never after an unrelated failure.
- **Unchecked text is never marked.** Passages shown while the model is writing carry the plain tag "Found, not checked yet".
- **Records name the check that ran** on each field ("Real date", "Quote matches", "Format only"), and a failed check sits on its field.
- **One filled button per tab.** Everything else, Delete included, is an underlined word: red is for failed checks, not for risky actions.
- **Motion plays once, when a result arrives.** There is no scroll engine here.
- Colours, sizes and spacing come from classes: the page's security policy blocks inline styles and any outside request.

## 5. Layout

- Width up to 1180px. Sections are ruled by a 1px ink line, with the heading in a left margin column (about 260px) and the content to its right. Below 1000px the heading moves above.
- Prefer ruled rows, tables and real sequences to boxes. Put a border around something only if it is an object: a document, a record, a comparison.
- No repeated grid of identical cards. If three things are parallel, use ruled columns or rows without boxes.
- Spacing comes from 4, 8, 12, 16, 24, 32, 48, 72. Tight inside an object, generous between sections.
- Number only real sequences.
- **Phone (from 360px):** no sideways scroll, tables become labelled rows, touch targets at least 44px, evidence stays readable without zooming.
- Keyboard: a skip link, visible focus (2px ink outline, 2px offset), logical order. Print must work, because people file these pages.

## 6. Motion

The page is a document being examined, and scrolling is what moves the examination forward. Motion is bold and tied to the reader's hand: sheets slide over one another, a line reads down a record, a score comes forward as its cases land. It always shows a check, an order or an outcome. If it doesn't, leave it out.

- **Scroll position is the clock.** The scroll engine in `site/index.html` (`scrub`) gives each item a range in page pixels and sets its progress from the scroll offset, forwards and backwards. Don't add fade-ins that fire once when something comes into view.
- **The CSS is the finished state.** Scripts animate from an earlier state towards it, and a finished item drops back to plain CSS. So the page is complete without JavaScript, with reduced motion and in print.
- **Nothing can get stuck hidden.** Anything on screen at load is already complete, text is finished by the time it is well inside the screen, ranges near the end of the page are pulled back so they complete, and keyboard focus finishes whatever it lands on.
- **The vocabulary:** headings rise word by word from behind a drawn rule; rows are written in from the left; highlights and strikes run along the line; sheets pile up. Running paragraphs stay still, so there is always something steady to read.
- **Evidence first, verdict second.** The quote is marked or struck before its tag appears.
- **Each outcome moves in its own way,** and its sheet edge can be read without the words:

| Outcome | Edge | Arrives |
|---|---|---|
| Verified | `--mark` | drawn left to right with the highlight |
| Declined | solid ink | shuts from both sides |
| Clarification | dashed ink | opens from the middle |
| Failed or rejected | `--fail` | drops into place, tag stamped |

- **Pinned parts:** the 3D scene, the pile of refusals and, on wide screens, section headings. No more than that. A sheet taller than the screen never sticks.
- **Position:** a ruler with a tick per section on wide screens, a bar along the top on narrower ones. Ink, not `--mark`.
- **Touch:** fills wipe in from the left on hover (about 240ms); presses sink and shrink slightly (50ms down, 160ms back). Ease out, no overshoot.
- **Cheap to draw:** `transform`, `opacity` and `clip-path`. The only exception is the highlighter, which paints a background along a line or two of text.
- **One 3D scene.** The page has a single three.js scene, beside the five steps, where the sample documents go from pile to verified quote as the reader scrolls. It earns its place by showing the process; don't add a second one for effect.
  - Flat paper in space: outlined sheets in `--sheet`, fading into `--ground`. No lights, shadows, glow or texture effects.
  - The page scrolls normally and the scene follows. Each step settles and holds still while its text is at reading height. It renders only when something changes.
  - The words on the sheets are real sample-document text, checked by `test/site-scene.test.ts`.
  - The steps are ordinary text in the page. Without WebGL, with reduced motion or data saving, in print, or if the script fails, they show as the plain numbered row.
  - Source in `scripts/site/`, built with `npm run build:site`, self-hosted in `js/`, loaded only when the reader gets near it.
- **Never:** loops, particles, floating objects, bouncing, taking over the scroll, or counting numbers up (it shows scores that aren't true; let blocks fill instead).
- **No animation library outside the 3D scene.** CSS and the Web Animations API are enough for everything else.

## 7. Words and facts

- State what happens and show it. No "revolutionary", "seamless", "unlock", "AI-powered", no exclamation marks, no emoji.
- Numbers, quotes, records and responses come only from eval results, sample documents or the code. Never round up, invent or illustrate with made-up ones.
- Keep the limitation next to the number it limits: fictional sample documents, which model, which hardware, what still fails.
- Verbatim means verbatim. If a quote is shortened for layout, it isn't a quote any more.
- Failures stay visible. They are the strongest evidence on the page.

## 8. Check before shipping

1. Does every element help someone scan, verify or act? Remove the ones that don't.
2. Is the accent only on checked things, and red only on failures?
3. Is mono only on evidence, fields, locators and tags?
4. Could this pass for katocode.com, or for a generic AI landing page? If so, it isn't finished.
5. Do all figures and quotes match their source files?
6. 360, 768 and 1280px, and a short screen (1280 by 480); light and dark; keyboard only; reduced motion; print.
7. At the bottom of the page, is every scroll item finished?
