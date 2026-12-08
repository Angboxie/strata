export const CELL = 4;
export const EMPTY = 0;
export const LIQUID = 1;
export const STONE = 2;
export const FIRE = 3;
export const BEDROCK = 4;
export const TOOL_FIRE = 5;
export const TOOL_ERASE = 6;
export const BEDROCK_ID = 255;
export const SLICES = 32;

export const PALETTE = [
  [255, 178, 62],
  [84, 170, 255],
  [178, 116, 255],
  [98, 232, 152],
  [255, 92, 122]
];

export const COLORS = PALETTE.length;

const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map(v => (v + 0.5) / 16);
const ENERGY = 50;
const SAMPLE_MAX = 24;
const FIELDS = ['type', 'color', 'layer', 'energy', 'dir', 'heat'];

function rgb(r, g, b) {
  if (r > 255) r = 255;
  if (g > 255) g = 255;
  if (b > 255) b = 255;
  return (255 << 24) | (b << 16) | (g << 8) | r;
}

const BG = rgb(11, 11, 14);
const BLACK = rgb(0, 0, 0);

export class Sim {
  constructor(canvas) {
    this.canvas = canvas;
    this.host = canvas.parentElement;
    this.ctx = canvas.getContext('2d');
    this.grid = document.createElement('canvas');
    this.glow = document.createElement('canvas');
    this.blur = [0, 1, 2].map(() => document.createElement('canvas'));
    this.pulse = new Float32Array(256);
    this.melted = [];
    this.meltFlag = new Uint8Array(256);
    this.samples = new Int32Array(SAMPLE_MAX);
    this.sampleN = 0;
    this.moved = 0;
    this.liquid = 0;
    this.frame = 0;
    this.wave = null;
    this.setDone = 0;
    this.erased = 0;
    this.seed = 1;
    this.bands = new Float32Array(256);
    for (let i = 0; i < 256; i++) this.bands[i] = Math.random();
    this.W = 0;
    this.H = 0;
    this.resize();
  }

  resize() {
    const W = Math.max(16, Math.floor(this.host.clientWidth / CELL));
    const H = Math.max(16, Math.floor(this.host.clientHeight / CELL));
    if (W === this.W && H === this.H) return;
    const old = this.W ? { W: this.W, H: this.H } : null;
    if (old) for (const f of FIELDS) old[f] = this[f];
    const N = W * H;
    for (const f of FIELDS) this[f] = new Uint8Array(N);
    this.stamp = new Uint8Array(N);
    this.grain = new Uint8Array(N);
    for (let i = 0; i < N; i++) this.grain[i] = Math.random() * 256;
    if (old) {
      const rows = Math.min(H, old.H);
      const cols = Math.min(W, old.W);
      for (let r = 0; r < rows; r++) {
        const a = (old.H - 1 - r) * old.W;
        const b = (H - 1 - r) * W;
        for (const f of FIELDS) this[f].set(old[f].subarray(a, a + cols), b);
      }
    }
    this.W = W;
    this.H = H;
    this.wave = null;
    this.canvas.width = W * CELL;
    this.canvas.height = H * CELL;
    this.grid.width = this.glow.width = W;
    this.grid.height = this.glow.height = H;
    this.blur.forEach((c, k) => {
      c.width = Math.ceil(W / (2 << k));
      c.height = Math.ceil(H / (2 << k));
    });
    this.gridCtx = this.grid.getContext('2d');
    this.glowCtx = this.glow.getContext('2d');
    this.img = this.gridCtx.createImageData(W, H);
    this.glowImg = this.glowCtx.createImageData(W, H);
    this.px = new Uint32Array(this.img.data.buffer);
    this.gl = new Uint32Array(this.glowImg.data.buffer);
  }

  clear() {
    for (const f of FIELDS) this[f].fill(0);
    this.wave = null;
    this.setDone = 0;
    this.takeMelted();
  }

  stroke(x0, y0, x1, y1, r, tool) {
    const d = Math.hypot(x1 - x0, y1 - y0);
    const n = Math.max(1, Math.ceil(d / Math.max(1, r * 0.5)));
    for (let k = 1; k <= n; k++) {
      const t = k / n;
      this.dab(Math.round(x0 + (x1 - x0) * t), Math.round(y0 + (y1 - y0) * t), r, tool);
    }
  }

