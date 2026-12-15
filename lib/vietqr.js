const parseNumberWithUnits = (str) => {
  if (!str || typeof str !== 'string') {
    return NaN;
  }
  
  // Loại bỏ khoảng trắng và chuyển thành chữ thường
  let cleanStr = str.trim().toLowerCase();
  
  // Kiểm tra xem có phải là số thuần túy không (trước khi loại bỏ dấu phẩy)
  if (/^-?\d+(\.\d+)?$/.test(cleanStr)) {
    return parseFloat(cleanStr);
  }
  
  // Kiểm tra và xử lý định dạng số có dấu phẩy hợp lệ
  // Định dạng hợp lệ: 1,234 hoặc 1,234,567 hoặc 1,234,567.89
  const commaNumberRegex = /^-?\d{1,3}(,\d{3})*(\.\d+)?$/;
  if (commaNumberRegex.test(cleanStr)) {
    // Loại bỏ dấu phẩy và chuyển thành số
    const numberStr = cleanStr.replace(/,/g, '');
    return parseFloat(numberStr);
  }
  
  // Loại bỏ dấu phẩy để xử lý các trường hợp khác (như 1tr, 2k)
  cleanStr = cleanStr.replace(/,/g, '');
  
  // Kiểm tra xem chuỗi có chứa ít nhất một đơn vị không
  if (!/[kmtr]/.test(cleanStr)) {
    return NaN;
  }
  
  // Kiểm tra xem chuỗi có chứa ký tự không hợp lệ không
  if (!/^[\d.kmtr]+$/.test(cleanStr)) {
    return NaN;
  }
  
  let result = 0;
  let processedStr = cleanStr;
  
  // Xử lý kết hợp các đơn vị khác nhau TRƯỚC (như 4m2k, 5tr3k)
  const mixedRegex = /(\d+(?:\.\d+)?)(m|tr)(\d+(?:\.\d+)?)k/g;
  let mixedMatch;
  while ((mixedMatch = mixedRegex.exec(processedStr)) !== null) {
    const mainValue = parseFloat(mixedMatch[1]);
    const mainUnit = mixedMatch[2];
    const kValue = parseFloat(mixedMatch[3]);
    
    if (!isNaN(mainValue) && !isNaN(kValue)) {
      // Xử lý phần chính (triệu)
      result += mainValue * 1000000;
      // Xử lý phần k (nghìn)
      result += kValue * 1000;
    }
  }
  // Loại bỏ phần đã xử lý kết hợp TRƯỚC
  processedStr = processedStr.replace(/\d+(?:\.\d+)?(m|tr)\d+(?:\.\d+)?k/g, '');
  
  // Xử lý triệu (tr) với số theo sau (như 3tr4, 2tr238)
  const trWithNumberRegex = /(\d+(?:\.\d+)?)tr(\d+)/g;
  let trWithNumberMatch;
  while ((trWithNumberMatch = trWithNumberRegex.exec(processedStr)) !== null) {
    const mainValue = parseFloat(trWithNumberMatch[1]);
    const followingValue = parseFloat(trWithNumberMatch[2]);
    if (!isNaN(mainValue) && !isNaN(followingValue)) {
      // Xử lý phần chính (triệu)
      result += mainValue * 1000000;
      // Xử lý phần theo sau
      if (followingValue < 10) {
        // Nếu là 1 chữ số: 3tr4 = 3,400,000 (4 * 100,000)
        result += followingValue * 100000;
      } else if (followingValue < 100) {
        // Nếu là 2 chữ số: 5tr35 = 5,350,000 (35 * 10,000)
        result += followingValue * 10000;
      } else if (followingValue < 1000) {
        // Nếu là 3 chữ số: 2tr238 = 2,238,000 (238 * 1,000)
        result += followingValue * 1000;
      } else {
        result += followingValue;
      }
    }
  }
  // Loại bỏ phần đã xử lý tr với số theo sau
  processedStr = processedStr.replace(/\d+(?:\.\d+)?tr\d+/g, '');
  
  // Xử lý triệu (m) với số theo sau (như 3m4, 2m238)
  const mWithNumberRegex = /(\d+(?:\.\d+)?)m(\d+)/g;
  let mWithNumberMatch;
  while ((mWithNumberMatch = mWithNumberRegex.exec(processedStr)) !== null) {
    const mainValue = parseFloat(mWithNumberMatch[1]);
    const followingValue = parseFloat(mWithNumberMatch[2]);
    if (!isNaN(mainValue) && !isNaN(followingValue)) {
      // Xử lý phần chính (triệu)
      result += mainValue * 1000000;
      // Xử lý phần theo sau
      if (followingValue < 10) {
        // Nếu là 1 chữ số: 3m4 = 3,400,000 (4 * 100,000)
        result += followingValue * 100000;
      } else if (followingValue < 100) {
        // Nếu là 2 chữ số: 5m35 = 5,350,000 (35 * 10,000)
        result += followingValue * 10000;
      } else if (followingValue < 1000) {
        // Nếu là 3 chữ số: 2m238 = 2,238,000 (238 * 1,000)
        result += followingValue * 1000;
      } else {
        result += followingValue;
      }
    }
  }
  // Loại bỏ phần đã xử lý m với số theo sau
  processedStr = processedStr.replace(/\d+(?:\.\d+)?m\d+/g, '');
  
  // Xử lý nghìn (k) với số theo sau (như 3k1, 3k12)
  const kWithNumberRegex = /(\d+(?:\.\d+)?)k(\d+)/g;
  let kWithNumberMatch;
  while ((kWithNumberMatch = kWithNumberRegex.exec(processedStr)) !== null) {
    const mainValue = parseFloat(kWithNumberMatch[1]);
    const followingValue = parseFloat(kWithNumberMatch[2]);
    if (!isNaN(mainValue) && !isNaN(followingValue)) {
      // Xử lý phần chính (nghìn)
      result += mainValue * 1000;
      // Xử lý phần theo sau
      if (followingValue < 10) {
        // Nếu là 1 chữ số: 3k1 = 3,100 (1 * 100)
        result += followingValue * 100;
      } else if (followingValue < 100) {
        // Nếu là 2 chữ số: 3k12 = 3,120 (12 * 10)
        result += followingValue * 10;
      } else {
        // Nếu là 3+ chữ số: 7k123 = 7,123 (123 * 1)
        result += followingValue;
      }
    }
  }
  // Loại bỏ phần đã xử lý k với số theo sau
  processedStr = processedStr.replace(/\d+(?:\.\d+)?k\d+/g, '');
  
  // Xử lý triệu (tr) đơn giản (không có số theo sau)
  const trRegex = /(\d+(?:\.\d+)?)tr/g;
  let trMatch;
  while ((trMatch = trRegex.exec(processedStr)) !== null) {
    const value = parseFloat(trMatch[1]);
    if (!isNaN(value)) {
      result += value * 1000000;
    }
  }
  // Loại bỏ phần đã xử lý tr
  processedStr = processedStr.replace(/\d+(?:\.\d+)?tr/g, '');
  
  // Xử lý triệu (m) đơn giản (không có số theo sau)
  const mRegex = /(\d+(?:\.\d+)?)m/g;
  let mMatch;
  while ((mMatch = mRegex.exec(processedStr)) !== null) {
    const value = parseFloat(mMatch[1]);
    if (!isNaN(value)) {
      result += value * 1000000;
    }
  }
  // Loại bỏ phần đã xử lý m
  processedStr = processedStr.replace(/\d+(?:\.\d+)?m/g, '');
  
  // Xử lý nghìn (k) đơn giản (không có số theo sau)
  const thousandRegex = /(\d+(?:\.\d+)?)k/g;
  let thousandMatch;
  while ((thousandMatch = thousandRegex.exec(processedStr)) !== null) {
    const value = parseFloat(thousandMatch[1]);
    if (!isNaN(value)) {
      result += value * 1000;
    }
  }
  
  // Nếu không có kết quả nào, trả về NaN
  if (result === 0) {
    return NaN;
  }
  
  return result;
};

