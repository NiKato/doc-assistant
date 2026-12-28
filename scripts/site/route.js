/**
 * The engraved rosette of the KatoDoc page, which follows the scroll as one object from top to bottom. It opens behind the
 * checked quote, turns behind the documents, winds itself up into a ball where the blue ends, rolls past the questions
 * and deadlines with a line behind it, and opens again behind the offer. Built by `npm run build:site` into site/js/route.js.
 *
 * As a ball it only uses empty space: the page margin, the gap between two columns and the bands between sections. The
 * canvas lies behind the text and in front of the coloured grounds. The line lies in the page itself.
 */
import { createSeal } from "./seal.js";

const NS = "http://www.w3.org/2000/svg";
const mix = (a, b, t) => a + (b - a) * t, clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const el = (name, attributes, parent) => {
  const e = document.createElementNS(NS, name);
  for (const [k, v] of Object.entries(attributes)) e.setAttribute(k, v);
  parent?.append(e);
  return e;
};
const cubic = (a, b, c, d, t) => { const u = 1 - t; return u * u * u * a + 3 * u * u * t * b + 3 * u * t * t * c + t * t * t * d; };

/** Points along the route, close together, with the distance `s` rolled so far. Every leg goes down, never up. */
export function trace(nodes) {
  const points = [{ ...nodes[0], s: 0 }];
  for (let i = 1; i < nodes.length; i++) {
    const a = nodes[i - 1], b = nodes[i], bend = (b.y - a.y) / 2;
    const steps = Math.max(1, Math.ceil(a.x === b.x ? (b.y - a.y) / 16 : Math.hypot(b.x - a.x, b.y - a.y) / 5));
    for (let k = 1; k <= steps; k++) {
      const t = k / steps, last = points.at(-1);
      // It swings from side to side in an S. `b.grow` bends how the size changes on the way.
      const x = cubic(a.x, a.x, b.x, b.x, t), y = cubic(a.y, a.y + bend, b.y - bend, b.y, t);
      points.push({ x, y, r: mix(a.r, b.r, (b.grow ?? ((v) => v))(t)) + (b.swell ?? 0) * Math.sin(Math.PI * t), s: last.s + Math.hypot(x - last.x, y - last.y) });
    }
  }
  return points;
}

/** The point of the route at `value` of `key` ("y" on the page, or "s" along the line). */
export function at(points, key, value) {
  let lo = 0, hi = points.length - 1;
  if (value <= points[0][key]) return points[0];
  if (value >= points[hi][key]) return points[hi];
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (points[m][key] <= value) lo = m; else hi = m; }
  const a = points[lo], b = points[hi], t = (value - a[key]) / (b[key] - a[key] || 1);
  return { x: mix(a.x, b.x, t), y: mix(a.y, b.y, t), r: mix(a.r, b.r, t), s: mix(a.s, b.s, t) };
}

