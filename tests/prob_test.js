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
  return Object.assign({ seat, name, isBot: false, ready: true, tokens: 500000, status: 'playing', spin: null }, extra || {});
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

console.log('■ 규칙 상수 — 원화 경제 v3: 시작 500,000 · SPIN 5,000 · 잭팟 2,000,000 · 뺏기 200,000 · WIN 10,000,000');
ok(I.START_TOKENS === 500000, 'START_TOKENS = 500000 (50만원)');
ok(I.SPIN_COST === 5000, 'SPIN_COST = 5000 (5,000원)');
ok(I.STEAL_AMOUNT === 200000, 'STEAL_AMOUNT = 200000 (20만원)');
ok(I.JACKPOT_AMOUNT === 2000000, 'JACKPOT_AMOUNT = 2000000 (200만원)');
ok(I.WIN_TOKENS === 10000000, 'WIN_TOKENS = 10000000 (1,000만원)');
ok(I.ROOM_VERSION === 3, 'ROOM_VERSION = 3 (v2 이하 방 초기화)');
ok(I.MIN_PLAYERS === 2, 'MIN_PLAYERS = 2 (2명부터 시작)');
ok(I.P_OWN_JACKPOT === 0.10, 'P_OWN_JACKPOT = 0.10');
ok(I.P_OWN_OTHER === 0.25, 'P_OWN_OTHER = 0.25 유지');
ok(I.P_OTHER_STEAL === 0.50, 'P_OTHER_STEAL = 0.50');
ok(I.won(500000) === '500,000원' && I.won(-5000) === '-5,000원' && I.won(10000000) === '10,000,000원', '금액 표기 won() — 500,000원 · -5,000원 · 10,000,000원');

console.log('■ 2~5명 시작 환경 — MIN_PLAYERS · canAutoStart · 2명 풀 확률/정산');
ok(I.MIN_PLAYERS === 2 && I.MAX_PLAYERS === 5, 'MIN_PLAYERS = 2 · MAX_PLAYERS = 5 (2~5명 시작)');
{
  const mk = (names, ready, phase) => ({ phase: phase || 'lobby', players: names.map((n, i) => mkPlayer(i, n, { ready: ready == null ? true : ready[i] })) });
  ok(I.canAutoStart(mk(['김철수'])) === false, '1명 READY → 자동 시작 안 함');
  ok(I.canAutoStart(mk(['김철수', '이영희'])) === true, '2명 모두 READY → 자동 시작');
  ok(I.canAutoStart(mk(['김철수', '이영희'], [true, false])) === false, '2명 중 1명만 READY → 아직 시작 안 함');
  ok(I.canAutoStart(mk(['김철수', '이영희', '박민수', '최지우', '한지민'])) === true, '5명 모두 READY → 자동 시작');
  ok(I.canAutoStart(mk(['김철수', '이영희'], [true, true], 'playing')) === false, '이미 playing 인 방은 자동 시작 대상 아님');
}

