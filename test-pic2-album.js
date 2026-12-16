const assert = require('assert');
const Utils = require('./utils');

const photo = (id, groupedId) => ({
  id,
  groupedId,
  media: { className: 'MessageMediaPhoto' },
});

const album = [
  photo(12, 'g1'),
  photo(10, 'g1'),
  photo(11, 'g1'),
  photo(20, 'g2'),
  { id: 13, groupedId: 'g1', media: { className: 'MessageMediaDocument', document: { mimeType: 'video/mp4' } } },
  { id: 14, groupedId: null, media: { className: 'MessageMediaPhoto' } },
];

const picked = Utils.albumPhotosOf(album, 'g1');
assert.deepStrictEqual(
  picked.map((m) => m.id),
  [10, 11, 12],
  'album chỉ lấy ảnh cùng groupedId, bỏ video và ảnh lẻ'
);
assert.deepStrictEqual(Utils.albumPhotosOf(album, null), []);
assert.deepStrictEqual(Utils.albumPhotosOf(album, 'missing'), []);
assert.strictEqual(Utils.isMediaGroup(photo(1, 'g1')), true);
assert.strictEqual(Utils.isMediaGroup({ id: 1, groupedId: null }), false);
assert.strictEqual(Utils.pic2AlbumReplyTarget(picked).id, 10, 'album reply vào ảnh đầu');
assert.strictEqual(Utils.pic2AlbumReplyTarget([]), null);

console.log('test-pic2-album: ok');
