/**
 * Which recorded question does a typed one mean? Plain words, no model: the recorded demo runs without a server.
 *
 * Being asked something else than what was recorded is worse than no answer, so a match needs both:
 *   - every topic in `about` is named (each entry lists the words that count as one topic);
 *   - nothing in the typed question is unknown to that entry. "How much for a monitor in Lisbon?" isn't the monitor question.
 * Anything less is only offered as a close question, for the visitor to choose. The words are in demo-questions.json.
 */
{
  /** Words that never change which question is meant. "Not", numbers, places and "how often" do, so they aren't here. */
  const FILLER = new Set(
    ("a an the and or of for to in on at by with from as about is are was be am been do does did can could may might will would should shall have has had got " +
      "i me my mine we us our you your it its they them their this that these those there one some any if so just please hi hello hey thanks thank tell know want like wondering " +
      "what whats which how get give need while company companys halden robotics policy policies someone s m d re ll ve").split(" "),
  );
  /** Rough stems, the same on both sides: expense, expenses and expensing count as one word. */
  const stem = (w) => (/^\d/.test(w) || w.length < 4 ? w : w.length === 4 ? w.replace(/s$/, "") : w.replace(/ies$/, "y").replace(/(?:ings?|ed|es|s|e)$/, ""));
  /** On their own these say nothing about the subject, so they don't make a question a close one. */
  const ASKING = new Set("much many long often when who where soon early far new pay cost take use leave work day".split(" ").map(stem));
  const words = (text) =>
    (text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/(\d)[,.](?=\d)/g, "$1").match(/\p{L}+|\p{N}+(?:fa)?/gu) ?? []);

  /** One letter wrong, missing, extra or swapped with its neighbour, in a word of five letters or more. */
  function nearly(a, b) {
    if (Math.min(a.length, b.length) < 5 || Math.abs(a.length - b.length) > 1) return false;
    let i = 0;
    while (i < a.length && a[i] === b[i]) i++;
    const [x, y] = [a.slice(i), b.slice(i)];
    return x.slice(1) === y.slice(1) || x.slice(1) === y || x === y.slice(1) || (x[0] === y[1] && x[1] === y[0] && x.slice(2) === y.slice(2));
  }

  /** @returns {(typed: string) => { hit?: string, close: string[] }} */
  globalThis.questionMatcher = (questions) => {
    const list = questions.map(({ question, about, words: more }) => {
      const topics = about.map((t) => new Set(words(t).map(stem)));
      return { question, topics, known: new Set([...words(question), ...words(more), ...about.flatMap(words)].map(stem)) };
    });
    const all = new Set(list.flatMap((q) => [...q.known]));
    const plain = (t) => words(t).join(" ");

    return (typed) => {
      const exact = list.find((q) => plain(q.question) === plain(typed));
      if (exact) return { hit: exact.question, close: [] };
      // A misspelt word counts as the one it nearly is, but only if it isn't a word known here already.
      const read = (w) => (all.has(stem(w)) || /^\d/.test(w) ? stem(w) : ([...all].find((k) => nearly(stem(w), k)) ?? stem(w)));
      const said = new Set(words(typed).map((w) => (FILLER.has(w) ? stem(w) : read(w))));
      const asked = [...new Set(words(typed).filter((w) => !FILLER.has(w)).map(read))];
      const scored = list
        .map((q) => ({
          question: q.question,
          named: q.topics.filter((t) => [...said].some((w) => t.has(w))).length,
          subject: q.topics.some((t) => asked.some((w) => t.has(w) && !ASKING.has(w))),
          topics: q.topics.length,
          shared: asked.filter((w) => q.known.has(w)).length,
        }))
        .filter((q) => q.named > 0)
        .sort((a, b) => b.named / b.topics - a.named / a.topics || b.shared - a.shared);
      const fits = scored.filter((q) => q.named === q.topics && q.shared === asked.length).sort((a, b) => b.topics - a.topics);
      // Two that fit equally well: the visitor decides.
      if (fits.length && fits[0].topics !== fits[1]?.topics) return { hit: fits[0].question, close: [] };
      return { close: scored.filter((q) => q.subject).slice(0, 3).map((q) => q.question) };
    };
  };
}
