import { Sim, CELL, TOOL_FIRE, TOOL_ERASE } from './sim.js';
import { audio } from './audio.js';
import { Layers } from './layers.js';
import { UI, download } from './ui.js';

const SET_DELAY = 1500;
const FORCE_SET = 6000;
const RECORD_MS = 30000;
const FRAME = 1000 / 60;

const canvas = document.getElementById('stage');
const sim = new Sim(canvas);
const layers = new Layers(sim);

const state = {
  started: false,
  tool: 0,
  brush: 3,
  down: false,
  inside: false,
  x: 0,
  y: 0,
  lx: 0,
  ly: 0,
  lastInput: performance.now(),
  flow: 0,
  progress: 0,
  guide: -1,
  guideSets: 0,
  guideErased: 0,
  rec: null,
  recStart: 0
};

const ui = new UI({
  onBegin: begin,
  onTool: setTool,
  onAction: action,
  onCoachEnd: () => setGuide(-1),
  onSolo: id => layers.setSolo(id),
  onMute: id => layers.toggleMute(id)
});

layers.onChange = () => {
  ui.renderLayers(layers.list, layers.bedrock, layers.droneMuted);
};
ui.setTool(state.tool);

async function begin() {
  await audio.init();
  layers.start();
  state.started = true;
  setGuide(0);
  state.lastInput = performance.now();
}

function setTool(tool) {
  state.tool = tool;
  ui.setTool(tool);
  touch();
  if (state.guide === 0 && tool < TOOL_FIRE) setGuide(1);
}

function setGuide(step) {
  state.guide = step;
  state.guideSets = layers.sets;
  state.guideErased = sim.erased;
  ui.setCoach(step < 0 ? null : step);
}

function setBrush(size) {
  state.brush = Math.max(1, Math.min(12, size));
  touch();
}

function touch() {
  state.lastInput = performance.now();
}

function action(name) {
  if (name === 'play') {
    audio.setPlaying(!audio.playing);
    ui.setPlaying(audio.playing);
  } else if (name === 'clear') {
    sim.clear();
    layers.clear();
  } else if (name === 'guide') {
    setGuide(0);
  } else if (name === 'record') {
    toggleRecord();
  } else if (name === 'save') {
    sim.render();
    canvas.toBlob(blob => download(blob, `strata-${stamp()}.png`), 'image/png');
  }
}

function stamp() {
  return new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
}

function toggleRecord() {
  if (!audio.ready) return;
  if (state.rec) {
    state.rec.stop();
    return;
  }
  state.rec = audio.record(RECORD_MS);
  state.recStart = performance.now();
  state.rec.done.then(({ blob, ext }) => {
    state.rec = null;
    ui.setRecording(null);
    download(blob, `strata-${stamp()}.${ext}`);
  });
}

let origin = canvas.getBoundingClientRect();

function cx(v) {
  return Math.floor((v - origin.left) / CELL);
}

function cy(v) {
  return Math.floor((v - origin.top) / CELL);
}

canvas.addEventListener('pointerdown', e => {
  if (!state.started || e.button > 0) return;
  canvas.setPointerCapture(e.pointerId);
  state.down = true;
  state.inside = true;
  state.x = state.lx = e.clientX;
  state.y = state.ly = e.clientY;
  touch();
});

canvas.addEventListener('pointermove', e => {
  state.inside = true;
  state.x = e.clientX;
  state.y = e.clientY;
  touch();
});

function release() {
  if (!state.down) return;
  state.down = false;
  touch();
  layers.prune();
}

canvas.addEventListener('pointerup', release);
canvas.addEventListener('pointercancel', release);
canvas.addEventListener('pointerleave', () => {
  if (!state.down) state.inside = false;
});

window.addEventListener('wheel', e => {
  e.preventDefault();
  setBrush(state.brush + (e.deltaY < 0 ? 1 : -1));
}, { passive: false });

window.addEventListener('keydown', e => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const k = e.key.toLowerCase();
  if (k === '[') setBrush(state.brush - 1);
  else if (k === ']') setBrush(state.brush + 1);
  else if (k >= '1' && k <= '5') setTool(Number(k) - 1);
  else if (k === 'f') setTool(TOOL_FIRE);
  else if (k === 'e') setTool(TOOL_ERASE);
  else if (k === ' ' && state.started) {
    e.preventDefault();
    action('play');
  }
});

window.addEventListener('resize', () => {
  sim.resize();
  origin = canvas.getBoundingClientRect();
});
window.addEventListener('contextmenu', e => e.preventDefault());

function tick(now) {
  if (state.down) {
    sim.stroke(cx(state.lx), cy(state.ly), cx(state.x), cy(state.y), state.brush, state.tool);
    state.lx = state.x;
    state.ly = state.y;
    state.lastInput = now;
  }
  sim.step();
  audio.flow(sim, layers.record);
  state.flow = state.flow * 0.85 + sim.moved * 0.15;
  layers.update(now);

  if (sim.setDone) {
    const id = sim.setDone;
    sim.setDone = 0;
    layers.finishSet(id);
  }

  if (state.guide === 1 && sim.liquid > 120) setGuide(2);
  else if ((state.guide === 2 || state.guide === 3) && layers.sets > state.guideSets) setGuide(state.guide + 1);
  else if (state.guide === 4 && layers.list.some(L => L.molten)) setGuide(5);
  else if (state.guide === 5 && sim.erased > state.guideErased) setGuide(6);

  state.progress = 0;
  if (state.started && !sim.wave && sim.liquid > 0 && !state.down) {
    const idle = now - state.lastInput;
    state.progress = Math.min(1, idle / SET_DELAY);
    const settled = state.flow <= Math.max(1.5, sim.liquid * 0.03);
    if (idle >= SET_DELAY && (settled || idle >= FORCE_SET)) {
      sim.beginSet(layers.beginSet(), cx(state.x), layers.validTags());
      audio.settle();
      state.progress = 0;
    }
  }
}

let last = performance.now();
let acc = 0;

function frame(now) {
  acc = Math.min(acc + now - last, FRAME * 2.5);
  last = now;
  while (acc >= FRAME * 0.9) {
    acc -= FRAME;
    tick(now);
  }
  sim.render(audio.playhead());
  ui.pulseLayers(layers.list);
  ui.ring(state.x, state.y, Math.max(6, state.brush * CELL + 3), state.progress, state.started && state.inside);
  if (state.rec) ui.setRecording(Math.max(0, Math.ceil((RECORD_MS - (now - state.recStart)) / 1000)));
  requestAnimationFrame(frame);
}

requestAnimationFrame(frame);
