const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'storage-test-'));
process.env.PIC_LINKS_FILE = path.join(tmp, 'pic-links.json');
const settingsFile = path.join(tmp, 'settings.json');

const config = require('./config');
config.settingsFile = settingsFile;
const Storage = require('./storage');
const Utils = require('./utils');

assert(Utils.picLinksFile().startsWith(os.tmpdir()), 'không được dùng file thật');

function fakeDb() {
  const cols = new Map();
  const db = {
    cols,
    fail: false,
    writes: 0,
    collection(name) {
      if (!cols.has(name)) cols.set(name, new Map());
      const docs = cols.get(name);
      return {
        async findOne({ _id }) {
          return docs.get(_id) || null;
        },
        find() {
          return { toArray: async () => [...docs.values()].map((d) => JSON.parse(JSON.stringify(d))) };
        },
        async bulkWrite(ops) {
          if (db.fail) throw new Error('mongodb+srv://u:secret@host down');
          for (const op of ops) {
            db.writes++;
            if (op.replaceOne) docs.set(op.replaceOne.filter._id, { ...op.replaceOne.replacement });
            if (op.deleteOne) docs.delete(op.deleteOne.filter._id);
          }
        },
      };
    },
  };
  return db;
}

const files = { settings: settingsFile, 'pic-links': process.env.PIC_LINKS_FILE };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  // 1. Không cấu hình: chạy bằng file, không lỗi
  config.mongoUri = '';
  config.mongoDb = '';
  assert.strictEqual(await Storage.init(files), false);
  Utils.saveSettings({ a: 1 });
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(settingsFile, 'utf8')), { a: 1 });
  assert.strictEqual(Storage.status().enabled, false);

  // 2. Có URI nhưng thiếu DB: từ chối
  config.mongoUri = 'mongodb+srv://u:p@host/';
  assert.strictEqual(await Storage.init(files), false);
  assert(/MONGODB_DB/.test(Storage.status().reason));
  config.mongoUri = '';

  // 3. Mongo trống: đẩy file hiện có lên, mỗi khóa/liên kết là một document
  const db = fakeDb();
  fs.writeFileSync(settingsFile, JSON.stringify({ calEnabled: true, groupSettings: { '-100': { replyEnabled: true } } }));
  fs.writeFileSync(files['pic-links'], JSON.stringify([{ id: 1, info: { amount: 5 } }, { id: 2 }]));
  assert.strictEqual(await Storage.init(files, { db }), true);
  const sdocs = db.cols.get('settings');
  assert.deepStrictEqual([...sdocs.keys()].sort(), ['calEnabled', 'groupSettings']);
  assert.deepStrictEqual(sdocs.get('groupSettings').value, { '-100': { replyEnabled: true } });
  assert.strictEqual(sdocs.get('calEnabled').value, true);
  const ldocs = db.cols.get('pic_links');
  assert.deepStrictEqual([...ldocs.keys()].sort(), ['1', '2']);
  assert.strictEqual(ldocs.get('1').info.amount, 5);
  assert(!db.cols.has('kv') || db.cols.get('kv').size === 0);

  // 4. Gộp ghi (debounce) và chỉ ghi document thay đổi
  db.writes = 0;
  const cur = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  for (let i = 0; i < 20; i++) {
    cur.groupSettings['-100'].n = i;
    Utils.saveSettings(cur);
  }
  assert.strictEqual(db.writes, 0, 'chưa ghi ngay');
  await sleep(1300);
  assert.strictEqual(db.writes, 1, 'chỉ groupSettings đổi');
  assert.strictEqual(sdocs.get('groupSettings').value['-100'].n, 19);
  delete cur.calEnabled;
  Utils.saveSettings(cur);
  await Storage.flush();
  assert(!sdocs.has('calEnabled'), 'khóa bị xóa thì xóa document');
  Utils.savePicLinks([{ id: 2 }, { id: 3, qrDecoded: true }]);
  await Storage.flush();
  assert.deepStrictEqual([...ldocs.keys()].sort(), ['2', '3']);

  // 5. Mongo có dữ liệu, file mất/cũ: nạp từ Mongo về file, giữ đúng thứ tự pic-links
  fs.unlinkSync(settingsFile);
  fs.writeFileSync(files['pic-links'], '[]');
  const old = new Date(Date.now() - 3600 * 1000);
  fs.utimesSync(files['pic-links'], old, old);
  assert.strictEqual(await Storage.init(files, { db }), true);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).groupSettings['-100'].n, 19);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(files['pic-links'], 'utf8')), [{ id: 2 }, { id: 3, qrDecoded: true }]);

  // 6. File mới hơn Mongo rất nhiều (Mongo từng lỗi): giữ file
  for (const d of sdocs.values()) d.updatedAt = new Date(Date.now() - 3600 * 1000);
  fs.writeFileSync(settingsFile, JSON.stringify({ offline: true }));
  assert.strictEqual(await Storage.init(files, { db }), true);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(settingsFile, 'utf8')), { offline: true });
  assert.deepStrictEqual([...sdocs.keys()], ['offline']);

  // 7. Di chuyển từ bản JSON cũ (collection kv)
  const db2 = fakeDb();
  db2.collection('kv');
  db2.cols.get('kv').set('settings', { _id: 'settings', json: JSON.stringify({ adminUsers: [1, 2] }), updatedAt: new Date() });
  fs.unlinkSync(settingsFile);
  assert.strictEqual(await Storage.init(files, { db: db2 }), true);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(settingsFile, 'utf8')), { adminUsers: [1, 2] });
  assert.deepStrictEqual(db2.cols.get('settings').get('adminUsers').value, [1, 2]);

  // 8. Mongo lỗi khi ghi: file vẫn ghi, không ném lỗi, URI không lộ, thử lại được
  db2.fail = true;
  const logs = [];
  const origLog = console.log;
  console.log = (...a) => logs.push(a.join(' '));
  assert.strictEqual(Utils.saveSettings({ down: 1 }), true);
  await Storage.flush();
  console.log = origLog;
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(settingsFile, 'utf8')), { down: 1 });
  assert(Storage.status().lastError && !/secret/.test(Storage.status().lastError));
  assert(!logs.join('\n').includes('secret'));
  assert.strictEqual(Storage.status().pending, 1);
  db2.fail = false;
  await Storage.flush();
  assert.deepStrictEqual([...db2.cols.get('settings').keys()], ['down']);
  assert.strictEqual(Storage.status().pending, 0);
  if (Storage.retryTimer) clearTimeout(Storage.retryTimer);

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('storage tests OK');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
