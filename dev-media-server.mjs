/**
 * Reachable upload API for local development.
 *
 * The phone calls http://<metro-host>:3000/api. Postgres and Redis are not
 * available in this environment, so the full gateway cannot start. This process
 * implements the same post and story routes the app already calls, stores the
 * file bytes on disk, and records the post or story so it can be read back.
 *
 * Stop this process before starting the real API gateway, which also uses port 3000.
 */
import express from 'express';
import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { randomUUID } from 'crypto';
import { fileURLToPath } from 'url';
import multer from 'multer';
import jwt from 'jsonwebtoken';
import dotenv from 'dotenv';
import ffmpegPath from 'ffmpeg-static';
import { assertJwtSecret } from './lib/secretChecks.mjs';
import { readJsonStore, validateStoredFile, writeJsonStore } from './lib/uploadFiles.mjs';
import {
  commentOnPost,
  deletePost,
  deleteStory,
  followUser,
  likePost,
  listNotifications,
  markNotificationRead,
  presentPost,
  relationshipLists,
  reportPost,
  searchStore,
  setSaved,
  unfollowUser,
  unlikePost,
  viewStory,
  visibleStories,
} from './lib/socialActions.mjs';
import { VISION_CATEGORIES, VISION_MAX_SECONDS, VISION_MIN_SECONDS, buildVisionPackage, probeDuration } from './lib/visionHls.mjs';
import { playableMediaUrl, shortBelongsToViewer, syncOfficialDemos } from './lib/visionCatalog.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '.env') });
const uploadsRoot = path.join(__dirname, 'uploads');
const postsDir = path.join(uploadsRoot, 'posts');
const incomingDir = path.join(uploadsRoot, 'incoming');
const visionRoot = path.join(uploadsRoot, 'vision');
const visionSessionDir = path.join(uploadsRoot, 'vision-sessions');
const storePath = path.join(__dirname, 'data', 'dev-store.json');
const demoCatalogPath = path.join(__dirname, 'data', 'official-vision-demos.json');
// Same secret as the realtime service, so dev-login tokens work for uploads too.
const jwtSecret = process.env.JWT_SECRET;
assertJwtSecret(jwtSecret);
const allowDevTokens = process.env.ALLOW_DEV_TOKENS === 'true' && process.env.NODE_ENV !== 'production';
const port = Number(process.env.PORT || 3000);

fs.mkdirSync(postsDir, { recursive: true });
fs.mkdirSync(incomingDir, { recursive: true });
fs.mkdirSync(visionRoot, { recursive: true });
fs.mkdirSync(visionSessionDir, { recursive: true });
fs.mkdirSync(path.dirname(storePath), { recursive: true });

function readStore() {
  return readJsonStore(storePath);
}

function writeStore(store) {
  writeJsonStore(storePath, store);
}

function loadDemoCatalog() {
  try {
    return JSON.parse(fs.readFileSync(demoCatalogPath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

function ensureOfficialDemos() {
  const result = syncOfficialDemos(readStore(), loadDemoCatalog());
  if (result.changed) writeStore(result.store);
}

function userFromRequest(req) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token) {
    const error = new Error('Access token required');
    error.status = 401;
    throw error;
  }
  if (allowDevTokens && token.startsWith('mock-token-')) {
    return { userId: 'mock-user-1', username: 'you', name: 'You' };
  }
  try {
    if (!jwtSecret) throw new Error('JWT_SECRET not configured');
    const decoded = jwt.verify(token, jwtSecret, { algorithms: ['HS256'] });
    const userId = decoded.userId || decoded.id || decoded.sub;
    if (!userId) throw new Error('Token has no subject');
    return {
      userId,
      username: decoded.username || 'you',
      name: decoded.name || decoded.username || 'You',
      role: decoded.role || 'user',
    };
  } catch {
    const error = new Error('Invalid or expired access token');
    error.status = 401;
    throw error;
  }
}

function requireAuth(req, res, next) {
  try {
    req.user = userFromRequest(req);
    next();
  } catch (error) {
    res.status(error.status || 401).json({ success: false, error: error.message, code: 'AUTH' });
  }
}

const MAX_UPLOAD_MB = 150;
const GUEST_TTL_SECONDS = 2 * 60 * 60;
const buckets = new Map();

function clientAddress(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return forwarded || req.socket?.remoteAddress || 'unknown';
}

function allow(key, limit, windowMs) {
  const now = Date.now();
  const bucket = buckets.get(key);
  if (!bucket || now - bucket.start > windowMs) {
    buckets.set(key, { start: now, count: 1 });
    return true;
  }
  bucket.count += 1;
  return bucket.count <= limit;
}

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, callback) => callback(null, incomingDir),
    filename: (_req, _file, callback) => callback(null, `${randomUUID()}.part`),
  }),
  limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024, files: 10 },
  fileFilter: (_req, file, callback) => {
    if (file.mimetype.startsWith('image/') || file.mimetype.startsWith('video/')) {
      callback(null, true);
    } else {
      const error = new Error('Only image and video files are allowed');
      error.status = 415;
      error.code = 'UNSUPPORTED_MEDIA';
      callback(error);
    }
  },
});

const VIDEO_EXT = /\.(mp4|mov|webm)$/i;
const DERIVED_VIDEO = /\.(play|hq|tmp)\.mp4$/i;
// Phone feeds are at most ~1290 physical pixels wide, so a 1080 short side covers every screen.
const MAX_PLAYBACK_SHORT_SIDE = 1080;
// CRF 18 with the "faster" preset scored VMAF 98 against a 13.7 Mbps HEVC phone upload.
const PLAYBACK_CRF = 18;
const HDR_TO_SDR = 'zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv';

