// GOOL decompiler: bytecode of a GOOL entry (type 11) to structured pseudo-code.
//
// The opcode semantics follow the interpreter in ../vm.ts (a port of gool_interpret, 800201DC): operand decoding,
// the order operands are read (A before B), what each opcode pushes and pops, branches, state changes and calls.
// Steps per entry point (state blocks, subroutines, event handlers, code addresses):
//   1. basic blocks from the branch instructions;
//   2. a symbolic stack per block turns pushes and pops back into expressions; values that stay on the stack across
//      blocks, or that a frame operand ([fp+k]) reads, become temporaries t<k> named by their stack slot;
//   3. dominators and post-dominators give loops and if/else; anything left over becomes a goto.
// Every instruction of a reached block must come out exactly once (checked); see Stats.problems.
import { entryName as eidName, NULL_EID } from "../nsf.ts";
import namesJson from "./names.json" with { type: "json" };

export interface Names {
  links: string[];
  vectors: string[];
  vars: Record<string, string>;
  globals: Record<string, string>;
  events: Record<string, string>;
  buttons: string[];
  directions: string[];
  entries: Record<string, { vars?: Record<string, string>; states?: Record<string, string> }>;
}
export const NAMES: Names = namesJson as Names;

/** What kind of code an entry point is; decides whether animation instructions wait for a frame. */
export type Kind = "code" | "trans" | "event" | "handler" | "sub" | "codeaddr";

export interface EntryPoint {
  pc: number;
  kind: Kind;
  label: string;
  /** A subroutine called from code that waits on animations in another entry. */
  yields?: boolean;
}

export interface Options {
  names?: Names;
  /** GOOL type → name of the entry the level uses for it (from the NSD's GOOL map). */
  typeName?: (type: number) => string | undefined;
  /** Name for an EID found in the constant pool (null = not an entry name). */
  entryName?: (eid: number) => string | null;
  /**
   * EIDs of the level's entries. With it, a pool value prints as an entry name only if the entry exists or the
   * instruction takes an entry (sounds, entry loading); without it, anything that looks like a name does.
   */
  knownEids?: Set<number>;
  /** Entry points that other entries' states give this entry (code-only entries such as WilhC). */
  external?: EntryPoint[];
  /** Constant pool for "c[n]" operands when this entry's code runs for another entry (its single user). */
  userPool?: Uint32Array;
  /**
   * For code-only entries: calls and code addresses resolve in the running object's own entry (the user), so their
   * targets are named by the user (e.g. WillC.sub_06e). Null when the user is unknown.
   */
  foreignLabel?: ((pc: number) => string) | null;
}

export interface Stats {
  instructions: number;
  /** Instructions inside some entry point's reachable blocks. */
  reached: number;
  functions: number;
  gotos: number;
  /** Unknown opcodes, pops below the frame, instructions that came out twice or never, ... */
  problems: string[];
  /** Harmless oddities of the original code (paths meeting with unused values left on the stack). */
  warnings: string[];
}

export interface Decompiled {
  text: string;
  stats: Stats;
}

// ------------------------------------------------------------------------------------------------------ helpers

const sx = (v: number, bits: number) => (v << (32 - bits)) >> (32 - bits);
const hex = (v: number, pad = 0) => v.toString(16).padStart(pad, "0");
const words = (b: Uint8Array | undefined): Uint32Array => {
  if (!b || b.length < 4) return new Uint32Array(0);
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  return Uint32Array.from({ length: b.length >> 2 }, (_, i) => dv.getUint32(4 * i, true));
};
const halves = (b: Uint8Array | undefined): number[] => {
  if (!b) return [];
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  return Array.from({ length: b.length >> 1 }, (_, i) => dv.getUint16(2 * i, true));
};

/** An odd pool word that reads as an entry name ending in a type letter (WillC, WIn0A, Ww10G), else null. */
export function guessEntryName(v: number): string | null {
  if (!(v & 1) || v === NULL_EID || (v >>> 24) === 0 || (v >>> 24) >= 0xf0) return null;
  const n = eidName(v);
  return /[A-Z]$/.test(n) ? n : null;
}

/** GOOL numbers are 24.8 fixed point: multiples of 256 print as plain integers, everything else as raw hex. */
export function formatNumber(raw: number): string {
  raw |= 0;
  if (raw % 256 === 0) return String(raw / 256);
  return raw < 0 ? `-0x${hex(-raw)}` : `0x${hex(raw >>> 0)}`;
}

// ------------------------------------------------------------------------------------------------- expressions

/** Read sets: "v12" own var, "g5" global, "L" any linked object's var, "t3" a temporary, "a" arguments, "*" anything. */
type Reads = Set<string>;

interface Expr {
  t: "num" | "atom" | "un" | "bin" | "call" | "assign";
  raw?: number;
  s?: string;
  op?: string;
  a?: Expr;
  b?: Expr;
  args?: Expr[];
  pcs: number[];
  reads: Reads;
}

const NONE: Reads = new Set();
const ANY: Reads = new Set(["*"]);
const union = (...rs: Reads[]): Reads => {
  const out = new Set<string>();
  for (const r of rs) for (const k of r) out.add(k);
  return out;
};
const allPcs = (...es: (Expr | undefined)[]): number[] => es.flatMap((e) => e?.pcs ?? []);

const num = (raw: number, pc?: number): Expr => ({ t: "num", raw: raw | 0, pcs: pc === undefined ? [] : [pc], reads: NONE });
const atom = (s: string, reads: Reads = NONE, pc?: number): Expr => ({ t: "atom", s, pcs: pc === undefined ? [] : [pc], reads });
const un = (op: string, a: Expr, pc?: number): Expr => ({ t: "un", op, a, pcs: [...a.pcs, ...(pc === undefined ? [] : [pc])], reads: a.reads });
const bin = (op: string, a: Expr, b: Expr, pc?: number): Expr => ({
  t: "bin", op, a, b, pcs: [...a.pcs, ...b.pcs, ...(pc === undefined ? [] : [pc])], reads: union(a.reads, b.reads),
});
const call = (s: string, args: Expr[], pc?: number, reads: Reads = NONE): Expr => ({
  t: "call", s, args, pcs: [...allPcs(...args), ...(pc === undefined ? [] : [pc])], reads: union(reads, ...args.map((x) => x.reads)),
});
const assign = (target: Expr, value: Expr, pc?: number): Expr => ({
  t: "assign", a: target, b: value, pcs: [...target.pcs, ...value.pcs, ...(pc === undefined ? [] : [pc])], reads: value.reads,
});

const PREC: Record<string, number> = {
  "||": 3, "&&": 4, "|": 5, "^": 6, "&": 7, "==": 8, "!=": 8, "<": 9, "<=": 9, ">": 9, ">=": 9, "<<": 10, ">>": 10,
  "+": 11, "-": 11, "*": 12, "/": 12, "%": 12,
};
const ASSOCIATIVE = new Set(["||", "&&", "|", "&", "^", "+", "*"]);
/** Bit masks: unsigned hex (small values stay decimal GOOL integers when they are multiples of 256). */
function formatBits(raw: number): string {
  return `0x${hex(raw >>> 0)}`;
}
const INVERSE: Record<string, string> = { "==": "!=", "!=": "==", "<": ">=", ">=": "<", ">": "<=", "<=": ">" };

function not(e: Expr): Expr {
  if (e.t === "un" && e.op === "!") return { ...e.a!, pcs: e.pcs };
  if (e.t === "bin" && INVERSE[e.op!]) return { ...e, op: INVERSE[e.op!] };
  if (e.t === "bin" && (e.op === "&&" || e.op === "||")) {
    return { ...e, op: e.op === "&&" ? "||" : "&&", a: not(e.a!), b: not(e.b!) };
  }
  return { t: "un", op: "!", a: e, pcs: e.pcs, reads: e.reads };
}

function prec(e: Expr): number {
  if (e.t === "bin") return PREC[e.op!] ?? 2;
  if (e.t === "un") return 14;
  if (e.t === "assign") return 1;
  if (e.t === "num" && (e.raw ?? 0) < 0) return 14;
  return 16;
}

function show(e: Expr, min = 0): string {
  let s: string;
  switch (e.t) {
    case "num": s = formatNumber(e.raw!); break;
    case "atom": s = e.s!; break;
    case "un": s = `${e.op}${show(e.a!, 14)}`; break;
    case "bin": {
      let op = e.op!;
      let right = e.b!;
      if ((op === "+" || op === "-") && right.t === "num" && right.raw! < 0 && right.raw! !== -0x80000000) {
        op = op === "+" ? "-" : "+";
        right = { ...right, raw: -right.raw! };
      }
      const bits = op === "&" || op === "|" || op === "^";
      const side = (x: Expr, p: number) => (bits && x.t === "num" ? formatBits(x.raw!) : show(x, p));
      const assoc = ASSOCIATIVE.has(op) && right.t === "bin" && right.op === op;
      s = `${side(e.a!, PREC[op])} ${op} ${assoc ? side(right, PREC[op]) : side(right, PREC[op] + 1)}`;
      break;
    }
    case "call": {
      const bits = e.s === "has_bits";
      s = `${e.s}(${e.args!.map((x, i) => (bits && i > 0 && x.t === "num" ? formatBits(x.raw!) : show(x))).join(", ")})`;
      break;
    }
    case "assign": s = `${show(e.a!)} = ${show(e.b!)}`; break;
  }
  return prec(e) < min ? `(${s})` : s;
}

