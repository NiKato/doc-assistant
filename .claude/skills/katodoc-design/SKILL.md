---
name: katodoc-design
description: Visual and UX identity for KatoDoc (the document Q&A, citation-checking and extraction product, and its public page katodoc.vercel.app). Use when creating, restyling or reviewing any KatoDoc page, screen, component, diagram or copy. Not for katocode.com, which has its own look.
---

# KatoDoc design

**The idea: a printed form.** What the interface says is printed in one blue ink. What documents and people say is filled in, in deep navy, on white paper. A thick blue underline means "these words were checked against the document".

The user rejected the first design (stone and cream paper, lime highlighter, test scores, long explanations) as "AI slop already seen everywhere". Don't bring any of it back.

## Colours

| Token | Light | Dark | Use |
|---|---|---|---|
| `--ground` | `#fff` | `#10285a` | the page |
| `--ink` | `#15326e` | `#f2f6ff` | document text, answers, values |
| `--ink-2` | `#526385` | `#aebddb` | locators, small notes |
| `--rule` | `#c8d4e8` | `#3a5388` | thin lines between rows |
| `--blue` | `#0046b8` | `#8dbbff` | headings, labels, links, buttons, checked quotes |
| `--fail` | `#c01616` | `#ff9184` | a failed check, nothing else |

- The public page opens on a solid blue field (`#0046b8`, in dark mode too) that holds the headline, one real answer and the 3D scene. That is the one bold thing; the rest is white and quiet.
- The blue is never flat: it carries a guilloche, the fine woven rosette engraved on banknotes and certificates to show they are genuine (`scripts/site/seal.js`). Pale lines only, never touching the headline or menu. The user rejected a wall of document text here.
- Light or dark follows the computer. No theme button.
- No black and no neutral grey: the user said blue and black don't go together (2026-12-28). Every dark tone, dark mode included, is a navy from the same blue.
- No cream, beige, stone, lime, purple, gradients, glow, shadows, glass or cards.
- "Not in the documents" and a question back are correct outcomes: plain words, no warning colour.
- Status never depends on colour alone: ✓ and ✕ go with the words.

## Type

Atkinson Hyperlegible Next only (the user chose Atkinson; self-hosted, OFL). No monospace look for quotes, labels or tags. Sentence case. No small label above a heading, no arrows on links, no middle dots between facts.

## Text

- Cut first. If a screen works without a sentence, delete the sentence.
- No scores, counts or percentages as selling points, on the site or in the app. Test results live in the Tests tab and in the README's evaluation section.
- Plain, short, active words. Say what to do next, not how the system works.
- Never invent facts, quotes or numbers. Say when documents are fictional or answers are recorded.
- Keep the honest limits, in one short line each: it can miss an obligation; one of the four public answers went wrong.

## App

- One column: what you do first, the result under it. One filled button per view; everything else is a blue word.
- Ask, Obligations and Documents are the main tabs. Everything else is under More.
- An answer is: the answer, its quote in its paragraph, "Quote verified". Warnings only when there is something to warn about.
- Proof and detail open on request (`<details>`); a line with a problem is already open.

## Public page

Headline, one real answer, the scene, four recorded answers (not in the documents first, then asks back, answered, went wrong), the obligations with a deadline and one changed sentence, then the pilot offer with the contact button on the engraved blue. Nothing else without a reason.

- One main action per screen: the demo at the top, writing to us at the end.

- One three.js scene (the user asked for it), driven by scroll, never taking the scroll over. Real sample text on the sheets, checked by a test. Without WebGL, with reduced motion or data saving, the five steps are a plain list.
- One rosette follows the scroll down the whole page (`scripts/site/route.js`), and there is only ever one. It opens behind the example answer, turns behind the documents, winds itself up into a ball where the blue ends, rolls past every question and deadline with a line behind it, and opens again behind the offer. A separate ball with its own drawing was rejected (2026-12-28): it looked like the React logo and had nothing to do with the background. As a ball it stays in empty space and never touches text; a new section needs its own stretch of the route. It must be seen changing from pattern to ball and back. With reduced motion there is one still rosette at the top and one at the end, and no ball.
- Everything that follows the scroll eases by the same amount (95 ms).
- No scroll effects besides the scene and the rosette, no fade-ins, nothing that can get stuck hidden.

## Check before shipping

1280 and 375 px, light and dark, keyboard, reduced motion. No sideways scroll, touch targets at least 44px, text contrast at least 4.5:1. Also 1920 px and a short window (1280 by 600). Then ask what else can go.

## The scene on phones

The user found the documents too small on a phone (2026-12-28). The sheet in front takes 92% of the screen width, its text is about as large as the page's own text, and the caption sits below it. The last picture leaves together with its caption. Check all five steps at 375×553, 390×720 and 430×850.