const axios = require('axios');
const { Resvg } = require('@resvg/resvg-js');
// parseNumberWithUnits inlined above
const { findBankCode, BANK_MAPPING } = require('./bankMapping');
const { matchLabelToField, matchSpaceSeparatedLine, findLabelSeparatorIndex, hasLabelSeparator } = require('./qrBankKeywords');

// Removed Sepay integration - only using VietQR now

/**
 * Parse phần số đã gộp khoảng trắng (chỉ chữ số và dấu phân tách), không chứa chữ.
 */
const parseCompactAmountDigits = (cleanStr) => {
  if (!cleanStr) return NaN;
  if (/^\d+$/.test(cleanStr)) {
    return parseFloat(cleanStr);
  }
  const vietnameseFormatRegex = /^\d{1,3}(\.\d{3})+$/;
  if (vietnameseFormatRegex.test(cleanStr)) {
    return parseFloat(cleanStr.replace(/\./g, ''));
  }
  const commaFormatRegex = /^\d{1,3}(,\d{3})*(\.\d+)?$/;
  if (commaFormatRegex.test(cleanStr)) {
    return parseFloat(cleanStr.replace(/,/g, ''));
  }
  const europeanFormatRegex = /^\d{1,3}(\.\d{3})*,\d+$/;
  if (europeanFormatRegex.test(cleanStr)) {
    return parseFloat(cleanStr.replace(/\./g, '').replace(',', '.'));
  }
  if (/^\d+\.\d{1,2}$/.test(cleanStr)) {
    return parseFloat(cleanStr);
  }
  return NaN;
};