// -------------------------------------------------------------------------------------------- statements, CFG

interface Stmt {
  code: Expr;
  guard?: Expr;
  /** Ends the path (return, state change, accept/reject with return). */
  terminal?: boolean;
  /** Materialisation of a stack value (does not count for the order check). */
  temp?: boolean;
  anchor: number;
}

type Term =
  | { k: "none" } // falls into `next`
  | { k: "end" } // last statement is terminal
  | { k: "goto"; to: number }
  | { k: "if"; cond: Expr; then: number; else: number; pc: number }
  | { k: "tail"; label: string };

interface Block {
  id: number;
  start: number; // first pc; -1 for synthetic blocks
  pcs: number[];
  stmts: Stmt[];
  term: Term;
  succ: number[];
  pred: number[];
  depthIn: number;
}

interface Slot {
  expr: Expr;
  pending: boolean;
}

const FRAME = 3; // words of call frame at fp: saved flags, return pc, saved sp/fp

// ------------------------------------------------------------------------------------------------- the entry

interface StateDesc {
  index: number;
  flags: number;
  mask: number;
  ext: number;
  ev: number;
  trans: number;
  code: number;
}

export function readStates(items: Uint8Array[]): StateDesc[] {
  const b = items[4];
  if (!b) return [];
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  return Array.from({ length: b.length >> 4 }, (_, i) => ({
    index: i,
    flags: dv.getUint32(16 * i, true),
    mask: dv.getUint32(16 * i + 4, true),
    ext: dv.getUint16(16 * i + 8, true),
    ev: dv.getUint16(16 * i + 10, true),
    trans: dv.getUint16(16 * i + 12, true),
    code: dv.getUint16(16 * i + 14, true),
  }));
}

class Entry {
  readonly code: Uint32Array;
  readonly pool: Uint32Array;
  readonly header: Uint32Array;
  readonly states: StateDesc[];
  readonly eventMap: number[];
  readonly subtypeMap: number[];
  readonly names: Names;
  readonly local: { vars?: Record<string, string>; states?: Record<string, string> };
  readonly problems: string[] = [];
  readonly points = new Map<number, EntryPoint[]>();
  readonly argc = new Map<number, Set<number>>();
  readonly yields = new Set<number>();

  readonly name: string;
  readonly eid: number;
  readonly opt: Options;

  constructor(name: string, eid: number, items: Uint8Array[], opt: Options) {
    this.name = name;
    this.eid = eid;
    this.opt = opt;
    this.header = words(items[0]);
    this.code = words(items[1]);
    this.pool = words(items[2]);
    this.states = readStates(items);
    const map = halves(items[3]);
    const nev = this.header[4] ?? 0;
    this.eventMap = map.slice(0, nev);
    this.subtypeMap = map.slice(nev);
    this.names = opt.names ?? NAMES;
    this.local = this.names.entries[name] ?? {};
  }

  stateName(n: number): string {
    return this.local.states?.[n] ?? `s${n}`;
  }
  eventName(n: number): string {
    return this.names.events[n] ?? `event${n}`;
  }
  varName(i: number): string {
    if (i >= 64) return this.local.vars?.[i - 64] ?? `p${i - 64}`;
    return this.names.vars[i] ?? `v${i}`;
  }
  globalName(n: number): string {
    return this.names.globals[n] ?? String(n);
  }
  typeName(t: number): string {
    return this.opt.typeName?.(t) ?? `type_0x${hex(t)}`;
  }

  /** Value of a constant-pool word, formatted: entry names in quotes, otherwise a number. */
  poolValue(ext: boolean, i: number, entry = false): Expr | null {
    const pool = ext || !this.opt.userPool ? this.pool : this.opt.userPool;
    if (i >= pool.length) return null;
    const v = pool[i];
    const known = this.opt.knownEids;
    const looks = v & 1 && (!known || known.has(v >>> 0) || entry);
    const name = looks ? (this.opt.entryName ?? guessEntryName)(v) : null;
    if (name) return atom(`'${name}'`);
    return num(v);
  }
  poolRaw(ext: boolean, i: number): number | null {
    const pool = ext || !this.opt.userPool ? this.pool : this.opt.userPool;
    return i < pool.length ? pool[i] | 0 : null;
  }

  /** States, event handlers, calls and code addresses: every place execution can start. */
  findEntryPoints(): void {
    const add = (pc: number, kind: Kind, label: string) => {
      if (pc === 0x3fff) return;
      if (pc >= this.code.length) {
        this.problems.push(`${label} points past the code (@${hex(pc, 3)})`);
        return;
      }
      const list = this.points.get(pc) ?? [];
      if (!list.some((p) => p.label === label)) list.push({ pc, kind, label });
      this.points.set(pc, list);
    };
    for (const s of this.states) {
      const codeEid = this.pool[s.ext];
      if (codeEid !== undefined && codeEid !== this.eid) continue; // the state's code lives in another entry
      const n = this.stateName(s.index);
      add(s.ev, "event", `${n}.event`);
      add(s.trans, "trans", `${n}.trans`);
      add(s.code, "code", `${n}.code`);
    }
    for (const p of this.opt.external ?? []) add(p.pc, p.kind, p.label);
    this.eventMap.forEach((v, i) => {
      if (v !== 0xff && v & 0x8000) add(v & 0x7fff, "handler", `on_${this.eventName(i)}`);
    });
    if (this.opt.foreignLabel !== undefined) return; // calls go to the user's code
    this.code.forEach((w) => {
      const op = w >>> 24;
      if (op === 0x86 && (w & 0x3fff) !== 0x3fff) {
        const t = w & 0x3fff;
        add(t, "sub", `sub_${hex(t, 3)}`);
        const set = this.argc.get(t) ?? new Set();
        set.add((w >>> 20) & 0xf);
        this.argc.set(t, set);
      }
      if (op === 0x18 && (w & 0x3fff) !== 0x3fff) add(w & 0x3fff, "codeaddr", `code_${hex(w & 0x3fff, 3)}`);
    });
  }

  labelOf(pc: number): string {
    const list = this.points.get(pc);
    return list?.[0]?.label ?? `code_${hex(pc, 3)}`;
  }

  /** Target of a call or code address: this entry's code, or the user's for code-only entries. */
  callLabel(pc: number, kind: "sub" | "code"): string {
    const f = this.opt.foreignLabel;
    if (f === undefined) return this.labelOf(pc);
    return f ? f(pc) : `user.${kind}_${hex(pc, 3)}`;
  }
}

// --------------------------------------------------------------------------------------------- the lifter

/** Lifts one basic block: a symbolic stack turns stack code back into expressions and statements. */
class Lifter {
  stack: Slot[] = [];
  out: Stmt[] = [];
  term: Term = { k: "none" };
  /** Extra stack words dropped when the branch at the end of the block is taken. */
  takenPops = 0;

  readonly e: Entry;
  readonly yields: boolean;
  readonly problems: string[];
  readonly where: string;

  constructor(e: Entry, yields: boolean, problems: string[], where: string) {
    this.e = e;
    this.yields = yields;
    this.problems = problems;
    this.where = where;
  }

  start(depth: number): void {
    this.stack = Array.from({ length: depth }, (_, k) => ({ expr: atom(k < FRAME ? `frame${k}` : `t${k}`, new Set([`t${k}`])), pending: false }));
    this.out = [];
    this.term = { k: "none" };
    this.takenPops = 0;
  }

  problem(pc: number, msg: string): void {
    this.problems.push(`${this.where} @${hex(pc, 3)}: ${msg}`);
  }

  push(e: Expr): void {
    this.stack.push({ expr: e, pending: true });
  }

  pop(pc: number): Expr {
    if (this.stack.length <= FRAME) {
      this.problem(pc, "pops below the frame");
      return atom("?underflow");
    }
    return this.stack.pop()!.expr;
  }

  materialize(k: number): void {
    const slot = this.stack[k];
    if (!slot.pending) return;
    const name = atom(`t${k}`, new Set([`t${k}`]));
    const pcs = slot.expr.pcs;
    this.out.push({ code: assign(name, slot.expr), anchor: pcs.length ? Math.max(...pcs) : -1, temp: true });
    this.stack[k] = { expr: name, pending: false };
  }

  /** Before a statement that writes `writes`, evaluates every pending value it could change. */
  flush(writes: Reads): void {
    for (let k = FRAME; k < this.stack.length; k++) {
      const s = this.stack[k];
      if (!s.pending) continue;
      const r = s.expr.reads;
      if (!r.size) continue;
      if (writes.has("*") || r.has("*") || [...r].some((x) => writes.has(x))) this.materialize(k);
    }
  }

  flushAll(): void {
    for (let k = FRAME; k < this.stack.length; k++) this.materialize(k);
  }

  emit(code: Expr, pc: number, writes: Reads = ANY, guard?: Expr, terminal = false): void {
    this.flush(writes);
    this.out.push({ code, guard, terminal, anchor: pc });
  }

  // ---- operands