console.log('■ 2명 플레이 — pickReel1/2/3 · settle (2명 풀에서 정상 동작)');
{
  const players = [mkPlayer(0, '김철수'), mkPlayer(1, '이영희')];
  const cnt = {};
  for (let i = 0; i < 50000; i++) { const c = I.pickReel1(players); cnt[c] = (cnt[c] || 0) + 1; }
  ok(Object.keys(cnt).sort().join('') === '김이'.split('').sort().join(''), '2명 pickReel1: 두 사람 첫 글자만 나옴', cnt);
  near(cnt['김'] / 50000, 0.5, 0.02, '2명 pickReel1: 김 ≈ 50%');
  let pair = 0;
  for (let i = 0; i < 50000; i++) {
    const r1 = I.pickReel1(players);
    const r2 = I.pickReel2(players, r1);
    if (players.some((p) => p.name[0] === r1 && p.name[1] === r2)) pair++;
  }
  near(pair / 50000, 0.70, 0.01, '2명 pickReel2: 짝 완성 0.4 + 균등 0.6×0.5 = 0.70 이론값 일치');
  let jp = 0, miss = 0, bad = 0;
  for (let i = 0; i < 60000; i++) {
    const r = I.pickReel3(players, players[0], '김', '철');
    if (r.outcome === 'jackpot') { jp++; if (r.char !== '수') bad++; }
    else if (r.outcome === 'miss') miss++; else bad++;
  }
  near(jp / 60000, 0.10, 0.006, '2명 pickReel3: 내 앞 2글자 일치 → 잭팟 ≈ 10%');
  near(miss / 60000, 0.90, 0.006, '2명 pickReel3: 나머지 ≈ 90% 미스');
  ok(bad === 0, '2명 pickReel3: 결과 일관성', bad);
  let st = 0;
  for (let i = 0; i < 60000; i++) { const r = I.pickReel3(players, players[0], '이', '영'); if (r.outcome === 'steal' && r.targetSeat === 1) st++; }
  near(st / 60000, 0.50, 0.008, '2명 pickReel3: 남의 앞 2글자 일치 → 뺏기 ≈ 50%');

  const room = I.freshRoom('unit_two');
  room.players = [mkPlayer(0, '김철수', { tokens: 0 }), mkPlayer(1, '이영희', { tokens: 500000 })];
  room.phase = 'playing';
  room.players[0].spin = { id: 't', startedAt: Date.now(), step: 3, r1: '김', r2: '철', r3: null, stop2At: Date.now(), done: false, outcome: null, delta: null, targetSeat: null, targetName: null };
  I.resolveSpin(room, room.players[0], { char: '💎', outcome: 'miss', targetSeat: null }, Date.now());
  ok(room.players[0].status === 'gameover' && room.players[0].tokens === 0, '2명 게임: 0원 → 게임 오버');
  ok(room.phase === 'ended' && room.winner === '이영희' && room.players[1].status === 'winner' && room.voucher === null, '2명 게임: 마지막 생존자 우승 (교환권 없음)');

  const room2 = I.freshRoom('unit_two2');
  room2.players = [mkPlayer(0, '김철수', { tokens: 8000000 }), mkPlayer(1, '이영희')];
  room2.phase = 'playing';
  room2.players[0].spin = { id: 't2', startedAt: Date.now(), step: 3, r1: '김', r2: '철', r3: null, stop2At: Date.now(), done: false, outcome: null, delta: null, targetSeat: null, targetName: null };
  I.resolveSpin(room2, room2.players[0], { char: '수', outcome: 'jackpot', targetSeat: 0 }, Date.now());
  ok(room2.phase === 'ended' && room2.winner === '김철수' && room2.voucher && /^EUNJIN-/.test(room2.voucher.code), '2명 게임: 10,000,000원 달성 즉시 우승 + 우승 교환권');
}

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

