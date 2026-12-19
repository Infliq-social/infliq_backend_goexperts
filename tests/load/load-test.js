import http from 'k6/http';
import { check, sleep } from 'k6';
import { Rate, Trend } from 'k6/metrics';

// Custom metrics
const errorRate = new Rate('errors');
const responseTime = new Trend('response_time');

// Test configuration
export const options = {
  stages: [
    { duration: '2m', target: 100 }, // Ramp up to 100 users
    { duration: '5m', target: 100 }, // Stay at 100 users
    { duration: '2m', target: 200 }, // Ramp up to 200 users
    { duration: '5m', target: 200 }, // Stay at 200 users
    { duration: '2m', target: 500 }, // Ramp up to 500 users
    { duration: '5m', target: 500 }, // Stay at 500 users
    { duration: '2m', target: 1000 }, // Ramp up to 1000 users
    { duration: '5m', target: 1000 }, // Stay at 1000 users
    { duration: '2m', target: 0 }, // Ramp down to 0 users
  ],
  thresholds: {
    http_req_duration: ['p(95)<500'], // 95% of requests must complete below 500ms
    http_req_failed: ['rate<0.1'], // Error rate must be below 10%
    errors: ['rate<0.1'],
  },
};

const BASE_URL = __ENV.BASE_URL || 'http://localhost:3000';

// Test data
const testUsers = [
  { email: 'user1@test.com', password: 'password123' },
  { email: 'user2@test.com', password: 'password123' },
  { email: 'user3@test.com', password: 'password123' },
];

let authTokens = [];

export function setup() {
  console.log('Setting up test data...');
  
  // Register test users
  for (let i = 0; i < testUsers.length; i++) {
    const user = testUsers[i];
    const registerPayload = {
      username: `testuser${i + 1}`,
      email: user.email,
      password: user.password,
      name: `Test User ${i + 1}`,
    };

    const registerResponse = http.post(`${BASE_URL}/api/auth/register`, JSON.stringify(registerPayload), {
      headers: { 'Content-Type': 'application/json' },
    });

    if (registerResponse.status === 200 || registerResponse.status === 409) {
      // Login to get token
      const loginPayload = {
        email: user.email,
        password: user.password,
      };

      const loginResponse = http.post(`${BASE_URL}/api/auth/login`, JSON.stringify(loginPayload), {
        headers: { 'Content-Type': 'application/json' },
      });

      if (loginResponse.status === 200) {
        const loginData = JSON.parse(loginResponse.body);
        authTokens.push(loginData.token);
        console.log(`User ${i + 1} authenticated successfully`);
      }
    }
  }

  return { authTokens };
}