  /** 12-bit operand as a value (pops for the stack operand), like gool_operand_ref followed by a load. */
  val(op: number, pc: number, entry = false): Expr {
    const e = this.e;
    if (!(op & 0x800)) {
      const ext = (op & 0x400) !== 0;
      return e.poolValue(ext, op & 0x3ff, entry) ?? atom(`${ext ? "ext" : "c"}[${op & 0x3ff}]`);
    }
    if (!(op & 0x400)) {
      if (!(op & 0x200)) return num(sx(op & 0x1ff, 9) << 8);
      if (!(op & 0x100)) return num(sx(op & 0xff, 8) << 4);
      if (!(op & 0x80)) return this.frame(sx(op & 0x7f, 7), pc);
      if (op === 0xbe0) return atom("null");
      this.problem(pc, "pair operand used as a value");
      return atom("pair");
    }
    if (op & 0x200) {
      if ((op & 0x1ff) === 0x1f) return this.pop(pc);
      const i = op & 0x1ff;
      return atom(e.varName(i), new Set([`v${i}`]));
    }
    const link = (op >>> 6) & 7;
    const i = op & 0x3f;
    if (link === 0) return atom(e.varName(i), new Set([`v${i}`]));
    return atom(`${e.names.links[link]}.${e.varName(i)}`, new Set(["L"]));
  }

  frame(k: number, pc: number): Expr {
    if (k < 0) return atom(`arg${-k}`, new Set(["a"]));
    if (k < FRAME) return atom(`frame${k}`, ANY);
    if (k < this.stack.length) this.materialize(k);
    else this.problem(pc, `reads t${k} above the stack top`);
    return atom(`t${k}`, new Set([`t${k}`]));
  }

  /** The operand as an address (lea, pushaddr). */
  addr(op: number, pc: number): Expr {
    if (!(op & 0x800)) {
      const v = this.e.poolValue((op & 0x400) !== 0, op & 0x3ff, true);
      return v ? un("&", v) : atom(`&${op & 0x400 ? "ext" : "c"}[${op & 0x3ff}]`);
    }
    if ((op & 0xe00) === 0xe00 && (op & 0x1ff) === 0x1f) return un("&", this.pop(pc));
    if (op === 0xbe0) return atom("null");
    const v = this.val(op, pc);
    return un("&", v);
  }

  /** The operand as a vector (three words starting at it): pos.x → pos. */
  vec(op: number, pc: number): Expr {
    if (op === 0xbe0) return atom("null");
    const v = (op & 0xe00) === 0xe00 && (op & 0x1ff) === 0x1f ? this.pop(pc) : this.val(op, pc);
    if (v.t === "atom" && v.s!.endsWith(".x")) return { ...v, s: v.s!.slice(0, -2) };
    return call("vec", [v]);
  }

  /** Stores into a destination operand (pushes for the stack operand). */
  store(op: number, value: Expr, pc: number): void {
    const e = this.e;
    if ((op & 0xfff) === 0xe1f) {
      this.push({ ...value, pcs: [...value.pcs, pc] });
      return;
    }
    if (op === 0xbe0) {
      this.emit(call("discard", [value], pc), pc, NONE);
      return;
    }
    if ((op & 0xf80) === 0xb00) {
      const k = sx(op & 0x7f, 7);
      if (k >= FRAME && k < this.stack.length) this.materialize(k);
      const key = k < 0 ? "a" : `t${k}`;
      this.emit(assign(atom(k < 0 ? `arg${-k}` : k < FRAME ? `frame${k}` : `t${k}`), value, pc), pc, new Set([key]));
      if (k >= FRAME && k < this.stack.length) this.stack[k] = { expr: atom(`t${k}`, new Set([`t${k}`])), pending: false };
      return;
    }
    if ((op & 0xe00) === 0xe00) {
      const i = op & 0x1ff;
      this.emit(assign(atom(e.varName(i)), value, pc), pc, new Set([`v${i}`]));
      return;
    }
    if ((op & 0xe00) === 0xc00) {
      const link = (op >>> 6) & 7;
      const i = op & 0x3f;
      const target = link ? `${e.names.links[link]}.${e.varName(i)}` : e.varName(i);
      this.emit(assign(atom(target), value, pc), pc, new Set([link ? "L" : `v${i}`]));
      return;
    }
    this.problem(pc, `store to a constant or immediate operand 0x${hex(op)}`);
    this.emit(assign(atom(`?0x${hex(op)}`), value, pc), pc);
  }

  /** 6-bit variable field (branch conditions, 0x18, 0x87, 0x8D): 0x1F is the stack. */
  var6(i: number, pc: number): Expr {
    return i === 0x1f ? this.pop(pc) : atom(this.e.varName(i), new Set([`v${i}`]));
  }

  // ---- instructions

