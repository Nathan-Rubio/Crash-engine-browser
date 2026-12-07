// The audio side of the engine: the SPU and the music sequencer, driven by messages. It runs in an AudioWorklet in the
// browser (worklet.ts) and directly in the tests.

import { parseSep, parseVab, Sequencer } from "./music.ts";
import { REVERB_PRESETS, Spu, SPU_RATE, VOICES } from "./spu.ts";

/** Messages from the game to the audio side. */
export type AudioMessage =
  /** Sample data of a sound effect (an ADIO entry), by EID. */
  | { t: "sample"; eid: number; data: Uint8Array }
  /** Forgets the samples and stops everything (a new level). */
  | { t: "reset" }
  /** Loads level music: VAB header, VAB body, SEP; it plays on voices [0, voices). */
  | { t: "music"; vh: Uint8Array; body: Uint8Array; sep: Uint8Array; voices: number }
  | { t: "unmusic" }
  | { t: "seq"; op: "play" | "pause" | "replay" | "stop"; seq: number; loops?: number }
  | { t: "seqVolume"; seq: number; left: number; right: number }
  /** The SPU's main volume (SsSetMVol), 0 - 127: the music and the sound effects. */
  | { t: "master"; volume: number }
  /** Starts a sound effect; `tag` comes back in an "ended" message when it stops by itself (or is released). */
  | { t: "keyOn"; voice: number; eid: number; pitch: number; left: number; right: number; reverb: boolean; tag: number }
  /** The reverb: a preset of REVERB_PRESETS and its depth, or off. */
  | { t: "reverb"; preset: string | null; depth: number }
  | { t: "set"; voice: number; left?: number; right?: number; pitch?: number }
  | { t: "keyOff"; voice: number };

/** Message from the audio side: the tags of sound effects that have gone quiet. */
export interface AudioStatus {
  t: "ended";
  tags: number[];
}

/** ADSR of a sound effect voice: instant attack, full sustain, instant release (sound_play's SpuSetVoiceAttr). */
const SFX_ADSR1 = 0x000f;
const SFX_ADSR2 = 0x0000;

export class AudioHost {
  readonly spu = new Spu();
  private samples = new Map<number, Uint8Array>();
  private music: Sequencer | null = null;
  /** Tag of the sound effect on each voice, 0 when none or already reported. */
  private tags = new Array<number>(VOICES).fill(0);

  /** Applies a message. */
  handle(m: AudioMessage): void {
    const spu = this.spu;
    switch (m.t) {
      case "sample":
        this.samples.set(m.eid, m.data);
        break;
      case "reset":
        this.samples.clear();
        this.music?.close();
        this.music = null;
        for (let v = 0; v < VOICES; v++) spu.keyOff(v);
        break;
      case "music": {
        this.music?.close();
        const out = {
          keyOn: spu.keyOn.bind(spu),
          keyOff: spu.keyOff.bind(spu),
          set: spu.set.bind(spu),
          playing: (v: number) => spu.voices[v].playing,
        };
        this.music = new Sequencer(parseVab(m.vh), m.body, parseSep(m.sep), out, m.voices, SPU_RATE);
        break;
      }
      case "unmusic":
        this.music?.close();
        this.music = null;
        break;
      case "seq":
        if (!this.music) break;
        if (m.op === "play") this.music.play(m.seq, m.loops ?? 0);
        else if (m.op === "pause") this.music.pause(m.seq);
        else if (m.op === "replay") this.music.replay(m.seq);
        else this.music.stop(m.seq);
        break;
      case "seqVolume":
        this.music?.setVolume(m.seq, m.left, m.right);
        break;
      case "master":
        spu.masterLeft = spu.masterRight = Math.round((m.volume * 0x3fff) / 127);
        break;
      case "keyOn": {
        const data = this.samples.get(m.eid);
        if (!data) {
          this.tags[m.voice] = m.tag; // reported as ended at once
          spu.keyOff(m.voice);
          break;
        }
        this.tags[m.voice] = m.tag;
        spu.keyOn(m.voice, {
          data, start: 0, pitch: m.pitch, left: m.left, right: m.right, adsr1: SFX_ADSR1, adsr2: SFX_ADSR2, reverb: m.reverb,
        });
        break;
      }
      case "reverb":
        spu.setReverb(m.preset ? (REVERB_PRESETS[m.preset] ?? null) : null, m.depth, m.depth);
        break;
      case "set":
        spu.set(m.voice, m);
        break;
      case "keyOff":
        spu.keyOff(m.voice);
        break;
    }
  }

  /** Renders `n` samples at 44100 Hz; returns a status message when sound effects went quiet. */
  render(left: Float32Array, right: Float32Array, n: number): AudioStatus | null {
    this.music?.advance(n);
    this.spu.render(left, right, n);
    let tags: number[] | null = null;
    this.tags.forEach((tag, v) => {
      if (!tag || this.spu.voices[v].playing) return;
      (tags ??= []).push(tag);
      this.tags[v] = 0;
    });
    return tags ? { t: "ended", tags } : null;
  }
}
