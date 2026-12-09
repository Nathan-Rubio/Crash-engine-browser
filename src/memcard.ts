// The memory card: a raw 128 KB PS1 card image (the same format as DuckStation's .mcd files) and the game's card driver
// (memcard_update 8003A94C, run from frame_end, and the GOOL 0x1C sub 15 commands, FUN_8003D4EC), ported so that the
// title level's card screens (CardC) run unchanged. See CRASH_RE_NOTES.md, "Memory card driver".

const FRAME = 0x80;
const BLOCK = 0x2000;
export const CARD_SIZE = 16 * BLOCK;
/** The game's files: "BASCUS-94900" + 2-digit number + 6-digit random number. */
const PREFIX = "BASCUS-94900";
/** No file loaded or saved this session (the game's "~inv!"). */
const NO_FILE = "~inv!";

/** A raw PS1 memory card: block 0 holds the header frame and 15 directory frames; blocks 1-15 hold the files. */
export class CardImage {
  readonly data: Uint8Array<ArrayBuffer>;
  /** Called after every change, to store the card. */
  onChange: (() => void) | null = null;

  constructor(data?: Uint8Array) {
    this.data = new Uint8Array(CARD_SIZE);
    if (data && data.length >= CARD_SIZE) this.data.set(data.subarray(0, CARD_SIZE));
    else this.format();
  }

  formatted(): boolean {
    return this.data[0] === 0x4d && this.data[1] === 0x43;
  }

  /** FormatDevice: "MC" header, 15 free directory frames, an empty broken-sector list. */
  format(): void {
    const d = this.data;
    d.fill(0);
    d[0] = 0x4d;
    d[1] = 0x43;
    this.seal(0);
    for (let n = 1; n < 16; n++) {
      this.w32(n * FRAME, 0xa0);
      this.w16(n * FRAME + 8, 0xffff);
      this.seal(n);
    }
    for (let n = 16; n < 36; n++) {
      this.w32(n * FRAME, 0xffffffff);
      this.w16(n * FRAME + 8, 0xffff);
      this.seal(n);
    }
    d.copyWithin(63 * FRAME, 0, FRAME);
    this.changed();
  }

  /** The files in directory order (the BIOS's firstfile / nextfile): name, first block, size in bytes. */
  files(): { name: string; block: number; size: number }[] {
    if (!this.formatted()) return [];
    const out = [];
    for (let b = 1; b < 16; b++) if (this.state(b) === 0x51) out.push({ name: this.name(b), block: b, size: this.r32(b * FRAME + 4) });
    return out;
  }

  /** The whole file (its blocks in order), or null. */
  read(name: string): Uint8Array | null {
    const blocks = this.chain(name);
    if (!blocks) return null;
    const out = new Uint8Array(blocks.length * BLOCK);
    blocks.forEach((b, i) => out.set(this.data.subarray(b * BLOCK, (b + 1) * BLOCK), i * BLOCK));
    return out;
  }

  /** FileOpen with O_CREAT: a new file of `blocks` blocks (false if the name exists or the card is full). */
  create(name: string, blocks: number): boolean {
    if (!this.formatted() || this.chain(name)) return false;
    const free: number[] = [];
    for (let b = 1; b < 16 && free.length < blocks; b++) if ((this.state(b) & 0xf0) === 0xa0) free.push(b);
    if (free.length < blocks) return false;
    free.forEach((b, i) => {
      const f = b * FRAME;
      this.data.fill(0, f, f + FRAME);
      this.w32(f, i === 0 ? 0x51 : i === blocks - 1 ? 0x53 : 0x52);
      if (i === 0) this.w32(f + 4, blocks * BLOCK);
      this.w16(f + 8, i < blocks - 1 ? free[i + 1] - 1 : 0xffff);
      if (i === 0) for (let k = 0; k < name.length && k < 20; k++) this.data[f + 0x0a + k] = name.charCodeAt(k);
      this.seal(b);
      this.data.fill(0, b * BLOCK, (b + 1) * BLOCK);
    });
    this.changed();
    return true;
  }

