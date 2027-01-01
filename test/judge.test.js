import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as J from '../judge.js';
import { TESTS } from '../tests.js';
import { expectedVersion, currentVersion, assets } from '../tools/stamp.mjs';

const T = (id) => TESTS.find((t) => t.id === id);
const loud = (n) => Array(n).fill(0.05);
const quiet = (n) => Array(n).fill(0);
const sess = (sec, audioSec, levels = loud(Math.floor(audioSec)), more = {}) =>
  ({ startedAt: 1e6, endedAt: 1e6 + sec * 1000, reason: 'auto', analysis: { audioSec, levels }, ...more });
const ev = (type, sec) => ({ type, t: 1e6 + sec * 1000 });

test('判定の境目：5秒以内○、60秒以内△、それより多いと×', () => {
  assert.deepEqual([0, 5, 5.1, 60, 60.1].map(J.markOf), ['○', '○', '△', '△', '×']);
});

test('1秒ごとの音量：音と無音を区別し、短い切れ端は数えない', () => {
  const rate = 1000;
  const a = new Float32Array(2300).fill(0.5, 0, 1000);
  assert.deepEqual(J.levelsPerSecond([a], rate), [0.5, 0]);
  assert.deepEqual(J.levelsPerSecond([new Float32Array(1000), new Float32Array(1000).fill(0.25)], rate), [0.25]);
  assert.deepEqual(J.levelsPerSecond([], rate), []);
});

test('無音は3秒以上続いた所だけ数える（末尾も）', () => {
  assert.deepEqual(J.silentRuns([...loud(2), ...quiet(2), ...loud(1), ...quiet(3), ...loud(1), ...quiet(4)]), [{ from: 5, to: 8 }, { from: 9, to: 13 }]);
  assert.deepEqual(J.silentRuns([]), []);
});

test('試験1：全部録れていれば○、長さの差と無音を足して判定', () => {
  assert.equal(J.summarize(T(1), sess(600, 599.6)).mark, '○');
  const r = J.summarize(T(1), sess(600, 597, [...loud(500), ...quiet(4), ...loud(93)]));
  assert.deepEqual([r.lengthGap, r.silentSec, r.gap, r.mark], [3, 4, 7, '△']);
  assert.equal(J.summarize(T(1), sess(600, 600, quiet(600))).mark, '×');
});

test('残った音声の方が少し長くても、途切れはマイナスにしない', () => {
  assert.equal(J.summarize(T(1), sess(600, 600.4)).gap, 0);
});

test('早くやめたら「やり直し」。ただし×が確実なら×', () => {
  assert.equal(J.summarize(T(1), sess(100, 100)).mark, 'やり直し');
  assert.equal(J.summarize(T(1), sess(100, 20)).mark, '×');
});

test('試験2・3：画面が隠れていなければ「やり直し」', () => {
  assert.equal(J.summarize(T(2), sess(600, 600)).mark, 'やり直し');
  assert.equal(J.summarize(T(2), sess(600, 600), [ev('hidden', 10), ev('visible', 595)]).mark, '○');
  assert.equal(J.summarize(T(3), sess(300, 300), [ev('hidden', 10), ev('visible', 60)]).mark, 'やり直し');
});

test('隠れていた時間：戻らないまま終わっても、重なっても正しい', () => {
  assert.equal(J.hiddenSec([ev('hidden', 10), ev('hidden', 20), ev('visible', 30), ev('hidden', 50)], 1e6, 1e6 + 60000), 30);
});

test('勝手に止まったら予定時間まで、ページが落ちたら開き直すまでを失った時間にする', () => {
  assert.equal(J.summarize(T(1), sess(120, 120, undefined, { reason: 'died' })).gap, 480);
  const late = J.summarize(T(2), sess(3600, 180, undefined, { reason: 'killed' }), [ev('hidden', 5)]);
  assert.deepEqual([late.elapsed, late.gap, late.mark], [600, 420, '×']);
  assert.equal(J.summarize(T(1), sess(30, 26, undefined, { reason: 'killed' })).mark, 'やり直し');
});

test('試験4：機内モードで開き直し、解除後に残り、復帰を検知して○', () => {
  const base = { openedOffline: true, offlineAtStart: true };
  const go = (more) => J.summarize(T(4), sess(120, 120, undefined, { ...base, ...more })).mark;
  assert.equal(go({}), '判定待ち');
  assert.equal(go({ netBackAt: 1, kept: true }), '○');
  assert.equal(go({ netBackAt: 1, kept: false }), '×');
  assert.equal(go({ netFail: true }), '×');
  assert.equal(go({ netBackAt: 1, kept: true, openedOffline: false }), 'やり直し');
  assert.equal(go({ offlineAtStart: false }), 'やり直し');
});

test('試験5・6と、まだの試験', () => {
  assert.equal(J.summarize(T(5), { route: 'share', playOk: null }).mark, '判定待ち');
  assert.equal(J.summarize(T(5), { route: 'share', playOk: true }).mark, '○');
  assert.equal(J.summarize(T(5), { route: 'file', playOk: false }).mark, '×');
  assert.equal(J.summarize(T(6), sess(180, 180)).mark, '判定待ち');
  assert.equal(J.summarize(T(6), sess(180, 180, undefined, { selfMark: '△' })).mark, '△');
  assert.equal(J.summarize(T(1), undefined).mark, '未実施');
  assert.equal(J.summarize(T(1), sess(1, 1, [], { analysis: { error: 'x' } })).mark, '判定できず');
});

test('音が届かなかった時間帯', () => {
  assert.deepEqual(J.lateChunks([5000, 10000, 70000], 0), [{ from: 10, to: 70 }]);
});

test('コピーする文字に必要な物が入り、ファイル名は入らない', () => {
  const s1 = sess(600, 600, undefined, { mic: 'マイクA' });
  const s5 = { route: 'share', playOk: true, fileType: 'audio/mpeg', fileSize: 2048, fileName: 'ひみつの名前.mp3' };
  const rows = [
    { test: T(1), session: s1, summary: J.summarize(T(1), s1), events: [ev('mute', 3)] },
    { test: T(5), session: s5, summary: J.summarize(T(5), s5) },
  ];
  const text = J.buildReport({ model: 'M', os: 'Android 15', browser: 'Chrome 1', mode: 'x', version: 'v' }, rows);
  for (const w of ['機種: M', 'Android 15', 'Chrome 1', 'マイクA', '10:00', 'mute', '5. 録音アプリの音声を受け取る: ○']) assert.ok(text.includes(w), w);
  assert.ok(!text.includes('ひみつ'));
});

test('ページを直したら sw.js の版も変わっている（違ったら node tools/stamp.mjs）', () => {
  assert.equal(currentVersion(), expectedVersion());
});

test('外のサイトへの参照がなく、noindexで、パスは相対', () => {
  for (const f of [...assets().filter((x) => !x.endsWith('.png')), 'sw.js']) {
    const text = readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
    assert.ok(!/https?:\/\//.test(text), f);
    assert.ok(!/(src|href)="\//.test(text), f);
  }
  assert.match(readFileSync(new URL('../index.html', import.meta.url), 'utf8'), /name="robots" content="noindex/);
});
