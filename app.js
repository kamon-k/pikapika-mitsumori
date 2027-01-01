import * as db from './db.js';
import { TESTS as BASE } from './tests.js';
import { summarize, levelsPerSecond, SILENT_RMS, buildReport, eventName, lateChunks, mmss, clock } from './judge.js';

// 自動テストのときだけ時間を短くできる（ふつうに開いたときは何も起きない）
const TESTS = BASE.map((t) => ({ ...t, targetSec: globalThis.__TEST_TARGET_SEC__?.[t.id] ?? t.targetSec }));
const testOf = (id) => TESTS.find((t) => t.id === id);

const CHUNK_MS = 5000;
const HIDDEN_GRACE_SEC = 60; // 画面が隠れたままなら、予定時間のこの秒数あとで自動終了
const main = document.getElementById('main');
const toastBox = document.getElementById('toast');
const openedOffline = !navigator.onLine;

let step = 'intro';       // intro / prep / 1〜6 / result
let savedStep = null;     // 前回の続き
let phase = 'ready';      // ready / starting / recording / working
let sessions = [];
let rec = null;           // 録音中の道具一式
let notice = '';          // 画面上部のお知らせ
let errorText = '';
let confirming = '';      // 2回押しで確定するボタン
let installEvent = null;
let offlineReady = false;
let version = '不明';
let device = { model: '不明', os: '不明', browser: '不明' };
let copyText = '';
let blobUrl = null;
let drawNo = 0;

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const btn = (act, label, cls = '', extra = '') => `<button type="button" data-act="${act}" class="${cls}" ${extra}>${label}</button>`;
const latest = (id) => sessions.filter((s) => s.test === id && s.state !== 'recording').sort((a, b) => b.startedAt - a.startedAt)[0];

let toastTimer;
function toast(text) {
  toastBox.textContent = text;
  toastBox.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastBox.hidden = true; }, 4000);
}

// ---------- 録音 ----------

/** 録音は同時に1つだけ。別の画面で録音中かどうかもこれで分かる */
function takeLock() {
  return new Promise((ok) => {
    navigator.locks.request('recording-test', { ifAvailable: true }, (lock) => {
      if (!lock) { ok(null); return undefined; }
      return new Promise((release) => ok(release));
    });
  });
}

function log(type, note = '') {
  if (!rec) return;
  const p = db.addEvent({ sid: rec.s.id, t: Date.now(), type, note }).catch(() => {});
  rec.pending.add(p);
  p.finally(() => rec?.pending.delete(p));
}

const MIC_ERRORS = {
  NotAllowedError: 'マイクが許可されていません。アドレスの左の印（またはアプリの長押し→アプリ情報→権限）から、マイクを「許可」にしてください。',
  NotFoundError: 'マイクが見つかりません。',
  NotReadableError: 'マイクを使えません。通話や録音アプリなど、マイクを使っているアプリを閉じてください。',
};

