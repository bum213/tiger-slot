'use strict';
/**
 * API 흐름 테스트 — api/game.js 핸들러를 실제로 호출(메모리 저장소 모드).
 * 확률 연출은 Math.random 큐로 고정해 잭팟·뺏기·미스·게임오버·우승을 결정적으로 검증합니다.
 * usage: node tests/api_test.js
 */
const path = require('path');
const game = require(path.join(__dirname, '..', 'api', 'game.js'));

for (const k of Object.keys(process.env)) {
  if (/^(UPSTASH_REDIS|KV_REST_API)/.test(k)) delete process.env[k];
}

const origRandom = Math.random;
const rq = [];
Math.random = function () { return rq.length ? rq.shift() : origRandom(); };
function queue() { rq.length = 0; for (const v of arguments) rq.push(v); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0, fail = 0;
function ok(cond, name, detail) {
  if (cond) { pass++; console.log('  [PASS]', name); }
  else { fail++; console.log('  [FAIL]', name, detail === undefined ? '' : '→ ' + JSON.stringify(detail)); }
}

function call(method, body, query) {
  return new Promise((resolve, reject) => {
    const req = {
      method,
      url: '/api/game' + (query ? '?' + query : ''),
      headers: {},
      body: method === 'POST' ? JSON.stringify(body) : undefined,
    };
    let statusCode = 200;
    let raw = '';
    const res = {
      headersSent: false,
      set statusCode(v) { statusCode = v; },
      get statusCode() { return statusCode; },
      setHeader() {},
      end(s) {
        raw = s == null ? '' : String(s);
        this.headersSent = true;
        let parsed = null;
        try { parsed = raw ? JSON.parse(raw) : null; } catch (e) { parsed = raw; }
        resolve({ status: statusCode, body: parsed });
      },
    };
    Promise.resolve(game(req, res)).catch(reject);
  });
}
const get = (room, cid) => call('GET', null, 'room=' + room + '&clientId=' + cid).then((r) => r.body);
const post = (room, cid, action, extra) => call('POST', Object.assign({ room, clientId: cid, action }, extra || {}));

function patchRoom(roomCode, fn) {
  const m = globalThis.__tigerSlotMem;
  const room = JSON.parse(m.get(roomCode));
  fn(room);
  room.rev = (room.rev || 0) + 1;
  m.set(roomCode, JSON.stringify(room));
  return room;
}

const NAMES = ['김철수', '이영희', '박민수', '최지우', '한지민'];
const CIDS = ['c1', 'c2', 'c3', 'c4', 'c5'];

async function joinAll(room) {
  for (let i = 0; i < 5; i++) {
    const r = await post(room, CIDS[i], 'join', { name: NAMES[i] });
    if (!r.body.ok) throw new Error('join failed: ' + JSON.stringify(r.body));
  }
}
async function startGame(room) {
  for (let i = 0; i < 5; i++) {
    const r = await post(room, CIDS[i], 'ready', { ready: true });
    if (!r.body.ok) throw new Error('ready failed: ' + JSON.stringify(r.body));
    if (i === 4 && !(r.body.result && r.body.result.started)) throw new Error('game did not start on 5th ready');
  }
}
/** r1·r2·r3 확률용 random 값을 seqVals 로 고정해 한 번의 스핀을 끝까지 진행 */
async function spinFull(room, cid, seqVals) {
  let r = await post(room, cid, 'spin');
  if (!r.body.ok) throw new Error('spin failed: ' + JSON.stringify(r.body));
  queue.apply(null, seqVals);
  r = await post(room, cid, 'stop1');
  if (!r.body.ok) throw new Error('stop1 failed: ' + JSON.stringify(r.body));
  r = await post(room, cid, 'stop2');
  if (!r.body.ok) throw new Error('stop2 failed: ' + JSON.stringify(r.body));
  await sleep(360);
  r = await post(room, cid, 'stop3');
  if (!r.body.ok) throw new Error('stop3 failed: ' + JSON.stringify(r.body));
  return r;
}
const stealSeq = (idx) => [idx * 0.2 + 0.01, 0.1, 0.0, 0.1, 0.0]; // r1=players[idx][0], r2=짝, r3 뺏기
const ownJackpotSeq = [0.0, 0.1, 0.0, 0.01];                      // c1 기준: 김·철·수
const ownMissSeq = [0.0, 0.1, 0.0, 0.5, 0.2];                     // c1 기준: 김·철·💎 미스

(async () => {
  globalThis.__tigerSlotMem = new Map();

  /* ============================================================ 1. 입장·검증 */
  console.log('■ 1. 입장·이름 검증·READY·게임 시작');
  {
    let r = await post('jeju', 'c1', 'join', { name: '김철' });
    ok(r.status === 400 && r.body.error === 'invalid_name', '2글자 이름 거부 (400 invalid_name)');

    r = await post('jeju', 'c1', 'join', { name: '김 철' });
    ok(r.status === 400 && r.body.error === 'invalid_name', '공백 포함 이름 거부');

    r = await post('jeju', 'c1', 'join', { name: '김철수' });
    ok(r.body.ok && r.body.you && r.body.you.name === '김철수' && r.body.you.seat === 0, 'c1 김철수 입장 (seat 0)');
    ok(r.body.storageMode === 'memory', 'storageMode = memory (Redis 미설정)');

    r = await post('jeju', 'c2', 'join', { name: '김철수' });
    ok(r.status === 409 && r.body.error === 'name_taken', '중복 이름 거부 (409 name_taken)');

    r = await post('jeju', 'c1', 'join', { name: '김철수' });
    ok(r.body.ok && r.body.result && r.body.result.rejoined === true, '같은 clientId 재입장은 기존 자리 유지');

    r = await post('jeju', 'c9', 'spin');
    ok(r.status === 404 && r.body.error === 'not_in_room', '방에 없는 clientId 요청은 404');

    r = await post('jeju', 'c1', 'bogus');
    ok(r.status === 400 && r.body.error === 'unknown_action', '알 수 없는 action 은 400');

    for (let i = 1; i < 5; i++) {
      r = await post('jeju', CIDS[i], 'join', { name: NAMES[i] });
      ok(r.body.ok, NAMES[i] + ' 입장 (' + (i + 1) + '/5)');
    }
    r = await post('jeju', 'c6', 'join', { name: '여섯명' });
    ok(r.status === 409 && r.body.error === 'room_full', '6번째 입장 거부 (409 room_full)');

    // GET 상태 점검
    const g = await get('jeju', 'c1');
    ok(g.ok && g.room.players.length === 5 && g.room.phase === 'lobby', 'GET: 5명 대기실');
    ok(g.you && g.you.seat === 0 && g.you.spin === null, 'GET: 내 자리(you) 포함');
    const pub = JSON.stringify(g.room);
    ok(!pub.includes('clientId') && !pub.includes('"spin"'), '공개 상태에 clientId·spin 내부값 없음');

    // 4명 READY → 아직 대기실
    for (let i = 0; i < 4; i++) r = await post('jeju', CIDS[i], 'ready', { ready: true });
    ok(r.body.ok && r.body.room.phase === 'lobby', '4명 READY만으로는 시작 안 함');
    ok(r.body.room.players.filter((p) => p.ready).length === 4, 'READY 카운트 4');

    r = await post('jeju', CIDS[0], 'ready', { ready: false });
    ok(r.body.ok && r.body.room.players[0].ready === false, 'READY 취소 가능');

    r = await post('jeju', CIDS[0], 'ready', { ready: true });
    ok(r.body.room.phase === 'lobby', '다시 READY 해도 4/5');

    // 5번째 READY → 시작
    r = await post('jeju', CIDS[4], 'ready', { ready: true });
    ok(r.body.ok && r.body.room.phase === 'playing' && r.body.result.started === true, '5번째 READY → 게임 시작 (result.started)');
    ok(r.body.room.players.every((p) => p.tokens === 100 && p.status === 'playing'), '전원 100 타이거토큰 지급 · status=playing');
    ok(r.body.room.startedAt > 0 && r.body.room.gameNo === 1, 'startedAt·gameNo 기록');
    ok(r.body.room.log[0].type === 'start', '피드에 start 로그');

    r = await post('jeju', 'c7', 'join', { name: '지각생' });
    ok(r.status === 409 && r.body.error === 'game_in_progress', '게임 중 신규 입장 거부');
  }

  /* ============================================================ 2. SPIN / STOP / 확률 고정 결과 */
  console.log('■ 2. SPIN(-5)·STOP 1·STOP 2·3번 슬롯 랜덤·잭팟·뺏기·미스');
  {
    // SPIN → -5, STOP 단계 검증
    let r = await post('jeju', 'c1', 'spin');
    ok(r.body.ok && r.body.you.tokens === 95 && r.body.you.spin.step === 1 && r.body.you.spin.done === false, 'SPIN: -5 토큰(100→95), step 1 시작');
    ok(r.body.room.log[0].type === 'spin' && r.body.room.log[0].text.includes('SPIN'), '피드에 SPIN 로그');

    r = await post('jeju', 'c1', 'spin');
    ok(r.status === 409 && r.body.error === 'spin_in_progress', '스핀 중 재-SPIN 거부');

    r = await post('jeju', 'c1', 'stop2');
    ok(r.status === 409 && r.body.error === 'wrong_step', 'step 1 에서 STOP 2 거부');

    r = await post('jeju', 'c1', 'stop3');
    ok(r.status === 409 && r.body.error === 'wrong_step', 'step 1 에서 STOP 3 거부');

    queue(0.0, 0.1, 0.0, 0.5, 0.2); // 김·철 → 3번 슬롯 미스(💎) 고정
    r = await post('jeju', 'c1', 'stop1');
    ok(r.body.ok && r.body.result.reel === 1 && r.body.you.spin.step === 2 && typeof r.body.you.spin.r1 === 'string' && r.body.you.spin.r1.length === 1, 'STOP 1: 1글자 확정, step 2');

    r = await post('jeju', 'c1', 'stop2');
    ok(r.body.ok && r.body.result.reel === 2 && r.body.you.spin.step === 3 && typeof r.body.you.spin.r2 === 'string', 'STOP 2: 2번째 글자 확정, step 3');
    ok(typeof r.body.you.spin.stop2At === 'number' && r.body.you.spin.done === false, '3번 슬롯 대기 시작 (done=false, stop2At)');

    r = await post('jeju', 'c1', 'stop3');
    ok(r.status === 409 && r.body.error === 'too_early' && r.body.waitMs > 0, '2번 STOP 직후 STOP 3 은 409 too_early (waitMs 포함)');

    ok(r.body.waitMs > 0 && r.body.waitMs <= 300, 'too_early waitMs 는 300ms 이하 (재시도 대기 계산용)', r.body.waitMs);
    await sleep(360);
    r = await post('jeju', 'c1', 'stop3');
    ok(r.body.ok && r.body.you.spin.done === true && r.body.you.spin.r3 === '💎', '약 0.3초 뒤 STOP 3 → 3번 슬롯 확정·스핀 종료(미스)');
    ok(r.body.you.tokens === 95 && r.body.you.spin.outcome === 'miss', '미스 스핀 → 100-5=95 유지');

    // 잭팟: c1 김철수 자기 이름 완성
    r = await spinFull('jeju', 'c1', ownJackpotSeq);
    ok(r.body.you.spin.outcome === 'jackpot' && r.body.you.spin.r1 === '김' && r.body.you.spin.r2 === '철' && r.body.you.spin.r3 === '수', '잭팟: 「김철수」 완성', r.body.result);
    ok(r.body.you.tokens === 95 - 5 + 10000, '잭팟: +10,000 타이거토큰 (95-5+10000=10090)', r.body.you.tokens);
    ok(r.body.room.log[0].type === 'jackpot' && r.body.room.log[0].amount === 10000, '피드에 jackpot 로그');
    ok(r.body.room.players[0].lastDelta === 10000, '카드 델타 +10,000');

    // 뺏기: c1 김철수가 c2 이영희 이름 완성 → 이영희에게서 20
    r = await spinFull('jeju', 'c1', stealSeq(1));
    const p2 = r.body.room.players.find((p) => p.seat === 1);
    ok(r.body.you.spin.outcome === 'steal' && r.body.you.spin.r1 === '이' && r.body.you.spin.r2 === '영' && r.body.you.spin.r3 === '희', '뺏기: 「이영희」 완성', r.body.result);
    ok(r.body.you.tokens === 10090 - 5 + 20, '스피너 +20 (10090-5+20=10105)', r.body.you.tokens);
    ok(p2.tokens === 100 - 20, '대상 이영희 -20 (80)', p2.tokens);
    ok(p2.lastDelta === -20, '대상 카드 델타 -20');
    ok(r.body.room.log[0].type === 'steal' && r.body.room.log[0].amount === 20, '피드에 steal 로그');

    // 미스(내 앞2글자 일치 후 3번 슬롯 미스 심볼)
    r = await spinFull('jeju', 'c1', ownMissSeq);
    ok(r.body.you.spin.outcome === 'miss' && r.body.you.spin.r3 === '💎', '내 이름 앞2글자 일치 + 3번 슬롯 미스(💎)', r.body.result);
    ok(r.body.you.tokens === 10105 - 5, '미스: -5 만 소모');
    ok(r.body.room.log[0].type === 'miss', '피드에 miss 로그');

    // 무일치(김+민) → 미스
    r = await spinFull('jeju', 'c1', [0.0, 0.9, 0.5, 0.9, 0.1]);
    ok(r.body.you.spin.outcome === 'miss' && r.body.you.spin.r1 === '김' && r.body.you.spin.r2 === '민', '무일치 스핀 → miss', r.body.result);
    ok(!['수', '희', '우', '민'].includes(r.body.you.spin.r3), '무일치 miss 는 미스 심볼', r.body.you.spin.r3);

    // 무일치 + 아무 3번째 글자 → 여전히 miss
    r = await spinFull('jeju', 'c1', [0.0, 0.9, 0.5, 0.1, 0.0]);
    ok(r.body.you.spin.outcome === 'miss' && r.body.you.spin.r3 === '수', '무일치에서 아무 3번째 글자(수)여도 match 아님 → miss', r.body.result);

    // 다른 플레이어(c2 이영희)가 c3 박민수 뺏기
    r = await spinFull('jeju', 'c2', stealSeq(2));
    ok(r.body.you.spin.outcome === 'steal' && r.body.you.spin.targetName === '박민수', 'c2 이영희 → 박민수에게서 뺏기', r.body.result);
    const p3 = r.body.room.players.find((p) => p.seat === 2);
    ok(r.body.you.tokens === 80 - 5 + 20 && p3.tokens === 80, 'c2 80→95, c3 100→80', { c2: r.body.you.tokens, c3: p3.tokens });
  }

  /* ============================================================ 2-1. 타이밍 선택 — stop1/stop2 char 지정·검증·폴백 */
  console.log('■ 2-1. 타이밍 선택 — stop1/stop2 의 char 검증·고정·무효 시 랜덤 폴백');
  {
    await joinAll('pick1');
    await startGame('pick1');

    // (a) 지정 글자로 「이영」 선택 → 이영희 뺏기
    let r = await post('pick1', 'c1', 'spin');
    ok(r.body.ok && r.body.you.spin.step === 1, 'pick: SPIN → step 1');
    r = await post('pick1', 'c1', 'stop1', { char: '이' });
    ok(r.body.ok && r.body.result.reel === 1 && r.body.result.char === '이' && r.body.result.chosen === true && r.body.you.spin.r1 === '이',
      'stop1 char="이" → 고른 글자 「이」 고정 (chosen=true)', r.body.result);
    queue(0.0, 0.0); // 3번 슬롯: 뺏기 확률(0.50) 통과 + 대상 이영희 선택
    r = await post('pick1', 'c1', 'stop2', { char: '영' });
    ok(r.body.ok && r.body.result.reel === 2 && r.body.result.char === '영' && r.body.result.chosen === true && r.body.you.spin.r2 === '영',
      'stop2 char="영" → 고른 글자 「영」 고정 (chosen=true)', r.body.result);
    ok(r.body.you.spin.step === 3 && typeof r.body.you.spin.stop2At === 'number', 'stop2 후 step 3 · 3번 랜덤 대기');
    await sleep(420);
    r = await post('pick1', 'c1', 'stop3');
    ok(r.body.you.spin.outcome === 'steal' && r.body.you.spin.r1 === '이' && r.body.you.spin.r2 === '영' && r.body.you.spin.r3 === '희',
      '타이밍 선택 「이영」 → 3번 랜덤 「희」 → 「이영희」 완성', r.body.you.spin);
    ok(r.body.you.spin.targetName === '이영희' && r.body.you.tokens === 100 - 5 + 20, '뺏기 대상 이영희 · 스피너 115 🐯', { t: r.body.you.tokens, target: r.body.you.spin.targetName });

    // (b) 내 이름 「김철」 선택 → 잭팟
    r = await post('pick1', 'c1', 'spin');
    r = await post('pick1', 'c1', 'stop1', { char: '김' });
    ok(r.body.result && r.body.result.char === '김' && r.body.result.chosen === true, 'stop1 char="김" → 「김」 고정');
    queue(0.01); // 3번 슬롯: 내 이름 앞2글자 일치 → 잭팟 10%
    r = await post('pick1', 'c1', 'stop2', { char: '철' });
    ok(r.body.result && r.body.result.char === '철' && r.body.result.chosen === true, 'stop2 char="철" → 「철」 고정');
    await sleep(420);
    r = await post('pick1', 'c1', 'stop3');
    ok(r.body.you.spin.outcome === 'jackpot' && r.body.you.spin.r1 === '김' && r.body.you.spin.r2 === '철' && r.body.you.spin.r3 === '수',
      '타이밍 선택 「김철」 → 잭팟 「김철수」', r.body.you.spin);
    ok(r.body.you.tokens === 115 - 5 + 10000, '잭팟 +10,000 (115-5+10000=10110)', r.body.you.tokens);

    // (c) 잘못된 글자는 랜덤 폴백 — 1번에 둘째 글자(철), 2번에 첫 글자(김)
    r = await post('pick1', 'c1', 'spin');
    queue(0.0); // 폴백 pickReel1 → 첫 글자 [김,이,박,최,한] 중 0 → 김
    r = await post('pick1', 'c1', 'stop1', { char: '철' });
    ok(r.body.ok && r.body.result.chosen === false && r.body.result.char === '김',
      'stop1 잘못된 글자(둘째 글자 「철」) → 랜덤 폴백 「김」 (chosen=false)', r.body.result);
    queue(0.9, 0.0); // 폴백 pickReel2: 짝 완성 확률(0.9) 미통과 + 둘째 글자 균등 0 → 철
    r = await post('pick1', 'c1', 'stop2', { char: '김' });
    ok(r.body.ok && r.body.result.chosen === false && r.body.result.char === '철',
      'stop2 잘못된 글자(첫 글자 「김」) → 랜덤 폴백 「철」 (chosen=false)', r.body.result);
    queue(0.5, 0.2); // 잭팟 아님 → 미스 심볼 💎
    await sleep(420);
    r = await post('pick1', 'c1', 'stop3');
    ok(r.body.you.spin.outcome === 'miss' && r.body.you.spin.r1 === '김' && r.body.you.spin.r2 === '철' && r.body.you.spin.r3 === '💎',
      '폴백 결과 「김철」 + 미스 💎', r.body.you.spin);

    // (d) 두 글자·문자열 아님 등 무효 입력 → 랜덤 폴백
    r = await post('pick1', 'c1', 'spin');
    queue(0.2); // pickReel1 → index 1 → 이
    r = await post('pick1', 'c1', 'stop1', { char: '이영' });
    ok(r.body.result && r.body.result.chosen === false && r.body.result.char === '이', 'stop1 두 글자 「이영」 → 무효 · 랜덤 폴백 「이」', r.body.result);
    queue(0.9, 0.4); // pickReel2 → index 2 → 민
    r = await post('pick1', 'c1', 'stop2', { char: ['영'] });
    ok(r.body.result && r.body.result.chosen === false && r.body.result.char === '민', 'stop2 문자열 아닌 char → 무효 · 랜덤 폴백 「민」', r.body.result);
    queue(0.9, 0.0); // 무일치 「이민」 → 미스 심볼 🐯
    await sleep(420);
    r = await post('pick1', 'c1', 'stop3');
    ok(r.body.you.spin.outcome === 'miss' && r.body.you.spin.r3 === '🐯', '무효 입력 폴백 스핀 → 미스 🐯', r.body.you.spin);

    // (e) 게임 오버된 플레이어의 글자는 선택 불가 (살아 있는 플레이어 글자만 유효)
    patchRoom('pick1', (room) => { const p = room.players.find((x) => x.seat === 4); p.status = 'gameover'; p.tokens = 0; });
    r = await post('pick1', 'c1', 'spin');
    queue(0.0); // 폴백 pickReel1 (활성 [김,이,박,최]) → 김
    r = await post('pick1', 'c1', 'stop1', { char: '한' });
    ok(r.body.result && r.body.result.chosen === false && r.body.result.char === '김',
      '게임 오버 한지민의 첫 글자 「한」 → 거부 · 랜덤 폴백 「김」', r.body.result);
    r = await post('pick1', 'c1', 'stop2', { char: '철' });
    ok(r.body.result && r.body.result.chosen === true && r.body.result.char === '철', '활성 글자 「철」은 여전히 선택 가능 (chosen=true)');
    queue(0.5, 0.2);
    await sleep(420);
    r = await post('pick1', 'c1', 'stop3');
    ok(r.body.you.spin.done === true && r.body.you.spin.r1 === '김' && r.body.you.spin.r2 === '철', '게임 오버 제외 후 스핀 정상 종료', r.body.you.spin);
  }

  /* ============================================================ 3. 게임 오버·min(20)·우승·리셋 */
  console.log('■ 3. 게임 오버(0토큰)·뺏기 min(20,토큰)·우승·새 게임 리셋');
  {
    await joinAll('winroom');
    await startGame('winroom');

    // c1 토큰 5 → 스핀(-5, 미스) → 0 → 게임 오버
    patchRoom('winroom', (room) => { room.players[0].tokens = 5; });
    let r = await spinFull('winroom', 'c1', ownMissSeq);
    ok(r.body.you.tokens === 0 && r.body.you.status === 'gameover', '토큰 5 → 스핀 미스 → 0 → GAME OVER', { tokens: r.body.you.tokens, status: r.body.you.status });
    ok(r.body.room.phase === 'playing', '생존자 4명 남아 게임 계속');
    ok(r.body.room.log.some((e) => e.type === 'gameover' && e.seat === 0), '피드에 gameover 로그');

    r = await post('winroom', 'c1', 'spin');
    ok(r.status === 409 && r.body.error === 'game_over', '게임 오버 플레이어 SPIN 거부 (409 game_over)');

    // c3(박민수)가 10토큰만 남은 c2(이영희)에게서 뺏기 → min(20,10)=10
    patchRoom('winroom', (room) => { room.players[1].tokens = 10; });
    r = await spinFull('winroom', 'c3', stealSeq(1));
    const b2 = r.body.room.players.find((p) => p.seat === 1);
    ok(r.body.you.spin.outcome === 'steal' && r.body.you.spin.delta === 10, 'min(20, target.tokens) = 10 뺏기', r.body.result);
    ok(b2.tokens === 0 && b2.status === 'gameover', '대상 이영희 0토큰 → 게임 오버', b2);

    // 생존: c3(박민수), c4(최지우), c5(한지민) → c3, c4 도 0토큰 스핀으로 게임 오버
    patchRoom('winroom', (room) => {
      room.players[2].tokens = 5;
      room.players[3].tokens = 5;
    });
    r = await spinFull('winroom', 'c3', stealSeq(4)); // 최지우/한지민 중... c3 기준 r1=한 → '한지민'? c3 첫글자 '박' 기준 stealSeq(4) → r1='한', r2='지', r3='민' → 한지민에게서 20
    ok(r.body.you.spin.outcome === 'steal' && r.body.you.spin.targetName === '한지민', 'c3 박민수 → 한지민 뺏기 (+20 → c3 5-5+20=20)', r.body.result);
    ok(r.body.you.status === 'playing' && r.body.you.tokens === 20, 'c3 토큰 20 생존', r.body.you.tokens);
    patchRoom('winroom', (room) => { room.players[2].tokens = 5; room.players[3].tokens = 5; });
    r = await spinFull('winroom', 'c3', ownMissSeq);
    ok(r.body.you.status === 'gameover', 'c3 0토큰 → 게임 오버');
    r = await spinFull('winroom', 'c4', ownMissSeq);
    ok(r.body.you.status === 'gameover', 'c4 0토큰 → 게임 오버');
    ok(r.body.room.phase === 'ended', '생존자 1명 → phase=ended', r.body.room.phase);
    ok(r.body.room.winner === '한지민' && r.body.room.winnerSeat === 4, '마지막 생존자 한지민 우승', r.body.room.winner);
    const p5 = r.body.room.players.find((p) => p.seat === 4);
    ok(p5.status === 'winner', '우승자 status=winner');
    ok(r.body.room.log[0].type === 'winner', '피드에 winner 로그');

    r = await post('winroom', 'c5', 'spin');
    ok(r.status === 409 && r.body.error === 'not_playing', '게임 종료 후 SPIN 거부');

    // 리셋 → 대기실
    r = await post('winroom', 'c5', 'reset');
    ok(r.body.ok && r.body.room.phase === 'lobby', 'reset → 대기실 복귀');
    ok(r.body.room.players.length === 5 && r.body.room.players.every((p) => p.ready === false && p.status === 'waiting' && p.tokens === 100), '리셋: 전원 waiting·미READY·100토큰');
    ok(r.body.room.winner === null && r.body.you.spin === null, '리셋: 우승자·스핀 초기화');

    r = await post('winroom', 'c5', 'reset');
    ok(r.body.ok, '대기실에서도 reset 가능');
    await startGame('winroom');
    const g = await get('winroom', 'c1');
    ok(g.room.phase === 'playing' && g.room.gameNo === 2 && g.room.players.every((p) => p.tokens === 100), '재경기: gameNo 2, 다시 100토큰');
  }

  /* ============================================================ 4. 봇 채우기(1인 테스트) · 봇 상대로 우승 */
  console.log('■ 4. 🧪 테스트용 봇 채우기 — 자동 READY·3글자 이름·1인 게임 오버/우승');
  {
    let r = await post('solo', 's1', 'join', { name: '유재석' });
    ok(r.body.ok && r.body.you.seat === 0, 's1 유재석 입장');

    r = await post('solo', 's1', 'fill_bots');
    const bots = r.body.room.players.filter((p) => p.isBot);
    ok(r.body.ok && r.body.result.added === 4 && bots.length === 4, 'fill_bots: 봇 4명 추가');
    ok(bots.every((b) => b.ready === true && Array.from(b.name).length === 3), '봇: 3글자 이름 · 자동 READY');
    ok(bots.map((b) => b.name).join(',') === '김철수,이영희,박민수,최지우', '봇 이름: 김철수·이영희·박민수·최지우', bots.map((b) => b.name));
    ok(r.body.room.phase === 'lobby', '내가 아직 READY 전이라 lobby 유지');
    ok(r.body.room.players.length === 5, '정원 5명 채움');

    r = await post('solo', 's1', 'fill_bots');
    ok(r.body.ok && (r.body.result.added === 0 || r.body.result.added == null), '이미 5명이면 fill_bots 는 no-op');

    r = await post('solo', 's1', 'ready', { ready: true });
    ok(r.body.ok && r.body.room.phase === 'playing' && r.body.result.started === true, '내 READY → 5명 모두 READY → 게임 시작');
    ok(r.body.room.players.every((p) => p.tokens === 100), '봇 포함 전원 100토큰');

    // 봇에게서 뺏기: 유재석 기준 stealSeq(1) → r1=players[1][0]='김'… 그런데 players[1] 은 봇 김철수.
    // 내(seat0) 이름 '유재석'과 봇 '김철수' 는 앞2글자가 다르므로 「김철」 완성은 봇 김철수 뺏기.
    r = await spinFull('solo', 's1', stealSeq(1));
    ok(r.body.you.spin.outcome === 'steal' && r.body.you.spin.targetName === '김철수', '봇 김철수에게서 뺏기', r.body.result);
    ok(r.body.you.tokens === 100 - 5 + 20, '내 토큰 115');

    // 봇 4명 토큰 20으로 → 각각 한 번씩 뺏어 0으로 만들면 나만 생존 → 우승
    patchRoom('solo', (room) => { for (const p of room.players) if (p.isBot) p.tokens = 20; });
    for (const idx of [1, 2, 3, 4]) {
      r = await spinFull('solo', 's1', stealSeq(idx));
      ok(r.body.you.spin.outcome === 'steal', '봇 ' + r.body.you.spin.targetName + ' 뺏기 → 0토큰 게임오버', r.body.result);
    }
    const state = await get('solo', 's1');
    const botsAfter = state.room.players.filter((p) => p.isBot);
    ok(botsAfter.every((b) => b.tokens <= 0 && b.status === 'gameover'), '봇 4명 모두 0토큰 · GAME OVER', botsAfter.map((b) => [b.name, b.tokens, b.status]));
    ok(state.room.phase === 'ended' && state.room.winner === '유재석', '나만 생존 → 유재석 WINNER · ended', { phase: state.room.phase, winner: state.room.winner });

    // 리셋하면 봇은 제거되고 사람만 남는다
    r = await post('solo', 's1', 'reset');
    ok(r.body.ok && r.body.room.players.length === 1 && r.body.room.players.every((p) => !p.isBot), 'reset: 봇 제거, 사람(유재석)만 대기실로');
  }

  console.log('■ 5. 1인 테스트 — 내가 게임 오버되면 봇만 남아 게임 종료');
  {
    await post('solo2', 's1', 'join', { name: '유재석' });
    await post('solo2', 's1', 'fill_bots');
    await post('solo2', 's1', 'ready', { ready: true });
    patchRoom('solo2', (room) => { room.players[0].tokens = 5; });
    const r = await spinFull('solo2', 's1', ownMissSeq);
    ok(r.body.you.tokens === 0 && r.body.you.status === 'gameover', '내 토큰 0 → GAME OVER');
    ok(r.body.room.phase === 'ended', '내가 게임 오버 & 남은 생존자가 봇뿐 → 게임 종료 (phase=ended)', r.body.room.phase);
    ok(r.body.room.winnerIsBot === true && r.body.room.winner === '김철수', '봇 중 최다 토큰 1위(김철수) 표시', { w: r.body.room.winner, bot: r.body.room.winnerIsBot });
    ok(r.body.room.log[0].type === 'winner', '피드에 종료 로그');
  }

  console.log('■ 6. 퇴장·자동 진행(타임아웃)');
  {
    await post('leave1', 'a', 'join', { name: '가나다' });
    await post('leave1', 'b', 'join', { name: '라마바' });
    let r = await post('leave1', 'a', 'leave');
    ok(r.body.ok && r.body.you === null && r.body.room.players.length === 1, 'leave → 내 자리 제거, you=null');
    ok(r.body.room.log[0].type === 'leave', '피드에 leave 로그');
    r = await post('leave1', 'b', 'leave');
    ok(r.body.ok && r.body.room.players.length === 0, '마지막 사람이 나가면 방 비움');

    // STOP을 안 누르면 40초 뒤 자동 진행, 2.5초 뒤 3번 슬롯 자동 정지
    await joinAll('auto1');
    await startGame('auto1');
    r = await post('auto1', 'c1', 'spin');
    ok(r.body.ok, 'auto 테스트: SPIN');
    patchRoom('auto1', (room) => {
      const now = Date.now();
      room.players[0].spin.startedAt = now - 41000;
    });
    let g = await get('auto1', 'c1');
    ok(g.you.spin.step === 3 && g.you.spin.r1 && g.you.spin.r2, 'GET 이 만료된 스핀을 자동 진행 (40초 초과 → step 3)', { step: g.you.spin.step });
    patchRoom('auto1', (room) => { room.players[0].spin.stop2At = Date.now() - 3000; });
    g = await get('auto1', 'c1');
    ok(g.you.spin.done === true && g.you.spin.r3 != null, '3번 슬롯도 2.5초 뒤 서버가 자동 정지', { done: g.you.spin.done });
  }

  /* ============================================================ 7. WIN_TOKENS 30,000 · SPIN_COST 5 */
  console.log('■ 7. WIN_TOKENS — 30,000 🐯 달성 즉시 우승(29,999 경계 · 사람 · 봇) / 토큰 부족');
  {
    await joinAll('goal1');
    await startGame('goal1');

    // c3 박민수 20,004 → SPIN(-5)=19,999 → 잭팟 +10,000 = 29,999 (아직 우승 아님)
    patchRoom('goal1', (room) => { room.players[2].tokens = 20004; });
    // [r1 0.4→'박', 짝 0.1, pick 0.05→'민', 잭팟 0.05 < 0.10→'수']
    let r = await spinFull('goal1', 'c3', [0.4, 0.1, 0.05, 0.05]);
    ok(r.body.you.spin.outcome === 'jackpot' && r.body.you.spin.r3 === '수', 'c3 박민수 잭팟 「박민수」', r.body.result);
    ok(r.body.you.tokens === 29999 && r.body.you.status === 'playing', '잭팟 후 29,999 — 아직 우승 아님', r.body.you.tokens);
    ok(r.body.room.phase === 'playing' && r.body.room.winner === null, '29,999 는 게임 계속', { phase: r.body.room.phase, winner: r.body.room.winner });

    // c2 이영희 20,010 → SPIN(-5)=20,005 → 잭팟 +10,000 = 30,005 ≥ 30,000 → 즉시 우승 종료
    patchRoom('goal1', (room) => { room.players[1].tokens = 20010; });
    r = await spinFull('goal1', 'c2', [0.2, 0.1, 0.05, 0.05]);
    ok(r.body.you.spin.outcome === 'jackpot' && r.body.you.spin.r3 === '희', 'c2 이영희 잭팟 「이영희」', r.body.result);
    ok(r.body.you.tokens === 30005, '30,000 돌파 (20,010-5+10,000=30,005)', r.body.you.tokens);
    ok(r.body.room.phase === 'ended' && r.body.room.endedAt > 0, '30,000 달성 즉시 phase=ended · endedAt', r.body.room.phase);
    ok(r.body.room.winner === '이영희' && r.body.room.winnerSeat === 1 && r.body.room.winnerIsBot === false, '우승자 이영희 (seat 1) · winnerIsBot=false', { w: r.body.room.winner, seat: r.body.room.winnerSeat });
    ok(r.body.you.status === 'winner', '우승자 status=winner');
    ok(r.body.room.log[0].type === 'winner' && r.body.room.log[0].text === '🏆 이영희 30,000 🐯 달성! 최종 우승!', '30,000 달성 우승 로그 문구', r.body.room.log[0]);
    const p3 = r.body.room.players.find((p) => p.seat === 2);
    ok(p3.tokens === 29999 && p3.status === 'playing', '나머지 플레이어는 생존 상태 그대로(29,999)', { t: p3.tokens, s: p3.status });

    r = await post('goal1', 'c1', 'spin');
    ok(r.status === 409 && r.body.error === 'not_playing', '30,000 우승 종료 후 SPIN 409 거부');

    // 봇이 30,000 에 도달해도 즉시 우승(winnerIsBot)
    await post('goalbot', 's1', 'join', { name: '유재석' });
    await post('goalbot', 's1', 'fill_bots');
    let rj = await post('goalbot', 's1', 'ready', { ready: true });
    ok(rj.body.ok && rj.body.room.phase === 'playing', 'goalbot 게임 시작');
    patchRoom('goalbot', (room) => { room.players[1].tokens = 30000; }); // 봇 김철수
    r = await spinFull('goalbot', 's1', ownMissSeq);
    ok(r.body.you.spin.outcome === 'miss', '봇 30,000 상태에서 내 스핀 미스');
    ok(r.body.room.phase === 'ended' && r.body.room.winner === '김철수' && r.body.room.winnerSeat === 1 && r.body.room.winnerIsBot === true,
      '봇 김철수 30,000 달성 → winnerIsBot=true 우승', { w: r.body.room.winner, bot: r.body.room.winnerIsBot });
    ok(r.body.room.log[0].type === 'winner' && r.body.room.log[0].text === '🏆 김철수 30,000 🐯 달성! 최종 우승!', '봇 30,000 우승 로그 문구', r.body.room.log[0]);

    // 토큰 4개(< SPIN_COST 5)면 SPIN 거부
    await joinAll('lowtok');
    await startGame('lowtok');
    patchRoom('lowtok', (room) => { room.players[0].tokens = 4; });
    r = await post('lowtok', 'c1', 'spin');
    ok(r.status === 409 && r.body.error === 'not_enough_tokens' && String(r.body.message).includes('5'), '토큰 4개는 SPIN 409 not_enough_tokens (5개 필요)', r.body);
  }

  console.log('\n결과: PASS ' + pass + ' / FAIL ' + fail);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('TEST CRASH', e); process.exit(1); });