export function startRoute(main) {
  const find = (q) => main.querySelector(q), all = (q) => [...main.querySelectorAll(q)];
  const canvas = find(".seal"), paint = createSeal(canvas);
  if (!paint) return;
  const calm = matchMedia("(prefers-reduced-motion: reduce)"), dark = matchMedia("(prefers-color-scheme: dark)");
  const box = document.createElement("div");
  box.className = "route"; box.setAttribute("aria-hidden", "true");
  main.append(box);

  let points = [], keys = [], line = null, edges = [0, 0, 0], ground = [1, 1, 1], top = 0, now = null, before = 0, begun = 0, spin = 0, frame = 0;

  const layout = () => {
    const origin = main.getBoundingClientRect();
    top = origin.top + scrollY;
    const rect = (e) => { const r = e.getBoundingClientRect(); return { left: r.left - origin.left, right: r.right - origin.left, top: r.top - origin.top, bottom: r.bottom - origin.top, y: (r.top + r.bottom) / 2 - origin.top }; };
    const wide = innerWidth > 900, width = origin.width, middle = innerHeight / 2 - top, bottom = document.documentElement.scrollHeight - innerHeight;
    const field = rect(find(".field")), end = rect(find(".end")), steps = all(".path li").map(rect);
    // Behind a card the rosette is as large as it can be without touching the words beside or above it.
    const behind = (card, words) => {
      const x = card.left + (card.right - card.left) * (wide ? 0.8 : 0.6), y = wide ? card.y : card.bottom;
      return { x, y, r: wide ? x - words.right - 12 : y - words.bottom - 12 };
    };
    // At the top it sits behind the card's corner, on a phone beside the buttons, and touches no line of text.
    const opening = (limit) => {
      const card = rect(find(".hero .paper")), go = rect(find(".hero .go"));
      const x = wide ? card.left + (card.right - card.left) * 0.9 : width, y = wide ? card.y + (card.bottom - card.top) * 0.12 : go.y, range = document.createRange();
      const lines = all(".hero h1 span, .hero .lede, .hero .go a").flatMap((e) => (range.selectNodeContents(e), [...range.getClientRects()]));
      const gap = (q) => Math.hypot(Math.max(q.left - origin.left - x, 0, x - q.right + origin.left), Math.max(q.top - origin.top - y, 0, y - q.bottom + origin.top));
      return { x, y, r: Math.min(...lines.map(gap).map((d) => d - 16), limit - y) };
    };
    const live = !!find(".live"), first = opening(live ? Infinity : steps[0].top - 12);
    const last = behind(rect(find(".end .paper")), rect(find(".end .say")));

    // Beside the text it is a ball: in the gap between the columns on a computer, along the edge on a phone.
    const r = wide ? 26 : 7, swell = wide ? 0 : 14, column = (id) => (wide ? rect(find(`${id} > :last-child`)).left - 36 : 0);
    const right = width - 8, head = (id) => rect(find(`${id} h2`)).top - (wide ? 0 : 16), foot = (id) => rect(find(`${id} > :last-child`)).bottom;
    const x2 = wide ? column("#try") : right, x3 = wide ? column("#duties") : 8;
    const close = (t) => 1 - (1 - t) ** 2.2, open = (t) => t ** 2.2;
    const nodes = [first];
    if (live) {
      const j = find("#journey"), h = find(".stage").clientHeight, from = rect(j).top, to = rect(j).bottom - parseFloat(getComputedStyle(j).paddingBottom);
      const stage = rect(find(".stage")), x = (stage.left + stage.right) / 2, big = wide ? x - steps[0].right - 8 : h * 0.56;
      nodes.push({ x, y: from + h / 2, r: big, scroll: from + top }, { x, y: to - h / 2, r: big, scroll: to - h + top });
      // On a phone it winds up behind the documents and comes out as a small rosette in the space beside the last caption.
      if (!wide) {
        const words = document.createRange(), last = steps.at(-1);
        let text = all(".path li").at(-1);
        while (text.firstElementChild) text = text.firstElementChild;
        words.selectNodeContents(text); // only the words: their box is as wide as the page
        const edge = Math.max(...[...words.getClientRects()].map((q) => q.right)) - origin.left, beside = { x: (edge + width) / 2, r: clamp((width - edge) / 2 - 14, r, 52) };
        nodes.push({ ...beside, y: last.top - 8, grow: close }, { ...beside, y: last.bottom });
      }
    }
    nodes.push({ x: x2, y: head("#try"), r, grow: close }, { x: x2, y: foot("#try") + 8, r }, { x: x3, y: head("#duties"), r, swell }, { x: x3, y: foot("#duties") + 8, r });
    if (!wide) nodes.push({ x: right, y: head(".end"), r, swell }, { x: right, y: rect(find(".end .say")).bottom, r });
    nodes.push({ ...last, grow: open });
    points = trace(nodes);

    // Which height it has at which scroll position: at the card, at the documents, then in the middle of the screen, then at the offer.
    keys = nodes.map((n, i) => ({ scroll: i === 0 ? 0 : i === nodes.length - 1 ? Math.min(bottom, n.y - middle) : n.scroll ?? n.y - middle, y: n.y }));
    // It stays with the card until the documents come up, so it doesn't cross the words beside the card.
    if (live) keys.splice(1, 0, { scroll: Math.max(0, keys[1].scroll - innerHeight * 0.5), y: first.y });
    const stop = keys.pop();
    while (keys.at(-1).scroll > stop.scroll - 150 && keys.length > 1) keys.pop();
    keys.push(stop);

    edges = [field.bottom, end.top, end.bottom];
    ground = getComputedStyle(main).getPropertyValue("--blue").match(/[0-9a-f]{2}/gi).map((v) => parseInt(v, 16) / 255);
    box.replaceChildren(); line = null;
    if (!calm.matches) {
      const [a, b] = edges, svg = el("svg", { width, height: b - a, viewBox: `0 ${a} ${width} ${b - a}`, style: `top:${a}px` }, box);
      const mine = points.filter((p, i) => (points[i + 1] ?? p).y >= a - 4 && (points[i - 1] ?? p).y <= b + 4);
      const d = "M" + mine.map((p) => `${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join("L"), length = mine.at(-1).s - mine[0].s;
      el("path", { d, class: "ahead" }, svg);
      const path = el("path", { d, "stroke-dasharray": `${length + 1} ${length + 9}` }, svg);
      const stops = [...all("#try summary"), ...all("#duties tbody th")].map(rect).map((q) => at(points, "y", q.bottom - q.top > 90 ? q.top + 32 : q.y));
      line = { path, start: mine[0].s, length, drawn: -1, dots: stops.map((p) => ({ s: p.s, dot: el("circle", { cx: p.x, cy: p.y, r: wide ? 5 : 3.5 }, svg) })) };
    }
    if (now !== null) now = Math.min(now, points.at(-1).s);
    wake();
  };

  const height = () => {
    let i = 1;
    while (i < keys.length - 1 && scrollY > keys[i].scroll) i++;
    const a = keys[i - 1], b = keys[i];
    return mix(a.y, b.y, clamp((scrollY - a.scroll) / Math.max(1, b.scroll - a.scroll), 0, 1));
  };

  const draw = (time) => {
    frame = 0;
    if (!points.length) return;
    begun ||= time;
    const shift = top - scrollY, seen = edges.map((y) => y + shift);
    if (calm.matches) {
      // Without motion there are two still rosettes, one behind each card.
      const p = seen[0] > 0 ? points[0] : points.at(-1);
      paint({ x: p.x, y: p.y + shift, radius: p.r, fade: 80 - scrollY, edges: seen, outside: 0 });
      return;
    }
    const goal = at(points, "y", height()), past = now;
    // The ball eases after the scroll by about a tenth of a second, the same on every screen. The large rosette stays with the documents.
    now = now === null ? goal.s : goal.s + (now - goal.s) * Math.exp(-Math.min(50, time - before || 16) / 95);
    if (Math.abs(goal.s - now) < 0.2) now = goal.s;
    before = time;
    const eased = at(points, "s", now), held = smooth(60, 260, Math.min(eased.r, goal.r));
    const x = mix(eased.x, goal.x, held), y = mix(eased.y, goal.y, held), r = mix(eased.r, goal.r, held), small = 1 - smooth(20, 64, r);
    spin += (now - (past ?? now)) / (r * 1.4 + 60);
    const opening = 1 - (1 - Math.min(1, (time - begun) / 1800)) ** 3;
    paint({
      x, y: y + shift, radius: r, fade: 80 - scrollY, edges: seen, ground, outside: 1 - smooth(70, 240, r),
      weave: opening, strength: mix(1, 0.6, small), spin, turn: now / 2600 - (1 - opening) * 0.5,
    });
    if (line) {
      const drawn = clamp(now - r - line.start, 0, line.length);
      if (drawn !== line.drawn) { line.drawn = drawn; line.path.setAttribute("stroke-dashoffset", line.length + 1 - drawn); for (const { s, dot } of line.dots) dot.classList.toggle("on", s <= now); }
    }
    if (now !== goal.s || opening < 1) wake();
  };
  const wake = () => { frame ||= requestAnimationFrame(draw); };

  let pending = 0;
  const relayout = () => { pending ||= requestAnimationFrame(() => { pending = 0; layout(); }); };
  new ResizeObserver(relayout).observe(main);
  addEventListener("resize", relayout);
  addEventListener("scroll", wake, { passive: true });
  for (const query of [calm, dark]) query.addEventListener("change", relayout);
  document.fonts?.ready.then(relayout);
  relayout();
}