async function startRecording(test) {
  phase = 'starting'; errorText = ''; notice = ''; confirming = '';
  render();
  let stream;
  let release;
  try {
    release = await takeLock();
    if (!release) throw new Error('別の画面で録音中です。そちらを先に終わらせてください。');
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: true },
    });
    const track = stream.getAudioTracks()[0];
    const type = 'audio/webm;codecs=opus';
    const mr = new MediaRecorder(stream, { audioBitsPerSecond: 48000, ...(MediaRecorder.isTypeSupported(type) && { mimeType: type }) });
    const st = track.getSettings?.() ?? {};
    const s = {
      id: db.newId(), test: test.id, state: 'recording', startedAt: Date.now(), endedAt: null, reason: null,
      mime: mr.mimeType || type, mic: track.label || '名前なし',
      micSettings: `${st.sampleRate ?? '?'}Hz 雑音除去:${st.noiseSuppression ? '入' : '切'} 自動音量:${st.autoGainControl ? '入' : '切'}`,
      openedOffline, offlineAtStart: !navigator.onLine,
    };
    await db.putSession(s);
    rec = { s, test, mr, stream, release, seq: 0, pending: new Set(), sound: '', wasHidden: false, saveError: false, finishing: false };

    track.onmute = () => log('mute');
    track.onunmute = () => log('unmute');
    track.onended = () => log('ended');
    mr.onerror = (e) => log('rec-error', e.error?.name ?? '');
    mr.ondataavailable = (e) => { if (e.data.size) saveChunk(rec, e.data); };
    const started = new Promise((ok) => { mr.onstart = ok; });
    const stopped = new Promise((ok) => { mr.onstop = ok; });
    rec.stopped = stopped;
    mr.start(CHUNK_MS);
    await Promise.race([started, stopped]);
    s.startedAt = Date.now();
    await db.putSession(s);
    log('start');
    if (document.hidden) log('hidden');
    // 頼んでいないのに止まったとき
    const mine = rec;
    stopped.then(() => { if (rec === mine) finish('died'); });

    if (test.wake) keepAwake();
    history.pushState({ rec: true }, '');
    phase = 'recording';
    rec.timer = setInterval(tick, 500);
    render();
  } catch (e) {
    stream?.getTracks().forEach((t) => t.stop());
    release?.();
    const broken = rec;
    rec = null;
    if (broken) { await recover().catch(() => {}); }
    phase = 'ready';
    errorText = MIC_ERRORS[e.name] ?? e.message ?? String(e);
    render();
  }
}

function saveChunk(r, blob) {
  const seq = r.seq++;
  const p = db.addChunk({ sid: r.s.id, seq, t: Date.now(), blob })
    .then(() => { if (seq === 0) checkSound(r, blob); })
    .catch((e) => {
      r.saveError = true;
      log('save-error', e?.name ?? '');
      paintRecording();
    });
  r.pending.add(p);
  p.finally(() => r.pending.delete(p));
  tick();
}

/** 最初の5秒に音が入っているかを見て、10分の無駄足を防ぐ */
async function checkSound(r, blob) {
  try {
    const { levels } = await analyze(blob);
    r.sound = levels.some((v) => v >= SILENT_RMS) ? 'ok' : 'silent';
  } catch { r.sound = 'unknown'; }
  paintRecording();
}

async function keepAwake() {
  const r = rec;
  if (!r || document.hidden) return;
  try {
    const w = await navigator.wakeLock.request('screen');
    if (rec !== r || r.finishing) { w.release(); return; }
    r.wake = w;
    log('wake');
    w.addEventListener('release', () => log('wake-release'));
  } catch (e) { r.wakeFailed = true; log('wake-fail', e.name); paintRecording(); }
}

function tick() {
  if (!rec || phase !== 'recording' || rec.finishing) return;
  const past = (Date.now() - rec.s.startedAt) / 1000 - rec.test.targetSec;
  if (past >= (document.hidden ? HIDDEN_GRACE_SEC : 0)) { finish('auto'); return; }
  paintRecording();
}

async function finish(reason) {
  const r = rec;
  if (!r || r.finishing) return;
  r.finishing = true;
  clearInterval(r.timer);
  r.s.endedAt = Date.now();
  r.s.reason = reason;
  phase = 'working';
  render();
  log('stop', { auto: '時間になった', user: '自分で押した', died: '勝手に止まった' }[reason]);
  if (r.mr.state !== 'inactive') r.mr.stop();
  await Promise.race([r.stopped, new Promise((ok) => setTimeout(ok, 5000))]);
  r.stream.getTracks().forEach((t) => t.stop());
  r.wake?.release().catch(() => {});
  while (r.pending.size) await Promise.allSettled([...r.pending]);
  rec = null;
  r.s.state = 'stopped';
  try {
    await db.putSession(r.s);
  } catch (e) { errorText = `結果を保存できませんでした（${e.name}）。スマホの空き容量を確かめてください。`; }
  sessions = [...sessions.filter((x) => x.id !== r.s.id), r.s];
  r.release();
  if (history.state?.rec) history.back();
  await examine(r.s);
  phase = 'ready';
  render();
}

// ---------- 調べる ----------

