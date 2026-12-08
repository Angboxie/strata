import { PALETTE, TOOL_FIRE } from './sim.js';

const RING_HALF = 60;
const TOOL_COLORS = [
  ...PALETTE.map(c => `rgb(${c[0]}, ${c[1]}, ${c[2]})`),
  '#ff8a4a',
  '#d8d6e0'
];

const ICONS = {
  melt: ['...#...', '..##...', '..###..', '.##.##.', '.#...#.', '.##.##.', '..###..'],
  erase: ['.......', '..####.', '.#####.', '#####..', '####...', '.......', '#######'],
  pause: ['.......', '.##.##.', '.##.##.', '.##.##.', '.##.##.', '.##.##.', '.......'],
  play: ['.#.....', '.##....', '.###...', '.####..', '.###...', '.##....', '.#.....'],
  record: ['.......', '..###..', '.#####.', '.#####.', '.#####.', '..###..', '.......'],
  save: ['...#...', '...#...', '.#.#.#.', '..###..', '...#...', '.......', '#######'],
  clear: ['#.....#', '.#...#.', '..#.#..', '...#...', '..#.#..', '.#...#.', '#.....#'],
  guide: ['..###..', '.#...#.', '.....#.', '...##..', '...#...', '.......', '...#...']
};

const COACH = [
  'Click a colour under POUR. Each one is a different instrument.',
  'Drag inside the black box.',
  'Let go and keep still until the ring around your cursor fills.',
  'It set into stone and keeps looping. Pour again on top.',
  'Click MELT and drag over the stone. It turns back into liquid and stops looping until it sets again.',
  'Click ERASE and drag over anything to delete it.',
  'The blocks on the right are your layers. Hover to hear one alone, click to mute it.'
];

const PX = 4;

function pixelIcon(name) {
  let rects = '';
  ICONS[name].forEach((row, y) => {
    for (let x = 0; x < row.length; x++) {
      if (row[x] === '#') rects += `<rect x="${x}" y="${y}" width="1" height="1"/>`;
    }
  });
  return `<svg class="pix" viewBox="0 0 7 7" aria-hidden="true">${rects}</svg>`;
}

function wobble(x) {
  return Math.round(Math.sin(x * 0.09) * 1.6 + Math.sin(x * 0.031 + 2) * 2.2);
}

const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map(v => (v + 0.5) / 16);
const LOOP_MS = 60000 / 84 * 8;
const TITLE_BANDS = [[0, 1], [0, 1], [1, 0.9], [1, 0.75], [2, 0.85], [3, 0.9], [3, 0.7], [4, 0.8]];
const SEQ = [
  'x..x..x...x..x..x..x..x...x.x',
  '....x.......x.......x.....x',
  'x...............x',
  '..x.x..x..x.x..x..x.x..x..x.xx',
  'x.......x.....x.x.......x...x'
].map(row => row.padEnd(32, '.'));

function dither(x, y, density) {
  return density > BAYER[(y & 3) * 4 + (x & 3)];
}

function pack(r, g, b) {
  return (255 << 24) | (b << 16) | (g << 8) | r;
}

function buildTitle(canvas) {
  const w = 290;
  const h = 76;
  canvas.width = w;
  canvas.height = h;
  const mask = document.createElement('canvas');
  mask.width = w;
  mask.height = h;
  const m = mask.getContext('2d', { willReadFrequently: true });
  m.font = '100px Impact, Haettenschweiler, "Arial Narrow Bold", sans-serif';
  m.textBaseline = 'alphabetic';
  const size = m.measureText('STRATA');
  const left = size.actualBoundingBoxLeft || 0;
  const width = left + (size.actualBoundingBoxRight || size.width);
  const ascent = size.actualBoundingBoxAscent || 78;
  m.setTransform(w / width, 0, 0, h / ascent, 0, h);
  m.fillText('STRATA', left, 0);
  const data = m.getImageData(0, 0, w, h).data;
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(w, h);
  const base = new Uint32Array(w * h);
  const lit = new Uint32Array(w * h);
  const liquid = new Uint32Array(w * h);
  const order = new Uint8Array(w * h);
  const within = new Float32Array(w * h);
  const delay = new Float32Array(w);
  const bandH = h / TITLE_BANDS.length;
  for (let x = 0; x < w; x++) delay[x] = (wobble(x * 1.7) + 4) * 0.012 + Math.random() * 0.04;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (data[i * 4 + 3] < 128) continue;
      const depth = y + Math.round(wobble(x * 0.7) * 1.4);
      const band = Math.max(0, Math.min(TITLE_BANDS.length - 1, Math.floor(depth / bandH)));
      order[i] = TITLE_BANDS.length - 1 - band;
      within[i] = Math.max(0, Math.min(1, band + 1 - depth / bandH));
      const [colour, density] = TITLE_BANDS[band];
      const c = PALETTE[colour];
      lit[i] = pack(c[0] + (255 - c[0]) * 0.75, c[1] + (255 - c[1]) * 0.75, c[2] + (255 - c[2]) * 0.75);
      liquid[i] = pack(Math.min(255, c[0] + 45), Math.min(255, c[1] + 45), Math.min(255, c[2] + 45));
      if (dither(x, y, density)) base[i] = pack(c[0], c[1], c[2]);
    }
  }
  return { ctx, img, w, h, base, lit, liquid, order, within, delay };
}