  step(pc: number): void {
    const w = this.e.code[pc];
    const op = w >>> 24;
    const A = (w >>> 12) & 0xfff;
    const B = w & 0xfff;
    const two = (): [Expr, Expr] => {
      const a = this.val(A, pc);
      return [a, this.val(B, pc)];
    };
    const binop = (o: string) => {
      const [a, b] = two();
      this.push(bin(o, b, a, pc));
    };
    const fn = (name: string, order: "ba" | "ab", reads: Reads = NONE) => {
      const [a, b] = two();
      this.push(call(name, order === "ba" ? [b, a] : [a, b], pc, reads));
    };
    const BIN: Record<number, string> = {
      0x00: "+", 0x01: "-", 0x02: "*", 0x03: "/", 0x04: "==", 0x05: "&&", 0x06: "||", 0x07: "&", 0x08: "|",
      0x09: "<", 0x0a: "<=", 0x0b: ">", 0x0c: ">=", 0x0d: "%", 0x0e: "^",
    };
    if (op in BIN) return binop(BIN[op]);
    switch (op) {
      case 0x0f: return fn("has_bits", "ba");
      case 0x10: return fn("random", "ba", ANY);
      case 0x15: {
        const [a, b] = two();
        if (a.t === "num") {
          const n = a.raw!;
          return this.push(bin(n < 0 ? ">>" : "<<", b, { ...atom(String(Math.abs(n) & 31)), pcs: a.pcs }, pc));
        }
        return this.push(call("shift", [b, a], pc));
      }
      case 0x1b: {
        const [a, b] = two();
        return this.push(bin("+", b, call("per_frame", [a]), pc));
      }
      case 0x1d: return fn("ease", "ba");
      case 0x1e: return fn("timer_mod", "ab", ANY);
      case 0x21: return fn("angle_diff", "ab");
      case 0x11: return this.store(B, this.val(A, pc), pc);
      case 0x12: return this.store(B, not(this.val(A, pc)), pc);
      case 0x14: return this.store(B, this.addr(A, pc), pc);
      case 0x17: return this.store(B, un("~", this.val(A, pc)), pc);
      case 0x19: return this.store(B, call("abs", [this.val(A, pc)]), pc);
      case 0x13:
      case 0x22:
      case 0x25: {
        let target: Expr, step: Expr;
        if (A === 0xbf0) {
          step = this.pop(pc);
          target = this.pop(pc);
        } else {
          target = this.val(A, pc);
          step = num(0x100);
        }
        if (op === 0x13) {
          const b = this.val(B, pc);
          this.emit(call("ping_pong", [un("&", b), target, step], pc), pc);
          return this.push(call("ping_pong_speed", [b]));
        }
        const b = this.val(B, pc);
        return this.push(call(op === 0x22 ? "approach" : "turn_toward", [b, target, step], pc));
      }
      case 0x16: {
        const a = A === 0xbe0 ? null : this.val(A, pc);
        if (B === 0xbe0) {
          this.emit(a ? call("discard", [a], pc) : atom("nop", NONE, pc), pc, NONE);
          return;
        }
        const b = this.val(B, pc);
        this.push({ ...b, pcs: [...b.pcs, pc] });
        if (a) this.push(a);
        return;
      }
      case 0x26: {
        const a = A === 0xbe0 ? null : this.addr(A, pc);
        if (B === 0xbe0) {
          this.emit(a ? call("discard", [a], pc) : atom("nop", NONE, pc), pc, NONE);
          return;
        }
        const b = this.addr(B, pc);
        this.push({ ...b, pcs: [...b.pcs, pc] });
        if (a) this.push(a);
        return;
      }
      case 0x18: {
        const t = w & 0x3fff;
        const value = atom(t === 0x3fff ? "null" : `@${this.e.callLabel(t, "code")}`, NONE, pc);
        const d = (w >>> 14) & 0x3f;
        if (d === 0x1f) return this.push(value);
        return this.emit(assign(atom(this.e.varName(d)), value), pc, new Set([`v${d}`]));
      }
      case 0x1a: return this.push(atom(pad(this.e.names, w & 0x1fffff), ANY, pc));
      case 0x1c: return this.misc(pc, w);
      case 0x1f: {
        const b = this.val(B, pc);
        if (b.t === "num") {
          const n = (b.raw! >> 8) & 0xff;
          return this.push(atom(`g.${this.e.globalName(n)}`, new Set([`g${n}`]), pc));
        }
        return this.push(call("global", [b], pc, ANY));
      }
      case 0x20: {
        const a = this.val(A, pc);
        const b = this.val(B, pc);
        if (b.t === "num") {
          const n = (b.raw! >> 8) & 0xff;
          return this.emit(assign(atom(`g.${this.e.globalName(n)}`), a, pc), pc, new Set([`g${n}`]));
        }
        return this.emit(call("set_global", [b, a], pc), pc);
      }
      case 0x23: {
        const link = this.e.names.links[(w >>> 12) & 7];
        return this.push(atom(`${link}.light[${(w >>> 15) & 0x3f}]`, new Set(["L"]), pc));
      }
      case 0x24: {
        const link = this.e.names.links[(w >>> 12) & 7];
        return this.emit(assign(atom(`${link}.light[${(w >>> 15) & 0x3f}]`), this.val(B, pc), pc), pc, new Set(["L"]));
      }
      case 0x27: return this.store(B, call("anim_record", [this.val(A, pc)]), pc);
      case 0x80:
      case 0x81: return this.emit(atom("nop", NONE, pc), pc, NONE);
      case 0x82:
      case 0x88:
      case 0x89: return this.flow(pc, w);
      case 0x83:
      case 0x84: {
        const dir = (w >>> 22) & 3;
        const wait = (w >>> 16) & 0x3f;
        const args: Expr[] =
          op === 0x83
            ? [atom(`anim@0x${hex((w >>> 5) & 0x7fc)}`), atom(`frame ${w & 0x7f}`)]
            : [this.val(B, pc)];
        args.push(atom(`wait ${wait}`));
        if (dir !== 3) args.push(atom(["unmirrored", "mirrored", "flip_mirror"][dir]));
        const c = call(op === 0x83 ? "animate" : "animate_frame", args, pc);
        this.emit(c, pc);
        if (!this.yields) this.push(atom("anim_wait"));
        return;
      }
      case 0x85: return this.vectorOp(pc, w);
      case 0x86: {
        const t = w & 0x3fff;
        const argc = (w >>> 20) & 0xf;
        const args: Expr[] = [];
        for (let i = 0; i < argc; i++) args.unshift(this.pop(pc));
        return this.emit(call(t === 0x3fff ? "call_null" : this.e.callLabel(t, "sub"), args, pc), pc);
      }
      case 0x87:
      case 0x8f:
      case 0x90: {
        const event = this.val(B, pc);
        const c = (w >>> 12) & 0x3f;
        const guard = c === 0 ? undefined : this.var6(c, pc);
        const argc = (w >>> 18) & 7;
        const args: Expr[] = [];
        for (let i = 0; i < argc; i++) args.unshift(this.pop(pc));
        const ev = event.t === "num" ? atom(`ev.${this.e.eventName(event.raw! >> 8)}`, NONE) : event;
        const evx = { ...ev, pcs: event.pcs };
        const target = (w >>> 21) & 7;
        const c2 =
          op === 0x87 ? call("send", [atom(this.e.names.links[target]), evx, ...args], pc)
          : op === 0x8f ? call("broadcast", [atom(`filter ${target}`), evx, ...args], pc)
          : call("send_tree", [atom(this.e.names.links[target]), evx, ...args], pc);
        return this.emit(c2, pc, ANY, guard);
      }
      case 0x8a:
      case 0x91: {
        let count: Expr = num(((w & 0x3f) << 8));
        const argc = (w >>> 20) & 0xf;
        const args: Expr[] = [];
        for (let i = 0; i < argc; i++) args.unshift(this.pop(pc));
        if (!(w & 0x3f)) count = this.pop(pc);
        const type = (w >>> 12) & 0xff;
        const name = op === 0x8a ? "spawn" : "spawn_r";
        const c = call(name, [atom(this.e.typeName(type)), atom(`subtype ${(w >>> 6) & 0x3f}`), count, ...args], pc);
        return this.emit(c, pc);
      }
      case 0x8b: {
        const a = this.val(A, pc);
        const b = this.val(B, pc, true);
        const what = a.t === "num" ? a.raw! : null;
        if (what === 1 || what === 2 || what === 6) {
          const name = { 1: "entry_load", 2: "entry_check", 6: "entry_load_now" }[what];
          return this.emit(call(name, [b], pc, ANY), pc);
        }
        if (what === 3) return this.push(call("entry_resident", [b], pc, ANY));
        if (what === 4) return this.push(call("free_pages", [], pc, ANY));
        if (what === 5 && b.t === "num") {
          const n = b.raw!;
          const list: Expr[] = [];
          for (let i = 0; i < n; i++) list.unshift(this.pop(pc));
          return this.push(call("pages_needed", list, pc, ANY));
        }
        this.problem(pc, "entry operation with an unknown sub-operation");
        return this.emit(call("entry_op", [a, b], pc), pc);
      }
      case 0x8c: {
        const a = this.val(A, pc);
        const b = this.val(B, pc, true);
        return this.emit(call("play_sound", [b, a], pc), pc);
      }
      case 0x8d: {
        const b = this.val(B, pc);
        const v = (w >>> 12) & 0x3f;
        const voice = v ? this.var6(v, pc) : atom("last_voice");
        const what = SOUND_FIELDS[(w >>> 20) & 0xf] ?? `field${(w >>> 20) & 0xf}`;
        return this.emit(call("sound_set", [voice, atom(what), b], pc), pc);
      }
      case 0x8e: {
        const vs = this.e.names.vectors;
        const va = atom(vs[(w >>> 12) & 7]);
        const vb = atom(vs[(w >>> 15) & 7]);
        const sub = (w >>> 18) & 7;
        const out = B === 0xbe0 ? atom("null") : this.vec(B, pc);
        if ((B & 0xfff) === 0xe1f) this.push(atom("collide_out"));
        const name = ["line_test", "ground_below", "floor_probe", "floor_probe_light", "floor_probe2", "floor_probe2_light", "relight"][sub] ?? `collide${sub}`;
        const args = sub === 0 ? [va, out, vb] : sub === 6 ? [out] : [out, vb];
        return this.emit(call(name, args, pc), pc);
      }
      default:
        this.problem(pc, `unknown opcode 0x${hex(op, 2)}`);
        return this.emit(atom(`?op_0x${hex(w, 8)}`, ANY, pc), pc);
    }
  }

  misc(pc: number, w: number): void {
    const e = this.e;
    const sub = (w >>> 20) & 0xf;
    const imm = (w << 12) >> 27;
    const link = atom(e.names.links[(w >>> 12) & 7]);
    const B = w & 0xfff;
    const vecSub = sub === 1 || sub === 2 || sub === 6 || sub === 14 || (sub === 12 && imm === 8);
    const b = vecSub && sub !== 1 ? this.vec(B, pc) : this.val(B, pc);
    switch (sub) {
      case 0: return this.push(call("load", [b, atom(String(imm))], pc, ANY));
      case 1:
      case 6: {
        const kind = `${imm & 1 ? "_exact" : ""}${imm & 2 ? "_xz" : ""}`;
        const extra = sub === 1 && !(b.t === "atom" && b.s === "null") ? [b] : [];
        return this.push(call(`distance${kind}`, sub === 6 ? [b, link] : [atom("self"), link, ...extra], pc, ANY));
      }
      case 2: return this.push(call("angle_to", [link, b], pc, ANY));
      case 3: {
        if (b.t === "num") return this.push(atom(`${link.s}.${e.varName(b.raw! >>> 8)}`, new Set(["L"]), pc));
        return this.push(call("get_var", [link, b], pc, ANY));
      }
      case 4: {
        const v = this.pop(pc);
        if (b.t === "num") return this.emit(assign(atom(`${link.s}.${e.varName(b.raw! >>> 8)}`), v, pc), pc, new Set(["L"]));
        return this.emit(call("set_var", [link, b, v], pc), pc);
      }
      case 5: return this.push(call("heading_diff_to", [link], pc, ANY));
      case 7: return this.push(call("find_entity", [b], pc, ANY));
      case 8: return this.emit(call(imm ? "entity_clear_dead" : "entity_set_dead", [b], pc), pc);
      case 10: {
        const what = { 0: "clear 4", 1: "set 4", 2: "clear 8", 3: "set 8", 4: "clear 8 unrecord", 5: "set 8 record", 8: "clear 1", 9: "set 1" }[imm] ?? `nop ${imm}`;
        return this.emit(call("entity_flags", [b, atom(what)], pc), pc);
      }
      case 11:
        if (imm >= 1 && imm <= 3) return this.push(call(["", "entity_alive", "entity_flag4", "entity_flag8"][imm], [b], pc, ANY));
        return this.emit(call("entity_test", [b, atom(String(imm))], pc), pc);
      case 12: {
        if (imm === 8) return this.push(call("pitch_to", [link, b], pc, ANY));
        const names = ["cmd0_80026460", "checkpoint_restore", "move_to_list", "nop3", "set_zone", "cmd5_800313B4", "cmd6_800313C4", "zone_reset?", "", "set_next_level", "cd_seek_level", "progress_reset"];
        return this.emit(call(names[imm] || `game_cmd${imm}`, [b], pc), pc);
      }
      case 13: {
        const ev = b.t === "num" ? atom(`ev.${e.eventName(b.raw! >> 8)}`) : b;
        return this.push(call("find_nearest", [atom(`categories 0x${hex(imm & 0x1f)}`), { ...ev, pcs: b.pcs }, link], pc, ANY));
      }
      case 14: return this.push(call("inside_box", [link, b], pc, ANY));
      case 15: return this.emit(call("memory_card", [atom(String(imm)), b], pc), pc);
      default: return this.emit(call(`misc${sub}`, [link, atom(String(imm)), b], pc), pc);
    }
  }

  vectorOp(pc: number, w: number): void {
    const vs = this.e.names.vectors;
    const va = atom(vs[(w >>> 12) & 7]);
    const vb = atom(vs[(w >>> 15) & 7]);
    const sub = (w >>> 18) & 7;
    const b = this.val(w & 0xfff, pc);
    switch (sub) {
      case 0: return this.emit(assign(va, call("path_point", [b]), pc), pc);
      case 1: return this.emit(assign(vb, call("screen_point", [va, b]), pc), pc);
      case 2: return this.emit(assign(va, call("heading_velocity", [b]), pc), pc);
      case 4:
      case 5: {
        const y = this.pop(pc);
        const x = this.pop(pc);
        const f = sub === 4 ? "local_point" : "turned_point";
        return this.emit(assign(vb, call(f, [va, x, y, b]), pc), pc);
      }
      case 6: return this.emit(assign(va, call("model_vertex", [atom(this.e.names.links[(w >>> 21) & 7]), b]), pc), pc);
      case 7: {
        const extra = b.t === "atom" && b.s === "null" ? [] : [b];
        return this.emit(assign(vb, call("camera_space", [va, ...extra]), pc), pc);
      }
      default: return this.emit(call(`vector_op${sub}`, [va, vb, b], pc), pc);
    }
  }