  /** FileWrite from the start of the file. */
  write(name: string, bytes: Uint8Array): boolean {
    const blocks = this.chain(name);
    if (!blocks || bytes.length > blocks.length * BLOCK) return false;
    for (let i = 0; i * BLOCK < bytes.length; i++) this.data.set(bytes.subarray(i * BLOCK, (i + 1) * BLOCK), blocks[i] * BLOCK);
    this.changed();
    return true;
  }

  /** FileDelete: the file's directory frames are marked deleted (0xA1-0xA3), which frees the blocks. */
  remove(name: string): boolean {
    const blocks = this.chain(name);
    if (!blocks) return false;
    for (const b of blocks) {
      this.w32(b * FRAME, (this.state(b) & 0x0f) | 0xa0);
      this.seal(b);
    }
    this.changed();
    return true;
  }

  private chain(name: string): number[] | null {
    if (!this.formatted()) return null;
    for (let b = 1; b < 16; b++) {
      if (this.state(b) !== 0x51 || this.name(b) !== name) continue;
      const out = [b];
      for (let next = this.r16(b * FRAME + 8); next !== 0xffff && next < 15 && out.length < 15; next = this.r16((next + 1) * FRAME + 8)) out.push(next + 1);
      return out;
    }
    return null;
  }

  private state(block: number): number {
    return this.r32(block * FRAME);
  }

  private name(block: number): string {
    let s = "";
    for (let k = 0; k < 20; k++) {
      const c = this.data[block * FRAME + 0x0a + k];
      if (!c) break;
      s += String.fromCharCode(c);
    }
    return s;
  }

  /** The frame's last byte is the XOR of the others. */
  private seal(frame: number): void {
    let x = 0;
    for (let k = 0; k < FRAME - 1; k++) x ^= this.data[frame * FRAME + k];
    this.data[frame * FRAME + FRAME - 1] = x;
  }

  private changed(): void {
    this.onChange?.();
  }

  private r32(o: number): number {
    return (this.data[o] | (this.data[o + 1] << 8) | (this.data[o + 2] << 16) | (this.data[o + 3] << 24)) >>> 0;
  }
  private r16(o: number): number {
    return this.data[o] | (this.data[o + 1] << 8);
  }
  private w32(o: number, v: number): void {
    for (let k = 0; k < 4; k++) this.data[o + k] = (v >>> (8 * k)) & 255;
  }
  private w16(o: number, v: number): void {
    this.data[o] = v & 255;
    this.data[o + 1] = (v >> 8) & 255;
  }
}

/** What the driver needs from the running level. */
export interface CardHost {
  global(n: number): number;
  setGlobal(n: number, v: number): void;
  /** FUN_8001A754: string `index` of the text record in g[80] (the slot names). */
  setText(index: number, text: string): void;
  /** FUN_8001A850 mode 1: puts a palette (16 colours) and/or 4-bit pixels into frame `frame` of the sprite record g[81]. */
  putImage(frame: number, palette: Uint8Array | null, pixels: Uint8Array | null): void;
  /** FUN_8001A850 mode 2: reads them back. */
  getImage(frame: number): { palette: Uint8Array; pixels: Uint8Array };
  /** progress_reset(1) (80026200), which also forgets the file (FUN_8003D1B4). */
  progressReset(): void;
}

/** One card slot (the game's 0x4C-byte records at driver +0x28): a block of a file. */
interface Slot {
  crash: boolean;
  frames: number;
  /** Index into the sorted directory. */
  file: number;
}

// card_info results (TestEvent on the four software card events): I/O done, error, timeout (no card), new card
const IOE = 0, ERROR = 1, TIMEOUT = 2, NEWCARD = 3, NONE = -1;
// status flags (driver +4, copied to g[59]): busy, failed, no card (or not checked yet), unformatted, new card
// (cleared by a save), card changed (cleared by command 2)
const BUSY = 1, FAILED = 2, NO_CARD = 4, UNFORMATTED = 8, NEW_CARD = 0x10, CHANGED = 0x20;

/**
 * memcard_update and the GOOL memory card commands. It outlives the levels (the game allocates it at boot), so the file
 * loaded or saved this session is remembered from the title screen to the next save. Card operations that are
 * asynchronous on the console (card_info, the directory load) answer a couple of frames later.
 */
