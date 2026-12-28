var v=[[.05,.25,6,14,1],[.21,.5,10,22,-1],[.45,.74,16,26,1],[.7,1,24,30,-1]],m=24,x=`#version 300 es
uniform vec4 ring; uniform vec3 place; uniform vec2 size, motion; uniform float fade;
out float show;
void main() {
  float a = float(gl_VertexID) / (ring.z * ${m}.) * 6.2831853, shift = float(gl_InstanceID) / ring.w * 6.2831853 * motion.x;
  float r = mix(ring.x, ring.y, .5) + (ring.y - ring.x) * .5 * sin(ring.z * a + shift) * (.8 + .2 * cos(ring.z * a * .5 + shift));
  vec2 p = place.xy + place.z * r * vec2(cos(a + motion.y), sin(a + motion.y));
  show = smoothstep(fade - 50., fade + 60., p.y);
  gl_Position = vec4(p / size * vec2(2, -2) + vec2(-1, 1), 0, 1);
}`,y=`#version 300 es
precision mediump float;
uniform float alpha; in float show; out vec4 colour;
void main() { colour = vec4(alpha * show); }`;function A(e){let o=e.getContext("webgl2",{antialias:!0,powerPreference:"low-power"});if(!o)return null;let t=o.createProgram();for(let[i,f]of[[o.VERTEX_SHADER,x],[o.FRAGMENT_SHADER,y]]){let n=o.createShader(i);o.shaderSource(n,f),o.compileShader(n),o.attachShader(t,n)}if(o.linkProgram(t),!o.getProgramParameter(t,o.LINK_STATUS))return null;o.useProgram(t),o.enable(o.BLEND),o.blendFunc(o.ONE,o.ONE_MINUS_SRC_ALPHA);let r=i=>o.getUniformLocation(t,i),u=r("ring"),g=r("place"),d=r("size"),p=r("motion"),w=r("alpha"),S=r("fade");return({x:i,y:f,radius:n,weave:E=1,turn:R=0,fade:_=-1e3})=>{let a=Math.min(devicePixelRatio||1,1.5),l=e.clientWidth,c=e.clientHeight;(e.width!==Math.round(l*a)||e.height!==Math.round(c*a))&&(e.width=Math.round(l*a),e.height=Math.round(c*a)),o.viewport(0,0,e.width,e.height),o.clearColor(0,0,0,0),o.clear(o.COLOR_BUFFER_BIT),o.uniform3f(g,i,f,n),o.uniform2f(d,l,c),o.uniform1f(S,_),o.uniform1f(w,a>1.4?.38:.27);for(let[I,P,s,h,N]of v)o.uniform4f(u,I,P,s,h),o.uniform2f(p,E,R*N),o.drawArraysInstanced(o.LINE_STRIP,0,s*m+1,h)}}export{A as createSeal};