  /** 0x82 (branch / state change / return) and 0x88 / 0x89 (accept / reject an event). */
  flow(pc: number, w: number): void {
    const op = w >>> 24;
    const kind = (w >>> 22) & 3;
    const test = (w >>> 20) & 3;
    const v = (w >>> 14) & 0x3f;
    let cond: Expr | undefined;
    if (test === 1) cond = this.var6(v, pc);
    else if (test === 2) cond = not(this.var6(v, pc));
    else if (test === 3) {
      cond = atom("previous_condition");
      this.problem(pc, "condition reuses the previous one (test 3)");
    }
    if (cond) cond = { ...cond, pcs: [...cond.pcs, pc] };
    const state = w & 0x3fff;
    const target = pc + 1 + sx(w & 0x3ff, 10);
    if (op === 0x82) {
      if (kind === 0) {
        this.takenPops = (w >>> 10) & 0xf;
        this.flushAll();
        if (!cond) this.term = { k: "goto", to: target };
        else this.term = { k: "if", cond, then: target, else: pc + 1, pc };
        return;
      }
      if (kind === 1) {
        const c = call("goto_state", [atom(this.e.stateName(state))], cond ? undefined : pc);
        if (!cond) this.flushAll();
        return this.emit(c, pc, ANY, cond, !cond);
      }
      if (kind === 2) {
        if (!cond) this.flushAll();
        return this.emit(atom("return", NONE, cond ? undefined : pc), pc, ANY, cond, !cond);
      }
      return this.emit(atom("nop_kind3", NONE, pc), pc, NONE);
    }
    const verb = op === 0x88 ? "accept" : "reject";
    if (kind === 0) {
      // cond true: mark the event accepted/rejected and go on; false: branch
      this.takenPops = (w >>> 10) & 0xf;
      if (!cond) return this.emit(call(verb, [], pc), pc);
      this.flushAll();
      this.term = { k: "if", cond: not(cond), then: target, else: -pc - 1, pc };
      return;
    }
    const args = kind === 1 ? [atom(`state ${this.e.stateName(state)}`)] : [];
    const c = un("return ", call(verb, args), cond ? undefined : pc);
    if (!cond) this.flushAll();
    return this.emit(c, pc, ANY, cond, !cond);
  }
}

const SOUND_FIELDS: Record<number, string> = {
  0: "volume", 1: "pitch", 2: "world_pos", 3: "pos", 4: "byteC", 5: "word8", 6: "fade_time", 7: "flag10", 8: "set200",
  9: "clear200", 10: "flag800", 11: "flag400", 12: "byteD", 15: "all",
};

/** gool_test_controller argument as an expression. */
export function pad(names: Names, v: number): string {
  const mask = v & 0xfff;
  const sel = (v >>> 12) & 3;
  const mode = (v >>> 14) & 3;
  const dir = (v >>> 16) & 0xf;
  const parts: string[] = [];
  if (sel) {
    const buttons = names.buttons.filter((_, i) => mask & (1 << i)).join("|") || "none";
    parts.push(`${["", "pressed", "held", "pressed_recently"][sel]}(${buttons})`);
  }
  if (mode) parts.push(`${["", "dir_pressed", "dir_held", "dir_held_recently"][mode]}(${names.directions[dir] ?? dir})`);
  let s = parts.join(" && ") || "true";
  if (v & 0x100000) s = parts.length > 1 ? `!(${s})` : `!${s}`;
  return s;
}

// ------------------------------------------------------------------------------------------- one function

interface Fn {
  point: EntryPoint;
  labels: string[];
  blocks: Block[];
  entry: Block;
  nodes: Node[];
}

type Node =
  | { k: "stmt"; s: Stmt }
  | { k: "if"; cond: Expr; then: Node[]; else: Node[] }
  | { k: "loop"; body: Node[]; cond?: Expr; form: "forever" | "while" | "do" }
  | { k: "break" }
  | { k: "continue" }
  | { k: "goto"; label: string }
  | { k: "label"; label: string };

function controlTargets(code: Uint32Array, pc: number): { next: boolean; targets: number[] } {
  const w = code[pc];
  const op = w >>> 24;
  if (op !== 0x82 && op !== 0x88 && op !== 0x89) return { next: true, targets: [] };
  const kind = (w >>> 22) & 3;
  const test = (w >>> 20) & 3;
  const target = pc + 1 + sx(w & 0x3ff, 10);
  if (op === 0x82) {
    if (kind === 0) return { next: test !== 0, targets: [target] };
    if (kind === 1 || kind === 2) return { next: test !== 0, targets: [] };
    return { next: true, targets: [] };
  }
  if (kind === 0) return { next: true, targets: test !== 0 ? [target] : [] };
  return { next: test !== 0, targets: [] };
}

function buildFunction(e: Entry, point: EntryPoint, problems: string[], warnings: string[], covered: Set<number>): Fn {
  const code = e.code;
  const where = `${e.name} ${point.label}`;
  // 1. leaders: everything reachable from the entry, stopping at other entry points
  const reach = new Set<number>();
  const leaders = new Set<number>([point.pc]);
  const todo = [point.pc];
  const isOther = (pc: number) => pc !== point.pc && e.points.has(pc);
  while (todo.length) {
    let pc = todo.pop()!;
    while (pc < code.length && !reach.has(pc)) {
      if (isOther(pc)) break;
      reach.add(pc);
      const { next, targets } = controlTargets(code, pc);
      for (const t of targets) {
        if (t < 0 || t >= code.length) {
          problems.push(`${where} @${hex(pc, 3)}: branch outside the code`);
          continue;
        }
        leaders.add(t);
        todo.push(t);
      }
      if (!next) break;
      if (targets.length) leaders.add(pc + 1);
      pc++;
    }
    if (pc >= code.length) problems.push(`${where}: runs past the end of the code`);
  }
  // 2. blocks
  const blocks: Block[] = [];
  const byPc = new Map<number, Block>();
  const sorted = [...reach].sort((a, b) => a - b);
  let cur: Block | null = null;
  for (const pc of sorted) {
    if (!cur || leaders.has(pc) || cur.pcs[cur.pcs.length - 1] !== pc - 1) {
      cur = { id: blocks.length, start: pc, pcs: [], stmts: [], term: { k: "none" }, succ: [], pred: [], depthIn: -1 };
      blocks.push(cur);
      byPc.set(pc, cur);
    }
    cur.pcs.push(pc);
    const { next, targets } = controlTargets(code, pc);
    if (!next || targets.length) cur = null;
  }
  // 3a. stack depth at each block: where paths meet with different depths, the smaller one wins (the game's
  //     compiler sometimes leaves unused values on one path; nothing reads them). Phase one only counts.
  const yields = point.kind === "code" || (point.kind === "sub" && e.yields.has(point.pc));
  const entry = byPc.get(point.pc)!;
  const scratch: string[] = [];
  const counter = new Lifter(e, yields, scratch, where);
  const lift = (lifter: Lifter, b: Block) => {
    lifter.start(b.depthIn);
    for (const pc of b.pcs) lifter.step(pc);
    const last = b.pcs[b.pcs.length - 1];
    const term = lifter.term;
    const depth = lifter.stack.length;
    const terminal = lifter.out.length > 0 && !!lifter.out[lifter.out.length - 1].terminal;
    const out: { pc: number; depth: number; role: "goto" | "then" | "else" | "accept" | "next" }[] = [];
    if (term.k === "goto") out.push({ pc: term.to, depth: depth - lifter.takenPops, role: "goto" });
    else if (term.k === "if") {
      out.push({ pc: term.then, depth: depth - lifter.takenPops, role: "then" });
      out.push(term.else < 0 ? { pc: last + 1, depth, role: "accept" } : { pc: term.else, depth, role: "else" });
    } else if (!terminal && last + 1 < code.length) {
      lifter.flushAll();
      out.push({ pc: last + 1, depth: lifter.stack.length, role: "next" });
    }
    return out;
  };
  const meets = new Map<number, Set<number>>();
  entry.depthIn = FRAME;
  const work = [entry];
  while (work.length) {
    const b = work.pop()!;
    for (const { pc, depth } of lift(counter, b)) {
      const t = byPc.get(pc);
      if (!t) continue;
      const set = meets.get(t.id) ?? new Set();
      set.add(depth);
      meets.set(t.id, set);
      if (t.depthIn < 0 || depth < t.depthIn) {
        t.depthIn = depth;
        work.push(t);
      }
    }
  }
  for (const [id, depths] of meets) {
    if (depths.size > 1) {
      const list = [...depths].sort((a, b) => a - b).map((d) => d - FRAME).join(" / ");
      warnings.push(`${where}: paths meet at @${hex(blocks[id].start, 3)} with ${list} stack values; the extra ones are never read`);
    }
  }
  // 3b. lift every reached block and link the graph
  const lifter = new Lifter(e, yields, problems, where);
  const target = (from: Block, pc: number): number => {
    const t = byPc.get(pc);
    if (t) {
      from.succ.push(t.id);
      t.pred.push(from.id);
      return t.id;
    }
    // another function's entry point: a block that only says "goto <it>"
    const tail: Block = { id: blocks.length, start: -1, pcs: [], stmts: [], term: { k: "tail", label: e.labelOf(pc) }, succ: [], pred: [from.id], depthIn: 0 };
    blocks.push(tail);
    from.succ.push(tail.id);
    return tail.id;
  };
  for (const b of blocks.slice()) {
    if (b.start < 0 || b.depthIn < 0) continue;
    const edges = lift(lifter, b);
    for (const pc of b.pcs) covered.add(pc);
    b.stmts = lifter.out;
    const term = lifter.term;
    const last = b.pcs[b.pcs.length - 1];
    if (term.k === "if") {
      const thenId = target(b, edges[0].pc);
      let elseId: number;
      if (edges[1].role === "accept") {
        // accept/reject fall-through: a synthetic block with the accept statement, then the next pc
        const s: Block = { id: blocks.length, start: -1, pcs: [], stmts: [], term: { k: "none" }, succ: [], pred: [b.id], depthIn: 0 };
        s.stmts.push({ code: call((code[last] >>> 24) === 0x88 ? "accept" : "reject", []), anchor: last });
        blocks.push(s);
        b.succ.push(s.id);
        s.term = { k: "goto", to: target(s, edges[1].pc) };
        elseId = s.id;
      } else elseId = target(b, edges[1].pc);
      b.term = { k: "if", cond: term.cond, then: thenId, else: elseId, pc: term.pc };
    } else if (edges.length) {
      b.term = { k: "goto", to: target(b, edges[0].pc) };
    } else b.term = { k: "end" };
    // exactly-once check
    const seen = new Map<number, number>();
    const note = (pcs: number[]) => pcs.forEach((p) => seen.set(p, (seen.get(p) ?? 0) + 1));
    for (const st of b.stmts) {
      note(st.code.pcs);
      if (st.guard) note(st.guard.pcs);
    }
    if (b.term.k === "if") note(b.term.cond.pcs);
    for (const pc of b.pcs) {
      const n = seen.get(pc) ?? 0;
      const w = code[pc];
      const silentBranch = (w >>> 24) === 0x82 && ((w >>> 22) & 3) === 0 && ((w >>> 20) & 3) === 0;
      if (n !== 1 && !(n === 0 && silentBranch)) problems.push(`${where} @${hex(pc, 3)}: instruction appears ${n} times`);
    }
    let lastAnchor = -1;
    for (const st of b.stmts) {
      if (st.temp) continue;
      if (st.anchor < lastAnchor) problems.push(`${where} @${hex(st.anchor, 3)}: statements out of order`);
      lastAnchor = st.anchor;
    }
  }
  const live = blocks.filter((b) => b.depthIn >= 0 || b.start < 0);
  const fn: Fn = { point, labels: (e.points.get(point.pc) ?? [point]).map((p) => p.label), blocks, entry, nodes: [] };
  fn.nodes = structure(fn, live);
  return fn;
}