export class CardDriver {
  card: CardImage;
  /** False: no card in slot 1 (card_info times out). */
  present = true;
  private state = 0;
  private flags = NEW_CARD | NO_CARD; // FUN_8003CE20: boot (DAT_80056568 = 1) sets the new-card flag
  private slotCount = 0;
  private target = 0;
  private limit = 0;
  private tries = 0;
  private probe = true;
  private dirRetries = 0;
  private dir: string[] = [];
  private dirIndex = 0;
  private slots: Slot[] = [];
  private file = NO_FILE;
  private saveNumber = 0;
  private created = false;
  private pending: { left: number; result: number } | null = null;
  private swapped = false;
  private seed = 0x2545;

  constructor(card: CardImage) {
    this.card = card;
  }

  /** Puts another card in (an imported image): the next card_info reports a new card. */
  insert(card: CardImage): void {
    this.card = card;
    this.present = true;
    this.swapped = true;
  }

  /** FUN_8003D1B4 (progress_reset): no file loaded or saved this session. */
  forget(): void {
    this.file = NO_FILE;
  }

  /** GOOL 0x1C sub 15 (FUN_8003D4EC): command `cmd` with the raw stack value `arg`; the result (0 = done). */
  command(cmd: number, arg: number, host: CardHost): number {
    const r = this.run(cmd, arg, host);
    host.setGlobal(59, this.flags);
    return r;
  }

  private run(cmd: number, arg: number, host: CardHost): number {
    const idle = !(this.flags & (BUSY | NO_CARD | UNFORMATTED));
    switch (cmd) {
      case 2: // forget "card changed"
        this.flags &= ~CHANGED;
        return 0;
      case 3: // save into slot arg
      case 4: // load slot arg
        if (!idle) return this.fail();
        this.begin(cmd === 3 ? 6 : 2, 0x20);
        this.target = arg;
        return 0;
      case 5: // format
        if (this.state !== 0) return this.fail();
        this.begin(3, 3);
        return 0;
      case 6: {
        // save over the file loaded or saved this session
        if (!idle) return this.fail();
        const i = this.slots.findIndex((s, n) => n < this.slotCount && this.dir[s.file] === this.file);
        if (i < 0) return this.fail();
        this.target = i;
        this.begin(6, 0x20);
        return 0;
      }
      case 7: // 0 when that file can be saved over (same card, no card swapped in)
        if (this.flags & NEW_CARD || this.file === NO_FILE) return 1;
        return this.info() === IOE ? 0 : 1;
      case 8: // 1 when there is no card
        return this.info() === TIMEOUT ? 1 : 0;
      case 9:
        this.file = NO_FILE;
        return 0;
      case 10: // reset (FUN_8003CD60): forget the slots and check the card again
        this.reset(host, (this.flags & NEW_CARD) | NO_CARD);
        return 0;
    }
    void host;
    return 1;
  }

  private fail(): number {
    this.flags |= FAILED;
    return 1;
  }

  private begin(state: number, limit: number): void {
    this.state = state;
    this.flags |= BUSY;
    this.tries = 0;
    this.limit = limit;
  }

  /** FUN_8003CAF8: the driver's state; states 0, 1 and 4 start with a card operation; busy unless idle. */
  private setState(s: number): void {
    this.state = s;
    if (s < 2 || s === 4) this.probe = true;
    if (s === 0) this.flags &= ~BUSY;
    else this.flags |= BUSY;
  }

  private timer(limit: number): void {
    this.tries = 0;
    this.limit = limit;
  }

  /** FUN_8003C3FC: one more try; true when they are used up. */
  private timedOut(): boolean {
    return this.limit <= ++this.tries;
  }

  private reset(host: CardHost, flags: number): void {
    this.clearSlots(host);
    this.state = 0;
    this.probe = true;
    this.flags = flags | (this.flags & ~0x3f & ~BUSY);
  }

  /** FUN_8003CA04: no slots. */
  private clearSlots(host: CardHost): void {
    this.slotCount = 0;
    this.tries = 0;
    for (let i = 0; i < 15; i++) host.setGlobal(82 + i, 0);
  }

