'use strict';
/**
 * Redis(Upstash REST) 모드 경로 검증 — 가짜 Upstash REST 서버를 띄워
 * api/game.js 가 보내는 명령 형식(GET / EVAL CAS / TTL)과 storageMode='redis', CAS 충돌 재시도를 확인합니다.
 * usage: node tests/redis_mode_test.js
 */
const http = require('http');
const path = require('path');

let pass = 0, fail = 0;
function ok(cond, name, detail) {
  if (cond) { pass++; console.log('  [PASS]', name); }
  else { fail++; console.log('  [FAIL]', name, detail === undefined ? '' : '→ ' + JSON.stringify(detail)); }
}

const store = new Map();
const log = [];
let conflictOnce = false;
const SENTINEL = '__TIGER_SLOT_NEW__';

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const auth = req.headers.authorization || '';
    if (auth !== 'Bearer test-token') {
      res.statusCode = 401; res.end(JSON.stringify({ error: 'bad token' })); return;
    }
    let cmd;
    try { cmd = JSON.parse(body || '[]'); } catch (e) { res.statusCode = 400; res.end('{}'); return; }
    log.push(cmd);
    const name = String(cmd[0] || '').toUpperCase();
    res.setHeader('Content-Type', 'application/json');
    if (name === 'GET') {
      const v = store.get(cmd[1]);
      res.end(JSON.stringify({ result: v === undefined ? null : v }));
      return;
    }
    if (name === 'EVAL') {
      // 우리 CAS 스크립트 호출 형식: ['EVAL', script, '1', key, expected, next, ttl]
      const key = cmd[3], expected = cmd[4], next = cmd[5], ttl = cmd[6];
      if (String(cmd[1]).indexOf('redis.call') === -1 || cmd[2] !== '1' || !(Number(ttl) > 0)) {
        res.end(JSON.stringify({ error: 'bad eval args' })); return;
      }
      if (conflictOnce) { conflictOnce = false; res.end(JSON.stringify({ result: 0 })); return; }
      const cur = store.get(key);
      const okSet = expected === SENTINEL ? cur === undefined : cur === expected;
      if (okSet) store.set(key, next);
      res.end(JSON.stringify({ result: okSet ? 1 : 0 }));
      return;
    }
    res.end(JSON.stringify({ error: 'unknown command ' + name }));
  });
});