function peakKbpsFor(shortSide) {
  return shortSide <= 720 ? 6000 : 10000;
}

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    execFile(ffmpegPath, ['-hide_banner', ...args], { maxBuffer: 8 * 1024 * 1024 }, (error, _stdout, stderr) => {
      if (error) reject(new Error(stderr.split('\n').slice(-4).join(' ').trim() || error.message));
      else resolve(stderr);
    });
  });
}

function moovBeforeMdat(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const header = Buffer.alloc(16);
    let offset = 0;
    while (offset + 8 <= size) {
      fs.readSync(fd, header, 0, 16, offset);
      let boxSize = header.readUInt32BE(0);
      const type = header.toString('latin1', 4, 8);
      if (type === 'moov') return true;
      if (type === 'mdat') return false;
      if (boxSize === 1) boxSize = Number(header.readBigUInt64BE(8));
      if (boxSize < 8) return false;
      offset += boxSize;
    }
    return false;
  } finally {
    fs.closeSync(fd);
  }
}

async function probeVideo(filePath) {
  const info = await runFfmpeg(['-i', filePath, '-f', 'null', '-t', '0', '-']);
  const video = info.match(/Stream #\d+:\d+.*?: Video: (.*)/)?.[1] || '';
  const size = video.match(/, (\d{2,5})x(\d{2,5})/);
  const rotation = Math.abs(Number(info.match(/rotation of (-?[\d.]+)/)?.[1] || 0)) % 180;
  let width = size ? Number(size[1]) : null;
  let height = size ? Number(size[2]) : null;
  if (rotation === 90 && width && height) [width, height] = [height, width];
  const duration = info.match(/Duration: (\d+):(\d+):([\d.]+)/);
  return {
    codec: video.match(/^(\w+)/)?.[1] || 'unknown',
    profile: video.match(/^\w+ \(([^)]+)\)/)?.[1] || null,
    pixFmt: video.match(/\), (\w+)/)?.[1] || null,
    hdr: /arib-std-b67|smpte2084/.test(video),
    width,
    height,
    fps: Number(video.match(/([\d.]+) fps/)?.[1] || 0),
    kbps: Number(info.match(/bitrate: (\d+) kb\/s/)?.[1] || 0),
    videoKbps: Number(video.match(/(\d+) kb\/s/)?.[1] || 0),
    audio: info.match(/Stream #\d+:\d+.*?: Audio: (\w+)/)?.[1] || null,
    seconds: duration ? Number(duration[1]) * 3600 + Number(duration[2]) * 60 + Number(duration[3]) : null,
    bytes: fs.statSync(filePath).size,
    faststart: moovBeforeMdat(filePath),
  };
}

function describe(probe) {
  const { codec, profile, pixFmt, hdr, width, height, fps, kbps, videoKbps, audio, seconds, bytes } = probe;
  return { codec, profile, pixFmt, hdr, width, height, fps, kbps, videoKbps, audio, seconds, bytes };
}

function playbackPaths(originalName) {
  const base = originalName.replace(VIDEO_EXT, '');
  return {
    rendition: `${base}.hq.mp4`,
    legacyRendition: `${base}.play.mp4`,
    poster: `${base}.cover.jpg`,
  };
}

/**
 * original: H.264/AAC 4:2:0, fast-start MP4, at most 1080 short side, 60 fps and a streamable bitrate.
 * remux: the same streams but MOV or index at the end. Stream copy, so no quality change.
 * transcode: anything else (HEVC, HDR, 4K, very high bitrate, 10-bit).
 */
function playbackPlan(probe, originalName) {
  const shortSide = Math.min(probe.width || 0, probe.height || 0);
  const playableStreams = probe.codec === 'h264'
    && /^yuvj?420p$/.test(probe.pixFmt || '')
    && (!probe.audio || probe.audio === 'aac');
  const streamable = shortSide > 0
    && shortSide <= MAX_PLAYBACK_SHORT_SIDE
    && probe.fps <= 60
    && probe.kbps > 0
    && probe.kbps <= peakKbpsFor(shortSide) * 1.25;
  if (!playableStreams || !streamable) return 'transcode';
  return probe.faststart && originalName.toLowerCase().endsWith('.mp4') ? 'original' : 'remux';
}

function transcodeArgs(probe) {
  const shortSide = Math.min(probe.width, probe.height);
  const target = Math.min(shortSide, MAX_PLAYBACK_SHORT_SIDE);
  const peak = peakKbpsFor(target);
  const filters = [];
  if (probe.hdr) filters.push(HDR_TO_SDR);
  if (shortSide > MAX_PLAYBACK_SHORT_SIDE) {
    filters.push(probe.width <= probe.height ? `scale=${target}:-2:flags=lanczos` : `scale=-2:${target}:flags=lanczos`);
  }
  if (probe.fps > 60) filters.push('fps=60');
  filters.push('format=yuv420p');
  const audio = probe.audio === 'aac' ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '192k'];
  const sdrTags = probe.hdr ? ['-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709'] : [];
  return [
    '-vf', filters.join(','),
    '-c:v', 'libx264', '-preset', 'faster', '-profile:v', 'high', '-crf', String(PLAYBACK_CRF),
    '-maxrate', `${peak}k`, '-bufsize', `${peak * 2}k`,
    '-force_key_frames', 'expr:gte(t,n_forced*2)',
    ...sdrTags,
    ...audio,
  ];
}