  /** card_info answered at once (commands 7 and 8 wait for it). */
  private info(): number {
    if (!this.present) return TIMEOUT;
    if (this.swapped) {
      this.swapped = false;
      this.flags |= NEW_CARD;
      return NEWCARD;
    }
    return IOE;
  }

  /** Starts an asynchronous card operation (card_info or the directory load). */
  private start(): void {
    this.pending = { left: this.present ? 2 : 8, result: this.present ? IOE : TIMEOUT };
  }

  /** FUN_8003C420: the operation's result once it is done, NONE before; a new card sets its flag. */
  private poll(): number {
    if (!this.pending || --this.pending.left > 0) return NONE;
    let r = this.pending.result;
    this.pending = null;
    if (r === IOE && this.swapped) {
      this.swapped = false;
      r = NEWCARD;
    }
    if (r === NEWCARD) this.flags |= NEW_CARD;
    return r;
  }

  /** memcard_update: one step of the driver, at the end of every frame. */
  update(host: CardHost): void {
    switch (this.state) {
      case 0: this.idle(host); break;
      case 1: this.directory(host); break;
      case 2: this.load(host); break;
      case 3: this.formatCard(); break;
      case 4: this.verify(host); break;
      case 5: this.readFile(host); break;
      case 6: case 7: case 8: this.save(host); break;
    }
    host.setGlobal(59, this.flags);
    host.setGlobal(61, this.slotCount);
  }

  /** State 0 (FUN_8003AA7C): card_info over and over; a card that turns up is opened and checked. */
  private idle(host: CardHost): void {
    if (this.probe) {
      this.probe = false;
      this.start();
    }
    const r = this.poll();
    if (r === NONE) return;
    if (r === ERROR) {
      this.setState(0);
      this.flags |= FAILED;
      return;
    }
    if (r === IOE && !(this.flags & NO_CARD)) {
      this.setState(0);
      return;
    }
    if ((r === IOE || r === NEWCARD) && this.present) {
      // _card_load: the card answers
      this.flags = (this.flags & ~(FAILED | NO_CARD)) | UNFORMATTED | NEW_CARD | CHANGED;
      this.setState(4);
      this.timer(0x96);
      return;
    }
    this.setState(0);
    this.flags = (this.flags | NO_CARD) & ~UNFORMATTED;
    this.clearSlots(host);
  }

  /** State 4 (FUN_8003ABA4): sector 0 must start with "MC", else the card is unformatted (after 150 tries). */
  private verify(host: CardHost): void {
    this.probe = false;
    if (this.present && this.card.formatted()) {
      this.flags &= ~(FAILED | UNFORMATTED);
      this.setState(0);
      if (!(this.flags & (BUSY | NO_CARD | UNFORMATTED))) {
        this.setState(1);
        this.timer(0x40);
        this.dirRetries = 0;
      }
    } else if (this.timedOut()) {
      this.clearSlots(host);
      this.flags = (this.flags & ~(FAILED | NO_CARD)) | UNFORMATTED;
      this.setState(0);
    }
  }

  /** State 1 (FUN_8003AC2C): the directory, the game's files first (FUN_8003C7A8); an empty card is asked 11 times. */
  private directory(host: CardHost): void {
    if (this.probe) {
      this.probe = false;
      this.start();
    }
    const r = this.poll();
    if (r === NONE) return;
    if (r === IOE) {
      const names = this.card.files().map((f) => f.name).slice(0, 15);
      if (names.length > 0 || ++this.dirRetries > 10) {
        const ours = (s: string) => s.startsWith(PREFIX);
        this.dir = names.sort((a, b) => Number(ours(b)) - Number(ours(a)) || (a < b ? -1 : a > b ? 1 : 0));
        this.flags &= ~FAILED;
        for (let i = 0; i < 15; i++) host.setText(i, "EMPTY");
        this.setState(5);
        this.timer(0x20);
        this.slotCount = 0;
        this.dirIndex = 0;
        this.slots = [];
      } else this.setState(1);
      return;
    }
    if (r === NEWCARD || this.timedOut()) {
      this.clearSlots(host);
      this.flags |= FAILED;
      this.setState(0);
    } else this.setState(1);
  }