async function audioOf(s) {
  if (s.file) return s.file;
  return new Blob((await db.chunksOf(s.id)).map((c) => c.blob), { type: s.mime });
}

/** 保存された音声を実際に解凍して、本当の長さと1秒ごとの音量を出す */
async function analyze(blob) {
  const ctx = new OfflineAudioContext(1, 1, 16000);
  const buf = await ctx.decodeAudioData(await blob.arrayBuffer());
  const ch = Array.from({ length: buf.numberOfChannels }, (_, i) => buf.getChannelData(i));
  return { audioSec: buf.duration, levels: levelsPerSecond(ch, buf.sampleRate) };
}

async function examine(s) {
  try {
    s.state = 'stopped';
    s.examining = true;
    await db.putSession(s);
    const blob = await audioOf(s);
    s.bytes = blob.size;
    s.analysis = blob.size ? await analyze(blob) : { audioSec: 0, levels: [] };
  } catch (e) { s.analysis = { error: e.name || String(e) }; }
  s.state = 'done';
  s.examining = false;
  await db.putSession(s).catch((e) => { errorText = `結果を保存できませんでした（${e.name}）。`; });
  await checkNetBack();
}

/** 前回、録音の途中で閉じた物を復元する */
async function recover() {
  sessions = await db.allSessions();
  for (const s of sessions.filter((x) => x.state === 'recording' || x.state === 'stopped')) {
    if (s.state === 'recording') {
      s.reason = 'killed';
      s.endedAt = Date.now();
      await db.addEvent({ sid: s.id, t: s.endedAt, type: 'recovered', note: '' });
    }
    if (s.examining) {
      // 調べている最中にページが落ちた。開くたびに落ち続けないよう、自動では調べ直さない
      s.analysis = { error: '調べている途中でページが閉じた' };
      s.state = 'done';
      s.examining = false;
      await db.putSession(s);
      continue;
    }
    await examine(s);
    if (s.reason === 'killed') {
      savedStep = s.test;
      notice = `録音の途中でページが閉じていました。そこまでの録音 ${mmss(s.analysis.audioSec ?? 0)} を復元しました（試験${s.test}）。`;
    }
  }
}

/** 試験4：通信が戻ったことと、録音が残っていることを確かめる（送信はしない） */
async function checkNetBack() {
  const s = latest(4);
  if (!s?.analysis || s.netBackAt || !s.offlineAtStart || !navigator.onLine) return false;
  s.netBackAt = Date.now();
  s.netFail = false;
  const size = (await audioOf(s)).size;
  s.kept = size > 0 && size === s.bytes;
  await db.addEvent({ sid: s.id, t: s.netBackAt, type: 'online', note: '' });
  await db.putSession(s);
  return true;
}

// ---------- 画面 ----------

function paintRecording() {
  if (!rec || phase !== 'recording') return;
  const past = (Date.now() - rec.s.startedAt) / 1000;
  const set = (id, text) => { const el = document.getElementById(id); if (el && el.textContent !== text) el.textContent = text; };
  set('left', mmss(Math.ceil(Math.max(0, rec.test.targetSec - past))));
  set('sound', rec.saveError ? '⚠ 保存に失敗しています。スマホの空き容量を確かめてください'
    : { '': '音を確かめています…（5秒ほど）', ok: '✓ 音が入っています', silent: '⚠ 音がほとんど入っていません。テレビの音量やマイクを確かめてください', unknown: '録音しています' }[rec.sound]);
  set('during', rec.wakeFailed ? '⚠ 画面を点けっぱなしにできませんでした。省電力モードを切るか、ときどき画面に触って消えないようにしてください。'
    : rec.wasHidden && rec.test.back ? rec.test.back : rec.test.during);
}

const markClass = (m) => ({ '○': 'ok', '△': 'mid', '×': 'ng' }[m] ?? 'na word');
const safetyNote = '<b>試験は停車中か家で。<br>運転中は画面を見ない・触らない。</b>';
const wipeButton = () => (confirming === 'wipe'
  ? `<div class="box bad"><p>録音と結果を<b>全部消します</b>。元に戻せません。</p></div>${btn('wipe', '本当に全部消す', 'danger main')}${btn('cancel', 'やめる')}`
  : btn('ask-wipe', '全部消す', 'danger'));