function posterScale(probe) {
  const shortSide = Math.min(probe.width || 0, probe.height || 0);
  if (!shortSide || shortSide <= MAX_PLAYBACK_SHORT_SIDE) return [];
  return ['-vf', probe.width <= probe.height ? `scale=${MAX_PLAYBACK_SHORT_SIDE}:-2` : `scale=-2:${MAX_PLAYBACK_SHORT_SIDE}`];
}

/**
 * The uploaded file is never modified. The player gets the original when it is already
 * suitable, otherwise a lossless remux or a high-quality H.264 copy at the source
 * resolution and frame rate.
 */
async function preparePlayback(originalName) {
  const originalPath = path.join(postsDir, originalName);
  const { rendition, legacyRendition, poster } = playbackPaths(originalName);
  const renditionPath = path.join(postsDir, rendition);
  const posterPath = path.join(postsDir, poster);
  const started = Date.now();
  const original = await probeVideo(originalPath);
  const mode = playbackPlan(original, originalName);

  if (mode !== 'original' && !fs.existsSync(renditionPath)) {
    const temp = path.join(postsDir, `${rendition.replace(/\.hq\.mp4$/, '')}.tmp.mp4`);
    await runFfmpeg([
      '-loglevel', 'error', '-y', '-i', originalPath,
      '-map', '0:v:0', '-map', '0:a:0?',
      ...(mode === 'remux' ? ['-c', 'copy'] : transcodeArgs(original)),
      '-movflags', '+faststart', temp,
    ]);
    fs.renameSync(temp, renditionPath);
  }
  const playbackName = mode === 'original' ? originalName : rendition;
  const playbackPath = path.join(postsDir, playbackName);
  const served = mode === 'original' ? original : await probeVideo(playbackPath);
  fs.rmSync(path.join(postsDir, legacyRendition), { force: true });

  if (!fs.existsSync(posterPath)) {
    const at = served.seconds && served.seconds < 1 ? '0' : '0.3';
    await runFfmpeg(['-loglevel', 'error', '-y', '-ss', at, '-i', playbackPath, '-frames:v', '1', ...posterScale(served), '-q:v', '2', posterPath]);
  }

  const result = {
    url: `/uploads/posts/${playbackName}`,
    originalUrl: `/uploads/posts/${originalName}`,
    thumbnail: fs.existsSync(posterPath) ? `/uploads/posts/${poster}` : null,
    width: served.width,
    height: served.height,
    hasAudio: !!served.audio,
    original: describe(original),
    playback: { mode, ...describe(served), processingMs: Date.now() - started },
  };
  console.log('Playback ready', {
    file: originalName.slice(0, 13),
    mode,
    original: `${original.codec} ${original.width}x${original.height} ${original.fps}fps ${original.kbps}kbps${original.hdr ? ' HDR' : ''}`,
    playback: `${served.codec} ${served.width}x${served.height} ${served.fps}fps ${served.kbps}kbps`,
    ms: result.playback.processingMs,
  });
  return result;
}

function originalFor(base) {
  for (const ext of ['mp4', 'mov', 'webm']) {
    if (fs.existsSync(path.join(postsDir, `${base}.${ext}`))) return `${base}.${ext}`;
  }
  return null;
}

/** Every URL a client may hold for a video (original, old .play.mp4, .hq.mp4) maps to the current playback file. */
function playbackFileFor(requested) {
  const base = requested.replace(DERIVED_VIDEO, '').replace(VIDEO_EXT, '');
  const { rendition, legacyRendition } = playbackPaths(`${base}.mp4`);
  if (fs.existsSync(path.join(postsDir, rendition))) return rendition;
  if (fs.existsSync(path.join(postsDir, legacyRendition))) return legacyRendition;
  return originalFor(base) || requested;
}

function rejectInvalidFiles(files) {
  for (const file of files) {
    const check = validateStoredFile(file.path, file.mimetype);
    if (!check.ok) {
      fs.rmSync(file.path, { force: true });
      const error = new Error(check.error);
      error.status = 415;
      error.code = 'UNSUPPORTED_MEDIA';
      throw error;
    }
    file.detected = check;
  }
}

async function storeFile(file) {
  const { extension, mimeType, kind } = file.detected;
  const filename = `${randomUUID()}_${Date.now()}.${extension}`;
  const destination = path.join(postsDir, filename);
  fs.renameSync(file.path, destination);
  const isVideo = kind === 'video';
  const stored = {
    id: randomUUID(),
    type: isVideo ? 'video' : 'image',
    url: `/uploads/posts/${filename}`,
    size: file.size,
    mimeType,
  };
  if (!isVideo) return stored;
  try {
    const playback = await preparePlayback(filename);
    return { ...stored, ...playback, mimeType: 'video/mp4' };
  } catch (error) {
    console.error('Playback rendition failed; serving original', { filename, message: error.message });
    return { ...stored, playback: { transcoded: false, error: error.message } };
  }
}

async function backfillPlayback() {
  const originals = fs.readdirSync(postsDir).filter((name) => VIDEO_EXT.test(name) && !DERIVED_VIDEO.test(name));
  for (const name of originals) {
    const { rendition, legacyRendition, poster } = playbackPaths(name);
    const has = (file) => fs.existsSync(path.join(postsDir, file));
    if (has(poster) && !has(legacyRendition) && (has(rendition) || name.endsWith('.mp4'))) continue;
    try {
      await preparePlayback(name);
    } catch (error) {
      console.error('Backfill failed', { name, message: error.message });
    }
  }
}

