import { audio, clock, createVoice, noteFreq, VOICES, STEPS, NOTE_COUNT } from './audio.js';
import { BEDROCK_ID, SLICES, COLORS } from './sim.js';

const Tone = window.Tone;

export const MAX_LAYERS = 8;
const MAX_NOTES = 14;

function emptyPattern() {
  return Array.from({ length: STEPS }, () => []);
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function buildTune(id, c, rhythm, sim) {
  const pattern = emptyPattern();
  const minCols = sim.W / SLICES * 0.25;
  const tops = new Float32Array(SLICES).fill(-1);
  const thick = new Float32Array(SLICES);
  let sum = 0;
  let n = 0;
  let maxThick = 1;
  for (let s = 0; s < SLICES; s++) {
    const k = id * SLICES + s;
    if (c.sliceCols[k] < minCols) continue;
    tops[s] = c.sliceTop[k] / c.sliceCols[k];
    thick[s] = c.sliceCells[k] / c.sliceCols[k];
    maxThick = Math.max(maxThick, thick[s]);
    sum += tops[s];
    n++;
  }
  if (!n) return pattern;
  const mean = sum / n;
  const base = clamp(Math.floor((1 - mean / sim.H) * NOTE_COUNT), 0, NOTE_COUNT - 1);
  const notes = [];
  let prev = null;
  for (let s = 0; s < SLICES; s++) {
    if (tops[s] < 0) {
      prev = null;
      continue;
    }
    const idx = clamp(base + clamp(Math.round((mean - tops[s]) / 2), -5, 5), 0, NOTE_COUNT - 1);
    const hits = rhythm.get(s) || 0;
    let weight = hits ? 2 + Math.min(3, hits) : 0;
    if (prev === null) weight += 3;
    else if (idx !== prev) weight += 1.5 + Math.abs(idx - prev) * 0.5;
    if (s % 4 === 0) weight += 0.6;
    prev = idx;
    if (!weight) continue;
    const k = (id * SLICES + s) * COLORS;
    let voice = 0;
    for (let v = 1; v < COLORS; v++) {
      if (c.sliceColors[k + v] > c.sliceColors[k + voice]) voice = v;
    }
    if (VOICES[voice].drum) {
      if (s % 2 && !hits) continue;
      if (s % 4 === 0) weight += 2;
    }
    notes.push({ s, weight, idx, voice, vel: 0.35 + 0.4 * thick[s] / maxThick });
  }
  notes.sort((p, q) => q.weight - p.weight);
  for (const note of notes.slice(0, MAX_NOTES)) {
    pattern[note.s].push({ idx: note.idx, voice: note.voice, vel: note.vel });
  }
  return pattern;
}

function dominant(census, id) {
  let best = 0;
  for (let c = 1; c < COLORS; c++) {
    if (census.colors[id * COLORS + c] > census.colors[id * COLORS + best]) best = c;
  }
  return best;
}

export class Layers {
  constructor(sim) {
    this.sim = sim;
    this.list = [];
    this.byId = new Map();
    this.pending = new Map();
    this.snapshot = null;
    this.bedrock = 0;
    this.droneMuted = false;
    this.sets = 0;
    this.solo = null;
    this.nextId = 1;
    this.started = false;
    this.onChange = () => {};
    this.record = this.record.bind(this);
  }

  start() {
    if (this.started) return;
    this.started = true;
    Tone.Transport.scheduleRepeat(time => this.tick(time), '16n');
  }

  record(tag) {
    const key = this.byId.has(tag) ? tag : 0;
    let rhythm = this.pending.get(key);
    if (!rhythm) this.pending.set(key, rhythm = new Map());
    const step = audio.currentStep();
    rhythm.set(step, (rhythm.get(step) || 0) + 1);
  }

  tick(time) {
    const step = clock.step = (clock.step + 1) % STEPS;
    clock.time = time;
    for (const L of this.list) {
      if (L.molten) continue;
      const notes = L.pattern[step];
      if (!notes.length) continue;
      for (const n of notes) {
        let synth = L.synths[n.voice];
        if (!synth) synth = L.synths[n.voice] = createVoice(n.voice).connect(VOICES[n.voice].drum ? L.dry : L.filter);
        synth.triggerAttackRelease(noteFreq(n.voice, n.idx, L.octave), VOICES[n.voice].dur, time, n.vel);
      }
      const strength = this._audible(L) ? 1 : 0.25;
      Tone.Draw.schedule(() => {
        L.pulse = strength;
      }, time);
    }
  }

  update(now) {
    const melted = this.sim.takeMelted();
    if (melted.length) {
      let changed = false;
      for (const id of melted) {
        const L = this.byId.get(id);
        if (L && !L.molten) {
          L.molten = true;
          changed = true;
        }
      }
      if (changed) {
        this._mix();
        this.onChange();
      }
    }
    const pulse = this.sim.pulse;
    for (const L of this.list) {
      L.pulse *= 0.9;
      pulse[L.id] = L.molten ? 0 : L.pulse + (this.solo === L.id ? 0.3 : 0);
    }
    pulse[BEDROCK_ID] = this.bedrock && audio.playing && !this.droneMuted ? 0.5 + 0.5 * Math.sin(now / 900) : 0;
  }

  validTags() {
    const valid = new Uint8Array(256);
    for (const L of this.list) valid[L.id] = 1;
    return valid;
  }

  beginSet() {
    this.snapshot = this.pending;
    this.pending = new Map();
    let id = this.nextId;
    while (this.byId.has(id)) id = id % 250 + 1;
    return id;
  }

  finishSet(id) {
    let c = this.sim.census();
    const snap = this.snapshot || new Map();
    this.snapshot = null;
    for (const L of [...this.list]) {
      if (!c.stone[L.id]) {
        this._remove(L);
      } else if (L.molten) {
        L.molten = false;
        const rhythm = snap.get(L.id);
        if (rhythm && rhythm.size) L.rhythm = rhythm;
      }
    }
    if (c.stone[id]) {
      this.nextId = id % 250 + 1;
      this._add(id, snap.get(0) || new Map());
      if (this.list.length > MAX_LAYERS) {
        const oldest = this.list[0];
        this.sim.compress(oldest.id);
        this._remove(oldest);
        this.bedrock++;
        audio.thump();
        audio.setDrone(!this.droneMuted);
        c = this.sim.census();
      }
    }
    this._retune(c);
    this._refresh();
  }

  prune() {
    const c = this.sim.census();
    for (const L of [...this.list]) {
      if (!c.stone[L.id] && !c.liquid[L.id]) this._remove(L);
    }
    if (this.bedrock && !c.bedrock) {
      this.bedrock = 0;
      audio.setDrone(false);
    }
    this._retune(c);
    this._refresh();
  }

  _retune(c) {
    for (const L of this.list) {
      if (L.molten) continue;
      L.color = dominant(c, L.id);
      L.pattern = buildTune(L.id, c, L.rhythm, this.sim);
    }
  }

  setSolo(id) {
    this.solo = id === BEDROCK_ID ? null : id;
    this._mix();
  }

  toggleMute(id) {
    if (id === BEDROCK_ID) {
      this.droneMuted = !this.droneMuted;
      audio.setDrone(this.bedrock > 0 && !this.droneMuted);
      this.onChange();
      return;
    }
    const L = this.byId.get(id);
    if (!L) return;
    L.muted = !L.muted;
    this._mix();
    this.onChange();
  }

  clear() {
    for (const L of [...this.list]) this._remove(L);
    this.pending = new Map();
    this.snapshot = null;
    this.bedrock = 0;
    this.solo = null;
    audio.setDrone(false);
    this._refresh();
  }

  _add(id, rhythm) {
    const gain = new Tone.Gain(0).connect(audio.master);
    const filter = new Tone.Filter(9000, 'lowpass').connect(gain);
    const dry = new Tone.Gain(0).connect(audio.dry);
    const L = {
      id,
      rhythm,
      color: 0,
      pattern: emptyPattern(),
      gain,
      dry,
      filter,
      synths: {},
      molten: false,
      muted: false,
      depth: 0,
      octave: 0,
      pulse: 0
    };
    this.list.push(L);
    this.sets++;
    this.byId.set(id, L);
  }

  _remove(L) {
    this.list.splice(this.list.indexOf(L), 1);
    this.byId.delete(L.id);
    this.sim.pulse[L.id] = 0;
    if (this.solo === L.id) this.solo = null;
    L.pattern = emptyPattern();
    L.gain.gain.rampTo(0, 0.4);
    L.dry.gain.rampTo(0, 0.4);
    setTimeout(() => {
      for (const s of Object.values(L.synths)) s.dispose();
      L.filter.dispose();
      L.gain.dispose();
      L.dry.dispose();
    }, 2500);
  }

  _audible(L) {
    if (L.molten) return false;
    return this.solo === null ? !L.muted : this.solo === L.id;
  }

  _mix() {
    for (const L of this.list) {
      const level = this._audible(L) ? Tone.dbToGain(-4 - 3 * L.depth) : 0;
      L.gain.gain.rampTo(level, 0.15);
      L.dry.gain.rampTo(level, 0.15);
    }
  }

  _refresh() {
    const n = this.list.length;
    this.list.forEach((L, i) => {
      L.depth = n - 1 - i;
      L.octave = L.depth >= 3 ? -1 : 0;
      L.filter.frequency.rampTo(9000 * Math.pow(0.66, L.depth), 0.6);
    });
    this._mix();
    this.onChange();
  }
}
