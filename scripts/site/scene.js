/**
 * The scroll scene on the KatoDoc page: the nine sample documents go through the five steps a question
 * goes through. Built by `npm run build:site` into site/js/scene.js; the page loads it only when needed.
 *
 * Everything written on the sheets is copied from data/docs (checked by test/site-scene.test.ts).
 * Rules: .claude/skills/katodoc-design/SKILL.md. Flat paper, no lights, no shadows; renders only on change.
 */
import {
  BufferGeometry, CanvasTexture, Fog, Group, Line, LineBasicMaterial, Mesh, MeshBasicMaterial,
  PerspectiveCamera, PlaneGeometry, Scene, SRGBColorSpace, Vector3, WebGLRenderer,
} from "three";
import { DOCS, QUESTION, ANSWER, QUOTE, PLANTED } from "./scene-text.js";

const W = 2.1, H = 2.9, TW = 720, TH = Math.round((TW * H) / W);
const CW = 2.7, CH = 1.5, CTW = 900, CTH = 500;
const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a)); return t * t * (3 - 2 * t); };
const mix = (a, b, t) => a + (b - a) * t;

export async function createScene(host) {
  await Promise.all(['400 30px "Atkinson Hyperlegible Mono"', '600 30px "Atkinson Hyperlegible Mono"', '400 30px "Atkinson Hyperlegible Next"', '600 30px "Atkinson Hyperlegible Next"'].map((f) => document.fonts.load(f)));

  const renderer = new WebGLRenderer({ antialias: true, alpha: true, powerPreference: "low-power" });
  renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 1.5));
  host.append(renderer.domElement);

  const scene = new Scene(), camera = new PerspectiveCamera(32, 1, 0.1, 60);
  scene.fog = new Fog(0xffffff, 10, 20);
  let c = {}, p = 0, hl = -1, strike = -1;
  const readColours = () => {
    const s = getComputedStyle(document.documentElement);
    for (const k of ["ground", "sheet", "ink", "ink-2", "rule", "mark", "fail"]) c[k] = s.getPropertyValue("--" + k).trim();
    scene.fog.color.set(c.ground);
  };
  readColours();

  // ---- sheets
  const plane = new PlaneGeometry(W, H), cardPlane = new PlaneGeometry(CW, CH);
  const outline = (w, h) => new BufferGeometry().setFromPoints([[-1, -1], [1, -1], [1, 1], [-1, 1], [-1, -1]].map(([x, y]) => new Vector3((x * w) / 2, (y * h) / 2, 0.004)));
  const edge = outline(W, H), cardEdge = outline(CW, CH);
  const make = (geo, edgeGeo, tw, th) => {
    const canvas = document.createElement("canvas");
    canvas.width = tw; canvas.height = th;
    const map = new CanvasTexture(canvas);
    map.colorSpace = SRGBColorSpace;
    map.anisotropy = renderer.capabilities.getMaxAnisotropy();
    const group = new Group(), face = new Mesh(geo, new MeshBasicMaterial({ map })), line = new Line(edgeGeo, new LineBasicMaterial());
    // Pushed back in depth so the outline on the same plane stays crisp.
    face.material.polygonOffset = true; face.material.polygonOffsetFactor = 1; face.material.polygonOffsetUnits = 1;
    group.add(face, line);
    scene.add(group);
    return { group, face, line, map, g: canvas.getContext("2d") };
  };

  /** Draws wrapped text and returns the next y. `mark` (0–1) runs a pen along the quote; `cut` strikes and removes. */
  const write = (g, text, x, y, width, lh, { mark = 0, cut = 0 } = {}) => {
    const lines = [];
    for (const part of text.split("\n")) {
      let line = /^ */.exec(part)[0];
      for (let word of part.trim().split(" ")) {
        // A row of a CSV file has no spaces to wrap at.
        while (g.measureText(word).width > width) {
          let n = word.length;
          while (g.measureText(word.slice(0, n)).width > width) n--;
          if (line.trim()) lines.push(line);
          lines.push(word.slice(0, n)); line = ""; word = word.slice(n);
        }
        const next = line.trim() ? line + " " + word : line + word;
        if (g.measureText(next).width > width && line.trim()) { lines.push(line); line = word; } else line = next;
      }
      lines.push(line);
    }
    const colour = g.fillStyle, total = lines.reduce((n, l) => n + g.measureText(l).width, 0);
    let done = 0;
    for (const l of lines) {
      const w = g.measureText(l).width;
      if (mark > 0) {
        const m = clamp(mark * total - done, 0, w);
        if (m > 0) { g.fillStyle = c.mark; g.fillRect(x - 5, y - lh * 0.72, m + 10, lh * 0.96); g.fillStyle = colour; }
      }
      g.globalAlpha = 1 - smooth(0.7, 1, cut);
      g.fillText(l, x, y);
      const s = clamp((cut / 0.7) * total - done, 0, w);
      if (s > 0) { g.fillStyle = c.fail; g.fillRect(x, y - lh * 0.24, s, 3); g.fillStyle = colour; }
      g.globalAlpha = 1;
      done += w; y += lh;
    }
    return y;
  };

  const drawDoc = (s, doc, { mark = 0, cut = 0 } = {}) => {
    const g = s.g, x = 48, width = TW - 96;
    g.fillStyle = c.sheet; g.fillRect(0, 0, TW, TH);
    g.font = '400 25px "Atkinson Hyperlegible Mono"'; g.fillStyle = c["ink-2"];
    g.fillText(doc.file, x, 66);
    g.fillStyle = c.rule; g.fillRect(x, 92, width, 2);
    let y = 146;
    for (const [kind, text] of doc.body) {
      g.font = `${kind === "h" ? 600 : 400} 27px "Atkinson Hyperlegible Mono"`;
      g.fillStyle = kind === "h" || text === QUOTE ? c.ink : c["ink-2"];
      if (text === PLANTED) g.fillStyle = c.fail;
      y = write(g, text, x, y, width, 40, { mark: text === QUOTE ? mark : 0, cut: text === PLANTED ? cut : 0 }) + (kind === "h" ? 2 : 24);
      if (y > TH - 40) break;
    }
    s.map.needsUpdate = true;
  };

  const drawCard = (s, verified) => {
    const g = s.g;
    g.fillStyle = c.sheet; g.fillRect(0, 0, CTW, CTH);
    g.fillStyle = c.ink; g.font = '600 36px "Atkinson Hyperlegible Next"';
    let y = write(g, QUESTION, 44, 78, CTW - 88, 46) + 20;
    g.fillStyle = c.rule; g.fillRect(0, y - 36, CTW, 2);
    g.fillStyle = c.ink; g.font = '400 36px "Atkinson Hyperlegible Next"';
    y = write(g, ANSWER, 44, y + 24, CTW - 88, 50);
    g.fillStyle = c.rule; g.fillRect(0, CTH - 122, CTW, 2);
    g.font = '600 29px "Atkinson Hyperlegible Mono"';
    const label = verified ? "Quote verified" : "Quote not checked yet", w = g.measureText(label).width + 36;
    if (verified) { g.fillStyle = c.mark; g.fillRect(44, CTH - 92, w, 60); }
    else { g.strokeStyle = c.ink; g.lineWidth = 2; g.setLineDash([8, 6]); g.strokeRect(44, CTH - 92, w, 60); g.setLineDash([]); }
    g.fillStyle = c.ink; g.fillText(label, 62, CTH - 52);
    s.map.needsUpdate = true;
  };

  const sheets = DOCS.map((doc) => Object.assign(make(plane, edge, TW, TH), { doc }));
  const card = make(cardPlane, cardEdge, CTW, CTH);
  card.face.material.transparent = card.line.material.transparent = true;
  const V = DOCS.findIndex((d) => d.file === "vendor-faq.txt"), E = DOCS.findIndex((d) => d.file.startsWith("equipment-policy.pdf"));

  const paint = () => {
    readColours();
    sheets.forEach((s, i) => { drawDoc(s, s.doc, { mark: i === E ? Math.max(hl, 0) : 0, cut: i === V ? Math.max(strike, 0) : 0 }); s.line.material.color.set(c.ink); });
    drawCard(card, hl >= 1);
    card.line.material.color.set(c.ink);
  };

  // ---- where every sheet is at each step: [x, y, z, rotX, rotY, rotZ]
  let narrow = false;
  const row = (i, back = 0) => { const n = i - 4; return narrow ? [n * 0.2, n * 0.11, -n * 0.6 - 3.2 - back, 0, 0.5, 0] : [n * 0.56, n * 0.1, -n * 0.7 - 2.9 - back, 0, 0.62, 0]; };
  const grid = (i) => { const n = DOCS.length; const k = i === E ? 4 : i === 4 && E !== 4 ? E : i % n; return [((k % 3) - 1) * 2.45, (1 - Math.floor(k / 3)) * 3.2, -8.2, 0, 0, 0]; };
  const pose = (i, step) => {
    if (step === 0) return row(i);
    if (step === 1) return i === V ? [0, 0, 1.6, 0, 0, 0] : row(i, 3.5);
    const g = grid(i);
    if (step === 2) return i === E ? [0, 0, -1.6, 0, 0, 0] : g;
    g[2] -= 5;
    if (step === 3) return i === E ? (narrow ? [0, 0.35, 0, 0, 0, 0] : [-1.2, 0.1, 0, 0, 0.2, 0]) : g;
    return i === E ? (narrow ? [0, -0.5, 1.9, 0, 0, 0] : [-0.1, -0.2, 1.7, 0, 0, 0]) : g;
  };
  const cardPose = (step) => narrow
    ? (step <= 2 ? [0, -2.4, 1, 0, 0, 0] : step === 3 ? [0, -1.2, 1.2, 0, 0, 0] : [0, -0.98, 2.7, 0, 0, 0])
    : (step <= 2 ? [2.4, -0.5, -0.6, 0, -0.5, 0] : step === 3 ? [1.2, -0.45, 1, 0, -0.12, 0] : [0.4, -0.85, 2.4, 0, 0, 0]);
  const place = (o, a, b, t) => {
    const v = a.map((n, k) => mix(n, b[k], t));
    o.position.set(v[0], v[1], v[2]); o.rotation.set(v[3], v[4], v[5]);
  };

  const draw = () => {
    const from = Math.min(Math.floor(p), 3), f = p - from;
    sheets.forEach((s, i) => {
      // A small delay from sheet to sheet, so a pile moves like a pile and not like one block.
      const lag = (i / DOCS.length) * 0.16;
      place(s.group, pose(i, from), pose(i, from + 1), smooth(0.2 + lag, 0.66 + lag, f));
    });
    place(card.group, cardPose(from), cardPose(from + 1), smooth(0.25, 0.8, f));
    const shown = smooth(2.45, 2.8, p);
    card.group.visible = shown > 0;
    card.face.material.opacity = card.line.material.opacity = shown;

    // Struck out by the time step 2 settles, gone from the document before the search starts.
    const s = 0.7 * smooth(0.7, 0.98, p) + 0.3 * smooth(1.08, 1.25, p), m = smooth(3.62, 3.94, p);
    if (Math.abs(s - strike) > 0.012 || (s !== strike && (s === 0 || s === 1))) { strike = s; drawDoc(sheets[V], sheets[V].doc, { cut: s }); }
    if (Math.abs(m - hl) > 0.012 || (m !== hl && (m === 0 || m === 1))) {
      const flip = (m >= 1) !== (hl >= 1) || hl < 0;
      hl = m; drawDoc(sheets[E], sheets[E].doc, { mark: m });
      if (flip) drawCard(card, m >= 1);
    }
    renderer.render(scene, camera);
  };

  const size = () => {
    const w = host.clientWidth, h = host.clientHeight;
    if (!w || !h) return;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    narrow = camera.aspect < 0.95;
    const t = Math.tan((camera.fov * Math.PI) / 360);
    camera.position.z = Math.max(4.1 / 2 / t, (narrow ? 2.9 : 5.3) / 2 / t / camera.aspect) + 1.6;
    scene.fog.near = camera.position.z + 1.5;
    scene.fog.far = camera.position.z + 17;
    camera.updateProjectionMatrix();
    draw();
  };

  paint();
  const ro = new ResizeObserver(size);
  ro.observe(host);
  const theme = new MutationObserver(() => { paint(); draw(); });
  theme.observe(document.documentElement, { attributeFilter: ["data-theme"] });
  size();

  return {
    set(next) { p = clamp(next, 0, 4); draw(); },
    dispose() {
      ro.disconnect(); theme.disconnect();
      for (const s of [...sheets, card]) { s.map.dispose(); s.face.material.dispose(); s.line.material.dispose(); }
      for (const g of [plane, cardPlane, edge, cardEdge]) g.dispose();
      renderer.dispose(); renderer.domElement.remove();
    },
  };
}
