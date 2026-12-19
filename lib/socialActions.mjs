/**
 * Social actions for the local media API store.
 * Mutations happen on the store object; the caller persists it.
 */
import { randomUUID } from 'crypto';

export function presentPost(post, viewerId, store) {
  const likeUserIds = Array.isArray(post.likeUserIds) ? post.likeUserIds : [];
  const comments = Array.isArray(post.comments) ? post.comments : [];
  const savedBy = store?.saves && Array.isArray(store.saves[viewerId]) ? store.saves[viewerId] : [];
  const { likeUserIds: _hidden, ...rest } = post;
  return {
    ...rest,
    likesCount: likeUserIds.length,
    liked: Boolean(viewerId && likeUserIds.includes(viewerId)),
    saved: Boolean(viewerId && savedBy.includes(post.id)),
    commentsCount: comments.length,
    comments: comments.map((comment) => ({
      id: comment.id,
      user: comment.username || comment.user || 'user',
      text: comment.text,
      createdAt: comment.createdAt,
    })),
  };
}

function findPost(store, postId) {
  return store.posts.find((post) => post.id === postId) || null;
}

function pushNotification(store, notification) {
  if (!notification.userId || notification.userId === notification.actorId) return;
  store.notifications = Array.isArray(store.notifications) ? store.notifications : [];
  store.notifications.unshift({
    id: randomUUID(),
    read: false,
    createdAt: new Date().toISOString(),
    ...notification,
  });
  store.notifications = store.notifications.slice(0, 200);
}

export function likePost(store, postId, user) {
  const post = findPost(store, postId);
  if (!post) return { status: 404, error: 'Post not found', code: 'POST_NOT_FOUND' };
  post.likeUserIds = Array.isArray(post.likeUserIds) ? post.likeUserIds : [];
  if (!post.likeUserIds.includes(user.userId)) {
    post.likeUserIds.push(user.userId);
    pushNotification(store, {
      userId: post.user_id,
      actorId: user.userId,
      type: 'like',
      postId: post.id,
      text: `${user.username || 'Someone'} liked your post`,
    });
  }
  return { status: 200, body: { success: true, isLiked: true, likesCount: post.likeUserIds.length } };
}

export function unlikePost(store, postId, userId) {
  const post = findPost(store, postId);
  if (!post) return { status: 404, error: 'Post not found', code: 'POST_NOT_FOUND' };
  post.likeUserIds = (post.likeUserIds || []).filter((id) => id !== userId);
  return { status: 200, body: { success: true, isLiked: false, likesCount: post.likeUserIds.length } };
}

export function commentOnPost(store, postId, user, text) {
  const body = String(text || '').trim();
  if (!body) return { status: 400, error: 'Comment text is required', code: 'MISSING_TEXT' };
  if (body.length > 2000) return { status: 400, error: 'Comment is too long', code: 'COMMENT_TOO_LONG' };
  const post = findPost(store, postId);
  if (!post) return { status: 404, error: 'Post not found', code: 'POST_NOT_FOUND' };
  const comment = {
    id: randomUUID(),
    userId: user.userId,
    username: user.username || 'you',
    text: body,
    createdAt: new Date().toISOString(),
  };
  post.comments = [comment, ...(post.comments || [])];
  pushNotification(store, {
    userId: post.user_id,
    actorId: user.userId,
    type: 'comment',
    postId: post.id,
    text: `${user.username || 'Someone'} commented on your post`,
  });
  return {
    status: 201,
    body: { id: comment.id, user: comment.username, text: comment.text, createdAt: comment.createdAt },
  };
}

export function deletePost(store, postId, userId) {
  const post = findPost(store, postId);
  if (!post) return { status: 404, error: 'Post not found', code: 'POST_NOT_FOUND' };
  if (post.user_id !== userId) return { status: 403, error: 'You can only delete your own posts', code: 'FORBIDDEN' };
  store.posts = store.posts.filter((item) => item.id !== postId);
  return { status: 200, body: { success: true } };
}

export function reportPost(store, postId, userId, reason) {
  const post = findPost(store, postId);
  if (!post) return { status: 404, error: 'Post not found', code: 'POST_NOT_FOUND' };
  const cleanReason = String(reason || 'other').slice(0, 80);
  store.reports = Array.isArray(store.reports) ? store.reports : [];
  const existing = store.reports.find((report) => report.postId === postId && report.reporterId === userId);
  if (!existing) {
    store.reports.unshift({
      id: randomUUID(),
      postId,
      reporterId: userId,
      reportedUserId: post.user_id,
      reason: cleanReason,
      status: 'open',
      targetType: 'post',
      createdAt: new Date().toISOString(),
    });
  }
  return { status: 200, body: { success: true, status: 'open' } };
}

