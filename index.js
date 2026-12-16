const { TelegramClient, Api } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { NewMessage, Raw } = require('telegram/events');
const { EditedMessage } = require('telegram/events/EditedMessage');
const readline = require('readline');
const nodePath = require('path');

const config = require('./config');
const Utils = require('./utils');
const Storage = require('./storage');
const Ai = require('./ai');
const ClaudeCode = require('./claude-code');
const { WfRunner } = require('./workflow-wf1');
const { Wf2BdsdRunner } = require('./workflow-wf2');
const { Wf4Runner, looksLikeWf4List } = require('./workflow-wf4');
const { isWf1AnnotatedRepairMessage } = require('./workflow-wf1');
const { createControlServer } = require('./control-server');

/** Pic3 / Pic4: cùng luồng nhóm A → nhóm B, khác ở loại ảnh AI cần xác nhận. */
const PIC_FORWARD_KINDS = {
  pic3: {
    cmd: 'pic3',
    label: 'Pic3',
    emoji: '🧾',
    settingsKey: 'pic3Settings',
    what: 'QR ngân hàng VN',
    classify: (args) => Utils.classifyVnBankQrOpenAI(args),
    lateAmount: true,
    recordLink: true,
    acceptsText: true,
    textWhat: 'thông tin chuyển khoản ngân hàng VN',
    classifyText: (args) => Utils.classifyVnTransferInfoTextOpenAI(args),
  },
  pic4: {
    cmd: 'pic4',
    label: 'Pic4',
    emoji: '💵',
    settingsKey: 'pic4Settings',
    what: 'bill chuyển khoản VND',
    classify: (args) => Utils.classifyVnTransferBillOpenAI(args),
    linkToPic3: true,
  },
  pic5: {
    cmd: 'pic5',
    label: 'Pic5',
    emoji: '🏦',
    settingsKey: 'pic5Settings',
    what: 'QR ngân hàng VN',
    classify: (args) => Utils.classifyVnBankQrOpenAI(args),
    lateAmount: true,
    recordLink: true,
    acceptsText: true,
    textWhat: 'thông tin chuyển khoản ngân hàng VN',
    classifyText: async ({ text }) => (Utils.parseTransferInfoForVietQr(text) ? true : false),
    renderVietQr: true,
  },
};

class BankTransactionUserbot {
  constructor() {
    this.client = null;
    this.settings = Utils.loadSettings();
    this.picLinks = Utils.loadPicLinks(); // QR pic3 (A→B) chờ bill pic4 (B→A) để reply đúng QR
    this.isRunning = false;
    this.processedMessages = new Map(); // Store timestamp with message
    this.processingMessages = new Set(); // Track currently processing messages
    this.eventHandlerRegistered = false; // Prevent duplicate event handlers
    this.me = null; // Cache tài khoản bot (pic2 tin outgoing / setforward)
    // setforward A→B: destMsgId (B) → sourceMsgId (A) để mirror reply 1/2/3
    this.forwardMirrorMap = new Map();
    this.forwardMirrorTtlMs = 2 * 60 * 60 * 1000; // TTL ~2h
    this.ratePending = new Map();
    this.picFwdQueues = new Map();
    this.picFwdPending = new Map(); // pic3 thiếu số tiền: chờ edit / tin kế tiếp để sửa caption ở nhóm B
    this.picFwdPinTimers = new Map(); // nhóm A → timer gom cập nhật tin ghim #N
    this.picFwdPinMidnightTimer = null;
    this.pic2AlbumPending = new Map(); // album pic2: chờ đủ ảnh rồi reply một lần vào album
    /** Cache tên nhóm / user cho các lệnh list: key → { value, until } */
    this.nameCache = new Map();
    /** chat đích → thời điểm hết hạn: bỏ qua tin outgoing do pic3/pic4 vừa gửi (chống vòng A↔B) */
    this.picFwdOutboundUntil = new Map();
    this.okxRateCache = null;
    this.rateWaitMs = 20 * 60 * 1000;
    this.aiHistory = new Ai.ChatHistoryStore(config.aiMaxHistory || 12);
    this.controlServer = null;
    this.aiBusyChats = new Set();
    this.claudeCodeBusy = false;
    this.claudeCodeBusyChats = new Set();
    /** chatId → timestamp: bỏ qua tin outgoing (echo reply của bot) sau khi /cc trả lời */
    this.claudeCodeSuppressOutUntil = new Map();
    this.wf1 = new WfRunner(this, { id: 'wf1', label: 'WF1', keepSeconds: false });
    this.wf2 = new Wf2BdsdRunner(this);
    this.wf3 = new WfRunner(this, { id: 'wf3', label: 'WF3', keepSeconds: true });
    this.wf4 = new Wf4Runner(this);
    
    // Migrate old settings format if needed
    this.migrateOldSettings();
    this.migrateCalToGlobal();
    this.migratePic2Settings();
    this.migrateCopyAllWatermark();
    this.migrateMirrorTriggers();
    this.migrateRateDesk();
    this.migrateCopyPolicy();
    
    Utils.log('🤖 Bank Transaction Userbot khởi tạo');
    Utils.log(`📊 Chế độ: Reply theo từng nhóm`);
    const aiInfo = Ai.describeAiSetup(this.settings);
    Utils.log(
      `🧠 AI: ${aiInfo.label}/${aiInfo.model} (${aiInfo.configured ? 'có key' : 'chưa key'}) — auto-reply mặc định TẮT, bật bằng /ai on`
    );
    const cc = ClaudeCode.describeSetup();
    Utils.log(
      `🦞 Claude Code pilot: ${cc.enabled ? 'bật' : 'tắt'} — binary ${cc.binaryOk ? cc.bin : 'chưa thấy'}; /cc|/wf* theo admin Telegram của đúng nhóm (không dùng admin bot cục bộ)`
    );
  }

  // Migrate từ format cũ (global replyEnabled) sang format mới (group-specific)
  migrateOldSettings() {
    if (this.settings.hasOwnProperty('replyEnabled')) {
      Utils.log('🔄 Phát hiện settings format cũ, đang migrate...');
      
      // Initialize groupSettings if not exists
      if (!this.settings.groupSettings) {
        this.settings.groupSettings = {};
      }
      
      // Remove old global setting
      delete this.settings.replyEnabled;
      
      // Save migrated settings
      Utils.saveSettings(this.settings);
      Utils.log('✅ Đã migrate settings sang format mới (group-specific)');
    }
  }

  /** /cal từng nhóm (cũ) → calEnabled toàn cục ở root settings */
  migrateCalToGlobal() {
    if (this.settings.hasOwnProperty('calEnabled')) {
      return;
    }
    let anyOn = false;
    const gs = this.settings.groupSettings;
    if (gs && typeof gs === 'object') {
      for (const id of Object.keys(gs)) {
        const g = gs[id];
        if (g && g.calEnabled === true) {
          anyOn = true;
        }
        if (g && Object.prototype.hasOwnProperty.call(g, 'calEnabled')) {
          const { calEnabled: _drop, ...rest } = g;
          gs[id] = Object.keys(rest).length ? rest : { replyEnabled: !!g.replyEnabled };
        }
      }
    }
    this.settings.calEnabled = anyOn;
    Utils.saveSettings(this.settings);
    Utils.log(
      `✅ Đã migrate /cal sang toàn bot (calEnabled=${anyOn}); đã bỏ calEnabled trong groupSettings`
    );
  }

  migratePic2Settings() {
    if (Utils.normalizePic2Settings(this.settings)) {
      Utils.saveSettings(this.settings);
      Utils.log('✅ Đã migrate pic2Settings (nhiều rule / nhóm)');
    }
  }

  migrateCopyAllWatermark() {
    if (!this.settings.copyAllWatermark || typeof this.settings.copyAllWatermark !== 'object') {
      this.settings.copyAllWatermark = {};
      Utils.saveSettings(this.settings);
      Utils.log('✅ Đã khởi tạo copyAllWatermark');
    }
  }

  migrateMirrorTriggers() {
    if (!this.settings.mirrorTriggers || typeof this.settings.mirrorTriggers !== 'object') {
      this.settings.mirrorTriggers = {};
      Utils.saveSettings(this.settings);
      Utils.log('✅ Đã khởi tạo mirrorTriggers');
    }
  }

  migrateCopyPolicy() {
    if (typeof this.settings.copyPolicyEnabled !== 'boolean') {
      const v = process.env.COPY_POLICY_FILTER;
      this.settings.copyPolicyEnabled = v !== '0' && v !== 'false';
      Utils.saveSettings(this.settings);
    }
    Utils.setCopyPolicyEnabled(this.settings.copyPolicyEnabled);
  }

  migrateRateDesk() {
    if (Utils.ensureRateDesk(this.settings)) {
      Utils.saveSettings(this.settings);
      Utils.log('✅ Đã khởi tạo rateDesk');
    }
  }

  resolveSessionFilePath() {
    const path = require('path');
    const rel = config.sessionFile || './telegram.session';
    return path.isAbsolute(rel) ? rel : path.join(__dirname, rel);
  }

  /** Đọc session: ưu tiên file session, sau đó config.sessionString */
  loadSessionStringFromDisk() {
    const fs = require('fs');
    let loaded = (config.sessionString || '').trim();
    const sessionPath = this.resolveSessionFilePath();
    try {
      if (fs.existsSync(sessionPath)) {
        const fromFile = fs.readFileSync(sessionPath, 'utf8').trim();
        if (fromFile.length > 10) {
          loaded = fromFile;
          Utils.log(`🔑 Đã đọc session từ file: ${sessionPath}`);
        }
      }
    } catch (e) {
      Utils.log(`⚠️ Không đọc được session file: ${e.message}`);
    }
    return loaded;
  }

  /** Lưu session sau đăng nhập: ghi file session + TELEGRAM_SESSION_STRING trong .env */
  async persistSession(sessionString) {
    const fsp = require('fs').promises;
    const path = require('path');
    const sessionPath = this.resolveSessionFilePath();
    try {
      await fsp.mkdir(path.dirname(sessionPath), { recursive: true });
    } catch (e) {
      Utils.log(`⚠️ mkdir session: ${e.message}`);
    }
    try {
      await fsp.writeFile(sessionPath, sessionString, 'utf8');
      Utils.log(`💾 Đã lưu session vào file: ${sessionPath}`);
    } catch (e) {
      Utils.log(`❌ Không ghi được file session: ${e.message}`);
    }
    config.sessionString = sessionString;
    const patched = this.patchEnvSessionLine(sessionString);
    if (patched) {
      Utils.log('💾 Đã đồng bộ session vào .env');
    }
  }

  patchEnvSessionLine(sessionString) {
    try {
      const fs = require('fs');
      const path = require('path');
      const envPath = path.join(__dirname, '.env');
      const line = `TELEGRAM_SESSION_STRING=${JSON.stringify(sessionString)}`;
      let content = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
      if (/^TELEGRAM_SESSION_STRING=.*$/m.test(content)) {
        content = content.replace(/^TELEGRAM_SESSION_STRING=.*$/m, line);
      } else {
        if (content && !content.endsWith('\n')) content += '\n';
        content += `${line}\n`;
      }
      fs.writeFileSync(envPath, content, 'utf8');
      return true;
    } catch (e) {
      Utils.log(`⚠️ Không ghi .env: ${e.message}`);
      return false;
    }
  }

  // Khởi tạo client Telegram
  async initializeClient() {
    try {
      // Kiểm tra API credentials
      if (!config.apiId || !config.apiHash) {
        throw new Error('Vui lòng đặt TELEGRAM_API_ID và TELEGRAM_API_HASH trong file .env');
      }

      // Kiểm tra số điện thoại
      if (!config.phoneNumber) {
        throw new Error('Vui lòng đặt TELEGRAM_PHONE_NUMBER trong file .env');
      }

      const loadedSession = this.loadSessionStringFromDisk();
      const stringSession = new StringSession(loadedSession);

      this.client = new TelegramClient(stringSession, parseInt(config.apiId), config.apiHash, {
        connectionRetries: 5,
      });

      Utils.log('🔗 Đang kết nối tới Telegram...');

      const hasValidSession = loadedSession.length > 10;
      if (hasValidSession) {
        Utils.log('🔑 Sử dụng session có sẵn - không cần OTP/2FA');
      } else {
        Utils.log('🆕 Lần đăng nhập đầu tiên - cần nhập mã xác nhận');
      }
      
      await this.client.start({
        phoneNumber: async () => {
          // Sử dụng số từ config, hoặc hỏi nếu không có
          if (config.phoneNumber && config.phoneNumber !== 'YOUR_PHONE_NUMBER') {
            Utils.log(`📱 Sử dụng số điện thoại từ config: ${config.phoneNumber}`);
            return config.phoneNumber;
          } else {
            return await this.askInput('Nhập số điện thoại (với mã quốc gia): ');
          }
        },
        password: async () => {
          if (hasValidSession) {
            Utils.log('🔐 Sử dụng 2FA từ session...');
          }
          return await this.askInput('Nhập mật khẩu 2FA (nếu có): ');
        },
        phoneCode: async () => {
          if (hasValidSession) {
            Utils.log('⚠️  Session có thể đã expired, cần mã xác nhận mới');
          }
          return await this.askInput('Nhập mã xác nhận: ');
        },
        onError: (err) => {
          Utils.log(`❌ Lỗi đăng nhập: ${err.message}`);
          throw err;
        },
      });

      // Tự lưu session sau đăng nhập (lần đầu hoặc khi session đổi so với file/config)
      const currentSession = this.client.session.save();
      if (currentSession && currentSession.length > 10 && currentSession !== loadedSession) {
        Utils.log('💾 Session mới — đang lưu tự động (file session + .env)...');
        await this.persistSession(currentSession);
      }

      Utils.log('✅ Kết nối thành công!');
      return true;

    } catch (error) {
      Utils.log(`❌ Lỗi khởi tạo client: ${error.message}`);
      return false;
    }
  }

  // Helper để nhập input từ console
  askInput(question) {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });

    return new Promise((resolve) => {
      rl.question(question, (answer) => {
        rl.close();
        resolve(answer);
      });
    });
  }

  // Đăng ký event handlers
  setupEventHandlers() {
    // Đảm bảo không đăng ký handler nhiều lần
    if (this.eventHandlerRegistered) {
      Utils.log('📱 Event handlers đã được đăng ký trước đó');
      return;
    }

    // Lắng nghe tin nhắn mới
    this.client.addEventHandler(async (event) => {
      try {
        await this.handleNewMessage(event);
      } catch (error) {
        Utils.log(`❌ Lỗi xử lý tin nhắn: ${error.message}`);
      }
    }, new NewMessage({}));

    this.client.addEventHandler(async (event) => {
      try {
        await this.handlePicFwdEditedMessage(event);
      } catch (error) {
        Utils.log(`❌ Lỗi xử lý tin edit (pic3): ${error.message}`);
      }
    }, new EditedMessage({}));

    // Lắng nghe reactions via Raw events
    this.client.addEventHandler(async (event) => {
      try {
        // 🔍 DEBUG: Log tất cả raw events để debug
        if (event.className && (
          event.className === 'UpdateMessageReactions' || 
          event.className === 'UpdateChatUserTyping' ||
          event.className === 'UpdateUserStatus' ||
          event.className.includes('Reaction') ||
          event.className.includes('Message')
        )) {
          Utils.log(`🔍 [RAW-EVENT] ${event.className}:`, JSON.stringify(event, null, 2));
        }

        if (event.className === 'UpdateDeleteChannelMessages') {
          await this.handlePicFwdDeleted(`-100${event.channelId}`, event.messages);
        } else if (event.className === 'UpdateDeleteMessages') {
          await this.handlePicFwdDeleted(null, event.messages);
        }

        // Filter cho UpdateMessageReactions (chính)
        if (event.className === 'UpdateMessageReactions') {
          await this.handleMessageReaction(event);
        }
        
        // Thử các event types khác có thể chứa reaction info
        else if (event.className === 'UpdateEditMessage' && event.message && event.message.reactions) {
          Utils.log(`🔍 [FALLBACK] Tìm thấy reactions trong UpdateEditMessage`);
          await this.handleAlternativeReaction(event);
        }
        
        // Fallback cho regular groups - thử UpdateShort
        else if (event.className === 'UpdateShort' && event.update && event.update.className === 'UpdateMessageReactions') {
          Utils.log(`🔍 [FALLBACK] Tìm thấy UpdateMessageReactions trong UpdateShort`);
          await this.handleMessageReaction(event.update);
        }
        
      } catch (error) {
        Utils.log(`❌ Lỗi xử lý reaction: ${error.message}`);
      }
    }, new Raw({}));

    // Đăng ký periodic check cho regular groups (fallback)
    this.setupRegularGroupReactionPolling();
    
    this.eventHandlerRegistered = true;
    Utils.log('📱 Đã đăng ký event handlers với fallback cho regular groups');
  }

  // Thiết lập polling cho regular groups reactions
  setupRegularGroupReactionPolling() {
    // Track recent messages để check reactions
    this.recentMessages = new Map(); // messageKey -> {chatId, messageId, timestamp}
    
    // Cleanup old messages every 5 minutes
    setInterval(() => {
      const fiveMinutesAgo = Date.now() - (5 * 60 * 1000);
      for (const [key, data] of this.recentMessages.entries()) {
        if (data.timestamp < fiveMinutesAgo) {
          this.recentMessages.delete(key);
        }
      }
      this.cleanupForwardMirrorMap();
      Utils.log(`🧹 Cleaned up old message tracking. Current count: ${this.recentMessages.size}`);
    }, 5 * 60 * 1000);
  }

  /** Đăng ký map ảnh Y (nhóm B) → ảnh X (nhóm A) sau setforward */
  registerForwardMirror({ sourceGroupId, sourceMsgId, destGroupId, destMsgIds }) {
    const srcGid = String(sourceGroupId || '');
    const destGid = String(destGroupId || '');
    const srcMid = sourceMsgId != null ? parseInt(String(sourceMsgId), 10) : NaN;
    if (!srcGid || !destGid || !Number.isFinite(srcMid) || !Array.isArray(destMsgIds) || !destMsgIds.length) {
      return;
    }
    const now = Date.now();
    const destIds = [];
    const destGids = Utils.getAlternateGroupIds(destGid);
    for (const id of destMsgIds) {
      if (id == null) continue;
      const destMid = parseInt(String(id), 10);
      if (!Number.isFinite(destMid)) continue;
      destIds.push(destMid);
      for (const dg of destGids) {
        const key = `${dg}_${destMid}`;
        this.forwardMirrorMap.set(key, {
          sourceGroupId: srcGid,
          sourceMsgId: srcMid,
          createdAt: now,
        });
      }
    }
    Utils.log(
      `🔗 Forward mirror map: dest=[${destIds.join(',')}] @ ${destGid} → ${srcGid}/${srcMid}`
    );
  }

  lookupForwardMirror(destGroupId, destMsgId) {
    if (destGroupId == null || destMsgId == null) return null;
    const destMid = parseInt(String(destMsgId), 10);
    if (!Number.isFinite(destMid)) return null;
    for (const gid of Utils.getAlternateGroupIds(destGroupId)) {
      const key = `${gid}_${destMid}`;
      const entry = this.forwardMirrorMap.get(key);
      if (!entry) continue;
      if (Date.now() - entry.createdAt > this.forwardMirrorTtlMs) {
        this.forwardMirrorMap.delete(key);
        continue;
      }
      return entry;
    }
    return null;
  }

  /** Gửi mirror reply về nhóm A — resolve peer, xác minh tin nguồn, log id đã gửi */
  async sendForwardMirrorReply(sourceGroupId, sourceMsgId, text) {
    const srcMid = parseInt(String(sourceMsgId), 10);
    if (!Number.isFinite(srcMid)) {
      throw new Error(`sourceMsgId không hợp lệ: ${sourceMsgId}`);
    }

    let lastError = null;
    for (const gid of Utils.getAlternateGroupIds(sourceGroupId)) {
      try {
        const peer = await this.client.getEntity(gid);
        const fetched = await this.client.getMessages(peer, { ids: [srcMid] });
        const srcMsg = Array.isArray(fetched) ? fetched[0] : fetched;
        if (!srcMsg || srcMsg.id == null) {
          Utils.log(`⚠️ Mirror: không thấy tin nguồn ${srcMid} ở ${gid}`);
          lastError = new Error(`Không thấy tin ${srcMid} ở ${gid}`);
          continue;
        }

        const replyToId = parseInt(String(srcMsg.id), 10);
        const sent = await this.client.sendMessage(peer, {
          message: String(text),
          replyTo: replyToId,
        });
        const sentIds = this.extractSentMessageIds(sent);
        const sentId = sentIds[0] != null ? parseInt(String(sentIds[0]), 10) : sent?.id;
        const sentReplyTo =
          sent?.replyTo?.replyToMsgId ??
          sent?.replyToMsgId ??
          null;

        Utils.log(
          `↩️ Mirror đã gửi: chat=${gid} sentId=${sentId ?? '?'} replyTo=${sentReplyTo ?? replyToId} text="${text}" (src có ảnh=${Utils.hasPhoto(srcMsg)})`
        );

        if (sentId == null) {
          throw new Error('sendMessage không trả về message id');
        }
        return { sentId, peerGid: gid, replyTo: sentReplyTo ?? replyToId };
      } catch (e) {
        lastError = e;
        Utils.log(`⚠️ Mirror send thử ${gid}: ${e.message}`);
      }
    }
    throw lastError || new Error('Mirror send thất bại');
  }

  cleanupForwardMirrorMap() {
    const cutoff = Date.now() - this.forwardMirrorTtlMs;
    let removed = 0;
    for (const [key, entry] of this.forwardMirrorMap.entries()) {
      if (!entry || entry.createdAt < cutoff) {
        this.forwardMirrorMap.delete(key);
        removed++;
      }
    }
    if (removed > 0) {
      Utils.log(`🧹 Forward mirror map: xóa ${removed}, còn ${this.forwardMirrorMap.size}`);
    }
  }

  // Xử lý tin nhắn mới
  async handleNewMessage(event) {
    const message = event.message;
    if (!message) return;

    const messageText = message.message || message.text || '';
    const chatId = message.chatId;
    const messageId = message.id;
    const currentTime = Date.now();
    this.notePicLinkDestActivity(Utils.getMessageChatId(message) || chatId, currentTime);

    // Tạo unique key để track message
    const messageKey = `${chatId}_${messageId}`;
    
    // Track messages cho regular groups (để check reactions sau)
    if (chatId.toString().match(/^-\d{10}$/)) { // Regular group format
      this.recentMessages.set(messageKey, {
        chatId: chatId,
        messageId: messageId,
        timestamp: currentTime
      });
      Utils.log(`📝 [TRACK] Tracking message in regular group: ${messageKey}`);
    }
    
    // Skip nếu đã xử lý message này rồi (trong 30 giây qua)
    if (this.processedMessages.has(messageKey)) {
      const processedTime = this.processedMessages.get(messageKey);
      if (currentTime - processedTime < 30000) { // 30 seconds
        Utils.log(`🔄 Skip duplicate message: ${messageKey}`);
        return;
      }
    }

    // Skip nếu đang process message này
    if (this.processingMessages.has(messageKey)) {
      Utils.log(`⏳ Message đang được xử lý: ${messageKey}`);
      return;
    }

    // Mark as processing
    this.processingMessages.add(messageKey);

    try {
      // /wf* off|on|status|/phab — xử lý lệnh TRƯỚC hearing list
      // (khi WF4 đang await_list, hearing cũ nuốt luôn `/wf4 off` → «Không parse được mục»)
      const earlyCmd = Utils.parseCommand(messageText);
      const isWfControlCmd =
        earlyCmd &&
        /^\/(wf[1-4](bot)?|wfbot|phab)$/.test(String(earlyCmd.command || ''));
      if (isWfControlCmd) {
        this.processedMessages.set(messageKey, currentTime);
        await this.handleCommand(messageText, chatId, messageId, message);
        return;
      }

      // WF4 / WF2: list /bdsd — route theo session (mutex, tránh cướp tin)
      if (await this.isWfCcAllowed(message, chatId)) {
        const chatKeyList = String(chatId);
        const suppressUntilList = this.claudeCodeSuppressOutUntil.get(chatKeyList) || 0;
        if (!(message.out && Date.now() < suppressUntilList)) {
          // /wf1 + list Cộng/Trừ + SĐT: thuộc WF1 (logic pha B) — không để WF2/WF4 hearing cướp
          const wf1ListExclusive = isWf1AnnotatedRepairMessage(messageText);
          if (!wf1ListExclusive) {
            if (
              this.wf4.isAwaitingList(chatId) ||
              (this.wf4.isActive(chatId) && looksLikeWf4List(messageText)) ||
              (this.wf4.isAwaitingUserInput(chatId) && looksLikeWf4List(messageText))
            ) {
              this.processedMessages.set(messageKey, currentTime);
              const handledWf4 = await this.wf4.handleIncomingList(
                chatId,
                messageText,
                messageId
              );
              if (handledWf4) return;
            }
            // WF2 chỉ nghe list ở đúng chat đã /wf2 on (không nhận list thuần từ nhóm khác)
            if (
              !this.wf4.isActive(chatId) &&
              (this.wf2.isAwaitingUserInput(chatId) || this.wf2.isBusy(chatId))
            ) {
              this.processedMessages.set(messageKey, currentTime);
              const handledWf2 = await this.wf2.handleIncomingList(
                chatId,
                messageText,
                messageId
              );
              if (handledWf2) return;
            }
          }
        }
      }

      // Kiểm tra commands trước (cho phép chính mình sử dụng commands)
      if (messageText.startsWith('/')) {
        // Mark as processed cho commands
        this.processedMessages.set(messageKey, currentTime);
        await this.handleCommand(messageText, chatId, messageId, message);
        return;
      }

      const rateHandled = await this.handleRateDeskMessage(message, messageText);
      if (rateHandled) {
        this.processedMessages.set(messageKey, currentTime);
        return;
      }

      // Kiểm tra pic2 settings trước (không phụ thuộc vào replyEnabled)
      await this.checkPic2Message(message);

      // Pic3 (QR ngân hàng VN) / Pic4 (bill chuyển khoản VND): nhóm A → nhóm B (không phụ thuộc replyEnabled)
      if (!(await this.checkPicFwdLateAmountText(message))) {
        await this.checkPicFwdMessages(message);
      }

      // Kiểm tra auto-forward / mirror reply 1/2/3 (không phụ thuộc vào replyEnabled)
      if (message.replyTo) {
        const mirrored = await this.checkForwardMirrorReply(message);
        if (!mirrored) {
          const maint = await this.checkPic3MaintenanceReply(message);
          if (!maint) await this.checkAutoForwardMessage(message);
        }
      }

      const groupId = chatId.toString();
      const groupSettings = this.settings.groupSettings?.[groupId] || { replyEnabled: false };

      // Máy tính /cal toàn bot (độc lập reply giao dịch; chỉ kết quả + quote tin gốc)
      if (this.settings.calEnabled && messageText.trim() && !Utils.isTransactionMessage(messageText)) {
        const calBlocked =
          (this.settings.calPersonalOnly === true && String(chatId).startsWith('-')) ||
          (this.settings.calAdminOnly === true && !this.isOwnerOrAdmin(message));
        if (!calBlocked) {
          const calResult = Utils.tryEvaluateCal(messageText);
          if (calResult.ok) {
            this.processedMessages.set(messageKey, currentTime);
            await this.sendReply(chatId, messageId, calResult.text);
            return;
          }
        }
      }

      // Kiểm tra nếu chức năng reply đã bật cho group này
      if (groupSettings.replyEnabled) {
        // Kiểm tra xem có phải tin nhắn giao dịch không
        if (Utils.isTransactionMessage(messageText)) {
          // Mark as processed trước khi xử lý
          this.processedMessages.set(messageKey, currentTime);

          // Giao dịch trừ (− / Tiền ra / 出款): /1 on không reply "1"
          if (!Utils.isCreditTransactionMessage(messageText)) {
            Utils.log(
              `⏭️ Giao dịch trừ/ra — bỏ qua reply "${this.settings.replyMessage}" (${messageKey})`
            );
            return;
          }

          // Cho phép reply cả tin nhắn từ chính mình nếu là tin nhắn giao dịch cộng
          await this.handleTransactionMessage(message, messageText);
          return;
        }
      }

      // WF1/WF3/WF4: đang chờ user chọn filter / tài khoản
      if (
        messageText.trim() &&
        !String(messageText).startsWith('/') &&
        (await this.isWfCcAllowed(message, chatId))
      ) {
        const chatKeyWf = String(chatId);
        const suppressUntilWf = this.claudeCodeSuppressOutUntil.get(chatKeyWf) || 0;
        if (!(message.out && Date.now() < suppressUntilWf)) {
          for (const runner of [this.wf1, this.wf3, this.wf4]) {
            if (!runner.isAwaitingUserInput(chatId)) continue;
            // WF4 await_list xử lý ở block list phía trên
            if (runner === this.wf4 && this.wf4.isAwaitingList(chatId)) continue;
            this.processedMessages.set(messageKey, currentTime);
            const handled = await runner.handleUserAccountPick(
              chatId,
              messageText,
              messageId
            );
            if (handled) return;
          }
        }
      }

      // Claude Code pilot (/cc on): nhận tin thường, cả Saved Messages (outgoing).
      // Không cần gõ /cc mỗi lần. Bỏ qua echo reply của chính bot.
      if (
        groupSettings.claudeCodePilot === true &&
        messageText.trim() &&
        !String(messageText).startsWith('/') &&
        (await this.isWfCcAllowed(message, chatId))
      ) {
        const chatKey = String(chatId);
        const suppressUntil = this.claudeCodeSuppressOutUntil.get(chatKey) || 0;
        const busy =
          this.claudeCodeBusy || this.claudeCodeBusyChats.has(chatKey);
        if (message.out && (busy || Date.now() < suppressUntil)) {
          // echo từ sendReply / đang xử lý — không gọi Claude lại
        } else {
          this.processedMessages.set(messageKey, currentTime);
          await this.handleClaudeCodePilotMessage(message, messageText);
          return;
        }
      }

      // Skip tin outgoing (trừ giao dịch ở trên)
      if (message.out) {
        return;
      }

      // AI auto-reply theo chat (mặc định TẮT — /ai on)
      if (groupSettings.aiEnabled === true && messageText.trim()) {
        this.processedMessages.set(messageKey, currentTime);
        await this.handleAiChatMessage(message, messageText, groupSettings);
      }

    } finally {
      // Remove from processing set
      this.processingMessages.delete(messageKey);
    }

    // Cleanup old processed messages (giữ 1000 messages gần nhất)
    if (this.processedMessages.size > 1000) {
      const oldEntries = Array.from(this.processedMessages.entries()).slice(0, 500);
      oldEntries.forEach(([key]) => this.processedMessages.delete(key));
    }
  }

  // Xử lý message reactions
  async handleMessageReaction(event) {
    try {
      // 🐛 DEBUG: Log raw reaction event
      Utils.log(`🔍 [DEBUG] Phát hiện reaction event:`, JSON.stringify(event, null, 2));
      
      // Parse UpdateMessageReactions event structure
      let chatId;
      if (event.peer && event.peer.channelId) {
        // For channels/supergroups
        chatId = `-100${event.peer.channelId}`;
      } else if (event.peer && event.peer.chatId) {
        // For regular groups  
        chatId = `-${event.peer.chatId}`;
      } else if (event.peer && event.peer.userId) {
        // For private chats
        chatId = event.peer.userId;
      } else {
        Utils.log(`❌ Không thể parse chatId từ peer: ${JSON.stringify(event.peer)}`);
        return;
      }

      const messageId = event.msgId;
      const reactions = event.reactions;
      
      // 🐛 DEBUG: Log parsed info
      Utils.log(`🔍 [DEBUG] Parsed - ChatId: ${chatId}, MessageId: ${messageId}`);
      Utils.log(`🔍 [DEBUG] Reactions:`, JSON.stringify(reactions, null, 2));
      
      if (!reactions || !reactions.recentReactions) {
        Utils.log(`🔍 [DEBUG] Không có reactions hoặc recentReactions`);
        return;
      }

      // Lấy user ID của người react
      const latestReaction = reactions.recentReactions[0];
      if (!latestReaction) {
        Utils.log(`❌ Không tìm thấy latestReaction từ reactions`);
        return;
      }

      // 🐛 DEBUG: Log reaction details
      Utils.log(`🔍 [DEBUG] Latest reaction:`, JSON.stringify(latestReaction, null, 2));

      // Parse userId from reaction structure
      let reactorUserId;
      if (latestReaction.userId) {
        reactorUserId = latestReaction.userId.toString();
        Utils.log(`🔍 [DEBUG] User ID from userId: ${reactorUserId}`);
      } else if (latestReaction.peerId && latestReaction.peerId.userId) {
        reactorUserId = latestReaction.peerId.userId.toString();
        Utils.log(`🔍 [DEBUG] User ID from peerId.userId: ${reactorUserId}`);
      } else if (latestReaction.peer_id && latestReaction.peer_id.user_id) {
        reactorUserId = latestReaction.peer_id.user_id.toString();
        Utils.log(`🔍 [DEBUG] User ID from peer_id.user_id: ${reactorUserId}`);
      } else {
        Utils.log(`❌ Không thể parse userId từ reaction:`, JSON.stringify(latestReaction));
        return;
      }
      
      // 🐛 DEBUG: Log emoji detection
      let reactionEmoji = '';
      if (latestReaction.reaction) {
        if (latestReaction.reaction._ === 'ReactionEmoji') {
          reactionEmoji = latestReaction.reaction.emoticon;
        } else if (latestReaction.reaction.className === 'ReactionEmoji') {
          reactionEmoji = latestReaction.reaction.emoticon;
        }
        Utils.log(`🔍 [DEBUG] Detected emoji: ${reactionEmoji}, reaction type: ${latestReaction.reaction._ || latestReaction.reaction.className}`);
      }
      
      // 🐛 DEBUG: Admin check
      const isAdmin = this.isOwnerOrAdmin(reactorUserId);
      const adminList = Utils.getAdminList(this.settings);
      Utils.log(`🔍 [DEBUG] User ${reactorUserId} admin check: ${isAdmin}`);
      Utils.log(`🔍 [DEBUG] Current admin list: [${adminList.join(', ')}]`);
      
      // Kiểm tra quyền admin
      if (!isAdmin) {
        Utils.log(`🚫 User ${reactorUserId} không phải admin - bỏ qua reaction`);
        return;
      }

      Utils.log(`👑 Admin ${reactorUserId} đã react - tiếp tục xử lý`);

      const currentTime = Date.now();

      // Tạo unique key để track reaction
      const reactionKey = `reaction_${chatId}_${messageId}`;
      
      // Skip nếu đã xử lý reaction này rồi (trong 10 giây qua)
      if (this.processedMessages.has(reactionKey)) {
        const processedTime = this.processedMessages.get(reactionKey);
        if (currentTime - processedTime < 10000) { // 10 seconds
          return;
        }
      }

      // Mark reaction as processed
      this.processedMessages.set(reactionKey, currentTime);

      Utils.log(`👍 Nhận reaction từ admin: ${chatId}_${messageId}`);
      
      // Lấy tin nhắn gốc để forward
      const originalMessage = await this.client.getMessages(chatId, { ids: [messageId] });
      if (!originalMessage || originalMessage.length === 0) {
        Utils.log(`❌ Không tìm thấy tin nhắn gốc: ${messageId}`);
        return;
      }

      const targetMessage = originalMessage[0];
      await this.checkAutoForwardReaction(event, targetMessage, reactorUserId);

    } catch (error) {
      Utils.log(`❌ Lỗi xử lý reaction: ${error.message}`);
    }
  }

  // Xử lý alternative reaction events (fallback cho regular groups)
  async handleAlternativeReaction(event) {
    try {
      Utils.log(`🔍 [ALTERNATIVE] Processing alternative reaction event`);
      Utils.log(`🔍 [ALTERNATIVE] Original event:`, JSON.stringify(event, null, 2));
      
      // Tìm peer từ nhiều nguồn khác nhau
      let peer = null;
      
      if (event.peer) {
        peer = event.peer;
      } else if (event.message && event.message.peer) {
        peer = event.message.peer;
      } else if (event.message && event.message.peerId) {
        peer = event.message.peerId;
      } else if (event.message && event.message.chatId) {
        // Tạo peer từ chatId
        const chatId = event.message.chatId;
        if (chatId.toString().startsWith('-100')) {
          // Supergroup/channel
          const channelId = chatId.toString().substring(4);
          peer = { channelId: channelId, className: 'PeerChannel' };
        } else if (chatId.toString().startsWith('-')) {
          // Regular group
          const groupId = chatId.toString().substring(1);
          peer = { chatId: groupId, className: 'PeerChat' };
        } else {
          // Private chat
          peer = { userId: chatId, className: 'PeerUser' };
        }
      }
      
      Utils.log(`🔍 [ALTERNATIVE] Detected peer:`, JSON.stringify(peer, null, 2));
      
      // Tạo fake reaction event từ alternative source
      const fakeReactionEvent = {
        peer: peer,
        msgId: event.message ? event.message.id : event.msgId,
        reactions: event.message ? event.message.reactions : event.reactions,
        className: 'UpdateMessageReactions'
      };
      
      Utils.log(`🔍 [ALTERNATIVE] Created fake reaction event:`, JSON.stringify(fakeReactionEvent, null, 2));
      
      // Sử dụng hàm xử lý reaction chính
      await this.handleMessageReaction(fakeReactionEvent);
      
    } catch (error) {
      Utils.log(`❌ Lỗi xử lý alternative reaction: ${error.message}`);
    }
  }

  // Xử lý tin nhắn giao dịch
  async handleTransactionMessage(message, messageText) {
    try {
      const messageKey = `${message.chatId}_${message.id}`;
      
      Utils.log(`🔥 Bắt đầu xử lý giao dịch: ${messageKey}`);
      
      const amount = Utils.formatAmount(messageText);
      const accountInfo = Utils.extractAccountInfo(messageText);
      
      // Check if message is from self
      const fromSelf = message.out ? " (từ chính mình)" : "";
      
      Utils.log(`💰 Phát hiện giao dịch${fromSelf}: +${amount}đ từ ${accountInfo.bank} - ${accountInfo.account}`);
      
      // Double-check để tránh reply duplicate
      const replyKey = `reply_${messageKey}`;
      if (this.processedMessages.has(replyKey)) {
        Utils.log(`🚫 Đã reply message này rồi: ${messageKey}`);
        return;
      }
      
      // Mark reply as processed
      this.processedMessages.set(replyKey, Date.now());
      
      // Reply với số "1"
      await this.client.sendMessage(message.chatId, {
        message: this.settings.replyMessage,
        replyTo: message.id
      });

      Utils.log(`✅ Đã reply tin nhắn giao dịch với: "${this.settings.replyMessage}" cho ${messageKey}`);

    } catch (error) {
      Utils.log(`❌ Lỗi khi reply tin nhắn giao dịch: ${error.message}`);
    }
  }

  // Xử lý commands
  async handleCommand(messageText, chatId, messageId, originalMessage = null) {
    const commandData = Utils.parseCommand(messageText);
    if (!commandData) return;

    const { command, args } = commandData;

    switch (command) {
      case '/1':
        await this.handleReplyCommand(args, chatId, messageId);
        break;
      
      case '/status':
        await this.handleStatusCommand(chatId, messageId);
        break;
      
      case '/help2':
        if (!this.isOwnerOrAdmin(originalMessage)) {
          await this.sendReply(
            chatId,
            messageId,
            '❌ Chỉ admin mới có thể sử dụng lệnh này'
          );
          return;
        }
        await this.handleHelp2Command(chatId, messageId);
        break;

      // /help 2 (có khoảng trắng) — tương đương /help2
      case '/help':
        if (args[0] === '2' || (args.length === 1 && String(args[0]).trim() === '2')) {
          if (!this.isOwnerOrAdmin(originalMessage)) {
            await this.sendReply(
              chatId,
              messageId,
              '❌ Chỉ admin mới có thể sử dụng lệnh này'
            );
            return;
          }
          await this.handleHelp2Command(chatId, messageId);
        }
        break;

      case '/id':
        await this.handleIdCommand(chatId, messageId, originalMessage);
        break;
      
      case '/pic2':
        if (!this.isOwnerOrAdmin(originalMessage.senderId?.toString())) {
          await this.sendReply(chatId, messageId, '');
          return;
        }
        await this.handlePic2Command(args, chatId, messageId);
        break;

      case '/pic3':
        if (!this.isOwnerOrAdmin(originalMessage.senderId?.toString())) {
          await this.sendReply(chatId, messageId, '');
          return;
        }
        await this.handlePicFwdCommand('pic3', args, chatId, messageId);
        break;

      case '/pic4':
        if (!this.isOwnerOrAdmin(originalMessage.senderId?.toString())) {
          await this.sendReply(chatId, messageId, '');
          return;
        }
        await this.handlePicFwdCommand('pic4', args, chatId, messageId);
        break;

      case '/pic5':
        if (!this.isOwnerOrAdmin(originalMessage.senderId?.toString())) {
          await this.sendReply(chatId, messageId, '');
          return;
        }
        await this.handlePicFwdCommand('pic5', args, chatId, messageId);
        break;

      case '/pin':
        if (!this.isOwnerOrAdmin(originalMessage.senderId?.toString())) {
          await this.sendReply(chatId, messageId, '');
          return;
        }
        await this.handlePicFwdPinCommand(args, chatId, messageId);
        break;
      
      case '/trigger':
        if (!this.isOwnerOrAdmin(originalMessage.senderId?.toString())) {
          await this.sendReply(chatId, messageId, '');
          return;
        }
        await this.handleTriggerCommand(args, chatId, messageId);
        break;

      case '/policy':
        if (!this.isOwnerOrAdmin(originalMessage.senderId?.toString())) {
          await this.sendReply(chatId, messageId, '❌ Chỉ admin mới có thể sử dụng lệnh này');
          return;
        }
        await this.handlePolicyCommand(args, chatId, messageId);
        break;

      case '/setforward':
        if (!this.isOwnerOrAdmin(originalMessage.senderId?.toString())) {
          await this.sendReply(chatId, messageId, '');
          return;
        }
        await this.handleSetForwardCommand(args, chatId, messageId, originalMessage);
        break;
      
      case '/removeforward':
        if (!this.isOwnerOrAdmin(originalMessage.senderId?.toString())) {
          await this.sendReply(chatId, messageId, '');
          return;
        }
        await this.handleRemoveForwardCommand(args, chatId, messageId);
        break;
      
              case '/listforward':
        if (!this.isOwnerOrAdmin(originalMessage.senderId?.toString())) {
          await this.sendReply(chatId, messageId, '');
          return;
        }
          await this.handleListForwardCommand(chatId, messageId);
          break;
      
      case '/setforward2':
        if (!this.isOwnerOrAdmin(originalMessage.senderId?.toString())) {
          await this.sendReply(chatId, messageId, '');
          return;
        }
        await this.handleSetForward2Command(args, chatId, messageId, originalMessage);
        break;
      
      case '/removeforward2':
        if (!this.isOwnerOrAdmin(originalMessage.senderId?.toString())) {
          await this.sendReply(chatId, messageId, '');
          return;
        }
        await this.handleRemoveForward2Command(args, chatId, messageId);
        break;
      
      case '/listforward2':
        if (!this.isOwnerOrAdmin(originalMessage.senderId?.toString())) {
          await this.sendReply(chatId, messageId, '');
          return;
        }
        await this.handleListForward2Command(chatId, messageId);
        break;
        case '/groups':
        if (!this.isOwnerOrAdmin(originalMessage.senderId?.toString())) {
          await this.sendReply(chatId, messageId, '');
          return;
        }
          await this.handleGroupsCommand(chatId, messageId);
          break;
        case '/admin':
          await this.handleAdminCommand(args, chatId, messageId, originalMessage);
          break;
        case '/adlist':
          if (!this.isOwnerOrAdmin(originalMessage.senderId?.toString())) {
            await this.sendReply(chatId, messageId, '');
            return;
          }
          await this.handleAdminListCommand(chatId, messageId);
          break;
        case '/adremove':
          if (!this.isOwnerOrAdmin(originalMessage.senderId?.toString())) {
            await this.sendReply(chatId, messageId, '');
            return;
          }
          await this.handleAdminRemoveCommand(args, chatId, messageId);
          break;

      case '/copyall':
        if (!this.isOwnerOrAdmin(originalMessage.senderId?.toString())) {
          await this.sendReply(chatId, messageId, '');
          return;
        }
        await this.handleCopyAllCommand(args, chatId, messageId, originalMessage);
        break;

      case '/newcopy':
        if (!this.isOwnerOrAdmin(originalMessage.senderId?.toString())) {
          await this.sendReply(chatId, messageId, '');
          return;
        }
        await this.handleNewCopyCommand(args, chatId, messageId, originalMessage);
        break;

      case '/copylink':
      case '/dl':
        if (!this.isOwnerOrAdmin(originalMessage)) {
          await this.sendReply(
            chatId,
            messageId,
            '❌ Chỉ admin mới có thể sử dụng lệnh này'
          );
          return;
        }
        await this.handleCopyLinkCommand(args, chatId, messageId, originalMessage);
        break;

      case '/bdl':
        if (!this.isOwnerOrAdmin(originalMessage)) {
          await this.sendReply(
            chatId,
            messageId,
            '❌ Chỉ admin mới có thể sử dụng lệnh này'
          );
          return;
        }
        await this.handleBatchDlCommand(args, chatId, messageId, originalMessage);
        break;

      case '/dls':
        if (!this.isOwnerOrAdmin(originalMessage)) {
          await this.sendReply(
            chatId,
            messageId,
            '❌ Chỉ admin mới có thể sử dụng lệnh này'
          );
          return;
        }
        await this.handleDownloadStoryCommand(args, chatId, messageId, originalMessage);
        break;

      case '/bdls':
        if (!this.isOwnerOrAdmin(originalMessage)) {
          await this.sendReply(
            chatId,
            messageId,
            '❌ Chỉ admin mới có thể sử dụng lệnh này'
          );
          return;
        }
        await this.handleBatchDownloadStoryCommand(
          args,
          chatId,
          messageId,
          originalMessage
        );
        break;

      case '/huilv':
        if (!this.isOwnerOrAdmin(originalMessage)) {
          await this.sendReply(
            chatId,
            messageId,
            '❌ Chỉ admin mới có thể sử dụng lệnh này'
          );
          return;
        }
        await this.handleHuilvCommand(args, chatId, messageId);
        break;

      case '/okx':
        await this.handleOkxCommand(chatId, messageId);
        break;

      case '/binan':
        await this.handleBinanCommand(chatId, messageId);
        break;

      case '/bybit':
        if (!this.isOwnerOrAdmin(originalMessage)) {
          await this.sendReply(
            chatId,
            messageId,
            '❌ Chỉ admin mới có thể sử dụng lệnh này'
          );
          return;
        }
        await this.handleBybitCommand(chatId, messageId);
        break;

      case '/cal':
        if (!this.isOwnerOrAdmin(originalMessage)) {
          await this.sendReply(
            chatId,
            messageId,
            '❌ Chỉ admin mới có thể sử dụng lệnh này'
          );
          return;
        }
        await this.handleCalCommand(args, chatId, messageId);
        break;

      // Một số client/ghi nhớ lệnh dính chữ: /calon ≈ /cal on
      case '/calon':
        if (!this.isOwnerOrAdmin(originalMessage)) {
          await this.sendReply(
            chatId,
            messageId,
            '❌ Chỉ admin mới có thể sử dụng lệnh này'
          );
          return;
        }
        await this.handleCalCommand(['on'], chatId, messageId);
        break;

      case '/calonp':
        if (!this.isOwnerOrAdmin(originalMessage)) {
          await this.sendReply(
            chatId,
            messageId,
            '❌ Chỉ admin mới có thể sử dụng lệnh này'
          );
          return;
        }
        await this.handleCalCommand(['onp'], chatId, messageId);
        break;

      case '/caloff':
        if (!this.isOwnerOrAdmin(originalMessage)) {
          await this.sendReply(
            chatId,
            messageId,
            '❌ Chỉ admin mới có thể sử dụng lệnh này'
          );
          return;
        }
        await this.handleCalCommand(['off'], chatId, messageId);
        break;

      case '/z':
        if (!this.isOwnerOrAdmin(originalMessage)) {
          await this.sendReply(
            chatId,
            messageId,
            '❌ Chỉ admin mới có thể sử dụng lệnh này'
          );
          return;
        }
        await this.handleZCommand(chatId, messageId, originalMessage);
        break;
      case '/ai':
        if (!this.isOwnerOrAdmin(originalMessage)) {
          await this.sendReply(
            chatId,
            messageId,
            '❌ Chỉ admin mới có thể sử dụng lệnh này'
          );
          return;
        }
        await this.handleAiCommand(args, chatId, messageId);
        break;

      case '/aion':
        if (!this.isOwnerOrAdmin(originalMessage)) {
          await this.sendReply(
            chatId,
            messageId,
            '❌ Chỉ admin mới có thể sử dụng lệnh này'
          );
          return;
        }
        await this.handleAiCommand(['on'], chatId, messageId);
        break;

      case '/aioff':
        if (!this.isOwnerOrAdmin(originalMessage)) {
          await this.sendReply(
            chatId,
            messageId,
            '❌ Chỉ admin mới có thể sử dụng lệnh này'
          );
          return;
        }
        await this.handleAiCommand(['off'], chatId, messageId);
        break;

      case '/cc':
      case '/claude':
      case '/claudecode':
        if (await this.denyIfNotWfCcAllowed(originalMessage, chatId, messageId, 'Claude Code pilot')) {
          return;
        }
        await this.handleClaudeCodeCommand(args, chatId, messageId);
        break;

      case '/wfbot':
      case '/wf1bot':
        if (await this.denyIfNotWfCcAllowed(originalMessage, chatId, messageId, 'WF1')) {
          return;
        }
        await this.wf1.handleWfBotCommand(args, chatId, messageId);
        break;

      case '/wf2bot':
        if (await this.denyIfNotWfCcAllowed(originalMessage, chatId, messageId, 'WF2')) {
          return;
        }
        await this.wf2.handleWfBotCommand(args, chatId, messageId);
        break;

      case '/wf1':
        if (await this.denyIfNotWfCcAllowed(originalMessage, chatId, messageId, 'WF1')) {
          return;
        }
        // /wf1 + list Cộng/Trừ + SĐT → pha B WF4 (logic WF1 + /bdsd trên bot B)
        if (isWf1AnnotatedRepairMessage(messageText)) {
          if (await this.denyIfNotWfCcAllowed(originalMessage, chatId, messageId, 'WF4')) {
            return;
          }
          await this.wf4.handlePhabCommand(messageText, chatId, messageId);
          break;
        }
        await this.wf1.handleWfCommand(args, chatId, messageId, messageText);
        break;

      case '/wf2':
        if (await this.denyIfNotWfCcAllowed(originalMessage, chatId, messageId, 'WF2')) {
          return;
        }
        await this.wf2.handleWfCommand(args, chatId, messageId, messageText);
        break;

      case '/wf3bot':
        if (await this.denyIfNotWfCcAllowed(originalMessage, chatId, messageId, 'WF3')) {
          return;
        }
        await this.wf3.handleWfBotCommand(args, chatId, messageId);
        break;

      case '/wf3':
        if (await this.denyIfNotWfCcAllowed(originalMessage, chatId, messageId, 'WF3')) {
          return;
        }
        await this.wf3.handleWfCommand(args, chatId, messageId);
        break;

      case '/wf4bot':
        if (await this.denyIfNotWfCcAllowed(originalMessage, chatId, messageId, 'WF4')) {
          return;
        }
        await this.wf4.handleWfBotCommand(args, chatId, messageId);
        break;

      case '/wf4':
        if (await this.denyIfNotWfCcAllowed(originalMessage, chatId, messageId, 'WF4')) {
          return;
        }
        await this.wf4.handleWfCommand(args, chatId, messageId, messageText);
        break;

      case '/phab':
        if (await this.denyIfNotWfCcAllowed(originalMessage, chatId, messageId, 'WF4')) {
          return;
        }
        await this.wf4.handlePhabCommand(messageText, chatId, messageId);
        break;
    }
  }

  /** Phần chữ sau /z hoặc /z@bot — giữ nguyên khoảng trắng trong caption */
  extractZCaption(messageText) {
    const raw = String(messageText || '').trim();
    const match = raw.match(/^\/z(?:@\S+)?\s*([\s\S]*)$/i);
    return match ? match[1].trim() : '';
  }

  resolveZMediaPath(filePath) {
    const path = require('path');
    if (!filePath) return '';
    return path.isAbsolute(filePath) ? filePath : path.join(__dirname, filePath);
  }

  async writeDownloadedZMedia(data, dest) {
    const fs = require('fs');
    const path = require('path');
    const fsp = fs.promises;
    if (Buffer.isBuffer(data) || data instanceof Uint8Array) {
      await fsp.writeFile(dest, Buffer.from(data));
      return;
    }
    if (typeof data === 'string' && data) {
      if (path.resolve(data) !== path.resolve(dest)) {
        await fsp.copyFile(data, dest);
      }
      return;
    }
    if (data && typeof data === 'object') {
      const buf = data.buffer || data.bytes;
      if (Buffer.isBuffer(buf) || buf instanceof Uint8Array) {
        await fsp.writeFile(dest, Buffer.from(buf));
        return;
      }
      if (typeof data.path === 'string' && fs.existsSync(data.path)) {
        if (path.resolve(data.path) !== path.resolve(dest)) {
          await fsp.copyFile(data.path, dest);
        }
        return;
      }
    }
    throw new Error('downloadMedia trả về dữ liệu không ghi được');
  }

  /**
   * /z — một slot toàn bot.
   * Tin có ảnh/video, hoặc reply ảnh/video: lưu (ghi đè).
   * Đúng /z không media: gửi lại rồi xóa tin lệnh.
   */
  async handleZCommand(chatId, messageId, originalMessage) {
    const Z_CAPTION_MAX = 1024;
    try {
      const messageText = originalMessage?.message || originalMessage?.text || '';
      const caption = this.extractZCaption(messageText);
      const isBare = /^\/z(?:@\S+)?$/i.test(String(messageText || '').trim());

      const ownKind = Utils.getZMediaKind(originalMessage);
      if (originalMessage && originalMessage.media) {
        if (!ownKind) {
          await this.sendReply(chatId, messageId, '❗ Chỉ lưu được ảnh hoặc video');
          return;
        }
        if (caption.length > Z_CAPTION_MAX) {
          await this.sendReply(chatId, messageId, '❗ Caption tối đa 1024 ký tự');
          return;
        }
        await this.saveZMedia(originalMessage, ownKind, caption, chatId, messageId, originalMessage);
        return;
      }

      const replyToMsgId = originalMessage?.replyTo?.replyToMsgId;
      if (replyToMsgId) {
        const messages = await this.client.getMessages(chatId, { ids: [replyToMsgId] });
        const replied = messages && messages.length > 0 ? messages[0] : null;
        const replyKind = Utils.getZMediaKind(replied);
        if (replyKind) {
          if (caption.length > Z_CAPTION_MAX) {
            await this.sendReply(chatId, messageId, '❗ Caption tối đa 1024 ký tự');
            return;
          }
          await this.saveZMedia(replied, replyKind, caption, chatId, messageId, originalMessage);
          return;
        }
        if (replied && replied.media) {
          await this.sendReply(chatId, messageId, '❗ Tin được reply không phải ảnh hoặc video');
          return;
        }
      }

      if (isBare) {
        await this.recallZMedia(chatId, messageId);
        return;
      }

      await this.sendReply(
        chatId,
        messageId,
        '❗ Gửi ảnh/video với caption bắt đầu bằng /z, hoặc reply ảnh/video bằng /z <caption>. Gõ /z để gửi lại.'
      );
    } catch (error) {
      Utils.log(`❌ Lỗi /z: ${error.message}`);
      await this.sendReply(chatId, messageId, '❌ Có lỗi khi xử lý /z');
    }
  }

  async saveZMedia(sourceMessage, kind, caption, chatId, messageId, commandMessage) {
    const fs = require('fs');
    const path = require('path');
    const fsp = fs.promises;
    const dir = path.join(__dirname, 'z-media');
    await fsp.mkdir(dir, { recursive: true });

    const ext = Utils.zMediaFileExtension(sourceMessage, kind);
    const relPath = `z-media/saved.${ext}`;
    const dest = path.join(dir, `saved.${ext}`);

    const data = await this.invokeFloodSafe(
      () => this.client.downloadMedia(sourceMessage, {}),
      'downloadMedia /z'
    );
    if (!data) {
      await this.sendReply(chatId, messageId, '❌ Không tải được ảnh/video');
      return;
    }

    const tmp = path.join(dir, `incoming-${Date.now()}.${ext}`);
    try {
      await this.writeDownloadedZMedia(data, tmp);
      await fsp.copyFile(tmp, dest);
    } finally {
      if (fs.existsSync(tmp) && path.resolve(tmp) !== path.resolve(dest)) {
        await fsp.unlink(tmp).catch(() => {});
      }
    }

    const prevPath = this.settings.zSaved && this.settings.zSaved.filePath;
    if (prevPath) {
      const prevAbs = this.resolveZMediaPath(prevPath);
      if (prevAbs && path.resolve(prevAbs) !== path.resolve(dest)) {
        try {
          if (fs.existsSync(prevAbs)) await fsp.unlink(prevAbs);
        } catch (e) {
          Utils.log(`⚠️ Không xóa được file /z cũ: ${e.message}`);
        }
      }
    }

    this.settings.zSaved = {
      filePath: relPath,
      kind,
      caption: caption || '',
      savedAt: new Date().toISOString(),
      savedBy: Utils.getMessageSenderUserId(commandMessage),
    };
    Utils.saveSettings(this.settings);

    const label = kind === 'video' ? 'video' : 'ảnh';
    Utils.log(`💾 /z đã lưu ${label} → ${relPath}`);
    await this.sendReply(
      chatId,
      messageId,
      `✅ Đã lưu ${label}. Gõ /z (không kèm media) để gửi lại.`
    );
  }

  async recallZMedia(chatId, messageId) {
    const fs = require('fs');
    const saved = this.settings.zSaved;
    if (!saved || !saved.filePath) {
      await this.sendReply(chatId, messageId, '❗ Chưa lưu ảnh hoặc video. Gửi media kèm /z hoặc reply /z <caption>.');
      return;
    }
    const abs = this.resolveZMediaPath(saved.filePath);
    if (!abs || !fs.existsSync(abs)) {
      await this.sendReply(chatId, messageId, '❗ File đã lưu không còn. Hãy lưu lại ảnh hoặc video.');
      return;
    }

    try {
      await this.invokeFloodSafe(
        () =>
          this.client.sendFile(chatId, {
            file: abs,
            caption: saved.caption || '',
            forceDocument: false,
            supportsStreaming: saved.kind === 'video',
          }),
        'sendFile /z'
      );
    } catch (error) {
      Utils.log(`❌ /z gửi lại thất bại: ${error.message}`);
      await this.sendReply(chatId, messageId, '❌ Không gửi lại được ảnh/video đã lưu');
      return;
    }

    try {
      await this.client.deleteMessages(chatId, [messageId], { revoke: true });
      Utils.log('🗑️ Đã xóa tin /z sau khi gửi lại');
    } catch (error) {
      Utils.log(`⚠️ Đã gửi /z nhưng không xóa được tin lệnh: ${error.message}`);
    }
  }

  // Xử lý command /1 on/off (theo từng group)
  async handleReplyCommand(args, chatId, messageId) {
    const groupId = chatId.toString();
    
    // Initialize groupSettings if not exists
    if (!this.settings.groupSettings) {
      this.settings.groupSettings = {};
    }
    
    const currentGroupSettings = this.settings.groupSettings[groupId] || { replyEnabled: false };

    if (args.length === 0) {
      const status = currentGroupSettings.replyEnabled ? 'BẬT' : 'TẮT';
      await this.sendReply(chatId, messageId, `⚙️ Trạng thái reply cho nhóm này: ${status}\nDùng /1 on để bật, /1 off để tắt`);
      return;
    }

    const action = args[0].toLowerCase();

    if (action === 'on') {
      this.settings.groupSettings[groupId] = { ...currentGroupSettings, replyEnabled: true };
      Utils.saveSettings(this.settings);
      Utils.log(`🟢 Chức năng reply đã BẬT cho group ${groupId}`);
      await this.sendReply(
        chatId,
        messageId,
        '✅ Đã BẬT reply giao dịch cho nhóm này\n➕ Chỉ reply `1` cho giao dịch **cộng (+)**\n➖ Giao dịch **trừ (−)** không reply'
      );
    } else if (action === 'off') {
      this.settings.groupSettings[groupId] = { ...currentGroupSettings, replyEnabled: false };
      Utils.saveSettings(this.settings);
      Utils.log(`🔴 Chức năng reply đã TẮT cho group ${groupId}`);
      await this.sendReply(chatId, messageId, '❌ Đã TẮT chức năng reply giao dịch cho nhóm này');
    } else {
      await this.sendReply(chatId, messageId, '❗ Sử dụng: /1 on hoặc /1 off');
    }
  }

  // /cal on|on admin|off — chỉ admin; toàn bot: mọi nhóm/chat khi calEnabled
  async handleCalCommand(args, chatId, messageId) {
    if (typeof this.settings.calEnabled !== 'boolean') {
      this.settings.calEnabled = false;
    }
    if (this.settings.calAdminOnly !== true) {
      this.settings.calAdminOnly = false;
    }
    if (this.settings.calPersonalOnly !== true) {
      this.settings.calPersonalOnly = false;
    }

    if (args.length === 0) {
      const calOn = this.settings.calEnabled ? 'BẬT' : 'TẮT';
      const who =
        this.settings.calEnabled && this.settings.calPersonalOnly
          ? '**chỉ chat cá nhân** với userbot, ai nhắn riêng cũng được tính (nhóm/kênh không tính)'
          : this.settings.calEnabled && this.settings.calAdminOnly
          ? '**chỉ admin** mới gửi biểu thức được tính'
          : this.settings.calEnabled
            ? '**mọi người** gửi biểu thức đều được tính'
            : '—';
      await this.sendReply(
        chatId,
        messageId,
        `⚙️ Máy tính (/cal) **toàn bot**: ${calOn}\n${this.settings.calEnabled ? `Chế độ: ${who}.\n` : ''}${this.settings.calPersonalOnly ? 'Chỉ áp dụng chat cá nhân.' : 'Áp dụng mọi nhóm/kênh/chat.'} Hậu tố: k/n = nghìn, tr/m = triệu, tỷ/ty/b/t = tỷ (vd 1tr50, 5m)\n**Admin:** /cal on | /cal on admin | /cal onp | /cal off`
      );
      return;
    }

    const action = args[0].toLowerCase();
    const sub = args.length >= 2 ? args[1].toLowerCase() : '';
    if (action === 'onp' || (action === 'on' && ['p', 'personal', 'private'].includes(sub))) {
      this.settings.calEnabled = true;
      this.settings.calAdminOnly = false;
      this.settings.calPersonalOnly = true;
      Utils.saveSettings(this.settings);
      Utils.log('🟢 /cal BẬT (toàn bot, chỉ chat cá nhân)');
      await this.sendReply(
        chatId,
        messageId,
        '✅ Đã BẬT máy tính **chỉ trong chat cá nhân** với userbot — ai nhắn riêng cũng tính được (vd: 5tr+10k). Nhóm/kênh không tính. `/cal on` để mọi nơi; `/cal off` để tắt.'
      );
    } else if (action === 'on') {
      const onlyAdmin = args.length >= 2 && sub === 'admin';
      if (args.length >= 2 && !onlyAdmin) {
        await this.sendReply(
          chatId,
          messageId,
          '❗ Sau **on** chỉ hợp lệ: **admin** hoặc **p** (vd: `/cal on admin`, `/cal onp`) — hoặc dùng `/cal on` để mọi người tính được'
        );
        return;
      }
      this.settings.calEnabled = true;
      this.settings.calAdminOnly = onlyAdmin;
      this.settings.calPersonalOnly = false;
      Utils.saveSettings(this.settings);
      if (onlyAdmin) {
        Utils.log('🟢 /cal BẬT (toàn bot, chỉ admin)');
        await this.sendReply(
          chatId,
          messageId,
          '✅ Đã BẬT máy tính **toàn bot** — **chỉ admin** mới gửi biểu thức (vd: 5tr+10k) thì bot trả kết quả. Dùng `/cal on` để cho mọi người tính; `/cal off` để tắt.'
        );
      } else {
        Utils.log('🟢 /cal BẬT (toàn bot, mọi người)');
        await this.sendReply(
          chatId,
          messageId,
          '✅ Đã BẬT máy tính **toàn bot** (mọi nhóm): mọi người gửi biểu thức (vd: 5tr+10k) — bot trả kết quả + quote tin gốc. `/cal on admin` nếu chỉ muốn admin; `/cal off` để tắt.'
        );
      }
    } else if (action === 'off') {
      this.settings.calEnabled = false;
      this.settings.calAdminOnly = false;
      this.settings.calPersonalOnly = false;
      Utils.saveSettings(this.settings);
      Utils.log('🔴 /cal TẮT (toàn bot)');
      await this.sendReply(chatId, messageId, '❌ Đã TẮT máy tính **toàn bot** (mọi nhóm)');
    } else {
      await this.sendReply(
        chatId,
        messageId,
        '❗ Dùng: /cal on | /cal on admin | /cal onp | /cal off (hoặc /cal để xem trạng thái)'
      );
    }
  }

  // Xử lý command /status
  async handleStatusCommand(chatId, messageId) {
    const groupId = chatId.toString();
    const groupSettings = this.settings.groupSettings?.[groupId] || { replyEnabled: false };
    const status = groupSettings.replyEnabled ? '🟢 BẬT' : '🔴 TẮT';
    const calGlobal =
      this.settings.calEnabled !== true
        ? '🔴 TẮT'
        : this.settings.calPersonalOnly === true
          ? '🟢 BẬT (chỉ chat cá nhân)'
          : this.settings.calAdminOnly === true
          ? '🟢 BẬT (chỉ admin tính)'
          : '🟢 BẬT (mọi người tính)';
    const uptime = process.uptime();
    const hours = Math.floor(uptime / 3600);
    const minutes = Math.floor((uptime % 3600) / 60);
    
    const aiChatStatus = groupSettings.aiEnabled === true ? '🟢 BẬT' : '🔴 TẮT';
    const aiSetup = Ai.describeAiSetup(this.settings);
    const aiKeyStatus = aiSetup.configured ? '🟢 có key' : '🔴 chưa key';

    // Đếm số group đã bật reply
    const groupReplyCount = this.settings.groupSettings ?
      Object.values(this.settings.groupSettings).filter((g) => g.replyEnabled).length : 0;
    const groupReplyStatus = groupReplyCount > 0 ? `🟢 ${groupReplyCount} groups` : '🔴 TẮT';
    const aiEnabledCount = this.settings.groupSettings
      ? Object.values(this.settings.groupSettings).filter((g) => g.aiEnabled === true).length
      : 0;
    const aiGlobalStatus =
      aiEnabledCount > 0 ? `🟢 ${aiEnabledCount} chats` : '🔴 TẮT hết';
    // Đếm số pic2 rules (tất cả nhóm)
    const pic2RuleCount = Utils.countPic2Rules(this.settings);
    const pic2Status = pic2RuleCount > 0 ? `🟢 ${pic2RuleCount} rules` : '🔴 TẮT';
    
    // Đếm số forward rules
    const forwardCount = Utils.getActiveForwardRules(this.settings).length;
    const forwardStatus = forwardCount > 0 ? `🟢 ${forwardCount} rules` : '🔴 TẮT';
    
    // Đếm số forward2 rules
    const forward2Count = Utils.getActiveForward2Rules(this.settings).length;
    const forward2Status = forward2Count > 0 ? `🟢 ${forward2Count} rules` : '🔴 TẮT';
    
    // Đếm số admin users
    const adminCount = Utils.getAdminList(this.settings).length;
    const adminStatus = adminCount > 0 ? `🟢 ${adminCount} admins` : '🔴 NONE';

    const wmKeys = this.settings.copyAllWatermark
      ? Object.keys(this.settings.copyAllWatermark).length
      : 0;
    const copyWmStatus = wmKeys > 0 ? `🟢 ${wmKeys} cặp nguồn/đích` : '🔴 chưa dùng';
    
    const statusMessage = `
📊 **Trạng thái UserBot**

🤖 Bot: Đang hoạt động
⚙️ Reply giao dịch (nhóm này): ${status}
🧠 AI chat (nhóm này): ${aiChatStatus}
🧠 AI provider: ${aiSetup.label}/${aiSetup.model} (${aiKeyStatus})
🧠 AI đã bật: ${aiGlobalStatus}
🔢 Máy tính /cal (toàn bot): ${calGlobal}
🌐 Reply giao dịch (tổng): ${groupReplyStatus}
💬 Tin nhắn reply: "${this.settings.replyMessage}"
📸 Pic2 auto reply: ${pic2Status}
🔄 Auto forward: ${forwardStatus}
🌐 Global forward2: ${forward2Status}
📋 Copyall watermark: ${copyWmStatus}
👑 Admin users: ${adminStatus}
👍 Reaction support: 🟢 BẬT (reply + admin reaction modes)
⏱️ Uptime: ${hours}h ${minutes}m

📝 Commands:
/1 on - Bật reply giao dịch cộng (+) bằng "1" (trừ/− không reply)
/1 off - Tắt reply cho nhóm này
/ai on|off - Bật/tắt AI chat cho nhóm này (mặc định tắt) 👑
/ai provider openai|claude|grok - Đổi model provider 👑
/cal on - Bật máy tính toàn bot, mọi người gõ biểu thức (admin) 👑
/cal on admin - Bật máy tính, chỉ admin gõ biểu thức (admin) 👑
/cal onp - Bật máy tính, chỉ trong chat cá nhân với userbot (admin) 👑
/cal off - Tắt máy tính toàn bot (admin) 👑
/status - Xem trạng thái  
/id - Xem ID chat/user
/admin - Admin management 👑
/groups - Danh sách groups 👑
/pic2 - Cấu hình pic2 👑
/pin on|off [id,id] — ghim số ảnh Pic3/Pic4/Pic5 của đúng các nhóm đó 👑
/pic3 - QR ngân hàng VN nhóm A → nhóm B 👑
/pic4 - Bill chuyển khoản VND nhóm A → nhóm B 👑
/pic5 - Tạo VietQR (có số tiền) nhóm A → nhóm B 👑
/trigger - Whitelist mirror 1/2/3 (nhóm B) 👑
/setforward - Thiết lập auto-forward 👑
/setforward2 - Thiết lập global forward 👑
/listforward - Xem forward rules 👑
/listforward2 - Xem global forward rules 👑
/copyall - Copy lịch sử vào nhóm này 👑
/newcopy - Copy tin mới (sau /copyall) 👑
/copylink|/dl - Copy 1 post từ link t.me 👑
/bdl - Batch copy posts theo khoảng link 👑
/dls - Tải 1 story từ link 👑
/bdls - Batch stories theo khoảng link 👑
/okx - Liệt kê giá 10 thương nhân cột Mua OKX mốc 100 triệu
/binan - Liệt kê giá 10 thương nhân cột Mua Binance mốc 100 triệu
/help2 hoặc /help 2 - Hướng dẫn đầy đủ (admin) 👑

👑 = Admin only commands
    `.trim();

    await this.sendReply(chatId, messageId, statusMessage);
  }

  // Xử lý command /help2 (chỉ admin — kiểm tra trong handleCommand)
  async handleHelp2Command(chatId, messageId) {
    const helpMessage = `
🤖 **Bank Transaction UserBot**

**Chức năng chính:**
1. Tự động phát hiện tin nhắn giao dịch ngân hàng và reply bằng số "1"
2. Tự động reply hình ảnh từ user cụ thể trong group cụ thể
3. Chuyển tiếp tự động tin nhắn (text, ảnh, video, file, albums) với emoji/text triggers
4. AI chat theo từng nhóm/DM (Claude/Grok/OpenAI) — **mặc định TẮT**, bật bằng \`/ai on\`
5. Claude Code pilot (iPhone Telegram → Claude Code trên VPS cầm bot) — \`/cc on\` 👑
6. WF1 — sửa TG không giây · WF3 — sửa TG có giây · WF2 — gửi list \`/bdsd\` 👑
5. Control API localhost để Cursor/Claude/Grok điều khiển gửi tin, đọc chat, bật AI

**Commands - AI chat (👑 admin, theo từng chat — mặc định TẮT):**
/ai — Xem trạng thái AI của chat này + provider
/ai on — Bật AI auto-reply cho **chat đang gõ**
/ai off — Tắt AI auto-reply cho chat này
/ai on [chatId] — Bật AI cho chat khác
/ai off [chatId] — Tắt AI cho chat khác
/ai prompt [nội dung] — Đặt system prompt riêng cho chat này
/ai prompt clear — Xóa prompt riêng (dùng prompt global)
/ai clear — Xóa lịch sử hội thoại AI trong RAM của chat này
/ai provider openai|claude|grok — Đổi provider (cần key trong .env)
/ai model [tên-model] — Đổi model runtime
/aion — tương đương /ai on
/aioff — tương đương /ai off
Cần API key: OPENAI_API_KEY / ANTHROPIC_API_KEY / XAI_API_KEY tùy provider.
Control API (ý 2): đặt CONTROL_API_TOKEN → HTTP \`127.0.0.1:3847\` (Bearer token). Agent trên cùng VPS curl để gửi tin / bật AI / đọc lịch sử.

**Commands - Máy tính (/cal, 👑 chỉ admin bật/tắt — toàn bot):**
/cal on - Bật: **mọi nhóm/kênh** — **mọi người** gửi biểu thức; bot trả **chỉ kết quả** (quote tin gốc)
/cal on admin - Bật: chỉ **admin** gửi biểu thức mới được tính
/cal onp - Bật: chỉ trong **chat cá nhân** với userbot (ai nhắn riêng cũng tính được; nhóm/kênh không tính)
/cal off - Tắt máy tính trên toàn bot
/cal - Xem trạng thái /cal
Telegram menu đôi khi gửi \`/cal@TenBot on\` — bot tự bỏ phần \`@...\`.
/calonp — tương đương \`/cal onp\`
/calon — tương đương \`/cal on\` (gõ dính chữ; mọi người tính được)
/caloff — tương đương \`/cal off\`
Hậu tố sau số: \`k\`/\`n\` = nghìn, \`tr\`/\`m\` = triệu, \`tỷ\`/\`ty\`/\`b\`/\`t\` = tỷ. Dính: \`1tr50\`, \`1b30k\`. Ví dụ: \`5tr+10k\`, \`sqrt(16)+2*3\`
Tin định dạng giao dịch ngân hàng không dùng làm biểu thức.

**Commands - Pic2 (auto reply khi gửi ảnh, 👑 admin):**
/pic2 — Hướng dẫn Pic2 (gõ riêng lệnh này)
/pic2 on [groupId] [userId hoặc @username] [nội dung reply] — Thêm rule mới (cùng nhóm có thể nhiều rule, không ghi đè rule cũ)
/pic2 add [groupId] [ruleId|số] [id1,id2,@user] — Thêm id vào rule đã có (cùng nội dung reply, không mất rule cũ)
/pic2 del [groupId] [ruleId|số] [id1,id2,@user] — Bớt id khỏi rule
/pic2 list — Liệt kê tất cả rule (mỗi dòng có # thứ tự và \`ruleId\`)
/pic2 list [groupId] — Chỉ các rule của nhóm đó
/pic2 off [groupId] hoặc /pic2 off all [groupId] — Xóa hết rule của nhóm
/pic2 off [groupId] [ruleId] — Xóa đúng một rule (copy \`ruleId\` từ tin bot trả lời sau \`on\` hoặc từ list)
/pic2 off [groupId] [số] — Xóa theo số # trong list (1, 2, …; nên \`/pic2 list\` lại sau khi đã xóa)

**Ví dụ Pic2:**
/pic2 on -1001234567890 @username Xin chào!
/pic2 on -1001234567890 123456789 Hello world!
/pic2 list
/pic2 list -1001234567890
/pic2 off -1001234567890 a1b2c3d4
/pic2 off -1001234567890 1
/pic2 off all -1001234567890

**Commands - Pic3 (QR ngân hàng VN nhóm A → nhóm B, 👑 admin):**
/pic3 on [nhóm A] [nhóm B] [id1,id2,@user] [caption riêng] — Id được phép gửi ảnh ở nhóm A (cách nhau dấu phẩy, không dấu cách). AI xem ảnh là QR ngân hàng VN mới gửi sang B, caption = caption gốc + caption riêng + số thứ tự (#N, tự reset về 1 lúc 0h giờ Việt Nam). Pic3 cũng nhận tin **text** thông tin chuyển khoản (số TK + ngân hàng + tên chủ TK, giống tin /qr on tạo QR): AI xác nhận thì gửi lại nguyên văn + caption riêng + #N. Nếu ảnh QR quên ghi số tiền: trong 20 giây (env PIC3_LATE_AMOUNT_SECONDS), người gửi edit caption ảnh hoặc nhắn tin kế tiếp có số tiền (vd 500k, 5tr, 1.500.000) thì bot tự sửa caption tin đã gửi ở nhóm B (giữ nguyên #N). Gửi xong bot thả tim ❤ vào tin ở nhóm A
/pic3 add [nhóm A] [ruleId|số] [id1,id2,@user] — Thêm id vào rule đã có (giữ số thứ tự trong ngày)
/pic3 del [nhóm A] [ruleId|số] [id1,id2,@user] — Bớt id khỏi rule
/pic3 list [nhóm A] — Liệt kê rule
/pic3 off [nhóm A] [ruleId|số] hoặc /pic3 off all [nhóm A] — Xóa rule
/pic3 seq [nhóm A] [ruleId|số] [N] — Đặt số #N tiếp theo; tin sau đó là N+1, N+2
Ví dụ: /pic3 on -1001111111111 -1002222222222 123456789,@user Ghi chú thêm

**Commands - Pic4 (bill chuyển khoản VND nhóm A → nhóm B, 👑 admin):**
Giống hệt /pic3 (on, add, del, list, off, seq) nhưng AI xác nhận ảnh là bill chuyển khoản VND mới gửi sang B. Số thứ tự #N tính riêng.
**Liên kết Pic3/Pic5 ↔ Pic4:** nếu pic4 có nhóm ngược với một pic3 hoặc pic5 (A→B, pic4 B→A), khi bill từ B gửi về A bot khớp QR chưa có bill rồi **reply vào QR gốc ở nhóm A**, đồng thời thả OK lên tin QR #N và ảnh bill ở nhóm B. QR gửi sang B cách nhau không quá 5 phút là một lượt. Nếu lượt đã có QR được trả mà vẫn thiếu QR, sau 4 phút kể từ tin mới nhất ở nhóm B bot reply #N vẫn chưa chuyển a vào từng QR còn thiếu. Bật tắt phần nhắc: /pic4 nhac on | /pic4 nhac off (mặc định bật). Dữ liệu QR lưu 72 giờ trong file pic-links.json.
Ví dụ: /pic4 on -1001111111111 -1002222222222 123456789,@user Ghi chú thêm

**Commands - Pic5 (tạo VietQR có số tiền, nhóm A → nhóm B, 👑 admin):**
Giống /pic3 (on, add, del, list, off, seq) nhưng bot **không forward ảnh gốc**: từ ảnh QR hoặc text STK/tên/bank/tiền (kiểu /qr on), bot tạo ảnh VietQR compact2 (có amount trên ảnh nếu có số tiền) rồi gửi sang B + #N. Vẫn ghi pic-links để pic4 khớp bill.
Đổi chế độ rule: \`/pic3 to5 [nhóm A] [ruleId|số|all]\` (pic3→pic5), \`/pic5 to3 [nhóm A] [ruleId|số|all]\` (pic5→pic3) — giữ id, allowed, #N.
\`/pic5 noidung [nội dung]\` — ghi chú addInfo trên VietQR + hiện trên caption (toàn bot).
\`/pic5 noidung [nhóm A] [nội dung]\` — ghi chú theo nhóm A (ưu tiên hơn toàn bot). \`off\` / trống để tắt.
Ví dụ: /pic5 on -1001111111111 -1002222222222 123456789,@user

**Lưu ý Pic2:** chỉ chạy khi user gửi **ảnh** (không tính sticker). Album nhiều ảnh: reply **một lần** vào album. Nhiều rule cùng khớp một user → dùng rule **đầu tiên** trong list (một reply cho một tin ảnh, hoặc một reply cho cả album).
**Pic2 với id userbot (\`self\` hoặc id của chính bot):** reply nội dung X được gửi xong sẽ tự xóa sau 1 giây (dùng làm tín hiệu cho bot khác, vd bot kế toán). Rule cho user khác không bị xóa.
**Pic2 + setforward:** \`/pic2 on [nhóm_đích] self [nội dung]\` — nhận ảnh do chính bot gửi khi /setforward copy sang nhóm đó.

**Commands - /z (lưu 1 ảnh hoặc video, 👑 admin, một mục toàn bot):**
Gửi ảnh hoặc video, caption bắt đầu bằng \`/z\` rồi đến chữ cần giữ — ví dụ caption: \`/z Bán hàng ca đêm\`
Reply một tin ảnh/video bằng \`/z <caption>\` — lưu media của tin đó. Caption có thể để trống.
\`/z\` — gửi lại ảnh/video đã lưu kèm caption, rồi xóa tin \`/z\`.
Chỉ một ảnh hoặc một video (không gom album). File, voice, sticker không được lưu. Lưu mới sẽ ghi đè mục cũ. Caption tối đa 1024 ký tự.

**Commands - Copy hàng loạt (👑 admin, gõ trong nhóm/kênh đích):**
/copyall [thời gian] [id nguồn] — Copy lịch sử từ nhóm/kênh nguồn vào **chat đang gõ lệnh**. Thời gian: \`24h\`, \`7d\`, \`2w\` hoặc ngày \`YYYY-MM-DD\` (UTC 00:00). Một tham số là ID (số), một tham số là mốc thời gian (thứ tự tùy ý).
/newcopy [id nguồn] — Copy các tin **mới hơn** watermark lần copy gần nhất (sau khi đã chạy /copyall ít nhất một lần cho cặp nguồn + đích này).
/copylink hoặc /dl [link t.me] — Copy 1 post (album + caption) từ link vào chat này; lỗi restrict thì re-upload.
/bdl [link_đầu] [link_cuối] — Batch copy posts cùng kênh theo khoảng message id (tối đa env \`BDL_MAX_RANGE\`, mặc định 200).
/dls [link story] — Tải 1 story \`t.me/user/s/id\` vào chat này.
/bdls [story_đầu] [story_cuối] — Batch stories cùng username theo khoảng id.

**Giới hạn & lưu ý:** số tin tối đa mỗi lần quét/gửi cấu hình trong \`config.js\` (\`copyAllMaxCollect\`, \`copyAllMaxCopy\`) hoặc env \`COPYALL_MAX_COLLECT\` / \`COPYALL_MAX_COPY\`; mặc định 5000 / 3000. Có delay chống flood — tăng quá cao dễ FLOOD_WAIT. Một số loại (poll, v.v.) có thể chỉ forward. Album rất lớn có thể không gom đủ. Hết cap thì dùng /newcopy, không chạy lại /copyall cùng mốc.

**Lọc khi copy:** bỏ dòng caption/chữ có dấu hiệu quảng cáo hoặc cờ bạc (tên nhà cái, đăng ký nhận thưởng, link lạ, từ khóa tiếng Trung/emoji spam cờ bạc…). Tin chỉ chữ mà toàn nội dung lọc hết thì không gửi; forward giữ caption gốc nên có thể bỏ qua nếu caption toàn QC/cờ bạc.
/policy on — Bật lọc
/policy off — Tắt lọc. Dòng số tiền có chữ 出款 được giữ nguyên

**Commands - Forward (Chuyển tiếp tự động):**
/setforward [groupA] [groupB] [trigger] - Thiết lập auto-forward
/removeforward [groupA] [groupB] [trigger] - Xóa rule forward
/listforward - Xem danh sách rules forward

**Commands - Forward2 (Chuyển tiếp toàn cầu):**
/setforward2 [groupDích] [trigger] - Thiết lập global forward
/removeforward2 [groupDích] [trigger] - Xóa rule forward2
/listforward2 - Xem danh sách rules forward2

**Cách sử dụng Forward:**
🔹 **Reply method:** Reply tin nhắn + gõ trigger
🔹 **Reaction method:** Admin react emoji trigger vào tin nhắn (👑 chỉ admin!)
🔹 **Mirror 1/2/3:** Sau khi copy ảnh A→B, user đã \`/trigger\` (hoặc userbot nếu \`/trigger ... self\`) reply ảnh ở B bằng \`1\` / \`2\` / \`3\` → bot reply cùng số vào ảnh gốc ở A
/trigger [id_nhóm_B] [userId|self] — Thêm người được mirror 👑
/trigger off [id_nhóm_B] [userId|self] — Xóa
/trigger list [id_nhóm_B] — Xem danh sách

**Khác biệt Forward vs Forward2:**
🔹 **Forward:** Nhóm A → Nhóm B (cụ thể, mọi user)
🔹 **Forward2:** Bất kỳ nhóm → Nhóm đích (toàn cầu, chỉ admin)

**Ví dụ Forward:**
/setforward -1001234567890 -987654321 📋
/setforward -1001234567890 -987654321 🔄
/setforward -1001234567890 -987654321 copy

**Ví dụ Forward2:**
/setforward2 -1001234567890 🌐
/setforward2 -987654321 global
/setforward2 -555666777 📡

**Commands - Tỷ giá P2P (mọi người):**
/okx — Liệt kê giá 10 thương nhân cột Mua OKX mốc 100 triệu, bỏ người đầu
/binan — Liệt kê giá 10 thương nhân cột Mua Binance mốc 100 triệu, bỏ người đầu

**Commands - Tỷ giá và thẻ (👑 admin):**
/huilv set [nhóm khách] [nhóm báo giá] [@người hoặc id] ... — Chỉ gắn hỏi thẻ. Lưu user id, lúc tag lấy username hiện tại
/huilv on [nhóm khách] — Bật giá OKX cho riêng nhóm đó
/huilv pause [nhóm khách] — Tắt giá OKX của riêng nhóm đó. Hỏi thẻ vẫn chạy
/huilv off [nhóm khách] — Gỡ nhóm khách
/huilv list — Xem cấu hình
/bybit — Liệt kê giá 10 thương nhân cột Mua Bybit mốc 100 triệu, bỏ người đầu
Hỏi giá (汇率, 价格, 牌价, 多少, huilv): chỉ nhóm đã /huilv on mới gửi "1" rồi reply 汇率 = hàng 5 cột Mua OKX mốc 100 triệu + 230. Nhóm chưa bật thì bot im.
Hỏi thẻ (卡, 银行卡, 要卡, 换卡, 卡号, ka): gửi "1", nhắn nhóm báo giá và tag. Câu có số tiền thì dòng dưới tin nhóm báo giá là số đó, ví dụ 31.000.000 vnd. Câu chứa từ tín hiệu (bình thường, bt, bth, bank bth, còn, vào, đánh vào, kể cả không dấu) thì reply 可以进. Câu có không, ko, đừng, khóa hoặc đổi thì hỏi thẻ mới. Thẻ mới được tách ngân hàng, số tài khoản, tên, rồi hỏi "thẻ đã test chưa a". Có rồi, test rồi, ok, được, hoặc từ tín hiệu 可以进 (bình thường, bt, bth, bank bth, còn, vào, đánh vào) thì mới gửi caption sang nhóm khách. Chưa, không, nhầm, sai thì xin thẻ khác. Tin thẻ không kèm tỷ giá. Hết 20 phút thì hủy.

**Commands - Admin:**
/admin @username - Thêm admin
/adlist - Xem danh sách admin
/adremove user_id - Xóa admin

**Commands - Khác:**
/ai - AI chat theo chat (👑 /ai on|off|prompt|provider — mặc định tắt; xem mục AI phía trên)
/cc - Claude Code pilot (admin Telegram nhóm này — không dùng admin bot cục bộ)
/wf1bot|/wfbot - Đặt bot WF1 (admin nhóm)
/wf1 - WF1 sửa TG không giây (admin nhóm)
/wf1 + list Cộng/Trừ + /bdsd (có SĐT) - pha B WF4 (logic WF1+/bdsd; không bị WF2/WF4 hearing)
/wf3bot - Đặt bot WF3 (admin nhóm)
/wf3 - WF3 giữ giây (admin nhóm)
/wf2bot - Đặt bot /bdsd WF2 (admin nhóm)
/wf2 - WF2 gửi list /bdsd (admin nhóm)
/wf4bot @A @B - WF4: A nhận /bdsd, B chỉnh GD (admin nhóm)
/wf4 - WF4 list Cộng/Trừ + /bdsd (không song song WF2)
/phab - WF4 chạy lại chỉ pha B (không gửi A)
/cal - Máy tính toàn bot (👑 admin: /cal on | /cal on admin | /cal off; xem mục /cal phía trên)
/status - Xem thông tin chi tiết bot
/id - Xem ID nhóm hiện tại
/id (reply) - Xem ID của user được reply
/groups - Xem danh sách groups bot tham gia (admin only)
/pic2 - Hướng dẫn Pic2 (admin, xem thêm mục Pic2 phía trên)
/z - Lưu hoặc gửi lại 1 ảnh/video (admin, xem mục /z phía trên)
/copyall - Copy lịch sử từ nguồn vào nhóm này (admin)
/newcopy - Copy tin mới sau watermark (admin)
/copylink|/dl - Copy post từ link t.me (admin)
/bdl|/dls|/bdls - Batch posts / story / batch stories (admin)
/help2 hoặc /help 2 - Hiển thị hướng dẫn này (admin)

⚠️ **Lưu ý chung:** 
- Bot chỉ reply tin nhắn có đầy đủ thông tin giao dịch (chế độ /1)
- Auto-forward hỗ trợ albums (nhiều ảnh/video cùng lúc)
- Emoji triggers: 📋🔄⭐🎯💫🚀📤📥💬📸
    `.trim();

    const chunks = Utils.splitTelegramMessageChunks(helpMessage, 4000);
    for (let p = 0; p < chunks.length; p++) {
      try {
        await this.client.sendMessage(chatId, {
          message: chunks[p],
          ...(p === 0 ? { replyTo: messageId } : {}),
        });
      } catch (error) {
        Utils.log(
          `❌ Lỗi gửi /help2 phần ${p + 1}/${chunks.length}: ${error.message}`
        );
        break;
      }
      if (p < chunks.length - 1) {
        await new Promise((r) => setTimeout(r, 400));
      }
    }
  }

  // Xử lý command /pic2
  async handlePic2Command(args, chatId, messageId) {
    if (args.length === 0) {
      const helpText = `
📸 **Pic2** (👑 admin — auto reply khi user gửi **ảnh**)

Mỗi \`/pic2 on\` **thêm** rule mới trong nhóm (không ghi đè). Sau khi thêm, bot gửi \`Rule ID\` — giữ để xóa từng rule.

**Lệnh**
/pic2 on [groupId] [userId hoặc @username hoặc self/me] [nội dung reply]
/pic2 add [groupId] [ruleId|số] [id1,id2,@user]  → thêm id vào rule đã có (cùng reply)
/pic2 del [groupId] [ruleId|số] [id1,id2,@user]  → bớt id khỏi rule
/pic2 list  |  /pic2 list [groupId]
/pic2 off [groupId]  hoặc  /pic2 off all [groupId]  → xóa hết rule nhóm
/pic2 off [groupId] [ruleId]  → xóa một rule
/pic2 off [groupId] [số]  → xóa theo # trong list (1, 2, …)

**Ví dụ**
/pic2 on -1001234567890 @username Hello world!
/pic2 on -1001234567890 123456789 Xin chào!
/pic2 on -1009876543210 self OK ảnh forward — ảnh do /setforward bot gửi sang nhóm này
/pic2 list
/pic2 list -1001234567890
/pic2 off -1001234567890 a1b2c3d4
/pic2 off -1001234567890 1
/pic2 off all -1001234567890

**Ghi chú:** Không tính sticker. Album nhiều ảnh: reply một lần vào album. Nhiều rule cùng user → rule **đầu tiên** trong list được dùng.
**Setforward:** cấu pic2 ở **nhóm đích** (group B), target = \`self\` hoặc \`me\` — bot tự reply sau khi copy ảnh sang.
      `.trim();
      
      await this.sendReply(chatId, messageId, helpText);
      return;
    }

    const action = args[0].toLowerCase();

    switch (action) {
      case 'on':
        await this.handlePic2OnCommand(args.slice(1), chatId, messageId);
        break;
      
      case 'off':
        await this.handlePic2OffCommand(args.slice(1), chatId, messageId);
        break;
      
      case 'list':
        await this.handlePic2ListCommand(args.slice(1), chatId, messageId);
        break;

      case 'add':
      case 'del':
        await this.handlePic2EditIdsCommand(action, args.slice(1), chatId, messageId);
        break;
      
      default:
        await this.sendReply(chatId, messageId, '❗ Gõ /pic2 để xem hướng dẫn, hoặc: /pic2 on | off | list');
    }
  }

  // Xử lý /pic2 on
  async handlePic2OnCommand(args, chatId, messageId) {
    if (args.length < 3) {
      await this.sendReply(chatId, messageId, '❗ Sử dụng: /pic2 on [groupId] [userId/username] [message]');
      return;
    }

    const groupId = args[0];
    const targetUser = args[1];
    const replyMessage = args.slice(2).join(' ');

    try {
      // Validate groupId
      if (!groupId.match(/^-?\d+$/)) {
        await this.sendReply(chatId, messageId, '❌ Group ID không hợp lệ (phải là số)');
        return;
      }

      // Validate targetUser (userId hoặc username)
      let validUser = false;
      if (targetUser.startsWith('@')) {
        // Username format
        validUser = targetUser.length > 1;
      } else if (targetUser.match(/^\d+$/)) {
        validUser = true;
      } else if (['self', 'me', '@me'].includes(targetUser.toLowerCase())) {
        validUser = true;
      }

      if (!validUser) {
        await this.sendReply(chatId, messageId, '❌ User ID/Username không hợp lệ (hoặc dùng `self` / `me` cho chính tài khoản bot)');
        return;
      }

      // Initialize pic2Settings if not exists
      if (!this.settings.pic2Settings) {
        this.settings.pic2Settings = {};
      }
      Utils.normalizePic2Settings(this.settings);
      if (!this.settings.pic2Settings[groupId]) {
        this.settings.pic2Settings[groupId] = [];
      }
      const rules = this.settings.pic2Settings[groupId];
      if (!Array.isArray(rules)) {
        await this.sendReply(chatId, messageId, '❌ Cấu hình pic2 group bị lỗi định dạng');
        return;
      }

      const ruleId = Utils.newPic2RuleId();
      rules.push({
        id: ruleId,
        enabled: true,
        targetUser: targetUser,
        replyMessage: replyMessage
      });

      Utils.saveSettings(this.settings);
      
      const userDisplay = targetUser.startsWith('@') ? targetUser : `ID: ${targetUser}`;
      const successMsg = `✅ Đã thêm rule pic2:\n📋 Group: \`${groupId}\`\n🆔 Rule ID: \`${ruleId}\`\n👤 User: ${userDisplay}\n💬 Message: "${replyMessage}"`;
      
      await this.sendReply(chatId, messageId, successMsg);
      Utils.log(`🟢 Pic2 thêm rule ${ruleId} cho group ${groupId}, user ${targetUser}`);

    } catch (error) {
      Utils.log(`❌ Lỗi khi bật pic2: ${error.message}`);
      await this.sendReply(chatId, messageId, '❌ Có lỗi xảy ra khi cấu hình pic2');
    }
  }

  /** /pic2 add|del [groupId] [ruleId|số] [id1,id2,@user] — rule cũ giữ nguyên, id thêm lưu ở extraTargets */
  async handlePic2EditIdsCommand(action, args, chatId, messageId) {
    const usage = `❗ /pic2 ${action} [groupId] [ruleId|số] [id1,id2,@user]`;
    const [groupId, selector, idsRaw] = args;
    if (!groupId || !/^-?\d+$/.test(groupId) || !selector || !idsRaw) {
      await this.sendReply(chatId, messageId, usage);
      return;
    }
    const ids = Utils.parsePic3Ids(idsRaw);
    if (ids.error) {
      await this.sendReply(chatId, messageId, `❌ ${ids.error}\n${usage}`);
      return;
    }
    Utils.normalizePic2Settings(this.settings);
    const key = Object.keys(this.settings.pic2Settings || {}).find((gid) =>
      Utils.getAlternateGroupIds(groupId).includes(gid)
    );
    const rules = key ? this.settings.pic2Settings[key] : null;
    if (!Array.isArray(rules) || !rules.length) {
      await this.sendReply(chatId, messageId, `❌ Không có rule pic2 cho group \`${groupId}\``);
      return;
    }
    let rule = rules.find((r) => r.id === selector);
    if (!rule && /^\d+$/.test(selector)) rule = rules[parseInt(selector, 10) - 1];
    if (!rule) {
      await this.sendReply(chatId, messageId, `❌ Không thấy rule \`${selector}\` trong group \`${groupId}\``);
      return;
    }

    const current = Utils.getPic2RuleTargets(rule);
    let next;
    let summary;
    if (action === 'add') {
      const have = new Set(current.map((t) => t.toLowerCase()));
      const added = ids.allowed.filter((t) => !have.has(t.toLowerCase()));
      next = [...current, ...added];
      summary = `thêm ${added.length ? added.join(', ') : '(không có id mới)'}`;
    } else {
      const drop = new Set(ids.allowed.map((t) => t.toLowerCase()));
      next = current.filter((t) => !drop.has(t.toLowerCase()));
      if (!next.length) {
        await this.sendReply(
          chatId,
          messageId,
          `❌ Không thể bỏ hết id. Dùng /pic2 off ${groupId} ${rule.id} nếu muốn xoá rule`
        );
        return;
      }
      summary = `bỏ ${current.length - next.length} id`;
    }
    rule.targetUser = next[0];
    if (next.length > 1) rule.extraTargets = next.slice(1);
    else delete rule.extraTargets;
    Utils.saveSettings(this.settings);
    await this.sendReply(
      chatId,
      messageId,
      `✅ Pic2 rule \`${rule.id}\`: ${summary}\nId áp dụng: ${next.join(', ')}\nReply: "${rule.replyMessage}"`
    );
  }

  // Xử lý /pic2 off
  async handlePic2OffCommand(args, chatId, messageId) {
    if (args.length < 1) {
      await this.sendReply(chatId, messageId, '❗ Sử dụng: /pic2 off [groupId] | /pic2 off all [groupId] | /pic2 off [groupId] [ruleId|số]');
      return;
    }

    try {
      if (!this.settings.pic2Settings) {
        this.settings.pic2Settings = {};
      }
      Utils.normalizePic2Settings(this.settings);

      const isAll = args[0].toLowerCase() === 'all';
      let groupId;
      let selector;

      if (isAll) {
        if (args.length < 2) {
          await this.sendReply(chatId, messageId, '❗ Sử dụng: /pic2 off all [groupId]');
          return;
        }
        groupId = args[1];
      } else {
        groupId = args[0];
        selector = args.length >= 2 ? args[1] : null;
      }

      if (!groupId.match(/^-?\d+$/)) {
        await this.sendReply(chatId, messageId, '❌ Group ID không hợp lệ (phải là số)');
        return;
      }

      const rules = this.settings.pic2Settings[groupId];
      const hasRules = Array.isArray(rules) && rules.length > 0;

      if (isAll || selector === null) {
        if (!hasRules) {
          await this.sendReply(chatId, messageId, `❌ Không tìm thấy cấu hình pic2 cho group: \`${groupId}\``);
          return;
        }
        delete this.settings.pic2Settings[groupId];
        Utils.saveSettings(this.settings);
        await this.sendReply(chatId, messageId, `✅ Đã xóa toàn bộ pic2 cho group: \`${groupId}\``);
        Utils.log(`🔴 Pic2 xóa hết cho group ${groupId}`);
        return;
      }

      if (!hasRules) {
        await this.sendReply(chatId, messageId, `❌ Không tìm thấy cấu hình pic2 cho group: \`${groupId}\``);
        return;
      }

      let idx = rules.findIndex((r) => r.id === selector);
      if (idx === -1 && /^\d+$/.test(selector)) {
        const n = parseInt(selector, 10);
        if (n >= 1 && n <= rules.length) {
          idx = n - 1;
        }
      }

      if (idx === -1) {
        await this.sendReply(chatId, messageId, `❌ Không tìm thấy rule \`${selector}\` trong group \`${groupId}\``);
        return;
      }

      rules.splice(idx, 1);
      if (rules.length === 0) {
        delete this.settings.pic2Settings[groupId];
      }
      Utils.saveSettings(this.settings);
      await this.sendReply(chatId, messageId, `✅ Đã xóa rule pic2 trong group: \`${groupId}\``);
      Utils.log(`🔴 Pic2 xóa rule tại index ${idx} cho group ${groupId}`);

    } catch (error) {
      Utils.log(`❌ Lỗi khi tắt pic2: ${error.message}`);
      await this.sendReply(chatId, messageId, '❌ Có lỗi xảy ra khi tắt pic2');
    }
  }

  // Xử lý /pic2 list [groupId]
  async handlePic2ListCommand(listArgs, chatId, messageId) {
    try {
      if (Utils.normalizePic2Settings(this.settings)) {
        Utils.saveSettings(this.settings);
      }

      if (!this.settings.pic2Settings || Object.keys(this.settings.pic2Settings).length === 0) {
        await this.sendReply(chatId, messageId, '📝 Chưa có cấu hình pic2 nào');
        return;
      }

      let entries = Object.entries(this.settings.pic2Settings);
      if (listArgs.length >= 1) {
        const filterGid = listArgs[0];
        if (!filterGid.match(/^-?\d+$/)) {
          await this.sendReply(chatId, messageId, '❌ Group ID không hợp lệ (phải là số)');
          return;
        }
        entries = entries.filter(([g]) => g === filterGid);
        if (entries.length === 0) {
          await this.sendReply(chatId, messageId, `📝 Không có rule pic2 cho group \`${filterGid}\``);
          return;
        }
      }

      const columns = [
        { title: '#', max: 3 },
        { title: 'Rule', max: 8 },
        { title: 'Người dùng', max: 18 },
        { title: 'User / ID', max: 50 },
        { title: 'Reply', max: 22 },
        { title: 'TT', max: 3 },
      ];
      const blocks = [];
      for (const [groupId, rules] of entries) {
        if (!Array.isArray(rules) || rules.length === 0) continue;
        const groupName = await this.getGroupName(groupId);
        const rows = [];
        for (let i = 0; i < rules.length; i++) {
          const rule = rules[i];
          const users = await this.userCells(Utils.getPic2RuleTargets(rule));
          rows.push([i + 1, rule.id || '-', users.names, users.contacts, rule.replyMessage, rule.enabled ? 'BẬT' : 'TẮT']);
        }
        blocks.push(
          ...Utils.buildTableMessages({ title: `📸 Pic2 | Nhóm: ${groupName} (${groupId})`, columns, rows })
        );
      }

      if (!blocks.length) {
        await this.sendReply(chatId, messageId, '📝 Chưa có cấu hình pic2 nào');
        return;
      }

      await this.sendHtmlMessages(chatId, messageId, Utils.packHtmlBlocks(blocks));
    } catch (error) {
      Utils.log(`❌ Lỗi khi xem danh sách pic2: ${error.message}`);
      await this.sendReply(chatId, messageId, '❌ Có lỗi xảy ra khi xem danh sách');
    }
  }

  // Xử lý command /id
  async handleIdCommand(chatId, messageId, originalMessage = null) {
    try {
      // Kiểm tra xem có phải là reply không
      if (originalMessage && originalMessage.replyTo) {
        // Đây là reply vào tin nhắn khác, lấy thông tin user được reply
        await this.handleUserIdCommand(chatId, messageId, originalMessage);
      } else {
        // Không phải reply, hiển thị thông tin chat/nhóm
        await this.handleChatIdCommand(chatId, messageId);
      }
    } catch (error) {
      Utils.log(`❌ Lỗi khi xử lý command /id: ${error.message}`);
      await this.sendReply(chatId, messageId, `❌ Có lỗi xảy ra khi lấy thông tin ID`);
    }
  }

  // Xử lý lệnh /id khi reply vào tin nhắn của user khác
  async handleUserIdCommand(chatId, messageId, originalMessage) {
    try {
      // Lấy tin nhắn được reply
      const replyToMsgId = originalMessage.replyTo.replyToMsgId;
      const messages = await this.client.getMessages(chatId, {
        ids: [replyToMsgId]
      });

      if (messages && messages.length > 0) {
        const repliedMessage = messages[0];
        const sender = repliedMessage.sender;
        
        if (sender) {
          let userInfo = `👤 **Thông tin User**\n\n`;
          userInfo += `🆔 User ID: \`${sender.id.toString()}\`\n`;
          
          // Tên người dùng
          if (sender.firstName) {
            let fullName = sender.firstName;
            if (sender.lastName) {
              fullName += ` ${sender.lastName}`;
            }
            userInfo += `📝 Tên: ${fullName}\n`;
          }
          
          // Username
          if (sender.username) {
            userInfo += `🔗 Username: @${sender.username}\n`;
          }
          
          // Phone (nếu có và public)
          if (sender.phone) {
            userInfo += `📞 Phone: +${sender.phone}\n`;
          }
          
          // Trạng thái
          if (sender.bot) {
            userInfo += `🤖 Bot: Có\n`;
          }
          
          if (sender.verified) {
            userInfo += `✅ Verified: Có\n`;
          }
          
          if (sender.premium) {
            userInfo += `⭐ Premium: Có\n`;
          }

          await this.sendReply(chatId, messageId, userInfo);
        } else {
          await this.sendReply(chatId, messageId, `❌ Không thể lấy thông tin người gửi tin nhắn được reply`);
        }
      } else {
        await this.sendReply(chatId, messageId, `❌ Không tìm thấy tin nhắn được reply`);
      }
    } catch (error) {
      Utils.log(`❌ Lỗi khi lấy thông tin user: ${error.message}`);
      await this.sendReply(chatId, messageId, `❌ Không thể lấy thông tin user được reply`);
    }
  }

  // Xử lý lệnh /id khi không reply (hiển thị thông tin chat)
  async handleChatIdCommand(chatId, messageId) {
    try {
      // Lấy thông tin về chat hiện tại
      const chat = await this.client.getEntity(chatId);
      
      let chatInfo = `🆔 **ID Chat hiện tại**\n\n`;
      chatInfo += `📋 Chat ID: \`${chatId.toString()}\`\n`;
      
      // Thêm thông tin chi tiết về chat nếu có thể
      if (chat.title) {
        chatInfo += `📝 Tên nhóm: ${chat.title}\n`;
      }
      
      if (chat.username) {
        chatInfo += `🔗 Username: @${chat.username}\n`;
      }
      
      // Xác định loại chat
      let chatType = 'Chat cá nhân';
      if (chat.broadcast) {
        chatType = 'Kênh (Channel)';
      } else if (chat.megagroup) {
        chatType = 'Siêu nhóm (Supergroup)';
      } else if (chat.title && !chat.megagroup) {
        chatType = 'Nhóm thường';
      }
      
      chatInfo += `📂 Loại: ${chatType}`;
      
      await this.sendReply(chatId, messageId, chatInfo);
      
    } catch (error) {
      Utils.log(`❌ Lỗi khi lấy thông tin chat: ${error.message}`);
      await this.sendReply(chatId, messageId, `❌ Không thể lấy thông tin chat\n\n📋 Chat ID: \`${chatId.toString()}\``);
    }
  }

  // ================= FORWARD COMMANDS HANDLERS =================

  async handlePolicyCommand(args, chatId, messageId) {
    const action = (args[0] || '').toLowerCase();
    if (action !== 'on' && action !== 'off') {
      const state = Utils.isCopyPolicyFilterEnabled() ? 'BẬT' : 'TẮT';
      await this.sendReply(chatId, messageId, `Lọc QC/cờ bạc khi copy: ${state}\n/policy on — bật\n/policy off — tắt`);
      return;
    }
    const enabled = action === 'on';
    this.settings.copyPolicyEnabled = enabled;
    Utils.setCopyPolicyEnabled(enabled);
    Utils.saveSettings(this.settings);
    await this.sendReply(
      chatId,
      messageId,
      enabled ? '✅ Đã bật lọc QC/cờ bạc khi copy.' : '⏸ Đã tắt lọc QC/cờ bạc khi copy.'
    );
    Utils.log(`🧹 /policy ${action}`);
  }

  // Xử lý command /setforward2 (forward từ bất kỳ nhóm nào đến 1 nhóm cụ thể)
  async handleSetForward2Command(args, chatId, messageId, originalMessage) {
    try {
      if (args.length < 2) {
        const helpText = `❗ **Cú pháp:**
/setforward2 [ID_nhóm_đích] [trigger]

**Chức năng:**
Khi admin reply trigger ở BẤT KỲ nhóm nào có userbot, tin nhắn sẽ được chuyển đến nhóm đích được set.

**Ví dụ Text Trigger:**
/setforward2 -1001234567890 global
/setforward2 -987654321 broadcast

**Ví dụ Emoji Trigger:**
/setforward2 -1001234567890 🌐
/setforward2 -987654321 📡

**Khác biệt với /setforward:**
- /setforward: Nhóm A → Nhóm B (cụ thể)  
- /setforward2: Bất kỳ nhóm → Nhóm đích (toàn cầu)`;
        
        await this.sendReply(chatId, messageId, helpText);
        return;
      }

      const destGroupId = args[0];
      const trigger = args[1].toLowerCase();

      // Validate Group ID
      if (!Utils.isValidGroupId(destGroupId)) {
        await this.sendReply(chatId, messageId, '❌ ID nhóm đích không hợp lệ (phải bắt đầu bằng -)');
        return;
      }

      // Lấy thông tin người tạo
      const sender = originalMessage?.sender;
      const createdBy = sender?.username ? `@${sender.username}` : 
                      sender?.firstName ? sender.firstName : 
                      'Unknown';

      // Thêm forward2 rule
      const result = Utils.addForward2Rule(this.settings, destGroupId, trigger, createdBy);
      
      if (result.success) {
        Utils.saveSettings(this.settings);
        
        // Lấy tên nhóm để hiển thị
        const destGroupInfo = await this.formatGroupInfo(destGroupId);
        
        const successMsg = `✅ **Đã thiết lập Forward2 (Global):**

🌐 **Từ:** Bất kỳ nhóm nào có userbot
📥 **Đến nhóm:** ${destGroupInfo}
🔤 **Trigger:** ${Utils.hasEmoji(trigger) ? trigger : `\`${trigger}\``}
👤 **Tạo bởi:** ${createdBy}

**Cách sử dụng:**
Admin reply vào tin nhắn bất kỳ và nhập ${Utils.hasEmoji(trigger) ? `emoji ${trigger}` : `"${trigger}"`} ở bất kỳ nhóm nào có userbot`;

        await this.sendReply(chatId, messageId, successMsg);
        Utils.log(`🟢 Forward2 rule added: ANY_GROUP -> ${destGroupId} (trigger: ${trigger})`);
      } else {
        await this.sendReply(chatId, messageId, `❌ ${result.message}`);
      }

    } catch (error) {
      Utils.log(`❌ Lỗi khi xử lý /setforward2: ${error.message}`);
      await this.sendReply(chatId, messageId, '❌ Có lỗi xảy ra khi thiết lập forward2 rule');
    }
  }

  // Xử lý command /removeforward2
  async handleRemoveForward2Command(args, chatId, messageId) {
    try {
      if (args.length < 2) {
        const helpText = `❗ **Cú pháp:**
/removeforward2 [ID_nhóm_đích] [trigger]

**Ví dụ:**
/removeforward2 -1001234567890 global`;
        
        await this.sendReply(chatId, messageId, helpText);
        return;
      }

      const destGroupId = args[0];
      const trigger = args[1].toLowerCase();

      // Xóa forward2 rule
      const result = Utils.removeForward2Rule(this.settings, destGroupId, trigger);
      
      if (result.success) {
        Utils.saveSettings(this.settings);
        
        const destGroupInfo = await this.formatGroupInfo(destGroupId);
        
        const successMsg = `✅ **Đã xóa Forward2 rule:**

📥 **Nhóm đích:** ${destGroupInfo}
🔤 **Trigger:** ${Utils.hasEmoji(trigger) ? trigger : `\`${trigger}\``}`;

        await this.sendReply(chatId, messageId, successMsg);
        Utils.log(`🔴 Forward2 rule removed: ANY_GROUP -> ${destGroupId} (trigger: ${trigger})`);
      } else {
        await this.sendReply(chatId, messageId, `❌ ${result.message}`);
      }

    } catch (error) {
      Utils.log(`❌ Lỗi khi xử lý /removeforward2: ${error.message}`);
      await this.sendReply(chatId, messageId, '❌ Có lỗi xảy ra khi xóa forward2 rule');
    }
  }

  // Xử lý command /listforward2
  async handleListForward2Command(chatId, messageId) {
    try {
      const activeRules = Utils.getActiveForward2Rules(this.settings);

      if (activeRules.length === 0) {
        await this.sendReply(chatId, messageId, '📝 Chưa có Forward2 rule nào được thiết lập.');
        return;
      }

      const columns = [
        { title: '#', max: 3 },
        { title: 'Đến nhóm', max: 22 },
        { title: 'Trigger', max: 10 },
        { title: 'Tạo bởi', max: 18 },
        { title: 'Ngày tạo', max: 20 },
      ];
      const rows = [];
      for (let index = 0; index < activeRules.length; index++) {
        const rule = activeRules[index];
        const creator = await this.userCells([rule.createdBy]);
        rows.push([
          index + 1,
          await this.groupCell(rule.destGroupId),
          rule.trigger,
          [creator.names[0], creator.contacts[0]],
          Utils.formatDate(rule.createdTime),
        ]);
      }
      const messages = Utils.buildTableMessages({
        title: '🌐 Forward2 rules (từ bất kỳ nhóm nào)',
        columns,
        rows,
      });
      await this.sendHtmlMessages(chatId, messageId, messages);
    } catch (error) {
      Utils.log(`❌ Lỗi khi xử lý /listforward2: ${error.message}`);
      await this.sendReply(chatId, messageId, '❌ Có lỗi xảy ra khi xem danh sách forward2 rules');
    }
  }

  // /trigger — whitelist user được mirror reply 1/2/3 từ nhóm B về A
  async handleTriggerCommand(args, chatId, messageId) {
    try {
      const helpText = `❗ **Cú pháp /trigger** (👑 admin)

Thêm người được mirror 1/2/3 ở nhóm B:
\`/trigger [id_nhóm_B] [userId hoặc self/me]\`

Xóa:
\`/trigger off [id_nhóm_B] [userId hoặc self/me]\`

Xem danh sách:
\`/trigger list\`
\`/trigger list [id_nhóm_B]\`

**Ví dụ:**
\`/trigger -1001234567890 123456789\`
\`/trigger -1001234567890 self\`
\`/trigger off -1001234567890 123456789\`
\`/trigger list -1001234567890\`

**Lưu ý:** Chỉ user trong list (kể cả userbot nếu dùng \`self\`) reply \`1\`/\`2\`/\`3\` vào ảnh đã setforward ở B mới mirror về A.`;

      if (!args || args.length === 0) {
        await this.sendReply(chatId, messageId, helpText);
        return;
      }

      const me = await this.getMeCached();
      const sub = String(args[0]).toLowerCase();

      if (sub === 'list') {
        const filterGid = args[1] ? String(args[1]) : null;
        if (filterGid && !Utils.isValidGroupId(filterGid)) {
          await this.sendReply(chatId, messageId, '❌ ID nhóm không hợp lệ (phải bắt đầu bằng -)');
          return;
        }

        const mt = this.settings.mirrorTriggers || {};
        let entries = Object.entries(mt).filter(([, v]) => Array.isArray(v) && v.length);
        if (filterGid) {
          const alts = new Set(Utils.getAlternateGroupIds(filterGid));
          entries = entries.filter(([gid]) => alts.has(gid));
        }

        if (!entries.length) {
          await this.sendReply(
            chatId,
            messageId,
            filterGid
              ? `📝 Chưa có trigger cho nhóm \`${filterGid}\``
              : '📝 Chưa có mirror trigger nào'
          );
          return;
        }

        const columns = [
          { title: '#', max: 3 },
          { title: 'Người dùng', max: 22 },
          { title: 'User / ID', max: 50 },
        ];
        const blocks = [];
        for (const [gid, users] of entries) {
          const groupName = await this.getGroupName(gid);
          const cells = await this.userCells(users);
          const rows = cells.names.map((name, i) => [i + 1, name, cells.contacts[i]]);
          blocks.push(
            ...Utils.buildTableMessages({
              title: `📋 Mirror triggers | Nhóm B: ${groupName} (${gid})`,
              columns,
              rows,
            })
          );
        }
        await this.sendHtmlMessages(chatId, messageId, Utils.packHtmlBlocks(blocks));
        return;
      }

      if (sub === 'off' || sub === 'remove' || sub === 'del') {
        if (args.length < 3) {
          await this.sendReply(
            chatId,
            messageId,
            '❗ Sử dụng: /trigger off [id_nhóm_B] [userId hoặc self]'
          );
          return;
        }
        const groupId = args[1];
        const userRef = args[2];
        if (!Utils.isValidGroupId(groupId)) {
          await this.sendReply(chatId, messageId, '❌ ID nhóm không hợp lệ (phải bắt đầu bằng -)');
          return;
        }
        const result = Utils.removeMirrorTriggerUser(this.settings, groupId, userRef, me);
        if (!result.success) {
          await this.sendReply(chatId, messageId, `❌ ${result.message}`);
          return;
        }
        Utils.saveSettings(this.settings);
        await this.sendReply(
          chatId,
          messageId,
          `✅ Đã xóa trigger \`${result.userId}\` khỏi nhóm \`${groupId}\``
        );
        return;
      }

      if (args.length < 2) {
        await this.sendReply(chatId, messageId, helpText);
        return;
      }

      const groupId = args[0];
      const userRef = args[1];
      if (!Utils.isValidGroupId(groupId)) {
        await this.sendReply(chatId, messageId, '❌ ID nhóm không hợp lệ (phải bắt đầu bằng -)');
        return;
      }

      const isSelf =
        ['self', 'me', '@me'].includes(String(userRef).toLowerCase());
      if (!isSelf && !/^\d+$/.test(String(userRef).trim()) && !String(userRef).startsWith('@')) {
        await this.sendReply(
          chatId,
          messageId,
          '❌ User phải là ID số, @username, hoặc self/me (userbot)'
        );
        return;
      }

      const result = Utils.addMirrorTriggerUser(this.settings, groupId, userRef, me);
      if (!result.success) {
        await this.sendReply(chatId, messageId, `❌ ${result.message}`);
        return;
      }
      Utils.saveSettings(this.settings);
      const label = isSelf ? `${result.userId} (userbot)` : result.userId;
      await this.sendReply(
        chatId,
        messageId,
        `✅ Đã thêm trigger mirror:\n📋 Nhóm B: \`${groupId}\`\n👤 User: \`${label}\``
      );
      Utils.log(`🟢 Mirror trigger: ${groupId} += ${result.userId}`);
    } catch (error) {
      Utils.log(`❌ Lỗi /trigger: ${error.message}`);
      await this.sendReply(chatId, messageId, '❌ Có lỗi xảy ra khi cấu hình trigger');
    }
  }

  // Xử lý command /setforward
  async handleSetForwardCommand(args, chatId, messageId, originalMessage) {
    try {
      if (args.length < 3) {
        const helpText = `❗ **Cú pháp:**
/setforward [ID_nhóm_A] [ID_nhóm_B] [trigger]

**Ví dụ Text Trigger:**
/setforward -1001234567890 -987654321 forward
/setforward -1001111111111 -1002222222222 copy

**Ví dụ Emoji Trigger:**
/setforward -1001234567890 -987654321 📋
/setforward -1001111111111 -1002222222222 🔄
/setforward -1001111111111 -1002222222222 ⭐

**Chú ý:**
- ID nhóm phải bắt đầu bằng dấu "-"
- Trigger có thể là text hoặc emoji 
- Khi ai đó reply tin nhắn và nhập trigger, tin nhắn sẽ được tự động copy
- Sau khi copy ảnh sang nhóm B: user đã /trigger reply \`1\` / \`2\` / \`3\` vào ảnh ở B → bot reply cùng số vào ảnh gốc ở A
- Cấu hình: \`/trigger [id_nhóm_B] [userId]\` hoặc \`self\` cho userbot`;
        
        await this.sendReply(chatId, messageId, helpText);
        return;
      }

      const sourceGroupId = args[0];
      const destGroupId = args[1];
      const trigger = args[2].toLowerCase();

      // Validate Group IDs
      if (!Utils.isValidGroupId(sourceGroupId)) {
        await this.sendReply(chatId, messageId, '❌ ID nhóm nguồn không hợp lệ (phải bắt đầu bằng -)');
        return;
      }

      if (!Utils.isValidGroupId(destGroupId)) {
        await this.sendReply(chatId, messageId, '❌ ID nhóm đích không hợp lệ (phải bắt đầu bằng -)');
        return;
      }

      if (sourceGroupId === destGroupId) {
        await this.sendReply(chatId, messageId, '❌ Nhóm nguồn và nhóm đích không thể giống nhau');
        return;
      }

      // Lấy thông tin người tạo
      const sender = originalMessage?.sender;
      const createdBy = sender?.username ? `@${sender.username}` : 
                      sender?.firstName ? sender.firstName : 
                      'Unknown';

      // Thêm rule
      const result = Utils.addForwardRule(this.settings, sourceGroupId, destGroupId, trigger, createdBy);
      
      if (result.success) {
        Utils.saveSettings(this.settings);
        
        // Lấy tên nhóm để hiển thị
        const sourceGroupInfo = await this.formatGroupInfo(sourceGroupId);
        const destGroupInfo = await this.formatGroupInfo(destGroupId);
        
        const successMsg = `✅ **Đã thiết lập chuyển tiếp tự động:**

📤 **Từ nhóm:** ${sourceGroupInfo}
📥 **Đến nhóm:** ${destGroupInfo}
🔤 **Trigger:** ${Utils.hasEmoji(trigger) ? trigger : `\`${trigger}\``}
👤 **Tạo bởi:** ${createdBy}

**Cách sử dụng:**
Reply vào tin nhắn cần chuyển và nhập ${Utils.hasEmoji(trigger) ? `emoji ${trigger}` : `"${trigger}"`}
(hoặc admin react emoji trigger)

**Mirror:** User đã \`/trigger\` reply \`1\` / \`2\` / \`3\` vào ảnh ở B → bot reply cùng số vào ảnh gốc ở A
(\`/trigger ${destGroupId} [userId|self]\`)`;

        await this.sendReply(chatId, messageId, successMsg);
        Utils.log(`🟢 Forward rule added: ${sourceGroupId} -> ${destGroupId} (trigger: ${trigger})`);
      } else {
        await this.sendReply(chatId, messageId, `❌ ${result.message}`);
      }

    } catch (error) {
      Utils.log(`❌ Lỗi khi xử lý /setforward: ${error.message}`);
      await this.sendReply(chatId, messageId, '❌ Có lỗi xảy ra khi thiết lập forward rule');
    }
  }

  // Xử lý command /removeforward
  async handleRemoveForwardCommand(args, chatId, messageId) {
    try {
      if (args.length < 3) {
        const helpText = `❗ **Cú pháp:**
/removeforward [ID_nhóm_A] [ID_nhóm_B] [trigger]

**Ví dụ:**
/removeforward -1001234567890 -987654321 forward`;
        
        await this.sendReply(chatId, messageId, helpText);
        return;
      }

      const sourceGroupId = args[0];
      const destGroupId = args[1];
      const trigger = args[2].toLowerCase();

      // Xóa rule
      const result = Utils.removeForwardRule(this.settings, sourceGroupId, destGroupId, trigger);
      
      if (result.success) {
        Utils.saveSettings(this.settings);
        
        const successMsg = `✅ **Đã xóa rule chuyển tiếp:**

📤 **Từ nhóm:** \`${sourceGroupId}\`
📥 **Đến nhóm:** \`${destGroupId}\`
🔤 **Trigger:** ${Utils.hasEmoji(trigger) ? trigger : `\`${trigger}\``}`;

        await this.sendReply(chatId, messageId, successMsg);
        Utils.log(`🔴 Forward rule removed: ${sourceGroupId} -> ${destGroupId} (trigger: ${trigger})`);
      } else {
        await this.sendReply(chatId, messageId, `❌ ${result.message}`);
      }

    } catch (error) {
      Utils.log(`❌ Lỗi khi xử lý /removeforward: ${error.message}`);
      await this.sendReply(chatId, messageId, '❌ Có lỗi xảy ra khi xóa forward rule');
    }
  }

  // Helper function để lấy tên nhóm từ ID
  async getGroupName(groupId) {
    const key = String(groupId);
    const hit = this.nameCache.get(`g:${key}`);
    if (hit && hit.until > Date.now()) return hit.value;
    let value;
    let ttl = 10 * 60 * 1000;
    try {
      const chat = await this.client.getEntity(groupId);
      value = chat.title || 'Không có tên';
    } catch (error) {
      Utils.log(`⚠️ Không thể lấy tên nhóm ${groupId}: ${error.message}`);
      value = 'Không xác định';
      ttl = 60 * 1000;
    }
    this.nameCache.set(`g:${key}`, { value, until: Date.now() + ttl });
    return value;
  }

  // Helper function để format group info với tên
  async formatGroupInfo(groupId) {
    const groupName = await this.getGroupName(groupId);
    return `\`${groupId}\` | ${groupName}`;
  }

  /** Ô bảng cho một nhóm: [tên nhóm, id]. */
  async groupCell(groupId) {
    return [await this.getGroupName(groupId), String(groupId)];
  }

  /** Thông tin hiển thị của user từ id / @username / self / entity ({ id, accessHash }). */
  async resolveUserInfo(ref) {
    const raw = ref && typeof ref === 'object' ? ref.id ?? ref.userId : ref;
    const token = String(raw == null ? '' : raw).trim();
    if (ref && typeof ref === 'object' && ref.className === 'User') {
      return {
        name: `${ref.firstName || ''} ${ref.lastName || ''}`.trim(),
        username: ref.username || '',
        id: token,
      };
    }
    const cacheKey = `u:${token.toLowerCase()}`;
    const hit = this.nameCache.get(cacheKey);
    if (hit && hit.until > Date.now()) return hit.value;

    const fromEntity = (user) => ({
      name: `${user.firstName || ''} ${user.lastName || ''}`.trim() || user.title || '',
      username: user.username || '',
      id: user.id != null ? String(user.id) : '',
    });
    let value;
    let ttl = 10 * 60 * 1000;
    try {
      if (['self', 'me', '@me'].includes(token.toLowerCase())) {
        value = fromEntity(await this.getMeCached());
      } else if (/^\d+$/.test(token)) {
        value = fromEntity(await this.client.getEntity(BigInt(token)));
      } else if (token) {
        value = fromEntity(await this.client.getEntity(token.replace(/^@/, '')));
      } else {
        value = { name: '', username: '', id: '' };
      }
    } catch (error) {
      value = {
        name: '',
        username: token.startsWith('@') ? token.slice(1) : '',
        id: /^\d+$/.test(token) ? token : '',
      };
      ttl = 60 * 1000;
    }
    if (!value.id && /^\d+$/.test(token)) value.id = token;
    this.nameCache.set(cacheKey, { value, until: Date.now() + ttl });
    return value;
  }

  /** Hai cột song song cho danh sách user: tên | @username · id (mỗi user một dòng). */
  async userCells(refs) {
    const names = [];
    const contacts = [];
    for (const ref of refs || []) {
      const info = await this.resolveUserInfo(ref);
      names.push(info.name || '(không rõ)');
      const parts = [info.username ? `@${info.username}` : '', info.id].filter(Boolean);
      contacts.push(parts.join(' · ') || String(ref && typeof ref === 'object' ? ref.id : ref));
    }
    if (!names.length) {
      names.push('-');
      contacts.push('');
    }
    return { names, contacts };
  }

  /** Gửi danh sách tin HTML (bảng): tin đầu reply lệnh, các tin sau gửi tiếp trong chat. */
  async sendHtmlMessages(chatId, messageId, htmls) {
    for (let i = 0; i < htmls.length; i++) {
      if (i > 0) await new Promise((r) => setTimeout(r, 700));
      try {
        await this.client.sendMessage(chatId, {
          message: htmls[i],
          parseMode: 'html',
          ...(i === 0 && messageId ? { replyTo: messageId } : {}),
        });
      } catch (error) {
        Utils.log(`❌ Lỗi gửi bảng danh sách: ${error.message}`);
      }
    }
  }

  // Xử lý command /listforward2
  async handleListForward2Command(chatId, messageId) {
    try {
      const activeRules = Utils.getActiveForward2Rules(this.settings);
      
      if (activeRules.length === 0) {
        await this.sendReply(chatId, messageId, '📝 Chưa có Forward2 rule nào được thiết lập.');
        return;
      }

      let message = '🌐 **Danh sách Forward2 rules (Global):**\n\n';
      
      for (let index = 0; index < activeRules.length; index++) {
        const rule = activeRules[index];
        const createdDate = Utils.formatDate(rule.createdTime);
        const triggerDisplay = Utils.hasEmoji(rule.trigger) ? rule.trigger : `\`${rule.trigger}\``;
        
        // Lấy tên nhóm đích
        const destGroupInfo = await this.formatGroupInfo(rule.destGroupId);
        
        message += `**${index + 1}.** 🌐 Từ: **Bất kỳ nhóm nào**\n`;
        message += `   📥 Đến: ${destGroupInfo}\n`;
        message += `   🔤 Trigger: ${triggerDisplay}\n`;
        message += `   👤 Tạo bởi: ${rule.createdBy}\n`;
        message += `   📅 Ngày tạo: ${createdDate}\n\n`;
      }

      await this.sendReply(chatId, messageId, message.trim());

    } catch (error) {
      Utils.log(`❌ Lỗi khi xử lý /listforward2: ${error.message}`);
      await this.sendReply(chatId, messageId, '❌ Có lỗi xảy ra khi xem danh sách forward2 rules');
    }
  }

  // /trigger — whitelist user được mirror reply 1/2/3 từ nhóm B về A
  async handleTriggerCommand(args, chatId, messageId) {
    try {
      const helpText = `❗ **Cú pháp /trigger** (👑 admin)

Thêm người được mirror 1/2/3 ở nhóm B:
\`/trigger [id_nhóm_B] [userId hoặc self/me]\`

Xóa:
\`/trigger off [id_nhóm_B] [userId hoặc self/me]\`

Xem danh sách:
\`/trigger list\`
\`/trigger list [id_nhóm_B]\`

**Ví dụ:**
\`/trigger -1001234567890 123456789\`
\`/trigger -1001234567890 self\`
\`/trigger off -1001234567890 123456789\`
\`/trigger list -1001234567890\`

**Lưu ý:** Chỉ user trong list (kể cả userbot nếu dùng \`self\`) reply \`1\`/\`2\`/\`3\` vào ảnh đã setforward ở B mới mirror về A.`;

      if (!args || args.length === 0) {
        await this.sendReply(chatId, messageId, helpText);
        return;
      }

      const me = await this.getMeCached();
      const sub = String(args[0]).toLowerCase();

      if (sub === 'list') {
        const filterGid = args[1] ? String(args[1]) : null;
        if (filterGid && !Utils.isValidGroupId(filterGid)) {
          await this.sendReply(chatId, messageId, '❌ ID nhóm không hợp lệ (phải bắt đầu bằng -)');
          return;
        }

        const mt = this.settings.mirrorTriggers || {};
        let entries = Object.entries(mt).filter(([, v]) => Array.isArray(v) && v.length);
        if (filterGid) {
          const alts = new Set(Utils.getAlternateGroupIds(filterGid));
          entries = entries.filter(([gid]) => alts.has(gid));
        }

        if (!entries.length) {
          await this.sendReply(
            chatId,
            messageId,
            filterGid
              ? `📝 Chưa có trigger cho nhóm \`${filterGid}\``
              : '📝 Chưa có mirror trigger nào'
          );
          return;
        }

        let msg = '📋 **Mirror triggers:**\n\n';
        for (const [gid, users] of entries) {
          msg += `**Nhóm** \`${gid}\`\n`;
          for (const u of users) {
            msg += `  • \`${u}\`\n`;
          }
          msg += '\n';
        }
        await this.sendReply(chatId, messageId, msg.trim());
        return;
      }

      if (sub === 'off' || sub === 'remove' || sub === 'del') {
        if (args.length < 3) {
          await this.sendReply(
            chatId,
            messageId,
            '❗ Sử dụng: /trigger off [id_nhóm_B] [userId hoặc self]'
          );
          return;
        }
        const groupId = args[1];
        const userRef = args[2];
        if (!Utils.isValidGroupId(groupId)) {
          await this.sendReply(chatId, messageId, '❌ ID nhóm không hợp lệ (phải bắt đầu bằng -)');
          return;
        }
        const result = Utils.removeMirrorTriggerUser(this.settings, groupId, userRef, me);
        if (!result.success) {
          await this.sendReply(chatId, messageId, `❌ ${result.message}`);
          return;
        }
        Utils.saveSettings(this.settings);
        await this.sendReply(
          chatId,
          messageId,
          `✅ Đã xóa trigger \`${result.userId}\` khỏi nhóm \`${groupId}\``
        );
        return;
      }

      if (args.length < 2) {
        await this.sendReply(chatId, messageId, helpText);
        return;
      }

      const groupId = args[0];
      const userRef = args[1];
      if (!Utils.isValidGroupId(groupId)) {
        await this.sendReply(chatId, messageId, '❌ ID nhóm không hợp lệ (phải bắt đầu bằng -)');
        return;
      }

      const isSelf =
        ['self', 'me', '@me'].includes(String(userRef).toLowerCase());
      if (!isSelf && !/^\d+$/.test(String(userRef).trim()) && !String(userRef).startsWith('@')) {
        await this.sendReply(
          chatId,
          messageId,
          '❌ User phải là ID số, @username, hoặc self/me (userbot)'
        );
        return;
      }

      const result = Utils.addMirrorTriggerUser(this.settings, groupId, userRef, me);
      if (!result.success) {
        await this.sendReply(chatId, messageId, `❌ ${result.message}`);
        return;
      }
      Utils.saveSettings(this.settings);
      const label = isSelf ? `${result.userId} (userbot)` : result.userId;
      await this.sendReply(
        chatId,
        messageId,
        `✅ Đã thêm trigger mirror:\n📋 Nhóm B: \`${groupId}\`\n👤 User: \`${label}\``
      );
      Utils.log(`🟢 Mirror trigger: ${groupId} += ${result.userId}`);
    } catch (error) {
      Utils.log(`❌ Lỗi /trigger: ${error.message}`);
      await this.sendReply(chatId, messageId, '❌ Có lỗi xảy ra khi cấu hình trigger');
    }
  }

  // Xử lý command /setforward
  async handleSetForwardCommand(args, chatId, messageId, originalMessage) {
    try {
      if (args.length < 3) {
        const helpText = `❗ **Cú pháp:**
/setforward [ID_nhóm_A] [ID_nhóm_B] [trigger]

**Ví dụ Text Trigger:**
/setforward -1001234567890 -987654321 forward
/setforward -1001111111111 -1002222222222 copy

**Ví dụ Emoji Trigger:**
/setforward -1001234567890 -987654321 📋
/setforward -1001111111111 -1002222222222 🔄
/setforward -1001111111111 -1002222222222 ⭐

**Chú ý:**
- ID nhóm phải bắt đầu bằng dấu "-"
- Trigger có thể là text hoặc emoji 
- Khi ai đó reply tin nhắn và nhập trigger, tin nhắn sẽ được tự động copy
- Sau khi copy ảnh sang nhóm B: user đã /trigger reply \`1\` / \`2\` / \`3\` vào ảnh ở B → bot reply cùng số vào ảnh gốc ở A
- Cấu hình: \`/trigger [id_nhóm_B] [userId]\` hoặc \`self\` cho userbot`;
        
        await this.sendReply(chatId, messageId, helpText);
        return;
      }

      const sourceGroupId = args[0];
      const destGroupId = args[1];
      const trigger = args[2].toLowerCase();

      // Validate Group IDs
      if (!Utils.isValidGroupId(sourceGroupId)) {
        await this.sendReply(chatId, messageId, '❌ ID nhóm nguồn không hợp lệ (phải bắt đầu bằng -)');
        return;
      }

      if (!Utils.isValidGroupId(destGroupId)) {
        await this.sendReply(chatId, messageId, '❌ ID nhóm đích không hợp lệ (phải bắt đầu bằng -)');
        return;
      }

      if (sourceGroupId === destGroupId) {
        await this.sendReply(chatId, messageId, '❌ Nhóm nguồn và nhóm đích không thể giống nhau');
        return;
      }

      // Lấy thông tin người tạo
      const sender = originalMessage?.sender;
      const createdBy = sender?.username ? `@${sender.username}` : 
                      sender?.firstName ? sender.firstName : 
                      'Unknown';

      // Thêm rule
      const result = Utils.addForwardRule(this.settings, sourceGroupId, destGroupId, trigger, createdBy);
      
      if (result.success) {
        Utils.saveSettings(this.settings);
        
        // Lấy tên nhóm để hiển thị
        const sourceGroupInfo = await this.formatGroupInfo(sourceGroupId);
        const destGroupInfo = await this.formatGroupInfo(destGroupId);
        
        const successMsg = `✅ **Đã thiết lập chuyển tiếp tự động:**

📤 **Từ nhóm:** ${sourceGroupInfo}
📥 **Đến nhóm:** ${destGroupInfo}
🔤 **Trigger:** ${Utils.hasEmoji(trigger) ? trigger : `\`${trigger}\``}
👤 **Tạo bởi:** ${createdBy}

**Cách sử dụng:**
Reply vào tin nhắn cần chuyển và nhập ${Utils.hasEmoji(trigger) ? `emoji ${trigger}` : `"${trigger}"`}
(hoặc admin react emoji trigger)

**Mirror:** User đã \`/trigger\` reply \`1\` / \`2\` / \`3\` vào ảnh ở B → bot reply cùng số vào ảnh gốc ở A
(\`/trigger ${destGroupId} [userId|self]\`)`;

        await this.sendReply(chatId, messageId, successMsg);
        Utils.log(`🟢 Forward rule added: ${sourceGroupId} -> ${destGroupId} (trigger: ${trigger})`);
      } else {
        await this.sendReply(chatId, messageId, `❌ ${result.message}`);
      }

    } catch (error) {
      Utils.log(`❌ Lỗi khi xử lý /setforward: ${error.message}`);
      await this.sendReply(chatId, messageId, '❌ Có lỗi xảy ra khi thiết lập forward rule');
    }
  }

  // Xử lý command /removeforward
  async handleRemoveForwardCommand(args, chatId, messageId) {
    try {
      if (args.length < 3) {
        const helpText = `❗ **Cú pháp:**
/removeforward [ID_nhóm_A] [ID_nhóm_B] [trigger]

**Ví dụ:**
/removeforward -1001234567890 -987654321 forward`;
        
        await this.sendReply(chatId, messageId, helpText);
        return;
      }

      const sourceGroupId = args[0];
      const destGroupId = args[1];
      const trigger = args[2].toLowerCase();

      // Xóa rule
      const result = Utils.removeForwardRule(this.settings, sourceGroupId, destGroupId, trigger);
      
      if (result.success) {
        Utils.saveSettings(this.settings);
        
        const successMsg = `✅ **Đã xóa rule chuyển tiếp:**

📤 **Từ nhóm:** \`${sourceGroupId}\`
📥 **Đến nhóm:** \`${destGroupId}\`
🔤 **Trigger:** ${Utils.hasEmoji(trigger) ? trigger : `\`${trigger}\``}`;

        await this.sendReply(chatId, messageId, successMsg);
        Utils.log(`🔴 Forward rule removed: ${sourceGroupId} -> ${destGroupId} (trigger: ${trigger})`);
      } else {
        await this.sendReply(chatId, messageId, `❌ ${result.message}`);
      }

    } catch (error) {
      Utils.log(`❌ Lỗi khi xử lý /removeforward: ${error.message}`);
      await this.sendReply(chatId, messageId, '❌ Có lỗi xảy ra khi xóa forward rule');
    }
  }

  // Helper function để lấy tên nhóm từ ID
  async getGroupName(groupId) {
    try {
      const chat = await this.client.getEntity(groupId);
      return chat.title || 'Không có tên';
    } catch (error) {
      Utils.log(`⚠️ Không thể lấy tên nhóm ${groupId}: ${error.message}`);
      return 'Không xác định';
    }
  }

  // Helper function để format group info với tên
  async formatGroupInfo(groupId) {
    const groupName = await this.getGroupName(groupId);
    return `\`${groupId}\` | ${groupName}`;
  }

  // Xử lý command /listforward
  async handleListForwardCommand(chatId, messageId) {
    try {
      const activeRules = Utils.getActiveForwardRules(this.settings);

      if (activeRules.length === 0) {
        await this.sendReply(chatId, messageId, '📝 Chưa có rule chuyển tiếp nào được thiết lập.');
        return;
      }

      const columns = [
        { title: '#', max: 3 },
        { title: 'Từ nhóm', max: 22 },
        { title: 'Đến nhóm', max: 22 },
        { title: 'Trigger', max: 10 },
        { title: 'Tạo bởi', max: 18 },
        { title: 'Ngày tạo', max: 20 },
      ];
      const rows = [];
      for (let index = 0; index < activeRules.length; index++) {
        const rule = activeRules[index];
        const creator = await this.userCells([rule.createdBy]);
        rows.push([
          index + 1,
          await this.groupCell(rule.sourceGroupId),
          await this.groupCell(rule.destGroupId),
          rule.trigger,
          [creator.names[0], creator.contacts[0]],
          Utils.formatDate(rule.createdTime),
        ]);
      }
      const messages = Utils.buildTableMessages({ title: '📋 Rules chuyển tiếp tự động', columns, rows });
      await this.sendHtmlMessages(chatId, messageId, messages);
    } catch (error) {
      Utils.log(`❌ Lỗi khi xử lý /listforward: ${error.message}`);
      await this.sendReply(chatId, messageId, '❌ Có lỗi xảy ra khi xem danh sách forward rules');
    }
  }

  // Xử lý command /groups
  async handleGroupsCommand(chatId, messageId) {
    try {
      Utils.log('🏢 Lấy danh sách groups...');

      const dialogs = await this.client.getDialogs({ limit: 500 });
      const groups = dialogs.filter((dialog) => {
        const entity = dialog.entity;
        return entity.className === 'Chat' || entity.className === 'Channel';
      });

      if (groups.length === 0) {
        await this.sendReply(chatId, messageId, '❌ Không tìm thấy group nào');
        return;
      }

      const rows = groups.map((dialog, index) => {
        const entity = dialog.entity;
        const rawId = entity.id.toString();
        const formattedId = entity.className === 'Channel' ? `-100${rawId}` : `-${rawId}`;
        const type = entity.className === 'Channel' ? (entity.megagroup ? 'Siêu nhóm' : 'Kênh') : 'Nhóm';
        return [index + 1, entity.title || 'Không có tên', formattedId, type];
      });
      const columns = [
        { title: '#', max: 4 },
        { title: 'Tên nhóm', max: 30 },
        { title: 'ID', max: 16 },
        { title: 'Loại', max: 9 },
      ];
      const messages = Utils.buildTableMessages({
        title: `🏢 ${groups.length} Groups/Channels`,
        columns,
        rows,
      });
      Utils.log(`📊 Tổng ${groups.length} groups, ${messages.length} tin nhắn`);
      await this.sendHtmlMessages(chatId, messageId, messages);
    } catch (error) {
      Utils.log(`❌ Lỗi khi lấy danh sách groups: ${error.message}`);
      await this.sendReply(chatId, messageId, '❌ Có lỗi khi lấy danh sách groups');
    }
  }

  // Xử lý command /admin (add admin)
  async handleAdminCommand(args, chatId, messageId, originalMessage) {
    try {
      // Chỉ owner hoặc admin hiện tại mới có thể add admin
      const senderId = originalMessage.senderId?.toString();
      if (!this.isOwnerOrAdmin(senderId)) {
        await this.sendReply(chatId, messageId, '❌ Chỉ admin mới có thể sử dụng lệnh này');
        return;
      }

      if (args.length === 0) {
        const helpText = `👑 **Admin Management:**

/admin @username - Thêm admin bằng username
/admin user_id - Thêm admin bằng user ID
/adlist - Xem danh sách admin
/adremove user_id - Xóa admin

**Ví dụ:**
/admin @john_doe
/admin 123456789`;
        await this.sendReply(chatId, messageId, helpText);
        return;
      }

      let targetUserId;
      const input = args[0];

      // Xử lý username (@username)
      if (input.startsWith('@')) {
        const username = input.substring(1);
        try {
          const user = await this.client.getEntity(username);
          targetUserId = user.id.toString();
        } catch (error) {
          await this.sendReply(chatId, messageId, `❌ Không tìm thấy user: ${input}`);
          return;
        }
      } 
      // Xử lý user ID
      else if (/^\d+$/.test(input)) {
        targetUserId = input;
      } else {
        await this.sendReply(chatId, messageId, '❌ Format không hợp lệ. Sử dụng @username hoặc user_id');
        return;
      }

      const result = Utils.addAdmin(this.settings, targetUserId);
      
      if (result.success) {
        Utils.saveSettings(this.settings);
        await this.sendReply(chatId, messageId, `✅ ${result.message}\n👤 User ID: \`${targetUserId}\``);
        Utils.log(`👑 Added admin: ${targetUserId} by ${senderId}`);
      } else {
        await this.sendReply(chatId, messageId, `❌ ${result.message}`);
      }

    } catch (error) {
      Utils.log(`❌ Lỗi khi xử lý /admin: ${error.message}`);
      await this.sendReply(chatId, messageId, '❌ Có lỗi xảy ra khi thêm admin');
    }
  }

  // Xử lý command /adlist
  async handleAdminListCommand(chatId, messageId) {
    try {
      const adminList = Utils.getAdminList(this.settings);

      if (adminList.length === 0) {
        await this.sendReply(chatId, messageId, '📝 Chưa có admin nào được thiết lập');
        return;
      }

      const columns = [
        { title: '#', max: 3 },
        { title: 'Tên', max: 24 },
        { title: 'Username', max: 33 },
        { title: 'ID', max: 20 },
      ];
      const rows = [];
      for (let i = 0; i < adminList.length; i++) {
        const info = await this.resolveUserInfo(adminList[i]);
        rows.push([
          i + 1,
          info.name || '(không rõ)',
          info.username ? `@${info.username}` : '-',
          info.id || String(adminList[i]),
        ]);
      }
      const messages = Utils.buildTableMessages({
        title: `👑 Danh sách Admin (${adminList.length})`,
        columns,
        rows,
      });
      await this.sendHtmlMessages(chatId, messageId, messages);
    } catch (error) {
      Utils.log(`❌ Lỗi khi xử lý /adlist: ${error.message}`);
      await this.sendReply(chatId, messageId, '❌ Có lỗi xảy ra khi xem danh sách admin');
    }
  }

  // Xử lý command /adremove
  async handleAdminRemoveCommand(args, chatId, messageId) {
    try {
      if (args.length === 0) {
        await this.sendReply(chatId, messageId, '❌ Vui lòng nhập user ID để xóa\n\n**Ví dụ:** /adremove 123456789');
        return;
      }

      const targetUserId = args[0];
      
      if (!/^\d+$/.test(targetUserId)) {
        await this.sendReply(chatId, messageId, '❌ User ID phải là số');
        return;
      }

      const result = Utils.removeAdmin(this.settings, targetUserId);
      
      if (result.success) {
        Utils.saveSettings(this.settings);
        await this.sendReply(chatId, messageId, `✅ ${result.message}\n👤 User ID: \`${targetUserId}\``);
        Utils.log(`👑 Removed admin: ${targetUserId}`);
      } else {
        await this.sendReply(chatId, messageId, `❌ ${result.message}`);
      }

    } catch (error) {
      Utils.log(`❌ Lỗi khi xử lý /adremove: ${error.message}`);
      await this.sendReply(chatId, messageId, '❌ Có lỗi xảy ra khi xóa admin');
    }
  }

  // Check if user is owner or admin (userId: chuỗi ID hoặc object tin nhắn có senderId)
  isOwnerOrAdmin(userId) {
    let uid = '';
    if (userId != null && typeof userId === 'object' && 'senderId' in userId) {
      uid = Utils.getMessageSenderUserId(userId);
    } else if (userId !== undefined && userId !== null) {
      uid = String(userId).trim();
    }
    if (!uid) return false;

    // Check admin list
    if (Utils.isAdmin(this.settings, uid)) {
      return true;
    }
    
    // First-time setup: if no admins exist, anyone can become admin
    const adminList = Utils.getAdminList(this.settings);
    if (adminList.length === 0) {
      Utils.log(`🏃‍♂️ First-time setup: Auto-adding first admin: ${uid}`);
      Utils.addAdmin(this.settings, uid);
      Utils.saveSettings(this.settings);
      return true;
    }

    return false;
  }

  /**
   * Quyền lệnh /wf* và /cc: theo đúng chat đang gõ lệnh.
   * - Không dùng adminUsers / PERMANENT_ADMIN (quyền cục bộ bot).
   * - Nhóm/kênh: chỉ admin hoặc chủ nhóm Telegram.
   * - DM: người đang chat với userbot (tin outgoing/self luôn OK).
   */
  async isWfCcAllowed(message, chatId) {
    if (!message) return false;
    if (message.out === true) return true;

    const uid = Utils.getMessageSenderUserId(message);
    if (!uid) return false;

    try {
      const me = await this.getMeCached();
      if (me && Utils.normalizeUserId(me.id) === uid) return true;
    } catch (_e) {
      /* ignore */
    }

    const cid = String(chatId || Utils.getMessageChatId(message) || '').trim();
    // Private chat (user id dương) — không dùng admin bot toàn cục
    if (cid && !cid.startsWith('-')) {
      return true;
    }
    if (!cid) return false;

    return this.isTelegramChatAdmin(cid, uid);
  }

  /** Admin/creator Telegram của đúng chat (không đọc adminUsers bot). */
  async isTelegramChatAdmin(chatId, userId) {
    const uid = Utils.normalizeUserId(userId);
    if (!uid || !this.client) return false;
    try {
      const peer = await this.client.getEntity(
        /^-?\d+$/.test(String(chatId)) ? Number(chatId) : chatId
      );
      const inputPeer = await this.client.getInputEntity(peer);
      const inputUser = await this.client.getInputEntity(Number(uid));

      // Supergroup / channel
      if (peer.className === 'Channel' || peer.broadcast || peer.megagroup) {
        const res = await this.client.invoke(
          new Api.channels.GetParticipant({
            channel: inputPeer,
            participant: inputUser,
          })
        );
        const p = res?.participant;
        const cls = p?.className || p?.constructor?.name || '';
        if (/ParticipantCreator/i.test(cls)) return true;
        if (/ParticipantAdmin/i.test(cls)) return true;
        return false;
      }

      // Basic group
      const full = await this.client.invoke(
        new Api.messages.GetFullChat({ chatId: peer.id })
      );
      const participants = full?.fullChat?.participants?.participants || [];
      for (const p of participants) {
        const pid = Utils.normalizeUserId(p.userId);
        if (pid !== uid) continue;
        const cls = p.className || p.constructor?.name || '';
        if (/ChatParticipantCreator/i.test(cls)) return true;
        if (/ChatParticipantAdmin/i.test(cls)) return true;
        return false;
      }
      return false;
    } catch (e) {
      Utils.log(`⚠️ isTelegramChatAdmin(${chatId}, ${uid}): ${e.message}`);
      return false;
    }
  }

  async denyIfNotWfCcAllowed(message, chatId, messageId, what = 'lệnh này') {
    const ok = await this.isWfCcAllowed(message, chatId);
    if (ok) return false;
    await this.sendReply(
      chatId,
      messageId,
      `❌ Chỉ admin Telegram của nhóm này mới dùng được ${what} (không dùng quyền admin bot cục bộ).`
    );
    return true;
  }

  /**
   * Setforward mirror: ở nhóm B reply ảnh Y bằng 1/2/3 → bot reply cùng số vào ảnh X ở A.
   * Chỉ user (hoặc bot) đã /trigger cho nhóm B mới được kích.
   * @returns {boolean} true nếu đã mirror (hoặc đã xử lý/skip có chủ đích)
   */
  /**
   * Pic3: ở nhóm B reply tin bot bằng "bảo trì" / "không chuyển được" → reply tin gốc ở A: 这个转不了.
   * @returns {boolean} true nếu đã xử lý (hoặc đã gửi trước đó)
   */
  async checkPic3MaintenanceReply(message) {
    try {
      if (!message) return false;

      const text = (message.message || message.text || '').trim();
      if (!Utils.isPic3MaintenanceReplyText(text)) return false;

      const replyToMsgId = message.replyTo?.replyToMsgId;
      if (!replyToMsgId) return false;

      const destChatId = Utils.getMessageChatId(message) || String(message.chatId || '');
      if (!destChatId) return false;

      const destAlts = new Set(Utils.getAlternateGroupIds(destChatId));
      const replyId = Number(replyToMsgId);

      let mapping = null;
      const link = (this.picLinks || []).find(
        (r) =>
          Number(r.destMessageId) === replyId &&
          destAlts.has(String(r.destGroupId))
      );
      if (link) {
        mapping = {
          sourceGroupId: link.sourceGroupId,
          sourceMsgId: link.sourceMessageId,
          seq: link.seq,
        };
      } else {
        for (const settingsKey of ['pic3Settings', 'pic5Settings']) {
          const bySource = this.settings[settingsKey] || {};
          outer: for (const rules of Object.values(bySource)) {
            for (const rule of Array.isArray(rules) ? rules : []) {
              if (!destAlts.has(String(rule.destGroupId))) continue;
              const entry = (Array.isArray(rule.sent) ? rule.sent : []).find(
                (e) => Number(e.destMessageId) === replyId
              );
              if (entry) {
                mapping = {
                  sourceGroupId: entry.sourceGroupId,
                  sourceMsgId: entry.sourceMessageId,
                  seq: entry.seq,
                };
                break outer;
              }
            }
            if (mapping) break;
          }
          if (mapping) break;
        }
      }
      if (!mapping) return false;

      const { sourceGroupId, sourceMsgId, seq } = mapping;
      const maintKey = `pic3maint_${sourceGroupId}_${sourceMsgId}`;
      if (this.processedMessages.has(maintKey)) {
        Utils.log(`⏭️ Pic bảo trì: đã reply cho ${sourceGroupId}/${sourceMsgId}`);
        return true;
      }

      Utils.log(
        `🛠️ Pic bảo trì: B ${destChatId}/${replyToMsgId}${seq != null ? ` #${seq}` : ''} "${text}" → A ${sourceGroupId}/${sourceMsgId}`
      );

      const result = await this.sendForwardMirrorReply(sourceGroupId, sourceMsgId, '这个转不了');
      this.processedMessages.set(maintKey, Date.now());
      await this.reactHeart(result.peerGid, sourceMsgId, '👎');
      if (message.id != null) {
        await this.reactHeart(destChatId, message.id, '👌');
      }

      Utils.log(
        `✅ Pic bảo trì OK: A ${result.peerGid} msg#${result.sentId} replyTo=#${result.replyTo} +👎; B +👌`
      );
      return true;
    } catch (error) {
      Utils.log(`❌ Lỗi Pic3 bảo trì reply: ${error.message}`);
      return false;
    }
  }

  async checkForwardMirrorReply(message) {
    try {
      if (!message) return false;

      const text = (message.message || message.text || '').trim();
      if (!Utils.isForwardMirrorConfirmText(text)) return false;

      const replyToMsgId = message.replyTo?.replyToMsgId;
      if (!replyToMsgId) return false;

      const destChatId = Utils.getMessageChatId(message) || String(message.chatId || '');
      if (!destChatId) return false;

      const mapping = this.lookupForwardMirror(destChatId, replyToMsgId);
      if (!mapping) return false;

      const me = await this.getMeCached();
      let senderUserId = Utils.getMessageSenderUserId(message);
      if (!senderUserId && message.out) {
        senderUserId = Utils.normalizeUserId(me?.id);
      }
      if (!Utils.isMirrorTriggerUser(this.settings, destChatId, senderUserId, me, message.sender)) {
        Utils.log(
          `⏭️ Forward mirror: bỏ qua — user ${senderUserId || '?'} chưa /trigger nhóm ${destChatId}`
        );
        return false;
      }

      const { sourceGroupId, sourceMsgId } = mapping;
      const mirrorKey = `mirror_${sourceGroupId}_${sourceMsgId}_${text}`;
      if (this.processedMessages.has(mirrorKey)) {
        Utils.log(`⏭️ Forward mirror: đã reply ${text} cho ${sourceGroupId}/${sourceMsgId}`);
        return true;
      }

      Utils.log(
        `↩️ Forward mirror thử: B ${destChatId}/${replyToMsgId} "${text}" (by ${senderUserId}) → A ${sourceGroupId}/${sourceMsgId}`
      );

      const result = await this.sendForwardMirrorReply(sourceGroupId, sourceMsgId, text);
      this.processedMessages.set(mirrorKey, Date.now());

      Utils.log(
        `✅ Forward mirror OK: A ${result.peerGid} msg#${result.sentId} replyTo=#${result.replyTo}`
      );
      return true;
    } catch (error) {
      Utils.log(`❌ Lỗi forward mirror reply: ${error.message}`);
      return false;
    }
  }

  // Kiểm tra và xử lý auto-forward message
  async checkAutoForwardMessage(message) {
    try {
      const messageText = message.message || message.text || '';
      if (!messageText.trim()) return;

      const chatId = message.chatId.toString();
      const trigger = Utils.normalizeTrigger(messageText);
      const senderId = message.senderId?.toString();

      // 1. Kiểm tra Forward rule thường trước (nhóm A → nhóm B)
      const rule = Utils.findForwardRule(this.settings, chatId, trigger);
      const rules = rule ? [rule] : [];
      
      // 2. Kiểm tra Forward2 rule (bất kỳ nhóm → nhóm đích, chỉ admin)
      const forward2Rule = Utils.findForward2Rule(this.settings, trigger);
      
      // Nếu không có rule nào thì return
      if (!rules.length && !forward2Rule) return;
      
      // Nếu có forward2 rule nhưng user không phải admin thì chỉ xử lý forward thường
      let activeRules = rules;
      let isForward2 = false;
      
      if (forward2Rule && this.isOwnerOrAdmin(senderId)) {
        activeRules = [forward2Rule];
        isForward2 = true;
      } else if (!rules.length) {
        // Nếu chỉ có forward2 rule mà user không phải admin thì return
        return;
      }

      // Lấy tin nhắn được reply
      const replyToMsgId = message.replyTo.replyToMsgId;
      const messages = await this.client.getMessages(chatId, {
        ids: [replyToMsgId]
      });

      if (!messages || messages.length === 0) {
        Utils.log(`❌ Không tìm thấy tin nhắn được reply`);
        return;
      }

      const originalMessage = messages[0];
      
      // Kiểm tra xem có thể copy tin nhắn không
      if (!Utils.canCopyMessage(originalMessage)) {
        await this.sendReply(message.chatId, message.id, 
          `❌ Loại tin nhắn này không được hỗ trợ để copy`);
        return;
      }

      const forwardType = isForward2 ? 'forward2' : 'forward';
      const messageType = Utils.getMessageType(originalMessage);
      const originalSender = originalMessage.sender?.username ? 
        `@${originalMessage.sender.username}` : 
        originalMessage.sender?.firstName || 'Unknown';
      const forwardPrefix = isForward2 ? '🌐 Forward2' : '🤖 Forward';

      for (const activeRule of activeRules) {
        // Tạo unique key để tránh duplicate auto-forward (theo từng nhóm đích)
        const autoForwardKey = `${forwardType}_${chatId}_${replyToMsgId}_${trigger}_${activeRule.destGroupId}`;
        if (this.processedMessages.has(autoForwardKey)) {
          continue;
        }

        // Mark as processed
        this.processedMessages.set(autoForwardKey, Date.now());

        // Copy tin nhắn
        const result = await this.copyMessage(originalMessage, activeRule.destGroupId);
        
        if (result.success) {
          if (!isForward2 && result.photoMessageIds?.length) {
            this.registerForwardMirror({
              sourceGroupId:
                Utils.getMessageChatId(originalMessage) ||
                activeRule.sourceGroupId ||
                chatId,
              sourceMsgId: originalMessage.id || replyToMsgId,
              destGroupId: activeRule.destGroupId,
              destMsgIds: result.photoMessageIds,
            });
          }

          await this.triggerPic2ForForwardedPhotos(activeRule.destGroupId, result.photoMessageIds);

          Utils.log(`${forwardPrefix}: ${messageType} từ ${originalSender} (${chatId} -> ${activeRule.destGroupId}, trigger: ${trigger})`);
          
          // Thông báo thành công với thông tin album nếu có
          let successMessage = isForward2 ? `` : ``;
          
          if (result.albumSize) {
            successMessage += ``;
            if (result.method === 'forward') {
              successMessage += ` (forwarded album)`;
            } else if (result.method === 'sendFile') {
              successMessage += ` (sendFile method)`;
            } else if (result.fallback) {
              successMessage += ` (individual files)`;
            } else {
              successMessage += ` (true album)`;
            }
          }
          
          await this.sendReply(message.chatId, message.id, successMessage);
        } else {
          Utils.log(`❌ ${forwardPrefix} thất bại (${chatId} -> ${activeRule.destGroupId}): ${result.error}`);
          await this.sendReply(message.chatId, message.id, 
            `❌ Không thể tự động chuyển tiếp đến \`${activeRule.destGroupId}\`: ${result.error}`);
        }
      }

    } catch (error) {
      Utils.log(`❌ Lỗi khi xử lý auto-forward: ${error.message}`);
    }
  }

  // Kiểm tra và xử lý auto-forward reaction (chỉ admin)
  async checkAutoForwardReaction(reactionEvent, originalMessage, reactorUserId) {
    try {
      const chatId = originalMessage.chatId.toString();

      // Lấy reactions từ event
      const reactions = reactionEvent.reactions;
      if (!reactions || !reactions.recentReactions || reactions.recentReactions.length === 0) return;

      // Lọc reactions mới nhất (chỉ lấy reaction đầu tiên)
      const latestReaction = reactions.recentReactions[0];
      if (!latestReaction || !latestReaction.reaction) return;

      let reactionEmoji = '';
      if (latestReaction.reaction._ === 'ReactionEmoji') {
        reactionEmoji = latestReaction.reaction.emoticon;
      } else if (latestReaction.reaction.className === 'ReactionEmoji') {
        reactionEmoji = latestReaction.reaction.emoticon;  
      } else {
        // Skip custom emoji reactions for now
        Utils.log(`⚠️ Admin ${reactorUserId} used custom emoji - skipping`);
        return;
      }

      Utils.log(`🎯 Admin ${reactorUserId} reaction emoji: ${reactionEmoji} in chat ${chatId}`);

      // 1. Kiểm tra Forward rule thường trước (nhóm A → nhóm B)
      const rule = Utils.findForwardRule(this.settings, chatId, reactionEmoji);
      const rules = rule ? [rule] : [];
      
      // 2. Kiểm tra Forward2 rule (bất kỳ nhóm → nhóm đích, chỉ admin)
      const forward2Rule = Utils.findForward2Rule(this.settings, reactionEmoji);
      
      // Nếu không có rule nào thì return
      if (!rules.length && !forward2Rule) {
        Utils.log(`❌ Không tìm thấy forward/forward2 rule cho emoji: ${reactionEmoji} trong chat ${chatId}`);
        return;
      }
      
      // Ưu tiên forward2 rule nếu admin, nếu không thì dùng forward thường
      let activeRules = rules;
      let isForward2 = false;
      
      if (forward2Rule) {
        activeRules = [forward2Rule];
        isForward2 = true;
      }

      // Kiểm tra xem tin nhắn có thể copy không
      if (!Utils.canCopyMessage(originalMessage)) {
        Utils.log(`❌ Tin nhắn không thể copy: ${Utils.getMessageType(originalMessage)}`);
        return;
      }

      const ruleType = isForward2 ? 'forward2' : 'forward';
      const forwardPrefix = isForward2 ? '🌐 Admin Forward2' : '🚀 Admin Forward';

      for (const activeRule of activeRules) {
        const sourceInfo = isForward2 ? 'ANY_GROUP' : activeRule.sourceGroupId;
        Utils.log(`✅ Tìm thấy ${ruleType} rule: ${sourceInfo} -> ${activeRule.destGroupId} với trigger: ${reactionEmoji} (triggered by admin ${reactorUserId})`);

        // Thực hiện copy message
        Utils.log(`${forwardPrefix}: ${reactionEmoji} từ ${chatId} đến ${activeRule.destGroupId} by ${reactorUserId}`);
        
        const result = await this.copyMessage(originalMessage, activeRule.destGroupId);
        if (result.success) {
          if (!isForward2 && result.photoMessageIds?.length) {
            this.registerForwardMirror({
              sourceGroupId:
                Utils.getMessageChatId(originalMessage) ||
                activeRule.sourceGroupId ||
                chatId,
              sourceMsgId: originalMessage.id,
              destGroupId: activeRule.destGroupId,
              destMsgIds: result.photoMessageIds,
            });
          }

          await this.triggerPic2ForForwardedPhotos(activeRule.destGroupId, result.photoMessageIds);

          const reactionType = isForward2 ? 'global reaction' : 'reaction';
          let successMessage = `${isForward2 ? '🌐' : '🤖'} Admin ${reactorUserId} đã chuyển tiếp qua ${reactionType} ${reactionEmoji} đến nhóm \`${activeRule.destGroupId}\``;
          
          if (result.albumSize) {
            successMessage += `\n📸 Album: ${result.albumSize} items`;
            if (result.method === 'forward') {
              successMessage += ` (forwarded album)`;
            } else if (result.method === 'sendFile') {
              successMessage += ` (sendFile method)`;
            } else if (result.fallback) {
              successMessage += ` (individual files)`;
            } else {
              successMessage += ` (true album)`;
            }
          }

          Utils.log(`✅ ${successMessage}`);
          // Note: Không reply lại trong reaction để tránh spam
        } else {
          Utils.log(`❌ Admin ${reactorUserId} auto-forward reaction thất bại (${activeRule.destGroupId}): ${result.error}`);
        }
      }

    } catch (error) {
      Utils.log(`❌ Lỗi auto-forward reaction: ${error.message}`);
    }
  }

  // Lấy tất cả messages trong media group (album)
  async getMediaGroupMessages(chatId, groupedId, aroundMessageId) {
    try {
      // Check if groupedId is valid
      if (groupedId === undefined || groupedId === null) {
        Utils.log(`⚠️ Bỏ qua gom album: groupedId rỗng (${groupedId})`);
        return [];
      }

      // Lấy một range messages xung quanh message hiện tại để tìm tất cả messages cùng groupedId
      const messages = await this.client.getMessages(chatId, {
        limit: 20, // Lấy 20 messages xung quanh
        offsetId: aroundMessageId,
        addOffset: -10 // Lấy 10 tin nhắn trước và sau
      });

      // Filter những messages có cùng groupedId  
      const groupMessages = messages.filter(msg => 
        msg.groupedId && groupedId && msg.groupedId.toString() === groupedId.toString()
      );

      // Sắp xếp theo thứ tự id tăng dần (chronological order)
      groupMessages.sort((a, b) => a.id - b.id);

      Utils.log(`📸 Found ${groupMessages.length} messages in media group ${groupedId}`);
      return groupMessages;

    } catch (error) {
      Utils.log(`❌ Error getting media group messages: ${error.message}`);
      return []; // Return empty array on error
    }
  }

  // ================= COPYALL / NEWCOPY (bulk) =================

  parseFloodWaitSeconds(error) {
    if (!error) return null;
    if (typeof error.seconds === 'number') return error.seconds;
    const msg = String(error.errorMessage || error.message || '');
    const m = /FLOOD_WAIT_(\d+)/i.exec(msg);
    return m ? parseInt(m[1], 10) : null;
  }

  async invokeFloodSafe(fn, context = 'request') {
    for (let attempt = 0; attempt < 25; attempt++) {
      try {
        return await fn();
      } catch (e) {
        const sec = this.parseFloodWaitSeconds(e);
        if (sec != null && sec >= 0) {
          Utils.log(`⏳ FloodWait ${sec}s (${context}), thử lại...`);
          await new Promise((r) => setTimeout(r, (sec + 1) * 1000));
          continue;
        }
        throw e;
      }
    }
    throw new Error(`Quá nhiều FloodWait khi ${context}`);
  }

  isServiceMessage(msg) {
    if (!msg) return true;
    if (msg.className === 'MessageService') return true;
    if (msg.action != null && !msg.media && !(msg.message || msg.text)) return true;
    return false;
  }

  getAlbumMaxId(msg, pool) {
    if (msg.groupedId == null) return msg.id;
    const g = String(msg.groupedId);
    let max = msg.id;
    for (const m of pool) {
      if (m.groupedId != null && String(m.groupedId) === g) {
        if (m.id > max) max = m.id;
      }
    }
    return max;
  }

  async collectCopyallMessages(sourcePeer, minDateSec, maxCollect) {
    const buf = [];
    if (typeof this.client.iterMessages === 'function') {
      for await (const msg of this.client.iterMessages(sourcePeer, {
        limit: maxCollect,
      })) {
        if (msg.date < minDateSec) break;
        buf.push(msg);
        if (buf.length >= maxCollect) break;
      }
      buf.reverse();
      return buf;
    }

    let offsetId = 0;
    while (buf.length < maxCollect) {
      const batch = await this.invokeFloodSafe(
        () => this.client.getMessages(sourcePeer, { limit: 100, offsetId }),
        'getMessages copyall'
      );
      if (!batch || batch.length === 0) break;
      let allOlder = true;
      for (const msg of batch) {
        if (msg.date >= minDateSec) {
          allOlder = false;
          buf.push(msg);
          if (buf.length >= maxCollect) break;
        }
      }
      if (allOlder) break;
      const minBatchId = Math.min(...batch.map((m) => m.id));
      if (minBatchId === offsetId && offsetId !== 0) break;
      offsetId = minBatchId;
      if (batch.length < 100) break;
    }
    buf.sort((a, b) => a.id - b.id);
    return buf;
  }

  async collectNewcopyMessages(sourcePeer, watermark, maxCollect) {
    const buf = [];
    const wm = Number(watermark) || 0;
    if (typeof this.client.iterMessages === 'function') {
      for await (const msg of this.client.iterMessages(sourcePeer, {
        minId: wm,
        limit: maxCollect,
      })) {
        buf.push(msg);
        if (buf.length >= maxCollect) break;
      }
      return this._finalizeNewcopyBuffer(buf, wm);
    }

    let offsetId = 0;
    while (buf.length < maxCollect) {
      const batch = await this.invokeFloodSafe(
        () =>
          this.client.getMessages(sourcePeer, {
            limit: 100,
            offsetId,
            minId: wm,
          }),
        'getMessages newcopy'
      );
      if (!batch || batch.length === 0) break;
      for (const msg of batch) {
        if (msg.id > wm) buf.push(msg);
      }
      const minBatchId = Math.min(...batch.map((m) => m.id));
      if (minBatchId === offsetId && offsetId !== 0) break;
      offsetId = minBatchId;
      if (batch.length < 100) break;
    }
    return this._finalizeNewcopyBuffer(buf, wm);
  }

  _finalizeNewcopyBuffer(buf, wm) {
    const seen = new Set();
    const out = [];
    for (const m of buf) {
      if (m.id <= wm || seen.has(m.id)) continue;
      seen.add(m.id);
      out.push(m);
    }
    out.sort((a, b) => a.id - b.id);
    return out;
  }

  buildCopyLogicalList(sortedMessages) {
    const seenAlbum = new Set();
    const out = [];
    let skipped = 0;
    for (const msg of sortedMessages) {
      if (this.isServiceMessage(msg)) {
        skipped++;
        continue;
      }
      if (msg.groupedId != null) {
        const g = String(msg.groupedId);
        if (seenAlbum.has(g)) {
          skipped++;
          continue;
        }
        seenAlbum.add(g);
      }
      out.push(msg);
    }
    return { logical: out, skippedServiceOrAlbumDup: skipped };
  }

  async runBulkCopyJob({
    sourcePeer,
    destPeer,
    sortedMessages,
    watermarkKey,
    maxCopy,
    delayMs,
    progressEvery,
    progressMsgId,
  }) {
    const { logical, skippedServiceOrAlbumDup } = this.buildCopyLogicalList(sortedMessages);
    let copied = 0;
    let failed = 0;
    let skippedUnsupported = 0;
    let skippedPolicy = 0;
    let watermark = Number(this.settings.copyAllWatermark[watermarkKey]) || 0;

    const slice = logical.slice(0, maxCopy);
    const hitCap = logical.length > maxCopy;

    for (let i = 0; i < slice.length; i++) {
      const msg = slice[i];
      if (!Utils.canCopyMessage(msg)) {
        skippedUnsupported++;
        watermark = Math.max(watermark, this.getAlbumMaxId(msg, sortedMessages));
        continue;
      }
      try {
        const result = await this.invokeFloodSafe(
          () => this.copyMessage(msg, destPeer),
          'copyMessage'
        );
        if (result && result.success) {
          if (result.skippedPolicy) {
            skippedPolicy++;
          } else {
            copied++;
          }
          watermark = Math.max(
            watermark,
            this.getAlbumMaxId(msg, sortedMessages)
          );
        } else {
          failed++;
        }
      } catch (e) {
        Utils.log(`❌ Bulk copy lỗi tại msg ${msg.id}: ${e.message}`);
        failed++;
      }

      if (
        progressMsgId &&
        (copied + failed + skippedUnsupported + skippedPolicy) % progressEvery === 0
      ) {
        try {
          await this.client.editMessage(destPeer, {
            message: progressMsgId,
            text:
            `📋 Đang copy…\n` +
            `Đã gửi: ${copied} | Lỗi: ${failed} | Bỏ qua: ${skippedUnsupported} | QC/cờ bạc: ${skippedPolicy}\n` +
            `Tiến độ: ${i + 1}/${slice.length}`,
          });
        } catch (e) {
          Utils.log(`⚠️ Không sửa được tin tiến độ: ${e.message}`);
        }
      }

      if (delayMs > 0) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }

    this.settings.copyAllWatermark[watermarkKey] = watermark;
    Utils.saveSettings(this.settings);

    return {
      copied,
      failed,
      skippedUnsupported,
      skippedPolicy,
      skippedServiceOrAlbumDup,
      hitCap,
      totalLogical: logical.length,
      watermark,
    };
  }

  async handleCopyAllCommand(args, chatId, messageId, originalMessage) {
    const parsedArgs = Utils.parseCopyallArgs(args);
    if (parsedArgs.error) {
      await this.sendReply(chatId, messageId, `❌ ${parsedArgs.error}`);
      return;
    }
    const timeParsed = Utils.parseCopyTimeArg(parsedArgs.timeArg);
    if (timeParsed.error) {
      await this.sendReply(chatId, messageId, `❌ ${timeParsed.error}`);
      return;
    }

    const sourceId = parsedArgs.sourceId;
    const destId = chatId.toString();
    const key = Utils.makeCopyWatermarkKey(sourceId, destId);

    try {
      await this.client.getEntity(sourceId);
    } catch (e) {
      await this.sendReply(
        chatId,
        messageId,
        `❌ Không truy cập được nguồn \`${sourceId}\`: ${e.message}`
      );
      return;
    }

    const MAX_COLLECT = Math.max(1, Number(config.copyAllMaxCollect) || 5000);
    const MAX_COPY = Math.max(1, Number(config.copyAllMaxCopy) || 3000);
    const DELAY_MS = 150;
    const PROGRESS_EVERY = 25;

    const startMsg = await this.client.sendMessage(chatId, {
      message:
        `📋 Copyall nguồn \`${sourceId}\` → nhóm này\n` +
        `Mốc: ${parsedArgs.timeArg} (date ≥ ${timeParsed.minDateSec})\n` +
        `Đang thu thập tin (tối đa ${MAX_COLLECT})…`,
      replyTo: messageId,
    });

    (async () => {
      try {
        const sourcePeer = await this.client.getEntity(sourceId);
        const raw = await this.collectCopyallMessages(
          sourcePeer,
          timeParsed.minDateSec,
          MAX_COLLECT
        );
        await this.client.editMessage(chatId, {
          message: startMsg.id,
          text:
            `📋 Thu được ${raw.length} tin trong phạm vi. Đang copy (tối đa ${MAX_COPY}/lần)…`,
        });

        const summary = await this.runBulkCopyJob({
          sourcePeer,
          destPeer: chatId,
          sortedMessages: raw,
          watermarkKey: key,
          maxCopy: MAX_COPY,
          delayMs: DELAY_MS,
          progressEvery: PROGRESS_EVERY,
          progressMsgId: startMsg.id,
        });

        const capNote = summary.hitCap
          ? `\n⚠️ Còn tin chưa copy — dùng /newcopy cùng id nguồn (không chạy lại /copyall cùng mốc để tránh trùng).`
          : '';

        await this.client.editMessage(chatId, {
          message: startMsg.id,
          text:
            `✅ Copyall xong\n` +
            `Đã gửi: ${summary.copied} | Lỗi: ${summary.failed} | Không hỗ trợ: ${summary.skippedUnsupported} | QC/cờ bạc: ${summary.skippedPolicy}\n` +
            `Bỏ qua (service/trùng album): ${summary.skippedServiceOrAlbumDup}\n` +
            `Watermark: \`${summary.watermark}\`${capNote}`,
        });
      } catch (e) {
        Utils.log(`❌ copyall job: ${e.message}`);
        try {
          await this.client.editMessage(chatId, {
            message: startMsg.id,
            text: `❌ Copyall lỗi: ${e.message}`,
          });
        } catch (e2) {
          Utils.log(`❌ ${e2.message}`);
        }
      }
    })();
  }

  async handleNewCopyCommand(args, chatId, messageId, originalMessage) {
    if (!args || args.length < 1) {
      await this.sendReply(
        chatId,
        messageId,
        '❗ Dùng: /newcopy [id nguồn nhóm/kênh]'
      );
      return;
    }
    const sourceId = args[0].trim();
    if (!/^-?\d+$/.test(sourceId)) {
      await this.sendReply(chatId, messageId, '❌ ID nguồn phải là số');
      return;
    }
    const destId = chatId.toString();
    const key = Utils.makeCopyWatermarkKey(sourceId, destId);
    const prev = Number(this.settings.copyAllWatermark[key]) || 0;

    if (prev <= 0) {
      await this.sendReply(
        chatId,
        messageId,
        `❌ Chưa có watermark cho cặp nguồn/đích này. Chạy **/copyall** trước.`
      );
      return;
    }

    try {
      await this.client.getEntity(sourceId);
    } catch (e) {
      await this.sendReply(
        chatId,
        messageId,
        `❌ Không truy cập được nguồn \`${sourceId}\`: ${e.message}`
      );
      return;
    }

    const MAX_COLLECT = Math.max(1, Number(config.copyAllMaxCollect) || 5000);
    const MAX_COPY = Math.max(1, Number(config.copyAllMaxCopy) || 3000);
    const DELAY_MS = 150;
    const PROGRESS_EVERY = 25;

    const startMsg = await this.client.sendMessage(chatId, {
      message:
        `📋 Newcopy nguồn \`${sourceId}\` → nhóm này\n` +
        `Sau message id \`${prev}\`…`,
      replyTo: messageId,
    });

    (async () => {
      try {
        const sourcePeer = await this.client.getEntity(sourceId);
        const raw = await this.collectNewcopyMessages(
          sourcePeer,
          prev,
          MAX_COLLECT
        );
        await this.client.editMessage(chatId, {
          message: startMsg.id,
          text:
            `📋 Có ${raw.length} tin mới. Đang copy (tối đa ${MAX_COPY}/lần)…`,
        });

        const summary = await this.runBulkCopyJob({
          sourcePeer,
          destPeer: chatId,
          sortedMessages: raw,
          watermarkKey: key,
          maxCopy: MAX_COPY,
          delayMs: DELAY_MS,
          progressEvery: PROGRESS_EVERY,
          progressMsgId: startMsg.id,
        });

        const capNote = summary.hitCap
          ? `\n⚠️ Còn tin — chạy lại /newcopy ${sourceId}.`
          : '';

        await this.client.editMessage(chatId, {
          message: startMsg.id,
          text:
            `✅ Newcopy xong\n` +
            `Đã gửi: ${summary.copied} | Lỗi: ${summary.failed} | Không hỗ trợ: ${summary.skippedUnsupported} | QC/cờ bạc: ${summary.skippedPolicy}\n` +
            `Watermark: \`${summary.watermark}\`${capNote}`,
        });
      } catch (e) {
        Utils.log(`❌ newcopy job: ${e.message}`);
        try {
          await this.client.editMessage(chatId, {
            message: startMsg.id,
            text: `❌ Newcopy lỗi: ${e.message}`,
          });
        } catch (e2) {
          Utils.log(`❌ ${e2.message}`);
        }
      }
    })();
  }

  // ========== Copy/download từ link & story (port từ Replytz06) ==========

  async handleCopyLinkCommand(args, chatId, messageId, originalMessage) {
    const linkRaw =
      Utils.extractTelegramMessageLink(args) ||
      Utils.extractTelegramMessageLink(
        originalMessage?.message || originalMessage?.text || ''
      );

    if (!linkRaw) {
      await this.sendReply(
        chatId,
        messageId,
        '❗ Dùng: `/copylink https://t.me/c/1234567890/42`\n' +
          'hoặc `/copylink https://t.me/tenkenh/42`\n' +
          'Bot phải xem được chat nguồn. Copy nhanh trước; nếu bị restrict thì tự re-upload.'
      );
      return;
    }

    const parsed = Utils.parseTelegramMessageLink(linkRaw);
    if (parsed.error) {
      await this.sendReply(chatId, messageId, `❌ ${parsed.error}`);
      return;
    }

    const startMsg = await this.client.sendMessage(chatId, {
      message: `🔗 Đang lấy tin từ link…`,
      replyTo: messageId,
    });

    try {
      let sourcePeer;
      if (parsed.username) {
        sourcePeer = await this.client.getEntity(parsed.username);
      } else {
        sourcePeer = await this.client.getEntity(parsed.chatId);
      }

      const fetched = await this.invokeFloodSafe(
        () =>
          this.client.getMessages(sourcePeer, {
            ids: [parsed.messageId],
          }),
        'getMessages copylink'
      );

      const originalMessageSrc = Array.isArray(fetched)
        ? fetched[0]
        : fetched;
      if (!originalMessageSrc || !originalMessageSrc.id) {
        await this.client.editMessage(chatId, {
          message: startMsg.id,
          text: `❌ Không tìm thấy tin \`${parsed.messageId}\` — bot có trong nguồn và link đúng chưa?`,
        });
        return;
      }

      if (originalMessageSrc.chatId == null) {
        try {
          originalMessageSrc.chatId = sourcePeer.id ?? parsed.chatId;
        } catch (_e) {
          /* ignore */
        }
      }

      if (!Utils.canCopyMessage(originalMessageSrc)) {
        await this.client.editMessage(chatId, {
          message: startMsg.id,
          text: `❌ Loại tin này không hỗ trợ copy (${Utils.getMessageType(originalMessageSrc)})`,
        });
        return;
      }

      await this.client.editMessage(chatId, {
        message: startMsg.id,
        text: `📋 Đang copy (${Utils.getMessageType(originalMessageSrc)})…`,
      });

      let result = await this.copyMessage(
        originalMessageSrc,
        chatId,
        sourcePeer
      );
      if (!result || !result.success) {
        Utils.log(
          `⚠️ copylink copyMessage thất bại, thử reupload: ${result?.error || ''}`
        );
        await this.client.editMessage(chatId, {
          message: startMsg.id,
          text: `📥 Copy thường lỗi — đang tải & gửi lại (re-upload)…`,
        });
        result = await this.reuploadMessage(
          originalMessageSrc,
          chatId,
          sourcePeer
        );
      }

      if (result && result.success) {
        if (result.skippedPolicy) {
          await this.client.editMessage(chatId, {
            message: startMsg.id,
            text: `⏭️ Đã bỏ qua (lọc QC/cờ bạc)`,
          });
          return;
        }
        const extra =
          result.albumSize != null ? ` · album ${result.albumSize} ảnh/video` : '';
        const method = result.method ? ` · ${result.method}` : '';
        await this.client.editMessage(chatId, {
          message: startMsg.id,
          text: `✅ Đã copy vào nhóm này${extra}${method}`,
        });
        Utils.log(
          `✅ /copylink msg ${parsed.messageId} → ${chatId}${extra}${method}`
        );
      } else {
        await this.client.editMessage(chatId, {
          message: startMsg.id,
          text: `❌ Copy thất bại: ${result?.error || 'unknown'}`,
        });
      }
    } catch (e) {
      Utils.log(`❌ copylink: ${e.message}`);
      try {
        await this.client.editMessage(chatId, {
          message: startMsg.id,
          text: `❌ Lỗi: ${e.message}`,
        });
      } catch (e2) {
        await this.sendReply(chatId, messageId, `❌ Lỗi: ${e.message}`);
      }
    }
  }

  async resolvePeerFromMessageLink(parsed) {
    if (parsed.username) {
      return this.client.getEntity(parsed.username);
    }
    return this.client.getEntity(parsed.chatId);
  }

  async handleBatchDlCommand(args, chatId, messageId, originalMessage) {
    if (!args || args.length < 2) {
      await this.sendReply(
        chatId,
        messageId,
        '❗ Dùng: `/bdl <start_link> <end_link>`\n' +
          'Ví dụ: `/bdl https://t.me/mychannel/100 https://t.me/mychannel/120`'
      );
      return;
    }

    const startParsed = Utils.parseTelegramMessageLink(args[0]);
    const endParsed = Utils.parseTelegramMessageLink(args[1]);
    if (startParsed.error) {
      await this.sendReply(chatId, messageId, `❌ Link đầu: ${startParsed.error}`);
      return;
    }
    if (endParsed.error) {
      await this.sendReply(chatId, messageId, `❌ Link cuối: ${endParsed.error}`);
      return;
    }
    if (!Utils.sameMessageLinkPeer(startParsed, endParsed)) {
      await this.sendReply(
        chatId,
        messageId,
        '❌ Hai link phải cùng một kênh/nhóm/username'
      );
      return;
    }

    let startId = startParsed.messageId;
    let endId = endParsed.messageId;
    if (startId > endId) {
      await this.sendReply(
        chatId,
        messageId,
        '❌ Message id đầu không được lớn hơn id cuối'
      );
      return;
    }

    const maxRange = Utils.getBdlMaxRange();
    const span = endId - startId + 1;
    if (span > maxRange) {
      await this.sendReply(
        chatId,
        messageId,
        `❌ Khoảng quá lớn (${span} id). Tối đa ${maxRange}/lần (env \`BDL_MAX_RANGE\`).`
      );
      return;
    }

    let sourcePeer;
    try {
      sourcePeer = await this.resolvePeerFromMessageLink(startParsed);
    } catch (e) {
      await this.sendReply(
        chatId,
        messageId,
        `❌ Không truy cập được nguồn: ${e.message}`
      );
      return;
    }

    const startMsg = await this.client.sendMessage(chatId, {
      message: `📥 Batch download posts \`${startId}\`–\`${endId}\`…`,
      replyTo: messageId,
    });

    const DELAY_MS = 150;
    const processedAlbums = new Set();
    let copied = 0;
    let skipped = 0;
    let failed = 0;
    let albums = 0;

    try {
      for (let msgId = startId; msgId <= endId; msgId++) {
        let msg;
        try {
          const fetched = await this.invokeFloodSafe(
            () => this.client.getMessages(sourcePeer, { ids: [msgId] }),
            'getMessages bdl'
          );
          msg = Array.isArray(fetched) ? fetched[0] : fetched;
        } catch (e) {
          Utils.log(`⚠️ bdl get ${msgId}: ${e.message}`);
          failed++;
          continue;
        }

        if (!msg || !msg.id || this.isServiceMessage(msg)) {
          skipped++;
          continue;
        }

        if (msg.groupedId != null) {
          const g = String(msg.groupedId);
          if (processedAlbums.has(g)) {
            skipped++;
            continue;
          }
          processedAlbums.add(g);
        }

        if (!Utils.canCopyMessage(msg)) {
          skipped++;
          continue;
        }

        if (msg.chatId == null) {
          try {
            msg.chatId = sourcePeer.id ?? startParsed.chatId;
          } catch (_e) {
            /* ignore */
          }
        }

        let result = await this.copyMessage(msg, chatId, sourcePeer);
        if (!result || !result.success) {
          result = await this.reuploadMessage(msg, chatId, sourcePeer);
        }

        if (result && result.success) {
          if (result.skippedPolicy) {
            skipped++;
          } else {
            copied++;
            if (result.albumSize != null && result.albumSize > 1) albums++;
          }
        } else {
          failed++;
        }

        if ((copied + skipped + failed) % 10 === 0) {
          try {
            await this.client.editMessage(chatId, {
              message: startMsg.id,
              text:
                `📥 Batch… id ${msgId}/${endId}\n` +
                `Đã gửi: ${copied} | Bỏ qua: ${skipped} | Lỗi: ${failed}`,
            });
          } catch (_e) {
            /* ignore */
          }
        }

        if (DELAY_MS > 0) {
          await new Promise((r) => setTimeout(r, DELAY_MS));
        }
      }

      await this.client.editMessage(chatId, {
        message: startMsg.id,
        text:
          `✅ Batch xong \`${startId}\`–\`${endId}\`\n` +
          `Đã gửi: ${copied} | Bỏ qua: ${skipped} | Lỗi: ${failed}` +
          (albums ? ` | Album: ${albums}` : ''),
      });
    } catch (e) {
      Utils.log(`❌ bdl: ${e.message}`);
      try {
        await this.client.editMessage(chatId, {
          message: startMsg.id,
          text: `❌ Batch lỗi: ${e.message}\nĐã gửi: ${copied} | Bỏ qua: ${skipped} | Lỗi: ${failed}`,
        });
      } catch (e2) {
        await this.sendReply(chatId, messageId, `❌ Batch lỗi: ${e.message}`);
      }
    }
  }

  async handleDownloadStoryCommand(args, chatId, messageId, originalMessage) {
    const linkRaw =
      Utils.extractTelegramMessageLink(args) ||
      Utils.extractTelegramMessageLink(
        originalMessage?.message || originalMessage?.text || ''
      );

    if (!linkRaw || !Utils.isTelegramStoryLink(linkRaw)) {
      await this.sendReply(
        chatId,
        messageId,
        '❗ Dùng: `/dls https://t.me/username/s/12`\n' +
          'Bot (user session) phải follow / xem được story.'
      );
      return;
    }

    const parsed = Utils.parseTelegramStoryLink(linkRaw);
    if (parsed.error) {
      await this.sendReply(chatId, messageId, `❌ ${parsed.error}`);
      return;
    }

    const startMsg = await this.client.sendMessage(chatId, {
      message: `📖 Đang lấy story \`@${parsed.username}/s/${parsed.storyId}\`…`,
      replyTo: messageId,
    });

    try {
      const result = await this.downloadAndSendStory(
        parsed.username,
        parsed.storyId,
        chatId
      );
      if (result.success) {
        await this.client.editMessage(chatId, {
          message: startMsg.id,
          text: `✅ Đã gửi story \`@${parsed.username}/s/${parsed.storyId}\``,
        });
      } else if (result.skipped) {
        await this.client.editMessage(chatId, {
          message: startMsg.id,
          text: `⏭️ ${result.error || 'Story không có / đã hết hạn'}`,
        });
      } else {
        await this.client.editMessage(chatId, {
          message: startMsg.id,
          text: `❌ ${result.error || 'Không tải được story'}`,
        });
      }
    } catch (e) {
      Utils.log(`❌ dls: ${e.message}`);
      try {
        await this.client.editMessage(chatId, {
          message: startMsg.id,
          text: `❌ Lỗi: ${e.message}`,
        });
      } catch (e2) {
        await this.sendReply(chatId, messageId, `❌ Lỗi: ${e.message}`);
      }
    }
  }

  async handleBatchDownloadStoryCommand(args, chatId, messageId, originalMessage) {
    if (!args || args.length < 2) {
      await this.sendReply(
        chatId,
        messageId,
        '❗ Dùng: `/bdls <start_link> <end_link>`\n' +
          'Ví dụ: `/bdls https://t.me/username/s/10 https://t.me/username/s/25`'
      );
      return;
    }

    const startParsed = Utils.parseTelegramStoryLink(args[0]);
    const endParsed = Utils.parseTelegramStoryLink(args[1]);
    if (startParsed.error) {
      await this.sendReply(chatId, messageId, `❌ Link đầu: ${startParsed.error}`);
      return;
    }
    if (endParsed.error) {
      await this.sendReply(chatId, messageId, `❌ Link cuối: ${endParsed.error}`);
      return;
    }
    if (!Utils.sameStoryLinkPeer(startParsed, endParsed)) {
      await this.sendReply(
        chatId,
        messageId,
        '❌ Hai link phải cùng một username/channel'
      );
      return;
    }

    let startId = startParsed.storyId;
    let endId = endParsed.storyId;
    if (startId > endId) {
      await this.sendReply(
        chatId,
        messageId,
        '❌ Story id đầu không được lớn hơn id cuối'
      );
      return;
    }

    const maxRange = Utils.getBdlMaxRange();
    const span = endId - startId + 1;
    if (span > maxRange) {
      await this.sendReply(
        chatId,
        messageId,
        `❌ Khoảng quá lớn (${span} id). Tối đa ${maxRange}/lần (env \`BDL_MAX_RANGE\`).`
      );
      return;
    }

    const username = startParsed.username;
    const startMsg = await this.client.sendMessage(chatId, {
      message: `📖 Batch stories \`@${username}\` \`${startId}\`–\`${endId}\`…`,
      replyTo: messageId,
    });

    const DELAY_MS = 200;
    let copied = 0;
    let skipped = 0;
    let failed = 0;

    try {
      for (let sid = startId; sid <= endId; sid++) {
        const result = await this.downloadAndSendStory(username, sid, chatId);
        if (result.success) {
          copied++;
        } else if (result.skipped) {
          skipped++;
        } else {
          failed++;
        }

        if ((copied + skipped + failed) % 5 === 0) {
          try {
            await this.client.editMessage(chatId, {
              message: startMsg.id,
              text:
                `📖 Batch stories… ${sid}/${endId}\n` +
                `Đã gửi: ${copied} | Bỏ qua: ${skipped} | Lỗi: ${failed}`,
            });
          } catch (_e) {
            /* ignore */
          }
        }

        if (DELAY_MS > 0) {
          await new Promise((r) => setTimeout(r, DELAY_MS));
        }
      }

      await this.client.editMessage(chatId, {
        message: startMsg.id,
        text:
          `✅ Batch stories xong \`@${username}\` \`${startId}\`–\`${endId}\`\n` +
          `Đã gửi: ${copied} | Bỏ qua: ${skipped} | Lỗi: ${failed}`,
      });
    } catch (e) {
      Utils.log(`❌ bdls: ${e.message}`);
      try {
        await this.client.editMessage(chatId, {
          message: startMsg.id,
          text: `❌ Batch stories lỗi: ${e.message}\nĐã gửi: ${copied} | Bỏ qua: ${skipped} | Lỗi: ${failed}`,
        });
      } catch (e2) {
        await this.sendReply(chatId, messageId, `❌ ${e.message}`);
      }
    }
  }

  async downloadAndSendStory(username, storyId, destChatId) {
    const { Api } = require('telegram');
    const { CustomFile } = require('telegram/client/uploads');

    try {
      const peer = await this.client.getEntity(username);
      const inputPeer = await this.client.getInputEntity(peer);

      const storiesResult = await this.invokeFloodSafe(
        () =>
          this.client.invoke(
            new Api.stories.GetStoriesByID({
              peer: inputPeer,
              id: [storyId],
            })
          ),
        'GetStoriesByID'
      );

      const stories = storiesResult?.stories || [];
      const story = stories.find(
        (s) => s && s.id === storyId && s.className === 'StoryItem'
      );

      if (!story) {
        return {
          success: false,
          skipped: true,
          error: 'Story không tồn tại hoặc đã hết hạn',
        };
      }

      if (!story.media) {
        if (story.caption) {
          const caption = Utils.sanitizeCopyText(story.caption);
          if (caption) {
            await this.client.sendMessage(destChatId, { message: caption });
            return { success: true };
          }
        }
        return {
          success: false,
          skipped: true,
          error: 'Story không có media',
        };
      }

      const buf = await this.invokeFloodSafe(
        () => this.client.downloadMedia(story.media, {}),
        'downloadMedia story'
      );
      if (!buf) {
        return { success: false, error: 'downloadMedia story rỗng' };
      }

      let ext = 'bin';
      const media = story.media;
      if (media.className === 'MessageMediaPhoto') ext = 'jpg';
      else if (media.document) {
        const mime = media.document.mimeType || '';
        if (mime.includes('video')) ext = 'mp4';
        else if (mime.includes('png')) ext = 'png';
        else if (mime.includes('webp')) ext = 'webp';
        else if (mime.includes('gif')) ext = 'gif';
        else if (mime.includes('jpeg') || mime.includes('jpg')) ext = 'jpg';
      } else if (media.photo) {
        ext = 'jpg';
      }

      const fileName = `${username}_story_${storyId}.${ext}`;
      const file = Buffer.isBuffer(buf)
        ? new CustomFile(fileName, buf.length, '', buf)
        : buf;

      const caption = Utils.sanitizeCopyText(story.caption || '');
      await this.invokeFloodSafe(
        () =>
          this.client.sendFile(destChatId, {
            file,
            caption: caption || '',
            supportsStreaming: true,
          }),
        'sendFile story'
      );
      return { success: true };
    } catch (e) {
      const msg = e.message || String(e);
      if (
        /STORY_EXPIRED|STORY_NOT_FOUND|PEER_ID_INVALID|USERNAME_NOT_OCCUPIED/i.test(
          msg
        )
      ) {
        return { success: false, skipped: true, error: msg };
      }
      Utils.log(`❌ downloadAndSendStory @${username}/${storyId}: ${msg}`);
      return { success: false, error: msg };
    }
  }

  async reuploadMessage(originalMessage, destChatId, sourcePeer = null) {
    const { CustomFile } = require('telegram/client/uploads');
    try {
      if (Utils.shouldSkipTextOnlyCopyDueToPolicy(originalMessage)) {
        return { success: true, skippedPolicy: true, method: 'reupload' };
      }

      const sourceChat =
        sourcePeer ||
        originalMessage.chatId ||
        originalMessage.peerId;

      const guessExt = (msg) => {
        try {
          const doc = msg.media && msg.media.document;
          if (doc && doc.mimeType) {
            if (doc.mimeType.includes('video')) return 'mp4';
            if (doc.mimeType.includes('gif')) return 'gif';
            if (doc.mimeType.includes('webp')) return 'webp';
            if (doc.mimeType.includes('png')) return 'png';
            if (doc.mimeType.includes('jpeg') || doc.mimeType.includes('jpg'))
              return 'jpg';
            if (doc.mimeType.includes('audio')) return 'mp3';
          }
          if (msg.media && msg.media.className === 'MessageMediaPhoto') return 'jpg';
        } catch (_e) {
          /* ignore */
        }
        return 'bin';
      };

      const extractFileName = (msg, fallbackExt) => {
        try {
          const doc = msg.media && msg.media.document;
          if (doc && doc.attributes) {
            for (const attr of doc.attributes) {
              if (attr.fileName) return attr.fileName;
              if (
                attr.className === 'DocumentAttributeFilename' &&
                attr.fileName
              ) {
                return attr.fileName;
              }
            }
          }
        } catch (_e) {
          /* ignore */
        }
        return `media_${msg.id}.${fallbackExt || guessExt(msg)}`;
      };

      const toUploadFile = (buf, name) => {
        if (!buf) return null;
        if (Buffer.isBuffer(buf)) {
          return new CustomFile(name, buf.length, '', buf);
        }
        return buf;
      };

      if (Utils.isMediaGroup(originalMessage)) {
        const groupMessages = await this.getMediaGroupMessages(
          sourceChat,
          originalMessage.groupedId,
          originalMessage.id
        );
        const msgs =
          groupMessages.length > 0 ? groupMessages : [originalMessage];

        const files = [];
        let albumCaption = '';
        for (const msg of msgs) {
          const msgText = msg.message || msg.text || '';
          if (msgText && !albumCaption) albumCaption = msgText;
          if (!msg.media) continue;
          const buf = await this.invokeFloodSafe(
            () => this.client.downloadMedia(msg, {}),
            'downloadMedia album'
          );
          const name = extractFileName(msg);
          const file = toUploadFile(buf, name);
          if (file) files.push(file);
        }

        albumCaption = Utils.sanitizeCopyText(albumCaption || '');
        if (files.length === 0) {
          return { success: false, error: 'Không tải được media album' };
        }

        await this.invokeFloodSafe(
          () =>
            this.client.sendFile(destChatId, {
              file: files,
              caption: albumCaption || '',
            }),
          'sendFile album reupload'
        );
        return {
          success: true,
          albumSize: files.length,
          method: 'reupload',
        };
      }

      const rawText = originalMessage.message || originalMessage.text || '';
      const messageText = Utils.sanitizeCopyText(rawText);

      if (messageText && !originalMessage.media) {
        await this.client.sendMessage(destChatId, { message: messageText });
        return { success: true, method: 'reupload' };
      }

      if (!originalMessage.media) {
        return { success: false, error: 'Tin không có media để re-upload' };
      }

      const buf = await this.invokeFloodSafe(
        () => this.client.downloadMedia(originalMessage, {}),
        'downloadMedia single'
      );
      if (!buf) {
        return { success: false, error: 'downloadMedia trả về rỗng' };
      }

      const fileName = extractFileName(originalMessage);
      const file = toUploadFile(buf, fileName);

      await this.invokeFloodSafe(
        () =>
          this.client.sendFile(destChatId, {
            file,
            caption: messageText || '',
            supportsStreaming: true,
          }),
        'sendFile reupload'
      );
      return { success: true, method: 'reupload' };
    } catch (error) {
      Utils.log(`❌ reuploadMessage: ${error.message}`);
      return { success: false, error: error.message };
    }
  }

  // Copy tin nhạn đa dạng
  async copyMessage(originalMessage, destChatId, sourcePeer = null) {
    const photoMessageIds = [];
    const trackSentPhotos = async (sent, multi = false) => {
      const ids = this.extractSentMessageIds(sent);
      if (ids.length) {
        for (const id of ids) {
          if (!photoMessageIds.includes(id)) photoMessageIds.push(id);
        }
        return;
      }
      try {
        await new Promise((r) => setTimeout(r, 700));
        const recent = await this.client.getMessages(destChatId, { limit: multi ? 12 : 5 });
        const me = await this.getMeCached();
        const myId = me?.id != null ? me.id.toString() : '';
        for (const m of recent) {
          if (!m?.out || !Utils.hasPhoto(m)) continue;
          const sid = Utils.getMessageSenderUserId(m);
          if (myId && sid && sid !== myId) continue;
          if (!photoMessageIds.includes(m.id)) photoMessageIds.push(m.id);
          if (!multi) break;
        }
      } catch (e) {
        Utils.log(`⚠️ trackSentPhotos fallback: ${e.message}`);
      }
    };
    const ok = (extra = {}) => ({
      success: true,
      ...(photoMessageIds.length ? { photoMessageIds: [...photoMessageIds] } : {}),
      ...extra,
    });

    try {
      const rawText = originalMessage.message || originalMessage.text || '';

      if (Utils.shouldSkipTextOnlyCopyDueToPolicy(originalMessage)) {
        Utils.log('⏭️ Bỏ qua copy: tin chỉ chữ — nội dung QC/cờ bạc đã lọc hết');
        return { success: true, skippedPolicy: true };
      }

      const messageText = Utils.sanitizeCopyText(rawText);
      const sourceChat =
        sourcePeer ||
        originalMessage.chatId ||
        originalMessage.peerId;

      // ========== HANDLE MEDIA GROUPS (ALBUMS) ==========
      if (Utils.isMediaGroup(originalMessage)) {
        Utils.log(`📸 Detecting media group (album), getting all messages...`);
        
        // Lấy tất cả messages trong media group
        const groupMessages = await this.getMediaGroupMessages(
          sourceChat,
          originalMessage.groupedId, 
          originalMessage.id
        );

        // Đảm bảo tin đang copy nằm trong list (kể cả khi gom thiếu)
        const byId = new Map();
        for (const m of groupMessages) {
          if (m && m.id) byId.set(m.id, m);
        }
        byId.set(originalMessage.id, originalMessage);
        const albumMsgs = Array.from(byId.values()).sort((a, b) => a.id - b.id);
        
        if (albumMsgs.length > 1) {
          Utils.log(`📋 Copying album with ${albumMsgs.length} items`);
          
          // Tạo array media files để send as album
          const mediaFiles = [];
          let albumCaption = '';
          
          for (const msg of albumMsgs) {
            const msgText = msg.message || msg.text || '';
            if (msgText && !albumCaption) {
              albumCaption = msgText; // Lấy caption từ tin nhắn đầu tiên có text
            }
            
            // Collect media files
            if (msg.media) {
              if (msg.media.className === 'MessageMediaPhoto') {
                mediaFiles.push({
                  file: msg.media.photo,
                  type: 'photo'
                });
              } else if (msg.media.className === 'MessageMediaDocument') {
                mediaFiles.push({
                  file: msg.media.document,
                  type: 'document'
                });
              }
            }
          }

          if (!albumCaption) {
            albumCaption = rawText || '';
          }
          albumCaption = Utils.sanitizeCopyText(albumCaption);
          
          if (mediaFiles.length > 0) {
            try {
              // Method 1: Send as true album using array of files
              const albumFiles = mediaFiles.map(media => media.file);
              
              await trackSentPhotos(
                await this.client.sendMessage(destChatId, {
                  file: albumFiles,
                  message: albumCaption || '',
                }),
                true
              );
              
              Utils.log(`✅ Successfully sent album with ${mediaFiles.length} items as true album`);
              return ok({ albumSize: mediaFiles.length });
              
            } catch (albumError) {
              Utils.log(`❌ True album send failed, trying forwardMessages method: ${albumError.message}`);
              
              try {
                if (Utils.shouldSkipForwardDueToCopyPolicy(originalMessage)) {
                  Utils.log('⏭️ Bỏ qua forward album: caption gốc là QC/cờ bạc');
                  return { success: true, skippedPolicy: true, albumSize: albumMsgs.length };
                }
                // Method 2: Forward entire album as a group (preserves album structure)
                const messageIds = albumMsgs.map(msg => msg.id);
                
                await trackSentPhotos(
                  await this.client.forwardMessages(destChatId, {
                    messages: messageIds,
                    fromPeer: sourceChat,
                  }),
                  true
                );
                
                Utils.log(`✅ Successfully forwarded album with ${messageIds.length} items as true album`);
                return ok({ albumSize: messageIds.length, method: 'forward' });
                
              } catch (forwardError) {
                Utils.log(`❌ forwardMessages failed, trying sendFile method: ${forwardError.message}`);
                
                try {
                  // Method 3: Use sendFile with multiple files
                  await trackSentPhotos(
                    await this.client.sendFile(destChatId, albumFiles, {
                      caption: albumCaption || '',
                      forceDocument: false,
                    }),
                    true
                  );
                  
                  Utils.log(`✅ Successfully sent album using sendFile method`);
                  return ok({ albumSize: mediaFiles.length, method: 'sendFile' });
                  
                } catch (sendFileError) {
                  Utils.log(`❌ sendFile failed, falling back to individual messages: ${sendFileError.message}`);
                  
                  // Method 4: Fallback to individual files with same timestamp to group them
                const timestamp = Date.now();
                
                for (let i = 0; i < mediaFiles.length; i++) {
                  const media = mediaFiles[i];
                  const isFirst = i === 0;
                  
                  await trackSentPhotos(
                    await this.client.sendMessage(destChatId, {
                      file: media.file,
                      message: isFirst ? albumCaption : '',
                      scheduleDate: timestamp,
                    }),
                    true
                  );
                  
                  if (i < mediaFiles.length - 1) {
                    await new Promise(resolve => setTimeout(resolve, 50));
                  }
                }
                
                Utils.log(`✅ Album sent as individual files with grouping attempt`);
                return ok({ albumSize: mediaFiles.length, fallback: true });
                }
              }
            }
          }
        }
        
        // Nếu chỉ có 1 message trong group hoặc không có media, xử lý như single message
        Utils.log(`📷 Single item in media group, processing as normal message`);
      }
      
      // ========== HANDLE SINGLE MESSAGES ==========
      
      // Copy tin nhắn văn bản
      if (messageText && !originalMessage.media) {
        await this.client.sendMessage(destChatId, { message: messageText });
        return ok();
      }
      
      // Copy tin nhắn có media
      if (originalMessage.media) {
        const mediaType = originalMessage.media.className;
        
        switch (mediaType) {
          case 'MessageMediaPhoto':
            await trackSentPhotos(
              await this.client.sendMessage(destChatId, {
                file: originalMessage.media.photo,
                message: messageText || '',
              })
            );
            break;
            
          case 'MessageMediaDocument':
            if (Utils.hasPhoto(originalMessage)) {
              await trackSentPhotos(
                await this.client.sendMessage(destChatId, {
                  file: originalMessage.media.document,
                  message: messageText || '',
                })
              );
            } else {
              await this.client.sendMessage(destChatId, {
                file: originalMessage.media.document,
                message: messageText || '',
              });
            }
            break;
            
          default:
            if (Utils.shouldSkipForwardDueToCopyPolicy(originalMessage)) {
              Utils.log('⏭️ Bỏ qua forward: caption gốc là QC/cờ bạc');
              return { success: true, skippedPolicy: true };
            }
            await trackSentPhotos(
              await this.client.forwardMessages(destChatId, {
                messages: [originalMessage.id],
                fromPeer: sourceChat,
              })
            );
        }
        
        return ok();
      }
      
      if (Utils.shouldSkipForwardDueToCopyPolicy(originalMessage)) {
        Utils.log('⏭️ Bỏ qua forward: caption gốc là QC/cờ bạc');
        return { success: true, skippedPolicy: true };
      }
      await trackSentPhotos(
        await this.client.forwardMessages(destChatId, {
          messages: [originalMessage.id],
          fromPeer: sourceChat,
        })
      );
      
      return ok();
      
    } catch (error) {
      Utils.log(`❌ Copy message error: ${error.message}`);
      return { success: false, error: error.message };
    }
  }

  // ================= PIC2 FUNCTIONS =================

  /** Lấy message id từ kết quả sendMessage / forwardMessages (GramJS) */
  extractSentMessageIds(sent) {
    const ids = [];
    const push = (m) => {
      if (m != null && m.id != null) ids.push(m.id);
    };
    const pushUpdate = (u) => {
      if (!u) return;
      if (u.message) push(u.message);
      else if (u.className === 'UpdateNewMessage' || u.className === 'UpdateNewChannelMessage') {
        push(u.message);
      }
    };
    if (!sent) return ids;
    if (Array.isArray(sent)) {
      sent.forEach(push);
      return ids;
    }
    if (sent.id != null) {
      push(sent);
      return ids;
    }
    if (Array.isArray(sent.messages)) {
      sent.messages.forEach(push);
      return ids;
    }
    if (Array.isArray(sent.updates)) {
      for (const u of sent.updates) pushUpdate(u);
      return ids;
    }
    if (sent.update) pushUpdate(sent.update);
    return ids;
  }

  async getMeCached() {
    if (!this.me) {
      this.me = await this.client.getMe();
    }
    return this.me;
  }

  /** Sender cho pic2: tin outgoing (setforward, tự gửi) thường không có message.sender */
  async resolvePic2Sender(message, forceBot = false) {
    if (forceBot) {
      return this.getMeCached();
    }
    if (message.sender) {
      return message.sender;
    }
    if (typeof message.getSender === 'function') {
      try {
        const sender = await message.getSender();
        if (sender) return sender;
      } catch (_e) {
        /* ignore */
      }
    }
    const me = await this.getMeCached();
    const myId = Utils.normalizeUserId(me?.id);
    const sid = Utils.getMessageSenderUserId(message);
    if (myId && sid === myId) {
      return me;
    }
    if (message.out) {
      return me;
    }
    if (sid) {
      return { id: sid };
    }
    return null;
  }

  /** Pic2: lấy rule khớp sender (hỗ trợ self/me và ID nhóm -100… / -…) */
  findPic2RuleForSender(chatId, sender, botUser) {
    const rules = Utils.getPic2RulesForGroup(this.settings, chatId);
    return rules.find(
      (r) =>
        r &&
        r.enabled &&
        Utils.getPic2RuleTargets(r).some((t) => Utils.isTargetUser(sender, t, botUser))
    );
  }

  /** Pic2 trả lời ảnh do chính userbot gửi: xóa tin reply sau vài giây (đủ để các bot khác trong nhóm kịp nhận update). */
  schedulePic2ReplyDelete(chatId, messageId, delayMs = 1000) {
    if (!messageId) return;
    setTimeout(async () => {
      try {
        await this.client.deleteMessages(chatId, [messageId], { revoke: true });
        Utils.log(`🗑️ Pic2: đã xóa tin "x" ${chatId}/${messageId}`);
      } catch (error) {
        Utils.log(`⚠️ Pic2: không xóa được tin "x" ${chatId}/${messageId}: ${error.message}`);
      }
    }, delayMs);
  }

  /** Gửi reply pic2 cho một tin ảnh (dùng chung event + setforward) */
  async applyPic2Reply(message, options = {}) {
    const chatId = Utils.getMessageChatId(message) || String(options.chatId || '');
    if (!chatId || !message?.id || !Utils.hasPhoto(message)) {
      return false;
    }

    const rules = Utils.getPic2RulesForGroup(this.settings, chatId);
    if (!rules.length) {
      return false;
    }

    if (Utils.shouldSkipPic2DueToCaption(message)) {
      Utils.log(`⏭️ Pic2: bỏ qua ảnh caption "x"/"0" (chat ${chatId}, msg ${message.id})`);
      return false;
    }

    const me = await this.getMeCached();
    const sender = await this.resolvePic2Sender(message, options.forceBot === true);
    if (!sender) {
      Utils.log(`⚠️ Pic2: không xác định được sender (chat ${chatId}, msg ${message.id})`);
      return false;
    }

    const pic2Config = this.findPic2RuleForSender(chatId, sender, me);
    if (!pic2Config) {
      if (options.logMismatch) {
        Utils.log(
          `⚠️ Pic2: không khớp rule (chat ${chatId}, sender ${Utils.normalizeUserId(sender.id)})`
        );
      }
      return false;
    }

    const pic2Keys = Utils.getAlternateGroupIds(chatId).map((gid) => `pic2_${gid}_${message.id}`);
    if (pic2Keys.some((k) => this.processedMessages.has(k))) {
      return false;
    }
    for (const k of pic2Keys) this.processedMessages.set(k, Date.now());

    const replySent = await this.client.sendMessage(chatId, {
      message: pic2Config.replyMessage,
      replyTo: message.id,
    });
    const myId = Utils.normalizeUserId(me?.id);
    if (myId && Utils.normalizeUserId(sender.id) === myId) {
      this.schedulePic2ReplyDelete(chatId, replySent?.id);
    }

    const userDisplay = sender.username ? `@${sender.username}` : `ID: ${Utils.normalizeUserId(sender.id)}`;
    const via = options.forceBot ? ' (setforward)' : '';
    Utils.log(
      `📸 Pic2 reply${via}: ${userDisplay} trong ${chatId} -> "${pic2Config.replyMessage}"`
    );
    return true;
  }

  /** Sau setforward: kích pic2 ở nhóm đích — ép sender = bot, fallback lấy tin vừa gửi */
  async triggerPic2ForForwardedPhotos(destGroupId, photoMessageIds) {
    const destId = String(destGroupId);
    const rules = Utils.getPic2RulesForGroup(this.settings, destId);
    if (!rules.some((r) => r && r.enabled)) {
      Utils.log(`⏭️ Pic2 setforward: không có rule cho nhóm ${destId}`);
      return;
    }

    await this.getMeCached();

    let ids = [...(photoMessageIds || [])];
    if (!ids.length) {
      try {
        await new Promise((r) => setTimeout(r, 700));
        const recent = await this.client.getMessages(destGroupId, { limit: 15 });
        const myId = Utils.normalizeUserId(this.me?.id);
        for (const m of recent) {
          if (!m?.id || !Utils.hasPhoto(m)) continue;
          const sid = Utils.getMessageSenderUserId(m);
          if (myId && sid && sid !== myId && !m.out) continue;
          ids.push(m.id);
          break;
        }
      } catch (e) {
        Utils.log(`⚠️ Pic2 setforward fallback fetch: ${e.message}`);
      }
    }

    if (!ids.length) {
      Utils.log(`⚠️ Pic2 setforward: không lấy được message id ảnh ở ${destId}`);
      return;
    }

    Utils.log(`📸 Pic2 setforward: thử ${ids.length} tin ở ${destId} (ids: ${ids.join(', ')})`);

    for (const msgId of ids) {
      try {
        const fetched = await this.client.getMessages(destGroupId, { ids: [msgId] });
        const message = Array.isArray(fetched) ? fetched[0] : fetched;
        if (!message) continue;
        if (Utils.isMediaGroup(message) && Utils.hasPhoto(message)) {
          this.schedulePic2AlbumReply(message, {
            chatId: destId,
            forceBot: true,
            logMismatch: true,
          });
          continue;
        }
        await this.applyPic2Reply(message, {
          chatId: destId,
          forceBot: true,
          logMismatch: true,
        });
      } catch (e) {
        Utils.log(`⚠️ Pic2 setforward msg ${msgId}: ${e.message}`);
      }
    }
  }

  /** Gom ảnh album quanh một tin (album tối đa 10). */
  async fetchPic2AlbumMessages(chatId, groupedId, aroundMessageId) {
    const byId = new Map();
    const take = (msgs) => {
      for (const m of Utils.albumPhotosOf(msgs, groupedId)) byId.set(m.id, m);
    };
    try {
      take(
        await this.client.getMessages(chatId, {
          limit: 30,
          offsetId: aroundMessageId,
          addOffset: -15,
        })
      );
    } catch (error) {
      Utils.log(`⚠️ Pic2 album fetch: ${error.message}`);
    }
    if (byId.size < 2) {
      try {
        take(await this.client.getMessages(chatId, { limit: 40 }));
      } catch (error) {
        Utils.log(`⚠️ Pic2 album recent: ${error.message}`);
      }
    }
    return Array.from(byId.values()).sort((a, b) => a.id - b.id);
  }

  pic2AlbumDoneKey(chatId, groupedId) {
    return `pic2album_${chatId}_${String(groupedId)}`;
  }

  markPic2AlbumPhotosDone(chatId, photos) {
    for (const photo of photos || []) {
      if (photo?.id == null) continue;
      for (const gid of Utils.getAlternateGroupIds(chatId)) {
        this.processedMessages.set(`pic2_${gid}_${photo.id}`, Date.now());
      }
    }
  }

  /** Album: chờ tin cuối rồi reply một lần vào ảnh đầu của album. */
  schedulePic2AlbumReply(message, options = {}) {
    const chatId = Utils.getMessageChatId(message) || String(options.chatId || '');
    if (!chatId || !message?.id || !Utils.isMediaGroup(message)) return;
    if (this.processedMessages.has(this.pic2AlbumDoneKey(chatId, message.groupedId))) return;
    if (!this.pic2AlbumPending) this.pic2AlbumPending = new Map();
    const key = `${chatId}_${String(message.groupedId)}`;
    const prev = this.pic2AlbumPending.get(key);
    if (prev?.timer) clearTimeout(prev.timer);
    const entry = {
      chatId,
      groupedId: message.groupedId,
      aroundId: message.id,
      seed: message,
      options,
      timer: null,
    };
    entry.timer = setTimeout(() => {
      this.pic2AlbumPending.delete(key);
      this.flushPic2AlbumReply(entry).catch((error) => {
        Utils.log(`❌ Pic2 album: ${error.message}`);
      });
    }, 800);
    this.pic2AlbumPending.set(key, entry);
  }

  async flushPic2AlbumReply(entry) {
    let photos = await this.fetchPic2AlbumMessages(entry.chatId, entry.groupedId, entry.aroundId);
    if (photos.length < 2) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      photos = await this.fetchPic2AlbumMessages(entry.chatId, entry.groupedId, entry.aroundId);
    }
    if (!photos.length && entry.seed && Utils.hasPhoto(entry.seed)) {
      photos = [entry.seed];
    }
    const albumKey = this.pic2AlbumDoneKey(entry.chatId, entry.groupedId);
    if (this.processedMessages.has(albumKey)) return;
    if (photos.some((photo) => Utils.shouldSkipPic2DueToCaption(photo))) {
      this.processedMessages.set(albumKey, Date.now());
      this.markPic2AlbumPhotosDone(entry.chatId, photos);
      Utils.log(
        `⏭️ Pic2: bỏ qua album caption "x"/"0" (chat ${entry.chatId}, album ${String(entry.groupedId)})`
      );
      return;
    }
    const target = Utils.pic2AlbumReplyTarget(photos);
    if (!target) return;
    Utils.log(
      `📸 Pic2 album ${entry.chatId}/${String(entry.groupedId)}: ${photos.length} ảnh, reply một lần vào msg ${target.id}`
    );
    const replied = await this.applyPic2Reply(target, {
      ...(entry.options || {}),
      chatId: entry.chatId,
    });
    this.processedMessages.set(albumKey, Date.now());
    if (replied) this.markPic2AlbumPhotosDone(entry.chatId, photos);
  }

  // Kiểm tra và xử lý pic2 message (tin nhắn mới từ event)
  async checkPic2Message(message) {
    try {
      if (!this.settings.pic2Settings || Object.keys(this.settings.pic2Settings).length === 0) {
        return;
      }
      const chatId = Utils.getMessageChatId(message);
      if (!chatId || !Utils.getPic2RulesForGroup(this.settings, chatId).length) {
        return;
      }
      if (Utils.isMediaGroup(message) && Utils.hasPhoto(message)) {
        this.schedulePic2AlbumReply(message);
        return;
      }
      await this.applyPic2Reply(message);
    } catch (error) {
      Utils.log(`❌ Lỗi khi xử lý pic2: ${error.message}`);
    }
  }

  // ——— Pic3 / Pic4: ảnh từ nhóm A → nhóm B sau khi AI xác nhận loại ảnh ———

  picKind(kindKey) {
    return PIC_FORWARD_KINDS[kindKey];
  }

  picFwdGroupKey(kind, groupId) {
    return Object.keys(this.settings[kind.settingsKey] || {}).find((gid) =>
      Utils.getAlternateGroupIds(groupId).includes(gid)
    );
  }

  async handlePicFwdCommand(kindKey, args, chatId, messageId) {
    const kind = this.picKind(kindKey);
    const c = kind.cmd;
    const action = (args[0] || '').toLowerCase();
    if (!action || action === 'help') {
      await this.sendReply(
        chatId,
        messageId,
        [
          `${kind.emoji} ${kind.label} (👑 admin): ảnh ${kind.what} từ nhóm A sang nhóm B`,
          `/${c} on [nhóm A] [nhóm B] [id1,id2,@user] [caption riêng]`,
          `/${c} list [nhóm A]`,
          `/${c} off [nhóm A] [ruleId|số]  |  /${c} off all [nhóm A]`,
          `/${c} add [nhóm A] [ruleId|số] [id1,id2,@user] — thêm id vào rule (giữ số thứ tự trong ngày)`,
          `/${c} del [nhóm A] [ruleId|số] [id1,id2,@user] — bớt id khỏi rule`,
          `/${c} seq [nhóm A] [ruleId|số] [N] — đặt số #N tiếp theo (tin sau đó N+1, N+2)`,
          ...(c === 'pic4'
            ? [
                `/${c} nhac — xem phần nhắc QR thiếu đang bật hay tắt`,
                `/${c} nhac on | /${c} nhac off — bật hoặc tắt nhắc QR thiếu (toàn bot, mặc định bật)`,
              ]
            : []),
          ...(c === 'pic3' || c === 'pic5'
            ? [
                c === 'pic3'
                  ? `/${c} to5 [nhóm A] [ruleId|số|all] — đổi rule pic3 → pic5 (giữ id, số #N, allowed)`
                  : `/${c} to3 [nhóm A] [ruleId|số|all] — đổi rule pic5 → pic3 (giữ id, số #N, allowed)`,
              ]
            : []),
          ...(c === 'pic5'
            ? [
                `/${c} noidung [nội dung] — ghi chú VietQR + caption (toàn bot)`,
                `/${c} noidung [nhóm A] [nội dung] — ghi chú theo nhóm A (ưu tiên hơn toàn bot)`,
                `/${c} noidung | /${c} noidung off — tắt ghi chú toàn bot`,
                `/${c} noidung [nhóm A] off — tắt ghi chú nhóm A`,
                ...this.formatPic5QrRemarkHelpLines(),
              ]
            : []),
          `Chỉ id được phép gửi ảnh ở nhóm A mới được xét. AI xem ảnh là ${kind.what} mới gửi.`,
          ...(kind.acceptsText
            ? [`Cũng xét tin text là ${kind.textWhat} (số TK + ngân hàng + tên chủ TK): AI xác nhận thì gửi lại nguyên văn.`]
            : []),
          'Caption gửi sang B = caption gốc + caption riêng + số thứ tự (#N, reset về 1 lúc 0h giờ VN mỗi ngày). Gửi xong thả ❤ vào tin ở nhóm A.',
          ...(c === 'pic3' || c === 'pic5'
            ? ['Tin ghim số ảnh chỉ hiện khi /pin on đúng id nhóm. Gửi tin ghim lúc ảnh đầu tiên trong ngày, và gửi tin mới rồi ghim lại lúc 0h giờ VN.']
            : []),
          ...(c === 'pic5'
            ? ['Pic5: thêm dòng ghi chú noidung vào caption (cùng nội dung addInfo trên VietQR).']
            : []),
        ].join('\n')
      );
      return;
    }
    const rest = args.slice(1);
    if (action === 'on') return this.handlePicFwdOnCommand(kindKey, rest, chatId, messageId);
    if (action === 'off') return this.handlePicFwdOffCommand(kindKey, rest, chatId, messageId);
    if (action === 'list') return this.handlePicFwdListCommand(kindKey, rest, chatId, messageId);
    if (action === 'add' || action === 'del') {
      return this.handlePicFwdEditIdsCommand(kindKey, action, rest, chatId, messageId);
    }
    if (action === 'seq') {
      return this.handlePicFwdSeqCommand(kindKey, rest, chatId, messageId);
    }
    if (kindKey === 'pic4' && (action === 'nhac' || action === 'nhắc' || action === 'remind')) {
      return this.handlePic4RemindCommand(rest, chatId, messageId);
    }
    if ((kindKey === 'pic3' && action === 'to5') || (kindKey === 'pic5' && action === 'to3')) {
      return this.handlePicFwdConvertCommand(kindKey, action, rest, chatId, messageId);
    }
    if (kindKey === 'pic5' && action === 'noidung') {
      return this.handlePic5NoiDungCommand(rest, chatId, messageId);
    }
    await this.sendReply(
      chatId,
      messageId,
      `❗ Gõ /${c} để xem hướng dẫn, hoặc: /${c} on | off | list | add | del | seq` +
        (c === 'pic3' || c === 'pic5' ? ` | to${c === 'pic3' ? '5' : '3'}` : '') +
        (c === 'pic5' ? ' | noidung' : '') +
        (c === 'pic4' ? ' | nhac on | nhac off' : '')
    );
  }

  formatPic5QrRemarkHelpLines() {
    const lines = [`Ghi chú toàn bot: ${this.getPic5QrRemark() || '(trống)'}`];
    const byGroup = this.settings.pic5QrRemarksByGroup || {};
    const entries = Object.entries(byGroup)
      .map(([gid, text]) => [gid, String(text || '').trim()])
      .filter(([, text]) => text);
    if (!entries.length) {
      lines.push('Ghi chú theo nhóm A: (không)');
      return lines;
    }
    lines.push('Ghi chú theo nhóm A:');
    for (const [gid, text] of entries.slice(0, 20)) {
      lines.push(`- ${gid}: ${text}`);
    }
    if (entries.length > 20) lines.push(`… (+${entries.length - 20} nhóm)`);
    return lines;
  }

  /** Ghi chú VietQR/caption: ưu tiên theo nhóm A, không thì toàn bot. */
  getPic5QrRemark(groupId) {
    const byGroup = this.settings.pic5QrRemarksByGroup || {};
    if (groupId != null && groupId !== '') {
      const alts = new Set(Utils.getAlternateGroupIds(groupId).map(String));
      for (const [gid, text] of Object.entries(byGroup)) {
        if (!alts.has(String(gid))) continue;
        const v = String(text || '').trim();
        if (v) return v;
      }
    }
    return String(this.settings.pic5QrRemark || '').trim();
  }

  /** Caption pic5 = caption pic3 + dòng noidung (nếu có, tránh trùng caption gốc). */
  buildPic5FwdCaption(original, ruleCaption, seq, remark, maxLen = 1024) {
    const note = String(remark || '').trim();
    const orig = String(original || '');
    const parts = [ruleCaption];
    if (note && !orig.includes(note)) parts.push(note);
    const custom = parts
      .map((s) => String(s || '').trim())
      .filter(Boolean)
      .join('\n');
    return Utils.buildPic3Caption(original, custom, seq, maxLen);
  }

  /**
   * /pic5 noidung [nội dung] — toàn bot
   * /pic5 noidung [nhóm A] [nội dung] — theo nhóm A
   * Trống / off = tắt (toàn bot hoặc nhóm A).
   */
  async handlePic5NoiDungCommand(args, chatId, messageId) {
    const tokens = (args || []).map((s) => String(s || '').trim()).filter(Boolean);
    const groupId = tokens[0] && /^-?\d+$/.test(tokens[0]) ? tokens[0] : null;
    const raw = (groupId ? tokens.slice(1) : tokens).join(' ').trim();

    if (groupId) {
      if (!this.settings.pic5QrRemarksByGroup) this.settings.pic5QrRemarksByGroup = {};
      const map = this.settings.pic5QrRemarksByGroup;
      if (!raw || /^off$/i.test(raw)) {
        delete map[groupId];
        for (const alt of Utils.getAlternateGroupIds(groupId)) {
          delete map[String(alt)];
        }
        if (!Object.keys(map).length) delete this.settings.pic5QrRemarksByGroup;
        Utils.saveSettings(this.settings);
        await this.sendReply(
          chatId,
          messageId,
          `✅ Đã tắt ghi chú VietQR pic5 cho nhóm A \`${groupId}\`.`
        );
        return;
      }
      map[groupId] = raw;
      Utils.saveSettings(this.settings);
      await this.sendReply(
        chatId,
        messageId,
        `✅ Ghi chú VietQR pic5 nhóm A \`${groupId}\` (QR + caption):\n${raw}`
      );
      return;
    }

    if (!raw || /^off$/i.test(raw)) {
      delete this.settings.pic5QrRemark;
      Utils.saveSettings(this.settings);
      await this.sendReply(chatId, messageId, '✅ Đã tắt ghi chú VietQR (pic5 noidung toàn bot).');
      return;
    }
    this.settings.pic5QrRemark = raw;
    Utils.saveSettings(this.settings);
    await this.sendReply(chatId, messageId, `✅ Ghi chú VietQR pic5 toàn bot (QR + caption):\n${raw}`);
  }

  /**
   * /pic3 to5 [nhóm A] [ruleId|số|all] — chuyển rule pic3 → pic5
   * /pic5 to3 [nhóm A] [ruleId|số|all] — chuyển rule pic5 → pic3
   * Giữ nguyên id, dest, allowed, caption, counter/sent/freeSeqs (picLinks vẫn khớp ruleId).
   */
  async handlePicFwdConvertCommand(kindKey, action, args, chatId, messageId) {
    const fromKey = kindKey;
    const toKey = action === 'to5' ? 'pic5' : 'pic3';
    const from = this.picKind(fromKey);
    const to = this.picKind(toKey);
    const usage = `❗ /${from.cmd} ${action} [nhóm A] [ruleId|số|all]`;
    const [groupId, selector] = args;
    if (!groupId || !/^-?\d+$/.test(groupId) || !selector) {
      await this.sendReply(chatId, messageId, usage);
      return;
    }

    if (!this.settings[from.settingsKey]) this.settings[from.settingsKey] = {};
    if (!this.settings[to.settingsKey]) this.settings[to.settingsKey] = {};

    const fromGid = this.picFwdGroupKey(from, groupId);
    const fromRules = fromGid ? this.settings[from.settingsKey][fromGid] : null;
    if (!Array.isArray(fromRules) || !fromRules.length) {
      await this.sendReply(chatId, messageId, `❌ Không có rule ${from.cmd} cho nhóm \`${groupId}\``);
      return;
    }

    let picked = [];
    if (String(selector).toLowerCase() === 'all') {
      picked = [...fromRules];
    } else {
      let rule = fromRules.find((r) => r.id === selector);
      if (!rule && /^\d+$/.test(selector)) rule = fromRules[parseInt(selector, 10) - 1];
      if (!rule) {
        await this.sendReply(chatId, messageId, `❌ Không thấy rule \`${selector}\` ${from.cmd} trong nhóm \`${groupId}\``);
        return;
      }
      picked = [rule];
    }

    const toGid =
      this.picFwdGroupKey(to, groupId) ||
      fromGid ||
      String(groupId);
    if (!Array.isArray(this.settings[to.settingsKey][toGid])) {
      this.settings[to.settingsKey][toGid] = [];
    }
    const destList = this.settings[to.settingsKey][toGid];
    const moved = [];
    for (const rule of picked) {
      if (destList.some((r) => r.id === rule.id)) {
        await this.sendReply(
          chatId,
          messageId,
          `❌ Rule \`${rule.id}\` đã có trong ${to.cmd} nhóm \`${toGid}\` — bỏ qua`
        );
        continue;
      }
      const idx = fromRules.indexOf(rule);
      if (idx >= 0) fromRules.splice(idx, 1);
      destList.push(rule);
      moved.push(rule.id);
    }

    if (!fromRules.length && fromGid) {
      delete this.settings[from.settingsKey][fromGid];
    }
    Utils.saveSettings(this.settings);

    if (!moved.length) {
      await this.sendReply(chatId, messageId, `⚠️ Không chuyển được rule nào (${from.cmd} → ${to.cmd})`);
      return;
    }
    await this.sendReply(
      chatId,
      messageId,
      `✅ Đã đổi ${moved.length} rule ${from.cmd} → ${to.cmd} (nhóm A \`${groupId}\`):\n` +
        moved.map((id) => `• \`${id}\``).join('\n') +
        `\nGiữ nguyên id người gửi, caption, số #N trong ngày.`
    );
    Utils.log(`🔁 ${from.label}→${to.label}: group=${groupId} rules=${moved.join(',')}`);
    this.schedulePicFwdPinUpdate(groupId);
  }

  /** /picN add|del [nhóm A] [ruleId|số] [id1,id2,@user] — sửa danh sách id, giữ nguyên số thứ tự */
  async handlePicFwdEditIdsCommand(kindKey, action, args, chatId, messageId) {
    const kind = this.picKind(kindKey);
    const usage = `❗ /${kind.cmd} ${action} [nhóm A] [ruleId|số] [id1,id2,@user]`;
    const [groupId, selector, idsRaw] = args;
    if (!groupId || !/^-?\d+$/.test(groupId) || !selector || !idsRaw) {
      await this.sendReply(chatId, messageId, usage);
      return;
    }
    const ids = Utils.parsePic3Ids(idsRaw);
    if (ids.error) {
      await this.sendReply(chatId, messageId, `❌ ${ids.error}\n${usage}`);
      return;
    }
    const key = this.picFwdGroupKey(kind, groupId);
    const rules = key ? this.settings[kind.settingsKey][key] : null;
    if (!Array.isArray(rules) || !rules.length) {
      await this.sendReply(chatId, messageId, `❌ Không có rule ${kind.cmd} cho nhóm \`${groupId}\``);
      return;
    }
    let rule = rules.find((r) => r.id === selector);
    if (!rule && /^\d+$/.test(selector)) rule = rules[parseInt(selector, 10) - 1];
    if (!rule) {
      await this.sendReply(chatId, messageId, `❌ Không thấy rule \`${selector}\` trong nhóm \`${groupId}\``);
      return;
    }

    const current = Array.isArray(rule.allowed) ? rule.allowed : [];
    if (action === 'add') {
      const have = new Set(current.map((t) => t.toLowerCase()));
      const added = ids.allowed.filter((t) => !have.has(t.toLowerCase()));
      rule.allowed = [...current, ...added];
      Utils.saveSettings(this.settings);
      await this.sendReply(
        chatId,
        messageId,
        `✅ Rule \`${rule.id}\`: thêm ${added.length ? added.join(', ') : '(không có id mới)'}\nId được phép: ${rule.allowed.join(', ')}`
      );
      return;
    }

    const drop = new Set(ids.allowed.map((t) => t.toLowerCase()));
    const kept = current.filter((t) => !drop.has(t.toLowerCase()));
    if (!kept.length) {
      await this.sendReply(
        chatId,
        messageId,
        `❌ Không thể bỏ hết id. Dùng /${kind.cmd} off ${groupId} ${rule.id} nếu muốn xoá rule`
      );
      return;
    }
    const removed = current.length - kept.length;
    rule.allowed = kept;
    Utils.saveSettings(this.settings);
    await this.sendReply(
      chatId,
      messageId,
      `✅ Rule \`${rule.id}\`: bỏ ${removed} id\nId được phép: ${rule.allowed.join(', ')}`
    );
  }

  /** /picN seq [nhóm A] [ruleId|số] [N] — tin tiếp theo nhận #N, rồi N+1, N+2. */
  async handlePicFwdSeqCommand(kindKey, args, chatId, messageId) {
    const kind = this.picKind(kindKey);
    const usage = `❗ /${kind.cmd} seq [nhóm A] [ruleId|số] [N]`;
    const [groupId, selector, seqRaw] = args;
    if (!groupId || !/^-?\d+$/.test(groupId) || !selector || seqRaw == null) {
      await this.sendReply(chatId, messageId, usage);
      return;
    }
    if (!/^\d+$/.test(String(seqRaw)) || parseInt(seqRaw, 10) < 1) {
      await this.sendReply(chatId, messageId, `❌ N phải là số nguyên >= 1\n${usage}`);
      return;
    }
    const next = parseInt(seqRaw, 10);
    const key = this.picFwdGroupKey(kind, groupId);
    const rules = key ? this.settings[kind.settingsKey][key] : null;
    if (!Array.isArray(rules) || !rules.length) {
      await this.sendReply(chatId, messageId, `❌ Không có rule ${kind.cmd} cho nhóm \`${groupId}\``);
      return;
    }
    let rule = rules.find((r) => r.id === selector);
    if (!rule && /^\d+$/.test(selector)) rule = rules[parseInt(selector, 10) - 1];
    if (!rule) {
      await this.sendReply(chatId, messageId, `❌ Không thấy rule \`${selector}\` trong nhóm \`${groupId}\``);
      return;
    }
    Utils.setPicFwdNextSeq(rule, next);
    Utils.saveSettings(this.settings);
    await this.sendReply(
      chatId,
      messageId,
      `✅ Rule \`${rule.id}\`: tin tiếp theo sẽ là #${next}, rồi #${next + 1}, #${next + 2}`
    );
    Utils.log(`🔢 ${kind.label} seq ${rule.id}: tin tiếp theo #${next}`);
    this.schedulePicFwdPinUpdate(groupId);
  }

  async handlePicFwdOnCommand(kindKey, args, chatId, messageId) {
    const kind = this.picKind(kindKey);
    const parsed = Utils.parsePic3OnArgs(args);
    if (parsed.error) {
      await this.sendReply(
        chatId,
        messageId,
        `❌ ${parsed.error}\n/${kind.cmd} on [nhóm A] [nhóm B] [id1,id2,@user] [caption riêng]`
      );
      return;
    }
    if (!Utils.hasVisionLlmKey()) {
      await this.sendReply(
        chatId,
        messageId,
        `❌ Thiếu OPENROUTER_API_KEY hoặc OPENAI_API_KEY trong .env nên không kiểm tra được ảnh ${kind.what}`
      );
      return;
    }
    if (!this.settings[kind.settingsKey]) this.settings[kind.settingsKey] = {};
    const list = this.settings[kind.settingsKey][parsed.sourceGroupId] || [];
    const rule = {
      id: Utils.newPic2RuleId(),
      enabled: true,
      destGroupId: parsed.destGroupId,
      allowed: parsed.allowed,
      caption: parsed.caption,
      counter: 0,
    };
    list.push(rule);
    this.settings[kind.settingsKey][parsed.sourceGroupId] = list;
    Utils.saveSettings(this.settings);
    await this.sendReply(
      chatId,
      messageId,
      [
        `✅ Đã thêm rule ${kind.cmd}`,
        `Nhóm A: \`${parsed.sourceGroupId}\``,
        `Nhóm B: \`${parsed.destGroupId}\``,
        `Id được phép: ${parsed.allowed.join(', ')}`,
        `Caption riêng: ${parsed.caption || '(không)'}`,
        `Rule ID: \`${rule.id}\``,
      ].join('\n')
    );
    Utils.log(`🟢 ${kind.label} thêm rule ${rule.id}: ${parsed.sourceGroupId} → ${parsed.destGroupId}`);
    this.schedulePicFwdPinUpdate(parsed.sourceGroupId);
  }

  async handlePicFwdOffCommand(kindKey, args, chatId, messageId) {
    const kind = this.picKind(kindKey);
    const isAll = (args[0] || '').toLowerCase() === 'all';
    const groupId = isAll ? args[1] : args[0];
    const selector = isAll ? null : args[1] || null;
    if (!groupId || !/^-?\d+$/.test(groupId)) {
      await this.sendReply(
        chatId,
        messageId,
        `❗ /${kind.cmd} off [nhóm A] [ruleId|số]  hoặc  /${kind.cmd} off all [nhóm A]`
      );
      return;
    }
    const key = this.picFwdGroupKey(kind, groupId);
    const rules = key ? this.settings[kind.settingsKey][key] : null;
    if (!Array.isArray(rules) || !rules.length) {
      await this.sendReply(chatId, messageId, `❌ Không có rule ${kind.cmd} cho nhóm \`${groupId}\``);
      return;
    }
    if (!selector) {
      delete this.settings[kind.settingsKey][key];
      Utils.saveSettings(this.settings);
      await this.sendReply(chatId, messageId, `✅ Đã xóa toàn bộ ${kind.cmd} của nhóm \`${groupId}\``);
      this.schedulePicFwdPinUpdate(groupId);
      return;
    }
    let idx = rules.findIndex((r) => r.id === selector);
    if (idx === -1 && /^\d+$/.test(selector)) {
      const n = parseInt(selector, 10);
      if (n >= 1 && n <= rules.length) idx = n - 1;
    }
    if (idx === -1) {
      await this.sendReply(chatId, messageId, `❌ Không thấy rule \`${selector}\` trong nhóm \`${groupId}\``);
      return;
    }
    rules.splice(idx, 1);
    if (!rules.length) delete this.settings[kind.settingsKey][key];
    Utils.saveSettings(this.settings);
    await this.sendReply(chatId, messageId, `✅ Đã xóa rule ${kind.cmd} trong nhóm \`${groupId}\``);
    this.schedulePicFwdPinUpdate(groupId);
  }

  async handlePicFwdListCommand(kindKey, args, chatId, messageId) {
    const kind = this.picKind(kindKey);
    try {
      let entries = Object.entries(this.settings[kind.settingsKey] || {}).filter(
        ([, rules]) => Array.isArray(rules) && rules.length
      );
      if (args[0]) {
        const alts = Utils.getAlternateGroupIds(args[0]);
        entries = entries.filter(([gid]) => alts.includes(gid));
      }
      if (!entries.length) {
        await this.sendReply(chatId, messageId, `📝 Chưa có cấu hình ${kind.cmd} nào`);
        return;
      }
      const columns = [
        { title: '#', max: 3 },
        { title: 'Rule', max: 8 },
        { title: 'Nhóm B', max: 22 },
        { title: 'Người dùng', max: 18 },
        { title: 'User / ID', max: 50 },
        { title: 'Caption', max: 18 },
        { title: 'Hôm nay', max: 8 },
      ];
      const blocks = [];
      for (const [gid, rules] of entries) {
        const groupName = await this.getGroupName(gid);
        const rows = [];
        for (let i = 0; i < rules.length; i++) {
          const r = rules[i];
          const users = await this.userCells(r.allowed || []);
          rows.push([
            i + 1,
            r.id,
            await this.groupCell(r.destGroupId),
            users.names,
            users.contacts,
            r.caption || '-',
            Utils.picFwdCounterToday(r),
          ]);
        }
        blocks.push(
          ...Utils.buildTableMessages({
            title: `${kind.emoji} ${kind.label} | Nhóm A: ${groupName} (${gid})`,
            columns,
            rows,
          })
        );
      }
      await this.sendHtmlMessages(chatId, messageId, Utils.packHtmlBlocks(blocks));
    } catch (error) {
      Utils.log(`❌ Lỗi list ${kind.cmd}: ${error.message}`);
      await this.sendReply(chatId, messageId, '❌ Có lỗi xảy ra khi xem danh sách');
    }
  }

  async checkPicFwdMessages(message) {
    for (const kindKey of Object.keys(PIC_FORWARD_KINDS)) {
      await this.checkPicFwdMessage(kindKey, message);
    }
  }

  async checkPicFwdMessage(kindKey, message) {
    const kind = this.picKind(kindKey);
    try {
      const all = this.settings[kind.settingsKey];
      if (!all || !Object.keys(all).length) return;
      const isPhoto = Utils.hasPhoto(message);
      if (!isPhoto) {
        if (!kind.acceptsText) return;
        const rawText = message.message || message.text || '';
        const looks = Utils.looksLikeTransferInfoText(rawText);
        if (!looks && !(kind.renderVietQr && Utils.parseTransferInfoForVietQr(rawText))) return;
      }
      const chatId = Utils.getMessageChatId(message);
      if (!chatId) return;
      if (message.out && this.isPicFwdOutbound(chatId)) return;
      const rules = Utils.getPicFwdRulesForGroup(this.settings, kind.settingsKey, chatId).filter(
        (r) => r && r.enabled
      );
      if (!rules.length) return;
      if (Utils.shouldSkipPic2DueToCaption(message)) return;

      const sender = await this.resolvePic2Sender(message);
      if (!sender) return;
      const me = await this.getMeCached();
      const rule = rules.find((r) =>
        (r.allowed || []).some((token) => Utils.isTargetUser(sender, token, me))
      );
      if (!rule) return;

      const key = `${kindKey}_${chatId}_${message.id}`;
      if (this.processedMessages.has(key)) return;
      this.processedMessages.set(key, Date.now());

      const prev = this.picFwdQueues.get(rule.id) || Promise.resolve();
      const job = prev
        .catch(() => {})
        .then(() =>
          isPhoto
            ? this.forwardPicFwdPhoto(kindKey, message, chatId, rule)
            : this.forwardPicFwdText(kindKey, message, chatId, rule)
        );
      this.picFwdQueues.set(rule.id, job);
      await job;
      if (this.picFwdQueues.get(rule.id) === job) this.picFwdQueues.delete(rule.id);
    } catch (error) {
      Utils.log(`❌ Lỗi ${kind.cmd}: ${error.message}`);
    }
  }

  async extractPic5InfoFromPhoto(buffer, mime, message, preQr = null) {
    const captionAmount = Utils.parseVndAmount(message.message || message.text || '');
    const qr = preQr || (buffer ? Utils.decodeVietQr(buffer) : null);
    let ai = null;
    let deferNameAi = false;
    if (Utils.isDecodedVietQrEnough(qr) && String(qr.name || '').trim()) {
      Utils.log('⚡ Pic5: decode VietQR đủ STK/NH/tên → bỏ extract AI');
    } else if (Utils.isDecodedVietQrEnough(qr) && !String(qr.name || '').trim()) {
      // Gửi QR ngay, lấy tên AI sau rồi edit — tránh chờ ~10s trước khi gửi.
      deferNameAi = true;
      Utils.log('⚡ Pic5: QR đủ STK/NH thiếu tên → gửi trước, AI tên chạy nền');
    } else {
      ai = await Utils.extractTransferInfoOpenAI({
        apiKey: config.openaiApiKey,
        model: config.openaiModel,
        imageBuffer: buffer,
        mime,
        role: 'qr',
        tag: 'Pic5',
      });
    }
    return { ...Utils.mergeQrInfo({ ai, qr, captionAmount }), deferNameAi };
  }

  /** Sau khi Pic5 đã gửi: AI đọc tên → tạo lại VietQR + edit tin. */
  async fillPic5NameAfterSend({
    buffer,
    mime,
    chatId,
    rule,
    seq,
    destMessageId,
    seedInfo,
    originalText,
  }) {
    try {
      const ai = await Utils.extractTransferInfoOpenAI({
        apiKey: config.openaiApiKey,
        model: config.openaiModel,
        imageBuffer: buffer,
        mime,
        role: 'qr',
        tag: 'Pic5',
      });
      const name = ai && String(ai.name || '').trim();
      if (!name) {
        Utils.log(`⚡ Pic5 #${seq}: AI không đọc được tên, giữ QR đã gửi`);
        return;
      }
      const nextInfo = { ...(seedInfo || {}), name };
      const built = await Utils.buildVietQrPng(nextInfo);
      if (!built.ok) {
        Utils.log(`⚠️ Pic5 #${seq}: có tên nhưng không tạo lại VietQR (${built.reason})`);
        return;
      }
      const caption = this.buildPic5FwdCaption(
        originalText,
        rule.caption,
        seq,
        nextInfo.remark || this.getPic5QrRemark(chatId)
      );
      const { CustomFile } = require('telegram/client/uploads');
      const file = new CustomFile('pic5.png', built.buffer.length, '', built.buffer);
      this.markPicFwdOutbound(rule.destGroupId);
      await this.client.editMessage(rule.destGroupId, {
        message: destMessageId,
        file,
        text: caption,
      });
      const record = this.picLinks.find(
        (r) => r.ruleId === rule.id && r.destMessageId === destMessageId
      );
      if (record) {
        record.info = { ...(record.info || {}), ...built.info, name };
        Utils.savePicLinks(this.picLinks);
      }
      Utils.log(`⚡ Pic5 #${seq}: đã bổ sung tên ${name}`);
    } catch (error) {
      if (!/MESSAGE_NOT_MODIFIED/i.test(String(error.message))) {
        Utils.log(`⚠️ Pic5 #${seq}: không bổ sung được tên: ${error.message}`);
      }
    }
  }

  async forwardPicFwdPhoto(kindKey, message, chatId, rule) {
    const kind = this.picKind(kindKey);
    let buffer = null;
    try {
      buffer = await this.client.downloadMedia(message, {});
    } catch (error) {
      Utils.log(`⚠️ ${kind.label} không tải được ảnh ${chatId}/${message.id}: ${error.message}`);
      return;
    }
    if (!Buffer.isBuffer(buffer) || !buffer.length) return;

    let mime = 'image/jpeg';
    const docMime = message?.media?.document?.mimeType;
    if (docMime && String(docMime).startsWith('image/')) mime = docMime;

    // Pic4: một lần AI vừa classify vừa extract (tránh 2 round-trip ~20s+).
    let linked = null;
    const qrEarly =
      kindKey === 'pic3' || kind.renderVietQr ? Utils.decodeVietQr(buffer) : null;
    if (kind.linkToPic3) {
      const bill = await Utils.classifyAndExtractVnBillOpenAI({
        imageBuffer: buffer,
        mime,
        tag: kind.label,
      });
      if (!bill || bill.isBill !== true) {
        Utils.log(
          bill && bill.isBill === false
            ? `⏭️ ${kind.label}: ảnh ${chatId}/${message.id} không phải ${kind.what}`
            : `⚠️ ${kind.label}: không phân loại được ảnh ${chatId}/${message.id}, không gửi`
        );
        return;
      }
      try {
        linked = this.matchPicQrFromInfo(rule, chatId, bill.info);
      } catch (error) {
        Utils.log(`⚠️ ${kind.label}: lỗi tìm QR tương ứng: ${error.message}`);
      }
    } else {
      // Pic3/Pic5: nếu decode VietQR local được thì khỏi gọi AI classify.
      let verdict = true;
      if (Utils.isDecodedVietQrEnough(qrEarly)) {
        Utils.log(`⚡ ${kind.label}: decode VietQR OK → bỏ classify AI ${chatId}/${message.id}`);
      } else {
        verdict = await kind.classify({
          apiKey: config.openaiApiKey,
          model: config.openaiModel,
          imageBuffer: buffer,
          mime,
        });
      }
      if (verdict !== true) {
        Utils.log(
          verdict === false
            ? `⏭️ ${kind.label}: ảnh ${chatId}/${message.id} không phải ${kind.what}`
            : `⚠️ ${kind.label}: không phân loại được ảnh ${chatId}/${message.id}, không gửi`
        );
        return;
      }
    }

    let sendBuffer = buffer;
    let sendMime = mime;
    let seedInfo = null;
    let deferPic5NameAi = false;
    if (kind.renderVietQr) {
      seedInfo = await this.extractPic5InfoFromPhoto(buffer, mime, message, qrEarly);
      deferPic5NameAi = Boolean(seedInfo && seedInfo.deferNameAi);
      if (seedInfo) delete seedInfo.deferNameAi;
      const qrRemark = this.getPic5QrRemark(chatId);
      seedInfo = {
        ...(seedInfo || {}),
        remark: (seedInfo && seedInfo.remark) || qrRemark || '',
      };
      const built = await Utils.buildVietQrPng(seedInfo);
      if (built.ok) {
        sendBuffer = built.buffer;
        sendMime = 'image/png';
        seedInfo = { ...(seedInfo || {}), ...built.info };
        Utils.log(
          `🏦 ${kind.label}: VietQR stk=${Utils.maskAccount(seedInfo.account || '')} nh=${seedInfo.bank || '-'} ` +
            `tiền=${seedInfo.amount || '-'} note=${seedInfo.remark || '-'} ← ${chatId}/${message.id}`
        );
      } else {
        // Lỗi tạo QR → gửi ảnh gốc như pic3
        Utils.log(
          `⚠️ ${kind.label}: không tạo được VietQR (${built.reason}), gửi ảnh gốc như pic3 ${chatId}/${message.id}`
        );
      }
    }

    const seq = Utils.nextPicFwdSeq(rule);
    const caption = kind.renderVietQr
      ? this.buildPic5FwdCaption(
          message.message || message.text || '',
          rule.caption,
          seq,
          (seedInfo && seedInfo.remark) || this.getPic5QrRemark(chatId)
        )
      : Utils.buildPic3Caption(message.message || message.text || '', rule.caption, seq);
    let sentMessage = null;
    try {
      const { CustomFile } = require('telegram/client/uploads');
      const ext = sendMime.split('/')[1] || 'jpg';
      const file = new CustomFile(`${kind.cmd}.${ext}`, sendBuffer.length, '', sendBuffer);
      this.markPicFwdOutbound(rule.destGroupId);
      try {
        sentMessage = await this.client.sendFile(rule.destGroupId, {
          file,
          caption,
          ...(linked ? { replyTo: linked.sourceMessageId } : {}),
        });
      } catch (error) {
        if (!linked) throw error;
        Utils.log(`⚠️ ${kind.label}: không reply được QR (${error.message}), gửi không reply`);
        linked = null;
        sentMessage = await this.client.sendFile(rule.destGroupId, { file, caption });
      }
      this.markPicFwdOutbound(rule.destGroupId);
    } catch (error) {
      Utils.log(`❌ ${kind.label} không gửi được sang ${rule.destGroupId}: ${error.message}`);
      return;
    }
    let linkedOk = false;
    if (linked) {
      linked.billedAt = Date.now();
      linked.billId = Array.isArray(sentMessage) ? sentMessage[0]?.id : sentMessage?.id;
      linked.billChatId = String(chatId);
      linked.billMessageId = message.id;
      Utils.savePicLinks(this.picLinks);
      Utils.log(`🔗 ${kind.label} #${seq}: bill reply QR ${linked.sourceGroupId}/${linked.sourceMessageId} (#${linked.seq})`);
      const emoji = this.picLinkReaction();
      if (emoji) {
        linkedOk = true;
        this.reactHeart(Number(linked.sourceGroupId), linked.sourceMessageId, emoji).catch(() => {});
        await this.reactHeart(Number(linked.destGroupId), linked.destMessageId, emoji);
        linked.destOkAt = Date.now();
        Utils.savePicLinks(this.picLinks);
        await this.reactHeart(chatId, message.id, emoji);
      }
      this.notePicLinkDestActivity(chatId);
    }

    Utils.commitPicFwdSeq(rule, seq);
    Utils.saveSettings(this.settings);
    Utils.log(`${kind.emoji} ${kind.label} #${seq}: ${chatId}/${message.id} → ${rule.destGroupId}`);
    this.notePicFwdPinSend(chatId);
    this.notePicFwdPinSend(rule.destGroupId);
    if (!linkedOk) await this.reactHeart(chatId, message.id);

    const sentId = Array.isArray(sentMessage) ? sentMessage[0]?.id : sentMessage?.id;
    if (sentId) {
      Utils.recordPicFwdSent(rule, { seq, destMessageId: sentId, sourceGroupId: chatId, sourceMessageId: message.id });
      Utils.saveSettings(this.settings);
      if (kind.recordLink) this.notePicLinkDestActivity(rule.destGroupId);
    }
    if (sentId && kind.recordLink) {
      this.recordPicLink(rule, chatId, message, sentId, seq, {
        buffer: sendBuffer,
        mime: sendMime,
        seedInfo,
        tag: kind.label,
      }).catch((error) => Utils.log(`⚠️ ${kind.label}: không lưu liên kết QR: ${error.message}`));
    }
    if (sentId && deferPic5NameAi) {
      this.fillPic5NameAfterSend({
        buffer,
        mime,
        chatId,
        rule,
        seq,
        destMessageId: sentId,
        seedInfo,
        originalText: message.message || message.text || '',
      }).catch((error) => Utils.log(`⚠️ Pic5 #${seq}: fill tên lỗi: ${error.message}`));
    }
    if (sentId && kind.lateAmount && !Utils.hasAmountInText(message.message || message.text || '') && !(seedInfo && seedInfo.amount)) {
      await this.registerPicFwdPending(kindKey, message, chatId, rule, sentId, seq);
    }
    if (sentId) {
      try {
        await this.triggerPic2ForForwardedPhotos(rule.destGroupId, [sentId]);
      } catch (error) {
        Utils.log(`⚠️ ${kind.label}: không kích được Pic2 ở ${rule.destGroupId}: ${error.message}`);
      }
    }
  }

  async forwardPicFwdText(kindKey, message, chatId, rule) {
    const kind = this.picKind(kindKey);
    const text = String(message.message || message.text || '').trim();
    if (!text) return;

    const verdict = await kind.classifyText({
      apiKey: config.openaiApiKey,
      model: config.openaiModel,
      text,
    });
    if (verdict !== true) {
      Utils.log(
        verdict === false
          ? `⏭️ ${kind.label}: tin text ${chatId}/${message.id} không phải ${kind.textWhat}`
          : `⚠️ ${kind.label}: không phân loại được tin text ${chatId}/${message.id}, không gửi`
      );
      return;
    }

    if (kind.renderVietQr) {
      const parsed = Utils.parseTransferInfoForVietQr(text);
      if (parsed) {
        const seedInfo = {
          account: parsed.accountNumber,
          name: parsed.accountName,
          bank: parsed.bankName,
          bin: parsed.bankCode,
          amount: parsed.amount > 0 ? parsed.amount : null,
          // Ưu tiên remark trong tin; không có thì dùng /pic5 noidung (nhóm A → toàn bot)
          remark: String(parsed.remark || '').trim() || this.getPic5QrRemark(chatId) || '',
        };
        const built = await Utils.buildVietQrPng(seedInfo);
        if (built.ok) {
          const seq = Utils.nextPicFwdSeq(rule);
          const caption = this.buildPic5FwdCaption(text, rule.caption, seq, seedInfo.remark);
          let sentMessage = null;
          try {
            const { CustomFile } = require('telegram/client/uploads');
            const file = new CustomFile(`${kind.cmd}.png`, built.buffer.length, '', built.buffer);
            this.markPicFwdOutbound(rule.destGroupId);
            sentMessage = await this.client.sendFile(rule.destGroupId, { file, caption });
            this.markPicFwdOutbound(rule.destGroupId);
          } catch (error) {
            Utils.log(`❌ ${kind.label} không gửi được VietQR sang ${rule.destGroupId}: ${error.message}`);
            return;
          }

          Utils.commitPicFwdSeq(rule, seq);
          Utils.saveSettings(this.settings);
          Utils.log(`${kind.emoji} ${kind.label} #${seq} (text→VietQR): ${chatId}/${message.id} → ${rule.destGroupId}`);
          this.notePicFwdPinSend(chatId);
          this.notePicFwdPinSend(rule.destGroupId);
          await this.reactHeart(chatId, message.id);

          const sentId = Array.isArray(sentMessage) ? sentMessage[0]?.id : sentMessage?.id;
          if (sentId) {
            Utils.recordPicFwdSent(rule, { seq, destMessageId: sentId, sourceGroupId: chatId, sourceMessageId: message.id });
            Utils.saveSettings(this.settings);
            if (kind.recordLink) this.notePicLinkDestActivity(rule.destGroupId);
          }
          if (sentId && kind.recordLink) {
            this.recordPicLink(rule, chatId, message, sentId, seq, {
              buffer: built.buffer,
              mime: 'image/png',
              text,
              seedInfo: { ...seedInfo, ...built.info },
              tag: kind.label,
            }).catch((error) => Utils.log(`⚠️ ${kind.label}: không lưu liên kết QR: ${error.message}`));
          }
          if (sentId && kind.lateAmount && !seedInfo.amount) {
            await this.registerPicFwdPending(kindKey, message, chatId, rule, sentId, seq);
          }
          if (sentId) {
            try {
              await this.triggerPic2ForForwardedPhotos(rule.destGroupId, [sentId]);
            } catch (error) {
              Utils.log(`⚠️ ${kind.label}: không kích được Pic2 ở ${rule.destGroupId}: ${error.message}`);
            }
          }
          return;
        }
        Utils.log(
          `⚠️ ${kind.label}: không tạo được VietQR từ text (${built.reason}), gửi text như pic3 ${chatId}/${message.id}`
        );
      } else {
        Utils.log(`⚠️ ${kind.label}: parse text thất bại, gửi text như pic3 ${chatId}/${message.id}`);
      }
      // fall through → gửi nguyên văn như pic3
    }

    const seq = Utils.nextPicFwdSeq(rule);
    const body = Utils.buildPic3Caption(text, rule.caption, seq, 4096);
    let sentText = null;
    try {
      this.markPicFwdOutbound(rule.destGroupId);
      sentText = await this.client.sendMessage(rule.destGroupId, { message: body });
      this.markPicFwdOutbound(rule.destGroupId);
    } catch (error) {
      Utils.log(`❌ ${kind.label} không gửi được text sang ${rule.destGroupId}: ${error.message}`);
      return;
    }

    Utils.commitPicFwdSeq(rule, seq);
    Utils.saveSettings(this.settings);
    Utils.log(`${kind.emoji} ${kind.label} #${seq} (text): ${chatId}/${message.id} → ${rule.destGroupId}`);
    this.notePicFwdPinSend(chatId);
    this.notePicFwdPinSend(rule.destGroupId);
    await this.reactHeart(chatId, message.id);

    const sentTextId = Array.isArray(sentText) ? sentText[0]?.id : sentText?.id;
    if (sentTextId) {
      Utils.recordPicFwdSent(rule, { seq, destMessageId: sentTextId, sourceGroupId: chatId, sourceMessageId: message.id });
      Utils.saveSettings(this.settings);
      if (kind.recordLink) this.notePicLinkDestActivity(rule.destGroupId);
    }
    if (sentTextId && kind.recordLink) {
      this.recordPicLink(rule, chatId, message, sentTextId, seq, { text }).catch((error) =>
        Utils.log(`⚠️ ${kind.label}: không lưu liên kết QR: ${error.message}`)
      );
    }
  }

  async recordPicLink(rule, chatId, message, destMessageId, seq, { buffer, mime, text, seedInfo, tag } = {}) {
    const label = tag || 'Pic3';
    const captionAmount =
      (seedInfo && seedInfo.amount) ||
      Utils.parseVndAmount(message.message || message.text || '') ||
      null;
    const record = {
      id: `${rule.id}_${destMessageId}`,
      ruleId: rule.id,
      sourceGroupId: String(chatId),
      destGroupId: String(rule.destGroupId),
      sourceMessageId: message.id,
      destMessageId,
      seq,
      captionAmount,
      info: {
        amount: captionAmount || null,
        account: seedInfo?.account || null,
        name: seedInfo?.name || null,
        bank: seedInfo?.bank || null,
        ...(seedInfo?.bin ? { bin: seedInfo.bin } : {}),
      },
      createdAt: Date.now(),
      billedAt: null,
    };
    this.picLinks.push(record);
    Utils.savePicLinks(this.picLinks);
    Utils.savePicDebugImage('qr', buffer, mime, `${chatId}_${message.id}`);

    if (seedInfo && seedInfo.account && (seedInfo.bin || seedInfo.bank)) {
      record.info = {
        amount: seedInfo.amount || captionAmount || null,
        account: seedInfo.account,
        name: seedInfo.name || null,
        bank: seedInfo.bank || null,
        ...(seedInfo.bin ? { bin: seedInfo.bin } : {}),
      };
      record.qrDecoded = true;
      Utils.savePicLinks(this.picLinks);
      Utils.log(
        `🔎 ${label} #${seq}: VietQR sẵn → tiền=${record.info.amount || '-'} ` +
          `stk=${record.info.account ? Utils.maskAccount(record.info.account) : '-'} ` +
          `tên=${record.info.name || '-'} nh=${record.info.bank || '-'}`
      );
      return;
    }

    const qr = buffer ? Utils.decodeVietQr(buffer) : null;
    const ai = await Utils.extractTransferInfoOpenAI({
      apiKey: config.openaiApiKey,
      model: config.openaiModel,
      imageBuffer: buffer,
      mime,
      text,
      role: 'qr',
      tag: label,
    });
    const captionNow = record.captionAmount;
    record.info = Utils.mergeQrInfo({ ai, qr, captionAmount: captionNow });
    record.qrDecoded = !!qr;
    if (qr && qr.amount && captionNow && qr.amount !== captionNow) {
      Utils.log(`⚠️ ${label} #${seq}: số tiền caption ${captionNow} khác mã QR ${qr.amount}, lấy theo caption`);
    }
    Utils.savePicLinks(this.picLinks);
    Utils.log(
      `🔎 ${label} #${seq}: QR ${qr ? 'đọc được mã' : 'không đọc được mã'}, AI ${ai ? 'ok' : 'null'} → ` +
        `tiền=${record.info.amount || '-'} stk=${record.info.account ? Utils.maskAccount(record.info.account) : '-'} ` +
        `tên=${record.info.name || '-'} nh=${record.info.bank || '-'}`
    );
  }

  matchPicQrFromInfo(rule, chatId, info) {
    const candidates = Utils.getLinkedPicQrRecords(this.picLinks, chatId, rule.destGroupId);
    if (!candidates.length) {
      Utils.log('ℹ️ Pic4: không có QR pic3/pic5 nào đang chờ bill, gửi không reply');
      return null;
    }
    if (!info) {
      Utils.log(`ℹ️ Pic4: AI không đọc được thông tin bill (${candidates.length} QR chờ), gửi không reply`);
      return null;
    }
    const record = Utils.pickMatchingQr(info, candidates);
    const billDesc =
      `tiền=${info.amount || '-'} stk=${info.account ? Utils.maskAccount(info.account) : '-'} ` +
      `tên=${info.name || '-'} nh=${info.bank || '-'}`;
    if (!record) {
      Utils.log(
        `ℹ️ Pic4: không xác định được QR tương ứng (${candidates.length} QR chờ), gửi không reply | bill ${billDesc} | điểm ${Utils.describeMatchScores(info, candidates)}`
      );
    } else {
      Utils.log(`🔎 Pic4: bill ${billDesc} khớp QR #${record.seq} | điểm ${Utils.describeMatchScores(info, candidates)}`);
    }
    return record;
  }

  async resolvePicQrLink(rule, chatId, buffer, mime) {
    Utils.savePicDebugImage('bill', buffer, mime, `${chatId}`);
    const info = await Utils.extractTransferInfoOpenAI({
      apiKey: config.openaiApiKey,
      model: config.openaiModel,
      imageBuffer: buffer,
      mime,
      role: 'bill',
      tag: 'Pic4',
    });
    return this.matchPicQrFromInfo(rule, chatId, info);
  }

  updatePicLinkAmount(rule, destMessageId, originalText) {
    const record = this.picLinks.find((r) => r.ruleId === rule.id && r.destMessageId === destMessageId);
    const amount = Utils.parseVndAmount(originalText);
    if (!record || !amount) return;
    record.captionAmount = amount;
    record.info = { ...(record.info || { account: null, name: null, bank: null }), amount };
    Utils.savePicLinks(this.picLinks);
  }

  picFwdLateWindowMs() {
    const sec = Number(process.env.PIC3_LATE_AMOUNT_SECONDS);
    return (Number.isFinite(sec) && sec > 0 ? sec : 20) * 1000;
  }

  async registerPicFwdPending(kindKey, message, chatId, rule, destMessageId, seq) {
    const sender = await this.resolvePic2Sender(message);
    const senderId = sender ? Utils.normalizeUserId(sender.id) : null;
    if (!senderId) return;
    const entry = {
      kindKey,
      rule,
      chatId: String(chatId),
      sourceMessageId: message.id,
      senderId,
      destGroupId: rule.destGroupId,
      destMessageId,
      seq,
      expiresAt: Date.now() + this.picFwdLateWindowMs(),
    };
    const key = `${entry.chatId}_${message.id}`;
    this.picFwdPending.set(key, entry);
    const timer = setTimeout(() => {
      if (this.picFwdPending.get(key) === entry) this.picFwdPending.delete(key);
    }, this.picFwdLateWindowMs() + 500);
    if (timer.unref) timer.unref();
  }

  findPicFwdPending(chatId, predicate) {
    const now = Date.now();
    const alts = Utils.getAlternateGroupIds(chatId);
    for (const [key, entry] of this.picFwdPending) {
      if (entry.expiresAt <= now) {
        this.picFwdPending.delete(key);
        continue;
      }
      if (alts.includes(entry.chatId) && predicate(entry)) return { key, entry };
    }
    return null;
  }

  async applyPicFwdLateAmount(entry, originalText) {
    const kind = this.picKind(entry.kindKey);
    const amount = Utils.parseVndAmount(originalText);
    try {
      if (kind.renderVietQr) {
        const record = this.picLinks.find(
          (r) => r.ruleId === entry.rule.id && r.destMessageId === entry.destMessageId
        );
        const remark =
          (record?.info && record.info.remark) || this.getPic5QrRemark(entry.chatId) || '';
        const caption = this.buildPic5FwdCaption(
          originalText,
          entry.rule.caption,
          entry.seq,
          remark
        );
        const base = {
          ...(record?.info || {}),
          amount: amount || record?.info?.amount || null,
          remark,
        };
        const built = await Utils.buildVietQrPng(base);
        if (built.ok) {
          const { CustomFile } = require('telegram/client/uploads');
          const file = new CustomFile(`${kind.cmd}.png`, built.buffer.length, '', built.buffer);
          await this.client.editMessage(entry.destGroupId, {
            message: entry.destMessageId,
            file,
            text: caption,
          });
          this.updatePicLinkAmount(entry.rule, entry.destMessageId, originalText);
          if (record) {
            record.info = { ...(record.info || {}), ...built.info, amount: amount || built.info.amount };
            Utils.savePicLinks(this.picLinks);
          }
        } else {
          // Không tạo lại được QR → chỉ sửa caption như pic3
          Utils.log(
            `⚠️ ${kind.label} #${entry.seq}: late amount không tạo lại VietQR (${built.reason}), chỉ sửa caption`
          );
          await this.client.editMessage(entry.destGroupId, { message: entry.destMessageId, text: caption });
          this.updatePicLinkAmount(entry.rule, entry.destMessageId, originalText);
        }
      } else {
        const caption = Utils.buildPic3Caption(originalText, entry.rule.caption, entry.seq);
        await this.client.editMessage(entry.destGroupId, { message: entry.destMessageId, text: caption });
        this.updatePicLinkAmount(entry.rule, entry.destMessageId, originalText);
      }
      Utils.log(
        `${kind.emoji} ${kind.label} #${entry.seq}: bổ sung số tiền ${entry.chatId}/${entry.sourceMessageId} → ${entry.destGroupId}/${entry.destMessageId}`
      );
      return true;
    } catch (error) {
      if (!/MESSAGE_NOT_MODIFIED/i.test(String(error.message))) {
        Utils.log(`❌ ${kind.label} không sửa được tin ở ${entry.destGroupId}: ${error.message}`);
      }
      return false;
    }
  }

  async handlePicFwdEditedMessage(event) {
    const message = event?.message;
    if (!message || !this.picFwdPending.size) return;
    const chatId = Utils.getMessageChatId(message);
    if (!chatId) return;
    const found = this.findPicFwdPending(chatId, (e) => e.sourceMessageId === message.id);
    if (!found) return;
    const text = String(message.message || message.text || '').trim();
    if (!Utils.hasAmountInText(text)) return;
    await this.applyPicFwdLateAmount(found.entry, text);
  }

  async checkPicFwdLateAmountText(message) {
    if (!this.picFwdPending.size || Utils.hasPhoto(message)) return false;
    const text = String(message.message || message.text || '').trim();
    if (!Utils.hasAmountInText(text)) return false;
    const chatId = Utils.getMessageChatId(message);
    if (!chatId) return false;
    const sender = await this.resolvePic2Sender(message);
    const senderId = sender ? Utils.normalizeUserId(sender.id) : null;
    if (!senderId) return false;
    const replyToId = message.replyTo?.replyToMsgId;
    const found = this.findPicFwdPending(chatId, (e) => {
      if (e.senderId !== senderId) return false;
      return replyToId == null || replyToId === e.sourceMessageId;
    });
    if (!found) return false;
    this.picFwdPending.delete(found.key);
    return this.applyPicFwdLateAmount(found.entry, text);
  }

  /**
   * Tin Pic3/Pic4 bị xoá (ở nhóm B hoặc tin gốc ở nhóm A): giải phóng số để tin sau lấp chỗ trống.
   * chatId = null với UpdateDeleteMessages (không biết chat): chỉ khớp nhóm thường (không phải kênh/siêu nhóm).
   */
  async handlePicFwdDeleted(chatId, messageIds) {
    const ids = new Set((messageIds || []).map((n) => Number(n)));
    if (!ids.size) return;
    const inChat = (groupId) =>
      chatId == null ? !String(groupId).startsWith('-100') : Utils.getAlternateGroupIds(groupId).includes(String(chatId));
    let changed = false;
    let linksChanged = false;
    for (const kind of Object.values(PIC_FORWARD_KINDS)) {
      const bySource = this.settings[kind.settingsKey] || {};
      for (const rules of Object.values(bySource)) {
        for (const rule of Array.isArray(rules) ? rules : []) {
          if (!Array.isArray(rule.sent) || !rule.sent.length) continue;
          const fromDest = inChat(rule.destGroupId)
            ? Utils.releasePicFwdSeq(rule, (e) => ids.has(Number(e.destMessageId)))
            : null;
          const fromSource = fromDest
            ? null
            : Utils.releasePicFwdSeq(rule, (e) => inChat(e.sourceGroupId) && ids.has(Number(e.sourceMessageId)));
          const entry = fromDest || fromSource;
          if (!entry) continue;
          changed = true;
          Utils.log(
            `🗑️ ${kind.label} #${entry.seq}: tin ${fromDest ? 'ở nhóm đích' : 'gốc'} bị xoá → số ${entry.seq} được dùng lại cho tin sau`
          );
          const idx = this.picLinks.findIndex((r) => r.ruleId === rule.id && r.destMessageId === entry.destMessageId);
          if (idx >= 0) {
            this.picLinks.splice(idx, 1);
            linksChanged = true;
          }
          if (fromSource) {
            try {
              await this.client.deleteMessages(rule.destGroupId, [entry.destMessageId], { revoke: true });
            } catch (error) {
              Utils.log(`⚠️ ${kind.label}: không xoá được tin ${entry.destMessageId} ở ${rule.destGroupId}: ${error.message}`);
            }
          }
        }
      }
    }
    if (changed) Utils.saveSettings(this.settings);
    if (linksChanged) Utils.savePicLinks(this.picLinks);
  }

  markPicFwdOutbound(destGroupId) {
    const until = Date.now() + 10000;
    for (const gid of Utils.getAlternateGroupIds(destGroupId)) this.picFwdOutboundUntil.set(gid, until);
  }

  isPicFwdOutbound(chatId) {
    const now = Date.now();
    return Utils.getAlternateGroupIds(chatId).some((gid) => (this.picFwdOutboundUntil.get(gid) || 0) > now);
  }

  async reactHeart(chatId, messageId, emoticon = '❤') {
    try {
      await this.client.invoke(
        new Api.messages.SendReaction({
          peer: await this.client.getInputEntity(chatId),
          msgId: messageId,
          reaction: [new Api.ReactionEmoji({ emoticon })],
        })
      );
    } catch (error) {
      Utils.log(`⚠️ Không thả react ${emoticon} được ${chatId}/${messageId}: ${error.message}`);
    }
  }

  picLinkReaction() {
    return process.env.PIC_LINK_REACTION === undefined ? '👌' : process.env.PIC_LINK_REACTION.trim();
  }

  pic4LinksBack(destGroupId, sourceGroupId) {
    const destAlts = new Set(Utils.getAlternateGroupIds(destGroupId).map(String));
    const srcAlts = new Set(Utils.getAlternateGroupIds(sourceGroupId).map(String));
    const bySource = this.settings.pic4Settings || {};
    for (const [pic4Source, rules] of Object.entries(bySource)) {
      const sourceHit = Utils.getAlternateGroupIds(pic4Source).some((id) => destAlts.has(String(id)));
      if (!sourceHit) continue;
      for (const rule of Array.isArray(rules) ? rules : []) {
        if (!rule || rule.enabled === false) continue;
        if (Utils.getAlternateGroupIds(rule.destGroupId).some((id) => srcAlts.has(String(id)))) return true;
      }
    }
    return false;
  }

  linkedPicDestGroup(chatId) {
    if (chatId == null || chatId === '') return null;
    const alts = new Set(Utils.getAlternateGroupIds(chatId).map(String));
    for (const settingsKey of ['pic3Settings', 'pic5Settings']) {
      const bySource = this.settings[settingsKey] || {};
      for (const [sourceId, rules] of Object.entries(bySource)) {
        for (const rule of Array.isArray(rules) ? rules : []) {
          if (!rule || rule.enabled === false || !rule.destGroupId) continue;
          const destHit = Utils.getAlternateGroupIds(rule.destGroupId).some((id) => alts.has(String(id)));
          if (destHit && this.pic4LinksBack(rule.destGroupId, sourceId)) return String(rule.destGroupId);
        }
      }
    }
    return null;
  }

  isPic4RemindEnabled() {
    return this.settings.pic4RemindEnabled !== false;
  }

  clearPicQrRemindTimers() {
    if (!this.picQrRemindTimers) return;
    for (const timer of this.picQrRemindTimers.values()) clearTimeout(timer);
    this.picQrRemindTimers.clear();
  }

  async handlePic4RemindCommand(args, chatId, messageId) {
    const raw = String((args && args[0]) || '').trim().toLowerCase();
    if (!raw) {
      const on = this.isPic4RemindEnabled();
      await this.sendReply(
        chatId,
        messageId,
        on
          ? '🔔 Nhắc QR thiếu của Pic4 đang BẬT. Tắt: /pic4 nhac off'
          : '🔕 Nhắc QR thiếu của Pic4 đang TẮT. Bật: /pic4 nhac on'
      );
      return;
    }
    if (raw === 'on' || raw === 'off') {
      this.settings.pic4RemindEnabled = raw === 'on';
      Utils.saveSettings(this.settings);
      if (raw === 'off') this.clearPicQrRemindTimers();
      else this.armPicQrReminders();
      await this.sendReply(
        chatId,
        messageId,
        raw === 'on' ? '✅ Đã bật nhắc QR thiếu của Pic4.' : '✅ Đã tắt nhắc QR thiếu của Pic4.'
      );
      return;
    }
    await this.sendReply(chatId, messageId, '❗ Dùng: /pic4 nhac | /pic4 nhac on | /pic4 nhac off');
  }

  notePicLinkDestActivity(chatId, now = Date.now()) {
    if (!this.isPic4RemindEnabled()) return;
    const dest = this.linkedPicDestGroup(chatId);
    if (!dest) return;
    if (!this.picQrDestLastAt) this.picQrDestLastAt = new Map();
    this.picQrDestLastAt.set(dest, now);
    this.schedulePicQrRemind(dest);
  }

  schedulePicQrRemind(destGroupId) {
    if (!this.isPic4RemindEnabled()) return;
    if (!this.picQrRemindTimers) this.picQrRemindTimers = new Map();
    const prev = this.picQrRemindTimers.get(destGroupId);
    if (prev) clearTimeout(prev);
    const delay = Utils.picQrRemindDelayMs();
    const timer = setTimeout(() => {
      this.picQrRemindTimers.delete(destGroupId);
      this.flushPicQrReminders(destGroupId).catch((error) =>
        Utils.log(`⚠️ Nhắc QR thiếu lỗi ${destGroupId}: ${error.message}`)
      );
    }, delay);
    if (timer.unref) timer.unref();
    this.picQrRemindTimers.set(destGroupId, timer);
  }

  collectMissingPicQrReminders(destGroupId, now = Date.now()) {
    const out = [];
    const seen = new Set();
    for (const settingsKey of ['pic3Settings', 'pic5Settings']) {
      const bySource = this.settings[settingsKey] || {};
      for (const [sourceId, rules] of Object.entries(bySource)) {
        for (const rule of Array.isArray(rules) ? rules : []) {
          if (!rule || rule.enabled === false || !rule.destGroupId) continue;
          if (!Utils.getAlternateGroupIds(rule.destGroupId).includes(String(destGroupId)) &&
              !Utils.getAlternateGroupIds(destGroupId).includes(String(rule.destGroupId))) continue;
          if (!this.pic4LinksBack(rule.destGroupId, sourceId)) continue;
          for (const rec of Utils.missingPicQrReminders(this.picLinks, { ruleId: rule.id, destGroupId: rule.destGroupId, now })) {
            if (seen.has(rec.id)) continue;
            seen.add(rec.id);
            out.push(rec);
          }
        }
      }
    }
    return out;
  }

  async flushPicQrReminders(destGroupId, now = Date.now()) {
    if (!this.isPic4RemindEnabled()) return [];
    const last = (this.picQrDestLastAt && this.picQrDestLastAt.get(destGroupId)) || 0;
    const remain = Utils.picQrRemindDelayMs() - (now - last);
    if (last && remain > 25) {
      this.schedulePicQrRemind(destGroupId);
      return [];
    }
    const missing = this.collectMissingPicQrReminders(destGroupId, now);
    const sent = [];
    for (const rec of missing) {
      try {
        this.markPicFwdOutbound(rec.destGroupId);
        await this.client.sendMessage(rec.destGroupId, {
          message: `#${rec.seq} vẫn chưa chuyển a`,
          replyTo: rec.destMessageId,
        });
        rec.remindedAt = Date.now();
        sent.push(rec);
        Utils.log(`🔔 Nhắc QR thiếu #${rec.seq} tại ${rec.destGroupId}/${rec.destMessageId}`);
      } catch (error) {
        Utils.log(`⚠️ Không nhắc được QR #${rec.seq} ở ${rec.destGroupId}: ${error.message}`);
      }
    }
    if (sent.length) Utils.savePicLinks(this.picLinks);
    return sent;
  }

  armPicQrReminders(now = Date.now()) {
    if (!this.isPic4RemindEnabled()) return;
    const dests = new Set();
    for (const settingsKey of ['pic3Settings', 'pic5Settings']) {
      const bySource = this.settings[settingsKey] || {};
      for (const [sourceId, rules] of Object.entries(bySource)) {
        for (const rule of Array.isArray(rules) ? rules : []) {
          if (!rule || rule.enabled === false || !rule.destGroupId) continue;
          if (!this.pic4LinksBack(rule.destGroupId, sourceId)) continue;
          if (Utils.missingPicQrReminders(this.picLinks, { ruleId: rule.id, destGroupId: rule.destGroupId, now }).length) {
            dests.add(String(rule.destGroupId));
          }
        }
      }
    }
    for (const dest of dests) {
      if (!this.picQrDestLastAt) this.picQrDestLastAt = new Map();
      this.picQrDestLastAt.set(dest, now);
      this.schedulePicQrRemind(dest);
    }
  }

  picFwdPinDelayMs() {
    const n = Number(process.env.PIC_FWD_PIN_MS);
    return Number.isFinite(n) && n >= 0 ? n : 5000;
  }

  picFwdPinTimerKey(sourceGroupId) {
    const ids = Utils.getAlternateGroupIds(sourceGroupId).map(String);
    return ids.find((id) => id.startsWith('-100')) || ids[0] || String(sourceGroupId);
  }

  parsePicFwdPinGroupIds(raw) {
    const ids = String(raw || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (!ids.length) return { error: 'Thiếu id nhóm' };
    for (const id of ids) {
      if (!/^-?\d+$/.test(id)) return { error: `Id nhóm không hợp lệ: ${id}` };
    }
    return { ids: Array.from(new Set(ids)) };
  }

  /** /pin | /pin on id,id | /pin off id,id — chỉ ghim đúng các nhóm được ghi. */
  async handlePicFwdPinCommand(args, chatId, messageId) {
    const action = String((args && args[0]) || '').toLowerCase();
    if (!action) {
      const groups = Array.isArray(this.settings.picFwdPinGroups) ? this.settings.picFwdPinGroups : [];
      await this.sendReply(
        chatId,
        messageId,
        groups.length
          ? `📌 Đang ghim: ${groups.join(', ')}\nTắt: /pin off id,id`
          : '📌 Chưa ghim nhóm nào. Bật: /pin on id,id'
      );
      return;
    }
    if (action !== 'on' && action !== 'off') {
      await this.sendReply(chatId, messageId, '❗ Dùng: /pin | /pin on id,id | /pin off id,id');
      return;
    }
    const parsed = this.parsePicFwdPinGroupIds((args || []).slice(1).join(','));
    if (parsed.error) {
      await this.sendReply(chatId, messageId, `❌ ${parsed.error}\n/${action === 'on' ? 'pin on' : 'pin off'} id,id`);
      return;
    }
    if (!Array.isArray(this.settings.picFwdPinGroups)) this.settings.picFwdPinGroups = [];
    const changed = [];
    for (const id of parsed.ids) {
      const key = this.picFwdPinTimerKey(id);
      const idx = this.settings.picFwdPinGroups.findIndex((gid) => Utils.samePicGroup(gid, key));
      if (action === 'on' && idx === -1) {
        this.settings.picFwdPinGroups.push(key);
        changed.push(key);
      } else if (action === 'off' && idx !== -1) {
        this.settings.picFwdPinGroups.splice(idx, 1);
        changed.push(key);
      }
      if (action === 'off') this.schedulePicFwdPinUpdate(key);
    }
    if (!this.settings.picFwdPinGroups.length) delete this.settings.picFwdPinGroups;
    Utils.saveSettings(this.settings);
    await this.sendReply(
      chatId,
      messageId,
      action === 'on'
        ? `✅ Đã bật ghim: ${parsed.ids.map((id) => this.picFwdPinTimerKey(id)).join(', ')}\nTin ghim sẽ gửi khi có ảnh đầu tiên trong ngày.`
        : `✅ Đã tắt ghim: ${parsed.ids.map((id) => this.picFwdPinTimerKey(id)).join(', ')}`
    );
    Utils.log(`📌 /pin ${action}: ${changed.join(', ') || '(không đổi)'}`);
  }

  /** Ảnh đầu tiên trong ngày của nhóm đã /pin on thì mới được gửi tin ghim. */
  notePicFwdPinSend(sourceGroupId) {
    if (sourceGroupId == null || sourceGroupId === '') return;
    if (!Utils.isPicFwdPinGroupEnabled(this.settings, sourceGroupId)) return;
    if (!this.picFwdPinSentDay) this.picFwdPinSentDay = new Map();
    this.picFwdPinSentDay.set(this.picFwdPinTimerKey(sourceGroupId), Utils.vnDateKey());
    this.schedulePicFwdPinUpdate(sourceGroupId);
  }

  /** Gom cập nhật tin ghim: trong 5 giây chỉ sửa một lần với số mới nhất. */
  schedulePicFwdPinUpdate(sourceGroupId) {
    if (sourceGroupId == null || sourceGroupId === '') return;
    const enabled = Utils.isPicFwdPinGroupEnabled(this.settings, sourceGroupId);
    const existing = Utils.getPicFwdPinRecord(this.settings, sourceGroupId);
    if (!enabled && !existing) return;
    if (!this.picFwdPinTimers) this.picFwdPinTimers = new Map();
    const key = this.picFwdPinTimerKey(sourceGroupId);
    if (this.picFwdPinTimers.has(key)) return;
    const timer = setTimeout(() => {
      this.picFwdPinTimers.delete(key);
      this.flushPicFwdPin(key).catch((error) => {
        Utils.log(`⚠️ Không cập nhật được tin ghim ${key}: ${error.message}`);
      });
    }, this.picFwdPinDelayMs());
    if (typeof timer.unref === 'function') timer.unref();
    this.picFwdPinTimers.set(key, timer);
  }

  async flushPicFwdPin(sourceGroupId) {
    const found = Utils.getPicFwdPinRecord(this.settings, sourceGroupId);
    if (!Utils.isPicFwdPinGroupEnabled(this.settings, sourceGroupId)) {
      if (!found) return;
      try {
        await this.client.unpinMessage(sourceGroupId, found.record.messageId, { notify: false });
      } catch (error) {
        Utils.log(`⚠️ Không bỏ ghim được ${sourceGroupId}/${found.record.messageId}: ${error.message}`);
      }
      delete this.settings.picFwdPins[found.key];
      if (!Object.keys(this.settings.picFwdPins).length) delete this.settings.picFwdPins;
      Utils.saveSettings(this.settings);
      Utils.log(`📌 Đã bỏ ghim đếm ảnh nhóm ${sourceGroupId}`);
      return;
    }
    const today = Utils.vnDateKey();
    const text = Utils.buildPicFwdPinText(this.settings, sourceGroupId);
    const timerKey = this.picFwdPinTimerKey(sourceGroupId);
    const newDay = Boolean(this.picFwdPinNewDay && this.picFwdPinNewDay.has(timerKey));
    const sentToday = Boolean(this.picFwdPinSentDay && this.picFwdPinSentDay.get(timerKey) === today);
    const stale = Boolean(found && found.record.date && found.record.date !== today);
    const sameDay = Boolean(found && !newDay && !stale);

    if (sameDay && found.record.text === text) return;

    if (sameDay) {
      try {
        await this.client.editMessage(sourceGroupId, {
          message: found.record.messageId,
          text,
        });
        found.record.text = text;
        if (!found.record.date) found.record.date = today;
        Utils.saveSettings(this.settings);
        return;
      } catch (error) {
        if (/MESSAGE_NOT_MODIFIED/i.test(String(error.message))) {
          found.record.text = text;
          if (!found.record.date) found.record.date = today;
          Utils.saveSettings(this.settings);
          return;
        }
        Utils.log(`⚠️ Không sửa được tin ghim ${sourceGroupId}/${found.record.messageId}: ${error.message}`);
        delete this.settings.picFwdPins[found.key];
      }
    }

    if (!found && !sentToday) return;
    if (found && !stale && !newDay && !sentToday) return;

    let sent = null;
    try {
      sent = await this.client.sendMessage(sourceGroupId, { message: text });
    } catch (error) {
      Utils.log(`⚠️ Không gửi được tin ghim nhóm ${sourceGroupId}: ${error.message}`);
      return;
    }
    const messageId = Array.isArray(sent) ? sent[0]?.id : sent?.id;
    if (!messageId) return;
    if (found && found.record.messageId && found.record.messageId !== messageId) {
      try {
        await this.client.unpinMessage(sourceGroupId, found.record.messageId, { notify: false });
      } catch (error) {
        Utils.log(`⚠️ Không bỏ ghim tin cũ ${sourceGroupId}/${found.record.messageId}: ${error.message}`);
      }
    }
    try {
      await this.client.pinMessage(sourceGroupId, messageId, { notify: false });
    } catch (error) {
      Utils.log(`⚠️ Không ghim được tin đếm ảnh ${sourceGroupId}/${messageId}: ${error.message}`);
    }
    if (!this.settings.picFwdPins) this.settings.picFwdPins = {};
    if (found && found.key !== String(sourceGroupId)) delete this.settings.picFwdPins[found.key];
    this.settings.picFwdPins[String(sourceGroupId)] = { messageId, text, date: today };
    if (this.picFwdPinNewDay) this.picFwdPinNewDay.delete(this.picFwdPinTimerKey(sourceGroupId));
    Utils.saveSettings(this.settings);
    Utils.log(`📌 Tin ghim đếm ảnh ${sourceGroupId}/${messageId}`);
  }

  armPicFwdPinMidnight(now = Date.now()) {
    if (this.picFwdPinMidnightTimer) clearTimeout(this.picFwdPinMidnightTimer);
    const wait = Utils.msUntilNextVnMidnight(now) + 1000;
    this.picFwdPinMidnightTimer = setTimeout(() => {
      this.picFwdPinMidnightTimer = null;
      this.rollPicFwdPinsToNewDay();
      this.armPicFwdPinMidnight();
    }, wait);
    if (typeof this.picFwdPinMidnightTimer.unref === 'function') this.picFwdPinMidnightTimer.unref();
  }

  /** 0h giờ VN: nhóm đã có tin ghim thì gửi tin mới và ghim lại. Nhóm chưa có ảnh thì chờ ảnh đầu. */
  rollPicFwdPinsToNewDay() {
    if (!this.picFwdPinNewDay) this.picFwdPinNewDay = new Set();
    const groups = new Set(this.settings.picFwdPinGroups || []);
    for (const gid of Object.keys(this.settings.picFwdPins || {})) groups.add(gid);
    for (const gid of groups) {
      const found = Utils.getPicFwdPinRecord(this.settings, gid);
      const today = Utils.vnDateKey();
      if (
        Utils.isPicFwdPinGroupEnabled(this.settings, gid) &&
        found &&
        (!found.record.date || found.record.date !== today)
      ) {
        this.picFwdPinNewDay.add(this.picFwdPinTimerKey(gid));
      }
      this.schedulePicFwdPinUpdate(gid);
    }
  }

  refreshPicFwdPinsOnStart() {
    const today = Utils.vnDateKey();
    if (!this.picFwdPinNewDay) this.picFwdPinNewDay = new Set();
    const groups = new Set(this.settings.picFwdPinGroups || []);
    for (const gid of Object.keys(this.settings.picFwdPins || {})) groups.add(gid);
    for (const gid of groups) {
      const found = Utils.getPicFwdPinRecord(this.settings, gid);
      if (
        Utils.isPicFwdPinGroupEnabled(this.settings, gid) &&
        found &&
        found.record.date &&
        found.record.date !== today
      ) {
        this.picFwdPinNewDay.add(this.picFwdPinTimerKey(gid));
      }
      this.schedulePicFwdPinUpdate(gid);
    }
    this.armPicFwdPinMidnight();
  }

  rateChatId(message) {
    if (!message || message.chatId == null) return Utils.getMessageChatId(message);
    return String(message.chatId);
  }

  customerRecord(chatId) {
    const customers = this.settings.rateDesk?.customers;
    if (!customers) return null;
    const key = String(chatId);
    if (customers[key]) return { key, record: customers[key] };
    return null;
  }

  clearRatePending(customerKey) {
    const pending = this.ratePending.get(customerKey);
    if (!pending) return;
    if (pending.timer) clearTimeout(pending.timer);
    this.ratePending.delete(customerKey);
  }

  armRatePending(customerKey) {
    const pending = this.ratePending.get(customerKey);
    if (!pending) return;
    if (pending.timer) clearTimeout(pending.timer);
    pending.expiresAt = Date.now() + this.rateWaitMs;
    pending.timer = setTimeout(() => {
      if (this.ratePending.get(customerKey) !== pending) return;
      this.ratePending.delete(customerKey);
      Utils.log(`⏱️ Hủy hỏi thẻ nhóm ${customerKey} sau 20 phút`);
    }, this.rateWaitMs);
  }

  findOpenRatePending(deskChatId, replyToId, message, messageText) {
    const deskKey = String(deskChatId);
    const now = Date.now();
    const active = [];
    for (const [customerKey, pending] of this.ratePending.entries()) {
      if (!pending || String(pending.deskGroupId) !== deskKey) continue;
      if (now > pending.expiresAt) {
        this.clearRatePending(customerKey);
        Utils.log(`⏱️ Bỏ trả lời muộn cho nhóm ${customerKey}`);
        continue;
      }
      active.push({ customerKey, pending });
    }
    if (!active.length) return null;

    const newest = (list) => list.reduce((best, hit) => {
      if (!best || (hit.pending.updatedAt || 0) >= (best.pending.updatedAt || 0)) return hit;
      return best;
    }, null);

    if (replyToId != null) {
      const replyKey = String(replyToId);
      const byReply = active.find((hit) => String(hit.pending.promptMessageId) === replyKey);
      const statusPhrase = Utils.classifyCardReply(messageText);
      const phraseWhileWaitingCard = byReply
        && byReply.pending.stage === 'card'
        && statusPhrase
        && !Utils.hasPhoto(message);
      if (byReply && !phraseWhileWaitingCard) return byReply;
    }

    const verdict = Utils.classifyCardReply(messageText);
    if (verdict) {
      const statusHit = newest(active.filter((hit) => hit.pending.stage === 'status'));
      if (statusHit) return statusHit;
    }

    const testHit = newest(active.filter((hit) => hit.pending.stage === 'tested'));
    if (testHit && Utils.classifyTestReply(messageText)) return testHit;

    const cardHit = newest(active.filter((hit) => hit.pending.stage === 'card'));
    if (cardHit && Utils.rateReplyHasContent(message, messageText) && !verdict) {
      return cardHit;
    }
    if (Utils.hasPhoto(message) || Utils.looksLikeCardText(messageText)) {
      return newest(active);
    }
    return null;
  }

  async getHuilvText() {
    const now = Date.now();
    if (this.okxRateCache && now - this.okxRateCache.at < 20000 && this.okxRateCache.text) {
      return this.okxRateCache.text;
    }
    const desk = this.settings.rateDesk || {};
    const text = await Utils.fetchOkxHuilv({
      amount: desk.amount,
      row: desk.row,
      markup: desk.markup,
    });
    if (text !== Utils.RATE_UNAVAILABLE) {
      this.okxRateCache = { at: now, text };
    }
    return text;
  }

  async replyHuilv(customerGroupId, askMessageId) {
    const text = await this.getHuilvText();
    await this.sendReply(customerGroupId, askMessageId, text);
    Utils.log(`💱 Đã báo ${text} cho nhóm ${customerGroupId}`);
  }

  mentionRecord(user) {
    if (!user?.id || user.className === 'UserEmpty') return null;
    return {
      id: user.id.toString(),
      accessHash: user.accessHash == null ? '' : user.accessHash.toString(),
    };
  }

  mentionLabel(user) {
    if (!user) return '';
    const id = user.id != null ? user.id.toString() : '';
    const name = user.username ? `@${user.username}` : (user.firstName || 'user');
    return id ? `${name} (${id})` : name;
  }

  mentionsStoredSame(raw, record) {
    return raw
      && typeof raw === 'object'
      && String(raw.id) === record.id
      && String(raw.accessHash || '') === String(record.accessHash || '');
  }

  async loadMentionUser(raw) {
    const { Api } = require('telegram');
    if (raw && typeof raw === 'object' && raw.id && raw.accessHash) {
      try {
        const result = await this.client.invoke(new Api.users.GetUsers({
          id: [new Api.InputUser({
            userId: BigInt(raw.id),
            accessHash: BigInt(raw.accessHash),
          })],
        }));
        const user = Array.isArray(result) ? result[0] : null;
        if (user && user.className !== 'UserEmpty' && user.id) return user;
      } catch (error) {
        Utils.log(`⚠️ GetUsers ${raw.id}: ${error.message}`);
      }
    }
    const token = typeof raw === 'object' ? String(raw.id || '') : String(raw || '').trim();
    if (token.startsWith('@') || /^[A-Za-z]/.test(token)) {
      return this.client.getEntity(token.replace(/^@/, ''));
    }
    if (/^\d+$/.test(token)) return this.client.getEntity(parseInt(token, 10));
    throw new Error('không nhận dạng được');
  }

  async prepareDeskMentions(deskId) {
    const desk = this.settings.rateDesk?.desks?.[deskId];
    const mentions = desk?.mentions || [];
    const users = [];
    const stored = [];
    let changed = false;
    for (const raw of mentions) {
      try {
        const user = await this.loadMentionUser(raw);
        const record = this.mentionRecord(user);
        if (!record?.id || !record.accessHash) throw new Error('thiếu id');
        users.push(user);
        stored.push(record);
        if (!this.mentionsStoredSame(raw, record)) changed = true;
      } catch (error) {
        const label = raw && typeof raw === 'object' ? raw.id : raw;
        Utils.log(`⚠️ Không lấy được user ${label}: ${error.message}`);
        stored.push(raw);
      }
    }
    if (changed && desk) {
      desk.mentions = stored;
      Utils.saveSettings(this.settings);
    }
    return users;
  }

  async buildRateDeskAsk(users, amountLine) {
    const { Api } = require('telegram');
    let text = 'A ơi thẻ còn bình thường không a';
    const entities = [];
    for (const user of users || []) {
      try {
        const username = user?.username ? String(user.username) : '';
        const label = username ? `@${username}` : (user?.firstName || 'user');
        const offset = text.length + 1;
        text += ` ${label}`;
        if (username) {
          entities.push(new Api.MessageEntityMention({ offset, length: label.length }));
        } else {
          entities.push(new Api.InputMessageEntityMentionName({
            offset,
            length: label.length,
            userId: await this.client.getInputEntity(user),
          }));
        }
      } catch (error) {
        Utils.log(`⚠️ Không tag được ${user?.id}: ${error.message}`);
      }
    }
    if (amountLine) text += `\n${amountLine}`;
    return { text, entities };
  }

  async sendRateDeskPrompt(deskGroupId, text, entities, replyTo) {
    const payload = { message: text };
    if (entities && entities.length) payload.formattingEntities = entities;
    if (replyTo != null) payload.replyTo = replyTo;
    try {
      return await this.client.sendMessage(deskGroupId, payload);
    } catch (error) {
      Utils.log(`⚠️ Gửi hỏi thẻ kèm tag lỗi, gửi lại không tag: ${error.message}`);
      const plain = { message: text };
      if (replyTo != null) plain.replyTo = replyTo;
      return await this.client.sendMessage(deskGroupId, plain);
    }
  }

  async handleRateDeskMessage(message, messageText) {
    try {
      if (!message) return false;
      if (message.out) {
        const own = (messageText || '').trim();
        const replied = message.replyTo?.replyToMsgId || message.replyToMsgId;
        if (!replied && own === '1') return true;
        if (own.startsWith('A ơi thẻ còn bình thường không a')) return true;
        if (own === 'Thế a gửi thẻ mới cho e' || own === 'còn thẻ nào không a') return true;
        if (own === 'thẻ đã test chưa a') return true;
        if (own.startsWith('Không đọc được thẻ')) return true;
        if (own.startsWith('可以进')) return true;
        return false;
      }
      const chatId = this.rateChatId(message);
      if (!chatId) return false;

      const replyToId = message.replyTo?.replyToMsgId ?? message.replyToMsgId;
      const pendingHit = this.findOpenRatePending(chatId, replyToId, message, messageText || '');
      if (pendingHit) {
        await this.consumeRatePendingReply(pendingHit, message, messageText || '');
        return true;
      }

      const customer = this.customerRecord(chatId);
      if (!customer) return false;
      const kind = Utils.detectRateAsk(messageText || '');
      if (!kind) return false;
      await this.startRateAsk(customer, message, kind);
      return true;
    } catch (error) {
      Utils.log(`❌ Luồng tỷ giá lỗi: ${error.message}`);
      return false;
    }
  }

  priceQuotesEnabled(customer) {
    return customer?.record?.priceEnabled === true;
  }

  async startRateAsk(customer, message, kind) {
    const customerGroupId = customer.key;
    const priceOn = this.priceQuotesEnabled(customer);
    if (kind === 'price' && !priceOn) {
      Utils.log(`⏭️ Bỏ câu hỏi giá nhóm ${customerGroupId} vì nhóm này chưa /huilv on`);
      return;
    }

    await this.client.sendMessage(customerGroupId, { message: '1' });
    Utils.log(`👀 Đã gửi 1 vào nhóm khách ${customerGroupId} (${kind})`);

    if (kind === 'price' || kind === 'both') {
      if (priceOn) await this.replyHuilv(customerGroupId, message.id);
      if (kind === 'price') return;
    }

    const deskGroupId = String(customer.record.deskGroupId || '');
    const mentions = this.settings.rateDesk?.desks?.[deskGroupId]?.mentions || [];
    if (!deskGroupId || !mentions.length) {
      Utils.log(`❌ Nhóm ${customerGroupId} chưa có nhóm báo giá hoặc người tag`);
      return;
    }

    this.clearRatePending(customerGroupId);
    const amountLine = Utils.extractAskAmount(message.message || message.text || '');
    const taggedUsers = await this.prepareDeskMentions(deskGroupId);
    const ask = await this.buildRateDeskAsk(taggedUsers, amountLine);
    const sent = await this.sendRateDeskPrompt(deskGroupId, ask.text, ask.entities);
    const promptId = sent?.id;
    if (promptId == null) {
      Utils.log('❌ Không lấy được id tin hỏi thẻ');
      return;
    }
    this.ratePending.set(customerGroupId, {
      customerGroupId,
      deskGroupId,
      askMessageId: message.id,
      promptMessageId: promptId,
      stage: 'status',
      updatedAt: Date.now(),
      expiresAt: Date.now() + this.rateWaitMs,
      timer: null,
    });
    this.armRatePending(customerGroupId);
    Utils.log(`🃏 Đã hỏi thẻ nhóm ${deskGroupId} cho khách ${customerGroupId}, tin ${promptId}`);
  }

  async consumeRatePendingReply(hit, message, messageText) {
    const { customerKey, pending } = hit;
    if (pending.stage === 'status') {
      const verdict = Utils.classifyCardReply(messageText);
      if (!verdict && (Utils.hasPhoto(message) || Utils.looksLikeCardText(messageText))) {
        const pasted = await this.extractCardWithOpenAI(message, messageText);
        if (pasted) {
          await this.holdCardForTest(hit, message, pasted);
          return;
        }
      }
      if (!verdict) return;
      if (verdict === 'ok') {
        this.clearRatePending(customerKey);
        await this.sendReply(pending.customerGroupId, pending.askMessageId, '可以进');
        Utils.log(`✅ Đã báo 可以进 cho nhóm ${pending.customerGroupId}`);
        return;
      }
      const prompt = verdict === 'locked'
        ? 'còn thẻ nào không a'
        : 'Thế a gửi thẻ mới cho e';
      const sent = await this.sendRateDeskPrompt(pending.deskGroupId, prompt, null);
      if (sent?.id == null) {
        Utils.log('❌ Không lấy được id tin xin thẻ mới');
        return;
      }
      pending.stage = 'card';
      pending.promptMessageId = sent.id;
      pending.updatedAt = Date.now();
      this.armRatePending(customerKey);
      Utils.log(`🃏 Nhóm ${pending.deskGroupId} trả ${verdict}, chờ thẻ mới tin ${sent.id}`);
      return;
    }

    if (pending.stage === 'tested') {
      const answer = Utils.classifyTestReply(messageText);
      if (Utils.hasPhoto(message) || Utils.looksLikeCardText(messageText)) {
        const replacement = await this.extractCardWithOpenAI(message, messageText);
        if (replacement) {
          await this.holdCardForTest(hit, message, replacement);
          return;
        }
      }
      if (answer === 'yes') {
        await this.deliverHeldCard(hit);
        return;
      }
      if (answer === 'no') {
        await this.askReplacementCard(hit);
        return;
      }
      return;
    }

    if (!Utils.rateReplyHasContent(message, messageText)) return;
    const parsed = await this.extractCardWithOpenAI(message, messageText);
    if (!parsed) {
      await this.client.sendMessage(pending.deskGroupId, {
        message: 'Không đọc được thẻ, gửi lại giúp: ngân hàng, số tài khoản, tên',
      });
      Utils.log(`⚠️ Không tách được thẻ cho nhóm ${pending.customerGroupId}`);
      return;
    }
    await this.holdCardForTest(hit, message, parsed);
  }

  async holdCardForTest(hit, message, info) {
    const { customerKey, pending } = hit;
    let image = null;
    if (message?.media || Utils.hasPhoto(message)) {
      try {
        const buf = await this.client.downloadMedia(message, {});
        image = Buffer.isBuffer(buf) && buf.length ? buf : null;
      } catch (error) {
        Utils.log(`⚠️ Không giữ được ảnh thẻ: ${error.message}`);
      }
      if (!image) {
        await this.client.sendMessage(pending.deskGroupId, {
          message: 'Không giữ được ảnh thẻ, gửi lại giúp',
        });
        return;
      }
    }
    const sent = await this.sendRateDeskPrompt(pending.deskGroupId, 'thẻ đã test chưa a', null);
    if (sent?.id == null) {
      Utils.log('❌ Không lấy được id tin hỏi test thẻ');
      return;
    }
    pending.heldCard = { info, image };
    pending.stage = 'tested';
    pending.promptMessageId = sent.id;
    pending.updatedAt = Date.now();
    this.armRatePending(customerKey);
    Utils.log(`🧪 Giữ thẻ ${info.bank} ${info.account}, hỏi đã test chưa`);
  }

  async askReplacementCard(hit) {
    const { customerKey, pending } = hit;
    pending.heldCard = null;
    const sent = await this.sendRateDeskPrompt(pending.deskGroupId, 'Thế a gửi thẻ mới cho e', null);
    if (sent?.id == null) {
      Utils.log('❌ Không lấy được id tin xin thẻ thay');
      return;
    }
    pending.stage = 'card';
    pending.promptMessageId = sent.id;
    pending.updatedAt = Date.now();
    this.armRatePending(customerKey);
    Utils.log(`🃏 Thẻ chưa test hoặc gửi nhầm, chờ thẻ khác cho nhóm ${pending.customerGroupId}`);
  }

  async extractCardWithOpenAI(message, messageText) {
    let imageBuffer = null;
    let mime = 'image/jpeg';
    if (message?.media || Utils.hasPhoto(message)) {
      try {
        const buf = await this.client.downloadMedia(message, {});
        if (Buffer.isBuffer(buf) && buf.length) imageBuffer = buf;
        const mediaMime = message?.media?.document?.mimeType;
        if (mediaMime && String(mediaMime).startsWith('image/')) mime = mediaMime;
      } catch (error) {
        Utils.log(`⚠️ Không tải được ảnh thẻ: ${error.message}`);
      }
    }
    return Utils.extractBankCardOpenAI({
      apiKey: config.openaiApiKey,
      model: config.openaiModel,
      text: messageText,
      imageBuffer,
      mime,
    });
  }

  async deliverHeldCard(hit) {
    const held = hit.pending.heldCard;
    if (!held?.info) return;
    await this.deliverParsedCard(hit, held.image, held.info);
  }

  async deliverParsedCard(hit, image, info) {
    const { customerKey, pending } = hit;
    const caption = Utils.formatCardCaption(info);
    try {
      if (image) {
        const { CustomFile } = require('telegram/client/uploads');
        const file = new CustomFile('card.jpg', image.length, '', image);
        await this.client.sendFile(pending.customerGroupId, {
          file,
          caption,
          replyTo: pending.askMessageId,
        });
      } else {
        await this.sendReply(pending.customerGroupId, pending.askMessageId, caption);
      }
    } catch (error) {
      Utils.log(`❌ Không gửi được thẻ sang ${pending.customerGroupId}: ${error.message}`);
      return;
    }
    const record = this.settings.rateDesk?.customers?.[customerKey];
    if (record) {
      record.lastCardSig = `stk:${info.account}`;
      Utils.saveSettings(this.settings);
    }
    this.clearRatePending(customerKey);
    Utils.log(`🃏 Đã gửi thẻ ${info.bank} ${info.account} cho nhóm ${pending.customerGroupId}`);
  }

  async handleOkxCommand(chatId, messageId) {
    await this.replyP2pList(chatId, messageId, 'OKX', () => Utils.listOkxMerchants({
      amount: 100000000,
      skip: 1,
      count: 10,
    }));
  }

  async handleBinanCommand(chatId, messageId) {
    await this.replyP2pList(chatId, messageId, 'Binance', () => Utils.listBinanceMerchants({
      amount: 100000000,
      skip: 1,
      count: 10,
    }));
  }

  async handleBybitCommand(chatId, messageId) {
    await this.replyP2pList(chatId, messageId, 'Bybit', () => Utils.listBybitMerchants({
      amount: 100000000,
      skip: 1,
      count: 10,
    }));
  }

  async replyP2pList(chatId, messageId, exchange, load) {
    try {
      const text = await load();
      await this.sendReply(chatId, messageId, text || `Không lấy được giá ${exchange}.`);
    } catch (error) {
      Utils.log(`❌ /${exchange.toLowerCase()} lỗi: ${error.message}`);
      await this.sendReply(chatId, messageId, `Không lấy được giá ${exchange}.`);
    }
  }

  async handleHuilvCommand(args, chatId, messageId) {
    Utils.ensureRateDesk(this.settings);
    const action = (args[0] || '').toLowerCase();

    if (!action || action === 'help') {
      await this.sendReply(
        chatId,
        messageId,
        '❗ /huilv set <id nhóm khách> <id nhóm báo giá> <@người hoặc id> ...\n/huilv on <id nhóm khách>\n/huilv pause <id nhóm khách>\n/huilv off <id nhóm khách>\n/huilv list'
      );
      return;
    }

    if (action === 'on' || action === 'pause') {
      const customerId = args[1];
      if (!customerId || !/^-?\d+$/.test(customerId)) {
        await this.sendReply(
          chatId,
          messageId,
          action === 'on'
            ? '❗ /huilv on <id nhóm khách>'
            : '❗ /huilv pause <id nhóm khách>'
        );
        return;
      }
      const rec = this.settings.rateDesk.customers[customerId];
      if (!rec) {
        await this.sendReply(chatId, messageId, '❗ Chưa gắn nhóm này. Dùng /huilv set trước.');
        return;
      }
      rec.priceEnabled = action === 'on';
      Utils.saveSettings(this.settings);
      await this.sendReply(
        chatId,
        messageId,
        action === 'on'
          ? `✅ Đã bật giá OKX cho nhóm \`${customerId}\``
          : `⏸ Đã tắt giá OKX của nhóm \`${customerId}\`. Hỏi thẻ vẫn chạy.`
      );
      Utils.log(`💱 Giá OKX nhóm ${customerId} ${action === 'on' ? 'BẬT' : 'TẮT'}`);
      return;
    }

    if (action === 'list') {
      const customers = this.settings.rateDesk.customers;
      const desks = this.settings.rateDesk.desks;
      const keys = Object.keys(customers);
      if (!keys.length) {
        await this.sendReply(chatId, messageId, '📋 Chưa gắn nhóm khách nào.');
        return;
      }
      const columns = [
        { title: '#', max: 3 },
        { title: 'Nhóm khách', max: 22 },
        { title: 'Nhóm báo giá (thẻ)', max: 22 },
        { title: 'Giá OKX', max: 7 },
        { title: 'Tag', max: 18 },
        { title: 'User / ID', max: 50 },
      ];
      const rows = [];
      let n = 0;
      for (const customerId of keys) {
        const rec = customers[customerId];
        const deskId = rec.deskGroupId;
        const tagged = await this.prepareDeskMentions(deskId);
        const refs = tagged.length ? tagged : this.settings.rateDesk?.desks?.[deskId]?.mentions || [];
        const users = await this.userCells(refs);
        n += 1;
        rows.push([
          n,
          await this.groupCell(customerId),
          await this.groupCell(deskId),
          rec.priceEnabled === true ? 'BẬT' : 'TẮT',
          refs.length ? users.names : '(không tag)',
          refs.length ? users.contacts : '',
        ]);
      }
      const messages = Utils.buildTableMessages({ title: '📋 Hỏi thẻ và giá OKX', columns, rows });
      await this.sendHtmlMessages(chatId, messageId, messages);
      return;
    }

    if (action === 'off') {
      const customerId = args[1];
      if (!customerId || !/^-?\d+$/.test(customerId)) {
        await this.sendReply(chatId, messageId, '❗ /huilv off <id nhóm khách>');
        return;
      }
      if (!this.settings.rateDesk.customers[customerId]) {
        await this.sendReply(chatId, messageId, '❗ Không thấy nhóm khách này');
        return;
      }
      const deskId = this.settings.rateDesk.customers[customerId].deskGroupId;
      delete this.settings.rateDesk.customers[customerId];
      this.clearRatePending(customerId);
      const stillUsed = Object.values(this.settings.rateDesk.customers).some(
        (rec) => rec && String(rec.deskGroupId) === String(deskId)
      );
      if (!stillUsed && deskId) delete this.settings.rateDesk.desks[deskId];
      Utils.saveSettings(this.settings);
      await this.sendReply(chatId, messageId, `✅ Đã gỡ nhóm khách \`${customerId}\``);
      return;
    }

    if (action !== 'set') {
      await this.sendReply(
        chatId,
        messageId,
        '❗ /huilv set <id nhóm khách> <id nhóm báo giá> <@người hoặc id> ...'
      );
      return;
    }

    const customerId = args[1];
    const deskId = args[2];
    const mentions = args.slice(3);
    if (!customerId || !deskId || !/^-?\d+$/.test(customerId) || !/^-?\d+$/.test(deskId)) {
      await this.sendReply(
        chatId,
        messageId,
        '❗ /huilv set <id nhóm khách> <id nhóm báo giá> <@người hoặc id> ...'
      );
      return;
    }
    const stored = [];
    const labels = [];
    const missing = [];
    for (const raw of mentions) {
      const token = String(raw || '').trim();
      const usernameOk = /^@?[A-Za-z][A-Za-z0-9_]{4,31}$/.test(token);
      const idOk = /^\d+$/.test(token);
      if (!usernameOk && !idOk) continue;
      try {
        const user = await this.loadMentionUser(token);
        const record = this.mentionRecord(user);
        if (!record?.id || !record.accessHash) throw new Error('thiếu id');
        stored.push(record);
        labels.push(this.mentionLabel(user));
      } catch (error) {
        missing.push(token);
        Utils.log(`⚠️ /huilv set không thấy ${token}: ${error.message}`);
      }
    }
    if (!stored.length || missing.length) {
      const why = missing.length
        ? `Không tìm thấy: ${missing.join(', ')}`
        : 'Cần ít nhất một @username hoặc user id để tag';
      await this.sendReply(chatId, messageId, `❗ ${why}`);
      return;
    }
    if (!this.settings.rateDesk.desks[deskId]) this.settings.rateDesk.desks[deskId] = {};
    this.settings.rateDesk.desks[deskId].mentions = stored;
    const previous = this.settings.rateDesk.customers[customerId] || {};
    this.settings.rateDesk.customers[customerId] = {
      ...previous,
      deskGroupId: deskId,
      priceEnabled: previous.priceEnabled === true,
    };
    Utils.saveSettings(this.settings);
    await this.sendReply(
      chatId,
      messageId,
      `✅ Đã gắn hỏi thẻ: nhóm khách \`${customerId}\` → \`${deskId}\`\nTag: ${labels.join(', ')}\nGiá OKX nhóm này: ${previous.priceEnabled === true ? 'BẬT' : 'TẮT'}. Bật bằng /huilv on ${customerId}`
    );
    Utils.log(`💱 /huilv set khách ${customerId} → ${deskId} tag ${labels.join(', ')}`);
  }

  // ——— AI chat (per-chat, mặc định tắt) + Control API helpers ———

  getGroupSettings(chatId) {
    const groupId = String(chatId);
    if (!this.settings.groupSettings) {
      this.settings.groupSettings = {};
    }
    return this.settings.groupSettings[groupId] || { replyEnabled: false };
  }

  getAiChatState(chatId) {
    const gs = this.getGroupSettings(chatId);
    return {
      enabled: gs.aiEnabled === true,
      prompt: gs.aiPrompt || null,
      provider: Ai.describeAiSetup(this.settings),
    };
  }

  setAiChatState(chatId, body = {}) {
    const groupId = String(chatId);
    if (!this.settings.groupSettings) this.settings.groupSettings = {};
    const current = this.settings.groupSettings[groupId] || { replyEnabled: false };
    const next = { ...current };
    if (typeof body.enabled === 'boolean') {
      next.aiEnabled = body.enabled;
    }
    if (body.prompt === null || body.prompt === '') {
      delete next.aiPrompt;
    } else if (typeof body.prompt === 'string' && body.prompt.trim()) {
      next.aiPrompt = body.prompt.trim();
    }
    this.settings.groupSettings[groupId] = next;
    Utils.saveSettings(this.settings);
    if (body.enabled === false) {
      this.aiHistory.clear(groupId);
    }
    return this.getAiChatState(groupId);
  }

  async handleAiCommand(args, chatId, messageId) {
    const setup = Ai.describeAiSetup(this.settings);

    if (!args.length) {
      const state = this.getAiChatState(chatId);
      await this.sendReply(
        chatId,
        messageId,
        [
          `🧠 AI chat (chat này): ${state.enabled ? '🟢 BẬT' : '🔴 TẮT'}`,
          `Provider: ${setup.label}/${setup.model} (${setup.configured ? 'có key' : 'chưa key'})`,
          state.prompt ? `Prompt riêng: có (${state.prompt.length} ký tự)` : 'Prompt riêng: không',
          '',
          'Dùng: /ai on | /ai off | /ai prompt ... | /ai provider openai|claude|grok',
          'Mặc định TẮT — chỉ chat đã /ai on mới được AI trả lời.',
        ].join('\n')
      );
      return;
    }

    const action = String(args[0] || '').toLowerCase();

    if (action === 'on' || action === 'off') {
      let targetChat = String(chatId);
      if (args[1] && /^-?\d+$/.test(String(args[1]))) {
        targetChat = String(args[1]);
      }
      if (action === 'on' && !setup.configured) {
        await this.sendReply(
          chatId,
          messageId,
          `❌ Chưa có API key cho ${setup.label}. Đặt key trong .env rồi restart bot.`
        );
        return;
      }
      const state = this.setAiChatState(targetChat, { enabled: action === 'on' });
      const same = targetChat === String(chatId);
      await this.sendReply(
        chatId,
        messageId,
        action === 'on'
          ? `✅ Đã BẬT AI chat cho ${same ? 'chat này' : `\`${targetChat}\``}`
          : `❌ Đã TẮT AI chat cho ${same ? 'chat này' : `\`${targetChat}\``}`
      );
      Utils.log(`🧠 /ai ${action} chat ${targetChat} → enabled=${state.enabled}`);
      return;
    }

    if (action === 'prompt') {
      const rest = args.slice(1).join(' ').trim();
      if (!rest) {
        const state = this.getAiChatState(chatId);
        await this.sendReply(
          chatId,
          messageId,
          state.prompt
            ? `🧠 Prompt chat này:\n${state.prompt}`
            : '🧠 Chưa có prompt riêng. Dùng: /ai prompt [nội dung] hoặc /ai prompt clear'
        );
        return;
      }
      if (rest.toLowerCase() === 'clear' || rest.toLowerCase() === 'off') {
        this.setAiChatState(chatId, { prompt: null });
        await this.sendReply(chatId, messageId, '✅ Đã xóa prompt riêng của chat này');
        return;
      }
      this.setAiChatState(chatId, { prompt: rest });
      await this.sendReply(chatId, messageId, '✅ Đã lưu prompt riêng cho chat này');
      return;
    }

    if (action === 'clear' || action === 'reset') {
      this.aiHistory.clear(chatId);
      await this.sendReply(chatId, messageId, '✅ Đã xóa lịch sử hội thoại AI (RAM) của chat này');
      return;
    }

    if (action === 'provider') {
      const provider = Ai.normalizeProvider(args[1]);
      if (!provider) {
        await this.sendReply(
          chatId,
          messageId,
          '❗ Dùng: /ai provider openai | claude | grok'
        );
        return;
      }
      this.settings.aiProvider = provider;
      Utils.saveSettings(this.settings);
      const next = Ai.describeAiSetup(this.settings);
      await this.sendReply(
        chatId,
        messageId,
        `✅ Provider → ${next.label}/${next.model} (${next.configured ? 'có key' : '⚠️ chưa key'})`
      );
      return;
    }

    if (action === 'model') {
      const model = args.slice(1).join(' ').trim();
      if (!model) {
        await this.sendReply(chatId, messageId, '❗ Dùng: /ai model [tên-model]');
        return;
      }
      if (model.toLowerCase() === 'clear' || model.toLowerCase() === 'default') {
        this.settings.aiModel = null;
      } else {
        this.settings.aiModel = model;
      }
      Utils.saveSettings(this.settings);
      const next = Ai.describeAiSetup(this.settings);
      await this.sendReply(chatId, messageId, `✅ Model → ${next.model}`);
      return;
    }

    await this.sendReply(
      chatId,
      messageId,
      '❗ /ai | /ai on|off [chatId] | /ai prompt ... | /ai clear | /ai provider ... | /ai model ...'
    );
  }

  getClaudeCodePilotState(chatId) {
    const gs = this.getGroupSettings(chatId);
    const setup = ClaudeCode.describeSetup();
    return {
      enabled: gs.claudeCodePilot === true,
      setup,
    };
  }

  setClaudeCodePilot(chatId, enabled) {
    const groupId = String(chatId);
    if (!this.settings.groupSettings) this.settings.groupSettings = {};
    const current = this.settings.groupSettings[groupId] || { replyEnabled: false };
    const next = { ...current, claudeCodePilot: enabled === true };
    if (!enabled) delete next.claudeCodePilot;
    this.settings.groupSettings[groupId] = next;
    Utils.saveSettings(this.settings);
    return this.getClaudeCodePilotState(groupId);
  }

  async handleClaudeCodeCommand(args, chatId, messageId) {
    const setup = ClaudeCode.describeSetup();
    const state = this.getClaudeCodePilotState(chatId);

    if (!args.length) {
      await this.sendReply(
        chatId,
        messageId,
        [
          `🦞 Claude Code pilot (chat này): ${state.enabled ? '🟢 BẬT' : '🔴 TẮT'}`,
          `Binary: ${setup.binaryOk ? setup.bin : '⚠️ chưa tìm thấy claude'}`,
          `Timeout: ${Math.round(setup.timeoutMs / 1000)}s`,
          '',
          'Trên iPhone: nhắn Telegram với userbot này (DM admin).',
          '/cc on — bật: tin tiếp theo chỉ cần nhắn thường (không cần /cc)',
          '/cc off — tắt',
          '/cc <yêu cầu> — hỏi một lần khi chưa bật mode',
          '',
          'App Claude trên iPhone không gắn trực tiếp session VPS — dùng Telegram.',
          'VPS cần: claude auth login (một lần).',
        ].join('\n')
      );
      return;
    }

    const action = String(args[0] || '').toLowerCase();
    if (action === 'on' || action === 'off') {
      if (action === 'on' && !setup.enabled) {
        await this.sendReply(chatId, messageId, '❌ Claude Code pilot bị tắt (CLAUDE_CODE_ENABLED=0)');
        return;
      }
      this.setClaudeCodePilot(chatId, action === 'on');
      await this.sendReply(
        chatId,
        messageId,
        action === 'on'
          ? '✅ Đã BẬT Claude Code pilot cho chat này.\nTừ giờ chỉ cần nhắn bình thường — không cần /cc.\nGõ /cc off để tắt.'
          : '❌ Đã TẮT Claude Code pilot cho chat này.\nTin thường không còn gửi tới Claude Code.'
      );
      Utils.log(`🦞 /cc ${action} chat ${chatId}`);
      return;
    }

    if (action === 'status') {
      await this.handleClaudeCodeCommand([], chatId, messageId);
      return;
    }

    const prompt = args.join(' ').trim();
    await this.runClaudeCodeAndReply(chatId, messageId, prompt, { continueSession: true });
  }

  async handleClaudeCodePilotMessage(message, messageText) {
    const chatId = message.chatId;
    const messageId = message.id;
    await this.runClaudeCodeAndReply(chatId, messageId, messageText, {
      continueSession: true,
    });
  }

  async runClaudeCodeAndReply(chatId, messageId, prompt, { continueSession = true } = {}) {
    const chatKey = String(chatId);
    if (this.claudeCodeBusy || this.claudeCodeBusyChats.has(chatKey)) {
      await this.sendReply(
        chatId,
        messageId,
        '⏳ Claude Code đang xử lý tin trước — gửi lại sau.'
      );
      return;
    }

    this.claudeCodeBusy = true;
    this.claudeCodeBusyChats.add(chatKey);
    try {
      await this.sendReply(chatId, messageId, '🦞 Đang nhờ Claude Code trên VPS…');
      const result = await ClaudeCode.runPrompt({
        prompt,
        cwd: process.cwd(),
        continueSession,
      });
      if (result.ok && result.text) {
        const text =
          result.text.length > 3500
            ? `${result.text.slice(0, 3490)}\n…(cắt)`
            : result.text;
        await this.sendReply(chatId, messageId, text);
        Utils.log(`🦞 Claude Code OK chat ${chatKey} (${result.text.length} chars)`);
        return;
      }
      await this.sendReply(
        chatId,
        messageId,
        `❌ Claude Code: ${result.error || 'không có output'}`
      );
      Utils.log(`🦞 Claude Code FAIL chat ${chatKey}: ${result.error}`);
    } catch (err) {
      await this.sendReply(chatId, messageId, `❌ Claude Code lỗi: ${err.message}`);
      Utils.log(`🦞 Claude Code exception: ${err.message}`);
    } finally {
      this.claudeCodeBusy = false;
      this.claudeCodeBusyChats.delete(chatKey);
      // Tránh vòng lặp: tin outgoing (Saved Messages) của chính bot bị coi là lệnh mới
      this.claudeCodeSuppressOutUntil.set(chatKey, Date.now() + 8000);
    }
  }

  async handleAiChatMessage(message, messageText, groupSettings) {
    const chatId = message.chatId;
    const chatKey = String(chatId);
    if (this.aiBusyChats.has(chatKey)) {
      Utils.log(`⏳ AI đang trả lời chat ${chatKey}, bỏ qua tin mới`);
      return;
    }

    const setup = Ai.describeAiSetup(this.settings);
    if (!setup.configured) {
      Utils.log(`⚠️ AI bật nhưng chưa có key (${setup.label}) — chat ${chatKey}`);
      return;
    }

    this.aiBusyChats.add(chatKey);
    try {
      const history = this.aiHistory.get(chatKey);
      const system =
        (groupSettings && groupSettings.aiPrompt) ||
        config.aiSystemPrompt;

      const replyText = await Ai.chatCompletion({
        settings: this.settings,
        system,
        messages: [...history, { role: 'user', content: messageText }],
      });

      this.aiHistory.push(chatKey, 'user', messageText);
      this.aiHistory.push(chatKey, 'assistant', replyText);

      const chunks = Utils.splitTelegramMessageChunks(replyText, 4000);
      for (let i = 0; i < chunks.length; i++) {
        await this.client.sendMessage(chatId, {
          message: chunks[i],
          ...(i === 0 ? { replyTo: message.id } : {}),
        });
      }
      Utils.log(`🧠 AI đã reply chat ${chatKey} (${replyText.length} ký tự)`);
    } catch (error) {
      Utils.log(`❌ AI reply lỗi chat ${chatKey}: ${error.message}`);
      try {
        await this.sendReply(
          chatId,
          message.id,
          `⚠️ AI lỗi: ${error.message}`.slice(0, 500)
        );
      } catch (_) {
        /* ignore */
      }
    } finally {
      this.aiBusyChats.delete(chatKey);
    }
  }

  async listControlChats(limit = 100) {
    const dialogs = await this.client.getDialogs({ limit });
    return dialogs.map((dialog) => {
      const entity = dialog.entity;
      const className = entity?.className || '';
      let id = entity?.id?.toString?.() || String(entity?.id || '');
      if (className === 'Channel') id = `-100${id}`;
      else if (className === 'Chat') id = `-${id}`;
      const gs = this.getGroupSettings(id);
      return {
        id,
        title: entity?.title || entity?.firstName || dialog.name || null,
        username: entity?.username || null,
        type: className || 'unknown',
        aiEnabled: gs.aiEnabled === true,
        replyEnabled: gs.replyEnabled === true,
      };
    });
  }

  async resolveControlPeer(chatId) {
    const s = String(chatId).trim();
    if (/^-?\d+$/.test(s)) {
      try {
        return await this.client.getEntity(BigInt(s));
      } catch (_) {
        return await this.client.getEntity(s);
      }
    }
    return await this.client.getEntity(s);
  }

  async getControlMessages(chatId, limit = 30) {
    const peer = await this.resolveControlPeer(chatId);
    const msgs = await this.client.getMessages(peer, { limit });
    return (msgs || []).map((m) => ({
      id: m.id,
      date: m.date,
      out: Boolean(m.out),
      text: m.message || m.text || '',
      senderId: m.senderId?.toString?.() || null,
    }));
  }

  async controlSendMessage(chatId, text, replyTo = null) {
    const peer = await this.resolveControlPeer(chatId);
    const sent = await this.client.sendMessage(peer, {
      message: String(text),
      ...(replyTo ? { replyTo: Number(replyTo) } : {}),
    });
    return {
      chatId: String(chatId),
      messageId: sent?.id ?? null,
    };
  }

  async controlRunCommand(chatId, text) {
    const cmd = String(text || '').trim();
    if (!cmd.startsWith('/')) {
      throw new Error('text must start with /');
    }
    const ownerId = this.me?.id != null ? String(this.me.id) : '';
    // Đảm bảo tài khoản userbot được coi là admin khi điều khiển qua API
    if (ownerId && !Utils.isAdmin(this.settings, ownerId)) {
      Utils.addAdmin(this.settings, ownerId);
      Utils.saveSettings(this.settings);
    }
    const fakeMessage = {
      senderId: ownerId || this.me?.id,
      chatId,
      id: 0,
      out: true,
      message: cmd,
      text: cmd,
    };
    await this.handleCommand(cmd, chatId, 0, fakeMessage);
    return { chatId: String(chatId), command: cmd };
  }

  // Helper để send reply
  async sendReply(chatId, messageId, text) {
    const send = () => this.client.sendMessage(chatId, { message: text, replyTo: messageId });
    try {
      await send();
    } catch (error) {
      // DM đến qua UpdateShortMessage: GramJS chưa có access hash của user → nạp dialogs rồi gửi lại
      if (/Could not find the input entity/i.test(error.message) && /^\d+$/.test(String(chatId))) {
        try {
          await this.client.getDialogs({ limit: 200 });
          await send();
          return;
        } catch (retryError) {
          Utils.log(`❌ Lỗi khi send reply: ${retryError.message}`);
          return;
        }
      }
      Utils.log(`❌ Lỗi khi send reply: ${error.message}`);
    }
  }

  // Kiểm tra instance khác
  checkSingleInstance() {
    const fs = require('fs');
    const pidFile = './bot.pid';
    
    try {
      if (fs.existsSync(pidFile)) {
        const oldPid = fs.readFileSync(pidFile, 'utf8').trim();
        
        // Kiểm tra nếu process cũ vẫn đang chạy
        try {
          process.kill(oldPid, 0); // Check if process exists
          Utils.log(`⚠️  Phát hiện bot khác đang chạy (PID: ${oldPid})`);
          Utils.log('🛑 Vui lòng dừng bot cũ trước khi chạy bot mới');
          process.exit(1);
        } catch (e) {
          // Process không tồn tại, có thể xóa file cũ
          Utils.log('🧹 Dọn dệp PID file cũ');
          fs.unlinkSync(pidFile);
        }
      }
      
      // Tạo PID file mới
      fs.writeFileSync(pidFile, process.pid.toString());
      Utils.log(`📝 Tạo PID file: ${process.pid}`);
      
    } catch (error) {
      Utils.log(`❌ Lỗi kiểm tra instance: ${error.message}`);
    }
  }

  // Cleanup khi thoát
  cleanup() {
    const fs = require('fs');
    const pidFile = './bot.pid';
    
    try {
      if (fs.existsSync(pidFile)) {
        fs.unlinkSync(pidFile);
        Utils.log('🧹 Đã xóa PID file');
      }
    } catch (error) {
      Utils.log(`❌ Lỗi cleanup: ${error.message}`);
    }
  }

  // Khởi chạy bot
  async start() {
    try {
      Utils.log('🚀 Khởi động Bank Transaction UserBot...');
      
      // Kiểm tra single instance
      this.checkSingleInstance();
      
      // Khởi tạo client
      const clientInitialized = await this.initializeClient();
      if (!clientInitialized) {
        throw new Error('Không thể khởi tạo Telegram client');
      }

      // Đăng ký event handlers
      this.setupEventHandlers();

      // Get thông tin user
      this.me = await this.client.getMe();
      Utils.log(`👤 Đăng nhập như: ${this.me.firstName} ${this.me.lastName || ''} (@${this.me.username || 'no_username'})`);

      this.isRunning = true;
      Utils.log('✅ UserBot đã sẵn sàng hoạt động!');
      Utils.log('📝 Admin: gõ /help2 để xem hướng dẫn đầy đủ');
      Utils.log(`🔄 Duplicate protection: ACTIVE`);
      Utils.log(`📊 Process ID: ${process.pid}`);

      this.controlServer = createControlServer(this);
      await this.controlServer.start();
      this.armPicQrReminders();
      this.refreshPicFwdPinsOnStart();

      // Keep alive
      while (this.isRunning) {
        await new Promise(resolve => setTimeout(resolve, 1000));
      }

    } catch (error) {
      Utils.log(`❌ Lỗi khi khởi chạy bot: ${error.message}`);
      this.cleanup();
      process.exit(1);
    }
  }

  // Dừng bot
  stop() {
    Utils.log('🛑 Đang dừng bot...');
    this.isRunning = false;
    if (this.controlServer) {
      this.controlServer.stop().catch(() => {});
    }
    if (this.client) {
      this.client.disconnect();
    }
    this.cleanup();
  }
}

// Khởi chạy bot
let bot = null;

async function shutdownStorage() {
  await Promise.race([
    Storage.close().catch(() => {}),
    new Promise((resolve) => setTimeout(resolve, 3000)),
  ]);
}

// Handle process signals
process.on('SIGINT', async () => {
  Utils.log('📤 Nhận tín hiệu SIGINT, đang dừng bot...');
  if (bot) bot.stop();
  await shutdownStorage();
  process.exit(0);
});

process.on('SIGTERM', async () => {
  Utils.log('📤 Nhận tín hiệu SIGTERM, đang dừng bot...');
  if (bot) bot.stop();
  await shutdownStorage();
  process.exit(0);
});

// Bắt lỗi không được handle
process.on('unhandledRejection', (reason, promise) => {
  Utils.log('❌ Unhandled Rejection at:', promise, 'reason:', reason);
});

process.on('uncaughtException', (error) => {
  Utils.log('❌ Uncaught Exception:', error);
  process.exit(1);
});

// Start bot
(async () => {
  await Storage.init({
    settings: nodePath.resolve(config.settingsFile),
    'pic-links': nodePath.resolve(Utils.picLinksFile()),
  });
  bot = new BankTransactionUserbot();
  await bot.start();
})();
