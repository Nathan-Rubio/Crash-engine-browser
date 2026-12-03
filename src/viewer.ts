// WebGL2 view of a level's world geometry with a free-fly camera.
import { STRIDE, type Mesh } from "./mesh.ts";
import type { CameraPoint } from "./zones.ts";

const VERTEX = `#version 300 es
layout(location = 0) in vec3 aPosition;
layout(location = 1) in vec3 aColor;
layout(location = 2) in vec2 aUv;
layout(location = 3) in uvec4 aTexture;
uniform mat4 uMatrix;
out vec3 vColor;
out vec2 vUv;
flat out uvec4 vTexture;
void main() {
  gl_Position = uMatrix * vec4(aPosition, 1.0);
  vColor = aColor;
  vUv = aUv;
  vTexture = aTexture;
}`;

// Pages are raw 64 KB chunks, 512 bytes x 128 rows. Like the PS1 GPU: find the texel, then its palette entry.
const FRAGMENT = `#version 300 es
precision highp float;
precision highp int;
precision highp usampler2DArray;
uniform usampler2DArray uPages;
uniform bool uTextured;
uniform int uGroup;    // semi-transparency group being drawn, 3 = opaque
uniform bool uBlended; // false = solid texels, true = the semi-transparent ones
in vec3 vColor;
in vec2 vUv;
flat in uvec4 vTexture;
out vec4 color;

uint byteAt(int x, int y) { return texelFetch(uPages, ivec3(x & 511, y & 127, int(vTexture.x) - 1), 0).r; }
uint halfAt(int x, int y) { return byteAt(2 * x, y) | (byteAt(2 * x + 1, y) << 8); }

void main() {
  bool semi = uGroup != 3;
  vec3 rgb = vColor;
  if (uTextured && vTexture.x != 0u) {
    ivec2 uv = ivec2(floor(vUv + 0.5)) & ivec2(255, 127);
    uint mode = vTexture.y & 3u;
    int column = int(vTexture.y >> 2) * 64;
    uint px;
    if (mode == 0u) {
      uint index = (halfAt(column + (uv.x >> 2), uv.y) >> uint((uv.x & 3) * 4)) & 15u;
      px = halfAt(int(vTexture.z + index), int(vTexture.w));
    } else if (mode == 1u) {
      px = halfAt(int(vTexture.z + byteAt(column * 2 + uv.x, uv.y)), int(vTexture.w));
    } else {
      px = halfAt(column + uv.x, uv.y);
    }
    if (px == 0u) discard;
    semi = semi && (px & 0x8000u) != 0u; // only texels with the top bit set are see-through
    rgb = vec3(px & 31u, (px >> 5) & 31u, (px >> 10) & 31u) / 31.0 * vColor * (255.0 / 128.0);
  }
  if (semi != uBlended) discard;
  color = vec4(min(rgb, 1.0), 1.0);
}`;

interface GpuMesh {
  vao: WebGLVertexArrayObject;
  buffer: WebGLBuffer;
  groups: Mesh["groups"];
}

export class Viewer {
  textured = true;
  background = [0, 0, 0];
  readonly position = [0, 0, 0];
  yaw = 0;
  pitch = 0;
  speed = 3000; // world units per second

