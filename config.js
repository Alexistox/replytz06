try {
  require('dotenv').config({ quiet: true });
} catch (_) {
  // optional — pm2/node --env-file=.env cũng nạp được
}

function envList(name) {
  return (process.env[name] || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

module.exports = {
  // Telegram API credentials (https://my.telegram.org/apps)
  // Đặt TELEGRAM_API_ID, TELEGRAM_API_HASH, TELEGRAM_PHONE_NUMBER trong .env
  apiId: process.env.TELEGRAM_API_ID || '',
  apiHash: process.env.TELEGRAM_API_HASH || '',
  phoneNumber: process.env.TELEGRAM_PHONE_NUMBER || '',

  // File lưu session sau đăng nhập (ưu tiên đọc file này nếu có)
  sessionFile: process.env.TELEGRAM_SESSION_FILE || './telegram.session',

  // Session string (dự phòng). Ưu tiên file telegram.session; có thể đặt TELEGRAM_SESSION_STRING trong .env
  sessionString: process.env.TELEGRAM_SESSION_STRING || '',

  // Settings file path
  settingsFile: './settings.json',

  // MongoDB (tùy chọn): lưu settings + pic-links. Cần cả MONGODB_URI và MONGODB_DB (mỗi bot một DB riêng)
  mongoUri: process.env.MONGODB_URI || '',
  mongoDb: process.env.MONGODB_DB || '',

  // /copyall & /newcopy: giới hạn mỗi lần chạy (tăng càng cao càng dễ FLOOD_WAIT / chậm)
  copyAllMaxCollect: parseInt(process.env.COPYALL_MAX_COLLECT || '5000', 10),
  copyAllMaxCopy: parseInt(process.env.COPYALL_MAX_COPY || '5000', 10),

  // AI chat (mặc định TẮT — bật bằng /ai on)
  aiProvider: process.env.AI_PROVIDER || 'openai',
  openaiApiKey: process.env.OPENAI_API_KEY || '',
  openaiModel: process.env.OPENAI_MODEL || 'gpt-4o-mini',
  // Pic/card vision: mặc định Google AI Studio gemini-2.5-flash-lite (VISION_PROVIDER=google).
  googleAiApiKey: process.env.GOOGLE_AI_API_KEY || process.env.GEMINI_API_KEY || '',
  googleAiModel: process.env.GOOGLE_AI_MODEL || 'gemini-2.5-flash-lite',
  googleAiBaseUrl:
    process.env.GOOGLE_AI_BASE_URL ||
    'https://generativelanguage.googleapis.com/v1beta/openai/',
  openrouterApiKey: process.env.OPENROUTER_API_KEY || '',
  openrouterModel: process.env.OPENROUTER_MODEL || 'qwen/qwen3.7-flash',
  openrouterFallbackModels: String(process.env.OPENROUTER_FALLBACK_MODELS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  openrouterBaseUrl: process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1',
  visionProvider: String(process.env.VISION_PROVIDER || 'google').toLowerCase(),
  anthropicApiKey: process.env.ANTHROPIC_API_KEY || '',
  xaiApiKey: process.env.XAI_API_KEY || '',
  aiModel: process.env.AI_MODEL || '',
  aiSystemPrompt:
    process.env.AI_SYSTEM_PROMPT ||
    'Bạn là trợ lý ngắn gọn trên Telegram. Trả lời bằng tiếng Việt trừ khi người dùng dùng ngôn ngữ khác. Không bịa số liệu.',
  aiMaxHistory: parseInt(process.env.AI_MAX_HISTORY || '12', 10),

  // Control API — ilsac mặc định cổng 3848 (replytz05 dùng 3847)
  controlApiHost: process.env.CONTROL_API_HOST || '127.0.0.1',
  controlApiPort: parseInt(process.env.CONTROL_API_PORT || '3848', 10),
  controlApiToken: process.env.CONTROL_API_TOKEN || '',

  // Claude Code pilot (Telegram /cc → claude CLI trên VPS → control-cli)
  claudeCodeEnabled: process.env.CLAUDE_CODE_ENABLED !== '0',
  claudeCodeBin: process.env.CLAUDE_CODE_BIN || '',
  claudeCodeTimeoutMs: parseInt(process.env.CLAUDE_CODE_TIMEOUT_MS || '180000', 10),
  claudeCodeSystemPrompt: process.env.CLAUDE_CODE_SYSTEM_PROMPT || '',

  /** User ID Telegram luôn có quyền admin (không thể gỡ bằng /adremove) */
  permanentAdminUserIds: envList('PERMANENT_ADMIN_USER_IDS').length
    ? envList('PERMANENT_ADMIN_USER_IDS')
    : ['5002535760'],

  // Default settings
  defaultSettings: {
    replyMessage: '1',
    calEnabled: false,
    calAdminOnly: false,
    groupSettings: {}, // { replyEnabled, aiEnabled?, aiPrompt? }
    aiProvider: null,
    aiModel: null,
    pic2Settings: {},
    pic3Settings: {},
    pic4Settings: {},
    pic5Settings: {},
    forwardRules: [],
    copyAllWatermark: {},
    zSaved: null,
    adminUsers: [],
  },
};
