/**
 * 轻量可视化渲染：把分析结果画成 PNG（音高轨迹 / 钢琴卷帘），不依赖 canvas 或原生库。
 *
 * 需要 ffmpeg 的频谱图仍在 analyze-core.mjs 的 renderSpectrogram；
 * 这里只处理纯 JS 就能画的图：RGB 像素缓冲 + 内置 deflate 编码 PNG。
 */
import { deflateSync } from 'node:zlib';

export const VISUAL_TYPES = ['spectrogram', 'pitch', 'pianoRoll'];

/** 把 HTTP / MCP 传入的图类型名归一化，兼容 piano_roll / pianoroll 等写法 */
export function normalizeVisualTypes(input) {
  if (!Array.isArray(input) || !input.length) return VISUAL_TYPES.slice();
  const list = [];
  for (const raw of input) {
    const key = String(raw == null ? '' : raw)
      .trim()
      .toLowerCase()
      .replace(/[^a-z]/g, '');
    let kind = null;
    if (key === 'spectrogram') kind = 'spectrogram';
    else if (key === 'pitch' || key === 'pitchtrack') kind = 'pitch';
    else if (key === 'pianoroll' || key === 'roll' || key === 'piano') kind = 'pianoRoll';
    if (!kind) throw new Error(`不支持的图像类型：${raw}`);
    if (!list.includes(kind)) list.push(kind);
  }
  return list;
}

/* ============================================================
 * PNG 编码（RGB，8bit，无滤波）
 * ============================================================ */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([head, body, tail]);
}