  /**
   * State 5 (FUN_8003AF24): one file a frame. Its slot shows the title (upper case; "Damaged slot" when the title frame
   * is not one) and the icon; g[82 + slot] = 1 | icon frames << 1 | 8 for the game's own save with its summary word
   * << 5 (0x10 if that cannot be read) | 0x20000 when damaged. A file of n blocks fills n slots ("PART 2 OF n", ...).
   */
  private readFile(host: CardHost): void {
    if (this.dirIndex >= this.dir.length) {
      this.flags &= ~FAILED;
      this.setState(0);
      return;
    }
    const name = this.dir[this.dirIndex];
    const data = this.card.read(name);
    if (!data) {
      if (this.timedOut()) {
        this.slotCount = 0;
        this.flags |= FAILED | NO_CARD;
        this.setState(0);
      }
      return;
    }
    const i = this.slotCount;
    const icon = data[2];
    const damaged = icon - 0x11 > 2 || icon < 0x11;
    const frames = damaged ? 1 : icon - 0x10;
    let crash = name.startsWith(PREFIX);
    const blocks = damaged ? 1 : Math.max(1, data[3]);
    const title = (damaged ? "Damaged slot" : titleText(data.subarray(4, 4 + 64))).toUpperCase();
    for (let k = 0; k < blocks; k++) if (i + k < 15) host.setText(i + k, k === 0 ? title : `PART ${k + 1} OF ${blocks}`);
    if (!damaged) {
      for (let k = 0; k < blocks; k++) {
        for (let f = 0; f < 3; f++) {
          const at = (1 + (f < frames ? f : 0)) * FRAME;
          if (i + k < 15) host.putImage((i + k) * 3 + f, f === 0 ? data.subarray(0x60, 0x80) : null, data.subarray(at, at + FRAME));
        }
      }
    }
    let desc = frames << 1;
    if (crash && !damaged) {
      const at = (1 + frames) * FRAME;
      if (data.length >= at + 4) desc |= 8 | (((data[at] | (data[at + 1] << 8) | (data[at + 2] << 16) | (data[at + 3] << 24)) >>> 0) << 5);
      else {
        crash = false;
        desc |= 0x10;
      }
    }
    if (damaged) desc |= 0x20000;
    desc |= 1;
    for (let k = 0; k < blocks && i + k < 15; k++) {
      this.slots[i + k] = { crash, frames, file: this.dirIndex };
      host.setGlobal(82 + i + k, desc);
    }
    this.dirIndex++;
    this.slotCount += blocks;
  }

  /** The slot `target` points at, or null when it is past the last file. */
  private targetSlot(): Slot | null {
    return this.slotCount > 0 && this.target < this.slotCount ? this.slots[this.target] ?? null : null;
  }

  /**
   * State 2 (memcard_load 8003C038): the first of the five record copies with a good checksum becomes the game's
   * progress (progress_reset(1), then progress, lives, options and the collected gems and keys).
   */
  private load(host: CardHost): void {
    const slot = this.targetSlot();
    if (!slot || !slot.crash) {
      this.flags |= FAILED;
      this.setState(0);
      return;
    }
    const data = this.card.read(this.dir[slot.file]);
    if (!data) {
      if (this.timedOut()) {
        this.flags |= FAILED;
        this.setState(0);
      }
      return;
    }
    for (let copy = 0; copy < 5; copy++) {
      const w = words(data.subarray((4 + copy) * FRAME, (5 + copy) * FRAME));
      const stored = w[31];
      w[31] = 0;
      if (recordChecksum(w) !== stored) continue;
      host.progressReset();
      const g = (n: number, v: number) => host.setGlobal(n, v);
      g(46, w[1]); g(31, w[2]); g(32, w[3]); g(33, w[4]); g(34, w[5]); g(35, w[6]); g(63, w[7]); g(72, w[8]);
      g(47, w[1]); g(20, w[1]);
      this.setState(0);
      return;
    }
    if (this.timedOut()) {
      this.setState(0);
      this.flags |= FAILED;
    }
  }