const app = express();
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept, X-Device-ID, Content-Range');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  if (req.method === 'OPTIONS') {
    res.sendStatus(204);
    return;
  }
  next();
});
app.use((req, res, next) => {
  const type = req.headers['content-type'] || '';
  if (type.includes('multipart/form-data') || type.includes('application/offset+octet-stream') || type.includes('application/octet-stream')) {
    next();
    return;
  }
  express.json({ limit: '1mb' })(req, res, next);
});
app.use('/uploads/posts', (req, res, next) => {
  const name = decodeURIComponent(req.path.slice(1));
  if (!VIDEO_EXT.test(name)) {
    next();
    return;
  }
  // Posts store the original URL or an older .play.mp4 URL. Serve the current playback file at either.
  // Renditions are renamed into place only when complete.
  const served = playbackFileFor(name);
  if (served !== name) {
    req.url = `/${served}`;
    res.locals.aliased = true;
  }
  const kind = served.endsWith('.hq.mp4') ? 'rendition' : served.endsWith('.play.mp4') ? 'legacy-rendition' : 'original';
  res.setHeader('X-Playback-Source', kind);
  const started = Date.now();
  res.on('finish', () => {
    console.log('Video request', {
      file: name.slice(0, 13),
      served: kind,
      range: req.headers.range || 'none',
      status: res.statusCode,
      bytes: Number(res.getHeader('Content-Length') || 0),
      ms: Date.now() - started,
      agent: String(req.headers['user-agent'] || '').slice(0, 40),
    });
  });
  next();
});
app.use('/uploads', express.static(uploadsRoot, {
  acceptRanges: true,
  etag: false,
  lastModified: true,
  maxAge: '7d',
  setHeaders(res, filePath) {
    if (filePath.endsWith('.mp4')) res.setHeader('Content-Type', 'video/mp4');
    else if (filePath.endsWith('.mov')) res.setHeader('Content-Type', 'video/quicktime');
    else if (filePath.endsWith('.webm')) res.setHeader('Content-Type', 'video/webm');
    else if (filePath.endsWith('.m3u8')) res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    else if (filePath.endsWith('.ts')) res.setHeader('Content-Type', 'video/mp2t');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // An aliased URL can point at a newer file later, so caches must revalidate it.
    res.setHeader('Cache-Control', res.locals.aliased ? 'public, max-age=0, must-revalidate' : 'public, max-age=604800');
  },
}));

app.get('/health', (_req, res) => {
  res.json({ service: 'Infliq dev media', status: 'healthy', storage: 'disk', database: 'json-file' });
});

app.post('/api/guest/session', (req, res) => {
  if (process.env.NODE_ENV === 'production') {
    res.status(404).json({ success: false, error: 'Guest sessions are disabled', code: 'NOT_FOUND' });
    return;
  }
  if (!jwtSecret) {
    res.status(500).json({ success: false, error: 'JWT_SECRET is not configured', code: 'SERVER_ERROR' });
    return;
  }
  if (!allow(`guest-session:${clientAddress(req)}`, 30, 60 * 60 * 1000)) {
    res.status(429).json({ success: false, error: 'Too many guest sessions from this network. Try again later.', code: 'RATE_LIMIT' });
    return;
  }
  const user = {
    id: `guest_${randomUUID()}`,
    username: 'guest',
    name: 'Guest',
    avatar: '',
    isVerified: false,
  };
  const accessToken = jwt.sign(
    { userId: user.id, username: user.username, name: user.name, role: 'guest' },
    jwtSecret,
    { expiresIn: GUEST_TTL_SECONDS, algorithm: 'HS256' },
  );
  const expiresAt = new Date(Date.now() + GUEST_TTL_SECONDS * 1000).toISOString();
  console.log('Issued guest session', { userId: user.id, address: clientAddress(req) });
  res.json({ accessToken, expiresAt, user });
});

app.get('/api/posts/feed', optionalAuth, (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 50);
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  const store = readStore();
  const viewerId = req.user?.userId || '';
  const posts = store.posts.slice(offset, offset + limit).map((post) => presentPost(post, viewerId, store));
  res.json(posts);
});

app.get('/api/shorts', optionalAuth, (req, res) => {
  const videos = readStore().posts.filter((post) => shortBelongsToViewer(post, {
    userId: req.user?.userId || '',
    deviceId: String(req.get('X-Device-ID') || ''),
  }));
  res.json(videos);
});

app.post('/api/posts/create', requireAuth, (req, res, next) => {
  if (req.user.role === 'guest' && !allow(`guest-upload:${clientAddress(req)}`, 20, 60 * 60 * 1000)) {
    res.status(429).json({ success: false, error: 'Upload limit reached for this network. Try again later.', code: 'RATE_LIMIT' });
    return;
  }
  upload.array('media', 10)(req, res, async (error) => {
    if (error) {
      next(error);
      return;
    }
    try {
      const files = req.files || [];
      if (!req.body.caption && files.length === 0) {
        res.status(400).json({ success: false, error: 'Post must have caption or media', code: 'MISSING_CONTENT' });
        return;
      }
      rejectInvalidFiles(files);
      const media = await Promise.all(files.map(storeFile));
      const post = {
        id: randomUUID(),
        user_id: req.user.userId,
        caption: req.body.caption || '',
        media,
        location: req.body.location || null,
        category: req.body.category || 'general',
        filter: req.body.filter || 'original',
        is_reel: req.body.isReel === 'true',
        type: req.body.type || 'post',
        contentClass: 'user_uploaded',
        deviceId: String(req.get('X-Device-ID') || '') || null,
        created_at: new Date().toISOString(),
        user: {
          id: req.user.userId,
          username: req.user.username,
          name: req.user.name,
          avatar: '',
          isVerified: false,
        },
      };
      const store = readStore();
      store.posts.unshift(post);
      writeStore(store);
      console.log('Stored post', { id: post.id, files: media.map((item) => item.url), bytes: media.map((item) => item.size) });
      res.json(post);
    } catch (storeError) {
      for (const file of req.files || []) {
        if (file?.path) fs.rmSync(file.path, { force: true });
      }
      next(storeError);
    }
  });
});