function viewIntro() {
  return `<h1>録音の試験</h1>
    <div class="box warn"><p>${safetyNote}</p></div>
    <p>スマホのブラウザで録音が途切れないかを、6つの試験で確かめます。</p>
    <p>音声は<b>このスマホの中だけ</b>に保存します。外には送りません。</p>
    ${btn('begin', savedStep ? '分かった。続きから' : '分かった。始める', 'main')}
    ${savedStep ? btn('go-result', '結果を見る') : ''}
    ${sessions.length ? wipeButton() : ''}
    <p class="small">版: ${esc(version)}</p>`;
}

function viewPrep() {
  const installed = matchMedia('(display-mode: standalone)').matches;
  return `<p class="count">準備</p><h1>ホーム画面に追加する</h1>
    ${installed ? '<div class="box"><p>✓ 追加したアプリから開いています。</p></div>' : `
    ${installEvent ? btn('install', 'ホーム画面に追加', 'main') : ''}
    <ol><li>${installEvent ? '上のボタンを押す。出ないときは、' : ''}Chromeの右上の<b>「︙」</b>を押す</li>
    <li><b>「ホーム画面に追加」</b>→<b>「インストール」</b>を押す</li>
    <li>ホーム画面にできた<b>「録音の試験」</b>から開き直す</li></ol>
    <p class="small">試験5（共有で受け取る）に必要です。</p>`}
    <div class="box"><p id="ready">${offlineReady ? '✓ 電波がなくても開ける準備ができました。' : '電波がなくても開ける準備をしています…'}</p></div>
    ${btn('next', '試験1へ進む', installed || !installEvent ? 'main' : '')}`;
}

function viewRecording(test) {
  const end = clock(rec.s.startedAt + test.targetSec * 1000).slice(0, 5);
  return `<p class="count">試験 ${test.id} / 6</p><h1>${test.title}</h1>
    <p class="rec">● 録音中</p><p class="time" id="left"></p>
    <p class="center">残り時間（${end} ごろまで）</p>
    <div class="box"><p id="sound"></p></div>
    <p id="during"></p>
    ${confirming === 'stop' ? `<div class="box warn"><p>まだ時間が残っています。今やめると<b>やり直し</b>になります。</p></div>${btn('stop', '途中でやめる', 'danger')}${btn('cancel', '録音を続ける', 'main')}`
    : btn('ask-stop', '録音をやめる', 'danger')}`;
}

async function detailsOf(s, r) {
  const events = await db.eventsOf(s.id);
  const late = s.file ? [] : lateChunks((await db.chunksOf(s.id)).map((c) => c.t), s.startedAt);
  const span = (x) => `${mmss(x.from)}〜${mmss(x.to)}`;
  return { events, late, html: `<details><summary>くわしい記録</summary><ul>
    ${r.silent?.length ? `<li>無音の区間: ${r.silent.map(span).join('、')}</li>` : ''}
    ${late.length ? `<li>音が届かなかった時間帯: ${late.map(span).join('、')}</li>` : ''}
    ${s.mic ? `<li>マイク: ${esc(s.mic)}</li>` : ''}
    ${events.map((e) => `<li>${clock(e.t)} ${esc(eventName(e.type))}${e.note ? `（${esc(e.note)}）` : ''}</li>`).join('')}</ul></details>` };
}

const resultOf = async (t) => {
  const s = latest(t.id);
  return { s, r: summarize(t, s, s ? await db.eventsOf(s.id) : []) };
};

