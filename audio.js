import { LIQUID } from './sim.js';

const Tone = window.Tone;

export const BPM = 84;
export const STEPS = 32;
export const NOTE_COUNT = 16;
export const SIXTEENTH = 60 / BPM / 4;
export const clock = {
  step: 0,
  time: 0
};

const DEGREES = [0, 3, 5, 7, 10];
const MAX_LIVE = 20;

export const VOICES = [
  {
    name: 'pluck',
    synth: 'Synth',
    dur: 0.16,
    tail: 0.25,
    vol: -11,
    opts: {
      oscillator: { type: 'sawtooth6' },
      envelope: { attack: 0.003, decay: 0.28, sustain: 0, release: 0.25 }
    }
  },
  {
    name: 'bell',
    synth: 'FMSynth',
    dur: 0.5,
    tail: 1.2,
    vol: -13,
    opts: {
      harmonicity: 3.01,
      modulationIndex: 9,
      oscillator: { type: 'sine' },
      envelope: { attack: 0.002, decay: 1.4, sustain: 0, release: 1.2 },
      modulation: { type: 'sine' },
      modulationEnvelope: { attack: 0.002, decay: 0.45, sustain: 0, release: 0.4 }
    }
  },
  {
    name: 'pad',
    synth: 'Synth',
    dur: 0.7,
    tail: 1.6,
    vol: -19,
    opts: {
      oscillator: { type: 'fatsawtooth', count: 3, spread: 24 },
      envelope: { attack: 0.3, decay: 0.5, sustain: 0.6, release: 1.6 }
    }
  },
  {
    name: 'marimba',
    synth: 'Synth',
    dur: 0.2,
    tail: 0.35,
    vol: -7,
    opts: {
      oscillator: { type: 'custom', partials: [1, 0, 0, 0.35, 0, 0, 0, 0, 0, 0.08] },
      envelope: { attack: 0.002, decay: 0.4, sustain: 0, release: 0.35 }
    }
  },
  {
    name: 'kick',
    synth: 'MembraneSynth',
    drum: true,
    gap: 0.17,
    dur: 0.2,
    tail: 0.3,
    vol: -3,
    opts: {
      pitchDecay: 0.05,
      octaves: 5,
      oscillator: { type: 'sine' },
      envelope: { attack: 0.001, decay: 0.36, sustain: 0, release: 0.3 }
    }
  }
];

export function freq(idx, octave = 0) {
  const midi = 48 + 12 * Math.floor(idx / 5) + DEGREES[idx % 5] + 12 * octave;
  return 440 * Math.pow(2, (midi - 69) / 12);
}

export function noteFreq(voice, idx, octave = 0) {
  return VOICES[voice].drum ? freq(2 + (idx >> 2), -2) : freq(idx, octave);
}

export function createVoice(v, poly = 16) {
  const spec = VOICES[v];
  const synth = new Tone.PolySynth(Tone[spec.synth], spec.opts);
  synth.maxPolyphony = poly;
  synth.volume.value = spec.vol;
  return synth;
}

let master;
let limiter;
let dry;
let live;
let settleSynth;
let droneGain;
let colCool = new Float64Array(0);
let lastNote = 0;
const voiceCool = new Float64Array(VOICES.length);
const pitchCool = new Float64Array(VOICES.length * NOTE_COUNT);
const ending = [];