const POUR_GAP = 0.34;
const POUR_FILL = 0.3;
const INTRO_END = (TITLE_BANDS.length - 1) * POUR_GAP + POUR_FILL + 0.6;

function paintIntro(t, sec) {
  const px = new Uint32Array(t.img.data.buffer);
  for (let y = 0; y < t.h; y++) {
    for (let x = 0; x < t.w; x++) {
      const i = y * t.w + x;
      if (!t.lit[i]) continue;
      const start = t.order[i] * POUR_GAP;
      const local = sec - start - t.delay[x];
      const setAt = start + POUR_FILL + 0.14 + x / t.w * 0.24;
      if (sec >= setAt) px[i] = sec - setAt < 0.07 ? t.lit[i] : t.base[i];
      else if (local >= t.within[i] * POUR_FILL) px[i] = t.liquid[i];
      else if (local > -0.12 && Math.random() < 0.1) px[i] = t.liquid[i];
      else px[i] = 0;
    }
  }
  t.ctx.putImageData(t.img, 0, 0);
}

function paintTitle(t, phase) {
  const px = new Uint32Array(t.img.data.buffer);
  px.set(t.base);
  const head = Math.floor(phase * t.w);
  for (let d = 0; d < 3; d++) {
    const x = head - d;
    if (x < 0) continue;
    for (let y = 0; y < t.h; y++) {
      const i = y * t.w + x;
      if (t.lit[i]) px[i] = t.lit[i];
    }
  }
  t.ctx.putImageData(t.img, 0, 0);
}

function paintSeq(canvas, step) {
  const ctx = canvas.getContext('2d');
  const cell = canvas.width / SEQ[0].length;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  SEQ.forEach((row, r) => {
    const c = PALETTE[r];
    const colour = `rgb(${c[0]}, ${c[1]}, ${c[2]})`;
    for (let s = 0; s < row.length; s++) {
      const on = row[s] === 'x';
      const hit = s === step;
      const x1 = Math.floor((s + 1) * cell) - 1;
      for (let y = r * 6; y < r * 6 + 5; y++) {
        for (let x = Math.floor(s * cell) + 1; x < x1; x++) {
          if (on) {
            if (!hit && !dither(x, y, 0.62)) continue;
            ctx.fillStyle = hit ? '#ffffff' : colour;
          } else {
            if (!dither(x, y, hit ? 0.35 : 0.1)) continue;
            ctx.fillStyle = '#5a5a62';
          }
          ctx.fillRect(x, y, 1, 1);
        }
      }
    }
  });
}

