/** Merge the curated Vision library without touching genuine uploads. */
export function syncOfficialDemos(store, catalog) {
  const demos = Array.isArray(catalog) ? catalog : [];
  const ids = new Set(demos.map((item) => item.id));
  const visions = (store.visions || []).filter((item) => item.contentClass !== 'official_demo' || ids.has(item.id));
  let changed = visions.length !== (store.visions || []).length;
  for (const demo of demos) {
    const index = visions.findIndex((item) => item.id === demo.id);
    const previous = index === -1 ? null : visions[index];
    const next = {
      ...(previous || {}),
      ...demo,
      contentClass: 'official_demo',
      countsAsEngagement: false,
      status: 'ready',
      views: 0,
      previewPlays: previous?.previewPlays || 0,
      reactions: previous?.reactions || {},
      saves: previous?.saves || [],
      comments: previous?.comments || [],
      hlsUrl: demo.hlsUrl || null,
      qualities: demo.qualities || Object.keys(demo.renditions || {}),
    };
    if (index === -1) {
      visions.push(next);
      changed = true;
    } else if (JSON.stringify(visions[index]) !== JSON.stringify(next)) {
      visions[index] = next;
      changed = true;
    }
  }
  return { store: { ...store, visions }, changed };
}

export function isShortVideoPost(post) {
  const media = Array.isArray(post?.media) ? post.media[0] : post?.media;
  if (!media?.url || media.type !== 'video') return false;
  return post.contentClass !== 'official_demo';
}

export function shortBelongsToViewer(post, { userId = '', deviceId = '' } = {}) {
  if (!isShortVideoPost(post)) return false;
  if (post.deviceId && deviceId && post.deviceId === deviceId) return true;
  if (userId && (post.user_id === userId || post.user?.id === userId)) return true;
  return !post.deviceId;
}

function localMediaHost(hostname) {
  const host = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.local')) return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  return /^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(host);
}

/** Phone players reject cleartext remote video and unescaped spaces. Keep LAN uploads on http. */
export function playableMediaUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  let url = value.trim();
  if (url.startsWith('http://')) {
    try {
      if (!localMediaHost(new URL(url).hostname)) url = `https://${url.slice('http://'.length)}`;
    } catch {
      // Leave an unparseable address unchanged and still escape spaces below.
    }
  }
  try {
    return encodeURI(decodeURI(url));
  } catch {
    return encodeURI(url);
  }
}
