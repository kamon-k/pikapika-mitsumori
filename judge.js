// 判定の計算だけを置く（画面や録音には触らない。node --test で確かめる）
export const SILENT_RMS = 0.0005; // ほぼゼロとみなす音量（約-66dB）
export const SILENT_MIN_SEC = 3;
export const OK_SEC = 5;
export const MID_SEC = 60;
export const EARLY_SEC = 5;       // 予定よりこれ以上早く終えたら「やり直し」
export const HIDDEN_RATIO = 0.8;  // 試験2・3は予定時間の8割以上、画面が隠れていること

const r1 = (n) => Math.round(n * 10) / 10;

/** 1秒ごとの音量（RMS）。最後の0.5秒未満の切れ端は数えない */
export function levelsPerSecond(channels, rate) {
  const len = channels[0]?.length ?? 0;
  const out = [];
  for (let from = 0; from < len; from += rate) {
    const to = Math.min(from + rate, len);
    if (to - from < rate / 2) break;
    let best = 0;
    for (const ch of channels) {
      let sum = 0;
      for (let i = from; i < to; i++) sum += ch[i] * ch[i];
      best = Math.max(best, Math.sqrt(sum / (to - from)));
    }
    out.push(best);
  }
  return out;
}

/** ほぼゼロが3秒以上続いた区間 [{from, to}]（秒） */
export function silentRuns(levels, threshold = SILENT_RMS, minSec = SILENT_MIN_SEC) {
  const runs = [];
  let from = -1;
  for (let i = 0; i <= levels.length; i++) {
    if (i < levels.length && levels[i] < threshold) {
      if (from < 0) from = i;
    } else if (from >= 0) {
      if (i - from >= minSec) runs.push({ from, to: i });
      from = -1;
    }
  }
  return runs;
}

export function markOf(gapSec) {
  return gapSec <= OK_SEC ? '○' : gapSec <= MID_SEC ? '△' : '×';
}

/** 録音していた（はずの）時間 */
export function elapsedSec(s, targetSec) {
  const wall = Math.max(0, (s.endedAt - s.startedAt) / 1000);
  // 勝手に止まった：本来は予定時間まで録れていたはずなので、予定時間で数える
  if (s.reason === 'died') return Math.max(targetSec, wall);
  // ページごと落ちた：開き直すまで。ただし予定時間より先は数えない
  if (s.reason === 'killed') return Math.min(targetSec, wall);
  return wall;
}

/** 画面が隠れていた合計秒数 */
export function hiddenSec(events, from, to) {
  let since = null;
  let total = 0;
  for (const e of [...events].sort((a, b) => a.t - b.t)) {
    const t = Math.min(Math.max(e.t, from), to);
    if (e.type === 'hidden') since ??= t;
    if (e.type === 'visible' && since !== null) { total += t - since; since = null; }
  }
  if (since !== null) total += to - since;
  return total / 1000;
}

/**
 * 1回分の試験の結果。
 * mark: ○ △ × / やり直し（条件を満たしていない） / 判定待ち / 判定できず / 未実施
 */
export function summarize(test, s, events = []) {
  if (!s) return { mark: '未実施', notes: [] };
  if (test.share) {
    const notes = [s.route === 'share' ? '「共有」で受け取り' : 'ファイル選択で受け取り（共有は使っていない）'];
    return { mark: s.playOk === true ? '○' : s.playOk === false ? '×' : '判定待ち', notes };
  }
  if (!s.analysis) return { mark: '判定待ち', notes: [] };
  if (s.analysis.error) return { mark: '判定できず', notes: [`音声を調べられませんでした（${s.analysis.error}）`] };

  const elapsed = r1(elapsedSec(s, test.targetSec));
  const audio = r1(s.analysis.audioSec);
  const lengthGap = r1(Math.max(0, elapsed - audio));
  const silent = silentRuns(s.analysis.levels);
  const silentSec = silent.reduce((n, x) => n + x.to - x.from, 0);
  const gap = r1(lengthGap + silentSec);
  const hidden = r1(hiddenSec(events, s.startedAt, s.endedAt));
  const notes = [];
  let mark = markOf(gap);
  const redo = (why) => { notes.push(why); if (mark !== '×') mark = 'やり直し'; };

  if (s.reason === 'killed') notes.push('録音中にページが閉じた（そこまでを復元）');
  if (s.reason === 'died') notes.push('録音が勝手に止まった（予定時間まで録れたはずとして計算）');

  if (test.selfJudge) {
    if (elapsed < test.targetSec - EARLY_SEC) notes.push('予定より短い録音');
    notes.push('判定は聞き返して自分で選ぶ');
    mark = s.selfMark ?? '判定待ち';
  } else {
    if (elapsed < test.targetSec - EARLY_SEC) redo('予定の時間より早く終わった');
    if (test.needHidden && hidden < test.targetSec * HIDDEN_RATIO) redo('画面を消す・切り替えるのが短かった');
    if (test.id === 1 && hidden > 0) notes.push('途中で画面が隠れた');
    if (test.offline) {
      if (!s.openedOffline) redo('機内モードで開き直していない');
      if (!s.offlineAtStart) redo('電波がある状態で録音した');
      if (s.kept === false) { mark = '×'; notes.push('解除後に録音が残っていなかった'); }
      if (s.netBackAt) notes.push('通信の復帰を検知した（送信はしていない）');
      else if (s.netFail) { mark = '×'; notes.push('通信の復帰を検知できなかった'); }
      else if (mark === '○' || mark === '△') mark = '判定待ち';
    }
  }
  return { mark, elapsed, audio, lengthGap, silent, silentSec, gap, hidden, notes };
}