export function setSaved(store, postId, userId, saved) {
  const post = findPost(store, postId);
  if (!post) return { status: 404, error: 'Post not found', code: 'POST_NOT_FOUND' };
  store.saves = store.saves && typeof store.saves === 'object' ? store.saves : {};
  const current = new Set(store.saves[userId] || []);
  if (saved) current.add(postId);
  else current.delete(postId);
  store.saves[userId] = [...current];
  return { status: 200, body: { success: true, saved } };
}

export function followUser(store, followerId, targetId, followerName) {
  if (!targetId || followerId === targetId) {
    return { status: 400, error: 'Cannot follow yourself', code: 'CANNOT_FOLLOW_SELF' };
  }
  store.follows = store.follows && typeof store.follows === 'object' ? store.follows : {};
  const list = new Set(store.follows[followerId] || []);
  const created = !list.has(targetId);
  list.add(targetId);
  store.follows[followerId] = [...list];
  if (created) {
    pushNotification(store, {
      userId: targetId,
      actorId: followerId,
      type: 'follow',
      text: `${followerName || 'Someone'} started following you`,
    });
  }
  return { status: 200, body: { success: true, following: true } };
}

export function unfollowUser(store, followerId, targetId) {
  store.follows = store.follows && typeof store.follows === 'object' ? store.follows : {};
  store.follows[followerId] = (store.follows[followerId] || []).filter((id) => id !== targetId);
  return { status: 200, body: { success: true, following: false } };
}

export function relationshipLists(store, userId) {
  const follows = store.follows && typeof store.follows === 'object' ? store.follows : {};
  const following = follows[userId] || [];
  const followers = Object.entries(follows)
    .filter(([, targets]) => Array.isArray(targets) && targets.includes(userId))
    .map(([id]) => id);
  return { followers, following };
}

export function visibleStories(store, userId, now = Date.now()) {
  const following = new Set((store.follows && store.follows[userId]) || []);
  return (store.stories || []).filter((story) => {
    const expires = new Date(story.expiresAt).getTime();
    if (!Number.isFinite(expires) || expires <= now) return false;
    return story.user_id === userId || following.has(story.user_id);
  }).map((story) => ({
    ...story,
    yours: story.user_id === userId,
    viewers: (store.storyViews && store.storyViews[story.id]) || [],
  }));
}

export function viewStory(store, storyId, userId) {
  const story = (store.stories || []).find((item) => item.id === storyId);
  if (!story) return { status: 404, error: 'Story not found', code: 'STORY_NOT_FOUND' };
  store.storyViews = store.storyViews && typeof store.storyViews === 'object' ? store.storyViews : {};
  const seen = new Set(store.storyViews[storyId] || []);
  seen.add(userId);
  store.storyViews[storyId] = [...seen];
  return { status: 200, body: { success: true, viewers: store.storyViews[storyId].length } };
}

export function deleteStory(store, storyId, userId) {
  const story = (store.stories || []).find((item) => item.id === storyId);
  if (!story) return { status: 404, error: 'Story not found', code: 'STORY_NOT_FOUND' };
  if (story.user_id !== userId) return { status: 403, error: 'You can only delete your own stories', code: 'FORBIDDEN' };
  store.stories = store.stories.filter((item) => item.id !== storyId);
  return { status: 200, body: { success: true } };
}

export function listNotifications(store, userId) {
  return (store.notifications || []).filter((item) => item.userId === userId);
}

export function markNotificationRead(store, userId, notificationId) {
  const note = (store.notifications || []).find((item) => item.id === notificationId && item.userId === userId);
  if (!note) return { status: 404, error: 'Notification not found', code: 'NOT_FOUND' };
  note.read = true;
  return { status: 200, body: { success: true } };
}

export function searchStore(store, query) {
  const needle = String(query || '').trim().toLowerCase().replace(/^#/, '');
  if (needle.length < 1) return { users: [], posts: [], hashtags: [] };
  const users = new Map();
  const posts = [];
  const tags = new Map();
  for (const post of store.posts || []) {
    const caption = String(post.caption || '').toLowerCase();
    const username = String(post.user?.username || '').toLowerCase();
    const name = String(post.user?.name || '').toLowerCase();
    const hashtags = Array.isArray(post.hashtags) ? post.hashtags : [];
    if (post.user?.id && (username.includes(needle) || name.includes(needle))) {
      users.set(post.user.id, post.user);
    }
    if (caption.includes(needle) || username.includes(needle) || hashtags.some((tag) => String(tag).toLowerCase().includes(needle))) {
      posts.push(presentPost(post, null, store));
    }
    for (const tag of hashtags) {
      const clean = String(tag).replace(/^#/, '').toLowerCase();
      if (clean.includes(needle)) tags.set(clean, (tags.get(clean) || 0) + 1);
    }
  }
  return {
    users: [...users.values()].slice(0, 20),
    posts: posts.slice(0, 20),
    hashtags: [...tags.entries()].map(([tag, count]) => ({ tag, count })).slice(0, 25),
  };
}
