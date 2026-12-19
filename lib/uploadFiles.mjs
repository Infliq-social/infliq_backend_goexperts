/**
 * Upload validation and JSON-store helpers for dev-media-server.mjs.
 *
 * The declared MIME type is only trusted for the media kind (image or video). The stored
 * extension, and therefore the Content-Type the file is later served with, comes from the
 * file's leading bytes, so an upload can never be served as HTML, SVG or script.
 */
import fs from 'fs';

const HEIF_BRANDS = new Set(['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'mif1', 'msf1']);
const QUICKTIME_LEADING_BOXES = new Set(['moov', 'wide', 'mdat', 'free', 'skip', 'pnot']);

/** Returns { kind, extension, mimeType } for an allowed image or video, otherwise null. */
export function sniffMedia(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  const ascii = (start, end) => buffer.toString('latin1', start, end);

  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { kind: 'image', extension: 'jpg', mimeType: 'image/jpeg' };
  }
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { kind: 'image', extension: 'png', mimeType: 'image/png' };
  }
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') {
    return { kind: 'image', extension: 'webp', mimeType: 'image/webp' };
  }
  if (buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) {
    return { kind: 'video', extension: 'webm', mimeType: 'video/webm' };
  }

  const box = ascii(4, 8);
  if (box === 'ftyp') {
    const brand = ascii(8, 12);
    if (HEIF_BRANDS.has(brand)) return { kind: 'image', extension: 'heic', mimeType: 'image/heic' };
    if (brand === 'avif' || brand === 'avis') return null;
    if (brand === 'qt  ') return { kind: 'video', extension: 'mov', mimeType: 'video/quicktime' };
    return { kind: 'video', extension: 'mp4', mimeType: 'video/mp4' };
  }
  if (QUICKTIME_LEADING_BOXES.has(box)) {
    return { kind: 'video', extension: 'mov', mimeType: 'video/quicktime' };
  }
  return null;
}

/** Declared kind must match the content; the returned type is what the file is stored and served as. */
export function validateUpload(file) {
  const declared = String(file?.mimetype || '').toLowerCase();
  const declaredKind = declared.startsWith('image/') ? 'image' : declared.startsWith('video/') ? 'video' : null;
  if (!declaredKind) return { ok: false, error: 'Only image and video files are allowed' };
  const detected = sniffMedia(file.buffer);
  if (!detected) return { ok: false, error: 'Unsupported or unrecognised file format' };
  if (detected.kind !== declaredKind) return { ok: false, error: `File content is not a valid ${declaredKind}` };
  return { ok: true, ...detected };
}

/** Sniff only the file header so a large video is never loaded into memory. */
export function validateStoredFile(filePath, mimetype) {
  const header = Buffer.alloc(64);
  const fd = fs.openSync(filePath, 'r');
  let read = 0;
  try {
    read = fs.readSync(fd, header, 0, header.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  return validateUpload({ mimetype, buffer: header.subarray(0, read) });
}

/** A missing store is empty; an unreadable one is an error, never silently replaced. */
export function readJsonStore(storePath) {
  let text;
  try {
    text = fs.readFileSync(storePath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') {
      return { posts: [], stories: [], visions: [], follows: {}, saves: {}, notifications: [], reports: [], storyViews: {} };
    }
    throw error;
  }
  const parsed = JSON.parse(text);
  return {
    posts: Array.isArray(parsed.posts) ? parsed.posts : [],
    stories: Array.isArray(parsed.stories) ? parsed.stories : [],
    visions: Array.isArray(parsed.visions) ? parsed.visions : [],
    follows: parsed.follows && typeof parsed.follows === 'object' ? parsed.follows : {},
    saves: parsed.saves && typeof parsed.saves === 'object' && !Array.isArray(parsed.saves) ? parsed.saves : {},
    notifications: Array.isArray(parsed.notifications) ? parsed.notifications : [],
    reports: Array.isArray(parsed.reports) ? parsed.reports : [],
    storyViews: parsed.storyViews && typeof parsed.storyViews === 'object' ? parsed.storyViews : {},
  };
}

/** Write to a temp file and rename, so a crash mid-write cannot truncate the store. */
export function writeJsonStore(storePath, store) {
  const temp = `${storePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(store, null, 2));
  fs.renameSync(temp, storePath);
}