console.log('■ settle — 10,000,000원 달성 즉시 우승 + 우승 교환권 (경계 9,999,999 vs 10,000,000)');
{
  const mkSpin = (id) => ({ id, startedAt: Date.now(), step: 3, r1: '김', r2: '철', r3: null, stop2At: Date.now(), done: false, outcome: null, delta: null, targetSeat: null, targetName: null });
  const room = I.freshRoom('unit_goal');
  room.players = [mkPlayer(0, '김철수'), mkPlayer(1, '이영희'), mkPlayer(2, '박민수'), mkPlayer(3, '최지우'), mkPlayer(4, '한지민')];
  room.phase = 'playing';
  room.startedAt = Date.now();
  // 9,999,999원은 아직 우승 아님 (잭팟 +2,000,000 → 7,999,999 + 2,000,000 = 9,999,999)
  room.players[0].tokens = 7999999;
  room.players[0].spin = mkSpin('g0');
  const now0 = Date.now();
  I.resolveSpin(room, room.players[0], { char: '수', outcome: 'jackpot', targetSeat: 0 }, now0);
  ok(room.players[0].tokens === 9999999, '잭팟 후 9,999,999원 (경계 바로 아래)', room.players[0].tokens);
  ok(room.phase === 'playing' && room.winner === null && room.voucher === null, '9,999,999원은 아직 게임 계속 · 교환권 없음');
  // 다음 스핀에서 잭팟 → 8,000,000 + 2,000,000 = 10,000,000 도달 → 즉시 우승 종료 + 교환권 발급
  room.players[0].tokens = 8000000;
  room.players[0].spin = mkSpin('g1');
  const now1 = now0 + 12345;
  I.resolveSpin(room, room.players[0], { char: '수', outcome: 'jackpot', targetSeat: 0 }, now1);
  ok(room.players[0].tokens === 10000000, '정확히 10,000,000원 도달');
  ok(room.phase === 'ended' && room.endedAt === now1, '10,000,000원 도달 즉시 phase=ended · endedAt 기록');
  ok(room.winner === '김철수' && room.winnerSeat === 0 && room.winnerIsBot === false, '우승자 김철수 · winnerSeat 0 · winnerIsBot=false');
  ok(room.players[0].status === 'winner', '우승자 status=winner');
  ok(room.log[0].type === 'winner' && room.log[0].text === '🏆 김철수 10,000,000원 달성! 최종 우승!', '10,000,000원 달성 우승 로그 문구', room.log[0].text);
  ok(room.players.filter((p) => p.status === 'playing').length === 4, '나머지 4명은 생존 상태 그대로(게임만 종료)');
  const v = room.voucher;
  ok(!!v && /^EUNJIN-[0-9A-F]{4}-[0-9A-F]{4}$/.test(v.code), '우승 교환권 발급 — EUNJIN-XXXX-XXXX', v && v.code);
  ok(v && v.title === '🎡 은진랜드 우승 교환권' && v.winner === '김철수' && v.winnerSeat === 0, '교환권 제목·우승자');
  ok(v && v.finalBalance === 10000000 && v.roomCode === 'unit_goal' && v.gameNo === 0, '교환권 최종 잔액 10,000,000원 · 방 코드');
  ok(v && v.issuedAt === now1 && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \(KST\)$/.test(v.issuedAtKst), '교환권 발급 시각 (KST)', v && v.issuedAtKst);
  ok(room.log[0].voucherCode === v.code, '우승 로그에 교환권 번호 기록');
  // 같은 입력이면 같은 교환권 번호(결정적), 다른 시각·방이면 다른 번호(고유)
  const vSame = I.makeVoucher(room, room.players[0], now1);
  const vOther = I.makeVoucher(room, room.players[0], now1 + 1);
  ok(vSame.code === v.code && vOther.code !== v.code, '교환권 번호 결정적·고유');
  // 이미 종료된 방에서는 settle 이 아무 것도 바꾸지 않음
  const before = JSON.stringify(room);
  I.settle(room, Date.now() + 1000);
  ok(JSON.stringify(room) === before, 'ended 이후 settle 은 no-op');
}
console.log('■ settle — 봇이 10,000,000원 달성해도 즉시 우승 (winnerIsBot · 교환권 발급)');
{
  const room = I.freshRoom('unit_goal_bot');
  room.players = [mkPlayer(0, '유재석'), mkPlayer(1, '김철수', { isBot: true }), mkPlayer(2, '이영희', { isBot: true }), mkPlayer(3, '박민수', { isBot: true }), mkPlayer(4, '최지우', { isBot: true })];
  room.phase = 'playing';
  room.startedAt = Date.now();
  room.players[1].tokens = 10000000;
  I.settle(room, Date.now());
  ok(room.phase === 'ended' && room.winner === '김철수' && room.winnerSeat === 1 && room.winnerIsBot === true, '봇 김철수 10,000,000원 달성 → winnerIsBot=true 우승');
  ok(room.log[0].type === 'winner' && room.log[0].text === '🏆 김철수 10,000,000원 달성! 최종 우승!', '봇 10,000,000원 우승 로그');
  ok(room.players[1].status === 'winner', '봇 status=winner');
  ok(room.voucher && room.voucher.winnerIsBot === true && room.voucher.winner === '김철수', '봇 우승 교환권 발급 (winnerIsBot=true)');
}
console.log('■ settle — SPIN_COST 5,000원 미만이면 게임 오버 (잔액 0·4,999원) / 5,000원은 생존');
{
  const room = I.freshRoom('unit_ovr');
  room.players = [mkPlayer(0, '김철수', { tokens: 4999 }), mkPlayer(1, '이영희', { tokens: 0 }), mkPlayer(2, '박민수'), mkPlayer(3, '최지우', { tokens: 5000 }), mkPlayer(4, '한지민')];
  room.phase = 'playing';
  room.startedAt = Date.now();
  I.settle(room, Date.now());
  ok(room.players[0].status === 'gameover', '잔액 4,999원 (< SPIN_COST 5,000원) → 게임 오버');
  ok(room.players[1].status === 'gameover', '잔액 0원 → 게임 오버');
  ok(room.players[2].status === 'playing', '잔액 500,000원 → 계속');
  ok(room.players[3].status === 'playing', '잔액 5,000원 (= SPIN_COST) → 아직 계속');
  ok(room.phase === 'playing', '생존자 3명 → 게임 계속');
}