function call(method, body, query) {
  const game = require(path.join(__dirname, '..', 'api', 'game.js'));
  return new Promise((resolve, reject) => {
    const req = { method, url: '/api/game' + (query ? '?' + query : ''), headers: {}, body: method === 'POST' ? JSON.stringify(body) : undefined };
    let statusCode = 200, raw = '';
    const res = {
      headersSent: false,
      set statusCode(v) { statusCode = v; }, get statusCode() { return statusCode; },
      setHeader() {},
      end(s) { raw = s == null ? '' : String(s); this.headersSent = true; resolve({ status: statusCode, body: JSON.parse(raw || '{}') }); },
    };
    Promise.resolve(game(req, res)).catch(reject);
  });
}
const post = (room, cid, action, extra) => call('POST', Object.assign({ room, clientId: cid, action }, extra || {}));

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  process.env.UPSTASH_REDIS_REST_URL = 'http://127.0.0.1:' + port + '/';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
  delete process.env.KV_REST_API_URL; delete process.env.KV_REST_API_TOKEN;

  console.log('■ Upstash Redis(REST) 모드 경로 (가짜 REST 서버)');
  let r = await post('r1', 'c1', 'join', { name: '김철수' });
  ok(r.body.ok && r.body.storageMode === 'redis', "join → storageMode 'redis'", r.body.storageMode);
  ok(log.some((c) => c[0] === 'GET' && c[1] === 'ts:room:r1'), '키 형식 ts:room:r1 GET');
  const evals = log.filter((c) => c[0] === 'EVAL');
  ok(evals.length >= 1 && evals[0][6] === '86400', 'EVAL CAS 호출 + TTL 86400', evals[0] && evals[0].slice(2));
  ok(store.has('ts:room:r1') && JSON.parse(store.get('ts:room:r1')).players[0].name === '김철수', 'Redis에 방 문서 저장');

  // KV_REST_API_* 이름도 지원
  delete process.env.UPSTASH_REDIS_REST_URL; delete process.env.UPSTASH_REDIS_REST_TOKEN;
  process.env.KV_REST_API_URL = 'http://127.0.0.1:' + port;
  process.env.KV_REST_API_TOKEN = 'test-token';
  r = await call('GET', null, 'room=r1&clientId=c1');
  ok(r.body.ok && r.body.storageMode === 'redis' && r.body.you && r.body.you.name === '김철수', 'KV_REST_API_URL/TOKEN 환경변수도 인식', r.body.storageMode);

  // CAS 충돌 1회 → 재시도로 성공
  conflictOnce = true;
  r = await post('r1', 'c2', 'join', { name: '이영희' });
  ok(r.body.ok && r.body.room.players.length === 2, 'CAS 충돌(결과 0) 후 재시도로 저장 성공', r.body.room && r.body.room.players.length);

  // 없는 방 GET → 메모리에도 쓰지 않고 빈 방 반환
  const before = log.length;
  r = await call('GET', null, 'room=r_empty&clientId=x');
  ok(r.body.ok && r.body.room.players.length === 0 && r.body.you === null, '없는 방 GET → 빈 대기실 응답');
  ok(!log.slice(before).some((c) => c[0] === 'EVAL'), '없는 방 GET 은 쓰기(EVAL) 없음');

  // 규칙 상수 + Redis 경로에서 SPIN -5 · 30,000 달성 즉시 우승
  const GI = require(path.join(__dirname, '..', 'api', 'game.js')).__internals;
  ok(GI.SPIN_COST === 5 && GI.WIN_TOKENS === 30000 && GI.P_OWN_JACKPOT === 0.10 && GI.P_OTHER_STEAL === 0.50,
    '규칙 상수: SPIN_COST 5 · WIN_TOKENS 30000 · 잭팟 10% · 뺏기 50%', [GI.SPIN_COST, GI.WIN_TOKENS, GI.P_OWN_JACKPOT, GI.P_OTHER_STEAL]);
  await post('r1', 'c3', 'join', { name: '박민수' });
  await post('r1', 'c4', 'join', { name: '최지우' });
  await post('r1', 'c5', 'join', { name: '한지민' });
  for (const cid of ['c1', 'c2', 'c3', 'c4', 'c5']) await post('r1', cid, 'ready', { ready: true });
  r = await post('r1', 'c1', 'spin');
  ok(r.body.ok && r.body.you.tokens === 95 && r.body.you.spin.step === 1, 'Redis 경로: SPIN -5 (100→95)', r.body.you && r.body.you.tokens);
  // 저장된 방 문서에서 c1 토큰을 30,000으로 올리고 c2가 퇴장 → actLeave→settle 이 즉시 우승 판정
  const cur = JSON.parse(store.get('ts:room:r1'));
  cur.players.find((p) => p.seat === 0).tokens = 30000;
  cur.players.find((p) => p.seat === 0).spin = null;
  store.set('ts:room:r1', JSON.stringify(cur));
  r = await post('r1', 'c2', 'leave');
  ok(r.body.ok && r.body.room.phase === 'ended' && r.body.room.winner === '김철수' && r.body.room.winnerSeat === 0,
    'Redis 경로: 30,000 달성 즉시 우승 (phase=ended · winner 김철수)', { phase: r.body.room.phase, winner: r.body.room.winner });
  const stored = JSON.parse(store.get('ts:room:r1'));
  ok(stored.phase === 'ended' && stored.log[0].type === 'winner' && stored.log[0].text === '🏆 김철수 30,000 🐯 달성! 최종 우승!',
    'Redis 저장 문서에 우승 로그·ended 저장', stored.log[0]);

  // 잘못된 토큰 → 502 storage_error
  process.env.KV_REST_API_TOKEN = 'wrong';
  r = await post('r1', 'c2', 'join', { name: '이영희' });
  ok(r.status === 502 && r.body.error === 'storage_error', '저장소 인증 실패 시 502 storage_error', r.body);
  process.env.KV_REST_API_TOKEN = 'test-token';

  server.close();
  console.log('\n결과: PASS ' + pass + ' / FAIL ' + fail);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('CRASH', e); server.close(); process.exit(1); });