async function viewTest(test) {
  const { s, r } = await resultOf(test);
  const head = `<p class="count">試験 ${test.id} / 6</p><h1>${test.title}</h1>`;
  const steps = `<ol>${test.steps.map((x) => `<li>${x}</li>`).join('')}</ol>`;
  const nextLabel = test.id === 6 ? '結果の表を見る' : 'つぎの試験へ';
  const nav = `<div class="row">${btn('prev', 'もどる')}${!s ? btn('next', 'あとでやる') : ''}</div>`;
  const filePick = `<label class="filebtn">${s ? '別の音声ファイルを選ぶ' : '共有できないとき：ファイルを選ぶ'}<input type="file" id="file" accept="audio/*,.m4a,.mp3,.aac,.amr,.wav,.ogg,.opus,.3gp"></label>`;
  const markHtml = `<p class="mark ${markClass(r.mark)}" id="mark">${r.mark}</p>`;
  const notes = r.notes.map((n) => `<p>・${esc(n)}</p>`).join('');

  if (test.share) {
    if (!s) return `${head}${steps}<div class="box"><p>「録音の試験」が一覧に出ないときは、ホーム画面に追加してから数分待ってください。</p></div>${filePick}${nav}`;
    return `${head}${r.mark === '判定待ち' ? '<p>音声を受け取りました。<b>再生ボタン</b>を押してください。</p>' : markHtml}
      <div class="box"><p>${esc(s.fileName || '名前なし')}（${Math.round(s.fileSize / 1024)}KB）</p>${notes}</div>
      <audio id="player" controls></audio>
      ${btn('next', nextLabel, r.mark === '判定待ち' ? '' : 'main')}
      ${r.mark === '判定待ち' ? btn('play-ng', '再生できない（×にする）') : ''}
      ${s.route === 'share' ? '' : '<p>「共有」でも試すときは、録音アプリからもう一度送ってください。</p>'}
      ${filePick}${nav}`;
  }

  if (!s) {
    if (!test.offline) return `${head}${steps}${btn('start', '録音を始める', 'main')}${nav}`;
    return `${head}${steps}${offlineStatus()}${nav}`;
  }

  const waiting = test.offline && r.mark === '判定待ち' && !s.netBackAt;
  const numbers = r.gap === undefined ? '' : `<div class="box"><p>録音していた時間：<b>${mmss(r.elapsed)}</b></p><p>残った音声：<b>${mmss(r.audio)}</b></p>
      <p>途切れの合計：<b>${r.gap}秒</b><br><span class="small">長さの差 ${r.lengthGap}秒 ＋ 無音 ${r.silentSec}秒</span></p></div>`;
  const pick = test.selfJudge && r.gap !== undefined ? `<p>下の再生ボタンで聞き返して、<b>言葉が聞き取れるか</b>で選んでください。</p><audio id="player" controls></audio>
      <div class="pick">${['○', '△', '×'].map((m) => btn('pick', m, '', `data-mark="${m}" aria-pressed="${s.selfMark === m}"`)).join('')}</div>
      <p class="small">○ 聞き取れる　△ ところどころ　× 聞き取れない</p>` : '';
  return `${head}
    ${waiting ? `<div class="box warn"><p><b>機内モードを解除してください。</b></p><p>通信が戻ると、自動で先へ進みます。<b>実際の送信はしません。</b></p></div>
      ${btn('net-ng', '解除しても変わらない（×にする）')}` : test.selfJudge ? '' : markHtml}
    ${pick}${numbers}${notes}
    ${r.mark === '判定できず' ? btn('again', 'もう一度調べる') : ''}
    ${waiting ? '' : btn('next', nextLabel, r.mark === 'やり直し' || (test.selfJudge && !s.selfMark) ? '' : 'main')}
    ${test.selfJudge ? '' : '<audio id="player" controls></audio>'}
    ${(await detailsOf(s, r)).html}
    ${waiting ? '' : test.offline ? `<h2>やり直すとき</h2>${steps}${offlineStatus('やり直す')}` : btn('start', 'やり直す', r.mark === 'やり直し' ? 'main' : '')}
    ${nav}`;
}