export default function (data) {
  const token = authTokens[Math.floor(Math.random() * authTokens.length)];
  const headers = {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${token}`,
  };

  // Test different API endpoints
  const scenarios = [
    { weight: 30, func: testGetFeed },
    { weight: 20, func: testCreatePost },
    { weight: 15, func: testLikePost },
    { weight: 10, func: testCommentOnPost },
    { weight: 10, func: testGetProfile },
    { weight: 10, func: testSearchUsers },
    { weight: 5, func: testGetChats },
  ];

  const random = Math.random() * 100;
  let cumulativeWeight = 0;

  for (const scenario of scenarios) {
    cumulativeWeight += scenario.weight;
    if (random <= cumulativeWeight) {
      scenario.func(headers);
      break;
    }
  }

  sleep(1);
}

function testGetFeed(headers) {
  const response = http.get(`${BASE_URL}/api/feed/feed?page=1&limit=10`, { headers });
  
  const success = check(response, {
    'Feed request successful': (r) => r.status === 200,
    'Feed response time < 500ms': (r) => r.timings.duration < 500,
    'Feed has data': (r) => {
      try {
        const data = JSON.parse(r.body);
        return data.data && Array.isArray(data.data);
      } catch {
        return false;
      }
    },
  });

  errorRate.add(!success);
  responseTime.add(response.timings.duration);
}

function testCreatePost(headers) {
  const postData = {
    caption: `Test post from load test ${Date.now()}`,
    category: 'general',
    hashtags: ['#test', '#loadtest'],
  };

  const response = http.post(`${BASE_URL}/api/posts/create`, JSON.stringify(postData), { headers });
  
  const success = check(response, {
    'Post creation successful': (r) => r.status === 200 || r.status === 201,
    'Post creation time < 1000ms': (r) => r.timings.duration < 1000,
  });

  errorRate.add(!success);
  responseTime.add(response.timings.duration);
}

function testLikePost(headers) {
  // First get a post to like
  const feedResponse = http.get(`${BASE_URL}/api/feed/feed?page=1&limit=1`, { headers });
  
  if (feedResponse.status === 200) {
    try {
      const feedData = JSON.parse(feedResponse.body);
      if (feedData.data && feedData.data.length > 0) {
        const postId = feedData.data[0].id;
        const likeResponse = http.post(`${BASE_URL}/api/posts/${postId}/like`, null, { headers });
        
        const success = check(likeResponse, {
          'Like request successful': (r) => r.status === 200,
          'Like response time < 300ms': (r) => r.timings.duration < 300,
        });

        errorRate.add(!success);
        responseTime.add(likeResponse.timings.duration);
      }
    } catch (e) {
      errorRate.add(true);
    }
  } else {
    errorRate.add(true);
  }
}

function testCommentOnPost(headers) {
  // First get a post to comment on
  const feedResponse = http.get(`${BASE_URL}/api/feed/feed?page=1&limit=1`, { headers });
  
  if (feedResponse.status === 200) {
    try {
      const feedData = JSON.parse(feedResponse.body);
      if (feedData.data && feedData.data.length > 0) {
        const postId = feedData.data[0].id;
        const commentData = {
          text: `Test comment from load test ${Date.now()}`,
        };
        
        const commentResponse = http.post(`${BASE_URL}/api/posts/${postId}/comment`, JSON.stringify(commentData), { headers });
        
        const success = check(commentResponse, {
          'Comment request successful': (r) => r.status === 200 || r.status === 201,
          'Comment response time < 500ms': (r) => r.timings.duration < 500,
        });

        errorRate.add(!success);
        responseTime.add(commentResponse.timings.duration);
      }
    } catch (e) {
      errorRate.add(true);
    }
  } else {
    errorRate.add(true);
  }
}

function testGetProfile(headers) {
  const response = http.get(`${BASE_URL}/api/users/me`, { headers });
  
  const success = check(response, {
    'Profile request successful': (r) => r.status === 200,
    'Profile response time < 300ms': (r) => r.timings.duration < 300,
  });

  errorRate.add(!success);
  responseTime.add(response.timings.duration);
}

function testSearchUsers(headers) {
  const searchQueries = ['test', 'user', 'admin', 'john', 'jane'];
  const query = searchQueries[Math.floor(Math.random() * searchQueries.length)];
  
  const response = http.get(`${BASE_URL}/api/users/search?q=${query}&limit=10`, { headers });
  
  const success = check(response, {
    'Search request successful': (r) => r.status === 200,
    'Search response time < 1000ms': (r) => r.timings.duration < 1000,
  });

  errorRate.add(!success);
  responseTime.add(response.timings.duration);
}

function testGetChats(headers) {
  const response = http.get(`${BASE_URL}/api/chats/chats`, { headers });
  
  const success = check(response, {
    'Chats request successful': (r) => r.status === 200,
    'Chats response time < 500ms': (r) => r.timings.duration < 500,
  });

  errorRate.add(!success);
  responseTime.add(response.timings.duration);
}

export function teardown(data) {
  console.log('Cleaning up test data...');
  
  // Clean up test users (optional)
  for (let i = 0; i < testUsers.length; i++) {
    const user = testUsers[i];
    const loginPayload = {
      email: user.email,
      password: user.password,
    };

    const loginResponse = http.post(`${BASE_URL}/api/auth/login`, JSON.stringify(loginPayload), {
      headers: { 'Content-Type': 'application/json' },
    });

    if (loginResponse.status === 200) {
      const loginData = JSON.parse(loginResponse.body);
      const deleteHeaders = {
        'Authorization': `Bearer ${loginData.token}`,
      };
      
      // Delete user account (if endpoint exists)
      http.del(`${BASE_URL}/api/users/me`, null, { headers: deleteHeaders });
    }
  }
}