app.get('/api/posts/:postId', requireAuth, (req, res) => {
  const post = readStore().posts.find((item) => item.id === req.params.postId);
  if (!post) {
    res.status(404).json({ success: false, error: 'Post not found', code: 'POST_NOT_FOUND' });
    return;
  }
  res.json(post);
});

app.post('/api/stories/create', requireAuth, (req, res, next) => {
  upload.single('media')(req, res, async (error) => {
    if (error) {
      next(error);
      return;
    }
    try {
      if (!req.file) {
        res.status(400).json({ success: false, error: 'Media file is required', code: 'MISSING_FILE' });
        return;
      }
      rejectInvalidFiles([req.file]);
      const media = await storeFile(req.file);
      const story = {
        id: randomUUID(),
        user_id: req.user.userId,
        caption: req.body.caption || '',
        media,
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        user: {
          id: req.user.userId,
          username: req.user.username,
          name: req.user.name,
          avatar: '',
          isVerified: false,
        },
      };
      const store = readStore();
      store.stories.unshift(story);
      writeStore(store);
      console.log('Stored story', { id: story.id, url: media.url, bytes: media.size });
      res.json(story);
    } catch (storeError) {
      next(storeError);
    }
  });
});

app.get('/api/stories', requireAuth, (req, res) => {
  res.json(visibleStories(readStore(), req.user.userId));
});

function sendSocial(res, result) {
  if (result.error) {
    res.status(result.status).json({ success: false, error: result.error, code: result.code });
    return;
  }
  res.status(result.status).json(result.body);
}

function mutate(res, recipe) {
  const store = readStore();
  const result = recipe(store);
  if (!result.error) writeStore(store);
  sendSocial(res, result);
}

app.post('/api/posts/:postId/like', requireAuth, (req, res) => {
  mutate(res, (store) => likePost(store, req.params.postId, req.user));
});

app.delete('/api/posts/:postId/like', requireAuth, (req, res) => {
  mutate(res, (store) => unlikePost(store, req.params.postId, req.user.userId));
});

app.get('/api/posts/:postId/comments', requireAuth, (req, res) => {
  const store = readStore();
  const post = store.posts.find((item) => item.id === req.params.postId);
  if (!post) {
    res.status(404).json({ success: false, error: 'Post not found', code: 'POST_NOT_FOUND' });
    return;
  }
  res.json(presentPost(post, req.user.userId, store).comments);
});

app.post('/api/posts/:postId/comments', requireAuth, (req, res) => {
  mutate(res, (store) => commentOnPost(store, req.params.postId, req.user, req.body?.content || req.body?.text));
});

app.post('/api/posts/:postId/comment', requireAuth, (req, res) => {
  mutate(res, (store) => commentOnPost(store, req.params.postId, req.user, req.body?.text || req.body?.content));
});

app.delete('/api/posts/:postId', requireAuth, (req, res) => {
  mutate(res, (store) => deletePost(store, req.params.postId, req.user.userId));
});

app.post('/api/posts/:postId/report', requireAuth, (req, res) => {
  mutate(res, (store) => reportPost(store, req.params.postId, req.user.userId, req.body?.reason));
});

app.post('/api/posts/:postId/save', requireAuth, (req, res) => {
  mutate(res, (store) => setSaved(store, req.params.postId, req.user.userId, true));
});

app.delete('/api/posts/:postId/save', requireAuth, (req, res) => {
  mutate(res, (store) => setSaved(store, req.params.postId, req.user.userId, false));
});

app.post('/api/stories/:storyId/view', requireAuth, (req, res) => {
  mutate(res, (store) => viewStory(store, req.params.storyId, req.user.userId));
});

app.delete('/api/stories/:storyId', requireAuth, (req, res) => {
  mutate(res, (store) => deleteStory(store, req.params.storyId, req.user.userId));
});

app.post('/api/users/follow/:userId', requireAuth, (req, res) => {
  mutate(res, (store) => followUser(store, req.user.userId, req.params.userId, req.user.username));
});

app.post('/api/users/unfollow/:userId', requireAuth, (req, res) => {
  mutate(res, (store) => unfollowUser(store, req.user.userId, req.params.userId));
});

app.get('/api/users/:userId/followers', requireAuth, (req, res) => {
  res.json(relationshipLists(readStore(), req.params.userId).followers.map((id) => ({ id })));
});

app.get('/api/users/:userId/following', requireAuth, (req, res) => {
  res.json(relationshipLists(readStore(), req.params.userId).following.map((id) => ({ id })));
});

app.get('/api/notifications', requireAuth, (req, res) => {
  res.json(listNotifications(readStore(), req.user.userId));
});

app.post('/api/notifications/:notificationId/read', requireAuth, (req, res) => {
  mutate(res, (store) => markNotificationRead(store, req.user.userId, req.params.notificationId));
});

app.get('/api/search', requireAuth, (req, res) => {
  const query = req.query.q || req.query.query || '';
  res.json(searchStore(readStore(), query));
});

app.post('/api/users/forgot-password', (_req, res) => {
  res.status(503).json({
    success: false,
    error: 'Email delivery is not configured on this server',
    code: 'EMAIL_NOT_CONFIGURED',
  });
});