function offlineStatus(label = '録音を始める') {
  const off = !navigator.onLine;
  const ready = off && openedOffline;
  return `<div class="box"><p>${offlineReady ? '✓ 電波がなくても開ける準備ができています' : '⚠ 電波がなくても開ける準備中です。まだ機内モードにしないでください'}</p>
    <p>${off ? '✓' : '□'} いま：${off ? '電波なし' : '電波あり'}</p>
    <p>${openedOffline ? '✓ 電波なしで開けました' : '□ 電波なしでは、まだ開き直していません'}</p>
    <p class="small">通信が戻ったことを見るだけで、実際の送信はしません。</p></div>
    ${btn('start', label, 'main', ready ? '' : 'disabled')}
    ${ready ? '' : btn('start', '表示が変わらないとき：このまま録音する（やり直し扱い）')}`;
}

async function rows() {
  const out = [];
  for (const test of TESTS) {
    const { s, r } = await resultOf(test);
    const d = s ? await detailsOf(s, r) : { events: [], late: [], html: '' };
    out.push({ test, session: s, summary: r, ...d, tries: sessions.filter((x) => x.test === test.id).length });
  }
  return out;
}

async function viewResult() {
  const list = await rows();
  const mode = matchMedia('(display-mode: standalone)').matches ? 'ホーム画面のアプリ' : 'Chromeのタブ';
  copyText = buildReport({ ...device, mode, version }, list);
  return `<h1>結果</h1>
    <table><thead><tr><th>試験</th><th>判定</th><th>録音時間<br>→残った音</th><th>途切れ</th></tr></thead><tbody>
    ${list.map(({ test, summary: r }) => `<tr><th>${test.id}. ${test.short}</th><td class="m ${markClass(r.mark)}">${r.mark}</td>
      <td>${r.gap === undefined ? '－' : `${mmss(r.elapsed)}<br>→${mmss(r.audio)}`}</td><td>${r.gap === undefined ? '－' : `${r.gap}秒`}</td></tr>`).join('')}
    </tbody></table>
    ${btn('copy', '結果をコピー', 'main')}
    <details id="textbox"><summary>コピーされる文字を見る</summary><textarea readonly id="report">${esc(copyText)}</textarea></details>
    <h2>試験の画面へ</h2>
    ${TESTS.map((t) => btn('open', `${t.id}. ${t.short}`, '', `data-step="${t.id}"`)).join('')}
    <h2>このスマホ</h2>
    <p>${esc(device.model)}<br>${esc(device.os)}<br>${esc(device.browser)}</p>
    <h2>片づけ</h2>${wipeButton()}`;
}

async function render() {
  const no = ++drawNo;
  const test = testOf(step);
  let html;
  if (phase === 'recording') html = viewRecording(rec.test);
  else if (phase === 'starting') html = '<h1>マイクの準備中…</h1><p>マイクを使ってよいか聞かれたら、<b>「許可」</b>を押してください。</p>';
  else if (phase === 'working') html = '<h1>録音を調べています…</h1><p>少しだけお待ちください。</p>';
  else if (step === 'intro') html = viewIntro();
  else if (step === 'prep') html = viewPrep();
  else if (step === 'result') html = await viewResult();
  else html = await viewTest(test);
  if (no !== drawNo) return; // 待っている間に、新しい描き直しが始まった
  if (errorText && phase !== 'recording') html = `<div class="box bad" role="alert"><p>${esc(errorText)}</p></div>${html}`;
  if (notice && phase === 'ready') html = `<div class="box warn"><p>${esc(notice)}</p></div>${html}`;
  if (blobUrl) { URL.revokeObjectURL(blobUrl); blobUrl = null; }
  main.innerHTML = html;
  paintRecording();
  const player = document.getElementById('player');
  if (player) setupPlayer(player, latest(test.id));
}

