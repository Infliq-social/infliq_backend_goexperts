import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';

export const VISION_MIN_SECONDS = 60;
export const VISION_MAX_SECONDS = 60 * 60;
export const VISION_CATEGORIES = [
  'Technology',
  'Business',
  'Education',
  'Podcasts',
  'Entertainment',
  'Travel',
  'Music',
  'Sports',
  'Gaming',
  'Lifestyle',
  'News',
];

const LADDER = [
  { name: '360p', height: 360, bandwidth: 800000 },
  { name: '480p', height: 480, bandwidth: 1400000 },
  { name: '720p', height: 720, bandwidth: 2800000 },
  { name: '1080p', height: 1080, bandwidth: 5000000 },
];

function run(ffmpegPath, args) {
  return new Promise((resolve, reject) => {
    execFile(ffmpegPath, ['-hide_banner', ...args], { maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(String(stderr || error.message).slice(-500)));
        return;
      }
      resolve(String(stderr || stdout || ''));
    });
  });
}

export function selectRungs(shortSide) {
  const side = Number(shortSide) || 0;
  const chosen = LADDER.filter((rung) => side >= rung.height - 8);
  return chosen.length ? chosen : [LADDER[0]];
}

export function masterPlaylist(rungs) {
  const lines = ['#EXTM3U', '#EXT-X-VERSION:3'];
  for (const rung of rungs) {
    lines.push(`#EXT-X-STREAM-INF:BANDWIDTH=${rung.bandwidth},RESOLUTION=${rung.width || 0}x${rung.height},NAME="${rung.name}"`);
    lines.push(`${rung.name}/index.m3u8`);
  }
  return `${lines.join('\n')}\n`;
}

export async function probeDuration(ffmpegPath, filePath) {
  let info = '';
  try {
    info = await run(ffmpegPath, ['-i', filePath, '-f', 'null', '-t', '0', '-']);
  } catch (error) {
    info = error.message;
  }
  const video = info.match(/Stream #\d+:\d+.*?: Video: (.*)/)?.[1] || '';
  const size = video.match(/, (\d{2,5})x(\d{2,5})/);
  const duration = info.match(/Duration: (\d+):(\d+):([\d.]+)/);
  const seconds = duration ? Number(duration[1]) * 3600 + Number(duration[2]) * 60 + Number(duration[3]) : null;
  return {
    width: size ? Number(size[1]) : null,
    height: size ? Number(size[2]) : null,
    seconds,
    audio: Boolean(info.match(/Stream #\d+:\d+.*?: Audio:/)),
  };
}

/** Build a VOD HLS ladder and a poster. Source files shorter than a rung are not upscaled. */
export async function buildVisionPackage(ffmpegPath, sourcePath, outputDir) {
  const probe = await probeDuration(ffmpegPath, sourcePath);
  const shortSide = Math.min(probe.width || 0, probe.height || 0);
  const rungs = selectRungs(shortSide);
  fs.mkdirSync(outputDir, { recursive: true });
  const written = [];
  for (const rung of rungs) {
    const dir = path.join(outputDir, rung.name);
    fs.mkdirSync(dir, { recursive: true });
    const scale = `scale='if(gt(iw,ih),-2,${rung.height})':'if(gt(iw,ih),${rung.height},-2)'`;
    await run(ffmpegPath, [
      '-loglevel', 'error', '-y', '-i', sourcePath,
      '-vf', scale,
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
      '-b:v', String(rung.bandwidth),
      ...(probe.audio ? ['-c:a', 'aac', '-ac', '2', '-b:a', '128k'] : ['-an']),
      '-hls_time', '6', '-hls_playlist_type', 'vod',
      '-hls_segment_filename', path.join(dir, 'seg_%03d.ts'),
      path.join(dir, 'index.m3u8'),
    ]);
    written.push({ ...rung, width: probe.width && probe.height && probe.width >= probe.height
      ? Math.round(probe.width * (rung.height / probe.height))
      : rung.height });
  }
  const poster = path.join(outputDir, 'poster.jpg');
  const at = !probe.seconds || probe.seconds <= 1 ? '0' : '1';
  await run(ffmpegPath, ['-loglevel', 'error', '-y', '-ss', at, '-i', sourcePath, '-frames:v', '1', '-vf', 'scale=1280:-2', '-q:v', '3', poster]);
  fs.writeFileSync(path.join(outputDir, 'master.m3u8'), masterPlaylist(written));
  return { probe, rungs: written, poster: 'poster.jpg', master: 'master.m3u8' };
}
