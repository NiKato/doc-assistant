/**
 * The engraved line pattern on the blue of the KatoDoc page: a guilloche, the woven rosette printed on banknotes and
 * certificates to show they are genuine. route.js moves it down the page; og.html uses it for the link preview.
 *
 * Each ring is one wave drawn many times, each copy shifted a little. `weave` 0 lays all copies on top of each other,
 * 1 spreads them into the full weave. `turn` turns the rings against each other. The graphics card works out every
 * point, so it can follow the scroll; without WebGL the page stays plain blue.
 */
const RINGS = [
  // inner and outer radius, waves round the ring, number of lines, direction
  [0.05, 0.25, 6, 14, 1],
  [0.21, 0.5, 10, 22, -1],
  [0.45, 0.74, 16, 26, 1],
  [0.7, 1, 24, 30, -1],
];
const POINTS = 24; // on each wave

const VERTEX = `#version 300 es
uniform vec4 ring; uniform vec3 place; uniform vec2 size, motion; uniform float fade;
out float show; out highp float down;
void main() {
  float a = float(gl_VertexID) / (ring.z * ${POINTS}.) * 6.2831853, shift = float(gl_InstanceID) / ring.w * 6.2831853 * motion.x;
  float r = mix(ring.x, ring.y, .5) + (ring.y - ring.x) * .5 * sin(ring.z * a + shift) * (.8 + .2 * cos(ring.z * a * .5 + shift));
  vec2 p = place.xy + place.z * r * vec2(cos(a + motion.y), sin(a + motion.y));
  show = smoothstep(fade - 50., fade + 60., p.y); down = p.y;
  gl_Position = vec4(p / size * vec2(2, -2) + vec2(-1, 1), 0, 1);
}`;
const FRAGMENT = `#version 300 es
precision mediump float;
uniform float alpha, outside; uniform vec3 ground; uniform highp vec3 edges; in float show; in highp float down; out vec4 colour;
void main() {
  bool off = down > edges.x && down < edges.y;
  colour = vec4(off ? ground : vec3(1), 1) * alpha * show * (off ? outside : 1.) * step(down, edges.z);
}`;

/**
 * Returns draw({ x, y, radius, weave, turn, fade, spin, strength, edges, ground, outside }), in page pixels from the canvas
 * corner, or null without WebGL. Between the first two `edges` the page is not blue: there the lines have the colour
 * `ground` and `outside` (0 to 1) of their strength. Nothing is drawn below the third.
 */
export function createSeal(canvas) {
  const gl = canvas.getContext("webgl2", { antialias: true, powerPreference: "low-power" });
  if (!gl) return null;
  const program = gl.createProgram();
  for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]]) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source); gl.compileShader(shader); gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
  gl.useProgram(program);
  gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  const at = (name) => gl.getUniformLocation(program, name);
  const ring = at("ring"), place = at("place"), size = at("size"), motion = at("motion"), alpha = at("alpha"), fadeAt = at("fade"), edgesAt = at("edges"), groundAt = at("ground"), outsideAt = at("outside");

  return ({ x, y, radius, weave = 1, turn = 0, fade = -1000, spin = 0, strength = 1, edges = [1e6, 1e6, 1e6], ground = [1, 1, 1], outside = 1 }) => {
    const ratio = Math.min(devicePixelRatio || 1, 1.5), w = canvas.clientWidth, h = canvas.clientHeight;
    if (canvas.width !== Math.round(w * ratio) || canvas.height !== Math.round(h * ratio)) {
      canvas.width = Math.round(w * ratio); canvas.height = Math.round(h * ratio);
    }
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
    gl.uniform3f(place, x, y, radius); gl.uniform2f(size, w, h); gl.uniform1f(fadeAt, fade);
    gl.uniform3f(edgesAt, ...edges); gl.uniform3f(groundAt, ...ground); gl.uniform1f(outsideAt, outside);
    gl.uniform1f(alpha, (ratio > 1.4 ? 0.38 : 0.27) * strength); // a line is one screen dot wide, so finer screens need stronger lines
    for (const [inner, outer, waves, lines, way] of RINGS) {
      gl.uniform4f(ring, inner, outer, waves, lines); gl.uniform2f(motion, weave, spin + turn * way);
      gl.drawArraysInstanced(gl.LINE_STRIP, 0, waves * POINTS + 1, lines);
    }
  };
}
