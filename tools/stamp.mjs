// ページの中身を変えたら `node tools/stamp.mjs` を実行する。
// sw.js の VERSION が変わり、スマホ側に新しい版が届くようになる。
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const at = (p) => new URL(`../${p}`, import.meta.url);

export function assets() {
  const list = readFileSync(at('sw.js'), 'utf8').match(/const ASSETS = \[([\s\S]*?)\]/)[1];
  return [...list.matchAll(/'([^']+)'/g)].map((m) => (m[1] === './' ? 'index.html' : m[1]));
}
export function expectedVersion() {
  const h = createHash('sha256');
  for (const f of assets()) h.update(f).update(readFileSync(at(f)));
  h.update(readFileSync(at('sw.js'), 'utf8').replace(/const VERSION = '[^']*'/, ''));
  return h.digest('hex').slice(0, 8);
}
export const currentVersion = () => readFileSync(at('sw.js'), 'utf8').match(/const VERSION = '([^']*)'/)[1];

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const v = expectedVersion();
  writeFileSync(at('sw.js'), readFileSync(at('sw.js'), 'utf8').replace(/const VERSION = '[^']*'/, `const VERSION = '${v}'`));
  console.log('VERSION =', v);
}
