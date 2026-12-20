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
    ok(r.body.room.players.every((p) => p.tokens === 500000 && p.status === 'playing'), '전원 500,000원 지급 · status=playing');
    ok(r.body.room.startedAt > 0 && r.body.room.gameNo === 1, 'startedAt·gameNo 기록');
    ok(r.body.room.log[0].type === 'start' && r.body.room.log[0].text === '🎉 5명 모두 READY! 게임 시작 — 각자 500,000원 지급!', '피드에 start 로그 (500,000원 지급)', r.body.room.log[0].text);
    ok(r.body.room.v === 3 && r.body.room.voucher === null, '방 문서 버전 v3 · 게임 중 교환권 없음');

    r = await post('jeju', 'c7', 'join', { name: '지각생' });
    ok(r.status === 409 && r.body.error === 'room_full', '정원 5/5 게임 중 입장 거부 (409 room_full)', r.body);
  }

  /* ============================================================ 1-1. 2명 시작(자동 READY) · 2명 풀 스핀/정산 */
  console.log('■ 1-1. 2명 시작 — 둘 다 READY면 자동 시작 · 2명 게임 스핀/뺏기/최후 생존 우승');
  {
    let r = await post('one1', 'o1', 'join', { name: '유재석' });
    ok(r.body.ok, 'one1 유재석 입장 (1명)');
    r = await post('one1', 'o1', 'start');
    ok(r.status === 409 && r.body.error === 'not_enough_players', '1명일 때 start → 409 not_enough_players', r.body);

    r = await post('two1', 't1', 'join', { name: '유재석' });
    r = await post('two1', 't2', 'join', { name: '노홍철' });
    ok(r.body.ok && r.body.room.players.length === 2, 'two1: 2명 입장');
    r = await post('two1', 't1', 'ready', { ready: true });
    ok(r.body.ok && r.body.room.phase === 'lobby' && !(r.body.result && r.body.result.started), '2명 중 1명만 READY → 아직 대기실');
    r = await post('two1', 't2', 'ready', { ready: true });
    ok(r.body.ok && r.body.room.phase === 'playing' && r.body.result.started === true && r.body.result.playerCount === 2, '2명 모두 READY → 자동 게임 시작 (started · playerCount 2)', r.body.result);
    ok(r.body.room.players.every((p) => p.tokens === 500000 && p.status === 'playing'), '2명 모두 500,000원 · playing');
    ok(r.body.room.log[0].type === 'start' && r.body.room.log[0].text === '🎉 2명 모두 READY! 게임 시작 — 각자 500,000원 지급!', '피드에 2명 시작 로그', r.body.room.log[0].text);

    r = await spinFull('two1', 't1', ownJackpotSeq); // [0.0, 0.1, 0.0, 0.01] → 유·재·석
    ok(r.body.you.spin.outcome === 'jackpot' && r.body.you.spin.r3 === '석' && r.body.you.tokens === 500000 - 5000 + 2000000, '2명 게임: 「유재석」 잭팟 +2,000,000원 (2,495,000원)', r.body.you.tokens);

    r = await spinFull('two1', 't1', [0.5, 0.1, 0.0, 0.1, 0.0]); // 2명 풀 [유,노] → index 1 → 노·홍·철 뺏기
    const t2p = r.body.room.players.find((p) => p.seat === 1);
    ok(r.body.you.spin.outcome === 'steal' && r.body.you.spin.targetName === '노홍철' && r.body.you.spin.r1 === '노' && r.body.you.spin.r2 === '홍' && r.body.you.spin.r3 === '철', '2명 게임: 「노홍철」 뺏기', r.body.you.spin);
    ok(r.body.you.tokens === 2495000 - 5000 + 200000 && t2p.tokens === 300000, '2명 게임: +200,000원 / 노홍철 500,000→300,000', { me: r.body.you.tokens, t2: t2p.tokens });

    patchRoom('two1', (room) => { room.players[1].tokens = 5000; });
    r = await post('two1', 't2', 'spin');
    r = await post('two1', 't2', 'stop1', { char: '노' });
    r = await post('two1', 't2', 'stop2', { char: '홍' });
    queue(0.5, 0.2);
    await sleep(360);
    r = await post('two1', 't2', 'stop3');
    ok(r.body.you.tokens === 0 && r.body.you.status === 'gameover', '2명 게임: t2 잔액 0원 → 게임 오버');
    ok(r.body.room.phase === 'ended' && r.body.room.winner === '유재석' && r.body.room.winnerSeat === 0 && r.body.room.voucher === null, '2명 게임: 마지막 생존자 유재석 우승 (교환권 없음)', { phase: r.body.room.phase, winner: r.body.room.winner });
    ok(r.body.room.log[0].type === 'winner' && r.body.room.log[0].text.startsWith('🏆 유재석 최종 우승!'), '2명 게임 우승 로그', r.body.room.log[0].text);

    r = await post('two1', 't9', 'join', { name: '늦은자' });
    ok(r.status === 409 && r.body.error === 'game_ended', '종료(ended) 방 입장 → 409 game_ended', r.body);
  }

  /* ============================================================ 1-2. 🚀 바로 시작(start) — 2~5명, READY 없이도 시작 */
  console.log('■ 1-2. 🚀 바로 시작(start) — READY 하지 않아도 2명 이상이면 즉시 시작');
  {
    await post('start2', 's1', 'join', { name: '유재석' });
    let r = await post('start2', 's2', 'join', { name: '노홍철' });
    ok(r.body.room.players.every((p) => p.ready === false), 'start2: 2명 입장 · 아무도 READY 안 함');
    r = await post('start2', 's1', 'start');
    ok(r.body.ok && r.body.room.phase === 'playing' && r.body.result.started === true && r.body.result.playerCount === 2, '🚀 start → 2명 게임 즉시 시작', r.body.result);
    ok(r.body.room.players.every((p) => p.ready === true && p.status === 'playing' && p.tokens === 500000), 'start: 전원 READY 처리 · 500,000원 · playing');
    ok(r.body.room.log[0].type === 'start' && r.body.room.log[0].text === '🚀 유재석 님이 바로 시작! 2명 게임 시작 — 각자 500,000원 지급!', '피드에 바로 시작 로그', r.body.room.log[0].text);
    r = await post('start2', 's1', 'start');
    ok(r.status === 409 && r.body.error === 'not_in_lobby', '게임 중 start → 409 not_in_lobby');

    await post('start3', 'a', 'join', { name: '김철수' });
    await post('start3', 'b', 'join', { name: '이영희' });
    await post('start3', 'c', 'join', { name: '박민수' });
    r = await post('start3', 'b', 'start');
    ok(r.body.ok && r.body.room.phase === 'playing' && r.body.room.players.length === 3 && r.body.room.players.every((p) => p.tokens === 500000), '3명 READY 없이 start → 3명 게임 시작', r.body.result);
  }

  /* ============================================================ 1-3. 게임 중 초대 합류(join during playing) */
  console.log('■ 1-3. 게임 중 초대 합류 — 500,000원 지급 · 즉시 playing · 이름이 스핀 풀/피드에 반영');
  {
    await post('mid1', 'm1', 'join', { name: '유재석' });
    await post('mid1', 'm2', 'join', { name: '노홍철' });
    let r = await post('mid1', 'm1', 'start');
    ok(r.body.room.phase === 'playing', 'mid1: 2명 게임 시작');

    r = await post('mid1', 'm3', 'join', { name: '강하늘' });
    ok(r.body.ok && r.body.result.joined === true && r.body.result.midGame === true && r.body.result.tokens === 500000, '게임 중 join → 합류 성공 (midGame · 500,000원)', r.body.result);
    ok(r.body.you && r.body.you.name === '강하늘' && r.body.you.status === 'playing' && r.body.you.ready === true && r.body.you.tokens === 500000, '합류자 you: status playing · ready true · 500,000원', r.body.you);
    const joined = r.body.room.players.find((p) => p.name === '강하늘');
    ok(joined && joined.seat === 2 && joined.status === 'playing' && joined.tokens === 500000 && r.body.room.players.length === 3, '방 인원 3명 · 합류자 seat 2 배정');
    ok(r.body.room.phase === 'playing' && r.body.room.log[0].type === 'join' && r.body.room.log[0].text === '🎉 강하늘 님이 게임에 합류했어요!', '피드에 합류 로그 「🎉 강하늘 님이 게임에 합류했어요!」', r.body.room.log[0]);

    r = await post('mid1', 'm3', 'join', { name: '강하늘' });
    ok(r.body.ok && r.body.result.rejoined === true && r.body.room.players.length === 3, '같은 clientId 재요청은 중복 추가 없이 기존 자리 유지');

    r = await post('mid1', 'm3', 'spin');
    ok(r.body.ok && r.body.you.tokens === 495000 && r.body.you.spin.step === 1, '합류자 SPIN: -5,000원 (500,000→495,000)');
    r = await post('mid1', 'm3', 'stop1', { char: '강' });
    ok(r.body.ok && r.body.result.chosen === true && r.body.result.char === '강', '합류자 이름 첫 글자 「강」 선택 인정 (chosen=true)');
    queue(0.01);
    r = await post('mid1', 'm3', 'stop2', { char: '하' });
    ok(r.body.ok && r.body.result.chosen === true && r.body.result.char === '하', '합류자 이름 둘째 글자 「하」 선택 인정 (chosen=true)');
    await sleep(360);
    r = await post('mid1', 'm3', 'stop3');
    ok(r.body.you.spin.outcome === 'jackpot' && r.body.you.spin.r3 === '늘' && r.body.you.tokens === 495000 + 2000000, '합류자 「강하늘」 잭팟 +2,000,000원', r.body.you.spin);

    r = await post('mid1', 'm1', 'spin');
    queue(0.8);
    r = await post('mid1', 'm1', 'stop1');
    ok(r.body.ok && r.body.result.chosen === false && r.body.result.char === '강', '랜덤 풀에 합류자 첫 글자 「강」 포함 (3명 중 0.8 → 강)', r.body.result);
    r = await post('mid1', 'm1', 'stop2', { char: '재' });
    ok(r.body.ok && r.body.result.chosen === true && r.body.result.char === '재', '기존 플레이어 STOP 2 「재」 고정');
    queue(0.5, 0.2);
    await sleep(360);
    r = await post('mid1', 'm1', 'stop3');
    ok(r.body.you.spin.done === true && r.body.you.spin.outcome === 'miss', 'mid1 스핀 정상 종료 (미스)');

    r = await post('mid1', 'm4', 'join', { name: '박민수' });
    ok(r.body.ok && r.body.result.midGame === true && r.body.room.players.length === 4, '4번째 게임 중 합류');
    r = await post('mid1', 'm5', 'join', { name: '최지우' });
    ok(r.body.ok && r.body.result.midGame === true && r.body.room.players.length === 5, '5번째 게임 중 합류 (정원)');
    r = await post('mid1', 'm6', 'join', { name: '한지민' });
    ok(r.status === 409 && r.body.error === 'room_full', '정원 5/5 게임 중 6번째 입장 거부 (409 room_full)', r.body);
  }

  /* ============================================================ 2. SPIN / STOP / 확률 고정 결과 */
  console.log('■ 2. SPIN(-5,000원)·STOP 1·STOP 2·3번 슬롯 랜덤·잭팟(+2,000,000원)·뺏기(200,000원)·미스');
  {
    // SPIN → -5,000원, STOP 단계 검증
    let r = await post('jeju', 'c1', 'spin');
    ok(r.body.ok && r.body.you.tokens === 495000 && r.body.you.spin.step === 1 && r.body.you.spin.done === false, 'SPIN: -5,000원(500,000→495,000), step 1 시작');
    ok(r.body.room.log[0].type === 'spin' && r.body.room.log[0].text === '🎰 김철수 SPIN! (-5,000원)', '피드에 SPIN 로그 (-5,000원)', r.body.room.log[0].text);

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
    ok(r.body.you.tokens === 495000 && r.body.you.spin.outcome === 'miss', '미스 스핀 → 500,000-5,000=495,000 유지');

    // 잭팟: c1 김철수 자기 이름 완성 → +2,000,000원
    r = await spinFull('jeju', 'c1', ownJackpotSeq);
    ok(r.body.you.spin.outcome === 'jackpot' && r.body.you.spin.r1 === '김' && r.body.you.spin.r2 === '철' && r.body.you.spin.r3 === '수', '잭팟: 「김철수」 완성', r.body.result);
    ok(r.body.you.tokens === 495000 - 5000 + 2000000, '잭팟: +2,000,000원 (495,000-5,000+2,000,000=2,490,000)', r.body.you.tokens);
    ok(r.body.room.log[0].type === 'jackpot' && r.body.room.log[0].amount === 2000000 && r.body.room.log[0].text.includes('+2,000,000원'), '피드에 jackpot 로그 (+2,000,000원)', r.body.room.log[0]);
    ok(r.body.room.players[0].lastDelta === 2000000, '카드 델타 +2,000,000');

    // 뺏기: c1 김철수가 c2 이영희 이름 완성 → 이영희 잔액에서 200,000원 뺏기 (잔액 500,000원으로 패치)
    patchRoom('jeju', (room) => { room.players[1].tokens = 500000; });
    r = await spinFull('jeju', 'c1', stealSeq(1));
    const p2 = r.body.room.players.find((p) => p.seat === 1);
    ok(r.body.you.spin.outcome === 'steal' && r.body.you.spin.r1 === '이' && r.body.you.spin.r2 === '영' && r.body.you.spin.r3 === '희', '뺏기: 「이영희」 완성', r.body.result);
    ok(r.body.you.tokens === 2490000 - 5000 + 200000, '스피너 +200,000원 (2,490,000-5,000+200,000=2,685,000)', r.body.you.tokens);
    ok(p2.tokens === 500000 - 200000, '대상 이영희 -200,000원 (500,000→300,000)', p2.tokens);
    ok(p2.lastDelta === -200000, '대상 카드 델타 -200,000');
    ok(r.body.room.log[0].type === 'steal' && r.body.room.log[0].amount === 200000 && r.body.room.log[0].text.includes('200,000원 뺏기!'), '피드에 steal 로그 (200,000원)', r.body.room.log[0]);

    // 미스(내 앞2글자 일치 후 3번 슬롯 미스 심볼)
    r = await spinFull('jeju', 'c1', ownMissSeq);
    ok(r.body.you.spin.outcome === 'miss' && r.body.you.spin.r3 === '💎', '내 이름 앞2글자 일치 + 3번 슬롯 미스(💎)', r.body.result);
    ok(r.body.you.tokens === 2685000 - 5000, '미스: -5,000원만 소모 (2,685,000→2,680,000)', r.body.you.tokens);
    ok(r.body.room.log[0].type === 'miss', '피드에 miss 로그');

    // 무일치(김+민) → 미스
    r = await spinFull('jeju', 'c1', [0.0, 0.9, 0.5, 0.9, 0.1]);
    ok(r.body.you.spin.outcome === 'miss' && r.body.you.spin.r1 === '김' && r.body.you.spin.r2 === '민', '무일치 스핀 → miss', r.body.result);
    ok(!['수', '희', '우', '민'].includes(r.body.you.spin.r3), '무일치 miss 는 미스 심볼', r.body.you.spin.r3);

    // 무일치 + 아무 3번째 글자 → 여전히 miss
    r = await spinFull('jeju', 'c1', [0.0, 0.9, 0.5, 0.1, 0.0]);
    ok(r.body.you.spin.outcome === 'miss' && r.body.you.spin.r3 === '수', '무일치에서 아무 3번째 글자(수)여도 match 아님 → miss', r.body.result);

    // 다른 플레이어(c2 이영희)가 c3 박민수 뺏기 (c3 잔액 500,000원으로 패치 → 200,000원 뺏기)
    patchRoom('jeju', (room) => { room.players[2].tokens = 500000; });
    r = await spinFull('jeju', 'c2', stealSeq(2));
    ok(r.body.you.spin.outcome === 'steal' && r.body.you.spin.targetName === '박민수', 'c2 이영희 → 박민수에게서 뺏기', r.body.result);
    const p3 = r.body.room.players.find((p) => p.seat === 2);
    ok(r.body.you.tokens === 300000 - 5000 + 200000 && p3.tokens === 500000 - 200000, 'c2 300,000→495,000, c3 500,000→300,000', { c2: r.body.you.tokens, c3: p3.tokens });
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
    ok(r.body.you.spin.targetName === '이영희' && r.body.you.tokens === 500000 - 5000 + 200000, '뺏기 대상 이영희 · 500,000원에서 200,000원 뺏어 스피너 695,000원', { t: r.body.you.tokens, target: r.body.you.spin.targetName });
    const pickTarget = r.body.room.players.find((p) => p.seat === 1);
    ok(pickTarget.tokens === 300000 && pickTarget.status === 'playing', '이영희 500,000→300,000원 (한 번 뺏기로는 게임 오버 아님)', pickTarget.tokens);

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
    ok(r.body.you.tokens === 695000 - 5000 + 2000000, '잭팟 +2,000,000원 (695,000-5,000+2,000,000=2,690,000)', r.body.you.tokens);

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
    // (a)에서 이영희는 200,000원만 뺏겨 300,000원으로 생존 → 활성 플레이어 5명(김·이·박·최·한)
    r = await post('pick1', 'c1', 'spin');
    queue(0.3); // pickReel1(활성 5명 김·이·박·최·한) → index 1 → 이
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
  console.log('■ 3. 게임 오버(0원)·뺏기 min(200,000,잔액)·우승·새 게임 리셋');
  {
    await joinAll('winroom');
    await startGame('winroom');

    // c1 잔액 5,000원 → 스핀(-5,000원, 미스) → 0원 → 게임 오버
    patchRoom('winroom', (room) => { room.players[0].tokens = 5000; });
    let r = await spinFull('winroom', 'c1', ownMissSeq);
    ok(r.body.you.tokens === 0 && r.body.you.status === 'gameover', '잔액 5,000원 → 스핀 미스 → 0원 → GAME OVER', { tokens: r.body.you.tokens, status: r.body.you.status });
    ok(r.body.room.phase === 'playing', '생존자 4명 남아 게임 계속');
    ok(r.body.room.log.some((e) => e.type === 'gameover' && e.seat === 0), '피드에 gameover 로그');

    r = await post('winroom', 'c1', 'spin');
    ok(r.status === 409 && r.body.error === 'game_over', '게임 오버 플레이어 SPIN 거부 (409 game_over)');

    // c3(박민수)가 150,000원만 남은 c2(이영희)에게서 뺏기 → min(200,000,150,000)=150,000
    patchRoom('winroom', (room) => { room.players[1].tokens = 150000; });
    r = await spinFull('winroom', 'c3', stealSeq(1));
    const b2 = r.body.room.players.find((p) => p.seat === 1);
    ok(r.body.you.spin.outcome === 'steal' && r.body.you.spin.delta === 150000, 'min(200,000, target.tokens) = 150,000원 뺏기', r.body.result);
    ok(b2.tokens === 0 && b2.status === 'gameover', '대상 이영희 0원 → 게임 오버', b2);

    // 생존: c3(박민수), c4(최지우), c5(한지민) → c3, c4 도 0원 스핀으로 게임 오버
    patchRoom('winroom', (room) => {
      room.players[2].tokens = 5000;
      room.players[3].tokens = 5000;
      room.players[4].tokens = 500000; // 한지민이 살아남도록 잔액 확보
    });
    r = await spinFull('winroom', 'c3', stealSeq(4)); // c3 기준 r1='한' → 「한지민」 → 200,000원 뺏기
    ok(r.body.you.spin.outcome === 'steal' && r.body.you.spin.targetName === '한지민', 'c3 박민수 → 한지민 뺏기 (+200,000원 → c3 5,000-5,000+200,000=200,000)', r.body.result);
    ok(r.body.you.status === 'playing' && r.body.you.tokens === 200000, 'c3 200,000원 생존', r.body.you.tokens);
    patchRoom('winroom', (room) => { room.players[2].tokens = 5000; room.players[3].tokens = 5000; });
    r = await spinFull('winroom', 'c3', ownMissSeq);
    ok(r.body.you.status === 'gameover', 'c3 0원 → 게임 오버');
    r = await spinFull('winroom', 'c4', ownMissSeq);
    ok(r.body.you.status === 'gameover', 'c4 0원 → 게임 오버');
    ok(r.body.room.phase === 'ended', '생존자 1명 → phase=ended', r.body.room.phase);
    ok(r.body.room.winner === '한지민' && r.body.room.winnerSeat === 4, '마지막 생존자 한지민 우승', r.body.room.winner);
    const p5 = r.body.room.players.find((p) => p.seat === 4);
    ok(p5.status === 'winner', '우승자 status=winner');
    ok(p5.tokens === 300000 && r.body.room.voucher === null, '한지민 최종 잔액 300,000원 · 마지막 생존자 우승은 교환권 없음');
    ok(r.body.room.log[0].type === 'winner' && r.body.room.log[0].text === '🏆 한지민 최종 우승! 300,000원', '피드에 winner 로그 (300,000원)', r.body.room.log[0].text);

    r = await post('winroom', 'c5', 'spin');
    ok(r.status === 409 && r.body.error === 'not_playing', '게임 종료 후 SPIN 거부');

    // 리셋 → 대기실
    r = await post('winroom', 'c5', 'reset');
    ok(r.body.ok && r.body.room.phase === 'lobby', 'reset → 대기실 복귀');
    ok(r.body.room.players.length === 5 && r.body.room.players.every((p) => p.ready === false && p.status === 'waiting' && p.tokens === 500000), '리셋: 전원 waiting·미READY·500,000원');
    ok(r.body.room.winner === null && r.body.room.voucher === null && r.body.you.spin === null, '리셋: 우승자·교환권·스핀 초기화');

    r = await post('winroom', 'c5', 'reset');
    ok(r.body.ok, '대기실에서도 reset 가능');
    await startGame('winroom');
    const g = await get('winroom', 'c1');
    ok(g.room.phase === 'playing' && g.room.gameNo === 2 && g.room.players.every((p) => p.tokens === 500000), '재경기: gameNo 2, 다시 500,000원');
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
    ok(r.body.room.players.every((p) => p.tokens === 500000), '봇 포함 전원 500,000원');

    // 봇에게서 뺏기: 유재석 기준 stealSeqFor(1, 5) → r1=players[1][0]='김'… players[1] 은 봇 김철수.
    // 봇 김철수 잔액 500,000원 → 200,000원씩 3번(200,000+200,000+100,000) 뺏어야 0원 게임 오버.
    const stealSeqFor = (idx, n) => [idx / n + 0.01, 0.1, 0.0, 0.1, 0.0]; // 활성 n명 중 idx번째 첫 글자 → 짝 → 뺏기
    r = await spinFull('solo', 's1', stealSeqFor(1, 5));
    ok(r.body.you.spin.outcome === 'steal' && r.body.you.spin.targetName === '김철수' && r.body.you.spin.delta === 200000,
      '봇 김철수에게서 1차 뺏기 +200,000원 (500,000→300,000)', r.body.result);
    let soloState = await get('solo', 's1');
    let botKim = soloState.room.players.find((p) => p.name === '김철수');
    ok(botKim.tokens === 300000 && botKim.status === 'playing', '봇 김철수 1차 후 300,000원 생존', botKim);
    r = await spinFull('solo', 's1', stealSeqFor(1, 5));
    ok(r.body.you.spin.delta === 200000, '봇 김철수에게서 2차 뺏기 +200,000원 (300,000→100,000)', r.body.result);
    r = await spinFull('solo', 's1', stealSeqFor(1, 5));
    ok(r.body.you.spin.delta === 100000, '봇 김철수에게서 3차 뺏기 잔액만큼 +100,000원 (min(200,000, 100,000))', r.body.result);
    soloState = await get('solo', 's1');
    botKim = soloState.room.players.find((p) => p.name === '김철수');
    ok(botKim.tokens === 0 && botKim.status === 'gameover', '봇 김철수 3차 후 0원 → GAME OVER', botKim);

    // 남은 봇 3명(이영희·박민수·최지우)도 각자 500,000원 → 활성 인원 4·3·2명으로 줄며 같은 방식으로 0원으로 만들면 나만 생존 → 우승
    for (const n of [4, 3, 2]) {
      for (let hit = 0; hit < 3; hit++) {
        r = await spinFull('solo', 's1', stealSeqFor(1, n));
        ok(r.body.you.spin.outcome === 'steal', '봇 ' + r.body.you.spin.targetName + ' 뺏기 (' + (hit + 1) + '/3)', r.body.result);
      }
    }
    const state = await get('solo', 's1');
    const botsAfter = state.room.players.filter((p) => p.isBot);
    ok(botsAfter.every((b) => b.tokens <= 0 && b.status === 'gameover'), '봇 4명 모두 0원 · GAME OVER', botsAfter.map((b) => [b.name, b.tokens, b.status]));
    ok(state.room.phase === 'ended' && state.room.winner === '유재석', '나만 생존 → 유재석 WINNER · ended', { phase: state.room.phase, winner: state.room.winner });
    ok(state.you.tokens === 2440000 && state.room.voucher === null, '유재석 최종 잔액 2,440,000원 (500,000 - 12×5,000 + 4×500,000) · 교환권 없음', state.you.tokens);

    // 리셋하면 봇은 제거되고 사람만 남는다
    r = await post('solo', 's1', 'reset');
    ok(r.body.ok && r.body.room.players.length === 1 && r.body.room.players.every((p) => !p.isBot), 'reset: 봇 제거, 사람(유재석)만 대기실로');
  }

  console.log('■ 5. 1인 테스트 — 내가 게임 오버되면 봇만 남아 게임 종료');
  {
    await post('solo2', 's1', 'join', { name: '유재석' });
    await post('solo2', 's1', 'fill_bots');
    await post('solo2', 's1', 'ready', { ready: true });
    patchRoom('solo2', (room) => { room.players[0].tokens = 5000; });
    const r = await spinFull('solo2', 's1', ownMissSeq);
    ok(r.body.you.tokens === 0 && r.body.you.status === 'gameover', '내 잔액 0원 → GAME OVER');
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

  /* ============================================================ 7. WIN_TOKENS 10,000,000 · SPIN_COST 5,000 */
  console.log('■ 7. WIN_TOKENS — 10,000,000원 달성 즉시 우승 + 우승 교환권(9,999,999 경계 · 사람 · 봇) / 잔액 부족');
  {
    await joinAll('goal1');
    await startGame('goal1');

    // c3 박민수 8,004,999 → SPIN(-5,000)=7,999,999 → 잭팟 +2,000,000 = 9,999,999 (아직 우승 아님)
    patchRoom('goal1', (room) => { room.players[2].tokens = 8004999; });
    // [r1 0.4→'박', 짝 0.1, pick 0.05→'민', 잭팟 0.05 < 0.10→'수']
    let r = await spinFull('goal1', 'c3', [0.4, 0.1, 0.05, 0.05]);
    ok(r.body.you.spin.outcome === 'jackpot' && r.body.you.spin.r3 === '수', 'c3 박민수 잭팟 「박민수」', r.body.result);
    ok(r.body.you.tokens === 9999999 && r.body.you.status === 'playing', '잭팟 후 9,999,999원 — 아직 우승 아님', r.body.you.tokens);
    ok(r.body.room.phase === 'playing' && r.body.room.winner === null && r.body.room.voucher === null, '9,999,999원은 게임 계속 · 교환권 없음', { phase: r.body.room.phase, winner: r.body.room.winner });

    // c2 이영희 8,005,010 → SPIN(-5,000)=8,000,010 → 잭팟 +2,000,000 = 10,000,010 ≥ 10,000,000 → 즉시 우승 종료 + 교환권
    patchRoom('goal1', (room) => { room.players[1].tokens = 8005010; });
    r = await spinFull('goal1', 'c2', [0.2, 0.1, 0.05, 0.05]);
    ok(r.body.you.spin.outcome === 'jackpot' && r.body.you.spin.r3 === '희', 'c2 이영희 잭팟 「이영희」', r.body.result);
    ok(r.body.you.tokens === 10000010, '10,000,000원 돌파 (8,005,010-5,000+2,000,000=10,000,010)', r.body.you.tokens);
    ok(r.body.room.phase === 'ended' && r.body.room.endedAt > 0, '10,000,000원 달성 즉시 phase=ended · endedAt', r.body.room.phase);
    ok(r.body.room.winner === '이영희' && r.body.room.winnerSeat === 1 && r.body.room.winnerIsBot === false, '우승자 이영희 (seat 1) · winnerIsBot=false', { w: r.body.room.winner, seat: r.body.room.winnerSeat });
    ok(r.body.you.status === 'winner', '우승자 status=winner');
    ok(r.body.room.log[0].type === 'winner' && r.body.room.log[0].text === '🏆 이영희 10,000,000원 달성! 최종 우승!', '10,000,000원 달성 우승 로그 문구', r.body.room.log[0].text);
    const vc = r.body.room.voucher;
    ok(!!vc && /^EUNJIN-[0-9A-F]{4}-[0-9A-F]{4}$/.test(vc.code), '우승 교환권 발급 (EUNJIN-XXXX-XXXX)', vc && vc.code);
    ok(vc && vc.title === '🎡 은진랜드 우승 교환권' && vc.winner === '이영희' && vc.finalBalance === 10000010 && vc.roomCode === 'goal1', '교환권 내용: 제목·우승자·최종 잔액·방 코드', vc);
    ok(vc && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \(KST\)$/.test(vc.issuedAtKst) && vc.issuedAt === r.body.room.endedAt, '교환권 발급 시각(KST) = endedAt', vc && vc.issuedAtKst);
    ok(r.body.room.log[0].voucherCode === vc.code, '우승 로그에 교환권 번호 포함');
    const p3 = r.body.room.players.find((p) => p.seat === 2);
    ok(p3.tokens === 9999999 && p3.status === 'playing', '나머지 플레이어는 생존 상태 그대로(9,999,999원)', { t: p3.tokens, s: p3.status });

    r = await post('goal1', 'c1', 'spin');
    ok(r.status === 409 && r.body.error === 'not_playing', '10,000,000원 우승 종료 후 SPIN 409 거부');

    // 봇이 10,000,000원에 도달해도 즉시 우승(winnerIsBot) + 교환권
    await post('goalbot', 's1', 'join', { name: '유재석' });
    await post('goalbot', 's1', 'fill_bots');
    let rj = await post('goalbot', 's1', 'ready', { ready: true });
    ok(rj.body.ok && rj.body.room.phase === 'playing', 'goalbot 게임 시작');
    patchRoom('goalbot', (room) => { room.players[1].tokens = 10000000; }); // 봇 김철수
    r = await spinFull('goalbot', 's1', ownMissSeq);
    ok(r.body.you.spin.outcome === 'miss', '봇 10,000,000원 상태에서 내 스핀 미스');
    ok(r.body.room.phase === 'ended' && r.body.room.winner === '김철수' && r.body.room.winnerSeat === 1 && r.body.room.winnerIsBot === true,
      '봇 김철수 10,000,000원 달성 → winnerIsBot=true 우승', { w: r.body.room.winner, bot: r.body.room.winnerIsBot });
    ok(r.body.room.log[0].type === 'winner' && r.body.room.log[0].text === '🏆 김철수 10,000,000원 달성! 최종 우승!', '봇 10,000,000원 우승 로그 문구', r.body.room.log[0].text);
    ok(r.body.room.voucher && r.body.room.voucher.winner === '김철수' && r.body.room.voucher.winnerIsBot === true, '봇 우승에도 교환권 발급');

    // 잔액 4,999원(< SPIN_COST 5,000원)이면 SPIN 거부
    await joinAll('lowtok');
    await startGame('lowtok');
    patchRoom('lowtok', (room) => { room.players[0].tokens = 4999; });
    r = await post('lowtok', 'c1', 'spin');
    ok(r.status === 409 && r.body.error === 'not_enough_tokens' && String(r.body.message).includes('5,000'), '잔액 4,999원은 SPIN 409 not_enough_tokens (5,000원 필요)', r.body);
  }

  console.log('\n결과: PASS ' + pass + ' / FAIL ' + fail);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('TEST CRASH', e); process.exit(1); });