  private readonly canvas: HTMLCanvasElement;
  private readonly gl: WebGL2RenderingContext;
  private readonly program: WebGLProgram;
  private readonly uniforms: Record<string, WebGLUniformLocation | null> = {};
  private pages: WebGLTexture | null = null;
  private world: GpuMesh | null = null;
  private sky: GpuMesh | null = null;
  private readonly keys = new Set<string>();
  private lastTime = 0;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const gl = canvas.getContext("webgl2", { alpha: false });
    if (!gl) throw new Error("this browser has no WebGL2");
    this.gl = gl;
    const program = gl.createProgram()!;
    for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]] as const) {
      const shader = gl.createShader(type)!;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader) ?? "shader");
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) ?? "link");
    this.program = program;
    for (const name of ["uMatrix", "uTextured", "uGroup", "uBlended"]) {
      this.uniforms[name] = gl.getUniformLocation(program, name);
    }
    this.addControls();
    requestAnimationFrame(this.frame);
  }

  load(world: Mesh, sky: Mesh, pages: Uint8Array[]): void {
    const gl = this.gl;
    for (const old of [this.world, this.sky]) {
      if (old) {
        gl.deleteVertexArray(old.vao);
        gl.deleteBuffer(old.buffer);
      }
    }
    gl.deleteTexture(this.pages);
    this.world = this.upload(world);
    this.sky = this.upload(sky);
    this.pages = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.pages);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.R8UI, 512, 128, Math.max(1, pages.length));
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    pages.forEach((page, i) => {
      gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, i, 512, 128, 1, gl.RED_INTEGER, gl.UNSIGNED_BYTE, page);
    });
  }

  moveTo(point: CameraPoint): void {
    point.position.forEach((v, i) => (this.position[i] = v));
    this.pitch = (point.angles[0] / 2048) * Math.PI;
    this.yaw = (point.angles[1] / 2048) * Math.PI;
  }

  private upload(mesh: Mesh): GpuMesh {
    const gl = this.gl;
    const vao = gl.createVertexArray()!;
    const buffer = gl.createBuffer()!;
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, mesh.data, gl.STATIC_DRAW);
    for (let i = 0; i < 4; i++) gl.enableVertexAttribArray(i);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, STRIDE, 0);
    gl.vertexAttribPointer(1, 3, gl.UNSIGNED_BYTE, true, STRIDE, 12);
    gl.vertexAttribPointer(2, 2, gl.SHORT, false, STRIDE, 16);
    gl.vertexAttribIPointer(3, 4, gl.UNSIGNED_SHORT, STRIDE, 20);
    gl.bindVertexArray(null);
    return { vao, buffer, groups: mesh.groups };
  }

  private addControls(): void {
    const c = this.canvas;
    c.tabIndex = 0;
    c.addEventListener("keydown", (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.code === "Tab") return;
      this.keys.add(e.code);
      e.preventDefault();
    });
    c.addEventListener("keyup", (e) => this.keys.delete(e.code));
    c.addEventListener("blur", () => this.keys.clear());
    c.addEventListener("pointerdown", (e) => c.setPointerCapture(e.pointerId));
    c.addEventListener("pointermove", (e) => {
      if (!c.hasPointerCapture(e.pointerId)) return;
      this.yaw -= e.movementX * 0.004;
      this.pitch = Math.max(-1.55, Math.min(1.55, this.pitch - e.movementY * 0.004));
    });
    c.addEventListener("wheel", (e) => {
      this.speed = Math.max(200, Math.min(50000, this.speed * (e.deltaY < 0 ? 1.2 : 1 / 1.2)));
      e.preventDefault();
    }, { passive: false });
  }

  private axes() {
    const [sy, cy, sp, cp] = [Math.sin(this.yaw), Math.cos(this.yaw), Math.sin(this.pitch), Math.cos(this.pitch)];
    return { right: [cy, 0, -sy], up: [sy * sp, cp, cy * sp], forward: [-cp * sy, sp, -cp * cy] };
  }

  private move(seconds: number): void {
    const { right, forward } = this.axes();
    const key = (plus: string, minus: string) => Number(this.keys.has(plus)) - Number(this.keys.has(minus));
    const step = this.speed * seconds * (this.keys.has("ShiftLeft") ? 4 : 1);
    const ahead = key("KeyW", "KeyS");
    const side = key("KeyD", "KeyA");
    for (let i = 0; i < 3; i++) this.position[i] += (forward[i] * ahead + right[i] * side) * step;
    this.position[1] += key("KeyE", "KeyQ") * step;
  }

  /** Projection times view. `eye` is the zero vector for the sky, which stays centred on the camera. */
  private matrix(eye: number[]): Float32Array {
    const { right, up, forward } = this.axes();
    const [near, far] = [30, 300000];
    const f = 1 / Math.tan((50 * Math.PI) / 360);
    const dot = (a: number[]) => a[0] * eye[0] + a[1] * eye[1] + a[2] * eye[2];
    const sx = (f * this.canvas.height) / this.canvas.width;
    const a = (far + near) / (far - near);
    const b = (-2 * far * near) / (far - near);
    const m = new Float32Array(16);
    for (let i = 0; i < 3; i++) m.set([right[i] * sx, up[i] * f, forward[i] * a, forward[i]], i * 4);
    m.set([-dot(right) * sx, -dot(up) * f, -dot(forward) * a + b, -dot(forward)], 12);
    return m;
  }

  private draw(mesh: GpuMesh, eye: number[]): void {
    const gl = this.gl;
    gl.bindVertexArray(mesh.vao);
    gl.uniformMatrix4fv(this.uniforms.uMatrix, false, this.matrix(eye));
    const group = (g: number, blended: boolean) => {
      const [first, count] = mesh.groups[g];
      if (!count) return;
      gl.uniform1i(this.uniforms.uGroup, g);
      gl.uniform1i(this.uniforms.uBlended, Number(blended));
      gl.drawArrays(gl.TRIANGLES, first, count);
    };
    gl.disable(gl.BLEND);
    gl.depthMask(true);
    for (let g = 0; g < 4; g++) group(g, false);
    gl.enable(gl.BLEND);
    gl.depthMask(false);
    gl.blendColor(0, 0, 0, 0.5);
    gl.blendFunc(gl.CONSTANT_ALPHA, gl.CONSTANT_ALPHA);
    gl.blendEquation(gl.FUNC_ADD);
    group(0, true);
    gl.blendFunc(gl.ONE, gl.ONE);
    group(1, true);
    gl.blendEquation(gl.FUNC_REVERSE_SUBTRACT);
    group(2, true);
    gl.depthMask(true);
  }

  private readonly frame = (time: number): void => {
    requestAnimationFrame(this.frame);
    this.move(Math.min(0.1, (time - this.lastTime) / 1000));
    this.lastTime = time;
    if (this.canvas.clientWidth && this.canvas.clientHeight) this.render();
  };

  render(): void {
    const gl = this.gl;
    const c = this.canvas;
    const width = Math.max(1, Math.round(c.clientWidth * devicePixelRatio));
    const height = Math.max(1, Math.round(c.clientHeight * devicePixelRatio));
    if (c.width !== width || c.height !== height) {
      c.width = width;
      c.height = height;
    }
    gl.viewport(0, 0, width, height);
    gl.clearColor(this.background[0] / 255, this.background[1] / 255, this.background[2] / 255, 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    if (!this.world || !this.sky) return;
    gl.useProgram(this.program);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.pages);
    gl.uniform1i(this.uniforms.uTextured, Number(this.textured));
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    this.draw(this.sky, [0, 0, 0]);
    gl.clear(gl.DEPTH_BUFFER_BIT);
    this.draw(this.world, this.position);
  }
}
