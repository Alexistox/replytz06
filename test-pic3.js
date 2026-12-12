const assert = require('assert');
const Utils = require('./utils');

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

assert.strictEqual(typeof require('telegram/events/EditedMessage').EditedMessage, 'function');

const fs = require('fs');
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
  Utils.log = () => {};
  config.openaiApiKey = config.openaiApiKey || 'test';
  Utils.saveSettings = () => true;
  const files = [];
  const edits = [];
  let sender = 555n;
  const obj = Object.assign(new T(), {
    settings: {},
    picFwdQueues: new Map(),
    picFwdPending: new Map(),
    picFwdOutboundUntil: new Map(),
    processedMessages: new Map(),
    sendReply: async () => {},
    triggerPic2ForForwardedPhotos: async () => {},
    getMeCached: async () => ({ id: 1n }),
    resolvePic2Sender: async () => ({ id: sender }),
    client: {
      downloadMedia: async () => Buffer.from('img'),
      sendFile: async (to, o) => { files.push({ to, caption: o.caption }); return { id: 900 + files.length }; },
      editMessage: async (to, o) => { edits.push({ to, ...o }); },
      invoke: async () => {},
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

  Utils.log = origLog;
  Utils.saveSettings = origSave;
  console.log('pic3 tests OK');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
