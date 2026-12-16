const assert = require('assert');
const os = require('os');
const path = require('path');
const fs = require('fs');
process.env.PIC_LINKS_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pic-links-test-')), 'pic-links.json');
const Utils = require('./utils');
assert.ok(Utils.picLinksFile().startsWith(os.tmpdir()), 'test không được dùng pic-links.json thật');

const ok = Utils.parsePic3OnArgs(['-1001', '-1002', '123,@abc_def,self', 'ghi', 'chú']);
assert.deepStrictEqual(ok, {
  sourceGroupId: '-1001',
  destGroupId: '-1002',
  allowed: ['123', '@abc_def', 'self'],
  caption: 'ghi chú',
});
assert.ok(Utils.parsePic3OnArgs(['-1001', '-1002']).error);
assert.ok(Utils.parsePic3OnArgs(['abc', '-1002', '1']).error);
assert.ok(Utils.parsePic3OnArgs(['-1001', '-1001', '1']).error);
assert.ok(Utils.parsePic3OnArgs(['-1001', '-1001001'.replace('-1001001', '-1001'), '1']).error);
assert.ok(Utils.parsePic3OnArgs(['-1001', '-1002', 'x y']).error);
assert.ok(Utils.parsePic3OnArgs(['-1001', '-1002', '12a']).error);

assert.strictEqual(Utils.buildPic3Caption('', '', 1), '#1');
assert.strictEqual(Utils.buildPic3Caption('gốc', '', 2), 'gốc\n#2');
assert.strictEqual(Utils.buildPic3Caption('', 'riêng', 3), 'riêng\n#3');
assert.strictEqual(Utils.buildPic3Caption('gốc', 'riêng', 4), 'gốc\nriêng\n#4');
const long = Utils.buildPic3Caption('a'.repeat(2000), 'b', 12);
assert.ok(long.length <= 1024 && long.endsWith('\n#12'));

const settings = { pic3Settings: { '-1001234': [{ id: 'r1', enabled: true }] } };
assert.strictEqual(Utils.getPic3RulesForGroup(settings, '-1001234').length, 1);
assert.strictEqual(Utils.getPic3RulesForGroup(settings, '-100-1234'.replace('-100-', '-100')).length, 1);
assert.strictEqual(Utils.getPic3RulesForGroup(settings, '-999').length, 0);

assert.deepStrictEqual(Utils.parsePic3Ids('1,2,1,@ab_c').allowed, ['1', '2', '@ab_c']);
assert.ok(Utils.parsePic3Ids('').error);
assert.ok(Utils.parsePic3Ids('1,x y').error);

assert.strictEqual(Utils.getPicFwdRulesForGroup({ pic4Settings: { '-1001234': [{ id: 'r' }] } }, 'pic4Settings', '-1234').length, 1);
assert.strictEqual(Utils.getPicFwdRulesForGroup({ pic4Settings: {} }, 'pic4Settings', '-1').length, 0);
assert.strictEqual(typeof Utils.classifyVnTransferBillOpenAI, 'function');

const tbl = Utils.formatTable(
  [{ title: '#', max: 3 }, { title: 'Tên', max: 8 }],
  [[1, ['Nguyễn Văn A rất dài', 'x']], [2, '小明']]
).split('\n');
assert.strictEqual(tbl.length, 5);
assert.ok(tbl[2].includes('Nguyễn …'));
assert.ok(tbl.every((l) => Utils.displayWidth(l) <= 3 + 3 + 8));
const many = Utils.buildTableMessages({
  title: 'T',
  columns: [{ title: '#', max: 4 }, { title: 'Tên', max: 20 }],
  rows: Array.from({ length: 500 }, (_, i) => [i + 1, `Tên ${i}`]),
});
assert.ok(many.length > 1 && many.every((m) => m.length <= 3500 && m.includes('<pre>')));
assert.strictEqual(Utils.escapeHtml('a<b>&'), 'a&lt;b&gt;&amp;');

const stk = '1\nSTK: 1234567890\nNgân hàng: Vietcombank\nTên: NGUYEN VAN A\n500.000';
assert.strictEqual(Utils.looksLikeTransferInfoText(stk), true);
assert.strictEqual(Utils.looksLikeTransferInfoText('卡号 6222021234567890\n银行 工商银行\n姓名 张三'), true);
assert.strictEqual(Utils.looksLikeTransferInfoText('Xin chào, hôm nay thế nào'), false);
assert.strictEqual(Utils.looksLikeTransferInfoText('/pic3 on 123456789 987654321'), false);
assert.strictEqual(Utils.looksLikeTransferInfoText(''), false);
assert.strictEqual(Utils.looksLikeTransferInfoText('a'.repeat(700) + ' 1234567890'), false);
assert.strictEqual(Utils.looksLikeTransferInfoText('Tiền vào: +500,000 VND\nSố dư: 1,234,567'), false);
assert.strictEqual(typeof Utils.classifyVnTransferInfoTextOpenAI, 'function');
assert.strictEqual(typeof Utils.classifyTextOpenAI, 'function');
const longText = 'x'.repeat(3000);
const cap4096 = Utils.buildPic3Caption(longText, 'cap', 7, 4096);
assert.ok(cap4096.length <= 4096 && cap4096.endsWith('#7'));
assert.ok(Utils.buildPic3Caption(longText, 'cap', 7).length <= 1024);

const d1 = Date.UTC(2026, 11, 12, 16, 59, 0);
const d2 = Date.UTC(2026, 11, 12, 17, 0, 1);
assert.strictEqual(Utils.vnDateKey(d1), '2026-12-12');
assert.strictEqual(Utils.vnDateKey(d2), '2026-12-13');
const rr = { counter: 5 };
assert.strictEqual(Utils.nextPicFwdSeq(rr, d1), 6, 'rule cũ chưa có counterDate → coi là hôm nay, đếm tiếp');
Utils.commitPicFwdSeq(rr, 6, d1);
assert.strictEqual(rr.counterDate, '2026-12-12');
assert.strictEqual(Utils.nextPicFwdSeq(rr, d1), 7);
assert.strictEqual(Utils.nextPicFwdSeq(rr, d2), 1, 'qua 0h VN reset');
assert.strictEqual(Utils.picFwdCounterToday(rr, d2), 0);

for (const t of ['500k', 'ck 5tr nhé', '1.500.000', '1,500,000đ', '20 000', '300000', '2 triệu', '150 nghìn', '100K']) {
  assert.strictEqual(Utils.hasAmountInText(t), true, t);
}
for (const t of ['', 'ok', 'quên số tiền', '/pic3 list', '12', '500', 'sau 3 phút', null]) {
  assert.strictEqual(Utils.hasAmountInText(t), false, String(t));
}

