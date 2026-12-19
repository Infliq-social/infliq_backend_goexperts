import assert from 'node:assert/strict';
import test from 'node:test';
import { masterPlaylist, selectRungs } from '../../lib/visionHls.mjs';

test('adaptive ladder never upscales past the source short side', () => {
  assert.deepEqual(selectRungs(320).map((rung) => rung.name), ['360p']);
  assert.deepEqual(selectRungs(480).map((rung) => rung.name), ['360p', '480p']);
  assert.deepEqual(selectRungs(1080).map((rung) => rung.name), ['360p', '480p', '720p', '1080p']);
});

test('master playlist points at each rung', () => {
  const playlist = masterPlaylist([{ name: '360p', height: 360, bandwidth: 800000, width: 640 }]);
  assert.match(playlist, /#EXTM3U/);
  assert.match(playlist, /BANDWIDTH=800000,RESOLUTION=640x360/);
  assert.match(playlist, /360p\/index\.m3u8/);
});