/**
 * Chuẩn hóa một đoạn có thể chỉ là số tiền (có/không hậu tố vnd/đ), không quét chữ trên cả dòng.
 */
const tryParseSingleAmountChunk = (chunk) => {
  if (!chunk || typeof chunk !== 'string') return NaN;
  let s = chunk.trim().toLowerCase();
  s = s.replace(/^đ+\s*/g, '');
  s = s.replace(/\s*(vnd|vnđ|đồng|dong)\s*$/gi, '');
  s = s.replace(/\s*đ\s*$/g, '');
  s = s.replace(/\s+/g, '');
  const n = parseCompactAmountDigits(s);
  if (!isNaN(n)) return n;
  return parseNumberWithUnits(chunk.trim());
};

/**
 * Hàm parse số tiền hỗ trợ nhiều định dạng Việt Nam.
 * Hỗ trợ dòng ghép nội dung (vd. "798.000 vnd HTTH chuyen tien") — không dùng replace global [vnđ…]
 * vì sẽ xóa chữ n trong "chuyen" và trả NaN → QR amount=0.
 *
 * @param {string} amountStr - Chuỗi số tiền cần parse
 * @returns {number} - Số tiền đã parse hoặc NaN nếu không hợp lệ
 */
const parseVietnameseAmount = (amountStr) => {
  if (!amountStr || typeof amountStr !== 'string') {
    return NaN;
  }

  const trimmed = amountStr.trim();
  let n = tryParseSingleAmountChunk(trimmed);
  if (!isNaN(n) && n > 0) return n;

  const leadDot = trimmed.match(/^(\d{1,3}(?:\.\d{3})+)(?:\s*(?:vnd|vnđ|đồng|dong|đ))?\b/i);
  if (leadDot) {
    n = tryParseSingleAmountChunk(leadDot[0]);
    if (!isNaN(n) && n > 0) return n;
  }
  const leadComma = trimmed.match(/^(\d{1,3}(?:,\d{3})+)(?:\s*(?:vnd|vnđ|đồng|dong|đ))?\b/i);
  if (leadComma) {
    n = tryParseSingleAmountChunk(leadComma[0]);
    if (!isNaN(n) && n > 0) return n;
  }

  const tailDot = trimmed.match(/(\d{1,3}(?:\.\d{3})+)(?:\s*(?:vnd|vnđ|đồng|dong|đ))?\s*$/i);
  if (tailDot) {
    n = tryParseSingleAmountChunk(tailDot[0]);
    if (!isNaN(n) && n > 0) return n;
  }
  const tailComma = trimmed.match(/(\d{1,3}(?:,\d{3})+)(?:\s*(?:vnd|vnđ|đồng|dong|đ))?\s*$/i);
  if (tailComma) {
    n = tryParseSingleAmountChunk(tailComma[0]);
    if (!isNaN(n) && n > 0) return n;
  }

  const unitAmount = parseNumberWithUnits(trimmed);
  if (!isNaN(unitAmount) && unitAmount > 0) {
    return unitAmount;
  }

  return NaN;
};

