// 偽のマイクを使い、録音から結果表までを本物のChromiumで通す。
// 実行: node e2e/run.mjs （Playwrightが入っている環境で）
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, extname, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const { chromium } = createRequire(import.meta.url)('playwright');
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TMP = mkdtempSync(join(tmpdir(), 'rec-e2e-'));
const SHOTS = process.env.SHOTS;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const server = createServer((q, a) => {
  const path = decodeURIComponent(new URL(q.url, 'http://x').pathname);
  const rel = path.startsWith('/pikapika-mitsumori/') ? normalize(path.slice(20) || 'index.html') : '..';
  const f = join(ROOT, rel);
  if (q.method !== 'GET' || rel.startsWith('..') || !existsSync(f)) { a.writeHead(q.method === 'GET' ? 404 : 405).end(); return; }
  a.writeHead(200, { 'content-type': MIME[extname(f)] ?? 'text/plain' }).end(readFileSync(f));
});
await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
const URL_ = `http://127.0.0.1:${server.address().port}/pikapika-mitsumori/`;

/** parts: [[秒, 音量]...] のWAV */
function wav(name, parts) {
  const rate = 48000;
  const n = parts.reduce((x, [s]) => x + s * rate, 0);
  const b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28);
  b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  let i = 0;
  for (const [s, v] of parts) for (let k = 0; k < s * rate; k++, i++) b.writeInt16LE(Math.round(Math.sin(i * 0.04) * v * 32767), 44 + i * 2);
  const f = join(TMP, name);
  writeFileSync(f, b);
  return f;
}

