/**
 * 声部构念表：分位点、阈值、音区边界都写在这里并标出处。
 * 改任何一个数字都要升 rev；结果里带 `voiceProfileRev`，能判断结论是哪一版判据给的。
 *
 * 纪律：不允许为了让某一首曲子判对而挪阈值或换分位点——
 * 那只是把阈值藏到统计量后面，同一个病会换个地方复发。
 * 数字只能由「声部音域惯例」或「音名锚点」推出，不能由某首曲子的观测值反推。
 */

export const VOICE_PROFILE = Object.freeze({
  rev: 3,
  /**
   * 音区下限取 5% 分位。2% 分位容易被单帧倍频/气息噪声拉低，
   * 5% 表示“确实稳定唱到过的最低音”。分位点只由抗离群决定，不随曲目调整。
   */
  floorPercentile: 0.05,
  /** 音域上下界取 2%/98% 分位：只作描述，不参与声部判定 */
  rangePercentile: 0.02,
  /**
   * 声部阈值（Hz），出处是声部音域惯例里的锚点音名：
   *   男高音（tenor）常用最低音约 C3 = 130.8 Hz
   *   女低音（contralto）常用最低音约 E3 = 164.8 Hz
   * floor < 150 Hz（≈D3，男高音最低音上方一个半音）→ 听起来偏男声；
   * floor > 195 Hz（≈G3，女低音最低音上方约三个半音）→ 听起来偏女声；
   * 150–195 Hz 是两性都可能出现的重叠区，一律输出未定，不硬判。
   * 这只是按音区下限给的“听起来偏……”印象，不是性别鉴定；还须过 AST 标签反证（见 vocal.gender_cast）。
   */
  maleFloorMaxHz: 150,
  femaleFloorMinHz: 195,
  /**
   * 声部置信度（启发式，不是校准概率）：由 floor 距判定边界的音程距离线性映射。
   * 边界上 = genderConfidenceMin（0.5），离边界 genderConfidenceSpanSemitones（12 半音 = 一个八度）时到 1.0。
   * 只描述音高证据强弱；被 AST 标签反证或双音区/说唱降级时置信度为空。
   */
  genderConfidenceMin: 0.5,
  genderConfidenceSpanSemitones: 12,
  /**
   * 音区边界（Hz）用音名锚点 A3 = 220、A4 = 440，不随曲目移动。
   * 不用“按本曲音域切三分”：那会让边界跟着数据跑，同一段人声换首歌就换标签。
   */
  registerLowMaxHz: 220,
  registerHighMinHz: 440,
  /** 有声占比低于此值的窗口算无人声 */
  minVoicedRatio: 0.2,
  /**
   * 整轨「有没有人声」的门槛，分母只数发声帧（过静音阈值的帧），
   * 不是全曲帧数——静音帧根本不参与音高检测，把它们算进分母，
   * 等于用「素材里有多少停顿」来否证人声：3 秒语音、前奏长的歌都会被误判成没有人声。
   * 数值与窗口级 minVoicedRatio 取同一个数：同一个量在不同粒度用同一把尺，
   * 分岔就得多编一个理由。
   */
  minTrackVoicedShare: 0.2,
  /**
   * 双音区交替：同一窗口出现两个音高簇（相距 7–16 半音，排除 11–13 的八度关系），
   * 各占 ≥ 20%，且窗内交替 ≥ 4 次。只说明“这里有两个高度在来回切换”，
   * 不声称两个人在唱——单靠基频无法排除“旋律在两个和弦音之间往返”。
   */
  dualRegisterMinShare: 0.2,
  dualRegisterMinGapSemitones: 7,
  dualRegisterMaxGapSemitones: 16,
  octaveLikeMinSemitones: 11,
  octaveLikeMaxSemitones: 13,
  dualRegisterMinAlternations: 4,
  /**
   * 双音区交替覆盖过半窗口时，单一性别结论不成立：
   * 此时 floor 只反映其中较低的那个声部，直接给男声/女声都会误导。
   */
  dualRegisterUndecidedShare: 0.5,
  /**
   * 说唱/念白判定：音高稳定段占比。
   * 判据由两个音乐定义构成，不由样本拟合：
   *   ±50 音分 = 四分之一音，是“同一个音”的常用容差；
   *   0.3 秒 = 100 BPM 下的一个八分音符，是“撑住一个音”的最短时长。
   * 演唱把音撑住若干拍，说唱每个音节只有一两帧、音高一直在动。
   * 不能用“有声/无声”分句：帧长 128 ms 里本来就装着音节，轨迹几乎不会掉下去。
   * 分界取半数：一半以上的有声时长撑不住一个音，就不再按演唱处理。
   * 实测参考：说唱 33%、合成女声 84%——两侧都离 0.5 很远，不是贴着某首定出来的。
   */
  sustainMinSec: 0.3,
  stableToleranceSemitones: 0.5,
  spokenMaxStableShare: 0.5,
});