const VISION_CHUNK_LIMIT = 12 * 1024 * 1024;
const thumbnailUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, callback) => callback(null, incomingDir),
    filename: (_req, _file, callback) => callback(null, `${randomUUID()}.thumb`),
  }),
  limits: { fileSize: 8 * 1024 * 1024, files: 1 },
});

function optionalAuth(req, _res, next) {
  try {
    req.user = userFromRequest(req);
  } catch {
    req.user = null;
  }
  next();
}

function sessionFiles(id) {
  return {
    meta: path.join(visionSessionDir, `${id}.json`),
    data: path.join(visionSessionDir, `${id}.bin`),
  };
}

function readSession(id) {
  const { meta } = sessionFiles(id);
  if (!fs.existsSync(meta)) return null;
  return JSON.parse(fs.readFileSync(meta, 'utf8'));
}

function writeSession(session) {
  const { meta } = sessionFiles(session.id);
  fs.writeFileSync(meta, JSON.stringify(session));
}

function publicVision(video, viewerId) {
  const reactions = video.reactions || {};
  const mine = viewerId ? reactions[viewerId] : null;
  return {
    id: video.id,
    title: video.title,
    description: video.description,
    category: video.category,
    hashtags: video.hashtags || [],
    duration: video.duration,
    width: video.width,
    height: video.height,
    orientation: video.width && video.height && video.width >= video.height ? 'landscape' : 'portrait',
    thumbnail: playableMediaUrl(video.thumbnail),
    playbackUrl: playableMediaUrl(video.playbackUrl),
    hlsUrl: playableMediaUrl(video.hlsUrl),
    qualities: video.qualities || [],
    renditions: Object.fromEntries(Object.entries(video.renditions || {}).map(([name, url]) => [name, playableMediaUrl(url)])),
    license: video.license || null,
    captions: video.captions || [],
    status: video.status,
    contentClass: video.contentClass === 'official_demo' ? 'official_demo' : 'user_uploaded',
    countsAsEngagement: video.contentClass !== 'official_demo',
    views: video.contentClass === 'official_demo' ? (video.showcaseViews || 0) : (video.views || 0),
    likes: Object.values(reactions).filter((value) => value === 'like').length,
    dislikes: Object.values(reactions).filter((value) => value === 'dislike').length,
    commentsCount: Array.isArray(video.comments) ? video.comments.length : 0,
    saved: Boolean(viewerId && (video.saves || []).includes(viewerId)),
    reaction: mine || null,
    followed: Boolean(viewerId && (readStore().follows?.[viewerId] || []).includes(video.user?.id)),
    createdAt: video.createdAt,
    user: video.user,
  };
}

function findVision(id) {
  return readStore().visions.find((item) => item.id === id) || null;
}

function replaceVision(next) {
  const store = readStore();
  const index = store.visions.findIndex((item) => item.id === next.id);
  if (index === -1) store.visions.unshift(next);
  else store.visions[index] = next;
  writeStore(store);
  return next;
}

async function processVision(videoId) {
  const current = findVision(videoId);
  if (!current?.sourcePath) return;
  const outputDir = path.join(visionRoot, videoId, 'hls');
  try {
    const built = await buildVisionPackage(ffmpegPath, current.sourcePath, outputDir);
    const base = `/uploads/vision/${videoId}/hls`;
    replaceVision({
      ...findVision(videoId),
      status: 'ready',
      thumbnail: findVision(videoId)?.thumbnail || `/uploads/vision/${videoId}/hls/${built.poster}`,
      hlsUrl: `${base}/${built.master}`,
      qualities: built.rungs.map((rung) => rung.name),
      width: built.probe.width,
      height: built.probe.height,
      duration: built.probe.seconds,
      processingError: null,
    });
    console.log('Vision HLS ready', { id: videoId, qualities: built.rungs.map((rung) => rung.name) });
  } catch (error) {
    console.error('Vision processing failed', { id: videoId, message: error.message });
    const latest = findVision(videoId);
    if (latest) replaceVision({ ...latest, status: 'failed', processingError: error.message });
  }
}

app.post('/api/vision/uploads', requireAuth, express.json({ limit: '32kb' }), (req, res) => {
  if (req.user.role === 'guest' && !allow(`vision-upload:${clientAddress(req)}`, 10, 60 * 60 * 1000)) {
    res.status(429).json({ success: false, error: 'Upload limit reached for this network. Try again later.', code: 'RATE_LIMIT' });
    return;
  }
  const size = Number(req.body?.size);
  const title = String(req.body?.title || '').trim();
  if (!title) {
    res.status(400).json({ success: false, error: 'A title is required.', code: 'MISSING_TITLE' });
    return;
  }
  if (!Number.isFinite(size) || size <= 0 || size > 4 * 1024 * 1024 * 1024) {
    res.status(400).json({ success: false, error: 'Choose a video up to 4 GB.', code: 'FILE_TOO_LARGE' });
    return;
  }
  const category = VISION_CATEGORIES.includes(req.body?.category) ? req.body.category : 'Entertainment';
  const id = randomUUID();
  const session = {
    id,
    userId: req.user.userId,
    username: req.user.username,
    name: req.user.name,
    filename: String(req.body?.filename || 'video.mp4'),
    mimeType: String(req.body?.mimeType || 'video/mp4'),
    size,
    title: title.slice(0, 120),
    description: String(req.body?.description || '').slice(0, 5000),
    category,
    hashtags: Array.isArray(req.body?.hashtags) ? req.body.hashtags.map(String).slice(0, 12) : [],
    received: 0,
    createdAt: new Date().toISOString(),
  };
  writeSession(session);
  fs.writeFileSync(sessionFiles(id).data, Buffer.alloc(0));
  res.json({ id, received: 0 });
});

