// Sound in the page: an AudioContext at 44100 Hz with the SPU worklet, started by the first click or key press (the
// browser allows sound only after one). The game's sound code (sound.ts) runs on this side and its messages go over
// in one batch per task.
import type { AudioMessage, AudioStatus } from "./host.ts";
import { Sound } from "./sound.ts";
import workletUrl from "./worklet.ts?worker&url";

/** Messages that only matter while sound is playing (dropped before the worklet runs). */
const LIVE = new Set<AudioMessage["t"]>(["keyOn", "set", "keyOff"]);

export class AudioOutput {
  readonly sound: Sound;
  private context: AudioContext | null = null;
  private node: AudioWorkletNode | null = null;
  private gain: GainNode | null = null;
  private queue: AudioMessage[] = [];
  private scheduled = false;
  private starting: Promise<void> | null = null;
  private muted = false;

  constructor() {
    this.sound = new Sound((m) => this.send(m));
    const begin = () => void this.start();
    for (const type of ["pointerdown", "keydown"]) window.addEventListener(type, begin, { capture: true });
  }

  /** Sound on or off. */
  set enabled(on: boolean) {
    this.muted = !on;
    if (this.gain) this.gain.gain.value = on ? 1 : 0;
  }

  /** Creates (or resumes) the audio context; call it from a user gesture. */
  start(): Promise<void> {
    if (this.context) {
      if (this.context.state === "suspended") void this.context.resume();
      return this.starting ?? Promise.resolve();
    }
    const context = new AudioContext({ sampleRate: 44100 });
    this.context = context;
    this.starting = (async () => {
      try {
        await context.audioWorklet.addModule(workletUrl);
        const node = new AudioWorkletNode(context, "spu", { numberOfInputs: 0, outputChannelCount: [2] });
        const gain = context.createGain();
        gain.gain.value = this.muted ? 0 : 1;
        node.connect(gain).connect(context.destination);
        node.port.onmessage = (e: MessageEvent<AudioStatus>) => this.sound.status(e.data);
        this.node = node;
        this.gain = gain;
        this.flush();
      } catch (err) {
        console.warn("no sound:", err);
      }
    })();
    return this.starting;
  }

  private send(m: AudioMessage): void {
    if (m.t === "reset") this.queue = this.queue.filter((q) => q.t === "reset");
    if (!this.node && LIVE.has(m.t)) {
      // nothing plays yet: the sound is over at once, so that the game's voices stay free
      if (m.t === "keyOn") this.sound.status({ t: "ended", tags: [m.tag] });
      return;
    }
    this.queue.push(m);
    if (!this.scheduled) {
      this.scheduled = true;
      queueMicrotask(() => this.flush());
    }
  }

  private flush(): void {
    this.scheduled = false;
    if (!this.node || !this.queue.length) return;
    this.node.port.postMessage(this.queue);
    this.queue = [];
  }
}
