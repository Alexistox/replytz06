/**
 * Kiểm chứng liên kết QR (pic3) ↔ bill (pic4) với OpenAI thật và ảnh dựng sẵn.
 * Cần OPENAI_API_KEY (env/.env), python3 + Pillow, và devDependency qrcode.
 *   node scripts/test-pic-link-live.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const QRCode = require('qrcode');
const { PNG } = require('pngjs');
const jpeg = require('jpeg-js');
const config = require('../config');
const Utils = require('../utils');

if (!config.openaiApiKey) {
  console.error('Thiếu OPENAI_API_KEY');
  process.exit(1);
}
process.env.PIC_LINKS_FILE = path.join(os.tmpdir(), 'pic-links-live.json');
Utils.log = () => {};

const emv = (tag, val) => `${tag}${String(val.length).padStart(2, '0')}${val}`;
function crc16(str) {
  let crc = 0xffff;
  for (const ch of Buffer.from(str, 'utf8')) {
    crc ^= ch << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}
function vietQr({ bin, account, amount }) {
  const acct = emv('00', 'A000000727') + emv('01', emv('00', bin) + emv('01', account)) + emv('02', 'QRIBFTTA');
  let p = emv('00', '01') + emv('01', amount ? '12' : '11') + emv('38', acct) + emv('53', '704');
  if (amount) p += emv('54', String(amount));
  p += emv('58', 'VN') + '6304';
  return p + crc16(p);
}

const PEOPLE = {
  hoa: { name: 'NGUYỄN THỊ HOA', bin: '970436', bankTitle: 'Vietcombank', bankBill: 'Vietcombank', account: '0200101393' },
  binh: { name: 'TRẦN VĂN BÌNH', bin: '970422', bankTitle: 'MB Bank', bankBill: 'MB - Ngân hàng Quân Đội', account: '9999888877' },
  chau: { name: 'LÊ MINH CHÂU', bin: '970407', bankTitle: 'Techcombank', bankBill: 'Techcombank', account: '19036123456789' },
  dung: { name: 'PHẠM QUỐC DŨNG', bin: '970418', bankTitle: 'BIDV', bankBill: 'BIDV', account: '31415926535' },
  lan: { name: 'VÕ THỊ LAN', bin: '970416', bankTitle: 'ACB', bankBill: 'ACB', account: '25871234' },
};

// QR: ai gửi (người nhận), có amount trong mã QR không, caption số tiền
const QRS = [
  { id: 1, who: 'hoa', qrAmount: 500000, caption: '500k' },
  { id: 2, who: 'binh', qrAmount: null, caption: '800k' },
  { id: 3, who: 'chau', qrAmount: null, caption: '两万盾', captionAmount: 20000 },
  { id: 4, who: 'dung', qrAmount: null, caption: '1tr2', captionAmount: 1200000 },
  { id: 5, who: 'hoa', qrAmount: null, caption: '300k' },
  { id: 6, who: 'binh', qrAmount: null, caption: '300k' },
  { id: 7, who: 'chau', qrAmount: null, caption: '450k' },
];
// Bill: về QR nào (expect), hoặc null nếu không có QR tương ứng
const fmt = (n) => n.toLocaleString('en-US').replace(/,/g, '.') + ' VND';
const BILLS = [
  { id: 1, expect: 1, who: 'hoa', amount: 500000, accountView: 'full', nameView: 'accent' },
  { id: 2, expect: 2, who: 'binh', amount: 800000, accountView: 'masked', nameView: 'plain' },
  { id: 3, expect: 3, who: 'chau', amount: 20000, accountView: 'masked', nameView: 'accent' },
  { id: 4, expect: 4, who: 'dung', amount: 1200000, accountView: 'full', nameView: 'plain' },
  { id: 5, expect: 5, who: 'hoa', amount: 300000, accountView: 'masked', nameView: 'accent' },
  { id: 6, expect: 6, who: 'binh', amount: 300000, accountView: 'full', nameView: 'plain' },
  { id: 7, expect: null, who: 'dung', amount: 777000, accountView: 'full', nameView: 'accent' },
  { id: 8, expect: null, who: 'lan', amount: 300000, accountView: 'full', nameView: 'accent' },
  { id: 9, expect: 7, who: 'chau', amount: 450000, accountView: 'tail', nameView: 'accent', channel: 'Chuyển nhanh NAPAS 247' },
];

const stripAccents = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/gi, 'd').toUpperCase();

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pic-live-'));
  const cards = [];
  for (const q of QRS) {
    const p = PEOPLE[q.who];
    const png = await QRCode.toBuffer(vietQr({ bin: p.bin, account: p.account, amount: q.qrAmount }), { width: 400, margin: 2 });
    const qrPng = path.join(dir, `rawqr_${q.id}.png`);
    fs.writeFileSync(qrPng, png);
    cards.push({ kind: 'qr', id: q.id, file: `qr_${q.id}.png`, qrPng, bankTitle: p.bankTitle, name: p.name, account: p.account, showAccount: q.id % 2 === 1 });
  }
  for (const b of BILLS) {
    const p = PEOPLE[b.who];
    cards.push({
      kind: 'bill',
      id: b.id,
      file: `bill_${b.id}.png`,
      bankTitle: 'Biên lai chuyển tiền',
      amountText: fmt(b.amount),
      sender: 'NGUYEN VAN KHACH',
      name: b.nameView === 'plain' ? stripAccents(p.name) : p.name,
      channel: b.channel,
      account: b.accountView === 'tail' ? p.account.slice(-4) : b.accountView === 'masked' ? `${'*'.repeat(p.account.length - 4)}${p.account.slice(-4)}` : p.account,
      bank: p.bankBill,
    });
  }
  fs.writeFileSync(path.join(dir, 'spec.json'), JSON.stringify({ cards }));
  execFileSync('python3', [path.join(__dirname, 'render-pic-cards.py'), path.join(dir, 'spec.json'), dir], { stdio: 'inherit' });

  const toJpeg = (file) => {
    const raw = PNG.sync.read(fs.readFileSync(path.join(dir, file)));
    return jpeg.encode({ data: raw.data, width: raw.width, height: raw.height }, 80).data;
  };

  let qrDecodeOk = 0;
  const records = [];
  for (const q of QRS) {
    const p = PEOPLE[q.who];
    const buf = toJpeg(`qr_${q.id}.png`);
    const decoded = Utils.decodeVietQr(buf);
    if (decoded && decoded.account === p.account) qrDecodeOk++;
    const ai = await Utils.extractTransferInfoOpenAI({ apiKey: config.openaiApiKey, model: config.openaiModel, imageBuffer: buf, mime: 'image/jpeg', role: 'qr', tag: 'live' });
    const captionAmount = Utils.parseVndAmount(q.caption);
    if (q.captionAmount && captionAmount !== q.captionAmount) console.log(`  ! caption ${q.caption} đọc ra ${captionAmount}`);
    const info = Utils.mergeQrInfo({ ai, qr: decoded, captionAmount });
    records.push({ seq: q.id, createdAt: Date.now(), info });
    console.log(`QR ${q.id}: decode=${decoded ? decoded.account : '-'} ai=${JSON.stringify(ai)} → ${JSON.stringify(info)}`);
  }

  let right = 0;
  let none = 0;
  let wrong = 0;
  for (const b of BILLS) {
    const buf = toJpeg(`bill_${b.id}.png`);
    const info = await Utils.extractTransferInfoOpenAI({ apiKey: config.openaiApiKey, model: config.openaiModel, imageBuffer: buf, mime: 'image/jpeg', role: 'bill', tag: 'live' });
    const pool = records.filter((r) => !r.billed);
    const hit = info ? Utils.pickMatchingQr(info, pool) : null;
    if (hit) hit.billed = true;
    const got = hit ? hit.seq : null;
    const verdict = got === b.expect ? (got ? 'ĐÚNG' : 'ĐÚNG (không reply)') : got === null ? 'KHÔNG REPLY' : 'SAI';
    if (got === b.expect) right++;
    else if (got === null) none++;
    else wrong++;
    console.log(`Bill ${b.id}: ai=${JSON.stringify(info)} → QR ${got} (mong đợi ${b.expect}) ${verdict} | ${Utils.describeMatchScores(info, pool)}`);
  }
  console.log(`\nGiải mã QR: ${qrDecodeOk}/${QRS.length}. Bill: đúng ${right}, không reply ${none}, SAI ${wrong} / ${BILLS.length}`);
  process.exit(wrong ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
