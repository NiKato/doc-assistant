# Five-minute demo

A script for showing KatoDoc to one person who looks after policies: HR, operations, finance or compliance. The documents belong to a made-up company, Halden Robotics.

To send a link instead, use the recorded demo: https://katodoc.vercel.app/demo/. It has the same steps, but only answers the recorded questions.

## The day before

```bash
npm run demo -- --prepare
```

The model writes the answers used below. On a laptop without a graphics card that takes a few minutes, once. Any answer that comes out wrong is named and not kept.

## Just before

1. Start Ollama, then run `npm run demo`.
2. Open http://127.0.0.1:8081 and sign in. Your key is on the clipboard.
3. Have `demo/security-incident.md` easy to find: you pick it in step 4.

Every start makes the demo new, so you can rehearse as often as you like. Your own documents and logs are not touched.

## The script

| | Do | Say |
|---|---|---|
| **1. A checked answer** (1 min) | **Ask a question** tab: click the example about security incidents. Point at the marked quote, then open "How this was checked". | "It answers from your documents only, and shows the sentence it used. The program, not the AI, checks that the sentence is really there, word for word." |
| **2. No guessing** (1 min) | Under "Other examples", click the pension question, then the site lead. | "This isn't in the documents, so it says so. And here three offices match, so it asks which one." |
| **3. Who must do what** (1 min) | **Obligations** tab: tick "Only with a deadline". Show one line and its quote. Untick, and point at "Download all as CSV". | "This is the list you'd otherwise make by hand before an audit. The AI makes a first draft and a person confirms each line. It can miss some, so it also shows sentences that sound like a duty but have no line." |
| **4. A policy changes** (1½ min) | **Documents** tab: next to the security incident policy click **Replace** and pick `demo/security-incident.md`. Click **See what changed**: it opens the changed sentences. Then **Ask a question** and click the security incident example again. | "Security shortened a deadline. It shows the sentence that changed and marks the old lines as out of date. The answer is now 30 minutes, from the new text." |
| **5. Stop** (½ min) | Leave the 30-minute answer on the screen. | "What would you want to ask your own documents?" Then listen. |

## Be straight about

- **The answers are prepared.** The page says so under each one. On this laptop a new question takes about 35 seconds, and sometimes over a minute. "Ask again" shows it live. Faster hardware or a cloud model should be quicker, but that isn't measured yet.
- **It makes mistakes.** On the fictional test set it passed 28 of 29 cases, and its first draft of the obligations found 22 of 26.
- **It sometimes asks back when it needn't.** In rehearsal, a question about receipts made it ask "14 days or 90 days?" because the policy has both periods. In a separate test on 23 December 2026 this happened in 1 of 12 questions that had a clear answer. That's why the script uses the security incident policy.
- **Their own question, live:** offer it, and say it takes a minute. Their documents aren't in the demo, so expect "not in the documents".
- **Don't load a visitor's real documents** into the demo without their clear agreement. They stay on this computer when the models are local, and are deleted when the next demo starts.

## Afterwards, ask these four

Write down their words, not your summary. Asking what they did last time tells you more than asking whether they like it.

1. When did somebody last ask you something that is already in a policy? What did you do?
2. When did you last have to list who must do what, for an audit or a customer? How long did it take?
3. What would stop you from using this next month?
4. Who else would have to agree, and what do you pay for today that does part of this?

Three to five conversations are enough to see a pattern. If nobody has a recent example for question 1 or 2, that matters more than any feature.