export const audio = {
  ready: false,
  playing: true,
  droneOn: false,

  get master() {
    return master;
  },

  get dry() {
    return dry;
  },

  async init() {
    await Tone.start();
    Tone.Transport.bpm.value = BPM;
    master = new Tone.Gain(0.85);
    const delay = new Tone.FeedbackDelay({ delayTime: '8n.', feedback: 0.26, wet: 0.15 });
    const reverb = new Tone.Reverb({ decay: 4.5, preDelay: 0.02, wet: 0.3 });
    limiter = new Tone.Limiter(-1.5);
    master.chain(delay, reverb, limiter, Tone.Destination);
    dry = new Tone.Gain(0.85).connect(limiter);

    live = VOICES.map((spec, v) => createVoice(v, MAX_LIVE + 4).connect(spec.drum ? dry : master));

    settleSynth = new Tone.MembraneSynth({
      pitchDecay: 0.14,
      octaves: 1.4,
      envelope: { attack: 0.02, decay: 1.5, sustain: 0, release: 1.5 }
    });
    settleSynth.volume.value = -9;
    settleSynth.connect(master);

    droneGain = new Tone.Gain(0).connect(master);
    const breath = new Tone.Gain(1).connect(droneGain);
    new Tone.LFO(0.09, 0.5, 1).connect(breath.gain).start();
    const droneFilter = new Tone.Filter(160, 'lowpass').connect(breath);
    new Tone.FatOscillator({ frequency: freq(0, -1), type: 'triangle', count: 2, spread: 8 })
      .connect(droneFilter)
      .start();

    Tone.Transport.start();
    this.ready = true;
  },

  flow(sim, onNote) {
    if (!this.ready || !sim.moved) return;
    const now = Tone.now();
    if (now - lastNote < 0.05) return;
    if (Math.random() > 0.15 + sim.moved / 30) return;
    let n = 0;
    for (const t of ending) if (t > now) ending[n++] = t;
    ending.length = n;
    if (colCool.length !== sim.W) colCool = new Float64Array(sim.W);
    const level = Math.min(1, Math.sqrt(sim.moved / 140));
    const budget = sim.moved > 40 ? 2 : 1;
    let played = 0;
    for (let k = 0; k < sim.sampleN && played < budget; k++) {
      if (ending.length >= MAX_LIVE) break;
      const j = sim.samples[k];
      if (sim.type[j] !== LIQUID) continue;
      const x = j % sim.W;
      const y = (j / sim.W) | 0;
      if (now - colCool[x] < 0.18) continue;
      const idx = Math.min(NOTE_COUNT - 1, Math.floor((1 - y / sim.H) * NOTE_COUNT));
      const v = sim.color[j];
      const pk = v * NOTE_COUNT + idx;
      if (now - pitchCool[pk] < 0.14) continue;
      const spec = VOICES[v];
      if (spec.gap && now - voiceCool[v] < spec.gap) continue;
      const vel = 0.18 + 0.6 * level * (0.7 + Math.random() * 0.3);
      live[v].triggerAttackRelease(noteFreq(v, idx), spec.dur, undefined, vel);
      ending.push(now + spec.dur + spec.tail);
      for (let d = -2; d <= 2; d++) {
        if (x + d >= 0 && x + d < sim.W) colCool[x + d] = now;
      }
      pitchCool[pk] = now;
      voiceCool[v] = now;
      lastNote = now;
      played++;
      onNote(sim.layer[j], idx, v, vel);
    }
  },

  currentStep() {
    const ahead = Math.round((Tone.now() - clock.time) / SIXTEENTH);
    return (((clock.step + ahead) % STEPS) + STEPS) % STEPS;
  },

  playhead() {
    if (!this.ready || !this.playing) return -1;
    const p = (clock.step + (Tone.immediate() - clock.time) / SIXTEENTH) / STEPS;
    return ((p % 1) + 1) % 1;
  },

  settle() {
    if (!this.ready) return;
    settleSynth.triggerAttackRelease('C2', 1.2, undefined, 0.55);
  },

  thump() {
    if (!this.ready) return;
    settleSynth.triggerAttackRelease('G1', 1.6, Tone.now() + 0.05, 0.7);
  },

  setDrone(on) {
    this.droneOn = on;
    this._applyDrone();
  },

  setPlaying(playing) {
    this.playing = playing;
    if (!this.ready) return;
    if (playing) Tone.Transport.start();
    else Tone.Transport.pause();
    this._applyDrone();
  },

  _applyDrone() {
    if (!this.ready) return;
    droneGain.gain.rampTo(this.droneOn && this.playing ? 0.14 : 0, 2.5);
  },

  record(ms) {
    const dest = Tone.getContext().createMediaStreamDestination();
    limiter.connect(dest);
    const mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].find(m => MediaRecorder.isTypeSupported(m));
    const rec = new MediaRecorder(dest.stream, mime ? { mimeType: mime } : undefined);
    const chunks = [];
    rec.ondataavailable = e => {
      if (e.data.size) chunks.push(e.data);
    };
    const done = new Promise(resolve => {
      rec.onstop = () => {
        limiter.disconnect(dest);
        const type = rec.mimeType || mime || 'audio/webm';
        resolve({
          blob: new Blob(chunks, { type }),
          ext: type.includes('mp4') ? 'm4a' : 'webm'
        });
      };
    });
    rec.start();
    const timer = setTimeout(() => rec.stop(), ms);
    return {
      done,
      stop() {
        clearTimeout(timer);
        if (rec.state !== 'inactive') rec.stop();
      }
    };
  }
};
