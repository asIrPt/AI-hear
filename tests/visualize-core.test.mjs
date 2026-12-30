import test from 'node:test';
import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';
import {
  renderPitchTrack,
  renderPianoRoll,
  normalizeVisualTypes,
} from '../integrations/server/visualize-core.mjs';

function parsePng(image) {
  assert.equal(image.mimeType, 'image/png');
  const buffer = Buffer.from(image.base64, 'base64');
  assert.deepEqual(
    [...buffer.subarray(0, 8)],
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  );
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  const idats = [];
  let offset = 8;
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    if (type === 'IDAT') idats.push(buffer.subarray(offset + 8, offset + 8 + length));
    offset += 12 + length;
    if (type === 'IEND') break;
  }
  const raw = inflateSync(Buffer.concat(idats));
  const stride = width * 3 + 1;
  const pixel = (x, y) => {
    const start = y * stride + 1 + x * 3;
    return [raw[start], raw[start + 1], raw[start + 2]];
  };
  return { width, height, bytes: buffer.length, pixel };
}

test('normalizeVisualTypes：别名归一化并拒绝未知类型', () => {
  assert.deepEqual(normalizeVisualTypes(['piano_roll', 'PITCH', 'spectrogram']), [
    'pianoRoll',
    'pitch',
    'spectrogram',
  ]);
  assert.deepEqual(normalizeVisualTypes(undefined), ['spectrogram', 'pitch', 'pianoRoll']);
  assert.throws(() => normalizeVisualTypes(['waveform']), /不支持的图像类型/);
});

test('音高轨迹：画出有效 PNG，空数据也能出图', () => {
  const timeline = [];
  for (let i = 0; i < 120; i++) {
    const time = i * 0.1 + 0.05;
    timeline.push({
      time,
      midi: 60 + Math.sin(i / 10) * 4,
      voiced: i % 30 !== 29,
    });
  }
  const analysis = { duration: 12, pitch: { timeline } };
  const image = parsePng(renderPitchTrack(analysis, { width: 640, height: 320 }));
  assert.equal(image.width, 640);
  assert.equal(image.height, 320);
  assert.ok(image.bytes > 2000, `PNG 过小：${image.bytes}`);

  let cyan = 0;
  for (let y = 28; y < 294; y++) {
    for (let x = 48; x < 628; x += 2) {
      const [r, g, b] = image.pixel(x, y);
      if (b > 200 && g > 150 && r < 180) cyan++;
    }
  }
  assert.ok(cyan > 50, `没有画出音高线像素：${cyan}`);

  const empty = parsePng(renderPitchTrack({ duration: 5, pitch: { timeline: [] } }, { width: 640, height: 320 }));
  assert.equal(empty.width, 640);
  assert.ok(empty.bytes > 500);
});

test('钢琴卷帘：音符画在对应时间与音高行上', () => {
  const analysis = {
    duration: 8,
    melody: {
      notes: [
        { start: 0, end: 2, midi: 60, note: 'C4' },
        { start: 2, end: 4, midi: 64, note: 'E4' },
        { start: 4, end: 6, midi: 67, note: 'G4' },
        { start: 6, end: 7.5, midi: 72, note: 'C5' },
      ],
    },
  };
  const image = parsePng(renderPianoRoll(analysis, { width: 640, height: 320 }));
  assert.equal(image.width, 640);
  assert.equal(image.height, 320);
  assert.ok(image.bytes > 2000, `PNG 过小：${image.bytes}`);

  // C4 块：x 在 0~2 秒之间，落在卷帘下半部（音域自动取了 54..78，C4 的行大约在 y=216~227）
  const [r, g, b] = image.pixel(100, 222);
  assert.ok(r > 180 && g < 170 && b < 170, `C4 音符块颜色异常：${r},${g},${b}`);
  // 上方空白处应仍是深色背景
  const [br, bg, bb] = image.pixel(100, 45);
  assert.ok(br < 40 && bg < 50 && bb < 60, `背景颜色异常：${br},${bg},${bb}`);

  const empty = parsePng(renderPianoRoll({ duration: 4, melody: { notes: [] } }, { width: 640, height: 320 }));
  assert.equal(empty.width, 640);
  assert.ok(empty.bytes > 500);
});
