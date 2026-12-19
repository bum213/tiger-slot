'use strict';
/**
 * 확률·로직 단위 테스트 (서버 내부 함수 직접 검증)
 * usage: node tests/prob_test.js
 */
const path = require('path');
const game = require(path.join(__dirname, '..', 'api', 'game.js'));
const I = game.__internals;

let pass = 0, fail = 0;
function ok(cond, name, detail) {
  if (cond) { pass++; console.log('  [PASS]', name); }
  else { fail++; console.log('  [FAIL]', name, detail == null ? '' : '→ ' + JSON.stringify(detail)); }
}
function near(actual, expect, tol, name) {
  ok(Math.abs(actual - expect) <= tol, name, { actual: Number(actual.toFixed(4)), expect, tol });
}
function mkPlayer(seat, name, extra) {
  return Object.assign({ seat, name, isBot: false, ready: true, tokens: 100, status: 'playing', spin: null }, extra || {});
}

const N = 120000;

console.log('■ normalizeName / sanitizeRoom');
ok(I.normalizeName('김철수') === '김철수', '3글자 한글 이름 통과');
ok(I.normalizeName('  이영희 ') === '이영희', '앞뒤 공백은 trim');
try { I.normalizeName('김철'); ok(false, '2글자 거부'); } catch (e) { ok(e.code === 'invalid_name', '2글자 거부'); }
try { I.normalizeName('김 철수'); ok(false, '공백 포함 거부'); } catch (e) { ok(e.code === 'invalid_name', '공백 포함 거부'); }
try { I.normalizeName('ABCD'); ok(false, '4글자 거부'); } catch (e) { ok(e.code === 'invalid_name', '4글자 거부'); }
ok(I.normalizeName('ab1') === 'ab1', '영문/숫자 3글자 통과');
ok(I.sanitizeRoom('MAIN!') === 'main', '방 코드 정규화');
ok(I.sanitizeRoom('') === 'main', '빈 방 코드는 main');

console.log('■ pickTimedChar — 타이밍 선택 글자 검증');
{
  const players = [mkPlayer(0, '김철수'), mkPlayer(1, '이영희'), mkPlayer(2, '박민수'), mkPlayer(3, '최지우'), mkPlayer(4, '한지민')];
  ok(I.pickTimedChar(players, 0, '이') === '이', '1번 글자: 유효한 첫 글자 통과');
  ok(I.pickTimedChar(players, 0, '철') === null, '1번 글자: 둘째 글자는 거부');
  ok(I.pickTimedChar(players, 1, '영') === '영', '2번 글자: 유효한 둘째 글자 통과');
  ok(I.pickTimedChar(players, 1, '지') === '지', '2번 글자: 중복 글자(지)도 통과');
  ok(I.pickTimedChar(players, 1, '김') === null, '2번 글자: 첫 글자는 거부');
  ok(I.pickTimedChar(players, 0, '') === null && I.pickTimedChar(players, 0, null) === null, '빈 값·null 거부');
  ok(I.pickTimedChar(players, 0, '이영') === null, '두 글자 거부');
  ok(I.pickTimedChar(players, 0, ['이']) === null, '문자열이 아닌 값 거부');
  ok(I.pickTimedChar(players, 0, ' 이 ') === '이', '앞뒤 공백은 trim 후 통과');
  ok(I.singleChar('💎') === '💎', '이모지 1글자도 singleChar 통과');
  const alive = players.filter((p) => p.seat !== 4);
  ok(I.pickTimedChar(alive, 0, '한') === null, '살아 있는 플레이어에 없는 글자는 거부');
}

console.log('■ pickReel1 분포 (5명 첫 글자 균등)');
{
  const players = [mkPlayer(0, '김철수'), mkPlayer(1, '이영희'), mkPlayer(2, '박민수'), mkPlayer(3, '최지우'), mkPlayer(4, '한지민')];
  const cnt = {};
  for (let i = 0; i < N; i++) { const c = I.pickReel1(players); cnt[c] = (cnt[c] || 0) + 1; }
  ok(Object.keys(cnt).sort().join('') === '김박이최한'.split('').sort().join(''), '5명 첫 글자만 나옴', cnt);
  near(cnt['김'] / N, 0.2, 0.012, '김 빈도 ≈ 20%');
}