async function setupPlayer(el, s) {
  const blob = await audioOf(s);
  if (!el.isConnected) return;
  blobUrl = URL.createObjectURL(blob);
  if (s.test === 5) {
    const save = async (ok) => {
      if (s.playOk === ok) return;
      s.playOk = ok;
      s.duration = Number.isFinite(el.duration) ? el.duration : null;
      await db.putSession(s);
      const m = document.getElementById('mark');
      if (m) { m.textContent = ok ? '○' : '×'; m.className = `mark ${ok ? 'ok' : 'ng'}`; } else if (!ok) render();
      if (ok) toast('再生できました ○');
    };
    el.ontimeupdate = () => { if (!el.paused && el.currentTime >= 0.3) save(true); };
    el.onended = () => { save(true); render(); };
    el.onerror = () => save(false);
  } else {
    // ブラウザの録音には長さが書かれていないので、いったん末尾まで送って長さを表示させる
    el.onloadedmetadata = () => {
      if (el.duration !== Infinity) return;
      el.ontimeupdate = () => { el.ontimeupdate = null; el.currentTime = 0; };
      el.currentTime = 1e7;
    };
  }
  el.src = blobUrl;
}

function go(to) {
  step = to;
  confirming = ''; errorText = ''; notice = '';
  if (to !== 'intro') { savedStep = to; db.setKv('step', to).catch(() => {}); }
  render();
  scrollTo(0, 0);
}
const ORDER = ['intro', 'prep', 1, 2, 3, 4, 5, 6, 'result'];
const move = (d) => go(ORDER[ORDER.indexOf(step) + d]);

const ACTIONS = {
  begin: () => { navigator.storage?.persist?.().catch(() => {}); const n = notice; go(savedStep ?? 'prep'); if (n) { notice = n; render(); } },
  'go-result': () => go('result'),
  next: () => move(1),
  prev: () => move(-1),
  open: (b) => go(Number(b.dataset.step)),
  install: async () => { const e = installEvent; installEvent = null; await e?.prompt(); render(); },
  start: () => { if (phase === 'ready') startRecording(testOf(step)); },
  'ask-stop': () => { confirming = 'stop'; render(); },
  stop: () => finish('user'),
  cancel: () => { confirming = ''; render(); },
  'ask-wipe': () => { confirming = 'wipe'; render(); },
  wipe: async () => {
    const release = await takeLock();
    if (!release) { toast('別の画面で録音中です。先に終わらせてください'); return; }
    try {
      await db.clearAll();
      sessions = []; savedStep = null; copyText = '';
      go('intro');
      toast('全部消しました');
    } catch (e) { errorText = `消せませんでした（${e.name}）`; render(); } finally { release(); }
  },
  pick: async (b) => { const s = latest(6); s.selfMark = b.dataset.mark; await db.putSession(s); render(); },
  'play-ng': async () => { const s = latest(5); s.playOk = false; await db.putSession(s); render(); },
  'net-ng': async () => { const s = latest(4); s.netFail = true; await db.putSession(s); render(); },
  again: async () => { const s = latest(step); phase = 'working'; render(); await examine(s); phase = 'ready'; render(); },
  copy: async () => {
    try { await navigator.clipboard.writeText(copyText); toast('コピーしました'); } catch {
      document.getElementById('textbox').open = true;
      const t = document.getElementById('report');
      t.focus(); t.select();
      toast(document.execCommand('copy') ? 'コピーしました' : '下の文字を長押しして、コピーしてください');
    }
  },
};

main.addEventListener('click', (e) => {
  const b = e.target.closest('[data-act]');
  if (!b || b.disabled) return;
  Promise.resolve(ACTIONS[b.dataset.act](b)).catch((err) => { errorText = `うまくいきませんでした（${err.name}）`; render(); });
});
main.addEventListener('change', async (e) => {
  if (e.target.id !== 'file' || !e.target.files[0]) return;
  try {
    await db.addSharedFile(e.target.files[0], 'file');
    sessions = await db.allSessions();
    errorText = '';
  } catch (err) { errorText = `受け取れませんでした（${err.name}）`; }
  render();
});

// ---------- スマホ側の出来事 ----------