export function encodePng(width, height, rgb) {
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    raw.set(rgb.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const idat = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/* ============================================================
 * 画布与 5x7 点阵字体
 * ============================================================ */

const FONT = {
  ' ': ['     ', '     ', '     ', '     ', '     ', '     ', '     '],
  '0': [' ### ', '#   #', '#  ##', '# # #', '##  #', '#   #', ' ### '],
  '1': ['  #  ', ' ##  ', '  #  ', '  #  ', '  #  ', '  #  ', ' ### '],
  '2': [' ### ', '#   #', '    #', '   # ', '  #  ', ' #   ', '#####'],
  '3': ['#####', '   # ', '  #  ', '   # ', '    #', '#   #', ' ### '],
  '4': ['   # ', '  ## ', ' # # ', '#  # ', '#####', '   # ', '   # '],
  '5': ['#####', '#    ', '#### ', '    #', '    #', '#   #', ' ### '],
  '6': [' ### ', '#    ', '#    ', '#### ', '#   #', '#   #', ' ### '],
  '7': ['#####', '    #', '   # ', '  #  ', ' #   ', ' #   ', ' #   '],
  '8': [' ### ', '#   #', '#   #', ' ### ', '#   #', '#   #', ' ### '],
  '9': [' ### ', '#   #', '#   #', ' ####', '    #', '    #', ' ### '],
  A: [' ### ', '#   #', '#   #', '#####', '#   #', '#   #', '#   #'],
  B: ['#### ', '#   #', '#   #', '#### ', '#   #', '#   #', '#### '],
  C: [' ### ', '#   #', '#    ', '#    ', '#    ', '#   #', ' ### '],
  D: ['#### ', '#   #', '#   #', '#   #', '#   #', '#   #', '#### '],
  E: ['#####', '#    ', '#    ', '#### ', '#    ', '#    ', '#####'],
  F: ['#####', '#    ', '#    ', '#### ', '#    ', '#    ', '#    '],
  G: [' ### ', '#   #', '#    ', '# ###', '#   #', '#   #', ' ####'],
  H: ['#   #', '#   #', '#   #', '#####', '#   #', '#   #', '#   #'],
  I: [' ### ', '  #  ', '  #  ', '  #  ', '  #  ', '  #  ', ' ### '],
  J: ['  ###', '   # ', '   # ', '   # ', '   # ', '#  # ', ' ##  '],
  K: ['#   #', '#  # ', '# #  ', '##   ', '# #  ', '#  # ', '#   #'],
  L: ['#    ', '#    ', '#    ', '#    ', '#    ', '#    ', '#####'],
  M: ['#   #', '## ##', '# # #', '# # #', '#   #', '#   #', '#   #'],
  N: ['#   #', '##  #', '# # #', '#  ##', '#   #', '#   #', '#   #'],
  O: [' ### ', '#   #', '#   #', '#   #', '#   #', '#   #', ' ### '],
  P: ['#### ', '#   #', '#   #', '#### ', '#    ', '#    ', '#    '],
  Q: [' ### ', '#   #', '#   #', '#   #', '# # #', '#  # ', ' ## #'],
  R: ['#### ', '#   #', '#   #', '#### ', '# #  ', '#  # ', '#   #'],
  S: [' ####', '#    ', '#    ', ' ### ', '    #', '    #', '#### '],
  T: ['#####', '  #  ', '  #  ', '  #  ', '  #  ', '  #  ', '  #  '],
  U: ['#   #', '#   #', '#   #', '#   #', '#   #', '#   #', ' ### '],
  V: ['#   #', '#   #', '#   #', '#   #', '#   #', ' # # ', '  #  '],
  W: ['#   #', '#   #', '#   #', '# # #', '# # #', '## ##', '#   #'],
  X: ['#   #', '#   #', ' # # ', '  #  ', ' # # ', '#   #', '#   #'],
  Y: ['#   #', '#   #', ' # # ', '  #  ', '  #  ', '  #  ', '  #  '],
  Z: ['#####', '    #', '   # ', '  #  ', ' #   ', '#    ', '#####'],
  '#': [' # # ', ' # # ', '#####', ' # # ', '#####', ' # # ', ' # # '],
  '.': ['     ', '     ', '     ', '     ', '     ', ' ##  ', ' ##  '],
  '-': ['     ', '     ', '     ', '#####', '     ', '     ', '     '],
  ':': ['     ', ' ##  ', ' ##  ', '     ', ' ##  ', ' ##  ', '     '],
  '/': ['    #', '   # ', '  #  ', '  #  ', ' #   ', '#    ', '#    '],
  m: ['     ', '     ', '#### ', '# # #', '# # #', '# # #', '# # #'],
};

function textWidth(text, scale = 1) {
  return text.length ? text.length * 6 * scale - scale : 0;
}

class Canvas {
  constructor(width, height, bg = [15, 23, 42]) {
    this.width = width;
    this.height = height;
    this.data = Buffer.alloc(width * height * 3);
    this.fillRect(0, 0, width, height, bg, 1);
  }

  blend(x, y, color, alpha = 1) {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return;
    const index = (y * this.width + x) * 3;
    if (alpha >= 1) {
      this.data[index] = color[0];
      this.data[index + 1] = color[1];
      this.data[index + 2] = color[2];
      return;
    }
    const inv = 1 - alpha;
    this.data[index] = Math.round(this.data[index] * inv + color[0] * alpha);
    this.data[index + 1] = Math.round(this.data[index + 1] * inv + color[1] * alpha);
    this.data[index + 2] = Math.round(this.data[index + 2] * inv + color[2] * alpha);
  }

  fillRect(x0, y0, x1, y1, color, alpha = 1) {
    const left = Math.max(0, Math.round(Math.min(x0, x1)));
    const right = Math.min(this.width, Math.round(Math.max(x0, x1)));
    const top = Math.max(0, Math.round(Math.min(y0, y1)));
    const bottom = Math.min(this.height, Math.round(Math.max(y0, y1)));
    if (right <= left || bottom <= top) return;
    for (let y = top; y < bottom; y++) {
      for (let x = left; x < right; x++) this.blend(x, y, color, alpha);
    }
  }

  hLine(y, x0, x1, color, alpha = 1) {
    this.fillRect(x0, y, x1, y + 1, color, alpha);
  }

  vLine(x, y0, y1, color, alpha = 1) {
    this.fillRect(x, y0, x + 1, y1, color, alpha);
  }

  line(x0, y0, x1, y1, color, thickness = 1, alpha = 1) {
    let ax = Math.round(x0);
    let ay = Math.round(y0);
    const bx = Math.round(x1);
    const by = Math.round(y1);
    const dx = Math.abs(bx - ax);
    const dy = Math.abs(by - ay);
    const sx = ax < bx ? 1 : -1;
    const sy = ay < by ? 1 : -1;
    let err = dx - dy;
    const radius = Math.max(0, (thickness - 1) / 2);
    const paint = (cx, cy) => {
      if (radius < 0.5) {
        this.blend(cx, cy, color, alpha);
        return;
      }
      const r = Math.ceil(radius);
      for (let oy = -r; oy <= r; oy++) {
        for (let ox = -r; ox <= r; ox++) {
          if (ox * ox + oy * oy <= radius * radius + 0.5) this.blend(cx + ox, cy + oy, color, alpha);
        }
      }
    };
    for (let guard = 0; guard < 100000; guard++) {
      paint(ax, ay);
      if (ax === bx && ay === by) break;
      const e2 = 2 * err;
      if (e2 > -dy) {
        err -= dy;
        ax += sx;
      }
      if (e2 < dx) {
        err += dx;
        ay += sy;
      }
    }
  }

  text(value, x, y, color, { scale = 1, alpha = 1 } = {}) {
    let cursor = Math.round(x);
    const top = Math.round(y);
    for (const ch of String(value)) {
      const glyph = FONT[ch] || FONT[ch.toUpperCase()] || FONT[' '];
      for (let row = 0; row < 7; row++) {
        const line = glyph[row] || '     ';
        for (let col = 0; col < 5; col++) {
          if (line[col] !== '#') continue;
          this.fillRect(
            cursor + col * scale,
            top + row * scale,
            cursor + (col + 1) * scale,
            top + (row + 1) * scale,
            color,
            alpha,
          );
        }
      }
      cursor += 6 * scale;
    }
  }

  toPng() {
    const png = encodePng(this.width, this.height, this.data);
    return {
      width: this.width,
      height: this.height,
      mimeType: 'image/png',
      base64: png.toString('base64'),
      bytes: png.length,
    };
  }
}

/* ============================================================
 * 通用刻度
 * ============================================================ */

const NICE_STEPS = [0.25, 0.5, 1, 2, 5, 10, 15, 20, 30, 60, 120, 300, 600];

function niceTimeStep(duration) {
  const target = duration / 8;
  for (const step of NICE_STEPS) if (step >= target) return step;
  return NICE_STEPS[NICE_STEPS.length - 1];
}

function formatSeconds(value) {
  if (Number.isInteger(value)) return `${value}S`;
  return `${value.toFixed(value < 1 ? 2 : 1)}S`;
}

function clampDimension(value, fallback, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

function centeredText(canvas, text, y, color, scale = 1) {
  const x = Math.round((canvas.width - textWidth(text, scale)) / 2);
  canvas.text(text, x, y, color, { scale });
}

function drawTitle(canvas, title) {
  canvas.text(title, 10, 9, [148, 163, 184], { scale: 1 });
}

/* ============================================================
 * 音高轨迹
 * ============================================================ */

/**
 * @param {object} analysis analyzeChannelData / analyzeBuffer 的结果
 * @param {{width?:number,height?:number}} [options]
 */
export function renderPitchTrack(analysis, { width, height } = {}) {
  const w = clampDimension(width, 1000, 320, 2000);
  const h = clampDimension(height, 500, 200, 1200);
  const canvas = new Canvas(w, h, [10, 15, 28]);
  const plotLeft = 48;
  const plotRight = w - 12;
  const plotTop = 28;
  const plotBottom = h - 26;
  const plotW = plotRight - plotLeft;
  const plotH = plotBottom - plotTop;

  const raw = analysis && analysis.pitch && Array.isArray(analysis.pitch.timeline)
    ? analysis.pitch.timeline
    : (analysis && Array.isArray(analysis.frames)
        ? analysis.frames.map((frame) => ({
            time: frame.time,
            midi: frame.pitch && frame.pitch.midi,
            voiced: Boolean(frame.pitch && frame.pitch.voiced),
          }))
        : []);
  const points = raw
    .filter((p) => p && p.voiced && Number.isFinite(p.midi) && Number.isFinite(p.time))
    .map((p) => ({ time: Math.max(0, p.time), midi: p.midi }))
    .sort((a, b) => a.time - b.time);
  const duration =
    Number(analysis && analysis.duration) > 0
      ? Number(analysis.duration)
      : Math.max(1, (points.length ? points[points.length - 1].time : 0) + 0.5);

  let low = 48;
  let high = 84;
  if (points.length) {
    let minMidi = Infinity;
    let maxMidi = -Infinity;
    for (const p of points) {
      if (p.midi < minMidi) minMidi = p.midi;
      if (p.midi > maxMidi) maxMidi = p.midi;
    }
    low = Math.floor(minMidi) - 2;
    high = Math.ceil(maxMidi) + 2;
    const minSpan = 12;
    if (high - low < minSpan) {
      const middle = (low + high) / 2;
      low = Math.floor(middle - minSpan / 2);
      high = low + minSpan;
    }
    if (low < 21) {
      low = 21;
      if (high < low + minSpan) high = low + minSpan;
    }
    if (high > 108) {
      high = 108;
      if (low > high - minSpan) low = high - minSpan;
    }
  }

  canvas.fillRect(plotLeft, plotTop, plotRight, plotBottom, [17, 24, 39], 1);
  const xFor = (time) => plotLeft + (Math.min(duration, Math.max(0, time)) / duration) * plotW;
  const yFor = (midi) => plotTop + ((high - midi) / (high - low)) * plotH;

  // 水平网格：半音淡线 + C 音主线与音名
  for (let midi = Math.ceil(low); midi <= Math.floor(high); midi++) {
    const y = Math.round(yFor(midi));
    const isC = ((midi % 12) + 12) % 12 === 0;
    if (isC) {
      canvas.hLine(y, plotLeft, plotRight, [71, 85, 105], 0.85);
      const label = `C${Math.floor(midi / 12) - 1}`;
      canvas.text(label, 8, Math.max(plotTop, Math.min(plotBottom - 7, y - 3)), [148, 163, 184]);
    } else {
      canvas.hLine(y, plotLeft, plotRight, [51, 65, 85], 0.35);
    }
  }

  // 时间网格
  const step = niceTimeStep(duration);
  for (let t = 0; t <= duration + 1e-6; t += step) {
    const x = Math.round(xFor(t));
    canvas.vLine(x, plotTop, plotBottom, [71, 85, 105], 0.6);
    const label = formatSeconds(Math.round(t * 100) / 100);
    if (x + textWidth(label) <= w - 4) {
      canvas.text(label, Math.min(x + 3, w - textWidth(label) - 4), plotBottom + 7, [148, 163, 184]);
    }
  }

  // 音高点间隔：超过 4 个中位帧间隔就断开，避免把休止符连成滑音
  const intervals = [];
  for (let i = 1; i < points.length; i++) {
    const diff = points[i].time - points[i - 1].time;
    if (diff > 0) intervals.push(diff);
  }
  intervals.sort((a, b) => a - b);
  const medianInterval = intervals.length ? intervals[Math.floor(intervals.length / 2)] : 0.05;
  const maxGap = Math.max(0.75, medianInterval * 4);

  if (points.length) {
    let previous = null;
    for (const point of points) {
      const x = xFor(point.time);
      const y = yFor(point.midi);
      if (previous && point.time - previous.time <= maxGap) {
        canvas.line(previous.x, previous.y, x, y, [56, 189, 248], 4, 0.18);
        canvas.line(previous.x, previous.y, x, y, [125, 211, 252], 2, 1);
      } else {
        canvas.fillRect(x - 1, y - 1, x + 2, y + 2, [125, 211, 252], 1);
      }
      previous = { x, y, time: point.time };
    }
  } else {
    centeredText(canvas, 'NO VOICED PITCH', plotTop + Math.round(plotH / 2) - 7, [100, 116, 139], 2);
  }

  // 边框
  canvas.hLine(plotTop, plotLeft, plotRight, [71, 85, 105], 0.9);
  canvas.hLine(plotBottom, plotLeft, plotRight, [71, 85, 105], 0.9);
  canvas.vLine(plotLeft, plotTop, plotBottom, [71, 85, 105], 0.9);
  canvas.vLine(plotRight, plotTop, plotBottom, [71, 85, 105], 0.9);
  drawTitle(canvas, 'PITCH TRACK');
  return canvas.toPng();
}

/* ============================================================
 * 钢琴卷帘
 * ============================================================ */

const PITCH_CLASS_COLORS = [
  [248, 113, 113],
  [251, 146, 60],
  [250, 204, 21],
  [163, 230, 53],
  [74, 222, 128],
  [45, 212, 191],
  [34, 211, 238],
  [96, 165, 250],
  [129, 140, 248],
  [192, 132, 252],
  [244, 114, 182],
  [251, 113, 133],
];
const BLACK_KEYS = new Set([1, 3, 6, 8, 10]);

/**
 * @param {object} analysis analyzeChannelData / analyzeBuffer 的结果
 * @param {{width?:number,height?:number}} [options]
 */
export function renderPianoRoll(analysis, { width, height } = {}) {
  const w = clampDimension(width, 1000, 320, 2000);
  const h = clampDimension(height, 500, 200, 1200);
  const canvas = new Canvas(w, h, [10, 15, 28]);
  const keyX = 8;
  const keyW = 38;
  const plotLeft = keyX + keyW + 8;
  const plotRight = w - 12;
  const plotTop = 28;
  const plotBottom = h - 26;
  const plotW = plotRight - plotLeft;
  const plotH = plotBottom - plotTop;

  const notes = (analysis && analysis.melody && Array.isArray(analysis.melody.notes)
    ? analysis.melody.notes
    : []
  )
    .filter((note) => note && Number.isFinite(note.midi) && Number.isFinite(note.start) && Number.isFinite(note.end))
    .filter((note) => note.end > note.start)
    .map((note) => ({
      start: Math.max(0, note.start),
      end: Math.max(0, note.end),
      midi: Math.round(note.midi),
    }));
  const duration =
    Number(analysis && analysis.duration) > 0
      ? Number(analysis.duration)
      : Math.max(1, ...notes.map((note) => note.end), 1);

  let low = 48;
  let high = 72;
  if (notes.length) {
    let minMidi = Infinity;
    let maxMidi = -Infinity;
    for (const note of notes) {
      if (note.midi < minMidi) minMidi = note.midi;
      if (note.midi > maxMidi) maxMidi = note.midi;
    }
    low = minMidi - 2;
    high = maxMidi + 3;
    const minSpan = 24;
    if (high - low < minSpan) {
      const middle = (low + high) / 2;
      low = Math.floor(middle - minSpan / 2);
      high = low + minSpan;
    }
    if (low < 21) {
      low = 21;
      if (high < low + minSpan) high = low + minSpan;
    }
    if (high > 108) {
      high = 108;
      if (low > high - minSpan) low = high - minSpan;
    }
  }
  const span = high - low;
  const rowH = plotH / span;
  const yForPitch = (midi) => plotTop + ((high - midi) / span) * plotH;
  const yForRow = (midi) => plotTop + (high - midi - 1) * rowH;
  const xFor = (time) => plotLeft + (Math.min(duration, Math.max(0, time)) / duration) * plotW;

  // 左侧钢琴键盘
  for (let midi = low; midi < high; midi++) {
    const y0 = yForRow(midi);
    const y1 = y0 + rowH;
    const pitchClass = ((midi % 12) + 12) % 12;
    const black = BLACK_KEYS.has(pitchClass);
    canvas.fillRect(keyX, y0, keyX + keyW, y1, black ? [30, 41, 59] : [226, 232, 240], 1);
    if (black) {
      canvas.fillRect(keyX, y0, keyX + keyW * 0.62, y1, [30, 41, 59], 1);
    }
    const boundaryY = Math.round(y0);
    canvas.hLine(boundaryY, keyX, keyX + keyW, [15, 23, 42], 0.7);
    if (!black && pitchClass === 0 && rowH >= 8) {
      const octave = Math.floor(midi / 12) - 1;
      canvas.text(`C${octave}`, keyX + 3, y0 + Math.max(0, (rowH - 7) / 2), [30, 41, 59]);
    }
  }
  canvas.vLine(keyX, plotTop, plotBottom, [71, 85, 105], 0.9);
  canvas.vLine(keyX + keyW, plotTop, plotBottom, [71, 85, 105], 0.9);

  // 卷帘背景与网格
  canvas.fillRect(plotLeft, plotTop, plotRight, plotBottom, [17, 24, 39], 1);
  for (let midi = low + 1; midi < high; midi++) {
    const y = Math.round(yForPitch(midi));
    const pitchClass = ((midi % 12) + 12) % 12;
    if (pitchClass === 0) canvas.hLine(y, plotLeft, plotRight, [71, 85, 105], 0.85);
    else canvas.hLine(y, plotLeft, plotRight, [51, 65, 85], 0.35);
  }
  const step = niceTimeStep(duration);
  for (let t = 0; t <= duration + 1e-6; t += step) {
    const x = Math.round(xFor(t));
    canvas.vLine(x, plotTop, plotBottom, [71, 85, 105], 0.6);
    const label = formatSeconds(Math.round(t * 100) / 100);
    if (x + textWidth(label) <= w - 4) {
      canvas.text(label, Math.min(x + 3, w - textWidth(label) - 4), plotBottom + 7, [148, 163, 184]);
    }
  }

  // 音符块（按音级着色，顶部加一点高光，便于看清换音）
  for (const note of notes) {
    const x0 = xFor(note.start);
    const x1 = Math.max(x0 + 2, xFor(note.end));
    const rowTop = yForRow(note.midi);
    const inset = rowH >= 6 ? 1 : 0;
    const y0 = rowTop + inset;
    const y1 = rowTop + rowH - inset;
    if (y1 - y0 < 1.5) continue;
    const pitchClass = ((note.midi % 12) + 12) % 12;
    const color = PITCH_CLASS_COLORS[pitchClass];
    canvas.fillRect(x0, y0, x1, y1, color, 0.92);
    if (y1 - y0 >= 3) canvas.fillRect(x0, y0, x1, y0 + 1, [255, 255, 255], 0.35);
    if (x1 - x0 >= 4) {
      canvas.vLine(Math.round(x0), y0, y1, [15, 23, 42], 0.55);
      canvas.vLine(Math.round(x1) - 1, y0, y1, [15, 23, 42], 0.55);
    }
  }

  if (!notes.length) {
    centeredText(canvas, 'NO NOTES DETECTED', plotTop + Math.round(plotH / 2) - 7, [100, 116, 139], 2);
  }

  canvas.hLine(plotTop, plotLeft, plotRight, [71, 85, 105], 0.9);
  canvas.hLine(plotBottom, plotLeft, plotRight, [71, 85, 105], 0.9);
  canvas.vLine(plotLeft, plotTop, plotBottom, [71, 85, 105], 0.9);
  canvas.vLine(plotRight, plotTop, plotBottom, [71, 85, 105], 0.9);
  drawTitle(canvas, 'PIANO ROLL');
  return canvas.toPng();
}