async function open(file, targets, fn) {
  const browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${file}`, '--autoplay-policy=no-user-gesture-required'] });
  const ctx = await browser.newContext({ viewport: { width: 393, height: 873 }, deviceScaleFactor: SHOTS ? 2 : 1, permissions: ['microphone', 'screen-wake-lock', 'clipboard-read', 'clipboard-write'] });
  await ctx.addInitScript((t) => {
    globalThis.__TEST_TARGET_SEC__ = t;
    const g = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (c) => (globalThis.__stream = await g(c));
  }, targets);
  const errors = [];
  const outside = [];
  ctx.on('request', (r) => { if (!/^(blob|data):/.test(r.url()) && !r.url().startsWith(URL_)) outside.push(r.url()); });
  const watch = (p) => {
    p.on('pageerror', (e) => errors.push(e.message));
    p.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    p.on('dialog', (d) => d.accept());
    return p;
  };
  const page = watch(await ctx.newPage());
  await page.goto(URL_);
  const u = {
    page, ctx, errors,
    newPage: async () => watch(await ctx.newPage()),
    tap: (name) => page.getByRole('button', { name, exact: true }).click(),
    see: (text, timeout = 8000) => page.getByText(text).first().waitFor({ timeout }),
    mark: async (timeout = 30000) => { await page.locator('#mark').waitFor({ timeout }); return page.locator('#mark').textContent(); },
    shot: async (n) => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `${n}.png`), fullPage: true }); },
    hide: (v) => page.evaluate((h) => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => h });
      document.dispatchEvent(new Event('visibilitychange'));
    }, v),
  };
  try {
    await fn(u);
    assert.deepEqual(outside, [], '外への通信');
    assert.deepEqual(errors, [], 'ページのエラー');
  } catch (e) {
    await page.screenshot({ path: join(SHOTS ?? TMP, 'failed.png'), fullPage: true });
    console.error(await page.locator('main').innerText().catch(() => ''));
    throw e;
  } finally { await browser.close(); }
}

const only = process.argv[2];
const scenes = [];
// 場面どうしは別々のブラウザなので、同時に走らせる
function scene(name, fn) {
  if (only && !name.includes(only)) return;
  const t = Date.now();
  scenes.push(fn().then(() => console.log(`✓ ${name}（${Math.round((Date.now() - t) / 1000)}秒）`), (e) => { console.error(`✗ ${name}`); throw e; }));
}

try {
  const tone = wav('tone.wav', [[30, 0.3]]);

  scene('試験1〜6を通して結果表まで', () => open(tone, { 1: 12, 2: 6, 3: 6, 4: 6, 6: 6 }, async (u) => {
    const { page, ctx } = u;
    await u.see('運転中は画面を見ない'); await u.shot('01-intro');
    await u.tap('分かった。始める');
    await u.see('✓ 電波がなくても開ける準備ができました'); await u.shot('02-prep');
    await u.tap('試験1へ進む'); await u.shot('03-test1');

    await u.tap('録音を始める');
    await u.see('✓ 音が入っています'); await u.shot('04-recording');
    await page.goBack().catch(() => {});       // 戻るボタンを押しても録音は続く
    await u.see('● 録音中');
    assert.equal(await u.mark(), '○'); await u.shot('05-done');
    await u.tap('つぎの試験へ');

    for (const n of [2, 3]) {
      await u.see(`試験 ${n} / 6`);
      await u.tap('録音を始める');
      await u.see('● 録音中');
      await u.hide(true); await page.waitForTimeout(6500); await u.hide(false);
      assert.equal(await u.mark(), '○', `試験${n}`);
      await u.tap('つぎの試験へ');
    }

    await u.see('試験 4 / 6');
    assert.ok(await page.getByRole('button', { name: '録音を始める', exact: true }).isDisabled());
    await u.shot('06-test4-online');
    await ctx.setOffline(true);
    await page.reload();
    await u.tap('分かった。続きから');
    await u.see('✓ 電波なしで開けました'); await u.shot('07-test4-offline');
    await u.tap('録音を始める');
    await u.see('機内モードを解除してください', 30000); await u.shot('08-test4-wait');
    await ctx.setOffline(false);
    assert.equal(await u.mark(), '○');
    await u.see('通信の復帰を検知した'); await u.shot('09-test4-done');
    await u.tap('つぎの試験へ');

    // 録音アプリからの「共有」と同じ形の送信（Service Workerが受け取る）
    await u.see('試験 5 / 6'); await u.shot('10-test5');
    await page.evaluate(() => {
      const f = Object.assign(document.createElement('form'), { method: 'POST', action: './share', enctype: 'multipart/form-data', id: 'f' });
      f.append(Object.assign(document.createElement('input'), { type: 'file', name: 'audio', id: 'up' }));
      document.body.append(f);
    });
    await page.setInputFiles('#up', { name: '<b>録音.wav', mimeType: 'audio/wav', buffer: readFileSync(wav('share.wav', [[2, 0.3]])) });
    await Promise.all([page.waitForURL('**/pikapika-mitsumori/'), page.evaluate(() => document.getElementById('f').submit())]);
    await u.see('音声を受け取りました'); await u.see('「共有」で受け取り'); await u.shot('11-test5-got');
    await page.evaluate(() => document.getElementById('player').play());
    assert.equal(await u.mark(), '○');
    await u.tap('つぎの試験へ');

    await u.see('試験 6 / 6'); await u.shot('12-test6');
    await u.tap('録音を始める');
    await u.see('聞き取れるか', 30000);
    await u.tap('△'); await page.locator('button[aria-pressed=true]').waitFor(); await u.shot('13-test6-pick');
    await u.tap('結果の表を見る');

    await page.locator('td.m').first().waitFor(); await u.shot('14-result');
    assert.deepEqual(await page.locator('td.m').allTextContents(), ['○', '○', '○', '○', '○', '△']);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), '横にはみ出さない');
    await u.tap('結果をコピー'); await u.see('コピーしました');
    const text = await page.evaluate(() => navigator.clipboard.readText());
    console.log(text);
    for (const w of ['機種:', 'OS:', 'ブラウザ:', 'マイク:', '1. 画面を点けたまま10分: ○', '画面の点けっぱなし：開始', '画面が隠れた', '通信の復帰を検知']) assert.ok(text.includes(w), w);

    await u.tap('全部消す'); await u.tap('本当に全部消す'); await u.see('全部消しました');
    const left = await page.evaluate(() => new Promise((ok) => {
      const r = indexedDB.open('recording-test');
      r.onsuccess = async () => {
        const d = r.result; let n = 0;
        for (const s of d.objectStoreNames) n += await new Promise((y) => { d.transaction(s).objectStore(s).count().onsuccess = (e) => y(e.target.result); });
        d.close(); ok(n);
      };
    }));
    assert.equal(left, 0, '消したあとに残っている件数');
  }));

  scene('無音だけ記録された区間を途切れに数える', () => open(wav('gap.wav', [[6, 0.3], [30, 0]]), { 1: 16 }, async (u) => {
    await u.tap('分かった。始める'); await u.tap('試験1へ進む'); await u.tap('録音を始める');
    assert.equal(await u.mark(), '△');
    await u.page.locator('summary').click(); await u.see('無音の区間'); await u.shot('20-silent');
    console.log((await u.page.locator('.box').first().innerText()).replace(/\n+/g, ' '));
  }));

  scene('録音中に閉じても、そこまでを復元する', () => open(tone, { 1: 60 }, async (u) => {
    await u.tap('分かった。始める'); await u.tap('試験1へ進む'); await u.tap('録音を始める');
    await u.see('● 録音中'); await u.page.waitForTimeout(11500);
    // もう1つ開いても、録音中の物を壊さない
    const other = await u.newPage();
    await other.goto(URL_); await other.getByText('別の画面で録音中です').waitFor(); await other.close();
    await u.page.reload();
    await u.see('を復元しました'); await u.shot('30-recovered');
    const text = await u.page.locator('.box').first().innerText();
    const sec = Number(text.match(/0:(\d\d)/)[1]);
    assert.ok(sec >= 9 && sec <= 20, text);
    await u.tap('分かった。続きから');
    assert.equal(await u.mark(), 'やり直し');
    assert.ok(await u.page.evaluate(() => document.getElementById('player').src.startsWith('blob:')));
  }));

  scene('マイクが切れて勝手に止まったら×', () => open(tone, { 1: 90 }, async (u) => {
    await u.tap('分かった。始める'); await u.tap('試験1へ進む'); await u.tap('録音を始める');
    await u.see('✓ 音が入っています');
    await u.page.evaluate(() => globalThis.__stream.getTracks().forEach((t) => t.stop()));
    assert.equal(await u.mark(), '×'); await u.see('録音が勝手に止まった');
  }));

  scene('途中でやめる・マイク拒否・壊れた音声', () => open(tone, { 1: 60 }, async (u) => {
    await u.tap('分かった。始める'); await u.tap('試験1へ進む'); await u.tap('録音を始める');
    await u.see('● 録音中'); await u.tap('録音をやめる'); await u.tap('録音を続ける'); await u.see('● 録音中');
    await u.tap('録音をやめる'); await u.tap('途中でやめる');
    assert.equal(await u.mark(), 'やり直し');
    await u.page.evaluate(() => { navigator.mediaDevices.getUserMedia = async () => { throw new DOMException('x', 'NotAllowedError'); }; });
    await u.tap('やり直す'); await u.see('マイクが許可されていません');
    for (let i = 0; i < 4; i++) await u.tap(i ? 'あとでやる' : 'つぎの試験へ');
    await u.see('試験 5 / 6');
    await u.page.setInputFiles('#file', { name: 'x.mp3', mimeType: 'audio/mpeg', buffer: Buffer.from('これは音声ではない') });
    assert.equal(await u.mark(), '×');
  }));

  // 音声の途中で時刻だけ飛んでいるファイルでも、本当の中身の長さを測れるか
  scene('時刻が飛んだ音声の長さ', async () => {
    const f = join(TMP, 'jump.webm');
    try {
      execFileSync('ffmpeg', ['-v', 'error', '-i', tone, '-t', '20', '-c:a', 'libopus', '-bsf:a', "setts=ts='if(gt(TS,480000),TS+2880000,TS)'", f]);
    } catch (e) { console.log('ffmpegが使えないので省略:', e.message); return; }
    await open(tone, {}, async (u) => {
      const r = await u.page.evaluate(async (b64) => {
        const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        return (await new OfflineAudioContext(1, 1, 16000).decodeAudioData(bytes.buffer)).duration;
      }, readFileSync(f).toString('base64'));
      console.log('  時刻上は80秒・中身は20秒 → 測った長さ', r);
      assert.ok(Math.abs(r - 20) < 1, String(r));
    });
  });
  const failed = (await Promise.allSettled(scenes)).filter((r) => r.status === 'rejected');
  if (failed.length) throw new AggregateError(failed.map((r) => r.reason), failed.map((r) => r.reason.stack).join('\n'));
  console.log('全部通りました');
} finally {
  server.close();
  rmSync(TMP, { recursive: true, force: true });
}