app.post('/api/vision/uploads/:id/thumbnail', requireAuth, (req, res, next) => {
  thumbnailUpload.single('thumbnail')(req, res, (error) => {
    if (error) {
      next(error);
      return;
    }
    const session = readSession(req.params.id);
    if (!session || session.userId !== req.user.userId || !req.file) {
      if (req.file?.path) fs.rmSync(req.file.path, { force: true });
      res.status(404).json({ success: false, error: 'Upload not found.', code: 'NOT_FOUND' });
      return;
    }
    const check = validateStoredFile(req.file.path, req.file.mimetype);
    if (!check.ok || check.kind !== 'image') {
      fs.rmSync(req.file.path, { force: true });
      res.status(415).json({ success: false, error: 'Choose a JPEG, PNG, or WebP thumbnail.', code: 'UNSUPPORTED_MEDIA' });
      return;
    }
    if (session.thumbnailPath) fs.rmSync(session.thumbnailPath, { force: true });
    session.thumbnailPath = req.file.path;
    session.thumbnailExtension = check.extension;
    writeSession(session);
    res.json({ ok: true });
  });
});

app.get('/api/vision/uploads/:id', requireAuth, (req, res) => {
  const session = readSession(req.params.id);
  if (!session || session.userId !== req.user.userId) {
    res.status(404).json({ success: false, error: 'Upload not found.', code: 'NOT_FOUND' });
    return;
  }
  res.json({ id: session.id, received: session.received, size: session.size });
});

app.put('/api/vision/uploads/:id', requireAuth, express.raw({ type: '*/*', limit: VISION_CHUNK_LIMIT }), (req, res) => {
  const session = readSession(req.params.id);
  if (!session || session.userId !== req.user.userId) {
    res.status(404).json({ success: false, error: 'Upload not found.', code: 'NOT_FOUND' });
    return;
  }
  const match = String(req.headers['content-range'] || '').match(/bytes (\d+)-(\d+)\/(\d+)/);
  if (!match) {
    res.status(400).json({ success: false, error: 'Content-Range is required to resume an upload.', code: 'MISSING_RANGE' });
    return;
  }
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = Number(match[3]);
  const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  if (total !== session.size || end !== start + body.length - 1) {
    res.status(400).json({ success: false, error: 'The uploaded chunk does not match its range.', code: 'BAD_RANGE' });
    return;
  }
  if (start !== session.received) {
    res.status(409).json({ success: false, error: 'Resume from the last stored byte.', received: session.received, code: 'RESUME' });
    return;
  }
  fs.appendFileSync(sessionFiles(session.id).data, body);
  session.received += body.length;
  writeSession(session);
  res.json({ id: session.id, received: session.received, size: session.size });
});

app.post('/api/vision/uploads/:id/complete', requireAuth, async (req, res, next) => {
  try {
    const session = readSession(req.params.id);
    if (!session || session.userId !== req.user.userId) {
      res.status(404).json({ success: false, error: 'Upload not found.', code: 'NOT_FOUND' });
      return;
    }
    if (session.received !== session.size) {
      res.status(409).json({ success: false, error: 'The upload is incomplete.', received: session.received, size: session.size, code: 'INCOMPLETE' });
      return;
    }
    const source = sessionFiles(session.id).data;
    const sniffed = validateStoredFile(source, session.mimeType.startsWith('video/') ? session.mimeType : 'video/mp4');
    if (!sniffed.ok) {
      fs.rmSync(source, { force: true });
      fs.rmSync(sessionFiles(session.id).meta, { force: true });
      res.status(415).json({ success: false, error: sniffed.error, code: 'UNSUPPORTED_MEDIA' });
      return;
    }
    const probe = await probeDuration(ffmpegPath, source);
    if (!probe.seconds || probe.seconds < VISION_MIN_SECONDS || probe.seconds > VISION_MAX_SECONDS) {
      fs.rmSync(source, { force: true });
      fs.rmSync(sessionFiles(session.id).meta, { force: true });
      res.status(400).json({
        success: false,
        error: 'Vision videos must be between 1 and 60 minutes.',
        code: 'DURATION',
      });
      return;
    }
    const id = randomUUID();
    const dir = path.join(visionRoot, id);
    fs.mkdirSync(dir, { recursive: true });
    const sourcePath = path.join(dir, `source.${sniffed.extension}`);
    fs.renameSync(source, sourcePath);
    let thumbnail = null;
    if (session.thumbnailPath && fs.existsSync(session.thumbnailPath)) {
      thumbnail = `/uploads/vision/${id}/thumbnail.${session.thumbnailExtension || 'jpg'}`;
      fs.renameSync(session.thumbnailPath, path.join(dir, `thumbnail.${session.thumbnailExtension || 'jpg'}`));
    }
    fs.rmSync(sessionFiles(session.id).meta, { force: true });
    const video = {
      id,
      user_id: session.userId,
      title: session.title,
      description: session.description,
      category: session.category,
      hashtags: session.hashtags,
      duration: probe.seconds,
      width: probe.width,
      height: probe.height,
      thumbnail,
      playbackUrl: `/uploads/vision/${id}/source.${sniffed.extension}`,
      hlsUrl: null,
      qualities: [],
      captions: [],
      status: 'processing',
      contentClass: 'user_uploaded',
      countsAsEngagement: true,
      views: 0,
      reactions: {},
      saves: [],
      comments: [],
      sourcePath,
      createdAt: new Date().toISOString(),
      user: {
        id: session.userId,
        username: session.username,
        name: session.name,
        avatar: '',
        isVerified: false,
      },
    };
    replaceVision(video);
    setImmediate(() => {
      processVision(id).catch((error) => console.error('Vision processing crashed', error.message));
    });
    res.status(202).json(publicVision(video, session.userId));
  } catch (error) {
    next(error);
  }
});