/**
 * Normalize tên để so sánh (bỏ dấu, viết hoa, loại bỏ khoảng trắng thừa)
 * @param {string} name - Tên cần normalize
 * @returns {string} - Tên đã normalize
 */
const normalizeName = (name) => {
  if (!name || typeof name !== 'string') {
    return '';
  }
  
  return name.trim()
    .toUpperCase()
    .replace(/À|Á|Ạ|Ả|Ã|Â|Ầ|Ấ|Ậ|Ẩ|Ẫ|Ă|Ằ|Ắ|Ặ|Ẳ|Ẵ/g, 'A')
    .replace(/È|É|Ẹ|Ẻ|Ẽ|Ê|Ề|Ế|Ệ|Ể|Ễ/g, 'E')
    .replace(/Ì|Í|Ị|Ỉ|Ĩ/g, 'I')
    .replace(/Ò|Ó|Ọ|Ỏ|Õ|Ô|Ồ|Ố|Ộ|Ổ|Ỗ|Ơ|Ờ|Ớ|Ợ|Ở|Ỡ/g, 'O')
    .replace(/Ù|Ú|Ụ|Ủ|Ũ|Ư|Ừ|Ứ|Ự|Ử|Ữ/g, 'U')
    .replace(/Ỳ|Ý|Ỵ|Ỷ|Ỹ/g, 'Y')
    .replace(/Đ/g, 'D')
    .replace(/\s+/g, ' ');
};

const ACCOUNT_LINE_PREFIX = /^(卡号|账号|帐号)[：:；]|^Card No[.:]|^card no[.:]|^Account[.:]|^account[.:]/i;
const BANK_LINE_PREFIX = /^(银行名称|银行)[：:；]|^Bank[.:]|^bank[.:]|^ngân hàng[：:]|^Ngân hàng[：:]/i;
const NAME_LINE_PREFIX = /^(提款姓名|持卡人姓名|名字|姓名|Tên|tên|ten|Name|name)([:：；]|\s+)/i;

/** Dòng chỉ 1 ký tự (vd. số thứ tự "1") — bỏ qua khi nhận diện QR. */
const isSkippableNoiseLine = (line) => String(line || '').trim().length === 1;

const compactDigitsOnly = (line) => String(line || '').trim().replace(/\s+/g, '');

/** STK: dòng chỉ gồm số (≥6 chữ số), bỏ qua dòng nhiễu 1 ký tự. */
const findFirstAccountInLines = (lines) => {
  for (let i = 0; i < lines.length; i++) {
    if (isSkippableNoiseLine(lines[i])) continue;
    let cleanLine = lines[i].trim();
    cleanLine = cleanLine.replace(ACCOUNT_LINE_PREFIX, '').trim();
    const compact = cleanLine.replace(/\s+/g, '');
    if (/^\d+$/.test(compact) && compact.length >= 6) {
      return { index: i, accountNumber: compact };
    }
  }
  return null;
};

const findAccountLineIndexByNumber = (lines, accountNumber) => {
  const acct = String(accountNumber || '').replace(/\s+/g, '');
  if (!acct) return -1;
  for (let i = 0; i < lines.length; i++) {
    if (compactDigitsOnly(lines[i]) === acct) return i;
  }
  return -1;
};

/**
 * Số tiền: ưu tiên dòng số (hoặc định dạng tiền) nằm *dưới* dòng STK trong tin.
 */