  /** State 3 (FormatDevice). */
  private formatCard(): void {
    if (this.present) {
      this.card.format();
      this.flags = (this.flags & ~FAILED) | NO_CARD;
      this.setState(0);
    } else if (this.timedOut()) {
      this.flags |= FAILED;
      this.setState(0);
    }
  }

  /**
   * States 6-8 (memcard_save 8003B8B8). 6: a new random number for the name; a slot holding another game's file has it
   * deleted. 7: a new file (one block) unless the slot holds the game's own save, which is written over. 8: the title
   * frame ("Crash (NN%)" in Shift-JIS, the icon from frames 45-46 of g[81]), the icon frames and five copies of the
   * record; then the directory is read again and the file is remembered.
   */
  private save(host: CardHost): void {
    const slot = this.targetSlot();
    if (this.state === 6) {
      this.saveNumber = this.random(999999);
      this.created = false;
      if (slot && !slot.crash) {
        if (this.card.remove(this.dir[slot.file])) this.setState(7);
        else this.saveFailed();
        return;
      }
      this.setState(7);
    }
    let name: string;
    if (slot && slot.crash) name = this.dir[slot.file];
    else {
      // the number after the prefix: one more than the last of the game's files in the directory
      const last = this.dir.length ? this.dir[this.dir.length - 1] : "";
      const n = last.startsWith(PREFIX) ? (last.charCodeAt(12) - 0x30) * 10 + last.charCodeAt(13) - 0x2f : 0;
      name = `${PREFIX}${String(Math.min(n, 99)).padStart(2, "0")}${String(this.saveNumber).padStart(6, "0")}`;
    }
    if (this.state === 7) {
      if (!slot || !slot.crash) {
        if (this.card.create(name, 1)) {
          this.created = true;
          this.setState(8);
        } else this.saveFailed(name);
        return;
      }
      this.setState(8);
    }
    const out = new Uint8Array(9 * FRAME);
    out.set([0x53, 0x43, 0x13, 1]);
    out.set(shiftJis(`Crash (${host.global(58) | 0}%)`, 32), 4);
    const a = host.getImage(45), b = host.getImage(45), c = host.getImage(46);
    out.set(a.palette.subarray(0, 32), 0x60);
    out.set(a.pixels.subarray(0, FRAME), FRAME);
    out.set(b.pixels.subarray(0, FRAME), 2 * FRAME);
    out.set(c.pixels.subarray(0, FRAME), 3 * FRAME);
    const w = new Array<number>(32).fill(0);
    const g = (n: number) => host.global(n) >>> 0;
    w[0] = (g(97) << 5) | g(46) | (g(98) << 10);
    [w[1], w[2], w[3], w[4], w[5], w[6], w[7], w[8]] = [g(46), g(31), g(32), g(33), g(34), g(35), g(63), g(72)];
    w[31] = recordChecksum(w);
    const record = bytes(w);
    for (let copy = 0; copy < 5; copy++) out.set(record, (4 + copy) * FRAME);
    if (!this.card.write(name, out)) {
      this.saveFailed(name);
      return;
    }
    this.flags &= ~FAILED;
    this.setState(0);
    if (!(this.flags & (BUSY | NO_CARD | UNFORMATTED))) {
      this.setState(1);
      this.timer(0x40);
      this.dirRetries = 0;
    }
    this.file = name;
    this.flags &= ~NEW_CARD;
  }

  /** FUN_8003AE08: a failed step is tried again until the tries run out; a file made for it is deleted. */
  private saveFailed(name?: string): void {
    if (this.timedOut()) {
      this.flags |= FAILED;
      this.setState(0);
    }
    if (this.created && name) {
      this.card.remove(name);
      this.created = false;
    }
  }

  private random(n: number): number {
    this.seed = (this.seed * 1103515245 + 12345) >>> 0;
    return (this.seed >>> 8) % n;
  }
}

function words(b: Uint8Array): number[] {
  return Array.from({ length: 32 }, (_, i) => (b[4 * i] | (b[4 * i + 1] << 8) | (b[4 * i + 2] << 16) | (b[4 * i + 3] << 24)) >>> 0);
}

