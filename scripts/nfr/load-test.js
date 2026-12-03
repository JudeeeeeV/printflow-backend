// NFR-PERF-01 and NFR-PERF-04: 95% of standard API requests under 500 ms with
// 100 concurrent users. Use test accounts only.
//
//   k6 run -e API=https://<api> -e OPERATOR_TOKENS=<t1,t2,t3> \
//     -e STUDENT_TOKENS=<t1,t2,t3> -e LOAD_TEST_KEY=<key> --summary-export=perf-results.json scripts/nfr/load-test.js
//
// Two kinds of token are needed: only operators may read the Live Queue, and
// only students may read the order list. /auth/login needs a captcha, so sign in
// through the browser and copy `pf_access_token` from localStorage.
//
// Rate limits are per IP: 600/min on the queue and 100/min on the order list.
// 100 users from one machine pass both within seconds, so set LOAD_TEST_KEY and
// LOAD_TEST_UNTIL on the API first (see .env.example). Any 429 fails the run.
import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter } from 'k6/metrics';

const API = (__ENV.API || '').replace(/\/+$/, '');
const list = (value) => (value || '').split(',').map((item) => item.trim()).filter(Boolean);
const operators = list(__ENV.OPERATOR_TOKENS);
const students = list(__ENV.STUDENT_TOKENS);
const USERS = Number(__ENV.USERS || 100);
const HOLD = __ENV.HOLD || '3m';
const RAMP = __ENV.RAMP || '1m';
const rateLimited = new Counter('rate_limited');

export const options = {
  scenarios: {
    users: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: RAMP, target: Math.ceil(USERS / 4) },
        { duration: RAMP, target: USERS },
        { duration: HOLD, target: USERS },
        { duration: '30s', target: 0 },
      ],
    },
  },
  summaryTrendStats: ['min', 'med', 'avg', 'p(90)', 'p(95)', 'p(99)', 'max'],
  thresholds: {
    'http_req_duration{kind:api}': ['p(95)<500'],
    'http_req_duration{name:live-queue}': ['p(95)<500'],
    'http_req_duration{name:order-list}': ['p(95)<500'],
    'http_req_failed{kind:api}': ['rate<0.01'],
    rate_limited: ['count==0'],
  },
};

export function setup() {
  if (!API || !operators.length || !students.length)
    throw new Error('Set API, OPERATOR_TOKENS and STUDENT_TOKENS.');
  // Warm up so a sleeping host's cold start is not measured.
  for (let i = 0; i < 5; i++) {
    const health = http.get(`${API}/health`, { timeout: '120s', tags: { kind: 'warmup' } });
    if (health.status !== 200) throw new Error(`Health check returned ${health.status}`);
  }
}

function get(path, token, name) {
  const response = http.get(`${API}${path}`, {
    headers: { Authorization: `Bearer ${token}`, 'X-Load-Test-Key': __ENV.LOAD_TEST_KEY || '' },
    tags: { kind: 'api', name },
  });
  if (response.status === 429) rateLimited.add(1);
  check(response, { [`${name} 200`]: (r) => r.status === 200 });
}

export default function () {
  // Half the users are operators watching the queue, half are students.
  if (__VU % 2) get('/orders/shop/queue?section=new&page=1&pageSize=6', operators[__VU % operators.length], 'live-queue');
  else get('/orders?sortByDate=desc&page=1&limit=10', students[__VU % students.length], 'order-list');
  sleep(Math.random() * 3 + 2); // 2-5 s of reading, like a real user
}
