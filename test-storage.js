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

function fakeCollection() {
  const docs = new Map();
  const col = {
    docs,
    fail: false,
    calls: 0,
    async findOne({ _id }) {
      return docs.get(_id) || null;
    },
    async updateOne({ _id }, { $set }) {
      col.calls++;
      if (col.fail) throw new Error('mongodb+srv://u:secret@host down');
      docs.set(_id, { _id, ...$set });
    },
  };
  return col;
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

  // 3. Mongo trống: đẩy file hiện có lên
  const col = fakeCollection();
  fs.writeFileSync(settingsFile, JSON.stringify({ groups: { x: 1 } }));
  fs.writeFileSync(files['pic-links'], JSON.stringify([{ id: 1 }]));
  assert.strictEqual(await Storage.init(files, { collection: col }), true);
  assert.deepStrictEqual(JSON.parse(col.docs.get('settings').json), { groups: { x: 1 } });
  assert.deepStrictEqual(JSON.parse(col.docs.get('pic-links').json), [{ id: 1 }]);

  // 4. Gộp ghi liên tiếp (debounce), chỉ bản mới nhất lên Mongo
  col.calls = 0;
  for (let i = 0; i < 20; i++) Utils.saveSettings({ n: i });
  assert.strictEqual(col.calls, 0, 'chưa ghi ngay');
  await sleep(1300);
  assert.strictEqual(col.calls, 1);
  assert.deepStrictEqual(JSON.parse(col.docs.get('settings').json), { n: 19 });
  Utils.savePicLinks([{ id: 1 }, { id: 2 }]);
  await Storage.flush();
  assert.strictEqual(JSON.parse(col.docs.get('pic-links').json).length, 2);

  // 5. Mongo có dữ liệu, file mất/cũ: nạp từ Mongo về file
  fs.unlinkSync(settingsFile);
  fs.writeFileSync(files['pic-links'], '[]');
  const old = new Date(Date.now() - 3600 * 1000);
  fs.utimesSync(files['pic-links'], old, old);
  assert.strictEqual(await Storage.init(files, { collection: col }), true);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(settingsFile, 'utf8')), { n: 19 });
  assert.strictEqual(JSON.parse(fs.readFileSync(files['pic-links'], 'utf8')).length, 2);

  // 6. File mới hơn Mongo rất nhiều (Mongo từng lỗi): giữ file
  col.docs.get('settings').updatedAt = new Date(Date.now() - 3600 * 1000);
  fs.writeFileSync(settingsFile, JSON.stringify({ offline: true }));
  assert.strictEqual(await Storage.init(files, { collection: col }), true);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(settingsFile, 'utf8')), { offline: true });
  assert.deepStrictEqual(JSON.parse(col.docs.get('settings').json), { offline: true });

  // 7. Mongo lỗi khi ghi: file vẫn ghi, không ném lỗi, URI không lộ, thử lại được
  col.fail = true;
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
  col.fail = false;
  await Storage.flush();
  assert.deepStrictEqual(JSON.parse(col.docs.get('settings').json), { down: 1 });
  assert.strictEqual(Storage.status().pending, 0);
  if (Storage.retryTimer) clearTimeout(Storage.retryTimer);

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('storage tests OK');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