// ------------------------------------------------------------------------------------------- structuring

function structure(fn: Fn, live: Block[]): Node[] {
  const blocks = fn.blocks;
  // jump threading: a block that holds nothing but a jump is replaced by its target everywhere
  const forward = (id: number): number => {
    const seenIds = new Set<number>();
    let x = id;
    while (!seenIds.has(x)) {
      seenIds.add(x);
      const b = blocks[x];
      if (b.stmts.length || b.term.k !== "goto" || x === fn.entry.id) break;
      x = b.term.to;
    }
    return x;
  };
  for (const b of live) {
    if (b.term.k === "goto") b.term = { k: "goto", to: forward(b.term.to) };
    if (b.term.k === "if") b.term = { ...b.term, then: forward(b.term.then), else: forward(b.term.else) };
    b.succ = b.succ.map(forward);
  }
  for (const b of blocks) b.pred = [];
  for (const b of live) for (const t of b.succ) blocks[t].pred.push(b.id);
  // reverse post-order from the entry
  const order: number[] = [];
  const seen = new Set<number>();
  const dfs = (id: number) => {
    seen.add(id);
    for (const s of blocks[id].succ) if (!seen.has(s)) dfs(s);
    order.push(id);
  };
  dfs(fn.entry.id);
  const rpo = order.reverse();
  const index = new Map(rpo.map((id, i) => [id, i]));
  // dominators (Cooper, Harvey, Kennedy)
  const idom = new Map<number, number>([[fn.entry.id, fn.entry.id]]);
  const intersect = (a: number, b: number, dom: Map<number, number>, idx: Map<number, number>) => {
    while (a !== b) {
      while (idx.get(a)! > idx.get(b)!) a = dom.get(a)!;
      while (idx.get(b)! > idx.get(a)!) b = dom.get(b)!;
    }
    return a;
  };
  for (let changed = true; changed; ) {
    changed = false;
    for (const id of rpo) {
      if (id === fn.entry.id) continue;
      const preds = blocks[id].pred.filter((p) => idom.has(p));
      if (!preds.length) continue;
      let d = preds[0];
      for (const p of preds.slice(1)) d = intersect(d, p, idom, index);
      if (idom.get(id) !== d) {
        idom.set(id, d);
        changed = true;
      }
    }
  }
  const dominates = (a: number, b: number) => {
    for (let x = b; ; x = idom.get(x)!) {
      if (x === a) return true;
      if (x === fn.entry.id || !idom.has(x)) return false;
    }
  };
  // post-dominators with a virtual exit (-1)
  const EXIT = -1;
  const exits = rpo.filter((id) => blocks[id].succ.length === 0);
  const ipdom = new Map<number, number>([[EXIT, EXIT]]);
  const rorder: number[] = [];
  const rseen = new Set<number>();
  const rdfs = (id: number) => {
    rseen.add(id);
    const preds = id === EXIT ? exits : blocks[id].pred;
    for (const p of preds) if (!rseen.has(p) && seen.has(p)) rdfs(p);
    rorder.push(id);
  };
  rdfs(EXIT);
  const rrpo = rorder.reverse();
  const rindex = new Map(rrpo.map((id, i) => [id, i]));
  for (let changed = true; changed; ) {
    changed = false;
    for (const id of rrpo) {
      if (id === EXIT) continue;
      const succ = blocks[id].succ.length ? blocks[id].succ.filter((s) => ipdom.has(s)) : [EXIT];
      if (!succ.length) continue;
      let d = succ[0];
      for (const s of succ.slice(1)) d = intersect(d, s, ipdom, rindex);
      if (ipdom.get(id) !== d) {
        ipdom.set(id, d);
        changed = true;
      }
    }
  }
  // loops: back edges u -> h with h dominating u
  const loopBody = new Map<number, Set<number>>();
  for (const u of rpo) {
    for (const h of blocks[u].succ) {
      if (!dominates(h, u)) continue;
      const body = loopBody.get(h) ?? new Set([h]);
      const stack = [u];
      while (stack.length) {
        const x = stack.pop()!;
        if (body.has(x)) continue;
        body.add(x);
        for (const p of blocks[x].pred) if (seen.has(p)) stack.push(p);
      }
      loopBody.set(h, body);
    }
  }
  const follows = new Map<number, number | null>();
  for (const [h, body] of loopBody) {
    const outs = new Map<number, number>();
    for (const x of body) for (const s of blocks[x].succ) if (!body.has(s)) outs.set(s, (outs.get(s) ?? 0) + 1);
    const p = ipdom.get(h);
    if (p !== undefined && p !== EXIT && outs.has(p)) follows.set(h, p);
    else if (outs.size) follows.set(h, [...outs.keys()].sort((a, b) => index.get(a)! - index.get(b)!)[0]);
    else follows.set(h, null);
  }

  interface Loop { header: number; follow: number | null; body: Set<number>; parent: Loop | null }
  const emitted = new Set<number>();
  const open = new Set<number>();
  const labelName = (id: number) => `L_${blocks[id].start >= 0 ? hex(blocks[id].start, 3) : `x${id}`}`;
  const used = new Set<string>();
  const jump = (id: number, loop: Loop | null): Node | null => {
    if (loop && id === loop.header) return { k: "continue" };
    if (loop && id === loop.follow) return { k: "break" };
    for (let l = loop?.parent ?? null; l; l = l.parent) {
      if (id === l.header || id === l.follow) {
        used.add(labelName(id));
        return { k: "goto", label: labelName(id) };
      }
    }
    if (emitted.has(id)) {
      const b = blocks[id];
      if (!b.succ.length && b.stmts.length <= 3 && (b.term.k === "end" || b.term.k === "tail" || b.term.k === "none")) {
        return { k: "copy", id } as unknown as Node; // a short exit: repeat it
      }
      if (b.term.k === "goto" && b.stmts.length <= 2 && !loopBody.has(id)) {
        return { k: "copy", id } as unknown as Node; // a short shared piece: repeat it, then go on
      }
      used.add(labelName(id));
      return { k: "goto", label: labelName(id) };
    }
    return null;
  };

  const seq = (start: number | null, stop: number | null, loop: Loop | null): Node[] => {
    const out: Node[] = [];
    let b = start;
    let copies = 0;
    while (b !== null && b !== stop) {
      let j = jump(b, loop) as Node | { k: "copy"; id: number } | null;
      if (j && j.k === "copy" && copies++ > 8) {
        used.add(labelName(b));
        j = { k: "goto", label: labelName(b) };
      }
      if (j && j.k === "copy") {
        const blk = blocks[j.id];
        for (const st of blk.stmts) out.push({ k: "stmt", s: st });
        if (blk.term.k === "goto") {
          b = blk.term.to;
          continue;
        }
        if (blk.term.k === "tail") out.push({ k: "goto", label: blk.term.label });
        return out;
      }
      if (j) {
        out.push(j);
        return out;
      }
      if (loopBody.has(b) && !open.has(b)) {
        open.add(b);
        const inner: Loop = { header: b, follow: follows.get(b) ?? null, body: loopBody.get(b)!, parent: loop };
        out.push({ k: "label", label: labelName(b) });
        const body: Node[] = [];
        const next = emitBlock(b, inner, body);
        body.push(...seq(next, null, inner));
        out.push({ k: "loop", body, form: "forever" });
        b = inner.follow;
        continue;
      }
      out.push({ k: "label", label: labelName(b) });
      b = emitBlock(b, loop, out);
    }
    return out;
  };

  const reachable = (from: number, loop: Loop | null): Set<number> => {
    const r = new Set<number>();
    const todo = [from];
    while (todo.length) {
      const x = todo.pop()!;
      if (r.has(x)) continue;
      if (loop && (x === loop.header || x === loop.follow || !loop.body.has(x))) continue;
      r.add(x);
      todo.push(...blocks[x].succ);
    }
    return r;
  };
  const meet = (a: number, b: number, loop: Loop | null): number | null => {
    const ra = reachable(a, loop);
    let best: number | null = null;
    for (const x of reachable(b, loop)) {
      if (ra.has(x) && !emitted.has(x) && (best === null || index.get(x)! < index.get(best)!)) best = x;
    }
    return best;
  };

  const emitBlock = (id: number, loop: Loop | null, out: Node[]): number | null => {
    emitted.add(id);
    const b = blocks[id];
    for (const s of b.stmts) out.push({ k: "stmt", s });
    const t = b.term;
    switch (t.k) {
      case "none":
      case "end":
        return null;
      case "tail":
        out.push({ k: "goto", label: t.label });
        return null;
      case "goto":
        return t.to;
      case "if": {
        let join: number | null = ipdom.get(id) ?? null;
        if (join === EXIT) join = null;
        if (join !== null && loop && !loop.body.has(join)) join = null;
        // one side ends (state change, return): the two sides still meet at the first block both reach
        if (join === null) join = meet(t.then, t.else, loop);
        // the sides never meet: the smaller one ends on its own (state change, return, jump), the larger one is
        // what follows the if
        if (join === null) {
          const a = reachable(t.then, loop).size;
          const c = reachable(t.else, loop).size;
          const cont = a > c ? t.then : t.else;
          if (!emitted.has(cont) && !(loop && (cont === loop.header || cont === loop.follow))) join = cont;
        }
        const thenNodes = seq(t.then, join, loop);
        const elseNodes = seq(t.else, join, loop);
        out.push({ k: "if", cond: t.cond, then: thenNodes, else: elseNodes });
        return join;
      }
    }
  };

  const nodes = seq(fn.entry.id, null, null);
  return tidy(nodes, used);
}