/** 构念清单：只登记能落到数值或判定标签的量，knownFailure 写失效方向。 */
export const VOICE_CONSTRUCTS = Object.freeze([
  {
    id: 'vocal.availability',
    unit: 'ratio 0-1',
    series: 'pitch.timeline（只含过静音阈值的帧）里 voiced 帧的占比',
    formula: 'voicedFrames / activeFrames < VOICE_PROFILE.minTrackVoicedShare → 未检测到明显人声',
    source: '与窗口级 minVoicedRatio(0.2) 取同一个数：同一个量在不同粒度用同一把尺，不由单个样本反推',
    knownFailure: [
      '持续噪声/乐器串音的基频清晰度若足够高，仍可能被判为有人声',
      '只说「没有稳定基频」，不能证明「一定没有人声」：气声、耳语、极端沙哑会推翻这条判断',
    ],
  },
  {
    id: 'vocal.floor_hz',
    unit: 'Hz',
    series: 'pitch.timeline[].frequency（clarity 筛选后）的 5% 分位',
    formula: 'percentile(voiced frames, VOICE_PROFILE.floorPercentile)',
    source: '声部音域惯例：男高音最低音约 C3(130.8 Hz)、女低音最低音约 E3(164.8 Hz)',
    knownFailure: [
      'Demucs 分离不干净时低音区会混入贝斯/低音提琴，floor 被拉低而偏男声',
      '只用假声、从不落回胸声的男声，floor 会落在重叠区，只能输出未定',
      '整曲都在高音区时，floor 反映的是编曲写法而非声部：高音区男声可能越过 195 Hz 被判偏女声（rev3 用 AST 标签反证兜底）',
      '耳语、气声、烟嗓会让基频检测跳八度或漏帧，floor 被抬高',
      '孩子、伪音（男唱女声/女唱男声）与多人叠唱时，音高与音色线索都不再指向单一说话人声部',
    ],
  },
  {
    id: 'vocal.gender_cast',
    unit: 'label + confidence 0-1',
    series: 'floorHz（5% 分位）判定 + /vocal 返回的 stemInstruments.labels（Male singing / Female singing）',
    formula:
      'floor<150→听起来偏男声；floor>195→听起来偏女声；150–195→中性/未定；' +
      '若音高结论与 AST 歌声性别标签相反（对侧标签在返回标签中出现且分值高于同侧，缺失按 0）→中性/未定（只否决，不反向改判）；' +
      '双音区交替过半或说唱/念白→中性/未定；' +
      '置信度 = 0.5 + 0.5 × min(1, 距判定边界音程 / 12)，未定时为 null',
    source:
      '边界音程=floor 到 150/195 Hz 阈值的半音距离（一个八度封顶）；AST 标签来自已有 AudioSet AST 人声轨分类，不额外加模型',
    knownFailure: [
      'AST 看的不只是音高，还有音色与共鸣；但唱歌、耳语、孩子、伪音、烟嗓或多人叠在一起时，Male/Female singing 标签本身也容易翻车',
      '只把 AST 当作反证（冲突时降级为未定），不会用标签强行改判；因此与音高冲突的正确男声/女声会被保守地报成未定',
      '置信度是音高证据强弱的启发式映射，不是校准过的概率；只输出“听起来偏男声/女声”，不是性别鉴定',
    ],
  },
  {
    id: 'vocal.register',
    unit: 'Hz',
    series: 'windows[].medianHz',
    formula: '< 220 低音区 / 220–440 中音区 / ≥ 440 高音区',
    source: '音名锚点 A3 = 220 Hz、A4 = 440 Hz',
    knownFailure: [
      '只描述音高位置，不描述声部：同一个人在主歌与副歌会落在不同音区',
      '和声堆叠时窗口中位音高由最响的那条旋律决定',
    ],
  },
  {
    id: 'vocal.dual_register',
    unit: 'count',
    series: 'windows[].type = 双音区交替',
    formula: '两簇各 ≥ 20%、相距 7–16 半音（排除 11–13）、窗内交替 ≥ 4 次',
    source: '基频的时间分布，仅描述现象',
    knownFailure: [
      '基频无法区分“两个人”与“一个人在两和弦音之间往返”，所以不再输出“合唱”',
      '和声堆叠里 Demucs 只留一部分时，交替次数可能低于阈值而漏检',
    ],
  },
  {
    id: 'vocal.style',
    unit: 'ratio 0-1',
    series: 'stableShare（±50 音分内保持 ≥0.3 秒的有声时长占比）',
    formula: 'stableShare < VOICE_PROFILE.spokenMaxStableShare → 说唱/念白',
    source: '±50 音分=四分之一音（同音容差）；0.3 秒=100 BPM 的八分音符（撑住一个音的最短时长）',
    knownFailure: [
      '念白式民谣、朗诵配乐会被判成说唱',
      '反向失效：melodic rap 拖长尾音会被判成演唱，回到音区判据',
      '颤音幅度超过 ±50 音分的歌手，稳定段会被自己的颤音切断，可能误判成说唱',
    ],
  },
]);

export const VOICE_PROFILE_VER = `rev${VOICE_PROFILE.rev}`;