app.get('/api/vision/feed', optionalAuth, (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 12, 1), 30);
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  const category = String(req.query.category || '');
  const query = String(req.query.q || '').trim().toLowerCase();
  let videos = readStore().visions.filter((item) => item.status !== 'failed');
  if (category && category !== 'All') videos = videos.filter((item) => item.category === category);
  if (query) {
    videos = videos.filter((item) => `${item.title} ${item.description} ${(item.hashtags || []).join(' ')}`.toLowerCase().includes(query));
  }
  const page = videos.slice(offset, offset + limit).map((item) => publicVision(item, req.user?.userId));
  const channels = [];
  const seen = new Set();
  for (const item of videos) {
    if (!item.user?.id || seen.has(item.user.id)) continue;
    seen.add(item.user.id);
    channels.push(item.user);
  }
  res.json({ videos: page, channels, total: videos.length });
});

app.get('/api/vision/:id', optionalAuth, (req, res) => {
  const video = findVision(req.params.id);
  if (!video) {
    res.status(404).json({ success: false, error: 'Video not found.', code: 'NOT_FOUND' });
    return;
  }
  const relatedPool = readStore().visions
    .filter((item) => item.id !== video.id && item.status !== 'failed');
  const related = [
    ...relatedPool.filter((item) => item.category === video.category),
    ...relatedPool.filter((item) => item.category !== video.category),
  ].slice(0, 8).map((item) => publicVision(item, req.user?.userId));
  res.json({ video: publicVision(video, req.user?.userId), comments: video.comments || [], related });
});

app.post('/api/vision/:id/view', (req, res) => {
  const video = findVision(req.params.id);
  if (!video) {
    res.status(404).json({ success: false, error: 'Video not found.', code: 'NOT_FOUND' });
    return;
  }
  if (video.contentClass === 'official_demo') {
    video.previewPlays = (video.previewPlays || 0) + 1;
    replaceVision(video);
    res.json({ views: video.showcaseViews || 0, counted: false });
    return;
  }
  video.views = (video.views || 0) + 1;
  replaceVision(video);
  res.json({ views: video.views });
});

app.post('/api/vision/:id/reaction', requireAuth, express.json({ limit: '8kb' }), (req, res) => {
  const video = findVision(req.params.id);
  if (!video) {
    res.status(404).json({ success: false, error: 'Video not found.', code: 'NOT_FOUND' });
    return;
  }
  const action = req.body?.action;
  video.reactions = video.reactions || {};
  if (action === 'like' || action === 'dislike') video.reactions[req.user.userId] = action;
  else delete video.reactions[req.user.userId];
  replaceVision(video);
  res.json(publicVision(video, req.user.userId));
});

app.post('/api/vision/:id/save', requireAuth, (req, res) => {
  const video = findVision(req.params.id);
  if (!video) {
    res.status(404).json({ success: false, error: 'Video not found.', code: 'NOT_FOUND' });
    return;
  }
  const saves = new Set(video.saves || []);
  if (saves.has(req.user.userId)) saves.delete(req.user.userId);
  else saves.add(req.user.userId);
  video.saves = [...saves];
  replaceVision(video);
  res.json(publicVision(video, req.user.userId));
});

app.post('/api/vision/:id/comments', requireAuth, express.json({ limit: '16kb' }), (req, res) => {
  const video = findVision(req.params.id);
  const text = String(req.body?.text || '').trim();
  if (!video) {
    res.status(404).json({ success: false, error: 'Video not found.', code: 'NOT_FOUND' });
    return;
  }
  if (!text) {
    res.status(400).json({ success: false, error: 'Write a comment first.', code: 'MISSING_COMMENT' });
    return;
  }
  const comment = {
    id: randomUUID(),
    userId: req.user.userId,
    name: req.user.name,
    text: text.slice(0, 1000),
    createdAt: new Date().toISOString(),
  };
  video.comments = [comment, ...(video.comments || [])];
  replaceVision(video);
  res.status(201).json(comment);
});

app.post('/api/vision/follow/:userId', requireAuth, (req, res) => {
  const store = readStore();
  store.follows = store.follows || {};
  const list = new Set(store.follows[req.user.userId] || []);
  if (list.has(req.params.userId)) list.delete(req.params.userId);
  else list.add(req.params.userId);
  store.follows[req.user.userId] = [...list];
  writeStore(store);
  res.json({ following: store.follows[req.user.userId].includes(req.params.userId) });
});

app.use((error, _req, res, _next) => {
  const tooLarge = error?.code === 'LIMIT_FILE_SIZE';
  const clientError = tooLarge || error instanceof multer.MulterError || !!error.status;
  const status = tooLarge ? 413 : error.status || (clientError ? 400 : 500);
  const message = tooLarge ? `Files must be under ${MAX_UPLOAD_MB} MB.` : clientError ? error.message : 'Upload could not be saved';
  console.error('Upload API error', { status, message: error.message });
  const code = tooLarge ? 'FILE_TOO_LARGE' : clientError ? error.code || 'UPLOAD_FAILED' : 'SERVER_ERROR';
  res.status(status).json({ success: false, error: message, code });
});

app.listen(port, '0.0.0.0', () => {
  ensureOfficialDemos();
  console.log(`Infliq dev media API listening on http://0.0.0.0:${port}`);
  backfillPlayback().then(() => console.log('Playback backfill complete'));
});