const findAmountBelowAccount = (lines, accountIndex, accountNumber) => {
  if (accountIndex < 0) return null;
  const acct = String(accountNumber || '').replace(/\s+/g, '');

  for (let i = accountIndex + 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (isSkippableNoiseLine(line)) continue;
    if (hasLabelSeparator(line)) {
      const sep = findLabelSeparatorIndex(line);
      if (matchLabelToField(line.slice(0, sep).trim())) continue;
    }
    if (matchSpaceSeparatedLine(line)) continue;

    const compact = compactDigitsOnly(line);
    if (/^\d+$/.test(compact) && compact !== acct) {
      const v = parseFloat(compact);
      if (v > 0) return v;
    }

    if (
      line.includes(',') ||
      line.includes('.') ||
      /[trkkmb]/i.test(line) ||
      /[vnđdong]/i.test(line)
    ) {
      const p = parseVietnameseAmount(line);
      if (!isNaN(p) && p > 0) return p;
    }
  }
  return null;
};

/** Lấy chuỗi số dài nhất (≥5) từ value nhãn STK — giữ số 0 đầu. */
const extractAccountDigitsFromValue = (value) => {
  if (!value || typeof value !== 'string') return null;
  const compact = value.replace(/[\s-]/g, '');
  const matches = compact.match(/\d{5,}/g);
  if (!matches || !matches.length) return null;
  return matches.reduce((a, b) => (a.length >= b.length ? a : b));
};

/**
 * Lớp 1: nhận dạng key : value (nhãn đa ngôn ngữ), thứ tự dòng tùy ý.
 * @returns {{ hadLabel: boolean, amountSeen: boolean, accountNumber, bankName, bankCode, accountName, amount, remark }}
 */
const extractLabeledFields = (message) => {
  const out = {
    hadLabel: false,
    amountSeen: false,
    accountNumber: null,
    bankName: null,
    bankCode: null,
    accountName: null,
    amount: undefined,
    remark: null
  };

  const lines = message.split(/\n/).map((l) => l.trim()).filter(Boolean);
  for (const line of lines) {
    const segments = line.split('|').map((s) => s.trim()).filter(Boolean);
    for (const part of segments) {
      const sep = findLabelSeparatorIndex(part);
      if (sep > 0) {
        const rawKey = part.slice(0, sep).trim();
        const value = part.slice(sep + 1).trim();
        if (!value) continue;

        const field = matchLabelToField(rawKey);
        if (!field) continue;
        out.hadLabel = true;

        switch (field) {
          case 'account': {
            const acct = extractAccountDigitsFromValue(value);
            if (acct) out.accountNumber = acct;
            break;
          }
          case 'bank': {
            const hit = findBankCode(value);
            if (hit) {
              out.bankName = value.trim();
              out.bankCode = hit.bankCode;
            }
            break;
          }
          case 'name': {
            const normalized = normalizeName(value);
            if (normalized) out.accountName = normalized;
            break;
          }
          case 'amount': {
            out.amountSeen = true;
            const a = parseVietnameseAmount(value);
            if (!isNaN(a) && a >= 0) out.amount = a;
            break;
          }
          case 'note':
            out.remark = value.trim();
            break;
          default:
            break;
        }
        continue;
      }

      const sp = matchSpaceSeparatedLine(part);
      if (sp) {
        out.hadLabel = true;
        switch (sp.field) {
          case 'account': {
            const acct = extractAccountDigitsFromValue(sp.value);
            if (acct) out.accountNumber = acct;
            break;
          }
          case 'bank': {
            const hit = findBankCode(sp.value);
            if (hit) {
              out.bankName = sp.value.trim();
              out.bankCode = hit.bankCode;
            }
            break;
          }
          case 'name': {
            const normalized = normalizeName(sp.value);
            if (normalized) out.accountName = normalized;
            break;
          }
          case 'amount': {
            out.amountSeen = true;
            const a = parseVietnameseAmount(sp.value);
            if (!isNaN(a) && a >= 0) out.amount = a;
            break;
          }
          case 'note':
            out.remark = sp.value.trim();
            break;
          default:
            break;
        }
        continue;
      }

      const bare = part.trim();
      if (!/^\d+$/.test(bare.replace(/\s+/g, ''))) {
        const hit = findBankCode(bare);
        if (hit) {
          out.hadLabel = true;
          out.bankName = bare;
          out.bankCode = hit.bankCode;
        }
      }
    }
  }
  return out;
};

