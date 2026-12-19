import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { readJsonStore, sniffMedia, validateStoredFile, validateUpload, writeJsonStore } from '../../lib/uploadFiles.mjs';

const pad = (head) => Buffer.concat([head, Buffer.alloc(32)]);
const isoBmff = (brand, box = 'ftyp') => pad(Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from(box, 'latin1'), Buffer.from(brand, 'latin1')]));

const JPEG = pad(Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
const PNG = pad(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
const WEBP = pad(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')]));
const WEBM = pad(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
const HTML = pad(Buffer.from('<html><script>alert(1)</script></html>'));
const SVG = pad(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'));

test('recognises every format the app uploads', () => {
  assert.equal(sniffMedia(JPEG)?.extension, 'jpg');
  assert.equal(sniffMedia(PNG)?.extension, 'png');
  assert.equal(sniffMedia(WEBP)?.extension, 'webp');
  assert.equal(sniffMedia(WEBM)?.extension, 'webm');
  assert.equal(sniffMedia(isoBmff('heic'))?.extension, 'heic');
  assert.equal(sniffMedia(isoBmff('mif1'))?.kind, 'image');
  assert.equal(sniffMedia(isoBmff('qt  '))?.extension, 'mov');
  assert.equal(sniffMedia(isoBmff('isom'))?.extension, 'mp4');
  assert.equal(sniffMedia(isoBmff('mp42'))?.extension, 'mp4');
  assert.equal(sniffMedia(isoBmff('', 'wide'))?.extension, 'mov');
});

test('rejects markup and unknown content regardless of declared type', () => {
  assert.equal(sniffMedia(HTML), null);
  assert.equal(sniffMedia(SVG), null);
  assert.equal(sniffMedia(Buffer.alloc(4)), null);
  assert.equal(validateUpload({ mimetype: 'image/svg+xml', buffer: SVG }).ok, false);
  assert.equal(validateUpload({ mimetype: 'image/html', buffer: HTML }).ok, false);
  assert.equal(validateUpload({ mimetype: 'text/html', buffer: JPEG }).ok, false);
});

test('stored type comes from content, not the declared subtype', () => {
  const pngLabelledJpeg = validateUpload({ mimetype: 'image/jpeg', buffer: PNG });
  assert.equal(pngLabelledJpeg.ok, true);
  assert.equal(pngLabelledJpeg.extension, 'png');
  assert.equal(validateUpload({ mimetype: 'image/jpg', buffer: JPEG }).extension, 'jpg');
});

test('declared kind must match the content', () => {
  assert.equal(validateUpload({ mimetype: 'image/jpeg', buffer: isoBmff('isom') }).ok, false);
  assert.equal(validateUpload({ mimetype: 'video/mp4', buffer: JPEG }).ok, false);
  assert.equal(validateUpload({ mimetype: 'video/quicktime', buffer: isoBmff('qt  ') }).ok, true);
});

test('store: missing file is empty, corrupt file throws, writes are atomic', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'infliq-store-'));
  const storePath = path.join(dir, 'store.json');
  try {
    assert.deepEqual(readJsonStore(storePath), {
      posts: [], stories: [], visions: [], follows: {}, saves: {}, notifications: [], reports: [], storyViews: {},
    });

    writeJsonStore(storePath, { posts: [{ id: 'p1' }], stories: [] });
    assert.deepEqual(readJsonStore(storePath).posts, [{ id: 'p1' }]);
    assert.deepEqual(fs.readdirSync(dir), ['store.json']);

    fs.writeFileSync(storePath, '{"posts": [');
    assert.throws(() => readJsonStore(storePath), SyntaxError);
    assert.equal(fs.readFileSync(storePath, 'utf8'), '{"posts": [');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('validateStoredFile sniffs a header without reading the rest of the file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'infliq-header-'));
  const filePath = path.join(dir, 'clip.mp4');
  try {
    fs.writeFileSync(filePath, Buffer.concat([isoBmff('isom'), Buffer.alloc(1024 * 1024, 1)]));
    const result = validateStoredFile(filePath, 'video/mp4');
    assert.equal(result.ok, true);
    assert.equal(result.extension, 'mp4');
    assert.equal(validateStoredFile(filePath, 'text/html').ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
