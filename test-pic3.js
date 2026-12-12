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
console.log('pic3 tests OK');
