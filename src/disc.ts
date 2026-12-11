// Reads the game's files straight out of a disc image: a raw CD image (.bin, 2352-byte sectors, Mode 1 or Mode 2 Form 1)
// or a plain ISO (2048-byte sectors). Only the ISO 9660 file system is read; nothing is written to the image.

/** A file on the disc. */
export interface DiscFile {
  /** Path from the root, without the ";1" version, e.g. "S0/S000000E.NSF". */
  path: string;
  name: string;
  lba: number;
  size: number;
}

const SECTOR = 2048;

export class Disc {
  private readonly image: Blob;
  /** Bytes per sector in the image (2352 raw, 2048 plain) and where the 2048 data bytes start in one. */
  private readonly stride: number;
  private readonly offset: number;

  private constructor(image: Blob, stride: number, offset: number) {
    this.image = image;
    this.stride = stride;
    this.offset = offset;
  }

  /** Opens an image, or throws if it is not a CD image with an ISO 9660 file system. */
  static async open(image: Blob): Promise<Disc> {
    const head = new Uint8Array(await image.slice(0, 16).arrayBuffer());
    const sync = head[0] === 0 && head.subarray(1, 11).every((b) => b === 0xff) && head[11] === 0;
    let disc: Disc;
    if (sync) {
      // the header's mode byte (sector 16 holds the volume descriptor): mode 1 data at 16, mode 2 form 1 at 24
      const mode = new Uint8Array(await image.slice(16 * 2352 + 15, 16 * 2352 + 16).arrayBuffer())[0];
      disc = new Disc(image, 2352, mode === 1 ? 16 : 24);
    } else {
      disc = new Disc(image, SECTOR, 0);
    }
    const pvd = await disc.sectors(16, 1);
    if (pvd[0] !== 1 || String.fromCharCode(...pvd.subarray(1, 6)) !== "CD001") {
      throw new Error("not a CD image with a readable file system (expected a .bin or .iso of the disc)");
    }
    return disc;
  }

  /** `count` sectors of data from `lba` on, back to back. */
  async sectors(lba: number, count: number): Promise<Uint8Array> {
    const raw = new Uint8Array(await this.image.slice(lba * this.stride, (lba + count) * this.stride).arrayBuffer());
    if (this.stride === SECTOR) return raw;
    const out = new Uint8Array(count * SECTOR);
    for (let i = 0; i < count && (i + 1) * this.stride <= raw.length; i++) {
      out.set(raw.subarray(i * this.stride + this.offset, i * this.stride + this.offset + SECTOR), i * SECTOR);
    }
    return out;
  }

  /** Every file on the disc (directories walked from the root). */
  async files(): Promise<DiscFile[]> {
    const pvd = await this.sectors(16, 1);
    const root = new DataView(pvd.buffer, 156, 34);
    const out: DiscFile[] = [];
    const walk = async (lba: number, size: number, prefix: string, depth: number) => {
      const data = await this.sectors(lba, Math.ceil(size / SECTOR));
      for (let at = 0; at < size; ) {
        const len = data[at];
        if (!len) {
          at = (Math.floor(at / SECTOR) + 1) * SECTOR; // records never cross a sector: the rest of this one is padding
          continue;
        }
        const dv = new DataView(data.buffer, at, len);
        const nameLen = data[at + 32];
        const raw = String.fromCharCode(...data.subarray(at + 33, at + 33 + nameLen));
        const extent = dv.getUint32(2, true), bytes = dv.getUint32(10, true), dir = (data[at + 25] & 2) !== 0;
        at += len;
        if (nameLen === 1 && (raw === "\0" || raw === "\x01")) continue; // "." and ".."
        const name = raw.replace(/;\d+$/, "").replace(/\.$/, "");
        if (dir) {
          if (depth < 8) await walk(extent, bytes, `${prefix}${name}/`, depth + 1);
        } else {
          out.push({ path: prefix + name, name, lba: extent, size: bytes });
        }
      }
    };
    await walk(root.getUint32(2, true), root.getUint32(10, true), "", 0);
    return out;
  }

  /** A file's bytes. */
  async read(file: DiscFile): Promise<Uint8Array> {
    return (await this.sectors(file.lba, Math.ceil(file.size / SECTOR))).subarray(0, file.size);
  }
}

/** The files the engine plays from: every level (S*.NSF / S*.NSD) and the game's program, for its tables. */
export function wantedFile(name: string): boolean {
  return /^S[0-9A-F]{7}\.NS[FD]$/i.test(name) || name.toUpperCase() === "SCUS_949.00";
}

/**
 * The North American disc's boot line in SYSTEM.CNF names SCUS_949.00; the engine reads that program's addresses, so
 * other versions (Europe SCES_003.44, Japan SCPS_100.31) would not work.
 */
export async function checkGame(disc: Disc, files: DiscFile[]): Promise<string | null> {
  const cnf = files.find((f) => f.path.toUpperCase() === "SYSTEM.CNF");
  const text = cnf ? new TextDecoder().decode(await disc.read(cnf)) : "";
  const boot = /BOOT\s*=\s*cdrom:\\?([^;\s]+)/i.exec(text)?.[1]?.toUpperCase();
  if (boot === "SCUS_949.00") return null;
  if (!boot) return "This disc image has no PlayStation boot file; it does not look like a PlayStation game.";
  return `This disc image boots ${boot}. Only the North American Crash Bandicoot (SCUS-94900) works.`;
}
