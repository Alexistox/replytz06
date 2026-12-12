const fs = require('fs');
const crypto = require('crypto');
const config = require('./config');

const LEGACY_COLLECTION = 'kv';
const DEBOUNCE_MS = 1000;
const RETRY_MS = 30000;
const FILE_NEWER_MS = 60000;

// Mỗi key: collection riêng, mỗi mục là một document (xem được như bảng trong Compass/Atlas)
const KEYS = {
  settings: { collection: 'settings', toEntries: settingsToEntries, fromEntries: settingsFromEntries },
  'pic-links': { collection: 'pic_links', toEntries: linksToEntries, fromEntries: linksFromEntries },
};

function log(msg) {
  console.log(`[${new Date().toLocaleString('vi-VN')}] ${msg}`);
}

function describeError(err) {
  return String(err?.message || err).replace(/mongodb(\+srv)?:\/\/[^\s]+/gi, 'mongodb://***');
}

function hashOf(value) {
  return crypto.createHash('sha1').update(JSON.stringify(value)).digest('hex');
}

// settings.json -> mỗi khóa cấp 1 (groupSettings, pic3Settings, rateDesk...) là một document {_id, value}
function settingsToEntries(obj) {
  return Object.keys(obj || {}).map((k) => ({ _id: k, value: obj[k] === undefined ? null : obj[k] }));
}

function settingsFromEntries(docs) {
  const out = {};
  for (const d of docs) out[d._id] = d.value;
  return out;
}

// pic-links.json -> mỗi liên kết QR/bill là một document (giữ nguyên các trường của bản ghi)
function linksToEntries(list) {
  const arr = Array.isArray(list) ? list : [];
  const ids = arr.map((r) => (r && r.id !== undefined && r.id !== null ? String(r.id) : null));
  const unique = ids.every((v) => v !== null) && new Set(ids).size === ids.length;
  return arr.map((r, i) => ({ ...r, _id: unique ? ids[i] : `i${i}`, _order: i }));
}

function linksFromEntries(docs) {
  return [...docs]
    .sort((a, b) => (a._order || 0) - (b._order || 0))
    .map((d) => {
      const { _id, _order, updatedAt, ...rest } = d;
      return rest;
    });
}

class MongoStorage {
  constructor() {
    this.reset();
  }

  reset() {
    this.client = null;
    this.db = null;
    this.enabled = false;
    this.files = {};
    this.pending = new Map();
    this.synced = new Map(); // key -> Map(_id -> hash)
    this.timer = null;
    this.retryTimer = null;
    this.saving = null;
    this.lastSyncAt = null;
    this.lastError = null;
    this.reason = 'chưa cấu hình MONGODB_URI';
  }