function bytes(w: number[]): Uint8Array {
  const out = new Uint8Array(128);
  w.forEach((v, i) => {
    for (let k = 0; k < 4; k++) out[4 * i + k] = (v >>> (8 * k)) & 255;
  });
  return out;
}

/** save_checksum (8003BFFC) over the record with word 31 = 0: s = rotl32(s + byte, 3), from 0x12345678. */
export function recordChecksum(w: number[]): number {
  let s = 0x12345678;
  for (const b of bytes(w)) {
    const t = (s + b) >>> 0;
    s = ((t << 3) | (t >>> 29)) >>> 0;
  }
  return s;
}

/** The executable's ASCII <-> Shift-JIS (0x81xx) punctuation pairs (80053890). */
const PUNCTUATION: [number, number][] = [
  [0x20, 0x40], [0x21, 0x49], [0x22, 0x68], [0x23, 0x94], [0x24, 0x90], [0x25, 0x93], [0x26, 0x95], [0x27, 0x66],
  [0x28, 0x69], [0x29, 0x6a], [0x2a, 0x96], [0x2b, 0x7b], [0x2c, 0x43], [0x2d, 0x7c], [0x2e, 0x44], [0x2f, 0x5e],
  [0x3a, 0x46], [0x3b, 0x47], [0x3c, 0x71], [0x3d, 0x81], [0x3e, 0x72], [0x3f, 0x48], [0x40, 0x97], [0x5b, 0x6d],
  [0x5c, 0x8f], [0x5d, 0x6e], [0x5e, 0x4f], [0x5f, 0x51], [0x60, 0x65], [0x7b, 0x6f], [0x7c, 0x62], [0x7d, 0x70],
  [0x7e, 0x50], [0x2c, 0x41], [0x2d, 0x5b], [0x00, 0x40],
];

/** FUN_8003B74C: `n` full-width characters, big-endian; 0 ends the text and full-width spaces fill the rest. */
export function shiftJis(text: string, n: number): Uint8Array {
  const out = new Uint8Array(2 * n);
  let ended = false;
  for (let i = 0; i < n; i++) {
    const c = i < text.length ? text.charCodeAt(i) & 0xff : 0;
    let code = 0x8140;
    if (ended) code = 0x8140;
    else if (c >= 0x61 && c <= 0x7a) code = c + 0x8220;
    else if ((c >= 0x41 && c <= 0x5a) || (c >= 0x30 && c <= 0x39)) code = c + 0x821f;
    else {
      const pair = PUNCTUATION.find(([a]) => a === c);
      if (pair) code = 0x8100 | pair[1];
      if (c === 0) {
        ended = true;
        code = 0;
      }
    }
    out[2 * i] = code >> 8;
    out[2 * i + 1] = code & 0xff;
  }
  return out;
}

/** FUN_8003B5E0 (when the title starts with a byte >= 0x80) or the plain ASCII title, up to 31 characters. */
export function titleText(b: Uint8Array): string {
  let s = "";
  if (b[0] < 0x80) {
    for (let k = 0; k < 31 && b[k]; k++) s += String.fromCharCode(b[k]);
    return s;
  }
  for (let k = 0; k + 1 < b.length && s.length < 32; ) {
    const hi = b[k], lo = b[k + 1];
    let c: number;
    if (hi < 0x81) {
      c = hi === 0xa0 ? 0x20 : hi;
      k += 1;
    } else if (hi === 0x81) {
      c = PUNCTUATION.find(([a, p]) => p === lo && a !== 0)?.[0] ?? 0x2e;
      if (lo === 0x40) c = 0x20;
      k += 2;
    } else if (hi === 0x82) {
      c = lo - 0x60 < 0x1a && lo >= 0x60 ? lo - 0x1f : lo - 0x4f < 10 && lo >= 0x4f ? lo - 0x1f : lo - 0x81 < 0x1a && lo >= 0x81 ? lo - 0x20 : 0x3f;
      k += 2;
    } else {
      c = 0x3f;
      k += 2;
    }
    if (!c) break;
    s += String.fromCharCode(c < 0x20 || c > 0x7e ? 0x20 : c);
  }
  return s.slice(0, 31);
}