const ends = (nodes: Node[]): boolean => {
  const last = nodes[nodes.length - 1];
  if (!last) return false;
  if (last.k === "break" || last.k === "continue" || last.k === "goto") return true;
  if (last.k === "stmt") return !!last.s.terminal;
  if (last.k === "if") return ends(last.then) && ends(last.else);
  return false;
};

/** Readability passes: drop unused labels, while/do-while loops, early exits instead of else, empty branches. */
function tidy(nodes: Node[], used: Set<string>): Node[] {
  const out: Node[] = [];
  for (const n of nodes) {
    if (n.k === "label") {
      if (used.has(n.label)) out.push(n);
      continue;
    }
    if (n.k === "if") {
      let then = tidy(n.then, used);
      let other = tidy(n.else, used);
      let cond = n.cond;
      if (!then.length && other.length) {
        [then, other] = [other, then];
        cond = not(cond);
      }
      if (!then.length && !other.length) {
        out.push({ k: "stmt", s: { code: call("discard", [cond]), anchor: -1 } });
        continue;
      }
      if (other.length && ends(then)) {
        out.push({ k: "if", cond, then, else: [] }, ...other);
        continue;
      }
      out.push({ k: "if", cond, then, else: other });
      continue;
    }
    if (n.k === "loop") {
      let body = tidy(n.body, used);
      while (body.length && body[body.length - 1].k === "continue") body = body.slice(0, -1);
      const first = body[0];
      const last = body[body.length - 1];
      if (first?.k === "if" && !first.else.length && first.then.length === 1 && first.then[0].k === "break") {
        out.push({ k: "loop", body: body.slice(1), cond: not(first.cond), form: "while" });
        continue;
      }
      if (last?.k === "if" && last.then.length === 1 && last.else.length <= 1) {
        const t: string = last.then[0].k;
        const f: string = last.else[0]?.k ?? "fall";
        if (t === "break" && (f === "continue" || f === "fall") && !containsJump(body.slice(0, -1), "break")) {
          out.push({ k: "loop", body: body.slice(0, -1), cond: not(last.cond), form: "do" });
          continue;
        }
        if (t === "continue" && f === "break" && !containsJump(body.slice(0, -1), "break")) {
          out.push({ k: "loop", body: body.slice(0, -1), cond: last.cond, form: "do" });
          continue;
        }
      }
      const prev = body[body.length - 2];
      if (
        last?.k === "break" && prev?.k === "if" && !prev.else.length && prev.then.length === 1 && prev.then[0].k === "continue" &&
        !containsJump(body.slice(0, -2), "break") && !containsJump(body.slice(0, -2), "continue")
      ) {
        out.push({ k: "loop", body: body.slice(0, -2), cond: prev.cond, form: "do" });
        continue;
      }
      if (last?.k === "break" && !containsJump(body.slice(0, -1), "continue") && !containsJump(body.slice(0, -1), "break")) {
        out.push(...body.slice(0, -1)); // a "loop" that never repeats
        continue;
      }
      out.push({ k: "loop", body, form: "forever" });
      continue;
    }
    out.push(n);
  }
  return out;
}

function containsJump(nodes: Node[], k: "break" | "continue"): boolean {
  for (const n of nodes) {
    if (n.k === k) return true;
    if (n.k === "if" && (containsJump(n.then, k) || containsJump(n.else, k))) return true;
  }
  return false;
}

function countGotos(nodes: Node[]): number {
  let n = 0;
  for (const x of nodes) {
    if (x.k === "goto") n++;
    if (x.k === "if") n += countGotos(x.then) + countGotos(x.else);
    if (x.k === "loop") n += countGotos(x.body);
  }
  return n;
}

function printNodes(nodes: Node[], indent: string, lines: string[]): void {
  for (const n of nodes) {
    switch (n.k) {
      case "stmt": {
        const s = n.s;
        const text = s.code.t === "un" && s.code.op === "return " ? `return ${show(s.code.a!)}` : show(s.code);
        lines.push(`${indent}${s.guard ? `if (${show(s.guard)}) ` : ""}${text};`);
        break;
      }
      case "if": {
        const only = n.then.length === 1 && n.then[0].k === "stmt" && !n.then[0].s.guard ? n.then[0].s : null;
        if (only && !n.else.length) {
          printNodes([{ k: "stmt", s: { ...only, guard: n.cond } }], indent, lines);
          break;
        }
        lines.push(`${indent}if (${show(n.cond)}) {`);
        printNodes(n.then, indent + "  ", lines);
        let other = n.else;
        while (other.length === 1 && other[0].k === "if") {
          const inner = other[0];
          lines.push(`${indent}} else if (${show(inner.cond)}) {`);
          printNodes(inner.then, indent + "  ", lines);
          other = inner.else;
        }
        if (other.length) {
          lines.push(`${indent}} else {`);
          printNodes(other, indent + "  ", lines);
        }
        lines.push(`${indent}}`);
        break;
      }
      case "loop":
        if (n.form === "do") {
          lines.push(`${indent}do {`);
          printNodes(n.body, indent + "  ", lines);
          lines.push(`${indent}} while (${show(n.cond!)});`);
        } else {
          lines.push(`${indent}${n.form === "while" ? `while (${show(n.cond!)})` : "loop"} {`);
          printNodes(n.body, indent + "  ", lines);
          lines.push(`${indent}}`);
        }
        break;
      case "break": lines.push(`${indent}break;`); break;
      case "continue": lines.push(`${indent}continue;`); break;
      case "goto": lines.push(`${indent}goto ${n.label};`); break;
      case "label": lines.push(`${indent.slice(2)}${n.label}:`); break;
    }
  }
}

// ----------------------------------------------------------------------------------------------- the entry

/** Decompiles one GOOL entry. `items` are the entry's items as stored in the NSF. */
export function decompile(name: string, eid: number, items: Uint8Array[], opt: Options = {}): Decompiled {
  const e = new Entry(name, eid, items, opt);
  e.findEntryPoints();
  return render(e);
}