  // files: { settings: '/path/settings.json', 'pic-links': '/path/pic-links.json' }
  async init(files, { db } = {}) {
    if (this.client) await this.client.close().catch(() => {});
    this.reset();
    this.files = files || {};

    if (!db) {
      if (!config.mongoUri) return this.disable('chưa đặt MONGODB_URI');
      if (!config.mongoDb) {
        return this.disable('có MONGODB_URI nhưng thiếu MONGODB_DB (không dùng DB mặc định để tránh ghi nhầm)');
      }
    }

    try {
      if (db) {
        this.db = db;
      } else {
        const { MongoClient } = require('mongodb');
        this.client = new MongoClient(config.mongoUri, { serverSelectionTimeoutMS: 8000 });
        await this.client.connect();
        this.db = this.client.db(config.mongoDb);
      }
      for (const key of Object.keys(this.files)) {
        if (KEYS[key]) await this.syncKey(key);
      }
      this.enabled = true;
      this.reason = '';
      log(`🍃 MongoDB đã kết nối (db: ${config.mongoDb || 'test-fake'})`);
    } catch (err) {
      this.lastError = describeError(err);
      this.enabled = false;
      this.db = null;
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

  col(key) {
    return this.db.collection(KEYS[key].collection);
  }

  async syncKey(key) {
    const file = this.files[key];
    const def = KEYS[key];
    const docs = await this.col(key).find({}).toArray();

    let fileMtime = 0;
    let fileValue;
    try {
      if (fs.existsSync(file)) {
        fileMtime = fs.statSync(file).mtimeMs;
        fileValue = JSON.parse(fs.readFileSync(file, 'utf8'));
      }
    } catch (_) {
      fileValue = undefined;
    }

    let mongoValue;
    let mongoTime = 0;
    if (docs.length > 0) {
      mongoValue = def.fromEntries(docs);
      for (const d of docs) {
        const t = d.updatedAt ? new Date(d.updatedAt).getTime() : 0;
        if (t > mongoTime) mongoTime = t;
      }
    } else {
      // Dữ liệu cũ dạng một chuỗi JSON trong collection kv (bản trước)
      const legacy = await this.db.collection(LEGACY_COLLECTION).findOne({ _id: key });
      if (legacy && typeof legacy.json === 'string') {
        try {
          mongoValue = JSON.parse(legacy.json);
          mongoTime = legacy.updatedAt ? new Date(legacy.updatedAt).getTime() : 0;
          log(`🍃 ${key}: chuyển từ bản JSON cũ (kv) sang bảng ${def.collection}`);
        } catch (_) {
          mongoValue = undefined;
        }
      }
    }

    this.synced.set(key, new Map(docs.map((d) => [String(d._id), { hash: this.entryHash(key, d), id: d._id }])));

    const fileNewer = fileValue !== undefined && fileMtime > mongoTime + FILE_NEWER_MS;
    if (mongoValue !== undefined && !fileNewer) {
      this.writeFile(file, key, mongoValue);
      if (docs.length === 0) await this.writeEntries(key, mongoValue);
      log(`🍃 Nạp ${key} từ MongoDB`);
      return;
    }
    if (mongoValue !== undefined) {
      log(`🍃 ${key}: file local mới hơn MongoDB, giữ file và đồng bộ lên Mongo`);
    }
    if (fileValue !== undefined) {
      await this.writeEntries(key, fileValue);
      log(`🍃 Đã đẩy ${key} từ file lên MongoDB`);
    }
  }

  entryHash(key, entry) {
    const { updatedAt, ...rest } = entry;
    return hashOf(rest);
  }

  writeFile(file, key, value) {
    const text = key === 'settings' ? JSON.stringify(value, null, 2) : JSON.stringify(value);
    fs.writeFileSync(file, text);
  }

  // Chỉ ghi các document thay đổi và xóa các document không còn
  async writeEntries(key, value) {
    const entries = KEYS[key].toEntries(value);
    const synced = this.synced.get(key) || new Map();
    const next = new Map();
    const ops = [];
    const now = new Date();
    for (const e of entries) {
      const id = String(e._id);
      const h = this.entryHash(key, e);
      next.set(id, { hash: h, id: e._id });
      if (synced.get(id)?.hash !== h) {
        ops.push({ replaceOne: { filter: { _id: e._id }, replacement: { ...e, updatedAt: now }, upsert: true } });
      }
    }
    for (const [id, old] of synced) {
      if (!next.has(id)) ops.push({ deleteOne: { filter: { _id: old.id } } });
    }
    if (ops.length > 0) await this.col(key).bulkWrite(ops, { ordered: false });
    this.synced.set(key, next);
    this.lastSyncAt = Date.now();
    this.lastError = null;
  }

  // Gọi sau khi đã ghi file; gộp các lần ghi liên tiếp, chỉ gửi bản mới nhất.
  scheduleSave(key, data) {
    if (!this.enabled || !KEYS[key]) return;
    try {
      this.pending.set(key, JSON.stringify(data));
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
          await this.writeEntries(key, JSON.parse(json));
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