console.log('■ pickReel2 짝 완성 확률 (P_PAIR_COMPLETE=0.4 + 균등 보정)');
{
  const players = [mkPlayer(0, '김철수'), mkPlayer(1, '이영희'), mkPlayer(2, '박민수'), mkPlayer(3, '최지우'), mkPlayer(4, '한지민')];
  let matched = 0;
  for (let i = 0; i < N; i++) {
    const r1 = I.pickReel1(players);
    const r2 = I.pickReel2(players, r1);
    if (players.some((p) => p.name[0] === r1 && p.name[1] === r2)) matched++;
  }
  // 2번째 글자 중복(지: 최지우·한지민)을 반영한 이론값:
  // 0.4 + 0.6 × (각 첫 글자별 '균등 뽑기로 짝이 될 확률'의 평균)
  const secondCounts = {};
  players.forEach((p) => { secondCounts[p.name[1]] = (secondCounts[p.name[1]] || 0) + 1; });
  let avgUniform = 0;
  players.forEach((p) => { avgUniform += (secondCounts[p.name[1]] / players.length) / players.length; });
  const expected = 0.4 + 0.6 * avgUniform;
  near(matched / N, expected, 0.012, '1·2번 슬롯이 누군가의 앞 2글자와 일치할 확률 = 0.4 + 0.6×보정 (' + expected.toFixed(3) + ')');
}

console.log('■ 규칙 상수 — SPIN_COST=5 · WIN_TOKENS=30000 · 확률 10% / 50%');
ok(I.SPIN_COST === 5, 'SPIN_COST = 5');
ok(I.WIN_TOKENS === 30000, 'WIN_TOKENS = 30000');
ok(I.P_OWN_JACKPOT === 0.10, 'P_OWN_JACKPOT = 0.10');
ok(I.P_OWN_OTHER === 0.25, 'P_OWN_OTHER = 0.25 유지');
ok(I.P_OTHER_STEAL === 0.50, 'P_OTHER_STEAL = 0.50');

console.log('■ pickReel3 — 내 이름 1·2글자 일치 (잭팟 10% / 같은 앞2글자 타인 25% / 미스 65%)');
{
  const players = [mkPlayer(0, '김철수'), mkPlayer(1, '이영희'), mkPlayer(2, '박민수'), mkPlayer(3, '최지우'), mkPlayer(4, '한지민')];
  const spinner = players[0];
  let jp = 0, st = 0, miss = 0, other = 0;
  for (let i = 0; i < N; i++) {
    const r = I.pickReel3(players, spinner, '김', '철');
    if (r.outcome === 'jackpot') { jp++; ok2(r.char === '수', r); }
    else if (r.outcome === 'steal') { st++; other++; }
    else miss++;
  }
  near(jp / N, 0.10, 0.004, '잭팟 확률 ≈ 10%');
  near(st / N, 0, 0, '같은 앞2글자 타인이 없으면 뺏기 0%');
  near(miss / N, 0.90, 0.004, '나머지 미스 ≈ 90%');
}
function ok2(cond, detail) { if (!cond) { fail++; console.log('  [FAIL] 잭팟 글자 불일치', JSON.stringify(detail)); } }

console.log('■ pickReel3 — 내 이름 1·2글자 일치 + 같은 앞2글자 타인 존재 (잭팟 10% / 타인 뺏기 25% / 미스 65%)');
{
  const players = [mkPlayer(0, '김지수'), mkPlayer(1, '김지민'), mkPlayer(2, '이영희'), mkPlayer(3, '박민수'), mkPlayer(4, '최지우')];
  const spinner = players[0];
  let jp = 0, st = 0, miss = 0, badChar = 0;
  for (let i = 0; i < N; i++) {
    const r = I.pickReel3(players, spinner, '김', '지');
    if (r.outcome === 'jackpot') { jp++; if (r.char !== '수') badChar++; }
    else if (r.outcome === 'steal') { st++; if (r.targetSeat !== 1 || r.char !== '민') badChar++; }
    else miss++;
  }
  near(jp / N, 0.10, 0.004, '잭팟 ≈ 10%');
  near(st / N, 0.25, 0.006, '타인 뺏기 ≈ 25%');
  near(miss / N, 0.65, 0.006, '미스 ≈ 65%');
  ok(badChar === 0, '글자·대상 일관성', badChar);
}

console.log('■ pickReel3 — 남의 이름 1·2글자 일치 (뺏기 50% / 미스 50%)');
{
  const players = [mkPlayer(0, '김철수'), mkPlayer(1, '이영희'), mkPlayer(2, '박민수'), mkPlayer(3, '최지우'), mkPlayer(4, '한지민')];
  const spinner = players[0];
  let st = 0, miss = 0, bad = 0;
  for (let i = 0; i < N; i++) {
    const r = I.pickReel3(players, spinner, '이', '영');
    if (r.outcome === 'steal') { st++; if (r.targetSeat !== 1 || r.char !== '희') bad++; }
    else if (r.outcome === 'miss') miss++;
    else bad++;
  }
  near(st / N, 0.50, 0.006, '뺏기 ≈ 50%');
  near(miss / N, 0.50, 0.006, '미스 ≈ 50%');
  ok(bad === 0, '글자·대상 일관성', bad);
}

