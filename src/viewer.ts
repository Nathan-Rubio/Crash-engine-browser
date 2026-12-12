// WebGL2 view of a level: Crash seen through the game's own camera or an orbit camera, or a free-fly camera to explore.
import type { Atmosphere, Light } from "./atmosphere.ts";
import { STRIDE, type Mesh } from "./mesh.ts";
import { entryEid } from "./nsf.ts";
import { modelMatrix, screenModelMatrix } from "./objects.ts";
import type { Picture } from "./screens.ts";
import { PAD, rotation, type Gool, type ObjectView } from "./vm.ts";
import type { CameraPoint, Zone } from "./zones.ts";

const FRAME = 1 / 30; // the game runs its logic 30 times per second
// The PS1 screen is 512 x 240 (shown at 4:3), but the game draws only its middle 216 lines: FUN_80016A6C sets each
// frame's draw clip to y 12 - 228 around the centre at 120, and the 12 lines above and below stay black (hidden by
// the TV's overscan). The view shows those 216 lines: half-heights in screen lines, of the screen and of the view.
const SCREEN_HALF = 120;
const DRAWN_HALF = 108;
const IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
const FOCAL = 1 / Math.tan((50 * Math.PI) / 360); // 50 degrees of vertical field of view
const CHASE_HEIGHT = 500; // the chase camera looks at this point above Crash's feet (world units)

// Play-mode keys → pad bits (keyboard layout codes, so they sit in the same place on any layout)
const KEY_PAD: Record<string, number> = {
  ArrowUp: PAD.UP, KeyW: PAD.UP, ArrowDown: PAD.DOWN, KeyS: PAD.DOWN, ArrowLeft: PAD.LEFT, KeyA: PAD.LEFT,
  ArrowRight: PAD.RIGHT, KeyD: PAD.RIGHT, Space: PAD.CROSS, KeyK: PAD.CROSS, KeyJ: PAD.SQUARE, ShiftLeft: PAD.SQUARE,
  KeyL: PAD.CIRCLE, KeyI: PAD.TRIANGLE, Enter: PAD.START, Backspace: PAD.SELECT, KeyQ: PAD.L1, KeyE: PAD.R1,
};
// Standard gamepad buttons (Gamepad API "standard" mapping) → pad bits
const GAMEPAD_PAD = [
  PAD.CROSS, PAD.CIRCLE, PAD.SQUARE, PAD.TRIANGLE, PAD.L1, PAD.R1, PAD.L2, PAD.R2, PAD.SELECT, PAD.START, 0, 0,
  PAD.UP, PAD.DOWN, PAD.LEFT, PAD.RIGHT,
];

const VERTEX = `#version 300 es
precision highp float;
precision highp int;
precision highp usampler2D;
layout(location = 0) in vec3 aPosition;
layout(location = 1) in vec3 aColor;
layout(location = 2) in uint aMaterial;
layout(location = 3) in uint aBits; // packed in mesh.ts
layout(location = 4) in ivec4 aNormal; // object models: normal (length about 127), w: 1 lit, 2 one-sided
uniform mat4 uMatrix;
uniform mat4 uModel;           // object placement; identity for the world
uniform usampler2D uMaterials; // material words, 1024 per row
uniform usampler2D uTemplates; // UV templates: x = corner, y = template
uniform int uTimer;            // game frames (30 per second)
uniform int uEffect;           // zone renderer: 0x400, 0x210, 0x10, 0x100, 0x200 or 0
uniform vec4 uPlain;           // colour and amount for ordinary vertices
uniform vec4 uMarked;          // the same for marked vertices
uniform vec2 uFog;             // start depth, strength per unit of depth
uniform vec3 uFogColor;
uniform vec3 uLight;           // dark levels: light position
uniform float uDark;           // dark levels: ordinary vertices' strength term (0xFFF all dark .. -8000 full light)
uniform float uWobble[16];
uniform float uDepthBias;      // objects: world units their polygons sort nearer (the game's ordering-table bias)
uniform vec2 uDepth;           // the projection's depth terms: clip z = a * depth + b
uniform bool uLit;             // object models: apply the object's lights (NCCT), GTE units (4096 = 1)
uniform mat3 uNormal;          // the object's rotation (and mirroring), for its normals
uniform mat3 uLightDirs;       // (uLightDirs * n)[k] = light k's direction . n
uniform mat3 uLightColors;     // column k = light k's colour
uniform vec3 uAmbient;
out vec3 vColor;
out vec2 vUv;
flat out uvec4 vTexture;
flat out int vOneSided;

uint bits(int from, int count) { return (aBits >> from) & ((1u << count) - 1u); }

void main() {
  bool marked = bits(27, 1) != 0u;
  vec3 position = (uModel * vec4(aPosition, 1.0)).xyz;
  if (uEffect == 0x100 && marked) position.y += uWobble[bits(28, 4)];
  gl_Position = uMatrix * vec4(position, 1.0);
  if (uDepthBias != 0.0) {
    // same place on screen, depth-tested as if nearer (or farther) by the bias. Pushed past the near plane (NEAR =
    // 30), it stays just inside it: the game's ordering table puts those polygons in its nearest slot, still drawn
    // (N. Sanity Beach's waves have bias 200, 2133 units, and lie within 3000 units of the camera)
    float w = max(gl_Position.w - uDepthBias, min(gl_Position.w, 31.0));
    gl_Position.z = (uDepth.x + uDepth.y / w) * gl_Position.w;
  }

  vec3 color = aColor;
  if (uLit && (aNormal.w & 1) != 0) {
    // model_render's NCCT: light intensities, then ambient + colour matrix, then times the material colour
    vec3 n = uNormal * vec3(aNormal.xyz) * 256.0;
    vec3 intensity = clamp(uLightDirs * n / 4096.0, 0.0, 32767.0);
    vec3 light = clamp(uAmbient + uLightColors * intensity / 4096.0, 0.0, 32767.0);
    color = min(color * light / 4096.0, 1.0);
  }
  if (uEffect == 0x400) {
    vec3 d = abs(position - uLight);
    float distance = d.x + d.y + d.z;
    float amount = distance * (2.0 - 1.0 / 1024.0) + (marked ? -14000.0 : uDark);
    color = mix(color, uFogColor, clamp(amount, 0.0, 4095.0) / 4096.0);
  }
  if ((uEffect & 0x200) != 0) {
    vec4 light = marked ? uMarked : uPlain;
    color = clamp(mix(color, light.rgb, light.a), 0.0, 1.0);
  }
  if ((uEffect & 0x10) != 0 && gl_Position.w > uFog.x) {
    float amount = min((gl_Position.w - uFog.x) * uFog.y, 7.99); // may overshoot, like the hardware
    color = clamp(mix(color, uFogColor, amount), 0.0, 1.0);
  }
  vColor = color;
  vOneSided = uLit ? (aNormal.w >> 1) & 1 : 0;

  // texture info word of the current animation frame, then everything the fragment shader needs from it
  uint frame = (uint(uTimer >> int(bits(22, 3))) + bits(12, 5)) & bits(17, 5);
  int index = int(aMaterial + frame);
  uint info = texelFetch(uMaterials, ivec2(index & 1023, index >> 10), 0).r;
  uint mode = (info >> 20) & 3u;
  uvec2 corner = texelFetch(uTemplates, ivec2(int(bits(25, 2)), int(info >> 22)), 0).rg;
  vUv = vec2(corner) + vec2(float((((info >> 13) & 31u) << 3) >> mode), float((info & 31u) * 4u));
  // page + 1 (0 = untextured), colour mode | page column << 2, palette x in halfwords, palette row
  vTexture = uvec4(bits(0, 8), mode | (((info >> 18) & 3u) << 2), bits(8, 4) * 16u, (info >> 6) & 127u);
}`;