  dab(cx, cy, r, tool) {
    const { W, H, type } = this;
    if (this.wave && tool < TOOL_FIRE) return;
    const rr = r * r + r * 0.5;
    for (let dy = -r; dy <= r; dy++) {
      const y = cy + dy;
      if (y < 0 || y >= H) continue;
      for (let dx = -r; dx <= r; dx++) {
        const x = cx + dx;
        if (x < 0 || x >= W || dx * dx + dy * dy > rr) continue;
        const i = y * W + x;
        const t = type[i];
        if (tool === TOOL_ERASE) {
          if (t !== EMPTY) {
            this.erased++;
            type[i] = EMPTY;
            this.layer[i] = 0;
          }
        } else if (tool === TOOL_FIRE) {
          if (t === EMPTY) {
            if (Math.random() < 0.3) {
              type[i] = FIRE;
              this.energy[i] = 18 + Math.random() * 26;
            }
          } else if (t === STONE && Math.random() < 0.25) {
            this._melt(i);
          }
        } else if (t === EMPTY && Math.random() < 0.28) {
          type[i] = LIQUID;
          this.color[i] = tool;
          this.layer[i] = 0;
          this.energy[i] = ENERGY;
          this.dir[i] = Math.random() < 0.5 ? 1 : 0;
          this.heat[i] = 0;
        }
      }
    }
  }

  step() {
    const { W, H, type, stamp, heat } = this;
    const f = this.frame = (this.frame + 1) & 255;
    this.moved = 0;
    this.sampleN = 0;
    let liquid = 0;
    if (this.wave) this._advanceWave();
    const frozen = !!this.wave;
    const ltr = Math.random() < 0.5;
    for (let y = H - 1; y >= 0; y--) {
      const row = y * W;
      for (let k = 0; k < W; k++) {
        const x = ltr ? k : W - 1 - k;
        const i = row + x;
        const t = type[i];
        if (t === EMPTY) continue;
        if (t === LIQUID) {
          liquid++;
          if (!frozen && stamp[i] !== f) this._liquid(x, y, i, f);
        } else if (t === STONE) {
          const h = heat[i];
          if (h) heat[i] = h > 4 ? h - 4 : 0;
        } else if (t === FIRE) {
          if (stamp[i] !== f) this._fire(x, y, i, f);
        }
      }
    }
    this.liquid = liquid;
  }

  _open(j) {
    const t = this.type[j];
    return t === EMPTY || t === FIRE;
  }

  _move(i, j, f) {
    this.type[j] = LIQUID;
    this.color[j] = this.color[i];
    this.layer[j] = this.layer[i];
    this.energy[j] = this.energy[i];
    this.dir[j] = this.dir[i];
    this.heat[j] = 0;
    this.stamp[j] = f;
    this.type[i] = EMPTY;
    this.layer[i] = 0;
  }

  _liquid(x, y, i, f) {
    const { W, H } = this;
    const start = i;
    let fell = false;
    for (let n = 0; n < 2 && y < H - 1; n++) {
      const b = i + W;
      if (this._open(b)) {
        this._move(i, b, f);
        i = b;
      } else {
        const d = Math.random() < 0.5 ? -1 : 1;
        if (x + d >= 0 && x + d < W && this._open(i + d) && this._open(b + d)) {
          this._move(i, b + d, f);
          i = b + d;
          x += d;
        } else if (x - d >= 0 && x - d < W && this._open(i - d) && this._open(b - d)) {
          this._move(i, b - d, f);
          i = b - d;
          x -= d;
        } else {
          break;
        }
      }
      y++;
      fell = true;
    }
    if (fell) {
      this.energy[i] = ENERGY;
    } else {
      let e = this.energy[i];
      if (e > 0) {
        let d = this.dir[i] ? 1 : -1;
        for (let n = 0; n < 3 && e > 0; n++) {
          const nx = x + d;
          if (nx >= 0 && nx < W && this._open(i + d)) {
            this._move(i, i + d, f);
            i += d;
            x = nx;
            e--;
          } else {
            d = -d;
            this.dir[i] = d > 0 ? 1 : 0;
            e--;
            break;
          }
        }
        this.energy[i] = e;
      }
    }
    if (i !== start) {
      const m = this.moved++;
      if (this.sampleN < SAMPLE_MAX) {
        this.samples[this.sampleN++] = i;
      } else {
        const r = (Math.random() * (m + 1)) | 0;
        if (r < SAMPLE_MAX) this.samples[r] = i;
      }
    }
  }