function startLanding(titleCanvas, seqCanvas, done) {
  const title = buildTitle(titleCanvas);
  seqCanvas.width = Math.ceil(window.innerWidth / PX);
  seqCanvas.height = SEQ.length * 6 - 1;
  let last = -1;
  let began = 0;
  const frame = now => {
    if (done()) return;
    began = began || now;
    const sec = (now - began) / 1000;
    const phase = (now % LOOP_MS) / LOOP_MS;
    if (sec < INTRO_END) paintIntro(title, sec);
    else paintTitle(title, phase);
    const step = Math.floor(phase * SEQ[0].length);
    if (step !== last) {
      last = step;
      paintSeq(seqCanvas, step);
    }
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

export function download(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export class UI {
  constructor(handlers) {
    this.h = handlers;
    this.toolbar = document.getElementById('toolbar');
    this.layersEl = document.getElementById('layers');
    this.overlay = document.getElementById('overlay');
    this.ringEl = document.getElementById('ring');
    this.ringBase = this.ringEl.querySelector('.ring-base');
    this.ringFill = this.ringEl.querySelector('.ring-fill');
    this.playBtn = this.toolbar.querySelector('[data-action="play"]');
    this.recBtn = this.toolbar.querySelector('[data-action="record"]');
    this.beginBtn = document.getElementById('begin');
    this.tagEl = document.getElementById('tag');
    this.tipEl = document.getElementById('tip');
    this.tool = 0;
    this.bars = new Map();
    this.ringR = 0;
    this.begun = false;

    for (const btn of this.toolbar.querySelectorAll('[data-icon]')) {
      btn.insertAdjacentHTML('afterbegin', pixelIcon(btn.dataset.icon));
    }
    startLanding(document.getElementById('title'), document.getElementById('ground'), () => this.begun);

    document.getElementById('coach-skip').addEventListener('click', () => handlers.onCoachEnd());
    document.getElementById('coach-done').addEventListener('click', () => handlers.onCoachEnd());

    this.toolbar.addEventListener('mouseover', e => this.showTip(e.target.closest('button')));
    this.toolbar.addEventListener('mouseleave', () => this.showTip(null));

    this.toolbar.addEventListener('click', e => {
      const btn = e.target.closest('button');
      if (!btn) return;
      if (btn.dataset.tool !== undefined) handlers.onTool(Number(btn.dataset.tool));
      else handlers.onAction(btn.dataset.action);
      btn.blur();
    });

    this.beginBtn.addEventListener('click', () => {
      this.overlay.classList.add('hidden');
      if (this.begun) return;
      this.begun = true;
      handlers.onBegin();
    });

    this.layersEl.addEventListener('mouseover', e => {
      const id = Number(e.target.dataset.id);
      if (id) handlers.onSolo(id);
    });
    this.layersEl.addEventListener('mouseout', e => {
      if (e.target.dataset.id) handlers.onSolo(null);
    });
    this.layersEl.addEventListener('click', e => {
      const id = Number(e.target.dataset.id);
      if (id) handlers.onMute(id);
    });
  }

  setTool(tool) {
    for (const btn of this.toolbar.querySelectorAll('[data-tool]')) {
      btn.classList.toggle('active', Number(btn.dataset.tool) === tool);
    }
    this.ringEl.style.color = TOOL_COLORS[tool];
    this.tool = tool;
    this.tagEl.textContent = tool === TOOL_FIRE ? 'Melt' : 'Erase';
    this.showTip(null);
    this.ringBase.style.strokeDasharray = tool >= TOOL_FIRE ? '2 3' : '';
  }

  showTip(btn) {
    const source = btn || this.toolbar.querySelector(`[data-tool="${this.tool}"]`);
    this.tipEl.textContent = source.title.replace(/ \([^)]*\)$/, '') + '.';
  }

  setPlaying(playing) {
    this.playBtn.querySelector('.pix').outerHTML = pixelIcon(playing ? 'pause' : 'play');
    this.playBtn.querySelector('.label').textContent = playing ? 'Pause' : 'Play';
  }

  setRecording(secondsLeft) {
    const on = secondsLeft !== null;
    this.recBtn.classList.toggle('recording', on);
    this.recBtn.querySelector('.label').textContent = on ? `Stop ${secondsLeft}s` : 'Record';
  }

  setCoach(step) {
    const coach = document.getElementById('coach');
    const last = COACH.length - 1;
    coach.hidden = step === null;
    const groups = this.toolbar.querySelectorAll('.group');
    groups[0].classList.toggle('point', step === 0);
    groups[1].classList.toggle('point', step === 4 || step === 5);
    this.layersEl.classList.toggle('point', step === last);
    if (step === null) return;
    document.getElementById('coach-step').textContent = step < last ? `Guide ${step + 1}/${last}` : 'Guide';
    document.getElementById('coach-text').textContent = COACH[step];
    document.getElementById('coach-skip').hidden = step === last;
    document.getElementById('coach-done').hidden = step !== last;
  }

  renderLayers(list, bedrock, droneMuted) {
    this.layersEl.textContent = '';
    this.bars.clear();
    for (let i = list.length - 1; i >= 0; i--) {
      const L = list[i];
      const bar = document.createElement('div');
      bar.className = 'layer-bar';
      bar.classList.toggle('muted', L.muted);
      bar.classList.toggle('molten', L.molten);
      bar.dataset.id = L.id;
      bar.style.setProperty('--c', TOOL_COLORS[L.color]);
      bar.title = L.molten ? 'Molten — be still to set it again' : 'Hover to solo, click to mute';
      this.layersEl.appendChild(bar);
      this.bars.set(L.id, bar);
    }
    if (bedrock) {
      const bar = document.createElement('div');
      bar.className = 'layer-bar bedrock';
      bar.classList.toggle('muted', droneMuted);
      bar.dataset.id = 255;
      bar.title = 'Bedrock drone (the low hum). Click to mute.';
      this.layersEl.appendChild(bar);
    }
  }

  pulseLayers(list) {
    for (const L of list) {
      const bar = this.bars.get(L.id);
      if (bar) bar.style.transform = `translateX(${(-Math.min(1, L.pulse) * 5).toFixed(1)}px)`;
    }
  }

  ring(x, y, r, progress, visible) {
    this.ringEl.classList.toggle('visible', visible);
    this.tagEl.classList.toggle('visible', visible && this.tool >= TOOL_FIRE);
    if (!visible) return;
    this.tagEl.style.transform = `translate(${x + r + 8}px, ${y - 9}px)`;
    this.ringEl.style.transform = `translate(${x - RING_HALF}px, ${y - RING_HALF}px)`;
    if (r !== this.ringR) {
      this.ringR = r;
      this.ringBase.setAttribute('r', r);
      this.ringFill.setAttribute('r', r);
    }
    const len = 2 * Math.PI * r;
    this.ringFill.style.strokeDasharray = len.toFixed(1);
    this.ringFill.style.strokeDashoffset = (len * (1 - progress)).toFixed(1);
  }
}
