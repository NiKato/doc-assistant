---
name: katodoc-design
description: Visual and UX identity for KatoDoc (the document Q&A, citation-checking and extraction product, and its public page katodoc.vercel.app). Use when creating, restyling or reviewing any KatoDoc page, screen, component, diagram or copy. Not for katocode.com, which has its own look.
---

# KatoDoc design

**The idea: a printed form.** What the interface says is printed in one blue ink. What documents and people say is filled in, in black, on white paper. A thick blue underline means "these words were checked against the document".

The user rejected the first design (stone and cream paper, lime highlighter, test scores, long explanations) as "AI slop already seen everywhere". Don't bring any of it back.

## Colours

| Token | Light | Dark | Use |
|---|---|---|---|
| `--ground` | `#fff` | `#15181d` | the page |
| `--ink` | `#000` | `#fff` | document text, answers, values |
| `--ink-2` | `#56606e` | `#a9b3c0` | locators, small notes |
| `--rule` | `#c5cfdc` | `#3a424e` | thin lines between rows |
| `--blue` | `#0046b8` | `#8dbbff` | headings, labels, links, buttons, checked quotes |
| `--fail` | `#c01616` | `#ff9184` | a failed check, nothing else |

- The public page opens on a solid blue field (`#0046b8`, dark `#003a99`) that holds the headline, one real answer and the 3D scene. That is the one bold thing; the rest is white and quiet.
- The blue is never an empty flat colour (the user asked for more). Its background is the documents: a wall of real sample text in a paler blue (`--faint`), running off the page, with the sentence that answers the question left in white and underlined. Built from `data/docs` by `scripts/site/wall.ts`. Behind the scene the same text falls away once the right page is found. Keep it off the headline and captions.
- Light or dark follows the computer. No theme button.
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

Headline, one real answer, the scene, four recorded answers (answered, not in the documents, asks back, went wrong), pilot, contact. Nothing else without a reason.

- One three.js scene (the user asked for it), driven by scroll, never taking the scroll over. Real sample text on the sheets, checked by a test. Without WebGL, with reduced motion or data saving, the five steps are a plain list.
- One movement at load: a light passes down the wall of text, the sentence is underlined, the answer arrives. Done in two seconds, not repeated.
- No other effects, nothing that can get stuck hidden.

## Check before shipping

1280 and 375 px, light and dark, keyboard, reduced motion. No sideways scroll, touch targets at least 44px, text contrast at least 4.5:1. Also 1920 px and a short window (1280 by 600). Then ask what else can go.