console.log('■ pickReel3 — 1·2글자 무일치 (절대 잭팟/뺏기 없음, 미스 심볼 또는 아무 3번째 글자)');
{
  const players = [mkPlayer(0, '김철수'), mkPlayer(1, '이영희'), mkPlayer(2, '박민수'), mkPlayer(3, '최지우'), mkPlayer(4, '한지민')];
  const spinner = players[0];
  let miss = 0, other = 0, bad = 0, missSym = 0, thirdChar = 0;
  for (let i = 0; i < N; i++) {
    const r = I.pickReel3(players, spinner, '김', '영'); // 아무도 김영… 아님
    if (r.outcome === 'miss') miss++; else bad++;
    if (I.MISS_SYMBOLS.includes(r.char)) missSym++;
    else if (['수', '희', '우', '민'].includes(r.char)) thirdChar++;
    else other++;
  }
  ok(miss === N && bad === 0, '무일치는 항상 miss (잭팟·뺏기 0)', { miss, bad, other });
  near(missSym / N, 0.5, 0.008, '미스 심볼 ≈ 50%');
  near(thirdChar / N, 0.5, 0.008, '아무 3번째 글자 ≈ 50%');
}

console.log('■ pickReel3 — 대상이 게임오버면 뺏기 없음');
{
  const players = [mkPlayer(0, '김철수'), mkPlayer(1, '이영희', { status: 'gameover', tokens: 0 }), mkPlayer(2, '박민수'), mkPlayer(3, '최지우'), mkPlayer(4, '한지민')];
  const spinner = players[0];
  let st = 0;
  for (let i = 0; i < 30000; i++) {
    const r = I.pickReel3(players, spinner, '이', '영');
    if (r.outcome !== 'miss') st++;
  }
  ok(st === 0, '게임오버된 상대에게서는 뺏지 않음', st);
}

console.log('■ settle — 30,000 🐯 달성 즉시 우승 (경계 29,999 vs 30,000)');
{
  const mkSpin = (id) => ({ id, startedAt: Date.now(), step: 3, r1: '김', r2: '철', r3: null, stop2At: Date.now(), done: false, outcome: null, delta: null, targetSeat: null, targetName: null });
  const room = I.freshRoom('unit_goal');
  room.players = [mkPlayer(0, '김철수'), mkPlayer(1, '이영희'), mkPlayer(2, '박민수'), mkPlayer(3, '최지우'), mkPlayer(4, '한지민')];
  room.phase = 'playing';
  room.startedAt = Date.now();
  // 29,999 는 아직 우승 아님
  room.players[0].tokens = 19999;
  room.players[0].spin = mkSpin('g0');
  I.resolveSpin(room, room.players[0], { char: '수', outcome: 'jackpot', targetSeat: 0 }, Date.now());
  ok(room.players[0].tokens === 29999, '잭팟 후 29,999 (경계 바로 아래)');
  ok(room.phase === 'playing' && room.winner === null, '29,999 는 아직 게임 계속');
  // 다음 스핀에서 잭팟 → 20,000 + 10,000 = 30,000 도달 → 즉시 우승 종료
  // (실제 흐름에서는 SPIN 시점에 -5가 빠진 뒤 잭팟이 더해집니다.)
  room.players[0].tokens = 20000;
  room.players[0].spin = mkSpin('g1');
  I.resolveSpin(room, room.players[0], { char: '수', outcome: 'jackpot', targetSeat: 0 }, Date.now());
  ok(room.players[0].tokens === 30000, '정확히 30,000 도달');
  ok(room.phase === 'ended' && room.endedAt > 0, '30,000 도달 즉시 phase=ended · endedAt 기록');
  ok(room.winner === '김철수' && room.winnerSeat === 0 && room.winnerIsBot === false, '우승자 김철수 · winnerSeat 0 · winnerIsBot=false');
  ok(room.players[0].status === 'winner', '우승자 status=winner');
  ok(room.log[0].type === 'winner' && room.log[0].text === '🏆 김철수 30,000 🐯 달성! 최종 우승!', '30,000 달성 우승 로그 문구', room.log[0].text);
  ok(room.players.filter((p) => p.status === 'playing').length === 4, '나머지 4명은 생존 상태 그대로(게임만 종료)');
  // 이미 종료된 방에서는 settle 이 아무 것도 바꾸지 않음
  const before = JSON.stringify(room);
  I.settle(room, Date.now() + 1000);
  ok(JSON.stringify(room) === before, 'ended 이후 settle 은 no-op');
}
console.log('■ settle — 봇이 30,000 도달해도 즉시 우승 (winnerIsBot)');
{
  const room = I.freshRoom('unit_goal_bot');
  room.players = [mkPlayer(0, '유재석'), mkPlayer(1, '김철수', { isBot: true }), mkPlayer(2, '이영희', { isBot: true }), mkPlayer(3, '박민수', { isBot: true }), mkPlayer(4, '최지우', { isBot: true })];
  room.phase = 'playing';
  room.startedAt = Date.now();
  room.players[1].tokens = 30000;
  I.settle(room, Date.now());
  ok(room.phase === 'ended' && room.winner === '김철수' && room.winnerSeat === 1 && room.winnerIsBot === true, '봇 김철수 30,000 달성 → winnerIsBot=true 우승');
  ok(room.log[0].type === 'winner' && room.log[0].text === '🏆 김철수 30,000 🐯 달성! 최종 우승!', '봇 30,000 우승 로그');
  ok(room.players[1].status === 'winner', '봇 status=winner');
}
console.log('■ settle — SPIN_COST 5 미만이면 게임 오버 (토큰 0·4)');
{
  const room = I.freshRoom('unit_ovr');
  room.players = [mkPlayer(0, '김철수', { tokens: 4 }), mkPlayer(1, '이영희', { tokens: 0 }), mkPlayer(2, '박민수'), mkPlayer(3, '최지우'), mkPlayer(4, '한지민')];
  room.phase = 'playing';
  room.startedAt = Date.now();
  I.settle(room, Date.now());
  ok(room.players[0].status === 'gameover', '토큰 4 (< SPIN_COST 5) → 게임 오버');
  ok(room.players[1].status === 'gameover', '토큰 0 → 게임 오버');
  ok(room.players[2].status === 'playing', '토큰 100 → 계속');
  ok(room.phase === 'playing', '생존자 3명 → 게임 계속');
}

