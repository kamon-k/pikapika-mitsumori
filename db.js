// 端末内の保存場所（IndexedDB）。ページとService Workerの両方から使う。
const NAME = 'recording-test';
const STORES = ['sessions', 'chunks', 'events', 'kv'];
let opened;

function open() {
  opened ??= new Promise((ok, ng) => {
    const r = indexedDB.open(NAME, 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('sessions', { keyPath: 'id' });
      d.createObjectStore('chunks', { keyPath: ['sid', 'seq'] });
      d.createObjectStore('events', { autoIncrement: true }).createIndex('sid', 'sid');
      d.createObjectStore('kv');
    };
    r.onsuccess = () => {
      const d = r.result;
      // ブラウザ側の都合で閉じられたら、次の操作で開き直す
      d.onclose = () => { opened = undefined; };
      d.onversionchange = () => { d.close(); opened = undefined; };
      ok(d);
    };
    r.onerror = () => { opened = undefined; ng(r.error); };
  });
  return opened;
}

async function run(stores, mode, work) {
  const d = await open();
  return new Promise((ok, ng) => {
    // strict = 本当に書き込めてから「完了」とする
    const t = d.transaction(stores, mode, { durability: 'strict' });
    const req = work(t);
    t.oncomplete = () => ok(req?.result);
    t.onabort = () => ng(t.error ?? new Error('保存が中断されました'));
  });
}

const sidRange = (sid) => IDBKeyRange.bound([sid, 0], [sid, Infinity]);

export const putSession = (s) => run(['sessions'], 'readwrite', (t) => t.objectStore('sessions').put(s));
export const allSessions = () => run(['sessions'], 'readonly', (t) => t.objectStore('sessions').getAll());
export const addChunk = (c) => run(['chunks'], 'readwrite', (t) => t.objectStore('chunks').put(c));
export const chunksOf = (sid) => run(['chunks'], 'readonly', (t) => t.objectStore('chunks').getAll(sidRange(sid)));
export const addEvent = (e) => run(['events'], 'readwrite', (t) => t.objectStore('events').add(e));
export const eventsOf = (sid) => run(['events'], 'readonly', (t) => t.objectStore('events').index('sid').getAll(sid));
export const setKv = (k, v) => run(['kv'], 'readwrite', (t) => t.objectStore('kv').put(v, k));
export const getKv = (k) => run(['kv'], 'readonly', (t) => t.objectStore('kv').get(k));
export const clearAll = () => run(STORES, 'readwrite', (t) => { for (const s of STORES) t.objectStore(s).clear(); });

export const newId = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

// 試験5：ほかのアプリから受け取った音声
export const addSharedFile = (file, route) => putSession({
  id: newId(), test: 5, state: 'done', startedAt: Date.now(),
  route, file, fileName: file.name || '', fileType: file.type || '', fileSize: file.size, playOk: null,
});