export function mmss(sec) {
  const n = Math.max(0, Math.floor(sec));
  return `${Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')}`;
}

export function clock(ms) {
  const d = new Date(ms);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
}

/** 音のかたまりが長く届かなかった時間帯（途切れた場所の手がかり。判定には使わない） */
export function lateChunks(times, startedAt, limitMs = 12000) {
  const out = [];
  let prev = startedAt;
  for (const t of times) {
    if (t - prev > limitMs) out.push({ from: (prev - startedAt) / 1000, to: (t - startedAt) / 1000 });
    prev = t;
  }
  return out;
}

const EVENT_NAMES = {
  start: '録音開始', stop: '録音終了', hidden: '画面が隠れた・消えた', visible: '画面に戻った',
  mute: 'マイクがmute（音が来なくなった）', unmute: 'マイクがunmute（音が戻った）', ended: 'マイクがended（切れた）',
  wake: '画面の点けっぱなし：開始', 'wake-release': '画面の点けっぱなし：解除', 'wake-fail': '画面の点けっぱなし：使えなかった',
  offline: '電波なしになった', online: '通信の復帰を検知', freeze: 'ページが凍結された', resume: 'ページの凍結が解けた',
  'save-error': '保存に失敗', 'rec-error': '録音のエラー', recovered: '開き直して復元した',
};
export const eventName = (type) => EVENT_NAMES[type] ?? type;

/** 「結果をコピー」の文字 */
export function buildReport(device, rows, now = Date.now()) {
  const d = new Date(now);
  const out = [
    '【録音の試験 結果】',
    `日時: ${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${clock(now)}`,
    `機種: ${device.model}`, `OS: ${device.os}`, `ブラウザ: ${device.browser}`,
    `開き方: ${device.mode}`, `版: ${device.version}`, '',
  ];
  for (const { test, session: s, summary: r, events = [], late = [], tries = 0 } of rows) {
    out.push(`${test.id}. ${test.title}: ${r.mark}`);
    if (r.elapsed !== undefined) {
      out.push(`  録音していた時間 ${mmss(r.elapsed)}（${r.elapsed}秒） / 残った音声 ${mmss(r.audio)}（${r.audio}秒）`);
      out.push(`  途切れ合計 ${r.gap}秒（長さの差 ${r.lengthGap}秒 + 無音 ${r.silentSec}秒）`);
      if (r.silent.length) out.push(`  無音の区間 ${r.silent.map((x) => `${mmss(x.from)}〜${mmss(x.to)}`).join('、')}`);
      if (late.length) out.push(`  音が届かなかった時間帯 ${late.map((x) => `${mmss(x.from)}〜${mmss(x.to)}`).join('、')}`);
      out.push(`  画面が隠れていた時間 ${mmss(r.hidden)}`);
    }
    if (test.share && s) out.push(`  形式 ${s.fileType || '不明'} / ${Math.round(s.fileSize / 1024)}KB${s.duration ? ` / ${mmss(s.duration)}` : ''}`);
    for (const n of r.notes) out.push(`  ・${n}`);
    if (s?.mic) out.push(`  マイク: ${s.mic}`);
    if (s?.micSettings) out.push(`  マイク設定: ${s.micSettings}`);
    if (tries > 1) out.push(`  （${tries}回目の結果）`);
    for (const e of events) out.push(`  ${clock(e.t)} ${eventName(e.type)}${e.note ? `（${e.note}）` : ''}`);
  }
  return out.join('\n');
}
