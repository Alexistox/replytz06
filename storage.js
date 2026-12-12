const fs = require('fs');
const config = require('./config');

const COLLECTION = 'kv';
const DEBOUNCE_MS = 1000;
const RETRY_MS = 30000;
const FILE_NEWER_MS = 60000;

function log(msg) {
  console.log(`[${new Date().toLocaleString('vi-VN')}] ${msg}`);
}

function describeError(err) {
  return String(err?.message || err).replace(/mongodb(\+srv)?:\/\/[^\s]+/gi, 'mongodb://***');
}

class MongoStorage {
  constructor() {
    this.reset();
  }

  reset() {
    this.client = null;
    this.col = null;
    this.enabled = false;
    this.files = {};
    this.pending = new Map();
    this.timer = null;
    this.retryTimer = null;
    this.saving = null;
    this.lastSyncAt = null;
    this.lastError = null;
    this.reason = 'chưa cấu hình MONGODB_URI';
  }

  isConfigured() {
    return Boolean(config.mongoUri && config.mongoDb);
  }

  // files: { settings: '/path/settings.json', 'pic-links': '/path/pic-links.json' }
  async init(files, { collection } = {}) {
    if (this.client) await this.client.close().catch(() => {});
    this.reset();
    this.files = files || {};

    if (!collection) {
      if (!config.mongoUri) return this.disable('chưa đặt MONGODB_URI');
      if (!config.mongoDb) {
        return this.disable('có MONGODB_URI nhưng thiếu MONGODB_DB (không dùng DB mặc định để tránh ghi nhầm)');
      }
    }

    try {
      if (collection) {
        this.col = collection;
      } else {
        const { MongoClient } = require('mongodb');
        this.client = new MongoClient(config.mongoUri, { serverSelectionTimeoutMS: 8000 });
        await this.client.connect();
        this.col = this.client.db(config.mongoDb).collection(COLLECTION);
      }
      for (const key of Object.keys(this.files)) {
        await this.syncKey(key);
      }
      this.enabled = true;
      this.reason = '';
      log(`🍃 MongoDB đã kết nối (db: ${config.mongoDb || 'test-fake'}, collection: ${COLLECTION})`);
    } catch (err) {
      this.lastError = describeError(err);
      this.enabled = false;
      this.col = null;
      this.reason = `lỗi kết nối: ${this.lastError}`;
      log(`⚠️ MongoDB không dùng được, chạy bằng file: ${this.lastError}`);
      if (this.client) this.client.close().catch(() => {});
      this.client = null;
    }
    return this.enabled;
  }

  disable(reason) {
    this.reason = reason;
    if (config.mongoUri || config.mongoDb) log(`⚠️ MongoDB tắt: ${reason}`);
    return false;
  }

  async syncKey(key) {
    const file = this.files[key];
    if (!file) return;
    const doc = await this.col.findOne({ _id: key });
    let fileMtime = 0;
    let fileText = null;
    try {
      if (fs.existsSync(file)) {
        fileMtime = fs.statSync(file).mtimeMs;
        fileText = fs.readFileSync(file, 'utf8');
      }
    } catch (_) {
      fileText = null;
    }

    const docTime = doc?.updatedAt ? new Date(doc.updatedAt).getTime() : 0;
    if (doc && typeof doc.json === 'string') {
      const fileNewer = fileText && fileMtime > docTime + FILE_NEWER_MS;
      if (!fileNewer) {
        this.writeFile(file, key, doc.json);
        log(`🍃 Nạp ${key} từ MongoDB`);
        return;
      }
      log(`🍃 ${key}: file local mới hơn MongoDB, giữ file và đồng bộ lên Mongo`);
    }
    if (fileText) {
      await this.upsert(key, fileText);
      log(`🍃 Đã đẩy ${key} từ file lên MongoDB`);
    }
  }

  writeFile(file, key, json) {
    let text = json;
    if (key === 'settings') {
      try {
        text = JSON.stringify(JSON.parse(json), null, 2);
      } catch (_) {
        text = json;
      }
    }
    fs.writeFileSync(file, text);
  }

  async upsert(key, json) {
    await this.col.updateOne(
      { _id: key },
      { $set: { json, updatedAt: new Date() } },
      { upsert: true }
    );
    this.lastSyncAt = Date.now();
    this.lastError = null;
  }

  // Gọi sau khi đã ghi file; gộp các lần ghi liên tiếp, chỉ gửi bản mới nhất.
  scheduleSave(key, data) {
    if (!this.enabled) return;
    try {
      this.pending.set(key, typeof data === 'string' ? data : JSON.stringify(data));
    } catch (_) {
      return;
    }
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush().catch(() => {});
    }, DEBOUNCE_MS);
    this.timer.unref?.();
  }

  async flush() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.saving) {
      await this.saving.catch(() => {});
    }
    if (!this.enabled || this.pending.size === 0) return;
    const batch = new Map(this.pending);
    this.pending.clear();
    this.saving = (async () => {
      for (const [key, json] of batch) {
        try {
          await this.upsert(key, json);
        } catch (err) {
          this.lastError = describeError(err);
          log(`⚠️ MongoDB ghi ${key} lỗi (giữ file, thử lại sau): ${this.lastError}`);
          if (!this.pending.has(key)) this.pending.set(key, json);
          this.armRetry();
        }
      }
    })();
    try {
      await this.saving;
    } finally {
      this.saving = null;
    }
  }

  armRetry() {
    if (this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.flush().catch(() => {});
    }, RETRY_MS);
    this.retryTimer.unref?.();
  }

  async close() {
    await this.flush().catch(() => {});
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.client) await this.client.close().catch(() => {});
  }

  status() {
    return {
      enabled: this.enabled,
      db: this.enabled ? config.mongoDb : null,
      pending: this.pending.size,
      lastSyncAt: this.lastSyncAt ? new Date(this.lastSyncAt).toISOString() : null,
      lastError: this.lastError,
      reason: this.enabled ? null : this.reason,
    };
  }
}

module.exports = new MongoStorage();