/**
 * Dòng không phải nhãn đã biết — thử parse số tiền (tránh nhầm STK chỉ gồm chữ số).
 */
const scanUnlabeledAmountLine = (message, accountNumber) => {
  const lines = message.split(/\n/).map((l) => l.trim()).filter(Boolean);
  const acctCompact = accountNumber ? String(accountNumber).replace(/\s+/g, '') : '';
  const accountIdx = findAccountLineIndexByNumber(lines, acctCompact);

  const below = findAmountBelowAccount(lines, accountIdx, acctCompact);
  if (below != null && below > 0) return below;

  let bestDigit = null;
  for (const line of lines) {
    if (isSkippableNoiseLine(line)) continue;
    if (hasLabelSeparator(line)) {
      const sep = findLabelSeparatorIndex(line);
      if (matchLabelToField(line.slice(0, sep).trim())) continue;
    }
    if (matchSpaceSeparatedLine(line)) continue;

    const compact = line.replace(/\s+/g, '');
    if (acctCompact && compact === acctCompact) continue;

    if (/^\d+$/.test(compact)) {
      const v = parseFloat(compact);
      if (v > 0 && (bestDigit === null || v > bestDigit)) bestDigit = v;
      continue;
    }

    const p = parseVietnameseAmount(line);
    if (!isNaN(p) && p > 0) return p;
  }
  return bestDigit;
};

/** Các dòng chỉ gồm số khác STK và khác số tiền → gộp làm ghi chú (vd mã tham chiếu). */
const collectOrphanNumericRemarks = (message, accountNumber, amountNum) => {
  if (amountNum == null || isNaN(amountNum) || amountNum <= 0) return '';
  const lines = message.split(/\n/).map((l) => l.trim()).filter(Boolean);
  const acct = accountNumber ? String(accountNumber).replace(/\s+/g, '') : '';
  const amtKey = String(Math.trunc(Number(amountNum)));
  const parts = [];
  for (const line of lines) {
    if (isSkippableNoiseLine(line)) continue;
    if (matchSpaceSeparatedLine(line)) continue;
    if (hasLabelSeparator(line)) {
      const sep = findLabelSeparatorIndex(line);
      if (matchLabelToField(line.slice(0, sep).trim())) continue;
    }
    const c = line.replace(/\s+/g, '');
    if (!/^\d+$/.test(c)) continue;
    if (acct && c === acct) continue;
    if (c === amtKey) continue;
    parts.push(c);
  }
  return parts.join(' ');
};

/**
 * Lớp 2: heuristic theo dòng (tin không nhãn hoặc thiếu trường sau lớp KV).
 */
