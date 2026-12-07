// The AudioWorklet that runs the SPU and the music sequencer (host.ts). The game sends lists of messages; the
// worklet answers with the sound effects that went quiet. The context runs at the SPU's 44100 Hz.
import { AudioHost, type AudioMessage } from "./host.ts";

// the AudioWorkletGlobalScope's names (not in the DOM types)
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: new () => AudioWorkletProcessor): void;

class SpuProcessor extends AudioWorkletProcessor {
  private host = new AudioHost();

  constructor() {
    super();
    this.port.onmessage = (e: MessageEvent<AudioMessage[]>) => {
      for (const m of e.data) this.host.handle(m);
    };
  }

  process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const out = outputs[0];
    const left = out[0];
    const right = out[1] ?? new Float32Array(left.length);
    const status = this.host.render(left, right, left.length);
    if (status) this.port.postMessage(status);
    return true;
  }
}

registerProcessor("spu", SpuProcessor);
