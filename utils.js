const fs = require('fs');
const crypto = require('crypto');
const { spawn } = require('child_process');
const config = require('./config');
const Storage = require('./storage');
const VietQrLib = require('./lib/vietqr');
const { findBankCode } = require('./lib/bankMapping');

class Utils {
  // Load settings từ file
  static loadSettings() {
    try {
      if (fs.existsSync(config.settingsFile)) {
        const data = fs.readFileSync(config.settingsFile, 'utf8');
        return JSON.parse(data);
      }
    } catch (error) {
      console.error('Lỗi khi load settings:', error);
    }
    
    // Return default settings nếu không load được
    return { ...config.defaultSettings };
  }

  // Save settings vào file
  static saveSettings(settings) {
    try {
      fs.writeFileSync(config.settingsFile, JSON.stringify(settings, null, 2));
      Storage.scheduleSave('settings', settings);
      return true;
    } catch (error) {
      console.error('Lỗi khi save settings:', error);
      return false;
    }
  }

  // Kiểm tra xem tin nhắn có match pattern giao dịch ngân hàng không
  static isTransactionMessage(messageText) {
    if (!messageText) return false;

    // Tiếng Việt: đủ 4 trường (Tiền vào|Tiền ra / Tài khoản / Lúc / Nội dung CK)
    // Hỗ trợ cả + (cộng) và - (trừ)
    const vnPatterns = [
      /(?:Tiền vào|Tiền ra):\s*[+\-−]?\s*[\d,]+\s*đ/i,
      /Tài khoản:\s*\d+\s*tại\s*\w+/i,
      /Lúc:\s*\d{4}-\d{2}-\d{2}\s*\d{2}:\d{2}:\d{2}/i,
      /Nội dung CK:/i,
    ];

    // Tiếng Trung: 入款 (vào) hoặc 出款 (ra) / 账户 / 时间 / 备注
    const cnPatterns = [
      /(?:入款|出款)[：:\uFF1A]\s*[+\-−＋]?\s*[\d,，．.\uFF0C]+\s*(?:元|块|CNY|￥)?/u,
      /账户[：:\uFF1A]\s*[\d\s*＊xXＸ\-\u2010‐]{4,}/u,
      /时间[：:\uFF1A]\s*(?:\d{4}-\d{2}-\d{2}\s+\d{1,2}:\d{2}(?::\d{2})?|\d{4}年\d{1,2}月\d{1,2}日\s*\d{1,2}:\d{2}(?::\d{2})?)/u,
      /备注[：:\uFF1A]/u,
    ];

    const vnOk = vnPatterns.every((p) => p.test(messageText));
    const cnOk = cnPatterns.every((p) => p.test(messageText));
    return vnOk || cnOk;
  }

  /**
   * Giao dịch cộng (+) cần /1 reply "1".
   * Giao dịch trừ (− / Tiền ra / 出款) → không reply.
   */
  static isCreditTransactionMessage(messageText) {
    if (!messageText || !Utils.isTransactionMessage(messageText)) return false;

    // VN: Tiền ra hoặc số âm → trừ
    if (/Tiền\s*ra\s*:/i.test(messageText)) return false;
    if (/(?:Tiền vào|Tiền ra):\s*[−\-]\s*[\d,]+\s*đ/i.test(messageText)) return false;
    if (/Tiền vào:\s*\+/i.test(messageText)) return true;

    // CN: 出款 → trừ; 入款 với dấu − → trừ; còn lại 入款 → cộng
    if (/出款[：:\uFF1A]/u.test(messageText)) return false;
    if (/入款[：:\uFF1A]\s*[−\-]/u.test(messageText)) return false;
    if (/入款[：:\uFF1A]/u.test(messageText)) return true;

    return false;
  }

  // Parse command từ tin nhắn (bỏ @BotUsername sau lệnh — Telegram hay gửi /cal@bot on)
  static parseCommand(messageText) {
    if (!messageText || !messageText.startsWith('/')) return null;

    const parts = messageText.trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return null;

    let command = parts[0].toLowerCase();
    const at = command.indexOf('@');
    if (at !== -1) {
      command = command.slice(0, at);
    }

    return {
      command,
      args: parts.slice(1),
    };
  }

  /** Chuẩn hóa user id (BigInt / Long / số) sang chuỗi so sánh */
  static normalizeUserId(id) {
    if (id == null) return '';
    if (typeof id === 'bigint') return id.toString();
    if (typeof id === 'number') return String(id);
    if (typeof id === 'object' && id.userId != null) {
      return Utils.normalizeUserId(id.userId);
    }
    if (typeof id === 'object' && typeof id.valueOf === 'function') {
      try {
        const v = id.valueOf();
        if (v !== id) return Utils.normalizeUserId(v);
      } catch (_e) {
        /* ignore */
      }
    }
    const t = String(id).trim();
    return t && !t.startsWith('[object ') ? t : '';
  }

  /** Chat id từ Message GramJS (supergroup thường là -100…) */
  static getMessageChatId(message) {
    if (!message) return '';
    const raw = message.chatId ?? message.peerId;
    if (raw == null) return '';
    if (typeof raw === 'bigint' || typeof raw === 'number') return raw.toString();
    if (typeof raw === 'string') return raw.trim();
    if (typeof raw === 'object') {
      if (raw.channelId != null) return `-100${Utils.normalizeUserId(raw.channelId)}`;
      if (raw.chatId != null) return `-${Utils.normalizeUserId(raw.chatId)}`;
    }
    const t = String(raw).trim();
    return t && !t.startsWith('[object ') ? t : '';
  }

  /** Lấy user ID người gửi (chuỗi) từ tin GramJS — ổn định hơn senderId?.toString() khi senderId là object/Long */
  static getMessageSenderUserId(message) {
    if (!message) return '';
    const sid = message.senderId;
    if (sid == null) return '';
    if (typeof sid === 'bigint') return sid.toString();
    if (typeof sid === 'number') return String(sid);
    if (typeof sid === 'string') return sid.trim();
    if (typeof sid === 'object') {
      if (sid.userId != null) {
        return Utils.getMessageSenderUserId({ senderId: sid.userId });
      }
      if (typeof sid.valueOf === 'function') {
        try {
          const v = sid.valueOf();
          if (v !== sid) return Utils.getMessageSenderUserId({ senderId: v });
        } catch (_e) {
          /* ignore */
        }
      }
    }
    try {
      const t = String(sid).trim();
      return t && !t.startsWith('[object ') ? t : '';
    } catch (_e) {
      return '';
    }
  }

  // Log với timestamp
  static log(message) {
    const timestamp = new Date().toLocaleString('vi-VN');
    console.log(`[${timestamp}] ${message}`);
  }

  // Format số tiền
  static formatAmount(text) {
    const match = text.match(/\+?([\d,]+)\s*đ/);
    return match ? match[1] : null;
  }

  // Extract account info
  static extractAccountInfo(text) {
    const accountMatch = text.match(/Tài khoản:\s*(\d+)\s*tại\s*(\w+)/i);
    const timeMatch = text.match(/Lúc:\s*(\d{4}-\d{2}-\d{2}\s*\d{2}:\d{2}:\d{2})/i);
    const contentMatch = text.match(/Nội dung CK:\s*(.+)/i);

    return {
      account: accountMatch ? accountMatch[1] : null,
      bank: accountMatch ? accountMatch[2] : null,
      time: timeMatch ? timeMatch[1] : null,
      content: contentMatch ? contentMatch[1].trim() : null
    };
  }

  // Kiểm tra tin nhắn có hình ảnh không
  static hasPhoto(message) {
    if (!message) return false;
    
    // Kiểm tra message có media không
    if (message.media) {
      // Kiểm tra các loại media chứa hình ảnh
      if (message.media.className === 'MessageMediaPhoto') {
        return true;
      }
      
      // Kiểm tra document (có thể là sticker, GIF, hoặc file hình ảnh)
      if (message.media.className === 'MessageMediaDocument') {
        const document = message.media.document;
        if (document && document.mimeType) {
          // Kiểm tra MIME type của hình ảnh
          return document.mimeType.startsWith('image/');
        }
      }
    }
    
    return false;
  }

  /**
   * Ảnh hoặc video trên tin GramJS.
   * Nhận MessageMediaPhoto, document image/*, document video/* (kể cả DocumentAttributeVideo).
   * Bỏ sticker và audio/voice.
   * @returns {'photo'|'video'|null}
   */
  static getZMediaKind(message) {
    if (!message || !message.media) return null;
    const media = message.media;
    if (media.className === 'MessageMediaPhoto') return 'photo';
    if (media.className !== 'MessageMediaDocument' || !media.document) return null;

    const doc = media.document;
    const mime = String(doc.mimeType || '').toLowerCase();
    const attrs = Array.isArray(doc.attributes) ? doc.attributes : [];
    const attrName = (a) => (a && (a.className || (a.constructor && a.constructor.name))) || '';
    if (attrs.some((a) => attrName(a) === 'DocumentAttributeSticker')) return null;
    if (attrs.some((a) => attrName(a) === 'DocumentAttributeAudio')) return null;

    if (mime.startsWith('image/')) return 'photo';
    const isVideo = attrs.some((a) => attrName(a) === 'DocumentAttributeVideo');
    if (mime.startsWith('video/') || isVideo) return 'video';
    return null;
  }

  /** Đuôi file khi lưu slot /z */
  static zMediaFileExtension(message, kind) {
    const mime = String(message?.media?.document?.mimeType || '').toLowerCase();
    if (kind === 'photo') {
      if (mime.includes('png')) return 'png';
      if (mime.includes('webp')) return 'webp';
      if (mime.includes('gif')) return 'gif';
      return 'jpg';
    }
    if (mime.includes('webm')) return 'webm';
    if (mime.includes('quicktime')) return 'mov';
    return 'mp4';
  }

  // Kiểm tra user match với target (username, user ID, hoặc self/me = tài khoản bot)
  static isTargetUser(sender, targetUser, botUser = null) {
    if (!sender || !targetUser) return false;

    const target = String(targetUser).trim();
    const selfAliases = ['self', 'me', '@me'];
    if (selfAliases.includes(target.toLowerCase())) {
      if (!botUser) return false;
      return Utils.normalizeUserId(sender.id) === Utils.normalizeUserId(botUser.id);
    }

    // Kiểm tra username
    if (target.startsWith('@')) {
      const username = target.slice(1);
      return sender.username && sender.username.toLowerCase() === username.toLowerCase();
    }

    // Kiểm tra user ID
    if (target.match(/^\d+$/)) {
      return Utils.normalizeUserId(sender.id) === target;
    }

    return false;
  }

  // =================  FORWARD RULES FUNCTIONS =================

  // Thêm forward rule mới
  static addForwardRule(settings, sourceGroupId, destGroupId, trigger, createdBy) {
    if (!settings.forwardRules) {
      settings.forwardRules = [];
    }

    // Normalize trigger (chỉ lowercase cho text, giữ nguyên emoji)
    const normalizedTrigger = Utils.normalizeTrigger(trigger);

    // Kiểm tra rule đã tồn tại chưa
    const existingRule = settings.forwardRules.find(rule => 
      rule.sourceGroupId === sourceGroupId && 
      rule.destGroupId === destGroupId && 
      rule.trigger === normalizedTrigger
    );
    
    if (existingRule) {
      return { success: false, message: 'Rule đã tồn tại!' };
    }
    
    // Thêm rule mới
    const newRule = {
      sourceGroupId: sourceGroupId,
      destGroupId: destGroupId,
      trigger: normalizedTrigger,
      createdBy: createdBy,
      createdTime: new Date().toISOString(),
      status: "active"
    };
    
    settings.forwardRules.push(newRule);
    return { success: true, rule: newRule };
  }

  // Xóa forward rule
  static removeForwardRule(settings, sourceGroupId, destGroupId, trigger) {
    if (!settings.forwardRules) {
      return { success: false, message: 'Không tìm thấy rule nào!' };
    }

    const normalizedTrigger = Utils.normalizeTrigger(trigger);
    
    const index = settings.forwardRules.findIndex(rule => 
      rule.sourceGroupId === sourceGroupId && 
      rule.destGroupId === destGroupId && 
      rule.trigger === normalizedTrigger
    );
    
    if (index !== -1) {
      const removedRule = settings.forwardRules[index];
      settings.forwardRules.splice(index, 1);
      return { success: true, rule: removedRule };
    }
    
    return { success: false, message: 'Không tìm thấy rule này!' };
  }

  // Tìm forward rule phù hợp; cùng nhóm nguồn + trigger thì rule tạo sau được ưu tiên
  static findForwardRule(settings, sourceGroupId, trigger) {
    if (!settings.forwardRules) {
      return null;
    }

    const normalizedTrigger = Utils.normalizeTrigger(trigger);
    let latest = null;

    for (const rule of settings.forwardRules) {
      if (
        rule.sourceGroupId !== sourceGroupId ||
        rule.trigger !== normalizedTrigger ||
        rule.status !== "active"
      ) {
        continue;
      }
      if (!latest || (rule.createdTime || '') >= (latest.createdTime || '')) {
        latest = rule;
      }
    }

    return latest;
  }

  // Lấy tất cả active forward rules
  static getActiveForwardRules(settings) {
    if (!settings.forwardRules) {
      return [];
    }

    return settings.forwardRules.filter(rule => rule.status === "active");
  }

  // =================  MESSAGE COPY FUNCTIONS =================

  // Xác định loại tin nhắn
  static getMessageType(message) {
    if (!message) return "unknown";
    
    // Kiểm tra xem có phải media group (album) không
    if (message.groupedId) {
      if (message.photo) return "album ảnh";
      if (message.video) return "album video";
      if (message.document) return "album file";
      return "album media";
    }
    
    if (message.photo) return "ảnh";
    if (message.video) return "video";
    if (message.document) return "file";
    if (message.audio) return "audio";
    if (message.voice) return "voice message";
    if (message.sticker) return "sticker";
    if (message.animation) return "animation";
    if (message.text || message.message) return "văn bản";
    
    return "nội dung khác";
  }

  // Kiểm tra xem tin nhắn có thể copy được không
  static canCopyMessage(message) {
    if (!message) return false;
    
    // GramJS: thường có .media; bot cũ kiểm tra .photo/.video từ API khác
    return !!(
      message.text ||
      message.message ||
      message.media ||
      message.groupedId ||
      message.photo ||
      message.video ||
      message.document ||
      message.audio ||
      message.voice ||
      message.sticker ||
      message.animation
    );
  }

  // Kiểm tra xem tin nhắn có phải media group (album) không
  // Lưu ý: GramJS đôi khi có groupedId: null — null !== undefined nên trước đây bị nhầm là album → "Invalid groupedId: null"
  static isMediaGroup(message) {
    if (!message) return false;
    const g = message.groupedId;
    return g !== undefined && g !== null;
  }

  /** Ảnh thuộc album (cùng groupedId), xếp theo id tăng dần. */
  static albumPhotosOf(messages, groupedId) {
    if (groupedId === undefined || groupedId === null) return [];
    const gid = String(groupedId);
    return (messages || [])
      .filter(
        (m) =>
          m &&
          m.id != null &&
          m.groupedId != null &&
          String(m.groupedId) === gid &&
          Utils.hasPhoto(m)
      )
      .sort((a, b) => a.id - b.id);
  }

  /** Một album chỉ reply một lần, gắn vào ảnh đầu (id nhỏ nhất). */
  static pic2AlbumReplyTarget(photos) {
    const list = (photos || []).filter((m) => m && m.id != null);
    if (!list.length) return null;
    return list.slice().sort((a, b) => a.id - b.id)[0];
  }

  // Kiểm tra loại media trong group
  static getMediaGroupType(message) {
    if (!Utils.isMediaGroup(message)) return null;
    
    if (message.photo) return 'photo';
    if (message.video) return 'video';
    if (message.document) return 'document';
    
    // Check by media class name if direct properties not available
    if (message.media) {
      if (message.media.className === 'MessageMediaPhoto') return 'photo';
      if (message.media.className === 'MessageMediaDocument') {
        // Could be video, document, or other file type
        return 'document';
      }
    }
    
    return 'mixed';
  }

  /** null: theo env. true/false: lệnh /policy vừa đặt. */
  static copyPolicyEnabled = null;

  static setCopyPolicyEnabled(enabled) {
    Utils.copyPolicyEnabled = enabled === true;
  }

  /** Tắt bộ lọc: /policy off, hoặc COPY_POLICY_FILTER=0 khi chưa có lệnh. */
  static isCopyPolicyFilterEnabled() {
    if (Utils.copyPolicyEnabled === true || Utils.copyPolicyEnabled === false) {
      return Utils.copyPolicyEnabled;
    }
    const v = process.env.COPY_POLICY_FILTER;
    return v !== '0' && v !== 'false';
  }