function render(e: Entry): Decompiled {
  const { name, opt } = e;
  const problems = e.problems;
  // which subroutines are called from code that waits on animations (a fixed point over the call graph)
  const callers = new Map<number, Set<number>>();
  const scanCalls = (from: number) => {
    const seenPc = new Set<number>();
    const todo = [from];
    while (todo.length) {
      let pc = todo.pop()!;
      while (pc < e.code.length && !seenPc.has(pc)) {
        if (pc !== from && e.points.has(pc)) break;
        seenPc.add(pc);
        const w = e.code[pc];
        if (w >>> 24 === 0x86 && (w & 0x3fff) !== 0x3fff) {
          const set = callers.get(from) ?? new Set();
          set.add(w & 0x3fff);
          callers.set(from, set);
        }
        const { next, targets } = controlTargets(e.code, pc);
        todo.push(...targets);
        if (!next) break;
        pc++;
      }
    }
  };
  for (const pc of e.points.keys()) scanCalls(pc);
  const mark = (pc: number) => {
    for (const t of callers.get(pc) ?? []) {
      if (!e.yields.has(t)) {
        e.yields.add(t);
        mark(t);
      }
    }
  };
  for (const [pc, list] of e.points) {
    if (list.some((p) => p.kind === "code")) mark(pc);
    if (list.some((p) => p.yields)) {
      e.yields.add(pc);
      mark(pc);
    }
  }

  const covered = new Set<number>();
  const warnings: string[] = [];
  const fns: Fn[] = [];
  for (const pc of [...e.points.keys()].sort((a, b) => a - b)) {
    const list = e.points.get(pc)!;
    const kinds = new Set(list.map((p) => p.kind));
    // a code block shared with another kind: lift it as code (animations wait) if any user is a code block
    const point = list.find((p) => p.kind === "code") ?? list[0];
    if (kinds.size > 1 && kinds.has("code") && [...kinds].some((k) => k !== "code" && k !== "sub")) {
      problems.push(`${e.name} @${hex(pc, 3)} is used both as ${[...kinds].join(" and ")}`);
    }
    fns.push(buildFunction(e, point, problems, warnings, covered));
  }

  // ---- text
  const lines: string[] = [];
  const h = e.header;
  const nvars = h[3] ?? 0;
  lines.push(`// ${name}: GOOL type ${h[0]} (${opt.typeName?.(h[0]) ?? "?"}), category 0x${hex(h[1] ?? 0)}, ${nvars} vars (${Math.max(0, nvars - 64)} private), ${e.code.length} instructions`);
  lines.push("// Numbers: multiples of 256 print as plain integers (GOOL's 24.8 fixed point), other values as raw hex.");
  lines.push("// argN = N-th value below the frame (arg1 = last argument pushed), tN = stack slot N (temporaries and locals).");
  if (e.eventMap.some((v) => v !== 0xff)) {
    lines.push("");
    lines.push("events {");
    e.eventMap.forEach((v, i) => {
      if (v === 0xff) return;
      const to = v & 0x8000 ? e.labelOf(v & 0x7fff) : `goto_state(${e.stateName(v)})`;
      lines.push(`  ${String(i).padStart(2)} ${e.eventName(i).padEnd(14)} -> ${to}`);
    });
    lines.push("}");
  }
  if (e.subtypeMap.some((v) => v !== 0xff)) {
    lines.push(`subtypes { ${e.subtypeMap.map((v, i) => (v === 0xff ? "" : `${i}: ${e.stateName(v)}`)).filter(Boolean).join(", ")} }`);
  }
  if (e.states.length) {
    lines.push("");
    lines.push("states {");
    for (const s of e.states) {
      const codeEid = e.pool[s.ext];
      const elsewhere = codeEid !== undefined && codeEid !== e.eid ? ` (code in ${(opt.entryName ?? guessEntryName)(codeEid) ?? `0x${hex(codeEid)}`})` : "";
      const at = (pc: number) => (pc === 0x3fff ? "-" : `@${hex(pc, 3)}`);
      lines.push(`  ${String(s.index).padStart(2)} ${e.stateName(s.index).padEnd(18)} flags 0x${hex(s.flags, 6)} mask 0x${hex(s.mask)}  event ${at(s.ev)} trans ${at(s.trans)} code ${at(s.code)}${elsewhere}`);
    }
    lines.push("}");
  }
  for (const fn of fns) {
    lines.push("");
    const p = fn.point;
    const argc = p.kind === "sub" ? [...(e.argc.get(p.pc) ?? [])] : [];
    const params = argc.length === 1 ? Array.from({ length: argc[0] }, (_, i) => `arg${argc[0] - i}`).join(", ") : argc.length ? `/* argc ${argc.join(" or ")} */` : "";
    const kind = p.kind === "sub" && e.yields.has(p.pc) ? "sub (waits)" : p.kind;
    lines.push(`// ${fn.labels.join(", ")}  [${kind} @${hex(p.pc, 3)}]`);
    lines.push(`${fn.labels[0]}(${params}) {`);
    printNodes(fn.nodes, "  ", lines);
    lines.push("}");
  }
  const dead = e.code.length - covered.size;
  if (dead > 0 && e.code.length) {
    const ranges: string[] = [];
    for (let pc = 0; pc < e.code.length; pc++) {
      if (covered.has(pc)) continue;
      let end = pc;
      while (end + 1 < e.code.length && !covered.has(end + 1)) end++;
      ranges.push(end > pc ? `@${hex(pc, 3)}-@${hex(end, 3)}` : `@${hex(pc, 3)}`);
      pc = end;
    }
    lines.push("");
    lines.push(`// not reached from any entry point: ${ranges.join(" ")}`);
  }
  const stats: Stats = {
    instructions: e.code.length,
    reached: covered.size,
    functions: fns.length,
    gotos: fns.reduce((n, f) => n + countGotos(f.nodes), 0),
    problems,
    warnings,
  };
  if (problems.length || warnings.length) lines.push("");
  if (problems.length) {
    lines.push(`// ${problems.length} problem(s):`);
    for (const p of problems) lines.push(`//   ${p}`);
  }
  if (warnings.length) {
    lines.push(`// ${warnings.length} note(s) on the original code:`);
    for (const p of warnings) lines.push(`//   ${p}`);
  }
  return { text: lines.join("\n") + "\n", stats };
}

// --------------------------------------------------------------------------------------------- whole level

export interface GoolSource {
  name: string;
  eid: number;
  items: Uint8Array[];
}

/**
 * Decompiles every GOOL entry of a level. Code-only entries (whose code other entries' states run, like WilhC) get
 * their entry points and their user's constant pool from those states.
 */
export function decompileLevel(entries: GoolSource[], opt: Options = {}): Map<string, Decompiled> {
  const byEid = new Map(entries.map((g) => [g.eid, g]));
  const names = opt.names ?? NAMES;
  const external = new Map<number, EntryPoint[]>();
  const users = new Map<number, Set<number>>();
  const addPoint = (eid: number, p: EntryPoint) => {
    const list = external.get(eid) ?? [];
    if (!list.some((q) => q.pc === p.pc && q.label === p.label)) list.push(p);
    external.set(eid, list);
  };
  // states whose code lives in another entry of the level
  for (const g of entries) {
    const pool = words(g.items[2]);
    const local = names.entries[g.name]?.states ?? {};
    for (const s of readStates(g.items)) {
      const target = pool[s.ext];
      if (target === undefined || target === g.eid || !byEid.has(target)) continue;
      const n = `${g.name}.${local[s.index] ?? `s${s.index}`}`;
      if (s.ev !== 0x3fff) addPoint(target, { pc: s.ev, kind: "event", label: `${n}.event` });
      if (s.trans !== 0x3fff) addPoint(target, { pc: s.trans, kind: "trans", label: `${n}.trans` });
      if (s.code !== 0x3fff) addPoint(target, { pc: s.code, kind: "code", label: `${n}.code` });
      const u = users.get(target) ?? new Set();
      u.add(g.eid);
      users.set(target, u);
    }
  }
  // code-only entries call into their user's code: those targets are entry points of the user
  const codeOnly = new Set(entries.filter((g) => !readStates(g.items).length && users.has(g.eid)).map((g) => g.eid));
  for (const eid of codeOnly) {
    const code = words(byEid.get(eid)!.items[1]);
    const waits = (external.get(eid) ?? []).some((p) => p.kind === "code");
    for (const w of code) {
      const op = w >>> 24;
      const t = w & 0x3fff;
      if ((op !== 0x86 && op !== 0x18) || t === 0x3fff) continue;
      for (const u of users.get(eid)!) {
        addPoint(u, op === 0x86 ? { pc: t, kind: "sub", label: `sub_${hex(t, 3)}`, yields: waits } : { pc: t, kind: "codeaddr", label: `code_${hex(t, 3)}` });
      }
    }
  }
  const made = new Map<number, Entry>();
  for (const g of entries) {
    if (codeOnly.has(g.eid)) continue;
    const e = new Entry(g.name, g.eid, g.items, { ...opt, external: external.get(g.eid) });
    e.findEntryPoints();
    made.set(g.eid, e);
  }
  for (const eid of codeOnly) {
    const g = byEid.get(eid)!;
    const u = [...users.get(eid)!];
    const user = u.length === 1 ? made.get(u[0]) : undefined;
    const e = new Entry(g.name, g.eid, g.items, {
      ...opt,
      external: external.get(eid),
      userPool: user ? user.pool : undefined,
      foreignLabel: user ? (pc: number) => `${user.name}.${user.labelOf(pc)}` : null,
    });
    e.findEntryPoints();
    made.set(eid, e);
  }
  const out = new Map<string, Decompiled>();
  for (const g of entries) out.set(g.name, render(made.get(g.eid)!));
  return out;
}