console.log('■ resolveSpin / settle — 뺏기 min(20, target.tokens), 게임 오버, 우승');
{
  const room = I.freshRoom('unit1');
  room.players = [mkPlayer(0, '김철수'), mkPlayer(1, '이영희'), mkPlayer(2, '박민수'), mkPlayer(3, '최지우'), mkPlayer(4, '한지민')];
  room.phase = 'playing';
  room.startedAt = Date.now();
  // 김철수(0)가 10토큰만 남은 이영희(1)에게서 10만 뺏김 (스핀 비용 -5 후 95 기준)
  room.players[1].tokens = 10;
  room.players[0].tokens = 95;
  room.players[0].spin = { id: 'x', startedAt: Date.now(), step: 3, r1: '이', r2: '영', r3: null, stop2At: Date.now(), done: false, outcome: null, delta: null, targetSeat: null, targetName: null };
  I.resolveSpin(room, room.players[0], { char: '희', outcome: 'steal', targetSeat: 1 }, Date.now());
  ok(room.players[0].tokens === 105, '스피너 +10 (min(20, target.tokens))', room.players[0].tokens);
  ok(room.players[1].tokens === 0 && room.players[1].status === 'gameover', '대상은 0토큰 → 게임 오버', room.players[1]);
  ok(room.phase === 'playing', '생존자 4명 → 게임 계속');
  ok(room.log.some((e) => e.type === 'gameover' && e.seat === 1), '게임 오버 로그 기록');

  // 나머지 3명이 0토큰이 되어 한지민(4)만 남으면 우승
  // (실제 흐름: SPIN 시점에 -5가 이미 빠져 있으므로 0토큰 상태에서 결과가 확정됨)
  for (const seat of [0, 2, 3]) {
    const p = room.players[seat];
    p.tokens = 0; p.spin = { id: 'y' + seat, startedAt: Date.now(), step: 3, r1: '김', r2: '철', r3: null, stop2At: Date.now(), done: false, outcome: null, delta: null, targetSeat: null, targetName: null };
    I.resolveSpin(room, p, { char: '💎', outcome: 'miss', targetSeat: null }, Date.now());
  }
  ok(room.phase === 'ended', '생존자 1명 → 게임 종료', room.phase);
  ok(room.winner === '한지민' && room.players[4].status === 'winner', '마지막 생존자 우승', { winner: room.winner });
  ok(room.players[0].status === 'gameover', '0토큰 스피너는 게임 오버');
}

console.log('\n결과: PASS ' + pass + ' / FAIL ' + fail);
process.exit(fail ? 1 : 0);
