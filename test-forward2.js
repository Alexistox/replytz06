const assert = require('assert');
const Utils = require('./utils');

const settings = {
  forward2Rules: [
    { destGroupId: '-1001', trigger: '🌐', createdTime: '2026-12-16T01:00:00.000Z', status: 'active' },
    { destGroupId: '-1002', trigger: '🌐', createdTime: '2026-12-16T02:00:00.000Z', status: 'active' },
    { destGroupId: '-1003', trigger: '📡', createdTime: '2026-12-16T03:00:00.000Z', status: 'active' },
    { destGroupId: '-1004', trigger: '🌐', createdTime: '2026-12-16T04:00:00.000Z', status: 'off' },
  ],
};

assert.strictEqual(Utils.findForward2Rule(settings, '🌐').destGroupId, '-1002', 'cùng react thì lấy rule tạo sau');
assert.strictEqual(Utils.findForward2Rule(settings, '📡').destGroupId, '-1003', 'trigger khác không bị ảnh hưởng');
assert.strictEqual(Utils.findForward2Rule(settings, '🎯'), null);

const noTime = {
  forward2Rules: [
    { destGroupId: '-2001', trigger: 'global', status: 'active' },
    { destGroupId: '-2002', trigger: 'global', status: 'active' },
  ],
};
assert.strictEqual(Utils.findForward2Rule(noTime, 'global').destGroupId, '-2002', 'thiếu createdTime thì lấy rule đứng sau');

console.log('forward2 tests OK');