const parseTransferInfoHeuristic = (message) => {
  const lines = message.trim().split('\n').filter((line) => line.trim());
  if (lines.length < 3) {
    return null;
  }

  let accountNumber = null;
  let accountLineIndex = -1;
  let accountName = null;
  let bankName = null;
  let bankCode = null;
  let amount = null;
  let remark = '';

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim();
    const sp = matchSpaceSeparatedLine(raw);
    if (sp && sp.field === 'account') {
      const acct = extractAccountDigitsFromValue(sp.value);
      if (acct) {
        accountNumber = acct;
        accountLineIndex = i;
        break;
      }
    }
  }

  if (!accountNumber) {
    const acctHit = findFirstAccountInLines(lines);
    if (acctHit) {
      accountNumber = acctHit.accountNumber;
      accountLineIndex = acctHit.index;
    }
  }

  if (!accountNumber) {
    return null;
  }

  if (accountLineIndex < 0) {
    accountLineIndex = findAccountLineIndexByNumber(lines, accountNumber);
  }

  for (let i = 0; i < lines.length; i++) {
    let cleanBankName = lines[i].trim();
    cleanBankName = cleanBankName.replace(BANK_LINE_PREFIX, '').trim();
    const hit = findBankCode(cleanBankName);
    if (hit) {
      bankName = cleanBankName;
      bankCode = hit.bankCode;
      break;
    }
  }

  if (!bankName || !bankCode) {
    return null;
  }

  amount = findAmountBelowAccount(lines, accountLineIndex, accountNumber);

  if (!amount) {
    const acctCmp = String(accountNumber).replace(/\s+/g, '');
    let bestPure = null;
    for (let i = 0; i < lines.length; i++) {
      const amountStr = lines[i].trim();
      if (isSkippableNoiseLine(amountStr)) continue;
      const compact = amountStr.replace(/\s+/g, '');
      if (compact === acctCmp) continue;
      if (/^\d+$/.test(compact)) {
        const parsedAmount = parseFloat(compact);
        if (parsedAmount > 0 && (bestPure === null || parsedAmount > bestPure)) {
          bestPure = parsedAmount;
        }
      }
    }
    amount = bestPure;
  }

  if (!amount) {
    return null;
  }

  const looksLikeNameLine = (line) => {
    const stripped = line.replace(NAME_LINE_PREFIX, '').trim();
    if (stripped.length < 2) return null;
    if (!/[a-zA-ZÀ-ỹ\u3400-\u9FFF]/.test(stripped)) return null;
    if (findBankCode(stripped)) return null;
    return stripped;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (isSkippableNoiseLine(line)) continue;
    if (line === accountNumber || line === bankName) continue;
    if (compactDigitsOnly(line) === String(accountNumber).replace(/\s+/g, '')) continue;
    const parsedAmount = parseVietnameseAmount(line);
    if (!isNaN(parsedAmount) && parsedAmount > 0) continue;
    const candidate = looksLikeNameLine(line);
    if (candidate) {
      accountName = normalizeName(candidate);
      break;
    }
  }

  if (!accountName) {
    return null;
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (isSkippableNoiseLine(line)) continue;
    if (line === accountNumber || line === bankName || line === accountName) continue;
    if (accountName && normalizeName(line) === accountName) continue;
    const nameSep = findLabelSeparatorIndex(line);
    if (nameSep > 0 && matchLabelToField(line.slice(0, nameSep).trim())) continue;
    if (compactDigitsOnly(line) === String(accountNumber).replace(/\s+/g, '')) continue;
    const parsedAmount = parseVietnameseAmount(line);
    if (!isNaN(parsedAmount) && parsedAmount > 0) continue;
    if (line.length > 0) {
      remark = line;
      break;
    }
  }

  if (!remark.trim() && amount > 0) {
    const orphan = collectOrphanNumericRemarks(message, accountNumber, amount);
    if (orphan) remark = orphan;
  }

  return {
    accountNumber,
    accountName,
    bankName,
    bankCode,
    amount,
    remark
  };
};

/**
 * Phân tích thông tin chuyển khoản từ tin nhắn
 * - Lớp 1: nhãn key : value (VI/EN/ZH), không phụ thuộc thứ tự; thiếu số tiền → 0.
 * - Lớp 2: heuristic theo dòng như trước (cần đủ STK, bank, tên, số tiền).
 *
 * @param {string} message - Tin nhắn cần phân tích
 * @returns {Object|null} - Thông tin chuyển khoản hoặc null nếu không hợp lệ
 */
const parseTransferInfo = (message) => {
  if (!message || typeof message !== 'string') {
    return null;
  }

  const labeled = extractLabeledFields(message);
  if (
    labeled.hadLabel &&
    labeled.accountNumber &&
    labeled.bankCode &&
    labeled.accountName
  ) {
    let amt =
      labeled.amount !== undefined && !isNaN(labeled.amount) ? labeled.amount : undefined;
    if (!labeled.amountSeen || amt === undefined) {
      const loose = scanUnlabeledAmountLine(message, labeled.accountNumber);
      if (loose != null && loose > 0) amt = loose;
    }
    if (amt === undefined || isNaN(amt)) amt = 0;
    let remark = labeled.remark || '';
    if (!remark.trim() && amt > 0) {
      const orphan = collectOrphanNumericRemarks(message, labeled.accountNumber, amt);
      if (orphan) remark = orphan;
    }
    return {
      accountNumber: labeled.accountNumber,
      accountName: labeled.accountName,
      bankName: labeled.bankName,
      bankCode: labeled.bankCode,
      amount: amt,
      remark
    };
  }

  return parseTransferInfoHeuristic(message);
};