console.log('■ resolveSpin / settle — 뺏기 200,000원(대상 잔액까지 min), 게임 오버, 우승(교환권 없음)');
{
  const room = I.freshRoom('unit1');
  room.players = [mkPlayer(0, '김철수'), mkPlayer(1, '이영희'), mkPlayer(2, '박민수'), mkPlayer(3, '최지우'), mkPlayer(4, '한지민')];
  room.phase = 'playing';
  room.startedAt = Date.now();
  // 대상 잔액 500,000원 → 200,000원 뺏기 (스피너는 SPIN -5,000 후 495,000 기준)
  room.players[1].tokens = 500000;
  room.players[0].tokens = 495000;
  room.players[0].spin = { id: 'x', startedAt: Date.now(), step: 3, r1: '이', r2: '영', r3: null, stop2At: Date.now(), done: false, outcome: null, delta: null, targetSeat: null, targetName: null };
  I.resolveSpin(room, room.players[0], { char: '희', outcome: 'steal', targetSeat: 1 }, Date.now());
  ok(room.players[0].tokens === 695000, '스피너 +200,000원 (495,000→695,000)', room.players[0].tokens);
  ok(room.players[1].tokens === 300000 && room.players[1].status === 'playing', '대상 500,000→300,000원 생존', room.players[1]);
  ok(room.phase === 'playing', '생존자 5명 → 게임 계속');
  ok(room.log.some((e) => e.type === 'steal' && e.amount === 200000 && e.text.includes('200,000원 뺏기!')), 'steal 로그: 200,000원 뺏기');

  // 대상 잔액이 150,000원뿐이면 남은 만큼만(150,000원) 뺏고 대상은 게임 오버
  room.players[1].tokens = 150000;
  room.players[0].spin = { id: 'x2', startedAt: Date.now(), step: 3, r1: '이', r2: '영', r3: null, stop2At: Date.now(), done: false, outcome: null, delta: null, targetSeat: null, targetName: null };
  I.resolveSpin(room, room.players[0], { char: '희', outcome: 'steal', targetSeat: 1 }, Date.now());
  ok(room.players[0].tokens === 845000, '스피너 +150,000원 (min(200,000, 대상 잔액))', room.players[0].tokens);
  ok(room.players[1].tokens === 0 && room.players[1].status === 'gameover', '대상은 0원 → 게임 오버', room.players[1]);
  ok(room.phase === 'playing', '생존자 4명 → 게임 계속');
  ok(room.log.some((e) => e.type === 'gameover' && e.seat === 1), '게임 오버 로그 기록');

  // 나머지 3명이 0원이 되어 한지민(4)만 남으면 우승 (마지막 생존자 우승 → 교환권 없음)
  for (const seat of [0, 2, 3]) {
    const p = room.players[seat];
    p.tokens = 0; p.spin = { id: 'y' + seat, startedAt: Date.now(), step: 3, r1: '김', r2: '철', r3: null, stop2At: Date.now(), done: false, outcome: null, delta: null, targetSeat: null, targetName: null };
    I.resolveSpin(room, p, { char: '💎', outcome: 'miss', targetSeat: null }, Date.now());
  }
  ok(room.phase === 'ended', '생존자 1명 → 게임 종료', room.phase);
  ok(room.winner === '한지민' && room.players[4].status === 'winner', '마지막 생존자 우승', { winner: room.winner });
  ok(room.players[0].status === 'gameover', '0원 스피너는 게임 오버');
  ok(room.voucher === null, '10,000,000원 달성 없이 마지막 생존자 우승 → 교환권 없음');
  ok(room.log[0].type === 'winner' && room.log[0].text === '🏆 한지민 최종 우승! 500,000원', '마지막 생존자 우승 로그 문구', room.log[0].text);
}

console.log('\n결과: PASS ' + pass + ' / FAIL ' + fail);
process.exit(fail ? 1 : 0);
