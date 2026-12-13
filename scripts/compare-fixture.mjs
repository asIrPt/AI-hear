#!/usr/bin/env node
/**
 * 真实曲目夹具：断言可复现的结构，不把 high/low 分类或换手总数写进断言。
 *
 * 默认断言（质心绝对表示）：
 *   1. 存在一个 decidable 交接，时间落在 --at ± --window（默认 104 ± 10）
 *   2. 方向为 --from b → --to a（默认）
 *   3. 该交接的 incoming 段（交叉之后那一段）标 censored: end
 *   4. 该段 mean / mde ≥ --min-ratio（默认 1.5）
 *
 * 用法：
 *   node scripts/compare-fixture.mjs --a 文件A --b 文件B
 *   node scripts/compare-fixture.mjs --a A --b B --at 104 --window 10 --min-ratio 1.5
 *
 * 只依赖 analyze-core（ffmpeg）与 compare-core，不经过 8787，换了机器只要有这两个文件就能跑。
 */
import { readFile } from 'node:fs/promises';
import { analyzeBuffer } from '../integrations/server/analyze-core.mjs';
import { buildArtifact, compareArtifacts, TOLERANCE } from '../integrations/server/compare-core.mjs';

const args = process.argv.slice(2);
function option(name, fallback = null) {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : fallback;
}

const fileA = option('a');
const fileB = option('b');
const construct = option('construct', 'spectral.centroid_hz');
const expectedFrom = option('from', 'b');
const expectedTo = option('to', 'a');
const expectedCensored = option('censored', 'end');
const at = Number(option('at', 104));
const window = Number(option('window', 10));
const minRatio = Number(option('min-ratio', 1.5));

if (!fileA || !fileB) {
  console.error('用法: node scripts/compare-fixture.mjs --a <文件A> --b <文件B> [--at 104] [--window 10] [--min-ratio 1.5]');
  process.exit(2);
}

const checks = [];
function check(name, pass, detail = '') {
  checks.push({ name, pass, detail });
}

async function artifactOf(file) {
  const buffer = await readFile(file);
  const { analysis } = await analyzeBuffer({ buffer, filename: file, lrc: '', asr: false });
  return buildArtifact(analysis);
}

const step = Number(option('step', 5));
try {
  const a = await artifactOf(fileA);
  const b = await artifactOf(fileB);
  const result = compareArtifacts(a, b);
  const metric = result.metrics[construct];
  check('构件可用', Boolean(metric && metric.absolute), construct);
  if (metric && metric.absolute) {
    const absolute = metric.absolute;
    const crossing = absolute.crossings.find(
      (item) => item.decidable === true && Math.abs(item.time - at) <= window + 1e-6,
    );
    check(
      `存在 decidable 交接，时间落在 ${at} ± ${window}`,
      Boolean(crossing),
      JSON.stringify(absolute.crossings),
    );

    if (crossing) {
      check('交接方向正确', crossing.from === expectedFrom && crossing.to === expectedTo, `${crossing.from}->${crossing.to}`);
      const incoming = absolute.segments
        .filter((segment) => segment.leader === crossing.to && segment.start >= crossing.time - step - 1e-6)
        .sort((left, right) => left.start - right.start)[0];
      check('交接有对应的 incoming 段', Boolean(incoming), JSON.stringify(absolute.segments));
      if (incoming) {
        check('incoming 段标注了边界截断', incoming.censored === expectedCensored, `censored=${incoming.censored}`);
        const ratio = incoming.mde > 0 ? incoming.mean / incoming.mde : Infinity;
        check(
          `incoming 段 mean/mde ≥ ${minRatio}`,
          ratio >= minRatio,
          `mean=${incoming.mean} mde=${incoming.mde} ratio=${Number(ratio.toFixed(3))}`,
        );
      }
    }

    // 结构一致性：交接只能由相邻段 leader 变化产生，顺序与段链一一对应
    const expected = [];
    for (let i = 1; i < absolute.segments.length; i += 1) {
      const before = absolute.segments[i - 1].leader;
      const after = absolute.segments[i].leader;
      if (before !== after) expected.push(`${before}->${after}`);
    }
    const actual = absolute.crossings.map((item) => `${item.from}->${item.to}`);
    check(
      '交接与相邻段一致',
      JSON.stringify(expected) === JSON.stringify(actual),
      JSON.stringify({ expected, actual }),
    );
  }

  const failed = checks.filter((item) => !item.pass);
  console.log(
    JSON.stringify(
      {
        ok: failed.length === 0,
        tolerance: { rev: TOLERANCE.rev },
        assertion: { construct, at, window, from: expectedFrom, to: expectedTo, censored: expectedCensored, minRatio },
        checks,
      },
      null,
      2,
    ),
  );
  process.exit(failed.length === 0 ? 0 : 1);
} catch (err) {
  console.error(JSON.stringify({ ok: false, error: err && err.message ? err.message : String(err) }));
  process.exit(1);
}