// Pages are raw 64 KB chunks, 512 bytes x 128 rows. Like the PS1 GPU: find the texel, then its palette entry.
// The title screens' tile pictures: one RGBA quad in PS1 screen pixels (512 x 240, y down, from the centre).
const PICTURE_VERTEX = `#version 300 es
uniform vec4 uRect; // left, top, width, height in screen pixels
out vec2 vUv;
void main() {
  vec2 corner = vec2(gl_VertexID & 1, gl_VertexID >> 1);
  vUv = corner;
  vec2 p = uRect.xy + corner * uRect.zw;
  gl_Position = vec4(p.x / 256.0, -p.y / 108.0, 0.0, 1.0); // the view is the middle 216 lines (DRAWN_HALF)
}`;

const PICTURE_FRAGMENT = `#version 300 es
precision mediump float;
uniform sampler2D uPicture;
in vec2 vUv;
out vec4 color;
void main() {
  color = texture(uPicture, vUv);
  if (color.a < 0.5) discard; // palette colour 0 is see-through
}`;

const FRAGMENT = `#version 300 es
precision highp float;
precision highp int;
precision highp usampler2DArray;
uniform usampler2DArray uPages;
uniform bool uTextured;
uniform int uGroup;    // semi-transparency group being drawn, 3 = opaque
uniform bool uBlended; // false = solid texels, true = the semi-transparent ones
uniform bool uCull;    // drop one-sided polygons that face away (model_render's NCLIP); only for CULLED models
uniform bool uMirror;  // the object's scale.x is negative: model_render keeps the other winding
in vec3 vColor;
in vec2 vUv;
flat in uvec4 vTexture;
flat in int vOneSided;
out vec4 color;

uint byteAt(int x, int y) { return texelFetch(uPages, ivec3(x & 511, y & 127, int(vTexture.x) - 1), 0).r; }
uint halfAt(int x, int y) { return byteAt(2 * x, y) | (byteAt(2 * x + 1, y) << 8); }

void main() {
  // model_render's NCLIP test: a one-sided polygon facing away is not drawn (the sign flips with a mirrored object)
  if (uCull && vOneSided != 0 && gl_FrontFacing == uMirror) discard;
  bool semi = uGroup != 3;
  vec3 rgb = vColor;
  if (uTextured && vTexture.x != 0u) {
    // truncated like the PS1 GPU: with inclusive corners (0..63) the last row and column of a texture never show,
    // which multi-piece pictures rely on (their pieces' edge texels are not part of the picture); the small margin
    // keeps float error at a polygon's first edge from wrapping to the far side of the page
    ivec2 uv = ivec2(floor(vUv + 0.001)) & ivec2(255, 127);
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

/**
 * Models drawn with the game's back-face test (model_render's NCLIP). Only the Temple Ruins snake (PlanC, JuPsV) for
 * now: without it the far side of its hood z-fights the patterned front. Every other model is drawn from both sides,
 * as before (the test inverted the title screen's screen-space models).
 */
const CULLED = new Set([entryEid("JuPsV")]);

/** A place to look from: position (world units) and angles (radians), as the viewer keeps its own. */
interface Eye {
  position: number[];
  pitch: number;
  yaw: number;
  roll: number;
}

interface GpuMesh {
  vao: WebGLVertexArrayObject;
  buffer: WebGLBuffer;
  groups: Mesh["groups"];
  materials: WebGLTexture;
}

/** game: the game's camera paths; orbit: a chase camera turned with the mouse; free: fly anywhere, Crash left alone. */
export type CameraMode = "game" | "orbit" | "free";
const CAMERA_MODES: CameraMode[] = ["game", "orbit", "free"];

export interface Level {
  id: number;
  /** The game's projection distance H (288 in gameplay levels); the game camera sees with focal length H / 192. */
  projection: number;
  world: Mesh;
  /** Sky domes by WGEO EID; the current zone says which ones to draw. */
  skies: Map<number, Mesh>;
  zones: Zone[];
  /** The same zones by ZDAT EID. */
  zonesByEid: Map<number, Zone>;
  /**
   * The title level only: a mesh per (non-sky) world by WGEO EID, the island map's level circles animating for the nodes
   * `reached` says. The game draws only the current zone's worlds, and the map's islands share one space.
   */
  worldParts?: (reached: (node: number) => boolean) => Map<number, Mesh>;
  /** The level's objects, run by the GOOL interpreter. */
  objects: LevelObjects;
  /** A title screen's tile picture by MDAT EID (the title level only). */
  picture?: (eid: number) => Picture | null;
  pages: Uint8Array[];
  uvTemplates: Uint8Array | null;
  atmosphere: Atmosphere;
}

export interface LevelObjects {
  vm: Gool;
  /** Mesh of one model animation frame in model coordinates, or null if it cannot be built. */
  model: (eid: number, frame: number) => Mesh | null;
  /** Sprite quads of the sprite objects, facing the given camera axes. */
  sprites: (views: ObjectView[], right: number[], up: number[]) => Mesh;
  /** Quads of the screen-space objects (the HUD), in pixels from the centre of the 512 x 240 screen. */
  hud: (views: ObjectView[]) => Mesh;
}

export class Viewer {
  textured = true;
  effects = true;
  showObjects = true;
  readonly position = [0, 0, 0];
  yaw = 0;
  pitch = 0;
  roll = 0;
  speed = 3000; // world units per second
  /** Game and orbit: the pad drives Crash and the camera follows him. Free (or no Crash): the free-fly camera. */
  cameraMode: CameraMode = "game";
  /** The game page: only the game camera (C does nothing). */
  lockCamera = false;
  /** The game stands still (the game page's menu is open): no frames run, the picture stays. */
  frozen = false;
  distance = 2400; // orbit camera distance from Crash (world units)

  private readonly canvas: HTMLCanvasElement;
  private readonly gl: WebGL2RenderingContext;
  private readonly program: WebGLProgram;
  private readonly pictureProgram: WebGLProgram;
  private picture: { eid: number; texture: WebGLTexture | null; width: number; height: number } | null = null;
  private readonly uniforms: Record<string, WebGLUniformLocation | null> = {};
  private pages: WebGLTexture | null = null;
  private templates: WebGLTexture | null = null;
  private level: Level | null = null;
  private world: GpuMesh | null = null;
  private skies = new Map<number, GpuMesh>();
  /** Level.worldParts uploaded, and the progress bits (g[73], g[75]) they were built for. */
  private parts = new Map<number, GpuMesh>();
  private partsKey = "";
  private models = new Map<string, GpuMesh | null>(); // by "eid:frame"
  private sprites: GpuMesh | null = null;
  private spriteView = ""; // game frame and camera angles the sprite quads were built for
  /** Screen-space objects (HUD, the bridge levels' mist bands), one mesh per depth they sort at, farthest first. */
  private hud: { mesh: GpuMesh; depth: number }[] = [];
  private hudFrame = -1; // game frame the HUD quads were built for
  private timer = 0;
  private pending = 0; // seconds not yet turned into game frames
  /** The water wobble table (world_draw_wobble, 80019DE0), with the level's step and size (FUN_8002EBB4). */
  private wobble: number[] = [];
  private wobbleStep = 1;
  private wobbleSize = 0x17;
  private readonly keys = new Set<string>();
  private readonly tapped = new Set<string>(); // keys pressed since the last game frame (a tap shorter than a frame still counts)
  private lastTime = 0;
  private fadeShown = 0; // the game's screen fade as last applied to the canvas
  private levelAsked = false; // the level's switch request has been passed on
  /** Called once when the game asks for another level (g_nextLevelId): Game Over, level ends, quitting from the pause. */
  onLevelRequest: ((level: number, gameMode: number, paused: boolean) => void) | null = null;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const gl = canvas.getContext("webgl2", { alpha: false });
    if (!gl) throw new Error("this browser has no WebGL2");
    this.gl = gl;
    const link = (vertex: string, fragment: string) => {
      const program = gl.createProgram()!;
      for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
        const shader = gl.createShader(type)!;
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader) ?? "shader");
        gl.attachShader(program, shader);
      }
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) ?? "link");
      return program;
    };
    const program = (this.program = link(VERTEX, FRAGMENT));
    this.pictureProgram = link(PICTURE_VERTEX, PICTURE_FRAGMENT);
    for (const name of [
      "uMatrix", "uModel", "uTextured", "uGroup", "uBlended", "uPages", "uMaterials", "uTemplates", "uTimer", "uEffect", "uPlain",
      "uMarked", "uFog", "uFogColor", "uLight", "uDark", "uWobble", "uDepthBias", "uDepth", "uLit", "uNormal", "uLightDirs",
      "uLightColors", "uAmbient", "uMirror", "uCull",
    ]) {
      this.uniforms[name] = gl.getUniformLocation(program, name);
    }
    this.addControls();
    requestAnimationFrame(this.frame);
  }

  load(level: Level): void {
    const gl = this.gl;
    for (const old of [this.world, this.sprites, ...this.hud.map((h) => h.mesh), ...this.skies.values(), ...this.models.values(), ...this.parts.values()]) {
      this.release(old);
    }
    this.parts.clear();
    this.partsKey = "";
    this.models.clear();
    this.sprites = null;
    this.spriteView = "";
    this.hud = [];
    this.hudFrame = -1;
    gl.deleteTexture(this.pages);
    gl.deleteTexture(this.templates);
    gl.deleteTexture(this.picture?.texture ?? null);
    this.picture = null;
    this.level = level;
    [this.wobbleStep, this.wobbleSize] = wobbleParams(level.id);
    this.wobble = Array.from({ length: 16 }, (_, i) => ((this.wobbleSize + 1) >> 3) * i - this.wobbleSize);
    this.levelAsked = false;
    this.world = this.upload(level.world);
    this.skies = new Map([...level.skies].map(([eid, mesh]) => [eid, this.upload(mesh)]));
    this.pages = this.texture(gl.TEXTURE_2D_ARRAY);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.R8UI, 512, 128, Math.max(1, level.pages.length));
    level.pages.forEach((page, i) => {
      gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, i, 512, 128, 1, gl.RED_INTEGER, gl.UNSIGNED_BYTE, page);
    });
    this.templates = this.texture(gl.TEXTURE_2D);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RG8UI, 4, 1024);
    if (level.uvTemplates) {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 4, 1024, gl.RG_INTEGER, gl.UNSIGNED_BYTE, level.uvTemplates);
    }
  }

  private release(mesh: GpuMesh | null): void {
    if (!mesh) return;
    this.gl.deleteVertexArray(mesh.vao);
    this.gl.deleteBuffer(mesh.buffer);
    this.gl.deleteTexture(mesh.materials);
  }

  /** A new texture, bound on a unit of its own (3) so that making one never replaces what units 0-2 hold for drawing. */
  private texture(target: number): WebGLTexture {
    const gl = this.gl;
    const texture = gl.createTexture()!;
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(target, texture);
    gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    return texture;
  }

  /** The zone with the camera path point nearest Crash (play mode) or the free camera; the game's zone on the title screens. */
  private zone(): Zone | null {
    if (this.title()) {
      const zone = this.level?.zonesByEid.get(this.level.objects.vm.zoneEid());
      if (zone) return zone;
    }
    let best: Zone | null = null;
    let bestDistance = Infinity;
    const focus = this.focus();
    for (const zone of this.level?.zones ?? []) {
      for (const path of zone.paths) {
        for (const { position } of path) {
          const distance = Math.hypot(...position.map((v, i) => v - focus[i]));
          if (distance < bestDistance) [best, bestDistance] = [zone, distance];
        }
      }
    }
    return best;
  }

  /** Called when the camera mode changes (C key or setCameraMode). */
  onModeChange: (() => void) | null = null;

  setCameraMode(mode: CameraMode): void {
    this.cameraMode = mode;
    this.roll = 0; // only the game camera rolls; it sets roll again on its next frame
    if (mode === "orbit") this.pitch = Math.max(-1.4, Math.min(0.3, this.pitch));
    this.onModeChange?.();
  }

  /** True while Crash is in the level and the pad drives him (game or orbit camera); on the title level, always. */
  playing(): boolean {
    return this.cameraMode !== "free" && (!!this.level?.objects.vm.crash() || this.title());
  }

  /** The title level (title, menus, island map): its own camera only, as there is no Crash to orbit. */
  private title(): boolean {
    return !!this.level?.objects.vm.screens;
  }

  /** Held pad bits from the keyboard and the first connected gamepad (play mode only: free mode leaves Crash alone). */
  private buttons(): number {
    let bits = 0;
    const codes = [...this.keys, ...this.tapped];
    this.tapped.clear();
    if (!this.playing()) return 0;
    for (const code of codes) bits |= KEY_PAD[code] ?? 0;
    for (const pad of navigator.getGamepads?.() ?? []) {
      if (!pad) continue;
      pad.buttons.forEach((b, i) => {
        if (b.pressed) bits |= GAMEPAD_PAD[i] ?? 0;
      });
      const [x, y] = pad.axes;
      if (y < -0.5) bits |= PAD.UP;
      if (y > 0.5) bits |= PAD.DOWN;
      if (x < -0.5) bits |= PAD.LEFT;
      if (x > 0.5) bits |= PAD.RIGHT;
      break;
    }
    return bits;
  }

  private tick(): void {
    this.timer++;
    const objects = this.level?.objects;
    if (objects) {
      const seen = this.objectEye();
      const view = { ...this.axes(seen), focal: this.screenFocal(), eye: seen === this ? undefined : [...seen.position] };
      objects.vm.tick(this.position, this.yaw, this.buttons(), view);
      // texture pages the scripts wrote to (the memory card's save icons)
      if (objects.vm.pageEdits.size && this.gl && this.level) {
        const gl = this.gl;
        gl.activeTexture(gl.TEXTURE3);
        gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.pages);
        for (const page of objects.vm.pageEdits) {
          const i = this.level.pages.indexOf(page);
          if (i >= 0) gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, i, 512, 128, 1, gl.RED_INTEGER, gl.UNSIGNED_BYTE, page);
        }
        objects.vm.pageEdits.clear();
      }
      // the game's fade to and from black (deaths, respawns); the bars around the 4:3 view are black anyway
      if (objects.vm.nextLevel !== -1 && !this.levelAsked) {
        this.levelAsked = true;
        this.onLevelRequest?.(objects.vm.nextLevel, objects.vm.global(17) | 0, objects.vm.paused);
      }
      const fade = objects.vm.screenFade();
      if (fade !== this.fadeShown) {
        this.canvas.style.filter = fade ? `brightness(${1 - fade})` : "";
        this.fadeShown = fade;
      }
    }
    if (!objects?.vm.paused) this.level?.atmosphere.tick(objects?.vm.darkSource() ?? null);
    if (!objects?.vm.paused) {
      const [step, size] = [this.wobbleStep, this.wobbleSize];
      this.wobble.forEach((v, i) => (this.wobble[i] = v + step > size ? 1 - size : v + step));
    }
  }

  moveTo(point: CameraPoint): void {
    point.position.forEach((v, i) => (this.position[i] = v));
    this.pitch = (point.angles[0] / 2048) * Math.PI;
    this.yaw = (point.angles[1] / 2048) * Math.PI;
    this.roll = 0;
  }

  private upload(mesh: Mesh): GpuMesh {
    const gl = this.gl;
    const vao = gl.createVertexArray()!;
    const buffer = gl.createBuffer()!;
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, mesh.data, gl.STATIC_DRAW);
    for (let i = 0; i < 5; i++) gl.enableVertexAttribArray(i);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, STRIDE, 0);
    gl.vertexAttribPointer(1, 3, gl.UNSIGNED_BYTE, true, STRIDE, 12);
    gl.vertexAttribIPointer(2, 1, gl.UNSIGNED_INT, STRIDE, 16);
    gl.vertexAttribIPointer(3, 1, gl.UNSIGNED_INT, STRIDE, 20);
    gl.vertexAttribIPointer(4, 4, gl.BYTE, STRIDE, 24);
    gl.bindVertexArray(null);
    const rows = Math.max(1, Math.ceil(mesh.materials.length / 1024));
    const words = new Uint32Array(rows * 1024);
    words.set(mesh.materials);
    const materials = this.texture(gl.TEXTURE_2D);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32UI, 1024, rows, 0, gl.RED_INTEGER, gl.UNSIGNED_INT, words);
    return { vao, buffer, groups: mesh.groups, materials };
  }

  private addControls(): void {
    const c = this.canvas;
    c.tabIndex = 0;
    c.addEventListener("keydown", (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.code === "Tab") return;
      if (e.code === "KeyC" && !e.repeat && !this.lockCamera) {
        this.setCameraMode(CAMERA_MODES[(CAMERA_MODES.indexOf(this.cameraMode) + 1) % CAMERA_MODES.length]);
      }
      this.keys.add(e.code);
      this.tapped.add(e.code);
      e.preventDefault();
    });
    c.addEventListener("keyup", (e) => this.keys.delete(e.code));
    c.addEventListener("blur", () => this.keys.clear());
    c.addEventListener("pointerdown", (e) => c.setPointerCapture(e.pointerId));
    c.addEventListener("pointermove", (e) => {
      if (!c.hasPointerCapture(e.pointerId) || this.gameView()) return;
      this.yaw -= e.movementX * 0.004;
      const [low, high] = this.playing() ? [-1.4, 0.3] : [-1.55, 1.55];
      this.pitch = Math.max(low, Math.min(high, this.pitch - e.movementY * 0.004));
    });
    c.addEventListener("wheel", (e) => {
      e.preventDefault();
      if (this.gameView()) return;
      const step = e.deltaY < 0 ? 1.2 : 1 / 1.2;
      if (this.playing()) this.distance = Math.max(400, Math.min(6000, this.distance / step));
      else this.speed = Math.max(200, Math.min(50000, this.speed * step));
    }, { passive: false });
  }

  /** Camera axes from yaw, pitch and roll (the view's, or a given camera's), as camera_setup_matrices (80017A14) builds them. */
  private axes(at: Eye = this) {
    const { yaw, pitch, roll } = at;
    const [sy, cy, sp, cp] = [Math.sin(yaw), Math.cos(yaw), Math.sin(pitch), Math.cos(pitch)];
    const right0 = [cy, 0, -sy];
    const up0 = [sy * sp, cp, cy * sp];
    const forward = [-cp * sy, sp, -cp * cy];
    if (!roll) return { right: right0, up: up0, forward };
    const [sz, cz] = [Math.sin(roll), Math.cos(roll)];
    return { right: right0.map((v, i) => cz * v + sz * up0[i]), up: up0.map((v, i) => cz * v - sz * right0[i]), forward };
  }

  /**
   * Where the objects are seen from: the view itself, or with the game camera in a zone with flag 0x1000 (Cortex's
   * airship) the game's separate fixed object view (Gool.objectCamera), while the world turns with the game camera.
   */
  private objectEye(): Eye {
    const fixed = this.gameView() ? this.level?.objects.vm.objectCamera() : null;
    if (!fixed) return this;
    const [pitch, yaw, roll] = fixed.rotation.map((a) => (a / 2048) * Math.PI);
    return { position: fixed.position, pitch, yaw, roll };
  }

  /** True while the game's camera drives the view. */
  private gameView(): boolean {
    return (this.cameraMode === "game" || this.title()) && this.playing();
  }

  /** Focal length (vertical, for a 4:3 view): the game's projection for the game camera, else 50 degrees. */
  private focal(): number {
    return this.gameView() && this.level ? (this.level.objects.vm.projection || this.level.projection) / 192 : FOCAL;
  }

  /** Where the camera looks from: the game camera, behind and above Crash (orbit), or the free-fly position. */
  private follow(seconds: number): void {
    const vm = this.level?.objects.vm;
    const crash = vm?.crash();
    if (this.cameraMode === "free" || !vm || (!crash && !this.title())) return;
    if (this.cameraMode === "game" || this.title() || !crash) {
      // the game camera, as the camera paths place it; before it has a path (or while Crash is gone) the view stays put
      const game = vm.gameCamera();
      if (!game) return;
      game.position.forEach((v, i) => (this.position[i] = v));
      [this.pitch, this.yaw, this.roll] = game.rotation.map((a) => (a / 2048) * Math.PI);
      return;
    }
    // the right stick turns the camera too
    for (const pad of navigator.getGamepads?.() ?? []) {
      if (!pad) continue;
      const [, , x = 0, y = 0] = pad.axes;
      if (Math.abs(x) > 0.2) this.yaw -= x * 2.5 * seconds;
      if (Math.abs(y) > 0.2) this.pitch = Math.max(-1.4, Math.min(0.3, this.pitch - y * 1.5 * seconds));
      break;
    }
    this.pitch = Math.max(-1.4, Math.min(0.3, this.pitch));
    const { forward } = this.axes();
    for (let i = 0; i < 3; i++) this.position[i] = crash.position[i] + (i === 1 ? CHASE_HEIGHT : 0) - forward[i] * this.distance;
  }

  /** The point the view is about: Crash in play mode, else the camera. */
  private focus(): number[] {
    const crash = this.cameraMode !== "free" ? this.level?.objects.vm.crash() : null;
    return crash ? crash.position : this.position;
  }

  private move(seconds: number): void {
    if (this.playing()) return;
    const { right, forward } = this.axes();
    const key = (plus: string, minus: string) => Number(this.keys.has(plus)) - Number(this.keys.has(minus));
    const step = this.speed * seconds * (this.keys.has("ShiftLeft") ? 4 : 1);
    const ahead = key("KeyW", "KeyS");
    const side = key("KeyD", "KeyA");
    for (let i = 0; i < 3; i++) this.position[i] += (forward[i] * ahead + right[i] * side) * step;
    this.position[1] += key("KeyE", "KeyQ") * step;
  }

  /** Projection times view (the view's, or `at`'s). `eye` is the zero vector for the sky, which stays centred on the camera. */
  private matrix(eye: number[], at: Eye = this): Float32Array {
    const { right, up, forward } = this.axes(at);
    const [near, far] = [NEAR, FAR];
    const f = this.focal();
    const dot = (a: number[]) => a[0] * eye[0] + a[1] * eye[1] + a[2] * eye[2];
    const sx = (f * 3) / 4; // f is for the whole 4:3 screen; the view is its middle 216 lines (see render)
    const fy = (f * SCREEN_HALF) / DRAWN_HALF;
    const a = (far + near) / (far - near);
    const b = (-2 * far * near) / (far - near);
    const m = new Float32Array(16);
    for (let i = 0; i < 3; i++) m.set([right[i] * sx, up[i] * fy, forward[i] * a, forward[i]], i * 4);
    m.set([-dot(right) * sx, -dot(up) * fy, -dot(forward) * a + b, -dot(forward)], 12);
    return m;
  }

  /** Focal length that takes camera space onto the PS1 screen as screenMatrix places it (see ScreenView). */
  private screenFocal(): number {
    return this.focal();
  }

  /** The PS1 screen (512 x 240) for the screen-space objects: x right and y up in pixels from its centre; the view shows its middle 216 lines. */
  private screenMatrix(): Float32Array {
    const m = new Float32Array(16);
    m[0] = 1 / 256;
    m[5] = 1 / DRAWN_HALF;
    m[10] = 1;
    m[15] = 1;
    return m;
  }

  /**
   * The screen matrix for screen-space models (FUN_8003A144 with the screen flag): pixels as screenMatrix, all at the
   * ordering-table depth `at`, like the HUD. The game's matrix has no depth row, so every polygon lands at that depth;
   * a sliver of the model's own depth keeps its nearer side in front here.
   */
  private flatScreenMatrix(at: number): Float32Array {
    const depth = Math.max(NEAR + 1, at);
    const m = this.screenMatrix();
    m[10] = -1e-6;
    m[14] = (FAR + NEAR) / (FAR - NEAR) + (-2 * FAR * NEAR) / (FAR - NEAR) / depth;
    return m;
  }

  private draw(mesh: GpuMesh, view: Float32Array, model: Float32Array<ArrayBuffer> = IDENTITY, bias = 0): void {
    const gl = this.gl;
    gl.bindVertexArray(mesh.vao);
    gl.uniform1f(this.uniforms.uDepthBias, bias);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, mesh.materials);
    gl.uniformMatrix4fv(this.uniforms.uMatrix, false, view);
    gl.uniformMatrix4fv(this.uniforms.uModel, false, model);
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
    const seconds = Math.min(0.1, (time - this.lastTime) / 1000);
    this.lastTime = time;
    if (!this.frozen) {
      this.move(seconds);
      for (this.pending += seconds; this.pending >= FRAME; this.pending -= FRAME) this.tick();
      this.follow(seconds);
    }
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
    // black bars around the view: the 216 lines of the 512 x 240 screen the game draws, at the screen's 4:3 shape
    gl.disable(gl.SCISSOR_TEST);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const shape = (3 / 4) * (DRAWN_HALF / SCREEN_HALF); // height / width
    const w = Math.min(width, Math.round(height / shape));
    const h = Math.min(height, Math.round(width * shape));
    const [x0, y0] = [Math.floor((width - w) / 2), Math.floor((height - h) / 2)];
    gl.viewport(x0, y0, w, h);
    gl.scissor(x0, y0, w, h);
    gl.enable(gl.SCISSOR_TEST);
    const zone = this.zone();
    const [r, g, b] = (this.level?.objects.vm.skyCleared() !== false && zone?.skyColor) || [0, 0, 0];
    gl.clearColor(r / 255, g / 255, b / 255, 1);
    gl.depthMask(true);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    if (!this.world || !this.level) return;
    this.drawPicture();
    const worldShown = this.level.objects.vm.worldShown();
    gl.useProgram(this.program);
    const u = this.uniforms;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.pages);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, this.templates);
    gl.uniform1i(u.uPages, 0);
    gl.uniform1i(u.uMaterials, 1);
    gl.uniform1i(u.uTemplates, 2);
    gl.uniform1i(u.uTextured, Number(this.textured));
    gl.uniform1i(u.uTimer, this.level.objects.vm.timer());
    const effect = this.effects && zone ? worldEffect(zone) : 0;
    const light = ({ color, amount }: Light) => [...color.map((c) => c / 255), amount / 4096];
    gl.uniform4fv(u.uPlain, light(this.level.atmosphere.plain));
    gl.uniform4fv(u.uMarked, light(this.level.atmosphere.marked));
    gl.uniform2fv(u.uFog, zone ? [fogStart(zone, this.level.id, this.level.objects.vm.global(3)), 2 ** zone.fogShift / 4096] : [0, 0]);
    gl.uniform3fv(u.uFogColor, (zone?.fogColor ?? [0, 0, 0]).map((c) => c / 255));
    gl.uniform3fv(u.uLight, this.level.atmosphere.dark.light); // Aku Aku, or Crash without him
    gl.uniform1f(u.uDark, this.level.atmosphere.dark.plain);
    gl.uniform1fv(u.uWobble, this.wobble.map(Math.abs));
    gl.uniform2f(u.uDepth, (FAR + NEAR) / (FAR - NEAR), (-2 * FAR * NEAR) / (FAR - NEAR));
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.uniform1i(u.uEffect, effect === 0x10 ? 0 : effect); // the plain fog renderer leaves the sky alone
    for (const eid of worldShown ? zone?.worlds ?? [] : []) {
      const sky = this.skies.get(eid);
      if (sky) this.draw(sky, this.matrix([0, 0, 0]));
    }
    gl.clear(gl.DEPTH_BUFFER_BIT);
    gl.uniform1i(u.uEffect, effect);
    const eye = this.matrix(this.position);
    const parts = this.zoneParts();
    if (worldShown && parts && zone) {
      for (const eid of zone.worlds) {
        const mesh = parts.get(eid);
        if (mesh) this.draw(mesh, eye);
      }
    } else if (worldShown) this.draw(this.world, eye);
    if (!this.showObjects) return;
    gl.uniform1i(u.uEffect, 0); // objects have their own lighting in the game; not the world renderer's
    const seen = this.objectEye();
    const objectMatrix = seen === this ? eye : this.matrix(seen.position, seen);
    const objects = this.level.objects;
    const all = objects.vm.views();
    const views = all.filter((v) => !v.screen);
    // CVTX models with mode 0x200 take the screen matrix (model_draw_cvtx → FUN_8003A144): the result screen's gems
    // and keys. SVTX models ignore the flag in the game (FUN_80018964 always uses the camera matrix); the engine still
    // leaves screen-space SVTX models out, as it always has
    const projection = objects.vm.projection || this.level.projection;
    for (const view of all) {
      if (view.kind !== 1) continue;
      const onScreen = view.screen && view.cvtx;
      if (view.screen && !onScreen) continue;
      const key = `${view.eid}:${view.frame}`;
      let mesh = this.models.get(key);
      if (mesh === undefined) {
        const built = objects.model(view.eid, view.frame);
        mesh = built ? this.upload(built) : null;
        this.models.set(key, mesh);
      }
      const light = mesh && this.objectLight(view, onScreen ? null : zone, seen);
      if (!mesh || !light) continue;
      this.setLight(light, view);
      if (onScreen) this.draw(mesh, this.flatScreenMatrix(projection - view.orderBias * ORDER_SLOT), screenModelMatrix(view));
      else this.draw(mesh, objectMatrix, modelMatrix(view), view.orderBias * ORDER_SLOT);
    }
    gl.uniform1i(u.uLit, 0);
    const key = `${this.timer},${seen.yaw},${seen.pitch},${seen.roll}`;
    if (key !== this.spriteView) {
      const { right, up } = this.axes(seen);
      this.release(this.sprites);
      this.sprites = this.upload(objects.sprites(views.filter((v) => v.kind === 2 || v.kind === 5), right, up));
      this.spriteView = key;
    }
    if (this.sprites) this.draw(this.sprites, objectMatrix);
    // Screen-space objects go into the ordering table like other sprites (sprite_draw, 8003A76C: slot base + bias -
    // (sz0 + sz1 + sz2) / 32), at depth H (FUN_8003A144), so each sorts with the world as a point at depth
    // H - bias * 32 / 3 would: the HUD (bias 0) in front of nearly everything, the bridge levels' mist band (BridC,
    // bias -501) far behind the bridge. Drawn depth-tested at that depth, the farthest first. A positive bias can put
    // that depth inside the near plane (collected fruit flying to the counter: bias 25, 288 - 267 = 21 units), which
    // the ordering table does not have: such groups stay just beyond it, still drawn in their order (equal depths pass).
    if (this.hudFrame !== this.timer) {
      for (const { mesh } of this.hud) this.release(mesh);
      const projection = objects.vm.projection || this.level.projection;
      const groups = new Map<number, ObjectView[]>();
      for (const v of all) if (v.screen) groups.set(v.orderBias, [...(groups.get(v.orderBias) ?? []), v]);
      this.hud = [...groups]
        .map(([bias, group]) => ({ mesh: this.upload(objects.hud(group)), at: projection - bias * ORDER_SLOT }))
        .sort((a, b) => b.at - a.at)
        .map(({ mesh, at }) => ({ mesh, depth: Math.max(NEAR + 1, at) }));
      this.hudFrame = this.timer;
    }
    // the screen matrix gives w = 1: a depth bias of 1 - depth puts the quads at that depth (see the vertex shader)
    for (const { mesh, depth } of this.hud) this.draw(mesh, this.screenMatrix(), IDENTITY, 1 - depth);
  }

  /**
   * An object's lights for this frame: its own block, changed by the zone's distance effect as FUN_800180CC does for
   * everything but Crash and mode-0x400 objects. Null when the game would not draw it (too deep in the effect).
   */
  private objectLight(view: ObjectView, zone: Zone | null, seen: Eye): number[] | null {
    const vm = this.level!.objects.vm;
    const light = [...view.light];
    if (view.player || view.ownLight || !zone) return light;
    const { mode, base } = vm.lightEffect();
    const s16 = (v: number) => (v << 16) >> 16;
    const { forward } = this.axes(seen);
    const depth = forward.reduce((n, f, a) => n + f * (view.position[a] - seen.position[a]), 0);
    const past = Math.trunc(depth - objectFogStart(zone, this.level!.id, this.level!.objects.vm.global(3)));
    if (mode === 3) {
      // darker with depth; the block is read unsigned, so negative entries grow instead
      const d = past < 1 ? 0 : past >> 2;
      if (d > 28000) return null;
      return base.map((v) => s16(Math.max(0, v - d)));
    }
    if (mode === 2) {
      const d = past < 1 ? 0 : past * 8;
      if (d > 0x7fff) return null;
      return base.map((v, i) => s16(Math.min(i < 12 ? 0x7fff : 0x1000, v + d)));
    }
    if (mode === 4) {
      // the three lights point from the object (800 units below its position) to the dark levels' light source,
      // weaker with distance and brighter while Aku Aku's light is on (a smaller divisor)
      const source = this.level!.atmosphere.dark.light;
      const divisor = Math.max(1, this.level!.atmosphere.dark.divisor);
      const delta = [0, 1, 2].map((a) => source[a] - view.position[a] + (a === 1 ? 800 : 0));
      const distance = Math.max(1, Math.trunc(Math.hypot(...delta)));
      const reach = 6000 - distance;
      const v = delta.map((d) => (reach < 0 ? 0 : Math.max(-6000, Math.min(6000, Math.trunc(((d / distance) * 256 * reach) / divisor)))));
      for (let k = 0; k < 3; k++) light.splice(3 * k, 3, ...v);
      light.splice(9, 3, ...new Array(3).fill(Math.trunc(Math.hypot(...v)) >> 5));
    }
    return light;
  }

  /** Loads an object's lights (24 s16, ObjectView.light) and rotation into the lighting uniforms. */
  private setLight(light: number[], view: ObjectView): void {
    const gl = this.gl;
    const u = this.uniforms;
    const r = rotation(view.rotation, (a) => Math.sin((a / 4096) * 2 * Math.PI), (a) => Math.cos((a / 4096) * 2 * Math.PI));
    const normal = new Float32Array(9);
    const dirs = new Float32Array(9);
    const colors = new Float32Array(9);
    for (let row = 0; row < 3; row++) {
      for (let col = 0; col < 3; col++) {
        normal[col * 3 + row] = r[row][col] * Math.sign(view.scale[col] || 1);
        dirs[col * 3 + row] = light[3 * row + col]; // row k = light k's direction
        colors[col * 3 + row] = light[12 + 3 * col + row]; // column k = light k's colour
      }
    }
    gl.uniform1i(u.uLit, 1);
    gl.uniform1i(u.uMirror, view.scale[0] < 0 ? 1 : 0);
    gl.uniform1i(u.uCull, CULLED.has(view.eid) ? 1 : 0);
    gl.uniformMatrix3fv(u.uNormal, false, normal);
    gl.uniformMatrix3fv(u.uLightDirs, false, dirs);
    gl.uniformMatrix3fv(u.uLightColors, false, colors);
    gl.uniform3fv(u.uAmbient, [0, 1, 2].map((j) => (light[9 + j] * light[21 + j]) >> 8));
  }

  /** The title level's per-world meshes, rebuilt when the map's progress bits change; null elsewhere. */
  private zoneParts(): Map<number, GpuMesh> | null {
    const level = this.level;
    if (!level?.worldParts || !this.title()) return null;
    const vm = level.objects.vm;
    const key = `${vm.global(73)},${vm.global(75)}`;
    if (key !== this.partsKey) {
      for (const mesh of this.parts.values()) this.release(mesh);
      this.parts = new Map([...level.worldParts((node) => vm.nodeReached(node))].map(([eid, mesh]) => [eid, this.upload(mesh)]));
      this.partsKey = key;
    }
    return this.parts;
  }

  /** The title screen's tile picture, behind everything (screen_render adds it at the far end of the ordering table). */
  private drawPicture(): void {
    const gl = this.gl;
    const want = this.level?.objects.vm.picture();
    if (!want || !this.level?.picture) return;
    if (this.picture?.eid !== want.eid) {
      gl.deleteTexture(this.picture?.texture ?? null);
      const image = this.level.picture(want.eid);
      let texture: WebGLTexture | null = null;
      if (image) {
        texture = this.texture(gl.TEXTURE_2D);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, image.width, image.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, image.rgba);
      }
      this.picture = { eid: want.eid, texture, width: image?.width ?? 0, height: image?.height ?? 0 };
    }
    if (!this.picture.texture) return;
    gl.useProgram(this.pictureProgram);
    gl.bindVertexArray(null);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.picture.texture);
    gl.uniform1i(gl.getUniformLocation(this.pictureProgram, "uPicture"), 0);
    const [sx, sy] = want.scroll;
    gl.uniform4f(gl.getUniformLocation(this.pictureProgram, "uRect"), -256 - sx, -120 - sy, this.picture.width, this.picture.height);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  /** Number of objects the interpreter has alive and drawable. */
  objectCount(): number {
    return this.level?.objects.vm.views().length ?? 0;
  }
}

/** Step and size of the wobble table per level (FUN_8002EBB4): the rivers swing far and fast, the map's sea gently. */
function wobbleParams(level: number): [number, number] {
  if ([0x0f, 0x17, 0x18].includes(level)) return [10, 0x7f];
  if (level === 0x24 || level === 0x33) return [4, 0x7f];
  return [1, 0x17];
}

/** The projection's near and far planes, in world units. */
const NEAR = 30, FAR = 300000;
/** model_render (8003460C) sorts a polygon into slot base - (sz0 + sz1 + sz2) / 32: one slot is 32/3 units of depth. */
const ORDER_SLOT = 32 / 3;

/** Which world renderer the game would use; same order of checks as game_loop (80012410). */
function worldEffect({ flags }: Zone): number {
  if (flags & 0x400) return 0x400;
  if ((flags & 0x210) === 0x210) return 0x210;
  return [0x10, 0x100, 0x200].find((f) => flags & f) ?? 0;
}

/**
 * Depth where the fog begins (world_draw_fog, 80019BCC). In levels 0x14 and 0x16 a script swings g[3] between about
 * 70 and 175, 12.5 units of depth each, so the fog breathes in and out.
 */
function fogStart(zone: Zone, level: number, g3: number): number {
  if (level === 0x14 || level === 0x16) return Math.floor(zone.far - 1600 - (g3 * 0xc80) / 256);
  return zone.far - 800 - (zone.fogShift === 1 ? 1200 : 0);
}

/**
 * Depth where the objects' distance effect begins (DAT_800618B8, set next to the world fog by world_draw_fog and
 * world_draw_lit_fog): 2000 past the world fog start in levels 0x14 and 0x16, 800 past it elsewhere. Brightening
 * objects (zone mode 2) are not drawn once 4096 past it, so the bridges' planks show well inside the mist.
 */
function objectFogStart(zone: Zone, level: number, g3: number): number {
  return fogStart(zone, level, g3) + (level === 0x14 || level === 0x16 ? 2000 : 800);
}
