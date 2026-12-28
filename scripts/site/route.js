/**
 * The ball on the KatoDoc page: it leaves the checked quote at the top, rolls down the page with the scroll, draws a line
 * behind it, passes every step, answer and deadline, and stops at the contact button. Built by `npm run build:site`
 * into site/js/route.js.
 *
 * The route only uses empty space: the page margin, the gap between two columns and the bands between sections. It lies in
 * the page itself, so it scrolls with the text; only the ball and the end of the line are redrawn. It is white on blue
 * and blue on the page's ground, and changes exactly at the edge, because each part of the page has its own drawing.
 */
const NS = "http://www.w3.org/2000/svg";
const mix = (a, b, t) => a + (b - a) * t, clamp = (x, a, b) => Math.min(b, Math.max(a, x));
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
      // It swings from side to side in an S, and into the button from the side.
      const x = b.side ? cubic(a.x, a.x, mix(a.x, b.x, 0.45), b.x, t) : cubic(a.x, a.x, b.x, b.x, t);
      const y = b.side ? cubic(a.y, mix(a.y, b.y, 0.75), b.y, b.y, t) : cubic(a.y, a.y + bend, b.y - bend, b.y, t);
      points.push({ x, y, r: mix(a.r, b.r, t) + (b.swell ?? 0) * Math.sin(Math.PI * t), s: last.s + Math.hypot(x - last.x, y - last.y) });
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
  const calm = matchMedia("(prefers-reduced-motion: reduce)");
  const box = document.createElement("div");
  box.className = "route"; box.setAttribute("aria-hidden", "true");
  main.append(box);

  let points = [], parts = [], first = 0, begin = 0, last = 0, finish = 0, top = 0, now = null, angle = 0, before = 0, frame = 0;

  const layout = () => {
    if (calm.matches) return;
    const origin = main.getBoundingClientRect();
    top = origin.top + scrollY;
    const rect = (e) => { const r = e.getBoundingClientRect(); return { left: r.left - origin.left, right: r.right - origin.left, top: r.top - origin.top, bottom: r.bottom - origin.top, y: (r.top + r.bottom) / 2 - origin.top }; };
    const steps = all(".path li").map(rect), live = !!find(".live"), card = rect(find(".paper")), field = rect(find(".field")), end = rect(find(".end"));
    const button = rect(find(".end .button")), lede = rect(find(".end .lede"));
    const wide = innerWidth > 900, content = steps[0].left, width = origin.width;
    // Room beside the text: half the margin on a computer, a narrow strip along the edge on a phone.
    const margin = wide ? content - Math.min(content / 2, 44) : 8, r = wide ? Math.min(14, content / 2 - 2) : 6, big = wide ? 18 : 11, swell = wide ? 6 : 7;
    const column = (id) => rect(find(`${id} > :last-child`)).left - 36, other = width - margin;
    const x2 = wide ? column("#try") : other, x3 = wide ? column("#duties") : margin, x4 = wide ? (rect(find(".end .say")).right + rect(find(".end .paper")).left) / 2 : other;
    const from = card.left + (wide ? 64 : 44), tilt = (card.right - from) * Math.tan(0.021);
    const rows = all("#try summary").map(rect), lines = all("#duties tbody th").map(rect), head = (s) => rect(find(`${s} h2`)).top;
    const down = live ? steps : [{ y: steps[0].top }, { y: steps.at(-1).bottom }];

    points = trace([
      { x: from, y: card.bottom - tilt + big, r: big },
      { x: margin, y: live && wide ? down[0].y - 40 : card.bottom + 72, r },
      { x: margin, y: live ? (wide ? down.at(-1).y + 60 : Math.max(rect(all(".path span").at(-1)).bottom + 16, field.bottom - 60)) : field.bottom - 40, r },
      { x: x2, y: head("#try") - 14, r, swell },
      { x: x2, y: rect(find("#try > :last-child")).bottom + 8, r },
      { x: x3, y: head("#duties") - 14, r, swell: wide ? 0 : swell },
      { x: x3, y: rect(find("#duties > :last-child")).bottom + 8, r },
      { x: x4, y: head(".end"), r, swell: wide ? 3 : swell },
      { x: x4, y: Math.max(lede.y, button.y - 90), r },
      { x: button.right + big + 14, y: button.y, r: big, side: true },
    ]);
    const stops = [...(live ? steps : []), ...rows, ...lines].map((b) => at(points, "y", b.bottom - b.top > 90 && !steps.includes(b) ? b.top + 32 : b.y));

    // Where the ball should be on the screen: at its start when the page opens, then in the middle, at the button at the end.
    const middle = innerHeight / 2, bottom = document.documentElement.scrollHeight - innerHeight;
    begin = points[0].y + top - middle;
    first = Math.max(1, begin * 1.7, live && wide ? steps[0].y + top - middle : 0);
    last = Math.max(first, bottom - innerHeight * 0.8);
    finish = Math.max(0, points.at(-1).y + top - bottom - middle);

    box.replaceChildren();
    parts = [["", field.top, field.bottom], ["ground", field.bottom, end.top], ["", end.top, end.bottom]].map(([kind, a, b]) => {
      const svg = el("svg", { class: kind, width, height: b - a, viewBox: `0 ${a} ${width} ${b - a}`, style: `top:${a}px` }, box);
      const mine = points.filter((p, i) => (points[i + 1] ?? p).y >= a - 4 && (points[i - 1] ?? p).y <= b + 4);
      const d = "M" + mine.map((p) => `${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join("L"), length = mine.at(-1).s - mine[0].s;
      el("path", { d, class: "ahead" }, svg);
      const line = el("path", { d, class: "line", "stroke-dasharray": `${length + 1} ${length + 9}` }, svg);
      const dots = stops.filter((p) => p.y >= a && p.y < b).map((p) => ({ s: p.s, dot: el("circle", { cx: p.x, cy: p.y, r: wide ? 5 : 3.5 }, svg) }));
      const ball = el("g", { class: "ball" }, svg);
      el("circle", { r: 1 }, ball);
      for (let k = 0; k < 4; k++) el("ellipse", { rx: 0.8, ry: 0.34, transform: `rotate(${k * 45})` }, ball);
      return { a, b, start: mine[0].s, length, line, dots, ball, drawn: -1 };
    });
    if (now) now = Math.min(now, points.at(-1).s);
    wake();
  };

  const target = () => {
    const s = clamp(scrollY, 0, 1e9), middle = innerHeight / 2;
    const extra = s < first ? begin * (1 - s / first) : s > last ? finish * Math.min(1, (s - last) / Math.max(1, document.documentElement.scrollHeight - innerHeight - last)) : 0;
    return at(points, "y", s + middle - top + extra).s;
  };

  const draw = (time) => {
    frame = 0;
    if (!points.length || calm.matches) return;
    const goal = target(), past = now;
    // It eases after the scroll by about a tenth of a second, the same on every screen.
    now = now === null ? goal : goal + (now - goal) * Math.exp(-Math.min(50, time - before || 16) / 95);
    if (Math.abs(goal - now) < 0.2) now = goal;
    before = time;
    const p = at(points, "s", now);
    angle += ((now - (past ?? now)) / p.r) * 57.3;
    for (const part of parts) {
      const drawn = clamp(now - part.start, 0, part.length);
      if (drawn !== part.drawn) { part.drawn = drawn; part.line.setAttribute("stroke-dashoffset", part.length + 1 - drawn); for (const { s, dot } of part.dots) dot.classList.toggle("on", s <= now); }
      const here = p.y + p.r > part.a && p.y - p.r < part.b;
      part.ball.style.display = here ? "" : "none";
      if (here) part.ball.setAttribute("transform", `translate(${p.x.toFixed(2)} ${p.y.toFixed(2)}) rotate(${(angle % 360).toFixed(1)}) scale(${p.r.toFixed(2)})`);
    }
    if (now !== goal) wake();
  };
  const wake = () => { frame ||= requestAnimationFrame(draw); };

  let pending = 0;
  const relayout = () => { pending ||= requestAnimationFrame(() => { pending = 0; layout(); }); };
  new ResizeObserver(relayout).observe(main);
  addEventListener("resize", relayout);
  addEventListener("scroll", wake, { passive: true });
  calm.addEventListener("change", () => { box.replaceChildren(); parts = []; relayout(); });
  document.fonts?.ready.then(relayout);
  relayout();
}
