// k6 load check for the realtime messaging API.
//   k6 run -e BASE=http://127.0.0.1:3005 -e TOKEN=<access token> -e DEVICE=dev-loadtest-1 -e CONV=<conversation uuid> backend/tests/load/realtime-messaging.js
import http from 'k6/http';
import { check, sleep } from 'k6';

function uuid() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.random() * 16 | 0;
    return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
  });
}

export const options = {
  scenarios: {
    inbox: { executor: 'constant-vus', vus: 20, duration: '30s', exec: 'inbox' },
    send: { executor: 'constant-vus', vus: 10, duration: '30s', startTime: '5s', exec: 'send' },
  },
  thresholds: {
    http_req_failed: ['rate<0.05'],
    'http_req_duration{name:inbox}': ['p(95)<500'],
    'http_req_duration{name:send}': ['p(95)<800'],
  },
};

const headers = {
  Authorization: `Bearer ${__ENV.TOKEN}`,
  'X-Device-Id': __ENV.DEVICE || 'dev-loadtest-1',
  'Content-Type': 'application/json',
};

export function inbox() {
  const res = http.get(`${__ENV.BASE}/api/conversations?limit=30`, { headers, tags: { name: 'inbox' } });
  check(res, { 'inbox ok': (r) => r.status === 200 });
  sleep(1);
}

export function send() {
  const body = JSON.stringify({
    clientMessageId: uuid(),
    kind: 'text',
    body: 'load',
  });
  const res = http.post(`${__ENV.BASE}/api/conversations/${__ENV.CONV}/messages`, body, { headers, tags: { name: 'send' } });
  check(res, { 'send accepted': (r) => r.status === 201 || r.status === 200 || r.status === 429 });
  sleep(0.5);
}