document.addEventListener('visibilitychange', () => {
  log(document.hidden ? 'hidden' : 'visible');
  if (!rec) return;
  if (document.hidden) { rec.wasHidden = true; return; }
  if (rec.test.wake && (!rec.wake || rec.wake.released)) keepAwake();
  tick();
});
document.addEventListener('freeze', () => log('freeze'));
document.addEventListener('resume', () => log('resume'));
async function onNet() {
  if (rec) { log(navigator.onLine ? 'online' : 'offline'); return; }
  await checkNetBack();
  if (phase === 'ready' && step === 4) render();
}
addEventListener('online', onNet);
addEventListener('offline', onNet);
// 合図が来ない機種のための見回り
let lastNet = navigator.onLine;
setInterval(async () => {
  if (rec) return;
  const changed = lastNet !== navigator.onLine;
  lastNet = navigator.onLine;
  if ((await checkNetBack() || changed) && step === 4 && phase === 'ready') render();
}, 2000);

addEventListener('beforeunload', (e) => { if (rec) e.preventDefault(); });
addEventListener('popstate', () => {
  if (!rec || rec.finishing) return;
  history.pushState({ rec: true }, '');
  toast('録音中です。やめるときは「録音をやめる」を押してください');
});
addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvent = e; if (step === 'prep') render(); });
addEventListener('appinstalled', () => { installEvent = null; toast('追加しました。ホーム画面から開き直してください'); if (step === 'prep') render(); });

// ---------- 起動 ----------

async function readDevice() {
  const ua = navigator.userAgent;
  const h = await navigator.userAgentData?.getHighEntropyValues(['model', 'platform', 'platformVersion', 'fullVersionList']).catch(() => null);
  const br = h?.fullVersionList?.find((b) => /Google Chrome/.test(b.brand)) ?? h?.fullVersionList?.find((b) => /Chromium/.test(b.brand));
  device = {
    model: h?.model || '不明',
    os: h?.platform ? `${h.platform} ${h.platformVersion}` : ua.match(/Android [\d.]+/)?.[0] ?? '不明',
    browser: br ? `${br.brand} ${br.version}` : ua.match(/Chrome\/[\d.]+/)?.[0] ?? '不明',
  };
}

async function setupOffline() {
  if (!('serviceWorker' in navigator)) return;
  await navigator.serviceWorker.register('sw.js', { type: 'module', updateViaCache: 'none' }).catch((e) => console.warn(e));
  await navigator.serviceWorker.ready;
  offlineReady = true;
  version = (await caches.keys()).filter((k) => k.startsWith('recording-test-')).map((k) => k.slice(15)).join(' ') || '不明';
  if (phase === 'ready' && (step === 'intro' || step === 'prep' || step === 4) && !confirming) render();
}

async function boot() {
  const missing = !navigator.mediaDevices?.getUserMedia || !globalThis.MediaRecorder || !navigator.locks || !globalThis.indexedDB;
  if (missing) { main.innerHTML = '<h1>このブラウザでは試験できません</h1><p>Android版のChromeで開いてください。</p>'; return; }
  // 開き直した直後は前の画面の片づけが残ることがあるので、少し待ってみる
  let release = null;
  for (let i = 0; i < 10 && !(release = await takeLock()); i++) await new Promise((ok) => setTimeout(ok, 300));
  if (!release) {
    main.innerHTML = '<h1>別の画面で録音中です</h1><p>このページがもう1つ開いていて、録音しています。そちらに戻ってください。</p><button type="button" class="main" id="reload">開き直す</button>';
    document.getElementById('reload').onclick = () => location.reload();
    return;
  }
  savedStep = (await db.getKv('step')) ?? null;
  try { await recover(); } finally { release(); }

  const shared = new URLSearchParams(location.search).get('shared');
  if (shared) {
    history.replaceState(null, '', './');
    step = 5; savedStep = 5;
    await db.setKv('step', 5);
    if (shared !== 'ok') errorText = shared === 'none' ? '音声が入っていませんでした。もう一度「共有」してください。' : '受け取りに失敗しました。下の「ファイルを選ぶ」を使ってください。';
  }
  await checkNetBack();
  await readDevice();
  render();
}

setupOffline();
boot().catch((e) => {
  main.innerHTML = '<h1>開けませんでした</h1><p>スマホの空き容量を確かめて、開き直してください。</p><p class="small" id="why"></p>';
  document.getElementById('why').textContent = `${e.name}: ${e.message}`;
});
