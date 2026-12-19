import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  commentOnPost,
  deletePost,
  followUser,
  likePost,
  presentPost,
  reportPost,
  searchStore,
  setSaved,
  unlikePost,
  visibleStories,
} from '../../lib/socialActions.mjs';

function store() {
  return {
    posts: [{
      id: 'p1',
      user_id: 'author',
      caption: 'Hello #infliq',
      hashtags: ['infliq'],
      user: { id: 'author', username: 'author', name: 'Author' },
    }],
    stories: [{
      id: 's1',
      user_id: 'author',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }, {
      id: 's2',
      user_id: 'stranger',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }],
    visions: [],
    follows: {},
    saves: {},
    notifications: [],
    reports: [],
  };
}

test('like is idempotent and notifies the author once', () => {
  const data = store();
  const viewer = { userId: 'viewer', username: 'viewer' };
  assert.equal(likePost(data, 'p1', viewer).body.likesCount, 1);
  assert.equal(likePost(data, 'p1', viewer).body.likesCount, 1);
  assert.equal(data.notifications.length, 1);
  assert.equal(unlikePost(data, 'p1', 'viewer').body.likesCount, 0);
  assert.equal(likePost(data, 'missing', viewer).status, 404);
});

test('comments, saves, reports and deletes enforce ownership', () => {
  const data = store();
  assert.equal(commentOnPost(data, 'p1', { userId: 'viewer', username: 'viewer' }, '  nice  ').status, 201);
  assert.equal(presentPost(data.posts[0], 'viewer', data).comments[0].text, 'nice');
  assert.equal(commentOnPost(data, 'p1', { userId: 'viewer' }, '   ').status, 400);
  assert.equal(setSaved(data, 'p1', 'viewer', true).body.saved, true);
  assert.equal(presentPost(data.posts[0], 'viewer', data).saved, true);
  assert.equal(reportPost(data, 'p1', 'viewer', 'spam').status, 200);
  assert.equal(reportPost(data, 'p1', 'viewer', 'spam').status, 200);
  assert.equal(data.reports.length, 1);
  assert.equal(deletePost(data, 'p1', 'viewer').status, 403);
  assert.equal(deletePost(data, 'p1', 'author').status, 200);
  assert.equal(data.posts.length, 0);
});

test('stories are limited to the viewer and people they follow', () => {
  const data = store();
  assert.deepEqual(visibleStories(data, 'viewer').map((story) => story.id), []);
  followUser(data, 'viewer', 'author', 'viewer');
  assert.deepEqual(visibleStories(data, 'viewer').map((story) => story.id), ['s1']);
  assert.equal(followUser(data, 'viewer', 'viewer', 'viewer').status, 400);
});

test('search matches captions, usernames and hashtags', () => {
  const data = store();
  const result = searchStore(data, 'infliq');
  assert.equal(result.posts.length, 1);
  assert.equal(result.hashtags[0].tag, 'infliq');
  assert.equal(searchStore(data, 'author').users[0].id, 'author');
});