assert.strictEqual(Utils.parseVndAmount('500k'), 500000);
assert.strictEqual(Utils.parseVndAmount('1,5tr'), 1500000);
assert.strictEqual(Utils.parseVndAmount('1.500.000đ'), 1500000);
assert.strictEqual(Utils.parseVndAmount('ok'), null);
assert.strictEqual(Utils.parseVndAmount('1tr2'), 1200000);
assert.strictEqual(Utils.parseVndAmount('1tr25'), 1250000);
assert.strictEqual(Utils.parseVndAmount('2k5'), 2500);
assert.strictEqual(Utils.parseVndAmount('3tr'), 3000000);
assert.strictEqual(Utils.hasAmountInText('1tr2'), true);
assert.strictEqual(Utils.accountsConsistent('999988877', '9999888877'), 'near', 'AI đọc thiếu một số');
assert.strictEqual(Utils.accountsConsistent('9999888877', '9999888878'), 'near');
assert.strictEqual(Utils.accountsConsistent('9999888877', '9999888897'), 'near');
assert.strictEqual(Utils.accountsConsistent('9999888877', '9999877777'), null);
assert.strictEqual(Utils.accountsConsistent('12345', '12346'), null, 'quá ngắn thì không dung sai');
assert.strictEqual(Utils.accountsConsistent('0068', '0123456780068'), 'partial', 'bill chỉ hiện đuôi STK không có dấu *');
assert.strictEqual(Utils.accountsConsistent('0123456780068', '0068'), 'partial');
assert.strictEqual(Utils.accountsConsistent('0069', '0123456780068'), null);
assert.strictEqual(Utils.accountsConsistent('68', '0123456780068'), null, 'đuôi quá ngắn');
assert.strictEqual(Utils.normalizeVnBank('Chuyển nhanh NAPAS 247'), '', 'NAPAS là kênh, không phải ngân hàng');
assert.strictEqual(Utils.normalizeVnBank('NAPAS'), '');
assert.strictEqual(Utils.normalizeVnBank('MB Bank'), 'MBBANK');
{
  const qr20 = { amount: 20000, account: '0123456780068', name: 'TRINH THI NHAT NU', bank: 'MBBANK' };
  const qr22 = { amount: 20000, account: '0123456785070', name: 'TRANG THI DIEN', bank: 'MBBANK' };
  const recs = [{ seq: 20, info: qr20, createdAt: Date.now() }, { seq: 22, info: qr22, createdAt: Date.now() }];
  const b1 = { amount: 20000, account: '0068', name: 'TRINH THI NHAT NU', bank: 'MBBANK' };
  assert.strictEqual(Utils.pickMatchingQr(b1, recs).seq, 20, 'bill đuôi 0068 khớp QR #20');
  const b2 = { amount: 20000, account: '5070', name: 'TRANG THI DIEN', bank: 'NAPAS' };
  assert.strictEqual(Utils.pickMatchingQr(b2, recs).seq, 22, 'bank NAPAS chung chung không gây mâu thuẫn');
}
assert.ok(Utils.scoreTransferMatch({ account: '999988877', amount: 300000, name: 'TRAN VAN BINH' }, { account: '9999888877', amount: 300000, name: 'TRAN VAN BINH' }) >= 4);
assert.strictEqual(Utils.scoreTransferMatch({ account: '999988877', amount: 300000, name: 'LE C' }, { account: '9999888877', amount: 300000, name: 'TRAN VAN BINH' }), -1, 'sai số TK gần giống nhưng khác tên → loại');

for (const [t, n] of [['两万盾', 20000], ['二万五', 25000], ['一百万', 1000000], ['五千', 5000], ['3万', 30000], ['1.5万', 15000], ['两万五千越南盾', 25000], ['一亿二千万', 120000000], ['三百二十万', 3200000], ['十万', 100000]]) {
  assert.strictEqual(Utils.parseCnAmount(t).amount, n, t);
  assert.strictEqual(Utils.parseVndAmount(t), n, t);
  assert.strictEqual(Utils.hasAmountInText(t), true, t);
}
for (const t of ['万一', '一个', '第三', '二号', '你好', '一百', '十元']) {
  assert.strictEqual(Utils.parseCnAmount(t), null, t);
}
assert.strictEqual(Utils.annotateCnAmount('两万盾'), '两万盾 (20,000)');
assert.strictEqual(Utils.annotateCnAmount('ck 两万盾 nhé'), 'ck 两万盾 (20,000) nhé');
assert.strictEqual(Utils.annotateCnAmount('20k 两万'), '20k 两万', 'đã có số thì giữ nguyên');
assert.strictEqual(Utils.annotateCnAmount('stk 123456789 两万'), 'stk 123456789 两万 (20,000)');
assert.strictEqual(Utils.annotateCnAmount('ok'), 'ok');
assert.strictEqual(Utils.buildPic3Caption('两万盾', '', 3), '两万盾 (20,000)\n#3');
assert.strictEqual(Utils.buildPic3Caption('两万盾', 'ghi chú', 3), '两万盾 (20,000)\nghi chú\n#3');
const mkInfo = (o) => Utils.normalizeTransferInfo(o);
const qrA = { id: 'a', info: mkInfo({ amount: 500000, account: '0123456789', name: 'Nguyễn Văn A', bank: 'Vietcombank' }) };
const qrB = { id: 'b', info: mkInfo({ amount: 800000, account: '0123456789', name: 'NGUYEN VAN A', bank: 'VCB' }) };
const qrC = { id: 'c', info: mkInfo({ amount: 500000, account: '9999888877', name: 'Tran B', bank: 'MB' }) };
const qrD = { id: 'd', info: mkInfo({ account: '5555666677', name: 'Le C' }) };
assert.strictEqual(Utils.pickMatchingQr(mkInfo({ amount: 500000, account: '0123456789', name: 'NGUYEN VAN A', bank: 'Ngân hàng TMCP Ngoại Thương Việt Nam Vietcombank' }), [qrA, qrB, qrC]).id, 'a');
assert.strictEqual(Utils.pickMatchingQr(mkInfo({ amount: 800000, account: '0123***789' }), [qrA, qrB, qrC]).id, 'b', 'STK che một phần + số tiền');
assert.strictEqual(Utils.pickMatchingQr(mkInfo({ account: '0123456789' }), [qrA, qrB]), null, 'cùng STK khác số tiền, bill không có số tiền → mơ hồ');
assert.strictEqual(Utils.pickMatchingQr(mkInfo({ amount: 500000 }), [qrA, qrC]), null, 'chỉ có số tiền → không đủ');
assert.strictEqual(Utils.pickMatchingQr(mkInfo({ amount: 500000, account: '1111222233' }), [qrA, qrC]), null, 'STK mâu thuẫn');
assert.strictEqual(Utils.pickMatchingQr(mkInfo({ account: '5555666677' }), [qrD]).id, 'd', 'chỉ khớp STK vẫn đủ');
assert.strictEqual(Utils.pickMatchingQr(mkInfo({ amount: 500000, name: 'Nguyen Van A' }), [qrA]).id, 'a', 'tên + số tiền đủ');
const recs = [
  { sourceGroupId: '-1001', destGroupId: '-1002', info: {}, createdAt: Date.now() },
  { sourceGroupId: '-1001', destGroupId: '-1002', info: {}, createdAt: Date.now(), billedAt: 1 },
  { sourceGroupId: '-1001', destGroupId: '-1009', info: {}, createdAt: Date.now() },
  { sourceGroupId: '-1001', destGroupId: '-1002', info: {}, createdAt: Date.now() - 4 * 86400000 },
];
assert.strictEqual(Utils.getLinkedPicQrRecords(recs, '-1002', '-1001').length, 1);