  _fire(x, y, i, f) {
    const { W, H, type } = this;
    const life = this.energy[i] - 1;
    if (life <= 0) {
      type[i] = EMPTY;
      return;
    }
    this.energy[i] = life;
    if (x > 0 && type[i - 1] === STONE && Math.random() < 0.35) this._melt(i - 1);
    if (x < W - 1 && type[i + 1] === STONE && Math.random() < 0.35) this._melt(i + 1);
    if (y > 0 && type[i - W] === STONE && Math.random() < 0.35) this._melt(i - W);
    if (y < H - 1 && type[i + W] === STONE && Math.random() < 0.35) this._melt(i + W);
    if (y > 0 && Math.random() < 0.7) {
      const nx = x + ((Math.random() * 3) | 0) - 1;
      if (nx >= 0 && nx < W) {
        const j = i - W + nx - x;
        if (type[j] === EMPTY) {
          type[j] = FIRE;
          this.energy[j] = life;
          this.stamp[j] = f;
          type[i] = EMPTY;
        }
      }
    }
  }

  _melt(i) {
    this.type[i] = LIQUID;
    this.energy[i] = ENERGY;
    this.dir[i] = Math.random() < 0.5 ? 1 : 0;
    this.heat[i] = 0;
    const id = this.layer[i];
    if (!this.meltFlag[id]) {
      this.meltFlag[id] = 1;
      this.melted.push(id);
    }
  }

  takeMelted() {
    const out = this.melted;
    if (!out.length) return out;
    this.melted = [];
    this.meltFlag.fill(0);
    return out;
  }

  beginSet(id, x0, valid) {
    this.wave = {
      id,
      valid,
      x0: Math.max(0, Math.min(this.W - 1, x0)),
      r: 0,
      speed: Math.max(2, this.W / 48)
    };
  }

  _advanceWave() {
    const w = this.wave;
    const a = Math.floor(w.r);
    w.r += w.speed;
    const b = Math.floor(w.r);
    for (let d = a; d < b; d++) {
      this._setColumn(w.x0 + d, w);
      if (d > 0) this._setColumn(w.x0 - d, w);
    }
    if (w.x0 - b < 0 && w.x0 + b > this.W - 1) {
      this.wave = null;
      this.setDone = w.id;
    }
  }

  _setColumn(x, w) {
    const { W, H, type, layer, heat } = this;
    if (x < 0 || x >= W) return;
    for (let y = 0; y < H; y++) {
      const i = y * W + x;
      if (type[i] !== LIQUID) continue;
      const tag = layer[i];
      type[i] = STONE;
      layer[i] = tag && w.valid[tag] ? tag : w.id;
      heat[i] = 255;
    }
  }

  compress(id) {
    const { W, H, type, layer } = this;
    for (let x = 0; x < W; x++) {
      let n = 0;
      for (let y = 0; y < H; y++) {
        const i = y * W + x;
        if (type[i] === STONE && layer[i] === id) n++;
      }
      if (!n) continue;
      const keep = Math.ceil(n / 5);
      let kept = 0;
      let shift = 0;
      for (let y = H - 1; y >= 0; y--) {
        const i = y * W + x;
        const t = type[i];
        if (t === EMPTY) continue;
        if (t === STONE && layer[i] === id) {
          if (kept < keep) {
            kept++;
            type[i] = BEDROCK;
            layer[i] = BEDROCK_ID;
            this.heat[i] = 0;
          } else {
            type[i] = EMPTY;
            layer[i] = 0;
            shift++;
            continue;
          }
        }
        if (shift) {
          const j = i + shift * W;
          for (const f of FIELDS) this[f][j] = this[f][i];
          type[i] = EMPTY;
          layer[i] = 0;
        }
      }
    }
  }

  census() {
    const { W, H, type, layer, color } = this;
    const c = {
      stone: new Int32Array(256),
      liquid: new Int32Array(256),
      colors: new Int32Array(256 * COLORS),
      sliceCells: new Int32Array(256 * SLICES),
      sliceCols: new Int32Array(256 * SLICES),
      sliceTop: new Float64Array(256 * SLICES),
      sliceColors: new Int32Array(256 * COLORS * SLICES),
      bedrock: 0
    };
    const seen = new Int32Array(256).fill(-1);
    for (let x = 0; x < W; x++) {
      const s = Math.min(SLICES - 1, (x * SLICES / W) | 0);
      for (let y = 0; y < H; y++) {
        const i = y * W + x;
        const t = type[i];
        if (t === STONE) {
          const id = layer[i];
          const k = id * SLICES + s;
          c.stone[id]++;
          c.colors[id * COLORS + color[i]]++;
          c.sliceCells[k]++;
          c.sliceColors[k * COLORS + color[i]]++;
          if (seen[id] !== x) {
            seen[id] = x;
            c.sliceCols[k]++;
            c.sliceTop[k] += y;
          }
        } else if (t === LIQUID) {
          c.liquid[layer[i]]++;
        } else if (t === BEDROCK) {
          c.bedrock++;
        }
      }
    }
    return c;
  }