  static _normalizeForPolicyMatch(s) {
    if (!s || typeof s !== 'string') return '';
    return s
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/g, 'd')
      .replace(/Đ/g, 'd');
  }

  /** Chuỗi con (Latin/VN): nếu một dòng caption chứa → bỏ cả dòng khi copy */
  static getCopyPolicyLineSubstrings() {
    return [
      'casino', 'slot game', 'game slot', 'no hu', 'nổ hũ', 'nohu', 'tai xiu', 'tài xỉu',
      'xoc dia', 'xóc đĩa', 'ca do', 'cá độ', 'ca cuoc', 'cá cược', 'keo nha', 'kèo nhà',
      'kubet', 'jun88', 'hi88', 'shbet', 'fb88', '789bet', 'f8bet', 'debet', 'ae88',
      'm88.com', 'w88', 'vwin', 'bk8', 'cmd368', '188bet', '12bet', 'letou',
      'dang ky nhan', 'đăng ký nhận', 'nap lan dau', 'nạp lần đầu', 'hoan tra', 'hoàn trả',
      'tang thuong', 'tặng thưởng', 'giftcode', 'gift code', 'link dang ky', 'link đăng ký',
      'game bai', 'game bài', 'baccarat', 'poker online', 'xổ số online', 'xo so online',
      'quang cao', 'quảng cáo', '#ad', 'sponsored', 'affiliate',
      'nhan thuong mien phi', 'nhận thưởng miễn phí', 'uu dai', 'ưu đãi khủng',
      'choi ngay', 'chơi ngay', 'dang ky ngay', 'đăng ký ngay', 'telegram bot game',
    ];
  }

  /**
   * Tiếng Trung (giản thể/phồn thể thường gặp) + từ la tinh trong spam cờ bạc TQ
   * So khớp trực tiếp trên chuỗi gốc (không bỏ dấu CJK).
   */
  static getCopyPolicyChineseSubstrings() {
    return [
      '博彩', '娱乐城', '线上娱乐', '真人娱乐', '电子真人', '体育真人', '真人盘',
      '赌场', '实体赌场', '线上下注', '线上博彩', '华人博彩', '博彩娱乐', '博彩平台',
      '出款', '提款', '提现', '秒出', '秒出款', '秒提款', '不限提款', '提款无上限',
      '注册就送', '注册送', '神秘彩金', '首存', '存款送', '存款天天送', '大派送',
      '福利拉满', '全网首发', '品牌铸就', '耗资百', '耗资10亿', '耗资10亿美金',
      '行业第一', '业界龙头', '顶级品牌', '全球布局', '娱乐造富', '无惧爆庄',
      '百亿任提', '华人专属', '包出款', '零审核', '0审核', '相信品牌', '值得信赖',
      '老品牌', '创造人生', '新财富', '联合双担保', '钱庄', '每日亏损', '每日返',
      '实力U台', 'U台', '柬埔寨', '东南亚', '亚太', 'PG集团', '8cc集团', 'QSTY',
      'Y3国际', 'N1国际', '2028体育', '汉城出海', '娱乐首选', '豪赌', '爆大奖',
      '提款次数', '提款额度', '全球顶级华人', '百家乐', '电子百家乐',
      '相信品牌的力量', '娱乐城点击', '最优质的博彩', '长期储备资金',
      '集团耗资', '打造全网最顶级', '线上娱乐城', '博彩娱乐城',
    ];
  }

  static countCjkIdeographs(line) {
    if (!line) return 0;
    const m = line.match(/[\u4e00-\u9fff\u3400-\u4dbf]/g);
    return m ? m.length : 0;
  }

  /**
   * Heuristic: dòng có nhiều chữ Hán + mẫu quảng cáo cờ bạc (khối【】, domain + từ khóa…)
   */
  static lineMatchesChineseGamblingHeuristic(line) {
    const cjk = Utils.countCjkIdeographs(line);
    if (cjk < 6) return false;

    const gamblingChars = /[博彩赌彩娱城金款注盘提送注册银亿萬万U台资]/.test(line);
    if (cjk >= 8 && gamblingChars && /【[^】]{8,}】/.test(line)) {
      return true;
    }

    if (cjk >= 10 && /\.(com|net|vip|cc|bet|top|org)\b/i.test(line) && gamblingChars) {
      return true;
    }

    if (cjk >= 14 && /(国际|集团|平台|品牌|实力|全球|顶级|专属)/.test(line) && gamblingChars) {
      return true;
    }

    if (cjk >= 6 && /(欢迎加入|点击导航|联系人：|客服)/.test(line) && gamblingChars) {
      return true;
    }

    return false;
  }

  static lineMatchesChineseCopyBlacklist(line) {
    if (!line) return false;
    if (Utils.getCopyPolicyChineseSubstrings().some((kw) => line.includes(kw))) {
      return true;
    }
    if (Utils.lineMatchesChineseGamblingHeuristic(line)) {
      return true;
    }
    return false;
  }

  static lineMatchesCopyPolicyBlacklist(line) {
    if (!line || !Utils.isCopyPolicyFilterEnabled()) return false;
    if (Utils.lineMatchesChineseCopyBlacklist(line)) {
      return true;
    }
    const n = Utils._normalizeForPolicyMatch(line);
    if (!n) return false;
    if (/https?:\/\/[^\s]*(?:kubet|jun88|hi88|shbet|fb88|789bet|f8bet|casino|88bet|debet|bk8|cmd368)[^\s]*/i.test(line)) {
      return true;
    }
    return Utils.getCopyPolicyLineSubstrings().some((kw) =>
      n.includes(Utils._normalizeForPolicyMatch(kw))
    );
  }

  /** Loại bỏ dòng chứa QC/cờ bạc; thu gọn khoảng trắng */
  static sanitizeCopyText(text) {
    if (!text || typeof text !== 'string') return '';
    if (!Utils.isCopyPolicyFilterEnabled()) return text;
    const lines = text.split(/\n/);
    const kept = lines.filter((line) => !Utils.lineMatchesCopyPolicyBlacklist(line));
    return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  /** Pic2: bỏ qua reply nếu caption ảnh là "x" hoặc "0" (không phân biệt hoa thường với x) */
  static shouldSkipPic2DueToCaption(message) {
    if (!message) return false;
    const caption = (message.message || message.text || '').trim();
    if (!caption) return false;
    const lower = caption.toLowerCase();
    return lower === 'x' || caption === '0';
  }

  /** Setforward mirror: reply ở nhóm B đúng chữ 1 / 2 / 3 */
  static isForwardMirrorConfirmText(text) {
    if (text == null) return false;
    const t = String(text).trim();
    return t === '1' || t === '2' || t === '3';
  }

  /** Pic3: reply ở nhóm B báo bảo trì / không chuyển được → mirror tiếng Trung ở A */
  static isPic3MaintenanceReplyText(text) {
    const compact = Utils.stripVi(text)
      .replace(/[^a-z0-9\s]/g, ' ')
      .replace(/\s+/g, '')
      .trim();
    return compact === 'baotri' || compact === 'khongchuyenduoc';
  }

  /** Chuẩn hóa user id cho /trigger (số, @user, self/me) → chuỗi lưu settings */
  static normalizeMirrorTriggerUserRef(userRef, botUser = null) {
    if (userRef == null) return '';
    const raw = String(userRef).trim();
    if (!raw) return '';
    const lower = raw.toLowerCase();
    if (lower === 'self' || lower === 'me' || lower === '@me') {
      return botUser ? Utils.normalizeUserId(botUser.id) : 'self';
    }
    if (raw.startsWith('@')) return raw.toLowerCase();
    return Utils.normalizeUserId(raw) || raw;
  }

  static getMirrorTriggerUsers(settings, groupId) {
    if (!settings?.mirrorTriggers || typeof settings.mirrorTriggers !== 'object') {
      return [];
    }
    for (const gid of Utils.getAlternateGroupIds(groupId)) {
      const list = settings.mirrorTriggers[gid];
      if (Array.isArray(list)) return list.map(String);
    }
    return [];
  }

  static isMirrorTriggerUser(settings, groupId, userId, botUser = null, sender = null) {
    const uid = Utils.normalizeUserId(userId);
    const list = Utils.getMirrorTriggerUsers(settings, groupId);
    if (!list.length) return false;
    for (const entry of list) {
      const e = String(entry).trim();
      if (!e) continue;
      if (e.startsWith('@')) {
        const uname = sender?.username || '';
        if (uname && uname.toLowerCase() === e.slice(1).toLowerCase()) return true;
        continue;
      }
      if (uid && Utils.normalizeUserId(e) === uid) return true;
      if ((e === 'self' || e === 'me') && botUser && uid && Utils.normalizeUserId(botUser.id) === uid) {
        return true;
      }
    }
    return false;
  }

  static addMirrorTriggerUser(settings, groupId, userRef, botUser = null) {
    if (!settings.mirrorTriggers || typeof settings.mirrorTriggers !== 'object') {
      settings.mirrorTriggers = {};
    }
    const gid = String(groupId);
    const stored = Utils.normalizeMirrorTriggerUserRef(userRef, botUser);
    if (!stored) return { success: false, message: 'User ID không hợp lệ' };
    if (!settings.mirrorTriggers[gid]) settings.mirrorTriggers[gid] = [];
    const list = settings.mirrorTriggers[gid];
    if (list.some((x) => String(x) === stored)) {
      return { success: false, message: 'User đã có trong danh sách trigger' };
    }
    list.push(stored);
    return { success: true, userId: stored };
  }

  static removeMirrorTriggerUser(settings, groupId, userRef, botUser = null) {
    if (!settings.mirrorTriggers || typeof settings.mirrorTriggers !== 'object') {
      return { success: false, message: 'Chưa có trigger nào' };
    }
    const stored = Utils.normalizeMirrorTriggerUserRef(userRef, botUser);
    for (const gid of Utils.getAlternateGroupIds(groupId)) {
      const list = settings.mirrorTriggers[gid];
      if (!Array.isArray(list)) continue;
      const idx = list.findIndex((x) => String(x) === stored);
      if (idx === -1) continue;
      list.splice(idx, 1);
      if (list.length === 0) delete settings.mirrorTriggers[gid];
      return { success: true, userId: stored };
    }
    return { success: false, message: 'Không tìm thấy user trong trigger của nhóm này' };
  }

  /** Forward giữ nguyên caption gốc — bỏ qua nếu toàn bộ chữ là QC/cờ bạc (đã lọc hết) */
  static shouldSkipForwardDueToCopyPolicy(message) {
    if (!message || !Utils.isCopyPolicyFilterEnabled()) return false;
    const raw = (message.message || message.text || '').trim();
    if (raw.length < 8) return false;
    const cleaned = Utils.sanitizeCopyText(raw);
    return cleaned.length === 0;
  }

  /** Tin chỉ chữ mà sau lọc không còn nội dung → không gửi */
  static shouldSkipTextOnlyCopyDueToPolicy(message) {
    if (!message || !Utils.isCopyPolicyFilterEnabled()) return false;
    if (message.media || message.groupedId != null) return false;
    const raw = (message.message || message.text || '').trim();
    if (raw.length < 6) return false;
    return Utils.sanitizeCopyText(raw).length === 0;
  }

  // Validate Group ID format
  static isValidGroupId(groupId) {
    // Group ID phải là số âm (bắt đầu bằng -)
    return /^-\d+$/.test(groupId);
  }

  // Format thời gian cho hiển thị
  static formatDate(dateString) {
    try {
      const date = new Date(dateString);
      return date.toLocaleString('vi-VN');
    } catch (error) {
      return 'Unknown date';
    }
  }

  // Normalize trigger (giữ nguyên emoji, lowercase text)
  static normalizeTrigger(trigger) {
    if (!trigger) return '';
    
    // Trim whitespace
    trigger = trigger.trim();
    
    // Kiểm tra nếu trigger chỉ chứa emoji (không có chữ/số)
    const emojiRegex = /^[\u{1F300}-\u{1F9FF}\u{1F600}-\u{1F64F}\u{1F680}-\u{1F6FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{1F900}-\u{1F9FF}\u{1F1E0}-\u{1F1FF}]+$/u;
    
    if (emojiRegex.test(trigger)) {
      // Nếu chỉ là emoji, giữ nguyên
      return trigger;
    }
    
    // Nếu có text, chuyển thành lowercase
    return trigger.toLowerCase();
  }

  // Kiểm tra xem string có chứa emoji không
  static hasEmoji(text) {
    const emojiRegex = /[\u{1F300}-\u{1F9FF}\u{1F600}-\u{1F64F}\u{1F680}-\u{1F6FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{1F900}-\u{1F9FF}\u{1F1E0}-\u{1F1FF}]/u;
    return emojiRegex.test(text);
  }

  // Tách emoji và text từ string
  static extractEmojis(text) {
    const emojiRegex = /[\u{1F300}-\u{1F9FF}\u{1F600}-\u{1F64F}\u{1F680}-\u{1F6FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{1F900}-\u{1F9FF}\u{1F1E0}-\u{1F1FF}]/gu;
    const emojis = text.match(emojiRegex) || [];
    const textWithoutEmojis = text.replace(emojiRegex, '').trim();
    
    return {
      emojis: emojis,
      text: textWithoutEmojis,
      hasEmoji: emojis.length > 0
    };
  }

  // ================= FORWARD2 RULES FUNCTIONS =================
  
  // Thêm forward2 rule mới (forward từ bất kỳ nhóm nào đến 1 nhóm cụ thể)
  static addForward2Rule(settings, destGroupId, trigger, createdBy) {
    if (!settings.forward2Rules) {
      settings.forward2Rules = [];
    }

    // Normalize trigger
    const normalizedTrigger = Utils.normalizeTrigger(trigger);

    // Kiểm tra rule đã tồn tại chưa
    const existingRule = settings.forward2Rules.find(rule => 
      rule.destGroupId === destGroupId && 
      rule.trigger === normalizedTrigger
    );
    
    if (existingRule) {
      return { success: false, message: 'Rule forward2 đã tồn tại!' };
    }
    
    // Thêm rule mới
    const newRule = {
      destGroupId: destGroupId,
      trigger: normalizedTrigger,
      createdBy: createdBy,
      createdTime: new Date().toISOString(),
      status: "active"
    };
    
    settings.forward2Rules.push(newRule);
    return { success: true, rule: newRule };
  }

  // Xóa forward2 rule
  static removeForward2Rule(settings, destGroupId, trigger) {
    if (!settings.forward2Rules) {
      return { success: false, message: 'Không tìm thấy rule forward2 nào!' };
    }

    const normalizedTrigger = Utils.normalizeTrigger(trigger);
    
    const index = settings.forward2Rules.findIndex(rule => 
      rule.destGroupId === destGroupId && 
      rule.trigger === normalizedTrigger
    );
    
    if (index !== -1) {
      const removedRule = settings.forward2Rules[index];
      settings.forward2Rules.splice(index, 1);
      return { success: true, rule: removedRule };
    }
    
    return { success: false, message: 'Không tìm thấy rule forward2 này!' };
  }

  // Tìm forward2 rule phù hợp; cùng trigger thì rule tạo sau được ưu tiên
  static findForward2Rule(settings, trigger) {
    if (!settings.forward2Rules) {
      return null;
    }

    const normalizedTrigger = Utils.normalizeTrigger(trigger);
    let latest = null;

    for (const rule of settings.forward2Rules) {
      if (rule.trigger !== normalizedTrigger || rule.status !== "active") {
        continue;
      }
      if (!latest || (rule.createdTime || '') >= (latest.createdTime || '')) {
        latest = rule;
      }
    }

    return latest;
  }

  // Lấy tất cả active forward2 rules
  static getActiveForward2Rules(settings) {
    if (!settings.forward2Rules) {
      return [];
    }

    return settings.forward2Rules.filter(rule => rule.status === "active");
  }

  // ================== ADMIN MANAGEMENT ==================

  static getPermanentAdminUserIds() {
    const raw = config.permanentAdminUserIds;
    if (!Array.isArray(raw)) {
      return [];
    }
    return raw.map((id) => String(id).trim()).filter(Boolean);
  }

  static isPermanentAdmin(userId) {
    const id = String(userId == null ? '' : userId).trim();
    if (!id) return false;
    return Utils.getPermanentAdminUserIds().includes(id);
  }

  // Add admin user
  static addAdmin(settings, userId) {
    if (!settings.adminUsers) {
      settings.adminUsers = [];
    }

    const userIdStr = userId.toString();

    if (Utils.isPermanentAdmin(userIdStr)) {
      return { success: false, message: 'User này đã là admin cố định (config)' };
    }

    if (settings.adminUsers.includes(userIdStr)) {
      return { success: false, message: 'User đã là admin rồi' };
    }

    settings.adminUsers.push(userIdStr);
    return { success: true, message: 'Đã thêm admin thành công' };
  }

  // Remove admin user
  static removeAdmin(settings, userId) {
    const userIdStr = userId.toString();
    if (Utils.isPermanentAdmin(userIdStr)) {
      return { success: false, message: 'Không thể xóa admin cố định trong config' };
    }

    if (!settings.adminUsers) {
      settings.adminUsers = [];
      return { success: false, message: 'Không có admin nào' };
    }

    const index = settings.adminUsers.indexOf(userIdStr);
    
    if (index === -1) {
      return { success: false, message: 'User không phải admin' };
    }
    
    settings.adminUsers.splice(index, 1);
    return { success: true, message: 'Đã xóa admin thành công' };
  }

  // Check if user is admin
  static isAdmin(settings, userId) {
    const userIdStr = userId.toString();
    if (Utils.isPermanentAdmin(userIdStr)) {
      return true;
    }
    if (!settings.adminUsers || settings.adminUsers.length === 0) {
      return false;
    }
    return settings.adminUsers.includes(userIdStr);
  }

  // Get all admin users (gồm admin cố định trong config + adminUsers)
  static getAdminList(settings) {
    const fromSettings = settings.adminUsers || [];
    const out = [];
    const seen = new Set();
    for (const id of Utils.getPermanentAdminUserIds()) {
      if (!seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
    for (const id of fromSettings) {
      const s = String(id).trim();
      if (s && !seen.has(s)) {
        seen.add(s);
        out.push(s);
      }
    }
    return out;
  }

  // ================== PIC2 SETTINGS ==================

  static newPic2RuleId() {
    return crypto.randomBytes(4).toString('hex');
  }

  /** Migrate pic2Settings: mỗi group là mảng rule có id; object cũ (một rule) -> mảng một phần tử */
  static normalizePic2Settings(settings) {
    if (!settings.pic2Settings || typeof settings.pic2Settings !== 'object') {
      return false;
    }
    let changed = false;
    for (const gid of Object.keys(settings.pic2Settings)) {
      const v = settings.pic2Settings[gid];
      if (Array.isArray(v)) {
        for (const r of v) {
          if (r && typeof r === 'object' && !r.id) {
            r.id = Utils.newPic2RuleId();
            changed = true;
          }
        }
        continue;
      }
      if (v && typeof v === 'object' && v.targetUser != null) {
        settings.pic2Settings[gid] = [{ ...v, id: v.id || `legacy_${gid}` }];
        changed = true;
      }
    }
    return changed;
  }

  static countPic2Rules(settings) {
    if (!settings.pic2Settings) return 0;
    let n = 0;
    for (const v of Object.values(settings.pic2Settings)) {
      if (Array.isArray(v)) n += v.length;
    }
    return n;
  }

  /** Cùng một nhóm Telegram có thể lưu ID dạng -100… hoặc -… ngắn hơn */
  static getAlternateGroupIds(groupId) {
    const id = String(groupId);
    const alts = new Set([id]);
    if (id.startsWith('-100') && id.length > 4) {
      alts.add(`-${id.slice(4)}`);
    } else if (/^-\d+$/.test(id)) {
      alts.add(`-100${id.slice(1)}`);
    }
    return Array.from(alts);
  }

  /** Mọi id/@user của một rule pic2: targetUser (rule cũ) + extraTargets (thêm bằng /pic2 add). */
  static getPic2RuleTargets(rule) {
    const out = [];
    const seen = new Set();
    const push = (t) => {
      const s = String(t == null ? '' : t).trim();
      if (!s || seen.has(s.toLowerCase())) return;
      seen.add(s.toLowerCase());
      out.push(s);
    };
    push(rule?.targetUser);
    if (Array.isArray(rule?.extraTargets)) rule.extraTargets.forEach(push);
    return out;
  }

  static getPic2RulesForGroup(settings, groupId) {
    if (!settings?.pic2Settings) return [];
    for (const gid of Utils.getAlternateGroupIds(groupId)) {
      const raw = settings.pic2Settings[gid];
      if (!raw) continue;
      if (Array.isArray(raw)) return raw;
      if (raw && typeof raw === 'object' && raw.targetUser != null) return [raw];
    }
    return [];
  }

  // ================== BẢNG DANH SÁCH (monospace) ==================

  static escapeHtml(text) {
    return String(text == null ? '' : text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  /** Độ rộng hiển thị trong ô monospace (CJK/emoji rộng 2, dấu kết hợp 0). */
  static displayWidth(text) {
    let w = 0;
    for (const ch of String(text == null ? '' : text).normalize('NFC')) {
      const cp = ch.codePointAt(0);
      if (cp === 0x200d || cp === 0xfe0f || (cp >= 0x300 && cp <= 0x36f)) continue;
      const wide =
        (cp >= 0x1100 && cp <= 0x115f) ||
        (cp >= 0x2e80 && cp <= 0xa4cf) ||
        (cp >= 0xac00 && cp <= 0xd7a3) ||
        (cp >= 0xf900 && cp <= 0xfaff) ||
        (cp >= 0xfe30 && cp <= 0xfe6f) ||
        (cp >= 0xff00 && cp <= 0xff60) ||
        (cp >= 0xffe0 && cp <= 0xffe6) ||
        (cp >= 0x1f300 && cp <= 0x1faff) ||
        (cp >= 0x20000 && cp <= 0x3fffd);
      w += wide ? 2 : 1;
    }
    return w;
  }

  static truncateDisplay(text, max) {
    const s = String(text == null ? '' : text).normalize('NFC');
    if (Utils.displayWidth(s) <= max) return s;
    let out = '';
    let w = 0;
    for (const ch of s) {
      const cw = Utils.displayWidth(ch);
      if (w + cw > max - 1) break;
      out += ch;
      w += cw;
    }
    return `${out}…`;
  }

  static cellLines(cell) {
    const arr = Array.isArray(cell) ? cell : [cell];
    const lines = arr
      .map((v) => String(v == null ? '' : v).replace(/[`\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim());
    return lines.length ? lines : [''];
  }

  /**
   * Bảng monospace căn cột. columns: [{ title, max }], rows: mảng ô (chuỗi hoặc mảng dòng).
   * Trả về văn bản thuần (chưa bọc <pre>).
   */
  static formatTable(columns, rows) {
    const grid = rows.map((row) =>
      columns.map((col, i) => Utils.cellLines(row[i]).map((l) => Utils.truncateDisplay(l, col.max || 30)))
    );
    const widths = columns.map((col, i) => {
      let w = Utils.displayWidth(col.title);
      for (const cells of grid) for (const l of cells[i]) w = Math.max(w, Utils.displayWidth(l));
      return Math.min(w, col.max || 30);
    });
    const pad = (s, w) => s + ' '.repeat(Math.max(0, w - Utils.displayWidth(s)));
    const fmt = (cells) => cells.map((c, i) => pad(c, widths[i])).join(' | ').trimEnd();
    const out = [fmt(columns.map((c) => c.title)), widths.map((w) => '-'.repeat(w)).join('-+-')];
    for (const cells of grid) {
      const height = Math.max(...cells.map((c) => c.length));
      for (let i = 0; i < height; i++) out.push(fmt(cells.map((c) => c[i] || '')));
    }
    return out.join('\n');
  }

  /**
   * Một mục bảng (tiêu đề + bảng) thành các tin HTML <= maxLen, tách theo hàng khi quá dài.
   * @returns {string[]}
   */
  static buildTableMessages({ title, columns, rows, maxLen = 3500 }) {
    const head = title ? `${Utils.escapeHtml(title)}\n` : '';
    const render = (subset, first) =>
      `${first ? head : `${head ? Utils.escapeHtml(`${title} (tiếp)`) + '\n' : ''}`}<pre>${Utils.escapeHtml(
        Utils.formatTable(columns, subset)
      )}</pre>`;
    const messages = [];
    let chunk = [];
    for (const row of rows) {
      const candidate = [...chunk, row];
      if (chunk.length && render(candidate, !messages.length).length > maxLen) {
        messages.push(render(chunk, !messages.length));
        chunk = [row];
      } else {
        chunk = candidate;
      }
    }
    if (chunk.length || !messages.length) messages.push(render(chunk, !messages.length));
    return messages;
  }

  /** Ghép các khối HTML nhỏ vào cùng tin nhắn khi còn chỗ. */
  static packHtmlBlocks(blocks, maxLen = 3800) {
    const out = [];
    let cur = '';
    for (const b of blocks) {
      if (cur && cur.length + b.length + 2 > maxLen) {
        out.push(cur);
        cur = b;
      } else {
        cur = cur ? `${cur}\n\n${b}` : b;
      }
    }
    if (cur) out.push(cur);
    return out;
  }

  // ================== PIC3 (QR ngân hàng VN: nhóm A → nhóm B) ==================

  static getPicFwdRulesForGroup(settings, settingsKey, groupId) {
    const all = settings?.[settingsKey];
    if (!all) return [];
    for (const gid of Utils.getAlternateGroupIds(groupId)) {
      const raw = all[gid];
      if (Array.isArray(raw) && raw.length) return raw;
    }
    return [];
  }

  static getPic3RulesForGroup(settings, groupId) {
    return Utils.getPicFwdRulesForGroup(settings, 'pic3Settings', groupId);
  }

  /**
   * /pic3 on <nhóm A> <nhóm B> <id1,id2,@user> [caption riêng]
   * @returns {{ sourceGroupId: string, destGroupId: string, allowed: string[], caption: string } | { error: string }}
   */
  static parsePic3OnArgs(args) {
    if (!Array.isArray(args) || args.length < 3) {
      return { error: 'Thiếu tham số' };
    }
    const [sourceGroupId, destGroupId, idsRaw] = args;
    if (!/^-?\d+$/.test(sourceGroupId)) return { error: 'Nhóm A không hợp lệ (phải là số)' };
    if (!/^-?\d+$/.test(destGroupId)) return { error: 'Nhóm B không hợp lệ (phải là số)' };
    if (Utils.getAlternateGroupIds(sourceGroupId).includes(String(destGroupId))) {
      return { error: 'Nhóm A và nhóm B phải khác nhau' };
    }
    const ids = Utils.parsePic3Ids(idsRaw);
    if (ids.error) return ids;
    return {
      sourceGroupId,
      destGroupId,
      allowed: ids.allowed,
      caption: args.slice(3).join(' ').trim(),
    };
  }

  /** "123,@user,self" → { allowed: [...] } hoặc { error } */
  static parsePic3Ids(idsRaw) {
    const allowed = String(idsRaw || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (!allowed.length) return { error: 'Chưa có id được phép' };
    for (const token of allowed) {
      const ok =
        /^\d+$/.test(token) ||
        /^@[A-Za-z0-9_]{3,}$/.test(token) ||
        ['self', 'me', '@me'].includes(token.toLowerCase());
      if (!ok) return { error: `Id không hợp lệ: ${token}` };
    }
    return { allowed: Array.from(new Set(allowed)) };
  }

  /** Caption gốc + caption riêng + số thứ tự (luôn có số thứ tự). Giới hạn 1024 ký tự của Telegram. */
  /** Ngày theo giờ Việt Nam (YYYY-MM-DD), dùng để reset số thứ tự Pic3/Pic4 lúc 0h. */
  static vnDateKey(now = Date.now()) {
    return new Date(Number(now) + 7 * 3600 * 1000).toISOString().slice(0, 10);
  }

  /** Số thứ tự đã dùng trong ngày VN hiện tại (0 nếu rule chưa gửi gì hôm nay). */
  static picFwdCounterToday(rule, now = Date.now()) {
    if (!rule) return 0;
    if (rule.counterDate && rule.counterDate !== Utils.vnDateKey(now)) return 0;
    return Number(rule.counter) || 0;
  }

  /** Mili giây còn lại tới 0h giờ Việt Nam. */
  static msUntilNextVnMidnight(now = Date.now()) {
    const vn = Number(now) + 7 * 3600 * 1000;
    const day = 24 * 3600 * 1000;
    const next = (Math.floor(vn / day) + 1) * day;
    return Math.max(0, next - vn);
  }

  static samePicGroup(left, right) {
    if (left == null || right == null) return false;
    const ids = new Set(Utils.getAlternateGroupIds(left).map(String));
    return Utils.getAlternateGroupIds(right).some((id) => ids.has(String(id)));
  }

  /** Nhóm đã /pin on, khớp cả id dạng -100…. */
  static isPicFwdPinGroupEnabled(settings, groupId) {
    const list = settings && settings.picFwdPinGroups;
    if (!Array.isArray(list) || groupId == null) return false;
    return list.some((gid) => Utils.samePicGroup(gid, groupId));
  }

  /**
   * Tổng #N trong ngày: gửi đi và nhận về của một nhóm.
   * Pic3/Pic5: nhóm nguồn gửi, nhóm đích nhận. Pic4: nhóm nguồn gửi bill, nhóm đích nhận bill.
   */
  static picFwdPinCounts(settings, groupId, now = Date.now()) {
    let sent = 0;
    let received = 0;
    let qrSource = false;
    for (const key of ['pic3Settings', 'pic5Settings', 'pic4Settings']) {
      const all = settings?.[key] || {};
      for (const [sourceId, rules] of Object.entries(all)) {
        if (!Array.isArray(rules)) continue;
        for (const rule of rules) {
          if (!rule || rule.enabled === false) continue;
          const n = Utils.picFwdCounterToday(rule, now);
          if (Utils.samePicGroup(sourceId, groupId)) {
            sent += n;
            if (key !== 'pic4Settings') qrSource = true;
          } else if (rule.destGroupId && Utils.samePicGroup(rule.destGroupId, groupId)) {
            received += n;
          }
        }
      }
    }
    return { sent, received, qrSource };
  }

  /** Tin ghim: dd/mm rồi số ảnh, cùng một dòng. Nhóm gửi QR hiện ↑ trước, nhóm chỉ nhận QR hiện ↓ trước. */
  static buildPicFwdPinText(settings, groupId, now = Date.now()) {
    const { sent, received, qrSource } = Utils.picFwdPinCounts(settings, groupId, now);
    const key = Utils.vnDateKey(now);
    const day = `${key.slice(8, 10)}/${key.slice(5, 7)}`;
    if (qrSource) return `${day} ↑#${sent}       ↓#${received}`;
    return `${day} ↓#${received}       ↑#${sent}`;
  }

  /** Bản ghi tin ghim đã lưu cho nhóm A, khớp cả id dạng -100…. */
  static getPicFwdPinRecord(settings, sourceGroupId) {
    const pins = settings && settings.picFwdPins;
    if (!pins || sourceGroupId == null) return null;
    for (const gid of Utils.getAlternateGroupIds(sourceGroupId)) {
      if (pins[gid] && pins[gid].messageId) return { key: gid, record: pins[gid] };
    }
    return null;
  }

  /** Qua ngày mới (giờ VN): bỏ nhật ký tin đã gửi và danh sách số trống của ngày cũ. */
  static rollPicFwdDay(rule, now = Date.now()) {
    if (!rule) return;
    if (rule.counterDate && rule.counterDate !== Utils.vnDateKey(now)) {
      rule.counter = 0;
      rule.counterDate = Utils.vnDateKey(now);
      delete rule.sent;
      delete rule.freeSeqs;
    }
  }

  /** Số tiếp theo: số nhỏ nhất đang trống (do tin bị xoá), nếu không có thì nối tiếp số lớn nhất. */
  static nextPicFwdSeq(rule, now = Date.now()) {
    if (rule && (!rule.counterDate || rule.counterDate === Utils.vnDateKey(now))) {
      const free = (Array.isArray(rule.freeSeqs) ? rule.freeSeqs : []).filter((n) => Number.isInteger(n) && n > 0);
      if (free.length) return Math.min(...free);
    }
    return Utils.picFwdCounterToday(rule, now) + 1;
  }

  /**
   * Đặt số #N tiếp theo: tin sau lệnh nhận `next`, rồi next+1.
   * Xoá freeSeqs và sent để số trống cũ không chen lại.
   */
  static setPicFwdNextSeq(rule, next, now = Date.now()) {
    if (!rule) return false;
    const n = Number(next);
    if (!Number.isInteger(n) || n < 1) return false;
    rule.counter = n - 1;
    rule.counterDate = Utils.vnDateKey(now);
    delete rule.freeSeqs;
    delete rule.sent;
    return true;
  }

  static commitPicFwdSeq(rule, seq, now = Date.now()) {
    Utils.rollPicFwdDay(rule, now);
    if (Array.isArray(rule.freeSeqs) && rule.freeSeqs.includes(seq)) {
      rule.freeSeqs = rule.freeSeqs.filter((n) => n !== seq);
      if (!rule.freeSeqs.length) delete rule.freeSeqs;
    } else {
      rule.counter = Math.max(Number(rule.counter) || 0, seq);
    }
    rule.counterDate = Utils.vnDateKey(now);
  }

  /** Ghi tin đã gửi (trong ngày) để biết số nào được giải phóng khi tin bị xoá. */
  static recordPicFwdSent(rule, entry, now = Date.now()) {
    Utils.rollPicFwdDay(rule, now);
    if (!Array.isArray(rule.sent)) rule.sent = [];
    rule.sent = rule.sent.filter((e) => e.seq !== entry.seq && e.destMessageId !== entry.destMessageId);
    rule.sent.push({
      seq: entry.seq,
      destMessageId: entry.destMessageId,
      sourceGroupId: String(entry.sourceGroupId),
      sourceMessageId: entry.sourceMessageId,
    });
    if (rule.sent.length > 2000) rule.sent = rule.sent.slice(-2000);
  }

  /** Tin có entry khớp `match(entry)` bị xoá: bỏ khỏi nhật ký, giải phóng số. Trả về entry hoặc null. */
  static releasePicFwdSeq(rule, match, now = Date.now()) {
    if (!rule || !Array.isArray(rule.sent)) return null;
    if (rule.counterDate && rule.counterDate !== Utils.vnDateKey(now)) return null;
    const entry = rule.sent.find(match);
    if (!entry) return null;
    rule.sent = rule.sent.filter((e) => e !== entry);
    const free = new Set(Array.isArray(rule.freeSeqs) ? rule.freeSeqs : []);
    free.add(entry.seq);
    rule.freeSeqs = Array.from(free).sort((a, b) => a - b);
    return entry;
  }

  static hasUnitAmountInText(text) {
    const t = String(text == null ? '' : text).trim();
    if (!t || t.startsWith('/')) return false;
    return /(^|[^\d])\d+(?:[.,]\d+)?\s*(?:k|tr|triệu|trieu|nghìn|nghin|ngàn|ngan|vnd|vnđ|đ|m)(?![\p{L}])/iu.test(t);
  }

  static hasAmountInText(text) {
    const t = String(text == null ? '' : text).trim();
    if (!t || t.startsWith('/')) return false;
    if (Utils.hasUnitAmountInText(t)) return true;
    if (Utils.parseCnAmount(t)) return true;
    const compact = t.replace(/(\d)[ .,](?=\d{3}(?!\d))/g, '$1');
    return /\d{4,}/.test(compact);
  }

  /** Đọc số tiền viết bằng chữ Hán (两万盾, 二万五, 3万, 1.5万, 五千...). Trả { amount, start, end } hoặc null. */
  static parseCnAmount(text) {
    const t = String(text == null ? '' : text);
    if (!t || t.trim().startsWith('/')) return null;
    const re = /(?:\d+(?:\.\d+)?|[零〇一二两俩三四五六七八九十百千万亿])+(?:越南盾|盾|元|块|塊)?/gu;
    const digit = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 俩: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
    const unit = { 十: 10, 百: 100, 千: 1000, 万: 10000, 亿: 100000000 };
    let m;
    while ((m = re.exec(t)) !== null) {
      const body = m[0].replace(/(?:越南盾|盾|元|块|塊)$/u, '');
      if (!/[千万亿]/u.test(body)) continue;
      let total = 0;
      let sec = 0;
      let num = 0;
      let hasNum = false;
      let lastUnit = 0;
      let ok = true;
      for (const tok of body.match(/\d+(?:\.\d+)?|[零〇一二两俩三四五六七八九十百千万亿]/gu)) {
        if (tok in digit) {
          num = digit[tok];
          hasNum = true;
        } else if (/^\d/.test(tok)) {
          num = parseFloat(tok);
          hasNum = true;
        } else if (tok === '十' || tok === '百' || tok === '千') {
          if (!hasNum && tok !== '十') { ok = false; break; }
          sec += (hasNum ? num : 1) * unit[tok];
          num = 0;
          hasNum = false;
          lastUnit = unit[tok];
        } else {
          if (!hasNum && sec === 0) { ok = false; break; }
          sec += num;
          total += sec * unit[tok];
          sec = 0;
          num = 0;
          hasNum = false;
          lastUnit = unit[tok];
        }
      }
      if (!ok) continue;
      if (hasNum) {
        if (lastUnit >= 100 && Number.isInteger(num) && num < 10) sec += (num * lastUnit) / 10;
        else sec += num;
      }
      total += sec;
      const amount = Math.round(total);
      if (!Number.isFinite(amount) || amount <= 0) continue;
      return { amount, start: m.index, end: m.index + m[0].length };
    }
    return null;
  }

  /** Caption có số tiền chữ Hán mà chưa có số kèm đơn vị → chú thêm "(20,000)" ngay sau cụm chữ. */
  static annotateCnAmount(text) {
    const t = String(text == null ? '' : text);
    if (!t || Utils.hasUnitAmountInText(t)) return t;
    const hit = Utils.parseCnAmount(t);
    if (!hit) return t;
    return `${t.slice(0, hit.end)} (${hit.amount.toLocaleString('en-US')})${t.slice(hit.end)}`;
  }

  static buildPic3Caption(original, custom, seq, maxLen = 1024) {
    const tail = `#${seq}`;
    const head = [Utils.annotateCnAmount(String(original || '').trim()), custom]
      .map((s) => String(s || '').trim())
      .filter(Boolean)
      .join('\n');
    if (!head) return tail;
    const room = maxLen - tail.length - 1;
    const clipped = head.length > room ? `${head.slice(0, Math.max(0, room - 1))}…` : head;
    return `${clipped}\n${tail}`;
  }

  /**
   * Cấu hình LLM đọc ảnh (pic/card).
   * Mặc định Google AI Studio gemini-3.5-flash-lite (VISION_PROVIDER=google).
   * VISION_PROVIDER=openai|openrouter giữ đường cũ.
   */
  static getVisionLlmConfig({ preferOpenai = false } = {}) {
    const config = require('./config');
    const provider = String(
      preferOpenai ? 'openai' : config.visionProvider || process.env.VISION_PROVIDER || 'google'
    ).toLowerCase();

    if (provider === 'google' || (!preferOpenai && config.googleAiApiKey && provider !== 'openai' && provider !== 'openrouter')) {
      const key = config.googleAiApiKey || process.env.GOOGLE_AI_API_KEY || process.env.GEMINI_API_KEY || '';
      if (key) {
        return {
          provider: 'google',
          apiKey: key,
          model: config.googleAiModel || 'gemini-3.5-flash-lite',
          baseUrl: String(
            config.googleAiBaseUrl ||
              'https://generativelanguage.googleapis.com/v1beta/openai/'
          ).replace(/\/$/, ''),
          skipJsonResponseFormat: true,
        };
      }
    }

    if (provider === 'openrouter' && config.openrouterApiKey) {
      return {
        provider: 'openrouter',
        apiKey: config.openrouterApiKey,
        model: config.openrouterModel || 'qwen/qwen3.7-flash',
        baseUrl: String(config.openrouterBaseUrl || 'https://openrouter.ai/api/v1').replace(/\/$/, ''),
      };
    }

    if ((provider === 'openai' || preferOpenai) && config.openaiApiKey) {
      return {
        provider: 'openai',
        apiKey: config.openaiApiKey,
        model: config.openaiModel || 'gpt-4o-mini',
        baseUrl: 'https://api.openai.com/v1',
      };
    }

    if (config.googleAiApiKey) {
      return {
        provider: 'google',
        apiKey: config.googleAiApiKey,
        model: config.googleAiModel || 'gemini-3.5-flash-lite',
        baseUrl: String(
          config.googleAiBaseUrl ||
            'https://generativelanguage.googleapis.com/v1beta/openai/'
        ).replace(/\/$/, ''),
        skipJsonResponseFormat: true,
      };
    }
    if (config.openaiApiKey) {
      return {
        provider: 'openai',
        apiKey: config.openaiApiKey,
        model: config.openaiModel || 'gpt-4o-mini',
        baseUrl: 'https://api.openai.com/v1',
      };
    }
    if (config.openrouterApiKey) {
      return {
        provider: 'openrouter',
        apiKey: config.openrouterApiKey,
        model: config.openrouterModel || 'qwen/qwen3.7-flash',
        baseUrl: String(config.openrouterBaseUrl || 'https://openrouter.ai/api/v1').replace(/\/$/, ''),
      };
    }
    return {
      provider: 'google',
      apiKey: '',
      model: 'gemini-3.5-flash-lite',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      skipJsonResponseFormat: true,
    };
  }

  /** Danh sách model OpenRouter: primary rồi fallback (vd Gemini → Qwen). */
  static getOpenRouterVisionModels() {
    const config = require('./config');
    const primary = config.openrouterModel || 'qwen/qwen3.7-flash';
    const fallbacks = Array.isArray(config.openrouterFallbackModels)
      ? config.openrouterFallbackModels
      : [];
    const seen = new Set();
    const models = [];
    for (const m of [primary, ...fallbacks]) {
      const id = String(m || '').trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      models.push(id);
    }
    return models;
  }

  static hasVisionLlmKey() {
    const or = Utils.getVisionLlmConfig();
    if (or.apiKey) return true;
    return Boolean(Utils.getVisionLlmConfig({ preferOpenai: true }).apiKey);
  }

  /**
   * Thu nhỏ ảnh trước khi gửi vision (bill/QR screenshot thường 2–6MB → chậm + dễ timeout, nhất là OpenAI).
   * Dùng ffmpeg nếu có; lỗi thì giữ ảnh gốc.
   * @returns {Promise<{ buffer: Buffer, mime: string }>}
   */
  static shrinkVisionImage(imageBuffer, mime = 'image/jpeg', maxEdge = 1280) {
    if (!Buffer.isBuffer(imageBuffer) || imageBuffer.length < 80_000) {
      return Promise.resolve({ buffer: imageBuffer, mime: mime || 'image/jpeg' });
    }
    return new Promise((resolve) => {
      const args = [
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        'pipe:0',
        '-vf',
        `scale=${maxEdge}:${maxEdge}:force_original_aspect_ratio=decrease`,
        '-frames:v',
        '1',
        '-f',
        'image2pipe',
        '-vcodec',
        'mjpeg',
        '-q:v',
        '6',
        'pipe:1',
      ];
      let settled = false;
      const chunks = [];
      const child = spawn('ffmpeg', args, { stdio: ['pipe', 'pipe', 'pipe'] });
      const finish = (out, outMime) => {
        if (settled) return;
        settled = true;
        resolve({ buffer: out, mime: outMime });
      };
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch (_) {}
        finish(imageBuffer, mime || 'image/jpeg');
      }, 4000);
      child.stdout.on('data', (d) => chunks.push(d));
      child.on('error', () => {
        clearTimeout(timer);
        finish(imageBuffer, mime || 'image/jpeg');
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        const out = Buffer.concat(chunks);
        if (code === 0 && out.length > 1000 && out.length < imageBuffer.length) {
          finish(out, 'image/jpeg');
        } else {
          finish(imageBuffer, mime || 'image/jpeg');
        }
      });
      child.stdin.on('error', () => {});
      child.stdin.end(imageBuffer);
    });
  }

  /**
   * Một lần gọi chat/completions.
   * @returns {Promise<object|null>}
   */
  static async visionChatCompletionsOnce(cfg, { messages, tag, timeoutMs = 25000 }) {
    if (!cfg?.apiKey) return null;
    const headers = {
      Authorization: `Bearer ${cfg.apiKey}`,
      'Content-Type': 'application/json',
    };
    if (cfg.provider === 'openrouter') {
      headers['HTTP-Referer'] = 'https://github.com/Alexistox/replytz06';
      headers['X-Title'] = 'ilsac-userbot';
    }
    const label = `${cfg.provider}/${cfg.model}`;
    const t0 = Date.now();
    try {
      const body = {
        model: cfg.model,
        temperature: 0,
        messages,
      };
      if (!cfg.skipJsonResponseFormat) {
        body.response_format = { type: 'json_object' };
      }
      const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
        method: 'POST',
        signal: AbortSignal.timeout(timeoutMs),
        headers,
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        let detail = '';
        try {
          detail = String((await res.text()) || '').slice(0, 200);
        } catch (_) {}
        Utils.log(`❌ ${tag} ${label} HTTP ${res.status} ${Date.now() - t0}ms${detail ? `: ${detail}` : ''}`);
        return null;
      }
      const data = await res.json();
      Utils.log(`⚡ ${tag}: ${label} ok ${Date.now() - t0}ms`);
      return data;
    } catch (error) {
      Utils.log(`❌ ${tag} ${label} lỗi ${Date.now() - t0}ms: ${error.message}`);
      return null;
    }
  }

  /**
   * chat/completions JSON cho classify/extract ảnh.
   * VISION_PROVIDER=google → chỉ Google AI Studio (gemini-3.5-flash-lite).
   * openai|openrouter giữ chuỗi fallback cũ.
   * @returns {Promise<object|null>} raw API JSON hoặc null
   */
  static async visionChatCompletions({
    messages,
    tag,
    timeoutMs = 25000,
    openrouterTimeoutMs,
    openaiTimeoutMs,
  }) {
    const cfg = Utils.getVisionLlmConfig();
    if (!cfg.apiKey) {
      Utils.log(
        `❌ ${tag}: thiếu GOOGLE_AI_API_KEY (hoặc OPENAI/OPENROUTER) trong .env — xem google-ai.env.sample`
      );
      return null;
    }
    const orTimeout = Math.max(
      5000,
      openrouterTimeoutMs != null ? openrouterTimeoutMs : Math.min(timeoutMs, 12000)
    );
    const oaTimeout = Math.max(
      5000,
      openaiTimeoutMs != null ? openaiTimeoutMs : Math.min(timeoutMs, 15000)
    );
    const googleTimeout = Math.max(5000, Math.min(timeoutMs, 20000));

    if (cfg.provider === 'google') {
      return Utils.visionChatCompletionsOnce(cfg, {
        messages,
        tag,
        timeoutMs: googleTimeout,
      });
    }

    const tryOpenRouter = async () => {
      const config = require('./config');
      if (!config.openrouterApiKey) return null;
      const base = {
        provider: 'openrouter',
        apiKey: config.openrouterApiKey,
        baseUrl: String(config.openrouterBaseUrl || 'https://openrouter.ai/api/v1').replace(/\/$/, ''),
      };
      const models = Utils.getOpenRouterVisionModels();
      for (let i = 0; i < models.length; i++) {
        const model = models[i];
        const data = await Utils.visionChatCompletionsOnce(
          { ...base, model },
          { messages, tag, timeoutMs: orTimeout }
        );
        if (data) return data;
        const next = models[i + 1];
        if (next) Utils.log(`⚠️ ${tag}: OpenRouter/${model} lỗi → thử ${next}`);
      }
      return null;
    };

    const tryOpenAi = async () => {
      const openaiCfg = {
        provider: 'openai',
        apiKey: require('./config').openaiApiKey || '',
        model: require('./config').openaiModel || 'gpt-4o-mini',
        baseUrl: 'https://api.openai.com/v1',
      };
      if (!openaiCfg.apiKey) return null;
      return Utils.visionChatCompletionsOnce(openaiCfg, {
        messages,
        tag,
        timeoutMs: oaTimeout,
      });
    };

    if (cfg.provider === 'openai') {
      const data = await tryOpenAi();
      if (data) return data;
      Utils.log(`⚠️ ${tag}: OpenAI lỗi → fallback OpenRouter`);
      return tryOpenRouter();
    }

    const data = await tryOpenRouter();
    if (data) return data;
    Utils.log(`⚠️ ${tag}: OpenRouter hết model → fallback OpenAI`);
    return tryOpenAi();
  }

  /**
   * Gọi vision LLM chat/completions với nội dung user bất kỳ, kỳ vọng JSON { "<jsonKey>": true|false }.
   * Trả true/false, null khi lỗi. apiKey/model args giữ tương thích; ưu tiên OpenRouter nếu đã cấu hình.
   */
  static async classifyOpenAI({ apiKey, model, userContent, jsonKey, tag }) {
    void apiKey;
    void model;
    try {
      const data = await Utils.visionChatCompletions({
        tag,
        timeoutMs: 25000,
        messages: [
          { role: 'system', content: 'Bạn chỉ trả JSON hợp lệ, không giải thích.' },
          { role: 'user', content: userContent },
        ],
      });
      if (!data) return null;
      let content = data?.choices?.[0]?.message?.content || '';
      content = String(content).trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
      const parsed = JSON.parse(content);
      return parsed?.[jsonKey] === true;
    } catch (error) {
      Utils.log(`❌ ${tag} parse JSON lỗi: ${error.message}`);
      return null;
    }
  }

  /** Hỏi OpenAI vision một câu hỏi true/false về ảnh. */
  static async classifyImageOpenAI({ apiKey, model, imageBuffer, mime, instruction, jsonKey, tag }) {
    if (!imageBuffer || !imageBuffer.length) return null;
    const shrunk = await Utils.shrinkVisionImage(imageBuffer, mime || 'image/jpeg');
    return Utils.classifyOpenAI({
      apiKey,
      model,
      jsonKey,
      tag,
      userContent: [
        { type: 'text', text: instruction },
        {
          type: 'image_url',
          image_url: {
            url: `data:${shrunk.mime};base64,${shrunk.buffer.toString('base64')}`,
          },
        },
      ],
    });
  }

  /** Hỏi OpenAI một câu hỏi true/false về một đoạn text. */
  static async classifyTextOpenAI({ apiKey, model, text, instruction, jsonKey, tag }) {
    const body = String(text || '').trim();
    if (!body) return null;
    return Utils.classifyOpenAI({
      apiKey,
      model,
      jsonKey,
      tag,
      userContent: `${instruction}\n\nTin nhắn:\n"""\n${body}\n"""`,
    });
  }

  /** Ảnh có phải QR nhận tiền ngân hàng Việt Nam không (pic3). */
  static classifyVnBankQrOpenAI(args) {
    const instruction = [
      'Nhìn ảnh và cho biết đây có phải ảnh mã QR chuyển khoản/nhận tiền của ngân hàng Việt Nam hay không',
      '(VietQR, NAPAS 247, QR từ app ngân hàng hoặc ví Việt Nam).',
      'Chỉ trả JSON dạng {"is_vn_bank_qr": true|false, "reason": "ngắn gọn"}.',
      'is_vn_bank_qr chỉ true khi ảnh có mã QR rõ ràng và là QR ngân hàng Việt Nam.',
      'Ảnh thường, ảnh chụp màn hình không có QR, QR của nước khác hoặc QR không phải ngân hàng thì false.',
    ].join(' ');
    return Utils.classifyImageOpenAI({ ...args, instruction, jsonKey: 'is_vn_bank_qr', tag: 'Pic3' });
  }

  /** Ảnh có phải bill/biên lai chuyển khoản ngân hàng bằng VND không (pic4). */
  static classifyVnTransferBillOpenAI(args) {
    const instruction = [
      'Nhìn ảnh và cho biết đây có phải ảnh bill/biên lai chuyển khoản ngân hàng bằng VND hay không',
      '(ảnh chụp màn hình app ngân hàng hoặc ví Việt Nam báo giao dịch chuyển tiền thành công/chi tiết giao dịch,',
      'có số tiền bằng VND/đ, người nhận hoặc số tài khoản, thời gian hoặc mã giao dịch).',
      'Chỉ trả JSON dạng {"is_vnd_transfer_bill": true|false, "reason": "ngắn gọn"}.',
      'is_vnd_transfer_bill chỉ true khi ảnh là bill chuyển khoản có số tiền VND.',
      'Ảnh chỉ có mã QR, ảnh thường, tin nhắn chat, bill bằng tiền tệ khác (USDT, CNY, USD...), hoá đơn mua hàng hoặc ảnh không liên quan thì false.',
    ].join(' ');
    return Utils.classifyImageOpenAI({
      ...args,
      instruction,
      jsonKey: 'is_vnd_transfer_bill',
      tag: 'Pic4',
    });
  }

  /**
   * Lọc nhanh trước khi gọi AI: chỉ tin có vẻ là thông tin chuyển khoản (có dãy 6-19 chữ số làm STK),
   * không phải lệnh, không phải thông báo biến động số dư, không quá dài.
   */
  static looksLikeTransferInfoText(text) {
    const t = String(text == null ? '' : text).trim();
    if (!t || t.length > 600) return false;
    if (t.startsWith('/')) return false;
    if (Utils.isTransactionMessage(t)) return false;
    const compact = t.replace(/(\d)[ .-](?=\d)/g, '$1');
    return /\d{6,19}/.test(compact);
  }

  /** Tin text có phải thông tin nhận chuyển khoản ngân hàng VN (kiểu tin /qr on dùng để tạo QR) không (pic3). */
  static classifyVnTransferInfoTextOpenAI(args) {
    const instruction = [
      'Cho biết tin nhắn dưới đây có phải thông tin nhận chuyển khoản ngân hàng Việt Nam hay không,',
      'tức là tin mà từ đó có thể tạo mã QR chuyển khoản (VietQR).',
      'Tin hợp lệ có đủ: số tài khoản (chuỗi từ 6 chữ số trở lên), tên ngân hàng Việt Nam (vd Vietcombank, MB, ACB, Techcombank, BIDV, VPBank, Agribank, TPBank...) và tên chủ tài khoản.',
      'Có thể kèm số tiền (vd 500.000, 5tr, 100k, vnd) và nội dung chuyển khoản.',
      'Nhãn có thể bằng tiếng Việt, Anh hoặc Trung (卡号, 账号, 银行, 姓名, Tên, Ngân hàng, STK, Bank, Account...),',
      'hoặc không có nhãn; các dòng có thể theo thứ tự bất kỳ; bỏ qua dòng nhiễu chỉ có 1 ký tự (vd số thứ tự "1").',
      'Chỉ trả JSON dạng {"is_vn_transfer_info": true|false, "reason": "ngắn gọn"}.',
      'is_vn_transfer_info là false với: tin chat thường, thông báo biến động số dư hoặc giao dịch đã xảy ra (Tiền vào, Số dư, 入款),',
      'số điện thoại, mã đơn hàng, mã vận đơn, tài khoản ngân hàng nước ngoài hoặc ví USDT, thiếu số tài khoản hoặc ngân hàng hoặc tên chủ tài khoản.',
    ].join(' ');
    return Utils.classifyTextOpenAI({
      ...args,
      instruction,
      jsonKey: 'is_vn_transfer_info',
      tag: 'Pic3',
    });
  }

  // ================== PIC3 ↔ PIC4 LINK (QR → bill) ==================

  static parseVndAmount(text) {
    const t = String(text == null ? '' : text).trim().toLowerCase();
    if (!t || t.startsWith('/')) return null;
    const cn = Utils.parseCnAmount(t);
    if (cn) return cn.amount;
    const shorthand = t.match(/(?:^|[^\d])(\d+)\s*(k|tr|triệu|trieu|nghìn|nghin|ngàn|ngan|m)(\d{1,3})(?!\d)(?![\p{L}])/iu);
    if (shorthand) {
      const mult = /^(k|nghìn|nghin|ngàn|ngan)$/.test(shorthand[2]) ? 1e3 : 1e6;
      return Math.round(Number(shorthand[1]) * mult + (Number(shorthand[3]) / 10 ** shorthand[3].length) * mult);
    }
    const unit = t.match(/(?:^|[^\d])(\d+(?:[.,]\d+)?)\s*(k|tr|triệu|trieu|nghìn|nghin|ngàn|ngan|m)(?![\p{L}])/iu);
    if (unit) {
      const mult = /^(k|nghìn|nghin|ngàn|ngan)$/.test(unit[2]) ? 1e3 : 1e6;
      const n = parseFloat(unit[1].replace(',', '.'));
      return Number.isFinite(n) ? Math.round(n * mult) : null;
    }
    const compact = t.replace(/(\d)[ .,](?=\d{3}(?!\d))/g, '$1');
    const m = compact.match(/\d{4,}/);
    return m ? Number(m[0]) : null;
  }

  static normalizeVnName(name) {
    return String(name == null ? '' : name)
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/gi, 'd')
      .toUpperCase()
      .replace(/[^A-Z ]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  static normalizeVnBank(bank) {
    let b = Utils.normalizeVnName(bank)
      .replace(/\b(NGAN HANG|NH|TMCP|BANK|CP|THUONG MAI CO PHAN)\b/g, ' ')
      .replace(/\s+/g, '')
      .trim();
    const alias = {
      VCB: 'VIETCOMBANK', MB: 'MBBANK', MBB: 'MBBANK', QUANDOI: 'MBBANK', TCB: 'TECHCOMBANK',
      CTG: 'VIETINBANK', CONGTHUONG: 'VIETINBANK', STB: 'SACOMBANK', VPB: 'VPBANK', TPB: 'TPBANK',
      AGB: 'AGRIBANK', LPB: 'LPBANK', LIENVIETPOSTBANK: 'LPBANK', LIENVIET: 'LPBANK', HDB: 'HDBANK',
      EIB: 'EXIMBANK', SEA: 'SEABANK', NAB: 'NAMABANK', BAB: 'BACABANK', VIETCAPITALBANK: 'BVBANK',
    };
    if (alias[b]) return alias[b];
    const canon = ['VIETCOMBANK','TECHCOMBANK','VIETINBANK','SACOMBANK','AGRIBANK','MBBANK','VPBANK','TPBANK','LPBANK','HDBANK','EXIMBANK','SEABANK','NAMABANK','BACABANK','BIDV','ACB','VIB','SHB','OCB','MSB','SCB','ABBANK','PVCOMBANK','BVBANK','KIENLONGBANK','VIETBANK','OCEANBANK','GPBANK','CBBANK','COOPBANK'];
    const hit = canon.find((c) => b.includes(c));
    if (hit) return hit;
    const key = Object.keys(alias).find((k) => k.length >= 3 && b.includes(k));
    if (key) return alias[key];
    return /NAPAS|CHUYENNHANH/.test(b) ? '' : b;
  }

  static normalizeTransferInfo(raw) {
    if (!raw || typeof raw !== 'object') return null;
    let amount = null;
    if (typeof raw.amount === 'number' && Number.isFinite(raw.amount) && raw.amount > 0) {
      amount = Math.round(raw.amount);
    } else if (typeof raw.amount === 'string') {
      const n = Number(raw.amount.replace(/[^\d]/g, ''));
      if (n > 0) amount = n;
    }
    const account = raw.account == null ? '' : String(raw.account).replace(/[^\dXx*]/g, '').toUpperCase().replace(/X/g, '*');
    const name = Utils.normalizeVnName(raw.name);
    const bank = Utils.normalizeVnBank(raw.bank);
    const info = {
      amount,
      account: /\d{4,}/.test(account) ? account : null,
      name: name.length >= 3 ? name : null,
      bank: bank || null,
    };
    return info.amount || info.account || info.name || info.bank ? info : null;
  }

  /** Hai chuỗi khác nhau đúng một ký tự (sai/thiếu/thừa một chữ số do AI đọc ảnh). */
  static editDistanceAtMostOne(a, b) {
    if (Math.abs(a.length - b.length) > 1 || a === b) return false;
    let i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) i++;
    if (a.length === b.length) return a.slice(i + 1) === b.slice(i + 1);
    const [long, short] = a.length > b.length ? [a, b] : [b, a];
    return long.slice(i + 1) === short.slice(i);
  }

  static accountsConsistent(a, b) {
    if (a === b) return a.includes('*') ? null : 'exact';
    const aMasked = a.includes('*');
    const bMasked = b.includes('*');
    if (!aMasked && !bMasked && a.length >= 8 && b.length >= 8 && Utils.editDistanceAtMostOne(a, b)) return 'near';
    if (!aMasked && !bMasked) {
      // Bill chỉ hiện vài số cuối (AI trả "0068" không kèm dấu *) so với STK đầy đủ từ mã QR
      const [short, long] = a.length <= b.length ? [a, b] : [b, a];
      if (/^\d+$/.test(short) && short.length >= 3 && short.length < long.length && long.endsWith(short)) return 'partial';
      return null;
    }
    const [masked, full] = aMasked ? [a, b] : [b, a];
    const re = new RegExp(`^${masked.replace(/\*+/g, '\\d*')}$`);
    return re.test(full) ? 'partial' : null;
  }

  static namesConsistent(a, b) {
    if (a === b) return true;
    const ta = a.split(' ');
    const tb = b.split(' ');
    const [small, big] = ta.length <= tb.length ? [ta, tb] : [tb, ta];
    return small.length >= 2 && small.every((tok) => big.includes(tok));
  }

  /**
   * So khớp thông tin bill với thông tin QR. Trả điểm (≥0) hoặc -1 nếu mâu thuẫn.
   * Điểm: STK khớp +4 (một phần +2), tên +2, số tiền +2, ngân hàng +1.
   */
  static matchTransferDetail(bill, qr) {
    if (!bill || !qr) return { score: -1, amountHit: false };
    let score = 0;
    let accountHit = false;
    let amountHit = false;
    // QR MB/VietQR có thể chứa mã định danh dạng chữ (VQR...) khác STK in trên ảnh: không so STK, dựa vào tên/ngân hàng/số tiền
    const aliasQrAccount = /[A-Za-z]/.test(String(qr.account || ''));
    if (bill.account && qr.account && !aliasQrAccount) {
      const c = Utils.accountsConsistent(bill.account, qr.account);
      if (!c) return { score: -1, amountHit };
      score += c === 'exact' ? 4 : 2;
      accountHit = c !== 'near';
    }
    if (bill.amount && qr.amount) {
      if (bill.amount !== qr.amount) return { score: -1, amountHit };
      score += 2;
      amountHit = true;
    }
    if (bill.name && qr.name) {
      if (Utils.namesConsistent(bill.name, qr.name)) score += 2;
      else if (!accountHit) return { score: -1, amountHit };
    }
    const genericBank = (v) => /NAPAS|CHUYENNHANH/.test(v);
    if (bill.bank && qr.bank && !genericBank(bill.bank) && !genericBank(qr.bank)) {
      if (bill.bank === qr.bank) score += 1;
      else if (!accountHit) return { score: -1, amountHit };
    }
    return { score, amountHit };
  }

  static scoreTransferMatch(bill, qr) {
    return Utils.matchTransferDetail(bill, qr).score;
  }

  /**
   * Chọn đúng một QR. Tầng 1: điểm ≥ 4 và cao hơn hẳn. Tầng 2 (không QR nào đủ điểm): đúng một QR gần đây
   * trùng số tiền và không mâu thuẫn.
   */
  static pickMatchingQr(billInfo, records, minScore = 4, now = Date.now(), amountOnlyMaxAgeMs = 12 * 3600 * 1000) {
    const rows = (records || []).map((r) => ({ r, ...Utils.matchTransferDetail(billInfo, r.info) }));
    const top = rows.filter((x) => x.score >= minScore).sort((a, b) => b.score - a.score);
    if (top.length) {
      const tied = top.filter((x) => x.score === top[0].score);
      if (tied.length > 1) {
        const key = (r) => [r.info?.account, r.info?.name, r.info?.bank, r.info?.amount].join('|');
        if (tied.some((x) => key(x.r) !== key(tied[0].r))) return null;
        return tied.map((x) => x.r).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0) || (b.seq || 0) - (a.seq || 0))[0];
      }
      return top[0].r;
    }
    const byAmount = rows.filter((x) => x.amountHit && x.score >= 0 && now - (x.r.createdAt || 0) < amountOnlyMaxAgeMs);
    return byAmount.length === 1 ? byAmount[0].r : null;
  }

  static describeMatchScores(billInfo, records) {
    return (records || [])
      .map((r) => `#${r.seq}:${Utils.matchTransferDetail(billInfo, r.info).score}`)
      .join(' ');
  }

  static VIETQR_BANKS = {
    '970436': 'VIETCOMBANK', '970415': 'VIETINBANK', '970418': 'BIDV', '970405': 'AGRIBANK',
    '970422': 'MBBANK', '970407': 'TECHCOMBANK', '970416': 'ACB', '970432': 'VPBANK',
    '970423': 'TPBANK', '970403': 'SACOMBANK', '970437': 'HDBANK', '970441': 'VIB',
    '970443': 'SHB', '970448': 'OCB', '970426': 'MSB', '970431': 'EXIMBANK',
    '970440': 'SEABANK', '970429': 'SCB', '970425': 'ABBANK', '970419': 'NCB',
    '970428': 'NAMABANK', '970449': 'LPBANK', '970452': 'KIENLONGBANK', '970454': 'BVBANK',
    '970438': 'BAOVIETBANK', '970409': 'BACABANK', '970412': 'PVCOMBANK', '970414': 'OCEANBANK',
    '970430': 'PGBANK', '970400': 'SAIGONBANK', '970446': 'COOPBANK', '970433': 'VIETBANK',
    '970427': 'VIETABANK', '970444': 'CBBANK', '970406': 'DONGABANK', '970408': 'GPBANK',
    '970424': 'SHINHAN', '970457': 'WOORI', '970458': 'UOB', '970421': 'VRB',
    '970434': 'INDOVINA', '970456': 'IBK', '546034': 'CAKE', '546035': 'UBANK', '963388': 'TIMO',
  };

  static parseEmvTlv(str) {
    const out = {};
    let i = 0;
    const s = String(str || '');
    while (i + 4 <= s.length) {
      const tag = s.slice(i, i + 2);
      const len = Number(s.slice(i + 2, i + 4));
      if (!Number.isInteger(len) || i + 4 + len > s.length) return null;
      out[tag] = s.slice(i + 4, i + 4 + len);
      i += 4 + len;
    }
    return out;
  }

  /** Payload VietQR/EMV → { amount, account, bank, name } hoặc null nếu không phải VietQR. */
  static parseVietQrPayload(payload) {
    const root = Utils.parseEmvTlv(String(payload || '').trim());
    if (!root) return null;
    const acct = root['38'] ? Utils.parseEmvTlv(root['38']) : null;
    if (!acct || !/^A000000727/i.test(acct['00'] || '')) return null;
    const member = acct['01'] ? Utils.parseEmvTlv(acct['01']) : null;
    if (!member) return null;
    const bin = member['00'] || '';
    const account = String(member['01'] || '').replace(/[^\dA-Za-z]/g, '');
    const amount = root['54'] ? Math.round(Number(root['54'])) : null;
    const name = root['59'] ? Utils.normalizeVnName(root['59']) : '';
    const info = {
      amount: Number.isFinite(amount) && amount > 0 ? amount : null,
      account: account.length >= 4 ? account.toUpperCase() : null,
      name: name.length >= 3 ? name : null,
      bank: Utils.VIETQR_BANKS[bin] || null,
      bin: bin || null,
    };
    return info.account || info.amount ? info : null;
  }

  /** Giải mã mã QR trong ảnh (jpeg/png) → chuỗi payload hoặc null. */
  static decodeQrText(buffer) {
    try {
      const jsQR = require('jsqr');
      let img = null;
      if (buffer[0] === 0xff && buffer[1] === 0xd8) {
        img = require('jpeg-js').decode(buffer, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 512 });
      } else if (buffer[0] === 0x89 && buffer[1] === 0x50) {
        img = require('pngjs').PNG.sync.read(buffer);
      } else {
        return null;
      }
      const run = (data, w, h) => jsQR(new Uint8ClampedArray(data), w, h, { inversionAttempts: 'attemptBoth' });
      let hit = run(img.data, img.width, img.height);
      if (!hit && img.width > 900) {
        const f = Math.ceil(img.width / 900);
        const w = Math.floor(img.width / f);
        const h = Math.floor(img.height / f);
        const small = new Uint8ClampedArray(w * h * 4);
        for (let y = 0; y < h; y++) {
          for (let x = 0; x < w; x++) {
            const src = (y * f * img.width + x * f) * 4;
            const dst = (y * w + x) * 4;
            small[dst] = img.data[src];
            small[dst + 1] = img.data[src + 1];
            small[dst + 2] = img.data[src + 2];
            small[dst + 3] = 255;
          }
        }
        hit = jsQR(small, w, h, { inversionAttempts: 'attemptBoth' });
      }
      return hit && hit.data ? hit.data : null;
    } catch (_error) {
      return null;
    }
  }

  static decodeVietQr(buffer) {
    const text = Utils.decodeQrText(buffer);
    return text ? Utils.parseVietQrPayload(text) : null;
  }

  /** QR đã decode đủ để tạo VietQR / bỏ classify (có STK + bank/bin). */
  static isDecodedVietQrEnough(qr) {
    return Boolean(qr && qr.account && (qr.bank || qr.bin));
  }

  /** Gộp thông tin QR: số tiền ưu tiên caption, STK/ngân hàng ưu tiên mã QR, tên lấy từ AI. Luôn trả object. */
  static mergeQrInfo({ ai, qr, captionAmount }) {
    return {
      amount: captionAmount || (qr && qr.amount) || (ai && ai.amount) || null,
      account: (qr && qr.account) || (ai && ai.account) || null,
      name: (ai && ai.name) || (qr && qr.name) || null,
      bank: (qr && qr.bank) || (ai && ai.bank) || null,
      bin: (qr && qr.bin) || (ai && ai.bin) || null,
    };
  }

  static maskAccount(account) {
    const a = String(account || '');
    return a.length <= 4 ? a : `${'*'.repeat(a.length - 4)}${a.slice(-4)}`;
  }

  static savePicDebugImage(tag, buffer, mime, meta = '') {
    if (process.env.PIC_LINK_DEBUG !== '1' || !buffer) return;
    try {
      const path = require('path');
      const dir = path.join(path.dirname(Utils.picLinksFile()), 'pic-debug');
      fs.mkdirSync(dir, { recursive: true });
      const cutoff = Date.now() - 7 * 86400000;
      for (const f of fs.readdirSync(dir)) {
        const fp = path.join(dir, f);
        if (fs.statSync(fp).mtimeMs < cutoff) fs.unlinkSync(fp);
      }
      const ext = String(mime || 'image/jpeg').split('/')[1] || 'jpg';
      const safe = String(meta).replace(/[^\w.-]/g, '_');
      fs.writeFileSync(path.join(dir, `${Date.now()}_${tag}_${safe}.${ext}`), buffer);
    } catch (_error) {
      /* debug only */
    }
  }

  static picLinksFile() {
    const path = require('path');
    if (process.env.PIC_LINKS_FILE) return path.resolve(process.env.PIC_LINKS_FILE);
    return path.join(path.dirname(path.resolve(config.settingsFile)), 'pic-links.json');
  }

  static loadPicLinks(maxAgeMs = 72 * 3600 * 1000, now = Date.now()) {
    try {
      const f = Utils.picLinksFile();
      if (!fs.existsSync(f)) return [];
      const list = JSON.parse(fs.readFileSync(f, 'utf8'));
      return Array.isArray(list) ? list.filter((r) => r && now - (r.createdAt || 0) < maxAgeMs) : [];
    } catch (error) {
      Utils.log(`⚠️ Không đọc được pic-links.json: ${error.message}`);
      return [];
    }
  }

  static savePicLinks(list, max = 500) {
    try {
      const trimmed = list.slice(-max);
      fs.writeFileSync(Utils.picLinksFile(), JSON.stringify(trimmed));
      Storage.scheduleSave('pic-links', trimmed);
    } catch (error) {
      Utils.log(`⚠️ Không lưu được pic-links.json: ${error.message}`);
    }
  }

  /** QR chưa có bill, do pic3 gửi A→B, ứng với pic4 gửi B→A (nhóm ngược nhau). */
  static picQrBatchGapMs() {
    const n = Number(process.env.PIC_QR_BATCH_GAP_MS);
    return Number.isFinite(n) && n > 0 ? n : 5 * 60 * 1000;
  }

  static picQrRemindDelayMs() {
    const n = Number(process.env.PIC_QR_REMIND_MS);
    return Number.isFinite(n) && n > 0 ? n : 4 * 60 * 1000;
  }

  /** QR đã được B trả bill và Pic4 đã khớp. */
  static picLinkReturned(record) {
    return Boolean(record && (record.billedAt || record.destOkAt));
  }

  /**
   * Gom QR thành lượt: QR trước cách QR sau không quá gapMs thì cùng lượt.
   * records cùng một rule, đã lọc nhóm B và ngày VN.
   */
  static groupPicQrBatches(records, gapMs = Utils.picQrBatchGapMs()) {
    const sorted = [...(records || [])].sort(
      (a, b) => (a.createdAt || 0) - (b.createdAt || 0) || (Number(a.seq) || 0) - (Number(b.seq) || 0)
    );
    const batches = [];
    for (const rec of sorted) {
      const last = batches[batches.length - 1];
      const prevAt = last ? last[last.length - 1].createdAt || 0 : 0;
      if (!last || (rec.createdAt || 0) - prevAt > gapMs) batches.push([rec]);
      else last.push(rec);
    }
    return batches;
  }

  /**
   * QR còn thiếu trong lượt đã có ít nhất một QR được trả.
   * Bỏ qua QR đã nhắc (remindedAt) cho đến khi QR đó được trả.
   */
  static missingPicQrReminders(links, { ruleId, destGroupId, now = Date.now(), gapMs } = {}) {
    if (!ruleId || !destGroupId) return [];
    const day = Utils.vnDateKey(now);
    const bIds = Utils.getAlternateGroupIds(destGroupId);
    const recs = (links || []).filter(
      (r) =>
        r &&
        r.ruleId === ruleId &&
        bIds.includes(String(r.destGroupId)) &&
        Utils.vnDateKey(r.createdAt || 0) === day
    );
    const missing = [];
    for (const batch of Utils.groupPicQrBatches(recs, gapMs == null ? Utils.picQrBatchGapMs() : gapMs)) {
      if (!batch.some((r) => Utils.picLinkReturned(r))) continue;
      for (const r of batch) {
        if (!Utils.picLinkReturned(r) && !r.remindedAt) missing.push(r);
      }
    }
    return missing;
  }

  static getLinkedPicQrRecords(links, pic4SourceGroupId, pic4DestGroupId, now = Date.now(), maxAgeMs = 72 * 3600 * 1000) {
    if (!pic4SourceGroupId || !pic4DestGroupId) return [];
    const aIds = Utils.getAlternateGroupIds(pic4DestGroupId);
    const bIds = Utils.getAlternateGroupIds(pic4SourceGroupId);
    return (links || []).filter(
      (r) =>
        r &&
        !r.billedAt &&
        r.info &&
        now - (r.createdAt || 0) < maxAgeMs &&
        aIds.includes(String(r.sourceGroupId)) &&
        bIds.includes(String(r.destGroupId))
    );
  }

  static async extractTransferInfoOpenAI({ apiKey, model, imageBuffer, mime, text, role, tag }) {
    void apiKey;
    void model;
    if (!Utils.hasVisionLlmKey()) return null;
    const who =
      role === 'bill'
        ? 'Đây là bill/biên lai chuyển khoản. Lấy thông tin NGƯỜI NHẬN (không phải người chuyển): số tài khoản người nhận, tên người nhận, ngân hàng người nhận (tên ngân hàng ghi cạnh/trong khối người nhận, ví dụ MB Bank, Vietcombank), và số tiền chuyển. NAPAS, "Chuyển nhanh NAPAS 247", Napas là kênh chuyển tiền, KHÔNG phải ngân hàng: không dùng làm bank, nếu không thấy ngân hàng của người nhận thì để null. Số tài khoản: ghi đúng các chữ số nhìn thấy; nếu chỉ hiện vài số cuối thì thêm dấu * phía trước các số bị ẩn.'
        : 'Đây là thông tin/mã QR nhận chuyển khoản ngân hàng Việt Nam. Lấy thông tin của tài khoản NHẬN: số tài khoản, tên chủ tài khoản, ngân hàng, và số tiền nếu có. Dùng cả chữ hiển thị và nội dung mã QR nếu đọc được.';
    const instruction = [
      who,
      'Chỉ trả JSON dạng {"amount": số nguyên VND hoặc null, "account": "chuỗi số tài khoản hoặc null (giữ dấu * nếu bị che)", "name": "tên hoặc null", "bank": "tên ngân hàng hoặc null"}.',
      'Không đoán: không thấy rõ thì để null.',
    ].join(' ');
    let visionBuf = imageBuffer;
    let visionMime = mime || 'image/jpeg';
    if (imageBuffer && imageBuffer.length) {
      const shrunk = await Utils.shrinkVisionImage(imageBuffer, visionMime);
      visionBuf = shrunk.buffer;
      visionMime = shrunk.mime;
    }
    const userContent = visionBuf
      ? [
          { type: 'text', text: instruction },
          {
            type: 'image_url',
            image_url: { url: `data:${visionMime};base64,${visionBuf.toString('base64')}` },
          },
        ]
      : `${instruction}\n\nTin nhắn:\n"""\n${String(text || '').trim()}\n"""`;
    try {
      const data = await Utils.visionChatCompletions({
        tag,
        timeoutMs: 25000,
        openrouterTimeoutMs: 12000,
        openaiTimeoutMs: 18000,
        messages: [
          { role: 'system', content: 'Bạn chỉ trả JSON hợp lệ, không giải thích.' },
          { role: 'user', content: userContent },
        ],
      });
      if (!data) return null;
      let content = String(data?.choices?.[0]?.message?.content || '').trim();
      content = content.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
      return Utils.normalizeTransferInfo(JSON.parse(content));
    } catch (error) {
      Utils.log(`❌ ${tag} extract lỗi: ${error.message}`);
      return null;
    }
  }

  /**
   * Pic4: một lần vision vừa xác nhận bill VND vừa trích STK/tên/NH/tiền (tránh 2 round-trip).
   * @returns {Promise<{ isBill: boolean, info: object|null }|null>}
   */
  static async classifyAndExtractVnBillOpenAI({ imageBuffer, mime, tag = 'Pic4' }) {
    if (!imageBuffer || !imageBuffer.length || !Utils.hasVisionLlmKey()) return null;
    const instruction = [
      'Nhìn ảnh và cho biết đây có phải ảnh bill/biên lai chuyển khoản ngân hàng bằng VND hay không',
      '(ảnh chụp màn hình app ngân hàng hoặc ví Việt Nam báo giao dịch chuyển tiền thành công/chi tiết giao dịch,',
      'có số tiền bằng VND/đ, người nhận hoặc số tài khoản, thời gian hoặc mã giao dịch).',
      'Nếu đúng là bill VND: lấy thông tin NGƯỜI NHẬN (không phải người chuyển): số tài khoản, tên, ngân hàng người nhận, số tiền.',
      'NAPAS / Napas 247 là kênh chuyển, KHÔNG phải ngân hàng.',
      'Trả đúng JSON: {"is_vnd_transfer_bill": true|false, "amount": số nguyên VND hoặc null, "account": "STK hoặc null (giữ *)", "name": "tên hoặc null", "bank": "ngân hàng hoặc null"}.',
      'Nếu không phải bill VND thì is_vnd_transfer_bill=false và các trường còn lại null. Không đoán.',
    ].join(' ');
    try {
      const shrunk = await Utils.shrinkVisionImage(imageBuffer, mime || 'image/jpeg');
      const data = await Utils.visionChatCompletions({
        tag,
        timeoutMs: 25000,
        openrouterTimeoutMs: 12000,
        openaiTimeoutMs: 18000,
        messages: [
          { role: 'system', content: 'Bạn chỉ trả JSON hợp lệ, không giải thích.' },
          {
            role: 'user',
            content: [
              { type: 'text', text: instruction },
              {
                type: 'image_url',
                image_url: {
                  url: `data:${shrunk.mime};base64,${shrunk.buffer.toString('base64')}`,
                },
              },
            ],
          },
        ],
      });
      if (!data) return null;
      let content = String(data?.choices?.[0]?.message?.content || '').trim();
      content = content.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
      const parsed = JSON.parse(content);
      const isBill = parsed?.is_vnd_transfer_bill === true;
      return { isBill, info: isBill ? Utils.normalizeTransferInfo(parsed) : null };
    } catch (error) {
      Utils.log(`❌ ${tag} classify+extract lỗi: ${error.message}`);
      return null;
    }
  }

  // ================== COPYALL / NEWCOPY ==================

  static makeCopyWatermarkKey(sourceId, destId) {
    return `${String(sourceId)}_${String(destId)}`;
  }

  /**
   * Parse mốc thời gian cho /copyall: relative (24h, 7d, 2w) hoặc ngày UTC YYYY-MM-DD
   * @returns {{ minDateSec: number } | { error: string }}
   */
  static parseCopyTimeArg(str) {
    if (!str || typeof str !== 'string') {
      return { error: 'Thiếu mốc thời gian' };
    }
    const s = str.trim();
    const rel = /^(\d+)([hdw])$/i.exec(s);
    if (rel) {
      const n = parseInt(rel[1], 10);
      const u = rel[2].toLowerCase();
      const secPerUnit = u === 'h' ? 3600 : u === 'd' ? 86400 : 7 * 86400;
      const minDateSec = Math.floor(Date.now() / 1000) - n * secPerUnit;
      return { minDateSec };
    }
    const dateM = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
    if (dateM) {
      const y = parseInt(dateM[1], 10);
      const mo = parseInt(dateM[2], 10) - 1;
      const d = parseInt(dateM[3], 10);
      const minDateSec = Math.floor(Date.UTC(y, mo, d, 0, 0, 0) / 1000);
      return { minDateSec };
    }
    return {
      error: 'Mốc thời gian không hợp lệ. Dùng: 24h, 7d, 2w hoặc YYYY-MM-DD (UTC 00:00)',
    };
  }

  /**
   * Tách thời gian và sourceId từ args /copyall (thứ tự bất kỳ)
   * @returns {{ timeArg: string, sourceId: string } | { error: string }}
   */
  static parseCopyallArgs(args) {
    if (!args || args.length < 2) {
      return { error: 'Thiếu tham số. Dùng: /copyall <thời gian> <id nguồn>' };
    }
    const idTokens = args.filter((t) => /^-?\d+$/.test(String(t).trim()));
    const timeTokens = args.filter((t) => !/^-?\d+$/.test(String(t).trim()));
    if (idTokens.length !== 1 || timeTokens.length !== 1) {
      return {
        error:
          'Cần đúng một ID nhóm/kênh (số) và một mốc thời gian (vd: 7d, 2025-01-15)',
      };
    }
    return { timeArg: timeTokens[0].trim(), sourceId: idTokens[0].trim() };
  }

  // ================== CAL (/cal máy tính) ==================

  static _mathCalInstance = null;

  static getMathCal() {
    if (!Utils._mathCalInstance) {
      const { create, all } = require('mathjs');
      Utils._mathCalInstance = create(all, {});
    }
    return Utils._mathCalInstance;
  }

  /** Tránh reply nhầm chat / ngày; số đơn thuần (vd 100) không coi là biểu thức */
  /**
   * Tìm URL tin nhắn Telegram trong args hoặc chuỗi
   * @returns {string|null}
   */
  static extractTelegramMessageLink(textOrArgs) {
    const text = Array.isArray(textOrArgs)
      ? textOrArgs.join(' ')
      : String(textOrArgs || '');
    if (!text.trim()) return null;
    const m = text.match(
      /(?:https?:\/\/)?(?:t\.me|telegram\.me|telegram\.dog)\/[^\s<>"']+/i
    );
    return m ? m[0].replace(/[),.;]+$/, '') : null;
  }

  /**
   * Parse link tin nhắn Telegram → peer + messageId
   * Hỗ trợ:
   * - https://t.me/c/1234567890/42
   * - https://t.me/c/1234567890/99/42 (forum: topic/msg)
   * - https://t.me/username/42
   * - https://t.me/username/42?single
   * @returns {{ username: string, messageId: number } | { chatId: string, messageId: number } | { error: string }}
   */
  static parseTelegramMessageLink(input) {
    if (!input || typeof input !== 'string') {
      return { error: 'Thiếu link tin nhắn Telegram' };
    }
    let raw = input.trim();
    const extracted = Utils.extractTelegramMessageLink(raw);
    if (extracted) raw = extracted;

    raw = raw.replace(/[),.;]+$/, '');
    if (!/^https?:\/\//i.test(raw)) {
      raw = `https://${raw}`;
    }

    let url;
    try {
      url = new URL(raw);
    } catch (_e) {
      return { error: 'Link không hợp lệ' };
    }

    const host = (url.hostname || '').toLowerCase();
    if (!['t.me', 'telegram.me', 'telegram.dog', 'www.t.me'].includes(host)) {
      return { error: 'Chỉ hỗ trợ link t.me / telegram.me' };
    }

    const parts = url.pathname.split('/').filter(Boolean);
    if (parts.length < 2) {
      return {
        error:
          'Link thiếu message id. Ví dụ: https://t.me/c/123/456 hoặc https://t.me/channel/456',
      };
    }

    // Private/supergroup: /c/<internalId>/<msgId> hoặc /c/<internalId>/<topicId>/<msgId>
    if (parts[0].toLowerCase() === 'c') {
      const internalId = parts[1];
      if (!/^\d+$/.test(internalId)) {
        return { error: 'ID kênh/nhóm trong link /c/ không hợp lệ' };
      }
      let messageIdStr;
      if (parts.length >= 4 && /^\d+$/.test(parts[2]) && /^\d+$/.test(parts[3])) {
        messageIdStr = parts[3];
      } else if (parts.length >= 3 && /^\d+$/.test(parts[2])) {
        messageIdStr = parts[2];
      } else {
        return { error: 'Không đọc được message id từ link /c/...' };
      }
      const messageId = parseInt(messageIdStr, 10);
      if (!messageId || messageId < 1) {
        return { error: 'Message id không hợp lệ' };
      }
      return {
        chatId: `-100${internalId}`,
        messageId,
      };
    }

    // Public: /username/<msgId>
    const username = parts[0];
    if (
      !username ||
      /^(joinchat|addstickers|share|proxy|socks|iv|s)$/i.test(username)
    ) {
      return { error: 'Link không phải link tin nhắn' };
    }
    if (!/^\d+$/.test(parts[1])) {
      return { error: 'Message id trong link phải là số' };
    }
    const messageId = parseInt(parts[1], 10);
    if (!messageId || messageId < 1) {
      return { error: 'Message id không hợp lệ' };
    }
    return { username, messageId };
  }

  /**
   * Story link: https://t.me/username/s/12
   * @returns {RegExp}
   */
  static getStoryLinkRegex() {
    return /^(?:https?:\/\/)?(?:www\.)?(?:t(?:elegram)?\.(?:me|dog|org))\/([A-Za-z0-9_]+)\/s\/(\d+)\/?$/i;
  }

  static isTelegramStoryLink(input) {
    if (!input || typeof input !== 'string') return false;
    let raw = input.trim().replace(/[),.;]+$/, '');
    const extracted = Utils.extractTelegramMessageLink(raw);
    if (extracted) raw = extracted;
    raw = raw.split('?', 1)[0].trim();
    if (!/^https?:\/\//i.test(raw)) raw = `https://${raw}`;
    try {
      const url = new URL(raw);
      const host = (url.hostname || '').toLowerCase();
      if (!['t.me', 'telegram.me', 'telegram.dog', 'www.t.me', 'telegram.org', 'www.telegram.org'].includes(host)) {
        return false;
      }
      const parts = url.pathname.split('/').filter(Boolean);
      return (
        parts.length >= 3 &&
        parts[1].toLowerCase() === 's' &&
        /^\d+$/.test(parts[2]) &&
        !/^(joinchat|addstickers|share|proxy|socks|iv|c)$/i.test(parts[0])
      );
    } catch (_e) {
      return false;
    }
  }

  /**
   * @returns {{ username: string, storyId: number } | { error: string }}
   */
  static parseTelegramStoryLink(input) {
    if (!input || typeof input !== 'string') {
      return { error: 'Thiếu link story Telegram' };
    }
    let raw = input.trim().replace(/[),.;]+$/, '');
    const extracted = Utils.extractTelegramMessageLink(raw);
    if (extracted) raw = extracted;
    raw = raw.split('?', 1)[0].trim();
    if (!/^https?:\/\//i.test(raw)) raw = `https://${raw}`;

    try {
      const url = new URL(raw);
      const host = (url.hostname || '').toLowerCase();
      if (!['t.me', 'telegram.me', 'telegram.dog', 'www.t.me', 'telegram.org', 'www.telegram.org'].includes(host)) {
        return { error: 'Chỉ hỗ trợ link t.me story' };
      }
      const parts = url.pathname.split('/').filter(Boolean);
      if (
        parts.length < 3 ||
        parts[1].toLowerCase() !== 's' ||
        !/^\d+$/.test(parts[2])
      ) {
        return {
          error:
            'Link story không hợp lệ. Ví dụ: https://t.me/username/s/12',
        };
      }
      const username = parts[0];
      if (
        !username ||
        /^(joinchat|addstickers|share|proxy|socks|iv|c)$/i.test(username)
      ) {
        return { error: 'Username story không hợp lệ' };
      }
      const storyId = parseInt(parts[2], 10);
      if (!storyId || storyId < 1) {
        return { error: 'Story id không hợp lệ' };
      }
      return { username, storyId };
    } catch (_e) {
      return { error: 'Link story không hợp lệ' };
    }
  }

  /** Khóa peer để so khớp 2 link post (/bdl) */
  static messageLinkPeerKey(parsed) {
    if (!parsed || parsed.error) return null;
    if (parsed.chatId) return `id:${String(parsed.chatId)}`;
    if (parsed.username) return `user:${String(parsed.username).toLowerCase()}`;
    return null;
  }

  static sameMessageLinkPeer(a, b) {
    const ka = Utils.messageLinkPeerKey(a);
    const kb = Utils.messageLinkPeerKey(b);
    return !!(ka && kb && ka === kb);
  }

  static sameStoryLinkPeer(a, b) {
    if (!a || !b || a.error || b.error) return false;
    if (!a.username || !b.username) return false;
    return String(a.username).toLowerCase() === String(b.username).toLowerCase();
  }

  /** Cap khoảng /bdl /bdls mỗi lần (env BDL_MAX_RANGE, mặc định 200) */
  static getBdlMaxRange() {
    const n = parseInt(process.env.BDL_MAX_RANGE || '200', 10);
    return Number.isFinite(n) && n > 0 ? n : 200;
  }

  static isCalCandidate(raw) {
    if (!raw || typeof raw !== 'string') return false;
    const line = raw.trim().split('\n')[0].trim();
    if (!line || line.length > 280) return false;
    if (!/\d/.test(line)) return false;
    if (/^\d{4}-\d{1,2}-\d{1,2}\b/.test(line)) return false;
    if (/\b\d{4}-\d{2}-\d{2}\b/.test(line)) return false;
    return (
      /\d\s*(tr|m|b|k|n|tỷ|ty)\b/iu.test(line) ||
      /(\d+)(tr|m|b|tỷ|ty|t)\d/iu.test(line) ||
      /[+*^/]/.test(line) ||
      /sqrt|sin|cos|tan|log|exp|abs|pow|floor|ceil|round|mod|\bpi\b|\be\b/i.test(line) ||
      /\(/.test(line) ||
      /\d\s*-\s*\d/.test(line)
    );
  }

  /**
   * k,n = nghìn; tr, m = triệu; tỷ, ty, b, t = tỷ
   * Dính: XtrY = (X + Y/10^len(Y)) * 1e6; XtrYk = X*1e6 + Y*1e3 (tỷ: *1e9)
   */
  static preprocessCalExpression(s) {
    let t = s.trim().split('\n')[0].trim();
    if (!t) return t;

    const billyU = (u) => {
      const x = (u + '').toLowerCase();
      return x === 't' || x === 'tỷ' || x === 'ty' || x === 'b';
    };

    // 1) 1tr50k, 1b30k, 1m50k: cơ sở lớn + nghìn; t = tỷ dính (1t30)
    t = t.replace(
      /(\d+)(tr|m|tỷ|ty|b|t)([0-9]+)([kn])\b/giu,
      (match, a, u, c) => {
        const base = billyU(u) ? 1e9 : 1e6;
        return '(' + (parseInt(a, 10) * base + parseInt(c, 10) * 1e3) + ')';
      }
    );

    // 2) 1tr50, 1b30: (X + Y/10^lenY) * base; không cho k/n ngay sau (đã ở bước 1)
    t = t.replace(
      /(\d+)(tr|m|tỷ|ty|b|t)([0-9]+)(?![0-9]|[kKnN])/giu,
      (match, a, u, c) => {
        const base = billyU(u) ? 1e9 : 1e6;
        return '(' + (parseInt(a, 10) + parseInt(c, 10) / 10 ** c.length) * base + ')';
      }
    );

    t = t.replace(
      /(\d+(?:\.\d+)?)\s*(tỷ|ty|b)(?![a-z0-9_])/giu,
      '($1*1e9)'
    );
    t = t.replace(/(\d+(?:\.\d+)?)\s*tr\b/giu, '($1*1e6)');
    t = t.replace(/(\d+(?:\.\d+)?)\s*m(?![a-z0-9_])\b/iu, '($1*1e6)');
    t = t.replace(/(\d+(?:\.\d+)?)\s*[kn]\b/giu, '($1*1e3)');
    return t;
  }

  static formatNumberDisplay(n) {
    if (typeof n !== 'number' || Number.isNaN(n) || !Number.isFinite(n)) {
      return null;
    }
    if (Math.abs(n - Math.round(n)) < 1e-9) {
      return Math.round(n).toLocaleString('vi-VN');
    }
    return n.toLocaleString('vi-VN', { maximumFractionDigits: 12 });
  }

  static formatCalResult(value, math) {
    try {
      if (value == null) return null;
      if (value.type === 'Complex') {
        const re = value.re;
        const im = value.im;
        if (Math.abs(im) < 1e-12) {
          return Utils.formatNumberDisplay(Number(re));
        }
        const a = Utils.formatNumberDisplay(Number(re));
        const b = Utils.formatNumberDisplay(Number(im));
        if (a == null || b == null) return null;
        return `${a} + ${b}i`;
      }
      if (value.type === 'Matrix' || Array.isArray(value)) {
        return null;
      }
      const n = typeof value === 'number' ? value : Number(math.number(value));
      return Utils.formatNumberDisplay(n);
    } catch (_e) {
      return null;
    }
  }

  /** @returns {{ ok: true, text: string } | { ok: false }} */
  static tryEvaluateCal(raw) {
    try {
      if (!Utils.isCalCandidate(raw)) return { ok: false };
      if (Utils.isTransactionMessage(raw)) return { ok: false };
      const math = Utils.getMathCal();
      const expr = Utils.preprocessCalExpression(raw);
      const result = math.evaluate(expr);
      const text = Utils.formatCalResult(result, math);
      if (text == null) return { ok: false };
      return { ok: true, text };
    } catch (_e) {
      return { ok: false };
    }
  }

  /**
   * Chia text thành các phần ≤ maxLen (mặc định 4000, an toàn dưới giới hạn 4096 của Telegram).
   * Ưu tiên cắt tại xuống dòng gần cuối cửa sổ.
   * @param {string} text
   * @param {number} [maxLen=4000]
   * @returns {string[]}
   */
  static splitTelegramMessageChunks(text, maxLen = 4000) {
    const s = text == null ? '' : String(text);
    if (s.length === 0) {
      return [''];
    }
    if (s.length <= maxLen) {
      return [s];
    }
    const chunks = [];
    let i = 0;
    while (i < s.length) {
      let end = Math.min(i + maxLen, s.length);
      if (end < s.length) {
        const slice = s.slice(i, end);
        const nl = slice.lastIndexOf('\n');
        if (nl > 0 && nl >= Math.floor(maxLen * 0.35)) {
          end = i + nl + 1;
        }
      }
      chunks.push(s.slice(i, end));
      i = end;
      while (i < s.length && /\s/.test(s[i])) {
        i += 1;
      }
    }
    return chunks;
  }

  static RATE_UNAVAILABLE = '汇率暂时无法获取';

  static ensureRateDesk(settings) {
    let changed = false;
    if (!settings.rateDesk || typeof settings.rateDesk !== 'object' || Array.isArray(settings.rateDesk)) {
      settings.rateDesk = {};
      changed = true;
    }
    const desk = settings.rateDesk;
    if (desk.markup == null) {
      desk.markup = 230;
      changed = true;
    }
    if (desk.amount == null) {
      desk.amount = 100000000;
      changed = true;
    }
    if (desk.row == null) {
      desk.row = 5;
      changed = true;
    }
    if (desk.priceEnabled == null) {
      desk.priceEnabled = true;
      changed = true;
    }
    if (!desk.desks || typeof desk.desks !== 'object' || Array.isArray(desk.desks)) {
      desk.desks = {};
      changed = true;
    }
    if (!desk.customers || typeof desk.customers !== 'object' || Array.isArray(desk.customers)) {
      desk.customers = {};
      changed = true;
    }
    return changed;
  }

  /** null | 'price' | 'card'. Tin giao dịch ngân hàng không tính. */
  static detectRateAsk(text) {
    const raw = text == null ? '' : String(text);
    if (!raw.trim() || Utils.isTransactionMessage(raw)) return null;
    const card = /银行卡|要卡|换卡|卡号|卡/u.test(raw) || /\bka\b/i.test(raw);
    const price =
      raw.includes('汇率') ||
      raw.includes('价格') ||
      raw.includes('牌价') ||
      raw.includes('多少') ||
      raw.toLowerCase().includes('huilv');
    if (card && price) return 'both';
    if (card) return 'card';
    if (price) return 'price';
    return null;
  }

  static parseAskNumber(token) {
    if (/^\d{1,3}(\.\d{3})+$/.test(token) || /^\d{1,3}(,\d{3})+$/.test(token)) {
      if (token.startsWith('0')) return null;
      return Number(token.replace(/[.,]/g, ''));
    }
    if (/^\d+$/.test(token)) {
      if (token.startsWith('0')) return null;
      return Number(token);
    }
    if (/^\d+[.,]\d{1,2}$/.test(token)) return Number(token.replace(',', '.'));
    return null;
  }

  static formatVndAmount(amount) {
    const n = Math.round(Number(amount));
    if (!Number.isFinite(n) || n <= 0) return null;
    const grouped = String(n).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
    return `${grouped} vnd`;
  }

  /** Số tiền đầu tiên trong câu hỏi. Bỏ dãy số trơn như số tài khoản. */
  static extractAskAmount(text) {
    const raw = String(text || '');
    if (!raw.trim()) return null;
    const number = '(\\d{1,3}(?:\\.\\d{3})+|\\d{1,3}(?:,\\d{3})+|\\d+(?:[.,]\\d{1,2})?)';
    const specs = [
      { re: new RegExp(`${number}\\s*(?:triệu|trieu|tr)(?![\\p{L}\\p{N}])`, 'giu'), mult: 1000000 },
      { re: new RegExp(`${number}\\s*万`, 'gu'), mult: 10000 },
      { re: new RegExp(`${number}\\s*亿`, 'gu'), mult: 100000000 },
      { re: new RegExp(`${number}\\s*(?:vnd|vnđ|vnĐ|đồng|Đồng|dong|đ|Đ)(?![\\p{L}\\p{N}])`, 'giu'), mult: 1 },
      { re: /(\d{1,3}(?:\.\d{3})+|\d{1,3}(?:,\d{3})+)/g, mult: 1 },
    ];
    let best = null;
    for (const spec of specs) {
      spec.re.lastIndex = 0;
      let match = spec.re.exec(raw);
      while (match) {
        const value = Utils.parseAskNumber(match[1]);
        const amount = value == null ? null : value * spec.mult;
        if (amount > 0 && (!best || match.index < best.index || (match.index === best.index && match[0].length > best.length))) {
          best = { index: match.index, length: match[0].length, amount };
        }
        match = spec.re.exec(raw);
      }
    }
    return best ? Utils.formatVndAmount(best.amount) : null;
  }

  static stripVi(text) {
    return String(text || '')
      .replace(/[đĐ]/g, 'd')
      .normalize('NFD')
      .replace(/\p{M}/gu, '')
      .toLowerCase();
  }

  /** 'ok' | 'change' | 'locked' | null. Từ tín hiệu chỉ cần nằm trong câu. Phủ định thì xin thẻ mới. */
  static classifyCardReply(text) {
    const folded = Utils.stripVi(text).replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!folded) return null;
    if (/\bkhoa\b/.test(folded)) return 'locked';
    if (/\bdoi\b/.test(folded)) return 'change';
    const raw = String(text || '').toLowerCase();
    const negated = /\bkhong\b|\bko\b/.test(folded)
      || /đừng/.test(raw)
      || (/\bdung\b/.test(folded) && !/dùng/.test(raw));
    if (negated) return 'change';
    return Utils.cardOkSignals().some((pattern) => pattern.test(folded)) ? 'ok' : null;
  }

  static cardOkSignals() {
    return [
      /binh thuong/,
      /\bbthg\b/,
      /\bbth\b/,
      /\bbt\b/,
      /danh vao/,
      /\bdv\b/,
      /\bcon\b/,
      /\bvao\b/,
    ];
  }

  /** 'yes' | 'no' | null. Trả lời câu "thẻ đã test chưa". Phủ định được xét trước. */
  static classifyTestReply(text) {
    const folded = Utils.stripVi(text).replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!folded) return null;
    const raw = String(text || '').toLowerCase();
    const no = /đừng/.test(raw)
      || /\bkhong\b|\bko\b|\bchua\b|\bnham\b|\bsai\b|\bdoi\b|\bkhoa\b/.test(folded)
      || (/\bdung\b/.test(folded) && !/dùng/.test(raw) && !/đúng/.test(raw));
    if (no) return 'no';
    const yes = [
      /\broi\b/,
      /\bda test\b/,
      /\btest\b/,
      /\bok\b/,
      /\boke\b/,
      /\bduoc\b/,
      /\bxong\b/,
      ...Utils.cardOkSignals(),
    ];
    if (/đúng/.test(raw) || yes.some((pattern) => pattern.test(folded))) return 'yes';
    return null;
  }

  static matchBankName(foldedText) {
    const rules = [
      [/vietcombank|\bvcb\b/, 'Vietcombank'],
      [/vietinbank|\bvietin\b|\bctg\b/, 'VietinBank'],
      [/\bbidv\b/, 'BIDV'],
      [/agribank/, 'Agribank'],
      [/techcombank|\btcb\b/, 'Techcombank'],
      [/mbbank|mb\s*bank|\bmb\b/, 'MB'],
      [/\bacb\b/, 'ACB'],
      [/vpbank|\bvpb\b/, 'VPBank'],
      [/tpbank|\btpb\b/, 'TPBank'],
      [/sacombank|\bstb\b/, 'Sacombank'],
      [/hdbank|\bhdb\b/, 'HDBank'],
      [/\bmsb\b|maritime/, 'MSB'],
      [/\bshb\b/, 'SHB'],
      [/\bvib\b/, 'VIB'],
      [/\bocb\b/, 'OCB'],
      [/seabank/, 'SeABank'],
      [/eximbank|\beib\b/, 'Eximbank'],
      [/nam\s*a\s*bank|namabank/, 'Nam A Bank'],
      [/lpbank|lien\s*viet/, 'LPBank'],
      [/abbank/, 'ABBank'],
      [/bac\s*a\s*bank|bacabank/, 'Bac A Bank'],
      [/vietabank|\bvab\b/, 'VietABank'],
      [/kienlong|kien\s*long/, 'KienlongBank'],
      [/\bncb\b/, 'NCB'],
      [/pvcombank|pvcom/, 'PVcomBank'],
      [/dong\s*a\s*bank|donga/, 'DongA Bank'],
      [/shinhan/, 'Shinhan'],
      [/hsbc/, 'HSBC'],
    ];
    for (const [pattern, name] of rules) {
      if (pattern.test(foldedText)) return name;
    }
    return '';
  }

  static matchAccountNumber(lines, folded) {
    const label = /(stk|so tk|so tai khoan|tai khoan|账号|帐号)/;
    const pick = (line) => {
      const compact = String(line).replace(/(?<=\d)\s+(?=\d)/g, '');
      const found = compact.match(/\d{6,19}/g);
      if (!found || !found.length) return '';
      return found.sort((a, b) => b.length - a.length)[0];
    };
    for (let i = 0; i < lines.length; i++) {
      if (label.test(folded[i]) || /账号|帐号/.test(lines[i])) {
        const account = pick(lines[i]);
        if (account) return account;
      }
    }
    const loose = [];
    for (const line of lines) {
      const account = pick(line);
      if (account && !/^20\d{6,}$/.test(account)) loose.push(account);
    }
    if (!loose.length) return '';
    const notPhone = loose.find((n) => !(n.length === 10 && n.startsWith('0')));
    return notPhone || loose[0];
  }

  static looksLikeHolderName(value) {
    const name = String(value || '').trim();
    if (name.length < 4 || name.length > 60) return false;
    if (/\d{4,}/.test(name)) return false;
    return /\p{L}/u.test(name);
  }

  static matchAccountHolder(lines, folded) {
    const label = /(chu\s*tk|chu\s*tai\s*khoan|ten\s*chu|ho\s*ten|ho\s*va\s*ten|^ten\b|户名|姓名)/;
    for (let i = 0; i < lines.length; i++) {
      if (!label.test(folded[i]) && !/户名|姓名/.test(lines[i])) continue;
      const after = lines[i].split(/[:：]/).slice(1).join(':').trim();
      if (Utils.looksLikeHolderName(after)) return after;
      if (lines[i + 1] && Utils.looksLikeHolderName(lines[i + 1])) return lines[i + 1].trim();
    }
    for (const line of lines) {
      if (/^[\p{Lu}][\p{Lu}\s'.]{4,}$/u.test(line) && line.includes(' ')) return line.trim();
    }
    return '';
  }

  /** @returns {{ bank: string, account: string, name: string } | null} */
  static parseBankCard(text) {
    const raw = String(text || '').trim();
    if (!raw) return null;
    const lines = raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    if (!lines.length) return null;
    const folded = lines.map((line) => Utils.stripVi(line));
    const bank = Utils.matchBankName(folded.join('\n'));
    const account = Utils.matchAccountNumber(lines, folded);
    const name = Utils.matchAccountHolder(lines, folded);
    if (!bank || !account || !name) return null;
    return { bank, account, name };
  }

  static formatCardCaption(info) {
    return `可以进\n银行：${info.bank}\n账号：${info.account}\n户名：${info.name}`;
  }

  static looksLikeCardText(text) {
    return /\d{6,}/.test(String(text || ''));
  }

  static normalizeExtractedCard(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const bank = String(raw.bank || '').trim();
    const account = String(raw.account || '').replace(/\D/g, '');
    const name = String(raw.name || '').trim();
    if (!bank || !name || !/^\d{6,19}$/.test(account)) return null;
    return { bank, account, name };
  }

  /**
   * Tách thẻ bằng vision LLM (OpenRouter Gemini / OpenAI). Ảnh gửi kèm dạng data URL.
   * @returns {Promise<{ bank: string, account: string, name: string } | null>}
   */
  static async extractBankCardOpenAI({ apiKey, model, text, imageBuffer, mime }) {
    void apiKey;
    void model;
    if (!Utils.hasVisionLlmKey()) {
      Utils.log('❌ Thiếu OPENROUTER_API_KEY hoặc OPENAI_API_KEY trong .env');
      return null;
    }
    const instruction = [
      'Trích xuất thông tin tài khoản ngân hàng Việt Nam từ chữ hoặc ảnh.',
      'Chỉ trả JSON với đúng các khóa bank, account, name.',
      'bank là tên ngân hàng. account chỉ gồm chữ số. name là tên chủ tài khoản.',
      'Thiếu mục nào thì để chuỗi rỗng. Không bịa số tài khoản hoặc tên.',
    ].join(' ');
    const parts = [{ type: 'text', text: instruction }];
    const bodyText = String(text || '').trim();
    if (bodyText) parts.push({ type: 'text', text: bodyText });
    if (imageBuffer && imageBuffer.length) {
      const type = mime || 'image/jpeg';
      parts.push({
        type: 'image_url',
        image_url: { url: `data:${type};base64,${imageBuffer.toString('base64')}` },
      });
    }
    if (parts.length === 1) return null;
    try {
      const data = await Utils.visionChatCompletions({
        tag: 'Card',
        timeoutMs: 25000,
        messages: [
          { role: 'system', content: 'Bạn chỉ trả JSON hợp lệ, không giải thích.' },
          { role: 'user', content: parts },
        ],
      });
      if (!data) return null;
      let content = data?.choices?.[0]?.message?.content || '';
      content = String(content).trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
      return Utils.normalizeExtractedCard(JSON.parse(content));
    } catch (error) {
      Utils.log(`❌ Card parse lỗi: ${error.message}`);
      return null;
    }
  }

  static rateCardSignature(message) {
    const text = message?.message || message?.text || '';
    const digits = String(text).match(/\d{6,}/g);
    if (digits && digits.length) return `stk:${digits.join(',')}`;
    const photoId = message?.photo?.id || message?.media?.photo?.id;
    if (photoId != null) return `photo:${photoId}`;
    const docId = message?.document?.id || message?.media?.document?.id;
    if (docId != null) return `doc:${docId}`;
    return `msg:${message?.id ?? ''}`;
  }

  static rateReplyHasContent(message, text) {
    if (text && String(text).trim()) return true;
    if (!message) return false;
    if (Utils.hasPhoto(message)) return true;
    const media = message.media;
    if (!media) return false;
    const name = media.className || '';
    return name === 'MessageMediaDocument' || name === 'MessageMediaPhoto';
  }

  /** Quảng cáo cột Mua USDT/VND có hạn mức chứa `amount`. null khi không lấy được sổ. */
  static async fetchOkxSellAds(amount = 100000000) {
    const target = Number(amount);
    const url =
      'https://www.okx.com/v3/c2c/tradingOrders/books?quoteCurrency=vnd&baseCurrency=usdt&side=sell&paymentMethod=all&userType=all&showTrade=false&receivingAds=false&showFollow=false&showAlreadyTraded=false&isAbleFilter=false';
    const res = await fetch(url, {
      signal: AbortSignal.timeout(12000),
      headers: {
        Accept: 'application/json',
        'User-Agent': 'Mozilla/5.0',
      },
    });
    if (!res.ok) {
      Utils.log(`❌ OKX HTTP ${res.status}`);
      return null;
    }
    const body = await res.json();
    const sell = body?.data?.sell;
    if (!Array.isArray(sell)) {
      Utils.log('❌ OKX không có sổ cột Mua');
      return null;
    }
    return sell.filter((ad) => {
      const min = Number(ad?.quoteMinAmountPerOrder);
      const max = Number(ad?.quoteMaxAmountPerOrder);
      return Number.isFinite(min) && Number.isFinite(max) && min <= target && max >= target;
    });
  }

  /**
   * Hàng `row` (mặc định 5) trên cột Mua USDT/VND, hạn mức chứa `amount`, cộng `markup`.
   * @returns {Promise<string>} `汇率：…` hoặc RATE_UNAVAILABLE
   */
  static async fetchOkxHuilv({ amount = 100000000, row = 5, markup = 230 } = {}) {
    const target = Number(amount);
    const want = Number(row);
    const extra = Number(markup);
    try {
      const fit = await Utils.fetchOkxSellAds(target);
      if (!Array.isArray(fit)) return Utils.RATE_UNAVAILABLE;
      if (!Number.isInteger(want) || want < 1 || fit.length < want) {
        Utils.log(`❌ OKX cột Mua mốc ${target} chỉ có ${fit.length} hàng, cần hàng ${want}`);
        return Utils.RATE_UNAVAILABLE;
      }
      const price = Number(fit[want - 1].price);
      if (!Number.isFinite(price)) return Utils.RATE_UNAVAILABLE;
      const quoted = Math.round(price) + (Number.isFinite(extra) ? extra : 0);
      return `汇率：${quoted}`;
    } catch (error) {
      Utils.log(`❌ OKX lỗi: ${error.message}`);
      return Utils.RATE_UNAVAILABLE;
    }
  }

  /** Bỏ `skip` thương nhân đầu, liệt kê `count` giá tiếp theo. null khi lỗi mạng. */
  static async listOkxMerchants({ amount = 100000000, skip = 1, count = 10 } = {}) {
    const fit = await Utils.fetchOkxSellAds(amount);
    if (!Array.isArray(fit)) return null;
    return Utils.formatP2pMerchantList('OKX', fit.map((ad) => ({
      price: ad?.price,
      nick: ad?.nickName,
    })), { skip, count });
  }

  static coversFiatAmount(min, max, amount) {
    return Number.isFinite(min) && Number.isFinite(max) && min <= amount && max >= amount;
  }

  static async fetchBinanceBuyAds(amount = 100000000) {
    const target = Number(amount);
    const url = 'https://p2p.binance.com/bapi/c2c/v2/friendly/c2c/adv/search';
    const collected = [];
    for (let page = 1; page <= 3 && collected.length < 11; page += 1) {
      const res = await fetch(url, {
        method: 'POST',
        signal: AbortSignal.timeout(12000),
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'User-Agent': 'Mozilla/5.0',
        },
        body: JSON.stringify({
          asset: 'USDT',
          fiat: 'VND',
          merchantCheck: false,
          page,
          payTypes: [],
          publisherType: null,
          rows: 20,
          tradeType: 'BUY',
          transAmount: String(target),
        }),
      });
      if (!res.ok) {
        Utils.log(`❌ Binance HTTP ${res.status}`);
        return null;
      }
      const body = await res.json();
      if (body?.code !== '000000' || !Array.isArray(body.data)) {
        Utils.log('❌ Binance không có sổ cột Mua');
        return null;
      }
      for (const row of body.data) {
        const adv = row?.adv || {};
        const min = Number(adv.minSingleTransAmount);
        const hardMax = Number(adv.maxSingleTransAmount);
        const dynamic = Number(adv.dynamicMaxSingleTransAmount);
        const max = Number.isFinite(dynamic) && dynamic > 0 ? Math.min(hardMax, dynamic) : hardMax;
        if (!Utils.coversFiatAmount(min, max, target)) continue;
        collected.push({ price: adv.price, nick: row?.advertiser?.nickName });
      }
      if (body.data.length < 20) break;
    }
    return collected;
  }

  static async fetchBybitBuyAds(amount = 100000000) {
    const target = Number(amount);
    const url = 'https://api2.bybit.com/fiat/otc/item/online';
    const collected = [];
    for (let page = 1; page <= 3 && collected.length < 11; page += 1) {
      const res = await fetch(url, {
        method: 'POST',
        signal: AbortSignal.timeout(12000),
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'User-Agent': 'Mozilla/5.0',
        },
        body: JSON.stringify({
          userId: '',
          tokenId: 'USDT',
          currencyId: 'VND',
          payment: [],
          side: '1',
          size: '20',
          page: String(page),
          amount: String(target),
          authMaker: false,
          canTrade: false,
        }),
      });
      if (!res.ok) {
        Utils.log(`❌ Bybit HTTP ${res.status}`);
        return null;
      }
      const body = await res.json();
      const items = body?.result?.items;
      if (body?.ret_code !== 0 || !Array.isArray(items)) {
        Utils.log('❌ Bybit không có sổ cột Mua');
        return null;
      }
      for (const ad of items) {
        const min = Number(ad?.minAmount);
        const max = Number(ad?.maxAmount);
        if (!Utils.coversFiatAmount(min, max, target)) continue;
        collected.push({ price: ad?.price, nick: ad?.nickName });
      }
      if (items.length < 20) break;
    }
    return collected;
  }

  static async listBinanceMerchants({ amount = 100000000, skip = 1, count = 10 } = {}) {
    const fit = await Utils.fetchBinanceBuyAds(amount);
    if (!Array.isArray(fit)) return null;
    return Utils.formatP2pMerchantList('Binance', fit, { skip, count });
  }

  static async listBybitMerchants({ amount = 100000000, skip = 1, count = 10 } = {}) {
    const fit = await Utils.fetchBybitBuyAds(amount);
    if (!Array.isArray(fit)) return null;
    return Utils.formatP2pMerchantList('Bybit', fit, { skip, count });
  }

  static formatP2pMerchantList(exchange, ads, { skip = 1, count = 10 } = {}) {
    const start = Math.max(0, Number(skip) || 0);
    const take = Math.max(0, Number(count) || 0);
    const rows = ads.slice(start, start + take);
    const lines = rows.map((ad, index) => {
      const price = Number(ad?.price);
      const shown = Number.isFinite(price) ? String(Math.round(price)) : '?';
      const nick = String(ad?.nick || 'không tên').replace(/\s+/g, ' ').trim().slice(0, 40);
      return `${start + index + 1}. ${shown} — ${nick}`;
    });
    const header = `${exchange} cột Mua USDT/VND, mốc 100 triệu. Bỏ thương nhân đầu, ${take} người tiếp theo:`;
    if (!lines.length) return `${header}\nKhông còn thương nhân sau người đầu.`;
    const short = lines.length < take ? `\nChỉ còn ${lines.length} thương nhân sau người đầu.` : '';
    return `${header}\n${lines.join('\n')}${short}`;
  }

  // ================== PIC5 VietQR (img.vietqr.io) ==================

  static parseTransferInfoForVietQr(text) {
    return VietQrLib.parseTransferInfo(text);
  }

  static findVietQrBankCode(bankNameOrCode) {
    if (bankNameOrCode == null || bankNameOrCode === '') return null;
    const raw = String(bankNameOrCode).trim();
    if (/^\d{6}$/.test(raw)) return raw;
    const hit = findBankCode(raw);
    if (hit?.bankCode) return hit.bankCode;
    const norm = Utils.normalizeVnBank(raw) || Utils.normalizeVnName(raw);
    if (!norm) return null;
    for (const [bin, name] of Object.entries(Utils.VIETQR_BANKS || {})) {
      if (name === norm || Utils.normalizeVnBank(name) === norm) return bin;
    }
    const again = findBankCode(norm);
    return again?.bankCode || null;
  }

  static generateVietQRUrl(transferInfo, remark = '') {
    return VietQrLib.generateVietQRUrl(transferInfo, remark);
  }

  static async fetchVietQRImage(qrUrl) {
    return VietQrLib.fetchVietQRImage(qrUrl);
  }

  /**
   * Tạo PNG VietQR compact2 từ { account, name, bank|bin, amount }.
   * Thiếu STK hoặc bankCode → null + reason.
   */
  static async buildVietQrPng(info = {}) {
    const accountNumber = String(info.account || info.accountNumber || '').replace(/\s+/g, '');
    const accountName = String(info.name || info.accountName || '').trim();
    const amount = Number(info.amount) > 0 ? Math.round(Number(info.amount)) : 0;
    const bankCode =
      info.bin ||
      info.bankCode ||
      Utils.findVietQrBankCode(info.bank || info.bankName || '');
    if (!accountNumber || accountNumber.length < 4) {
      return { ok: false, reason: 'thiếu STK' };
    }
    if (!bankCode) {
      return { ok: false, reason: `không map được ngân hàng (${info.bank || info.bankName || '-'})` };
    }
    const url = Utils.generateVietQRUrl(
      { bankCode, accountNumber, accountName, amount },
      info.remark || ''
    );
    const buffer = await Utils.fetchVietQRImage(url);
    return {
      ok: true,
      buffer,
      url,
      info: {
        account: accountNumber,
        name: accountName || null,
        bank: Utils.VIETQR_BANKS[bankCode] || info.bank || null,
        bin: bankCode,
        amount: amount > 0 ? amount : null,
      },
    };
  }
}

module.exports = Utils; 