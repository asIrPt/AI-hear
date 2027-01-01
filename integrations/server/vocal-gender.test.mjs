import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyVocalGender, readAstSingingEvidence } from './analyze-core.mjs';
import { VOICE_PROFILE, VOICE_PROFILE_VER } from './vocal-construct.mjs';

const labels = (...items) => ({ labels: items.map(([name, score]) => ({ name, score })) });

test('构念表 rev 已升到 rev3，阈值与置信度参数齐全', () => {
  assert.equal(VOICE_PROFILE.rev, 3);
  assert.equal(VOICE_PROFILE_VER, 'rev3');
  assert.equal(VOICE_PROFILE.maleFloorMaxHz, 150);
  assert.equal(VOICE_PROFILE.femaleFloorMinHz, 195);
  assert.equal(VOICE_PROFILE.genderConfidenceMin, 0.5);
  assert.equal(VOICE_PROFILE.genderConfidenceSpanSemitones, 12);
});

test('读取 AST 歌声性别标签：只认 Male/Female singing，缺失保留 null 不当作 0', () => {
  const empty = readAstSingingEvidence(null);
  assert.deepEqual(empty, { male: null, female: null });
  const onlyMale = readAstSingingEvidence(labels(['Male singing', 0.2921], ['Hands', 0.27]));
  assert.equal(onlyMale.male, 0.2921);
  assert.equal(onlyMale.female, null);
  const both = readAstSingingEvidence(
    labels(['Female singing', 0.31], ['Male singing', 0.12], ['Female singing', 0.22]),
  );
  assert.equal(both.male, 0.12);
  assert.equal(both.female, 0.31);
  const bad = readAstSingingEvidence({ labels: [{ name: 'Male singing', score: 'x' }, { name: 'Female singing', score: 0.2 }] });
  assert.equal(bad.male, null);
  assert.equal(bad.female, 0.2);
});

test('音高判定输出“听起来偏……”，置信度按距边界半音数映射，不再输出确定性别词', () => {
  const male = classifyVocalGender({ floorHz: 109.9 });
  assert.equal(male.gender, '听起来偏男声');
  assert.equal(male.genderConfidence, 0.72);
  assert.notEqual(male.gender, '男声');
  assert.equal(male.astRelation, 'not-applicable');

  const female = classifyVocalGender({ floorHz: 261.6 });
  assert.equal(female.gender, '听起来偏女声');
  assert.equal(female.genderConfidence, 0.71);
  assert.notEqual(female.gender, '女声');

  // 贴合边界时置信度接近 0.5，强调只是弱印象
  const edge = classifyVocalGender({ floorHz: 195.9 });
  assert.equal(edge.gender, '听起来偏女声');
  assert.ok(edge.genderConfidence >= 0.5 && edge.genderConfidence <= 0.51);
  // 离边界一个八度封顶为 1
  const low = classifyVocalGender({ floorHz: 75 });
  assert.equal(low.genderConfidence, 1);
});

test('重叠区 / 说唱念白 / 双音区交替过半 → 中性/未定，置信度为 null', () => {
  for (const floorHz of [150, 170, 195]) {
    const res = classifyVocalGender({ floorHz });
    assert.equal(res.gender, '中性/未定');
    assert.equal(res.genderConfidence, null);
  }
  const spoken = classifyVocalGender({ floorHz: 109.9, spoken: true });
  assert.equal(spoken.gender, '中性/未定');
  assert.equal(spoken.genderConfidence, null);
  const dual = classifyVocalGender({ floorHz: 109.9, dualRegisterShare: 0.5 });
  assert.equal(dual.gender, '中性/未定');
  assert.equal(dual.genderConfidence, null);
  assert.equal(dual.dualDowngrade, true);
});

test('回归：《Cold as Ice》高音区男声 floor=G3 195.9Hz，AST Male singing 反证后降级未定', () => {
  // 数值来自真实 8790 /vocal 结果：p01 人声轨 labels 最高项 Male singing 0.2921，前 6 无 Female singing
  const res = classifyVocalGender({
    floorHz: 195.9,
    stemInstruments: labels(
      ['Male singing', 0.2921],
      ['Hands', 0.2712],
      ['Silence', 0.2689],
      ['Rapping', 0.2317],
      ['Beep, bleep', 0.1532],
      ['Bellow', 0.1344],
    ),
  });
  assert.equal(res.pitchVerdict, '听起来偏女声');
  assert.equal(res.astRelation, 'conflicts');
  assert.equal(res.astConflict, true);
  assert.equal(res.gender, '中性/未定');
  assert.equal(res.genderConfidence, null);
});

test('回归：《The Struggle》floor=A2 109.9Hz，AST Male singing 同向，保留偏男声与置信度', () => {
  const res = classifyVocalGender({
    floorHz: 109.9,
    stemInstruments: labels(
      ['Silence', 0.7085],
      ['Patter', 0.3366],
      ['Writing', 0.2381],
      ['Male singing', 0.2163],
      ['Male speech, man speaking', 0.1331],
      ['Inside, small room', 0.0727],
    ),
  });
  assert.equal(res.astRelation, 'agrees');
  assert.equal(res.gender, '听起来偏男声');
  assert.equal(res.genderConfidence, 0.72);
});

test('AST 只做反证不改判：同向女声保留、冲突女声降级、音高未定不因标签改判', () => {
  const agreesFemale = classifyVocalGender({
    floorHz: 261.6,
    stemInstruments: labels(['Female singing', 0.35], ['Male singing', 0.08]),
  });
  assert.equal(agreesFemale.astRelation, 'agrees');
  assert.equal(agreesFemale.gender, '听起来偏女声');
  assert.equal(agreesFemale.genderConfidence, 0.71);

  const conflictsFemale = classifyVocalGender({
    floorHz: 261.6,
    stemInstruments: labels(['Male singing', 0.3], ['Female singing', 0.1]),
  });
  assert.equal(conflictsFemale.astRelation, 'conflicts');
  assert.equal(conflictsFemale.gender, '中性/未定');
  assert.equal(conflictsFemale.genderConfidence, null);

  const overlapWithMaleLabel = classifyVocalGender({
    floorHz: 170,
    stemInstruments: labels(['Male singing', 0.4]),
  });
  assert.equal(overlapWithMaleLabel.gender, '中性/未定');
  assert.equal(overlapWithMaleLabel.genderConfidence, null);
  assert.equal(overlapWithMaleLabel.astRelation, 'not-applicable');

  // 同侧标签缺失、对侧标签出现且更高 → 视为反证（保守降级）
  const missingSameSide = classifyVocalGender({
    floorHz: 109.9,
    stemInstruments: labels(['Female singing', 0.2]),
  });
  assert.equal(missingSameSide.astRelation, 'conflicts');
  assert.equal(missingSameSide.gender, '中性/未定');
});

test('AST 无歌声性别标签（或无 stemInstruments）时退回纯音高判断', () => {
  const noLabels = classifyVocalGender({ floorHz: 109.9, stemInstruments: labels(['Hands', 0.27]) });
  assert.equal(noLabels.gender, '听起来偏男声');
  assert.equal(noLabels.genderConfidence, 0.72);
  assert.equal(noLabels.astRelation, 'not-applicable');

  const femaleNoLabels = classifyVocalGender({ floorHz: 195.9, stemInstruments: null });
  assert.equal(femaleNoLabels.gender, '听起来偏女声');
  assert.ok(femaleNoLabels.genderConfidence <= 0.51);
});