/**
 * Tạo URL VietQR cho tất cả ngân hàng
 * @param {Object} transferInfo - Thông tin chuyển khoản
 * @param {string} transferInfo.bankCode - Mã ngân hàng (numeric code)
 * @param {string} transferInfo.accountNumber - Số tài khoản
 * @param {string} transferInfo.accountName - Tên chủ tài khoản
 * @param {number} transferInfo.amount - Số tiền
 * @param {string} [remark=''] - Ghi chú chuyển khoản
 * @returns {string} - URL QR code
 */
const generateVietQRUrl = (transferInfo, remark = '') => {
  const { bankCode, accountNumber, accountName, amount } = transferInfo;
  const encodedAccountName = encodeURIComponent(accountName || '');
  const encodedRemark = encodeURIComponent(remark || '');
  const baseUrl = 'https://img.vietqr.io/image';
  const path = `${baseUrl}/${bankCode}-${accountNumber}-compact2.jpg`;
  const n = Number(amount);
  if (!n || n <= 0) {
    return `${path}?addInfo=${encodedRemark}&accountName=${encodedAccountName}`;
  }
  return `${path}?amount=${n}&addInfo=${encodedRemark}&accountName=${encodedAccountName}`;
};

/**
 * Kiểm tra xem tin nhắn có phải là thông tin chuyển khoản không
 * @param {string} message - Tin nhắn cần kiểm tra
 * @returns {boolean} - true nếu là thông tin chuyển khoản
 */
const isTransferMessage = (message) => {
  return parseTransferInfo(message) !== null;
};

/**
 * Tạo thông tin QR code để gửi ảnh
 * @param {Object} transferInfo - Thông tin chuyển khoản
 * @param {string} [remark=''] - Ghi chú chuyển khoản (tùy chọn, có thể lấy từ transferInfo.remark)
 * @returns {Object} - Object chứa URL ảnh và caption
 */
const generateQRResponse = (transferInfo, remark = '') => {
  const { accountNumber, accountName, bankName, amount } = transferInfo;
  
  // Sử dụng ghi chú từ transferInfo nếu có, nếu không thì dùng tham số remark
  const finalRemark = transferInfo.remark || remark;
  const qrUrl = generateVietQRUrl(transferInfo, finalRemark);
  
  // Format số tiền với dấu phẩy
  const formattedAmount = amount.toLocaleString('vi-VN');
  
  const caption = finalRemark ? `📝 Ghi chú: ${finalRemark}` : '';

  return {
    photo: qrUrl,
    caption: caption
  };
};

/**
 * VietQR trả SVG: khung là PNG nhúng, mã QR là path vẽ đè lên.
 * Lấy riêng PNG sẽ ra ô trống. Render cả SVG thành PNG rồi gửi cho Telegram.
 */
const fetchVietQRImage = async (qrUrl) => {
  const resp = await axios.get(qrUrl, {
    responseType: 'arraybuffer',
    timeout: 15000,
    maxRedirects: 5,
    headers: { Accept: 'image/svg+xml,image/png,image/jpeg,*/*' }
  });
  const contentType = String(resp.headers['content-type'] || '');
  const buf = Buffer.from(resp.data);
  if (contentType.includes('image/png') || contentType.includes('image/jpeg')) {
    return buf;
  }

  const svg = buf.toString('utf8');
  if (!svg.includes('<svg')) {
    throw new Error('VietQR không trả ảnh');
  }
  const resvg = new Resvg(svg, {
    fitTo: { mode: 'width', value: 540 }
  });
  return resvg.render().asPng();
};

module.exports = {
  parseTransferInfo,
  generateVietQRUrl,
  isTransferMessage,
  generateQRResponse,
  fetchVietQRImage,
  parseVietnameseAmount,
  normalizeName,
  BANK_MAPPING
}; 