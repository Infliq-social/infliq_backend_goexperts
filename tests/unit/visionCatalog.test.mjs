import assert from 'node:assert/strict';
import test from 'node:test';
import { isShortVideoPost, playableMediaUrl, shortBelongsToViewer, syncOfficialDemos } from '../../lib/visionCatalog.mjs';

test('official demos replace only themselves and keep user uploads', () => {
  const upload = { id: 'mine', contentClass: 'user_uploaded', title: 'My film' };
  const retired = { id: 'demo-old', contentClass: 'official_demo', title: 'Retired' };
  const result = syncOfficialDemos(
    { visions: [upload, retired], posts: [{ id: 'p1' }] },
    [{ id: 'demo-new', title: 'New', showcaseViews: 10, renditions: { '720p': 'https://example.com/a.mp4' } }],
  );
  assert.equal(result.changed, true);
  assert.deepEqual(result.store.visions.map((item) => item.id), ['mine', 'demo-new']);
  assert.equal(result.store.visions[1].contentClass, 'official_demo');
  assert.equal(result.store.visions[1].countsAsEngagement, false);
  assert.equal(result.store.visions[1].views, 0);
  assert.deepEqual(result.store.posts, [{ id: 'p1' }]);
});

test('shorts keep genuine videos and skip photos and demos', () => {
  const video = { media: [{ type: 'video', url: '/uploads/a.mp4' }] };
  const photo = { media: [{ type: 'image', url: '/uploads/a.jpg' }] };
  const demo = { contentClass: 'official_demo', media: [{ type: 'video', url: 'https://example.com/a.mp4' }] };
  assert.equal(isShortVideoPost(video), true);
  assert.equal(isShortVideoPost(photo), false);
  assert.equal(isShortVideoPost(demo), false);
  assert.equal(shortBelongsToViewer({ ...video, deviceId: 'phone-a' }, { deviceId: 'phone-b' }), false);
  assert.equal(shortBelongsToViewer({ ...video, user_id: 'guest_1' }, { userId: 'guest_1' }), true);
  assert.equal(shortBelongsToViewer(video, {}), true);
});

test('remote video addresses are https and escaped, lan uploads stay put', () => {
  assert.equal(
    playableMediaUrl('http://images-assets.nasa.gov/video/What is a Black Hole/clip.mp4'),
    'https://images-assets.nasa.gov/video/What%20is%20a%20Black%20Hole/clip.mp4',
  );
  assert.equal(
    playableMediaUrl('http://172.20.10.2:3000/uploads/posts/clip.mp4'),
    'http://172.20.10.2:3000/uploads/posts/clip.mp4',
  );
  assert.equal(playableMediaUrl(''), null);
});