assert.strictEqual(typeof require('telegram/events/EditedMessage').EditedMessage, 'function');

const emv = (tag, val) => `${tag}${String(val.length).padStart(2, '0')}${val}`;
const crc16 = (str) => {
  let crc = 0xffff;
  for (const ch of Buffer.from(str, 'utf8')) {
    crc ^= ch << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
};
const vietQrPayload = ({ bin, account, amount, name }) => {
  const member = emv('00', bin) + emv('01', account);
  const acct = emv('00', 'A000000727') + emv('01', member) + emv('02', 'QRIBFTTA');
  let p = emv('00', '01') + emv('01', amount ? '12' : '11') + emv('38', acct) + emv('53', '704');
  if (amount) p += emv('54', String(amount));
  p += emv('58', 'VN');
  if (name) p += emv('59', name);
  p += '6304';
  return p + crc16(p);
};
const qrp = vietQrPayload({ bin: '970436', account: '0123456789', amount: 500000, name: 'NGUYEN VAN A' });
assert.deepStrictEqual(Utils.parseVietQrPayload(qrp), { amount: 500000, account: '0123456789', name: 'NGUYEN VAN A', bank: 'VIETCOMBANK', bin: '970436' });
assert.strictEqual(Utils.parseVietQrPayload(vietQrPayload({ bin: '970422', account: '9999888877' })).amount, null);
assert.strictEqual(Utils.parseVietQrPayload('hello world'), null);
assert.strictEqual(Utils.parseVietQrPayload('000201010211520400005303704'), null, 'không có tag 38');
assert.deepStrictEqual(Utils.mergeQrInfo({ ai: { amount: 1, account: '5555', name: 'AI', bank: 'ACB' }, qr: { amount: 2, account: '9999', bank: 'MBBANK' }, captionAmount: 3 }), { amount: 3, account: '9999', name: 'AI', bank: 'MBBANK', bin: null });
assert.deepStrictEqual(Utils.mergeQrInfo({ ai: null, qr: null, captionAmount: null }), { amount: null, account: null, name: null, bank: null, bin: null });

let QRCode = null;
try { QRCode = require('qrcode'); } catch (_e) { /* devDependency */ }
if (QRCode) {
  (async () => {
    const png = await QRCode.toBuffer(qrp, { width: 360, margin: 4 });
    assert.deepStrictEqual(Utils.decodeVietQr(png).account, '0123456789', 'giải mã QR từ PNG');
    const { PNG } = require('pngjs');
    const raw = PNG.sync.read(png);
    const jpg = require('jpeg-js').encode({ data: raw.data, width: raw.width, height: raw.height }, 85).data;
    const viaJpg = Utils.decodeVietQr(jpg);
    assert.strictEqual(viaJpg.bank, 'VIETCOMBANK', 'giải mã QR từ JPEG');
    assert.strictEqual(Utils.decodeVietQr(Buffer.from('not an image')), null);
  })().catch((e) => { console.error(e); process.exit(1); });
}

for (const [rec, expect] of [
  [[{ seq: 1, createdAt: Date.now(), info: { amount: 200000 } }], 1],
  [[{ seq: 1, createdAt: Date.now(), info: { amount: 200000 } }, { seq: 2, createdAt: Date.now(), info: { amount: 200000 } }], null],
  [[{ seq: 1, createdAt: Date.now(), info: { amount: 200000 } }, { seq: 2, createdAt: Date.now(), info: { amount: 300000 } }], 1],
  [[{ seq: 1, createdAt: Date.now() - 20 * 3600 * 1000, info: { amount: 200000 } }], null],
  [[{ seq: 1, createdAt: Date.now(), info: { amount: 200000, name: 'TRAN B' } }], null],
]) {
  const r = Utils.pickMatchingQr({ amount: 200000, name: 'LE C' }, rec);
  assert.strictEqual(r ? r.seq : null, expect === 1 ? 1 : null, JSON.stringify(rec));
}

const config = require('./config');
const src = fs.readFileSync(require.resolve('./index.js'), 'utf8');
const kindsSrc = src.slice(src.indexOf('const PIC_FORWARD_KINDS'), src.indexOf('class BankTransactionUserbot'));
const bodySrc = src.slice(src.indexOf('  picKind(kindKey)'), src.indexOf('  rateChatId(message)'));
const Api = { messages: { SendReaction: function (a) { Object.assign(this, a); } }, ReactionEmoji: function (a) { Object.assign(this, a); } };
const { PIC_FORWARD_KINDS, T } = new Function(
  'Utils', 'config', 'Api', 'Buffer', 'require',
  `${kindsSrc}\nreturn { PIC_FORWARD_KINDS, T: class T {${bodySrc}} };`
)(Utils, config, Api, Buffer, require);

(async () => {
  const origLog = Utils.log;
  const origSave = Utils.saveSettings;
  Utils.log = process.env.DBG ? (m) => console.log("LOG", m) : () => {};
  config.openaiApiKey = config.openaiApiKey || 'test';
  Utils.saveSettings = () => true;
  const files = [];
  const edits = [];
  const invokes = [];
  let sender = 555n;
  const obj = Object.assign(new T(), {
    settings: {},
    picFwdQueues: new Map(),
    picFwdPending: new Map(),
    picLinks: [],
    picFwdOutboundUntil: new Map(),
    processedMessages: new Map(),
    sendReply: async () => {},
    triggerPic2ForForwardedPhotos: async () => {},
    getMeCached: async () => ({ id: 1n }),
    resolvePic2Sender: async () => ({ id: sender }),
    client: {
      downloadMedia: async () => Buffer.from('img'),
      sendFile: async (to, o) => { files.push({ to, caption: o.caption }); return { id: 900 + files.length }; },
      sendMessage: async (to, o) => ({ id: 800, to, message: o && o.message }),
      editMessage: async (to, o) => { edits.push({ to, ...o }); },
      pinMessage: async () => {},
      unpinMessage: async () => {},
      invoke: async (r) => { invokes.push(r); },
      getInputEntity: async () => ({}),
    },
  });
  PIC_FORWARD_KINDS.pic3.classify = async () => true;
  PIC_FORWARD_KINDS.pic4.classify = async () => true;
  await obj.handlePicFwdCommand('pic3', ['on', '-1001', '-1002', '555', 'x'], 'c', 1);
  await obj.handlePicFwdCommand('pic4', ['on', '-1001', '-1003', '555'], 'c', 1);
  const photo = (id, caption = '') => ({ id, message: caption, media: { className: 'MessageMediaPhoto' }, chatId: -1001 });
  const text = (id, t, extra = {}) => ({ id, message: t, chatId: -1001, ...extra });
  const edited = (m) => ({ message: m });

  await obj.checkPicFwdMessage('pic3', photo(10, '500k'));
  assert.strictEqual(obj.picFwdPending.size, 0, 'có số tiền thì không chờ');

  await obj.checkPicFwdMessage('pic3', photo(11));
  assert.strictEqual(files[1].caption, 'x\n#2');
  assert.strictEqual(obj.picFwdPending.size, 1);
  await obj.handlePicFwdEditedMessage(edited(photo(11, 'chưa có tiền')));
  assert.strictEqual(edits.length, 0, 'edit không có số tiền thì bỏ qua');
  await obj.handlePicFwdEditedMessage(edited(photo(11, '2tr')));
  assert.deepStrictEqual(edits[0], { to: '-1002', message: 902, text: '2tr\nx\n#2' });

  assert.strictEqual(await obj.checkPicFwdLateAmountText(text(12, '3tr')), true, 'tin kế tiếp có số tiền');
  assert.deepStrictEqual(edits[1], { to: '-1002', message: 902, text: '3tr\nx\n#2' });
  assert.strictEqual(obj.picFwdPending.size, 0);
  assert.strictEqual(await obj.checkPicFwdLateAmountText(text(13, '4tr')), false, 'đã đóng mục chờ');

  await obj.checkPicFwdMessage('pic3', photo(20));
  sender = 777n;
  assert.strictEqual(await obj.checkPicFwdLateAmountText(text(21, '5tr')), false, 'người gửi khác');
  sender = 555n;
  assert.strictEqual(await obj.checkPicFwdLateAmountText(text(22, '5tr', { replyTo: { replyToMsgId: 999 } })), false, 'reply tin khác');
  assert.strictEqual(await obj.checkPicFwdLateAmountText(text(23, 'ok')), false, 'không có số tiền');
  assert.strictEqual(await obj.checkPicFwdLateAmountText(text(24, '5tr', { replyTo: { replyToMsgId: 20 } })), true, 'reply đúng ảnh');

  await obj.checkPicFwdMessage('pic3', photo(30));
  const entry = [...obj.picFwdPending.values()][0];
  entry.expiresAt = Date.now() - 1;
  const n = edits.length;
  assert.strictEqual(await obj.checkPicFwdLateAmountText(text(31, '6tr')), false, 'quá hạn');
  await obj.handlePicFwdEditedMessage(edited(photo(30, '6tr')));
  assert.strictEqual(edits.length, n);

  await obj.checkPicFwdMessage('pic4', photo(40));
  assert.strictEqual(obj.picFwdPending.size, 0, 'pic4 không chờ số tiền');

  const fc = files.length;
  await obj.checkPicFwdMessage('pic3', photo(50, '两万盾'));
  assert.strictEqual(files[fc].caption.startsWith('两万盾 (20,000)\nx\n#'), true, files[fc].caption);
  assert.strictEqual(obj.picFwdPending.size, 0, 'chữ Hán có số tiền thì không chờ');

  // Pic3 ↔ Pic4 liên kết
  const origSaveLinks = Utils.savePicLinks;
  const origExtract = Utils.extractTransferInfoOpenAI;
  const origClassifyBill = Utils.classifyAndExtractVnBillOpenAI;
  Utils.savePicLinks = () => {};
  const extractQueue = [];
  Utils.extractTransferInfoOpenAI = async () => extractQueue.shift() || null;
  Utils.classifyAndExtractVnBillOpenAI = async () => {
    const info = extractQueue.shift();
    if (!info) return null;
    return { isBill: true, info };
  };
  const sendOpts = [];
  const origSendFile = obj.client.sendFile;
  obj.client.sendFile = async (to, o) => { sendOpts.push({ to, replyTo: o.replyTo }); return origSendFile(to, o); };
  obj.picLinks = [];
  obj.settings = {};
  files.length = 0;
  await obj.handlePicFwdCommand('pic3', ['on', '-1001', '-1002', '555'], 'c', 1);
  await obj.handlePicFwdCommand('pic4', ['on', '-1002', '-1001', '555'], 'c', 1);

  extractQueue.push(mkInfo({ amount: 500000, account: '0123456789', name: 'Nguyen Van A', bank: 'VCB' }));
  await obj.checkPicFwdMessage('pic3', photo(100, '500k'));
  extractQueue.push(mkInfo({ account: '9999888877', name: 'Tran B', bank: 'MB' }));
  await obj.checkPicFwdMessage('pic3', photo(101, '800k'));
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(obj.picLinks.length, 2);
  assert.strictEqual(obj.picLinks[1].info.amount, 800000, 'số tiền lấy từ caption nếu QR không có');

  const billMsg = (id) => ({ id, message: '', media: { className: 'MessageMediaPhoto' }, chatId: -1002 });
  extractQueue.push(mkInfo({ amount: 800000, account: '9999888877', name: 'TRAN B' }));
  sendOpts.length = 0;
  await obj.checkPicFwdMessage('pic4', billMsg(200));
  assert.deepStrictEqual(sendOpts[0], { to: '-1001', replyTo: 101 }, 'bill reply đúng QR #2');
  assert.ok(obj.picLinks[1].billedAt);

  extractQueue.push(mkInfo({ amount: 800000, account: '9999888877' }));
  await obj.checkPicFwdMessage('pic4', billMsg(201));
  assert.strictEqual(sendOpts[1].replyTo, undefined, 'QR đã có bill → gửi thường');

  extractQueue.push(mkInfo({ amount: 123 }));
  await obj.checkPicFwdMessage('pic4', billMsg(202));
  assert.strictEqual(sendOpts[2].replyTo, undefined, 'thiếu thông tin → gửi thường');
  extractQueue.push(null);
  await obj.checkPicFwdMessage('pic4', billMsg(203));
  assert.strictEqual(sendOpts.length, 3, 'AI lỗi → không gửi');

  extractQueue.push(mkInfo({ amount: 500000, account: '0123456789' }));
  obj.client.sendFile = async (to, o) => {
    if (o.replyTo) throw new Error('MESSAGE_ID_INVALID');
    return origSendFile(to, o);
  };
  await obj.checkPicFwdMessage('pic4', billMsg(204));
  assert.ok(!obj.picLinks[0].billedAt, 'reply lỗi → gửi lại không reply, không đánh dấu');

  obj.client.sendFile = async (to, o) => { sendOpts.push({ to, replyTo: o.replyTo }); return origSendFile(to, o); };
  obj.picLinks.length = 0;
  sendOpts.length = 0;
  const reacts = () => invokes.filter((r) => r.reaction && r.reaction[0].emoticon === '👌');
  for (const [id, cap] of [[300, '100k'], [301, '200k'], [302, '150k'], [303, '150k']]) {
    extractQueue.push(null);
    await obj.checkPicFwdMessage('pic3', photo(id, cap));
  }
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(obj.picLinks.length, 4);
  assert.strictEqual(obj.picLinks[1].info.amount, 200000, 'AI lỗi vẫn giữ số tiền caption');

  extractQueue.push(mkInfo({ amount: 200000, name: 'Ai Do' }));
  invokes.length = 0;
  sendOpts.length = 0;
  await obj.checkPicFwdMessage('pic4', billMsg(400));
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(sendOpts[0].replyTo, 301, 'chỉ một QR trùng số tiền → reply');
  assert.strictEqual(reacts().length, 3, 'OK trên QR gốc A, QR #N ở B, và ảnh bill ở B');
  assert.deepStrictEqual(
    reacts().map((r) => String(r.msgId)).sort(),
    ['301', '400', String(obj.picLinks[1].destMessageId)].sort()
  );
  assert.ok(obj.picLinks[1].destOkAt, 'QR khớp được đánh dấu đã OK ở B');
  assert.strictEqual(obj.picLinks[1].billMessageId, 400);

  extractQueue.push(mkInfo({ amount: 150000 }));
  invokes.length = 0;
  await obj.checkPicFwdMessage('pic4', billMsg(401));
  assert.strictEqual(sendOpts[1].replyTo, undefined, 'hai QR cùng số tiền, không đủ thông tin → gửi thường');
  assert.strictEqual(reacts().length, 0, 'không reply thì không react OK');
  assert.ok(!obj.picLinks[2].destOkAt && !obj.picLinks[3].destOkAt, 'bill không khớp thì không OK QR ở B');

  extractQueue.push(mkInfo({ amount: 150000, name: 'Le C' }));
  obj.picLinks[3].info.name = 'LE C';
  await obj.checkPicFwdMessage('pic4', billMsg(402));
  assert.strictEqual(sendOpts[2].replyTo, 303, 'cùng số tiền nhưng tên phân biệt được');

  process.env.PIC_LINK_REACTION = '';
  extractQueue.push(mkInfo({ amount: 100000 }));
  invokes.length = 0;
  await obj.checkPicFwdMessage('pic4', billMsg(403));
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(sendOpts[3].replyTo, 300);
  assert.strictEqual(reacts().length, 0, 'PIC_LINK_REACTION rỗng thì tắt react');
  delete process.env.PIC_LINK_REACTION;

  Utils.savePicLinks = origSaveLinks;
  Utils.extractTransferInfoOpenAI = origExtract;
  Utils.classifyAndExtractVnBillOpenAI = origClassifyBill;
  Utils.log = origLog;
  Utils.saveSettings = () => true;
  {
  const info = { amount: 20000, account: '1234567890068', name: 'TRINH THI NHAT NU', bank: 'MBBANK' };
  const bill = { amount: 20000, account: '0068', name: 'TRINH THI NHAT NU', bank: 'MBBANK' };
  const recs = [{ seq: 20, createdAt: 1000, info }, { seq: 29, createdAt: 2000, info: { ...info } }];
  assert.strictEqual(Utils.pickMatchingQr(bill, recs, 4, 3000).seq, 29, 'QR trùng hệt nhau: chọn QR mới nhất');
  const other = { seq: 30, createdAt: 2500, info: { ...info, account: '9990000068', name: 'LE VAN A' } };
  const recs2 = [{ seq: 20, createdAt: 1000, info }, { seq: 29, createdAt: 2000, info: { ...info, account: '5550000068' } }];
  assert.strictEqual(Utils.pickMatchingQr(bill, recs2, 4, 3000), null, 'QR khác STK cùng đuôi: vẫn không đoán');
  assert.strictEqual(Utils.pickMatchingQr(bill, [...recs, other], 4, 3000).seq, 29);
}
{
  const qr = { amount: 20000, account: 'VQRQAEEAE0068', name: 'TRINH THI NHAT NU', bank: 'MBBANK' };
  const ok = (bill) => Utils.matchTransferDetail(bill, qr).score;
  assert.ok(ok({ amount: 20000, account: '0867417913', name: 'TRINH THI NHAT NU', bank: 'MBBANK' }) >= 4, 'STK trên ảnh khác mã QR chứa chữ: vẫn khớp theo tên/bank/tiền');
  assert.ok(ok({ amount: 20000, account: '0068', name: 'TRINH THI NHAT NU', bank: 'NAPAS' }) >= 4);
  assert.ok(ok({ amount: 20000, name: 'TRINH THI NHAT NU' }) >= 4);
  assert.strictEqual(ok({ amount: 20000, account: '0867417913', name: 'LE VAN A', bank: 'MBBANK' }), -1, 'khác tên thì không khớp');
  assert.strictEqual(ok({ amount: 30000, account: '0867417913', name: 'TRINH THI NHAT NU', bank: 'MBBANK' }), -1, 'khác tiền thì không khớp');
}
{
  const day = Date.parse('2026-12-14T05:00:00Z');
  const rule = { counter: 0 };
  const send = (destId, now = day) => {
    const seq = Utils.nextPicFwdSeq(rule, now);
    Utils.commitPicFwdSeq(rule, seq, now);
    Utils.recordPicFwdSent(rule, { seq, destMessageId: destId, sourceGroupId: '-100A', sourceMessageId: destId + 1000 }, now);
    return seq;
  };
  const del = (destId, now = day) => Utils.releasePicFwdSeq(rule, (e) => e.destMessageId === destId, now);
  assert.deepStrictEqual([send(1), send(2), send(3), send(4), send(5)], [1, 2, 3, 4, 5]);
  assert.strictEqual(del(3).seq, 3);
  assert.deepStrictEqual(rule.freeSeqs, [3]);
  assert.strictEqual(send(6), 3, 'xoá giữa: tin mới lấp số trống');
  assert.strictEqual(send(7), 6, 'hết chỗ trống thì nối tiếp số lớn nhất');
  del(7); del(2); del(5);
  assert.deepStrictEqual(rule.freeSeqs, [2, 5, 6]);
  assert.strictEqual(send(8), 2, 'nhiều số trống: lấy số nhỏ nhất');
  assert.strictEqual(send(9), 5);
  assert.strictEqual(send(10), 6);
  assert.strictEqual(send(11), 7, 'xoá tin cuối rồi gửi: nối tiếp bình thường');
  assert.strictEqual(del(999), null, 'tin không có trong nhật ký');
  assert.strictEqual(Utils.releasePicFwdSeq(rule, (e) => e.sourceMessageId === 1011, day).seq, 7, 'xoá theo tin gốc');
  const nextDay = day + 24 * 3600 * 1000;
  assert.strictEqual(del(4, nextDay), null, 'ngày mới: bỏ qua tin ngày cũ');
  assert.strictEqual(Utils.nextPicFwdSeq(rule, nextDay), 1, 'ngày mới: đếm lại từ 1');
  Utils.commitPicFwdSeq(rule, 1, nextDay);
  assert.deepStrictEqual([rule.counter, rule.freeSeqs, rule.sent], [1, undefined, undefined]);
}
{
  const day = Date.parse('2026-12-14T05:00:00Z');
  const rule = { counter: 0 };
  const send = (destId, now = day) => {
    const seq = Utils.nextPicFwdSeq(rule, now);
    Utils.commitPicFwdSeq(rule, seq, now);
    Utils.recordPicFwdSent(rule, { seq, destMessageId: destId, sourceGroupId: '-100A', sourceMessageId: destId + 1000 }, now);
    return seq;
  };
  assert.deepStrictEqual([send(1), send(2), send(3)], [1, 2, 3]);
  Utils.releasePicFwdSeq(rule, (e) => e.destMessageId === 2, day);
  assert.deepStrictEqual(rule.freeSeqs, [2]);
  assert.strictEqual(Utils.setPicFwdNextSeq(rule, 20, day), true);
  assert.strictEqual(rule.counter, 19);
  assert.strictEqual(rule.freeSeqs, undefined);
  assert.strictEqual(rule.sent, undefined);
  assert.strictEqual(Utils.nextPicFwdSeq(rule, day), 20, 'sau khi set: tin tiếp theo là N');
  assert.strictEqual(send(20), 20);
  assert.strictEqual(send(21), 21, 'tin sau N là N+1');
  assert.strictEqual(send(22), 22, 'tin sau nữa là N+2');
  Utils.releasePicFwdSeq(rule, (e) => e.destMessageId === 21, day);
  assert.strictEqual(send(23), 21, 'xoá tin gửi sau lệnh: lấp số trống');
  assert.strictEqual(Utils.releasePicFwdSeq(rule, (e) => e.destMessageId === 2, day), null, 'xoá tin cũ trước lệnh không kéo số về');
  assert.strictEqual(Utils.setPicFwdNextSeq(rule, 0, day), false);
  assert.strictEqual(Utils.setPicFwdNextSeq(rule, 1.5, day), false);
  const nextDay = day + 24 * 3600 * 1000;
  assert.strictEqual(Utils.nextPicFwdSeq(rule, nextDay), 1, 'qua 0h VN vẫn reset về 1');
}
{
  const ok = [
    'bảo trì', 'baotri', 'bảo tri', 'bao trì', 'BẢO TRÌ', 'Bao Tri', 'BAOTRI',
    'khong chuyen duoc', 'không chuyển được', 'KHONG CHUYEN DUOC', 'Khong Chuyen Duoc',
  ];
  for (const t of ok) {
    assert.strictEqual(Utils.isPic3MaintenanceReplyText(t), true, `phải khớp: ${t}`);
  }
  assert.strictEqual(Utils.isPic3MaintenanceReplyText('bảo trì nhé'), false, 'câu dài không khớp');
  assert.strictEqual(Utils.isPic3MaintenanceReplyText('ok'), false);
  assert.strictEqual(Utils.isPic3MaintenanceReplyText(''), false);
}


{
  assert.strictEqual(Utils.findVietQrBankCode('MB'), '970422');
  assert.strictEqual(Utils.findVietQrBankCode('Vietcombank'), '970436');
  const urlAmt = Utils.generateVietQRUrl({ bankCode: '970422', accountNumber: '123', accountName: 'A', amount: 50000 });
  assert.ok(urlAmt.includes('amount=50000'));
  const url0 = Utils.generateVietQRUrl({ bankCode: '970422', accountNumber: '123', accountName: 'A', amount: 0 });
  assert.ok(!url0.includes('amount='));
  const parsed = Utils.parseTransferInfoForVietQr('STK 0123456789\nNgân hàng MB Bank\nTên NGUYEN VAN A\n150000');
  assert.ok(parsed && parsed.bankCode === '970422');
  assert.ok(parsed.amount === 150000 || parsed.amount > 0);
}
{
  const gap = 5 * 60 * 1000;
  const t0 = Date.parse('2026-12-16T03:00:00Z');
  const qr = (seq, at, extra = {}) => ({
    id: `r_${seq}`,
    ruleId: 'ruleA',
    destGroupId: '-1002',
    destMessageId: 800 + seq,
    seq,
    createdAt: at,
    ...extra,
  });
  const batch = Utils.groupPicQrBatches(
    [qr(1, t0), qr(2, t0 + gap), qr(3, t0 + gap + gap + 1)],
    gap
  );
  assert.strictEqual(batch.length, 2, 'cách đúng 5 phút vẫn cùng lượt; hơn 5 phút thì lượt mới');
  assert.deepStrictEqual(batch[0].map((r) => r.seq), [1, 2]);
  assert.deepStrictEqual(batch[1].map((r) => r.seq), [3]);

  const links = [
    qr(7, t0, { billedAt: t0 + 1000 }),
    qr(8, t0 + 60 * 1000),
    qr(9, t0 + 2 * 60 * 1000, { destOkAt: t0 + 3000 }),
    qr(10, t0 + 20 * 60 * 1000),
  ];
  const missing = Utils.missingPicQrReminders(links, { ruleId: 'ruleA', destGroupId: '-1002', now: t0 + 30 * 60 * 1000, gapMs: gap });
  assert.deepStrictEqual(missing.map((r) => r.seq), [8], 'lượt đã trả một phần thì nhắc QR còn thiếu, kể cả số nhỏ hơn số đã trả');

  const noneReturned = Utils.missingPicQrReminders(
    [qr(1, t0), qr(2, t0 + 1000)],
    { ruleId: 'ruleA', destGroupId: '-1002', now: t0 + 1000, gapMs: gap }
  );
  assert.deepStrictEqual(noneReturned, [], 'lượt chưa có QR nào được trả thì không nhắc');

  links[1].remindedAt = t0 + 10 * 60 * 1000;
  const again = Utils.missingPicQrReminders(links, { ruleId: 'ruleA', destGroupId: '-1002', now: t0 + 30 * 60 * 1000, gapMs: gap });
  assert.deepStrictEqual(again, [], 'đã nhắc thì không nhắc lại khi QR chưa được trả');

  const yesterday = t0 - 24 * 3600 * 1000;
  const oldDay = Utils.missingPicQrReminders(
    [qr(1, yesterday, { billedAt: yesterday + 1 }), qr(2, yesterday + 1000)],
    { ruleId: 'ruleA', destGroupId: '-1002', now: t0, gapMs: gap }
  );
  assert.deepStrictEqual(oldDay, [], 'qua ngày VN thì không lấy QR ngày trước');
}

{
  const prevRemind = process.env.PIC_QR_REMIND_MS;
  process.env.PIC_QR_REMIND_MS = '80';
  const reminders = [];
  obj.client.sendMessage = async (to, o) => { reminders.push({ to, ...o }); return { id: 1 }; };
  obj.settings = {
    pic3Settings: { '-1001': [{ id: 'ruleA', enabled: true, destGroupId: '-1002', sourceGroupId: '-1001' }] },
    pic4Settings: { '-1002': [{ id: 'ruleB', enabled: true, destGroupId: '-1001', sourceGroupId: '-1002' }] },
  };
  const now = Date.now();
  obj.picLinks = [
    { id: 'a', ruleId: 'ruleA', destGroupId: '-1002', destMessageId: 11, seq: 7, createdAt: now, billedAt: now },
    { id: 'b', ruleId: 'ruleA', destGroupId: '-1002', destMessageId: 12, seq: 8, createdAt: now + 1000 },
  ];
  obj.picQrDestLastAt = new Map();
  obj.picQrRemindTimers = new Map();
  obj.notePicLinkDestActivity('-1002', Date.now());
  await new Promise((r) => setTimeout(r, 40));
  obj.notePicLinkDestActivity('-1002', Date.now());
  await new Promise((r) => setTimeout(r, 50));
  assert.strictEqual(reminders.length, 0, 'tin mới trong nhóm B tính lại đồng hồ 4 phút');
  await new Promise((r) => setTimeout(r, 60));
  assert.strictEqual(reminders.length, 1, 'hết hạn thì nhắc QR còn thiếu');
  assert.strictEqual(reminders[0].replyTo, 12);
  assert.strictEqual(reminders[0].message, '#8 vẫn chưa chuyển a');
  assert.ok(obj.picLinks[1].remindedAt);
  obj.notePicLinkDestActivity('-1002', Date.now());
  await new Promise((r) => setTimeout(r, 100));
  assert.strictEqual(reminders.length, 1, 'đã nhắc thì không nhắc lại');
  if (prevRemind === undefined) delete process.env.PIC_QR_REMIND_MS;
  else process.env.PIC_QR_REMIND_MS = prevRemind;
  for (const timer of obj.picQrRemindTimers.values()) clearTimeout(timer);
}

{
  const prevRemind = process.env.PIC_QR_REMIND_MS;
  process.env.PIC_QR_REMIND_MS = '50';
  const reminders = [];
  const replies = [];
  obj.sendReply = async (_c, _m, text) => { replies.push(text); };
  obj.client.sendMessage = async (to, o) => { reminders.push({ to, ...o }); return { id: 1 }; };
  obj.settings = {
    pic3Settings: { '-1001': [{ id: 'ruleA', enabled: true, destGroupId: '-1002', sourceGroupId: '-1001' }] },
    pic4Settings: { '-1002': [{ id: 'ruleB', enabled: true, destGroupId: '-1001', sourceGroupId: '-1002' }] },
  };
  const now = Date.now();
  obj.picLinks = [
    { id: 'a', ruleId: 'ruleA', destGroupId: '-1002', destMessageId: 11, seq: 7, createdAt: now, billedAt: now },
    { id: 'b', ruleId: 'ruleA', destGroupId: '-1002', destMessageId: 12, seq: 8, createdAt: now + 1000 },
  ];
  obj.picQrDestLastAt = new Map();
  obj.picQrRemindTimers = new Map();
  await obj.handlePicFwdCommand('pic4', ['nhac', 'off'], 'c', 1);
  assert.strictEqual(obj.settings.pic4RemindEnabled, false);
  assert.ok(replies.some((t) => t.includes('tắt nhắc')));
  obj.notePicLinkDestActivity('-1002', Date.now());
  await new Promise((r) => setTimeout(r, 80));
  assert.strictEqual(reminders.length, 0, 'tắt nhắc thì không gửi tin nhắc');
  await obj.handlePicFwdCommand('pic4', ['nhac', 'on'], 'c', 1);
  assert.strictEqual(obj.settings.pic4RemindEnabled, true);
  await new Promise((r) => setTimeout(r, 80));
  assert.strictEqual(reminders.length, 1, 'bật lại thì nhắc QR còn thiếu');
  assert.strictEqual(reminders[0].message, '#8 vẫn chưa chuyển a');
  if (prevRemind === undefined) delete process.env.PIC_QR_REMIND_MS;
  else process.env.PIC_QR_REMIND_MS = prevRemind;
  for (const timer of obj.picQrRemindTimers.values()) clearTimeout(timer);
}

{
  const today = Date.now();
  const yesterday = today - 24 * 3600 * 1000;
  const day = Utils.vnDateKey(today);
  const dm = `${day.slice(8, 10)}/${day.slice(5, 7)}`;
  const pinSettings = {
    pic3Settings: {
      '-1001': [
        { id: 'a', enabled: true, destGroupId: '-1002', counter: 12, counterDate: day },
        { id: 'off', enabled: false, destGroupId: '-1002', counter: 3, counterDate: day },
      ],
    },
    pic5Settings: {
      '-1001': [{ id: 'b', enabled: true, destGroupId: '-1002', counter: 4, counterDate: day }],
    },
    pic4Settings: {
      '-1002': [{ id: 'c', enabled: true, destGroupId: '-1001', counter: 8, counterDate: day }],
    },
  };
  assert.strictEqual(Utils.buildPicFwdPinText(pinSettings, '-1001', today), `${dm} ↑#16       ↓#8`);
  assert.strictEqual(Utils.buildPicFwdPinText(pinSettings, '-1', today), `${dm} ↑#16       ↓#8`);
  assert.strictEqual(Utils.buildPicFwdPinText(pinSettings, '-1002', today), `${dm} ↓#16       ↑#8`);
  pinSettings.pic3Settings['-1001'][0].counterDate = Utils.vnDateKey(yesterday);
  pinSettings.pic5Settings['-1001'][0].counterDate = Utils.vnDateKey(yesterday);
  pinSettings.pic4Settings['-1002'][0].counterDate = Utils.vnDateKey(yesterday);
  assert.strictEqual(Utils.buildPicFwdPinText(pinSettings, '-1001', today), `${dm} ↑#0       ↓#0`, 'qua ngày VN thì tin ghim về #0');
  assert.ok(Utils.msUntilNextVnMidnight(today) > 0);
}

{
  const prevPin = process.env.PIC_FWD_PIN_MS;
  process.env.PIC_FWD_PIN_MS = '60';
  const sent = [];
  const pinEdits = [];
  const pins = [];
  const unpins = [];
  const replies = [];
  const pinDay = Utils.vnDateKey();
  const pinDm = `${pinDay.slice(8, 10)}/${pinDay.slice(5, 7)}`;
  const pinBot = Object.assign(new T(), {
    settings: {
      pic3Settings: { '-1001': [{ id: 'ruleA', enabled: true, destGroupId: '-1002', counter: 1, counterDate: Utils.vnDateKey() }] },
      pic5Settings: { '-1001': [{ id: 'ruleB', enabled: true, destGroupId: '-1003', counter: 2, counterDate: Utils.vnDateKey() }] },
      pic4Settings: { '-1002': [{ id: 'ruleC', enabled: true, destGroupId: '-1001', counter: 0, counterDate: Utils.vnDateKey() }] },
    },
    picFwdPinTimers: new Map(),
    sendReply: async (_c, _m, text) => { replies.push(text); },
    client: {
      sendMessage: async (to, o) => { sent.push({ to: String(to), message: o.message }); return { id: 500 + sent.length }; },
      editMessage: async (to, o) => { pinEdits.push({ to: String(to), message: o.message, text: o.text }); },
      pinMessage: async (to, id, opt) => { pins.push({ to: String(to), id, notify: opt && opt.notify }); },
      unpinMessage: async (to, id) => { unpins.push({ to: String(to), id }); },
    },
  });
  pinBot.schedulePicFwdPinUpdate('-1001');
  await new Promise((r) => setTimeout(r, 90));
  assert.strictEqual(sent.length, 0, 'chưa /pin on thì không ghim');

  await pinBot.handlePicFwdPinCommand(['on', '-1001,-1002'], 'c', 1);
  assert.deepStrictEqual(pinBot.settings.picFwdPinGroups, ['-1001', '-1002']);
  await new Promise((r) => setTimeout(r, 90));
  assert.strictEqual(sent.length, 0, '/pin on chưa gửi tin khi chưa có ảnh');

  pinBot.settings.pic3Settings['-1001'][0].counter = 3;
  pinBot.notePicFwdPinSend('-1001');
  pinBot.notePicFwdPinSend('-1002');
  pinBot.notePicFwdPinSend('-1');
  await new Promise((r) => setTimeout(r, 30));
  assert.strictEqual(sent.length, 0, 'chưa hết cửa sổ gom thì chưa gửi tin ghim');
  await new Promise((r) => setTimeout(r, 80));
  assert.strictEqual(sent.length, 2, 'ảnh đầu tiên gửi một tin ghim cho mỗi nhóm đã bật');
  const byChat = Object.fromEntries(sent.map((row) => [row.to, row.message]));
  assert.strictEqual(byChat['-1001'], `${pinDm} ↑#5       ↓#0`);
  assert.strictEqual(byChat['-1002'], `${pinDm} ↓#3       ↑#0`);
  assert.strictEqual(pins.length, 2);
  assert.ok(pins.every((row) => row.notify === false));
  assert.strictEqual(pinBot.settings.picFwdPins['-1001'].date, Utils.vnDateKey());

  pinBot.settings.pic4Settings['-1002'][0].counter = 8;
  pinBot.notePicFwdPinSend('-1001');
  pinBot.notePicFwdPinSend('-1002');
  await new Promise((r) => setTimeout(r, 90));
  assert.strictEqual(pinEdits.length, 2, 'cùng ngày thì sửa tin ghim cũ');
  const edited = Object.fromEntries(pinEdits.map((row) => [row.to, row.text]));
  assert.strictEqual(edited['-1001'], `${pinDm} ↑#5       ↓#8`);
  assert.strictEqual(edited['-1002'], `${pinDm} ↓#3       ↑#8`);

  pinBot.settings.picFwdPins['-1001'].date = '2000-01-01';
  pinBot.settings.picFwdPins['-1002'].date = '2000-01-01';
  pinBot.settings.pic3Settings['-1001'][0].counterDate = '2000-01-01';
  pinBot.settings.pic5Settings['-1001'][0].counterDate = '2000-01-01';
  pinBot.settings.pic4Settings['-1002'][0].counterDate = '2000-01-01';
  pinBot.picFwdPinSentDay = new Map();
  pinBot.schedulePicFwdPinUpdate('-1001');
  pinBot.schedulePicFwdPinUpdate('-1002');
  await new Promise((r) => setTimeout(r, 90));
  assert.strictEqual(sent.length, 2, 'qua ngày vẫn giữ tin ghim cũ khi chưa có ảnh');
  assert.strictEqual(pinEdits.length, 2, 'qua ngày chưa có ảnh thì không sửa tin ghim cũ');
  assert.strictEqual(pinBot.settings.picFwdPins['-1001'].messageId, 501);

  pinBot.settings.pic3Settings['-1001'][0].counter = 1;
  pinBot.settings.pic3Settings['-1001'][0].counterDate = Utils.vnDateKey();
  pinBot.notePicFwdPinSend('-1001');
  pinBot.notePicFwdPinSend('-1002');
  await new Promise((r) => setTimeout(r, 90));
  assert.strictEqual(sent.length, 4, 'ảnh đầu ngày mới gửi tin ghim mới');
  assert.strictEqual(sent[2].to, '-1001');
  assert.strictEqual(sent[2].message, `${pinDm} ↑#1       ↓#0`);
  assert.strictEqual(sent[3].to, '-1002');
  assert.strictEqual(sent[3].message, `${pinDm} ↓#1       ↑#0`);
  assert.ok(unpins.some((row) => row.to === '-1001' && row.id === 501), 'tin ghim mới thay tin hôm trước');
  assert.ok(unpins.some((row) => row.to === '-1002' && row.id === 502), 'nhóm nhận cũng thay tin ghim khi có ảnh đầu ngày');
  assert.strictEqual(pinBot.settings.picFwdPins['-1001'].date, Utils.vnDateKey());
  assert.notStrictEqual(pinBot.settings.picFwdPins['-1001'].messageId, 501);

  await pinBot.handlePicFwdPinCommand(['off', '-1002'], 'c', 1);
  await new Promise((r) => setTimeout(r, 90));
  assert.ok(unpins.some((row) => row.to === '-1002'), '/pin off chỉ bỏ ghim đúng nhóm đó');
  assert.ok(pinBot.settings.picFwdPins['-1001']);
  assert.strictEqual(pinBot.settings.picFwdPins['-1002'], undefined);
  if (prevPin === undefined) delete process.env.PIC_FWD_PIN_MS;
  else process.env.PIC_FWD_PIN_MS = prevPin;
  for (const timer of pinBot.picFwdPinTimers.values()) clearTimeout(timer);
}

console.log('pic3 tests OK');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