  render(playhead = -1) {
    const { W, H, type, color, layer, heat, grain, px, gl, pulse, bands } = this;
    let s = this.seed;
    const hum = pulse[BEDROCK_ID];
    for (let y = 0; y < H; y++) {
      const row = y * W;
      for (let x = 0; x < W; x++) {
        const i = row + x;
        const t = type[i];
        if (t === EMPTY) {
          px[i] = BG;
          gl[i] = BLACK;
        } else if (t === LIQUID) {
          const c = PALETTE[color[i]];
          s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
          const k = 0.8 + (s >>> 24) / 1280;
          const top = y > 0 && type[i - W] === EMPTY ? 70 : 0;
          px[i] = rgb(c[0] * k + top, c[1] * k + top, c[2] * k + top);
          gl[i] = rgb(c[0] * 0.5, c[1] * 0.5, c[2] * 0.5);
        } else if (t === STONE) {
          const c = PALETTE[color[i]];
          const id = layer[i];
          const h = heat[i] / 255;
          const p = pulse[id];
          const on = 0.3 + bands[(y + id * 37) & 255] * 0.45 + p * 0.5 > BAYER[(y & 3) * 4 + (x & 3)];
          const k = (on ? 1.45 : 0.45) + grain[i] / 2550;
          const lift = p * 0.08;
          const flash = h > 0.75 ? (h - 0.75) * 480 : 0;
          const r = (c[0] * 0.42 + 30) * k;
          const g = (c[1] * 0.42 + 30) * k;
          const b = (c[2] * 0.42 + 30) * k;
          px[i] = rgb(
            r + (c[0] - r) * h + c[0] * lift + flash,
            g + (c[1] - g) * h + c[1] * lift + flash,
            b + (c[2] - b) * h + c[2] * lift + flash
          );
          const e = h * 0.5 + p * 0.28;
          gl[i] = e > 0.01 ? rgb(c[0] * e, c[1] * e, c[2] * e) : BLACK;
        } else if (t === FIRE) {
          s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
          const k = s >>> 24;
          px[i] = rgb(255, 110 + k * 0.5, 30 + k * 0.2);
          gl[i] = rgb(210, 90, 24);
        } else {
          const k = 20 + grain[i] / 18 + hum * 26;
          px[i] = rgb(k, k * 0.94, k * 1.12);
          gl[i] = rgb(hum * 26, hum * 18, hum * 40);
        }
      }
    }
    this.seed = s;

    this.gridCtx.putImageData(this.img, 0, 0);
    this.glowCtx.putImageData(this.glowImg, 0, 0);
    let src = this.glow;
    for (const c of this.blur) {
      const bctx = c.getContext('2d');
      bctx.imageSmoothingEnabled = true;
      bctx.drawImage(src, 0, 0, c.width, c.height);
      src = c;
    }
    const ctx = this.ctx;
    const cw = this.canvas.width;
    const ch = this.canvas.height;
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(this.grid, 0, 0, cw, ch);
    ctx.globalCompositeOperation = 'lighter';
    ctx.imageSmoothingEnabled = true;
    ctx.globalAlpha = 0.75;
    ctx.drawImage(this.blur[1], 0, 0, cw, ch);
    ctx.globalAlpha = 0.85;
    ctx.drawImage(this.blur[2], 0, 0, cw, ch);
    if (playhead >= 0) {
      const x = playhead * cw;
      const trail = ctx.createLinearGradient(x - 70, 0, x, 0);
      trail.addColorStop(0, 'rgba(255, 255, 255, 0)');
      trail.addColorStop(1, 'rgba(255, 255, 255, 0.07)');
      ctx.fillStyle = trail;
      ctx.fillRect(x - 70, 0, 70, ch);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.22)';
      ctx.fillRect(x, 0, 1.5, ch);
    }
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
  }
}
