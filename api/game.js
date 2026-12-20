'use strict';
/**
 * 🎡 은진랜드 — 게임 서버 (Vercel Serverless Function)
 * 2~5인 실시간 3글자 이름 슬롯 아케이드 · 원(KRW) 경제 · 1,000만원 달성 시 우승 교환권 발급
 * - 2명 이상 모이면 모두 READY 로 자동 시작되거나, 누구나 'start' 로 바로 시작할 수 있습니다.
 * - 게임 중(phase='playing')에도 빈자리가 있으면 초대 링크로 합류(시드머니 500,000원 · 즉시 플레이)할 수 있습니다.
 *
 * 저장소: Upstash Redis(REST) — UPSTASH_REDIS_REST_URL/TOKEN 또는 Vercel KV의 KV_REST_API_URL/TOKEN.
 *         환경변수가 없으면 프로세스 내 메모리(Map)로 동작합니다(로컬 개발·테스트용, storageMode: 'memory').
 * 동시성: 방 문서 전체를 하나의 JSON으로 저장하고 Lua CAS(값이 그대로일 때만 교체)로 낙관적 잠금 후 재시도.
 * 클라이언트는 STOP 시점과(1·2번 릴) 그 순간 중앙에 보이던 글자를 보내고, 이 서버가 그 글자의 유효성을
 * 검증해 고정합니다. 누락·무효면 서버 랜덤 폴백. 3번 릴과 모든 잭팟/뺏기 판정은 100% 서버가 결정합니다.
 */

const crypto = require('crypto');

/* ------------------------------------------------------------------ 규칙 상수 */
const ROOM_VERSION = 3;        // 은진랜드(원화 경제 v3 — 시작 50만원·잭팟 200만원) 방 문서 스키마 버전 — v2 이하 방은 새 방으로 초기화
const MAX_PLAYERS = 5;
const MIN_PLAYERS = 2;           // 2명만 모여도 게임 시작 가능(2~5명)
const START_TOKENS = 500000;     // 시작 50만원 (내부 필드명 tokens 유지 — 표시는 원)
const SPIN_COST = 5000;          // SPIN 1회 5,000원
const STEAL_AMOUNT = 200000;     // 남의 이름 완성 시 뺏는 금액 20만원 (대상 잔액까지)
const JACKPOT_AMOUNT = 2000000;  // 본인 이름 완성 시 잭팟 200만원
const WIN_TOKENS = 10000000;     // 1,000만원 달성 즉시 최종 우승(게임 종료) + 우승 교환권 발급
const ROOM_TTL_SEC = 60 * 60 * 24;   // 방 문서 보관 24시간
const LOG_MAX = 80;                  // 활동 피드 보관 개수
const SPIN_TIMEOUT_MS = 40000;       // STOP을 누르지 않으면 서버가 자동 진행
const STOP3_MIN_WAIT_MS = 300;       // 2번 STOP 이후 3번 슬롯 최소 대기(약 0.3초) — 클라이언트 STOP3_DELAY_MS 와 일치
const AUTO_STOP3_MS = 2500;          // 클라이언트가 끊겨도 서버가 3번 슬롯 자동 정지

const MISS_SYMBOLS = ['🐯', '💎', '🍒', '🔔', '⭐', '🍀'];
const BOT_POOL = ['김철수', '이영희', '박민수', '최지우', '정다은', '한지민', '오세훈', '윤서연'];

/* 금액 표기 헬퍼 — 내부 tokens 는 원 단위 정수 */
function fmt(n) { return Number(n || 0).toLocaleString('ko-KR'); }
function won(n) { return fmt(n) + '원'; }
function kstString(ms) {
  const d = new Date(Number(ms) + 9 * 60 * 60 * 1000);
  return d.toISOString().slice(0, 10) + ' ' + d.toISOString().slice(11, 19) + ' (KST)';
}

/* 확률 설계(서버 결정) */
const P_PAIR_COMPLETE = 0.40;    // 2번 슬롯: 1번 슬롯과 짝이 되는 글자를 우선 선택할 확률(연출 비중)
const P_OWN_JACKPOT = 0.10;      // 내 이름 1·2글자 일치 → 3번 슬롯 = 내 3번째 글자 (잭팟 +2,000,000)
const P_OWN_OTHER = 0.25;        // 내 이름 1·2글자 일치 → 3번 슬롯 = 같은 1·2글자를 쓰는 다른 사람의 3번째 글자 (뺏기)
const P_OTHER_STEAL = 0.50;      // 남의 이름 1·2글자 일치 → 3번 슬롯 = 그 사람의 3번째 글자 (뺏기)
const P_RANDOM_CHAR_MISS = 0.50; // 1·2글자 무일치 → 3번 슬롯이 아무 3번째 글자일 확률(나머지는 미스 심볼)

/* ------------------------------------------------------------------ 오류·응답 */
class ApiError extends Error {
  constructor(status, code, message, extra) {
    super(message || code);
    this.status = status;
    this.code = code;
    this.extra = extra || null;
  }
}

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(JSON.stringify(body));
}

function sendError(res, e) {
  if (e instanceof ApiError) {
    return send(res, e.status, Object.assign({ ok: false, error: e.code, message: e.message }, e.extra || {}));
  }
  return send(res, 500, { ok: false, error: 'server_error', message: '서버 오류가 발생했습니다.' });
}

function readBody(req) {
  let b = req.body;
  if (b == null || b === '') return {};
  if (typeof b === 'string') {
    try { b = JSON.parse(b); } catch (e) { return {}; }
  } else if (typeof Buffer !== 'undefined' && Buffer.isBuffer(b)) {
    try { b = JSON.parse(b.toString('utf8')); } catch (e) { return {}; }
  } else if (typeof b === 'object' && b.type === 'Buffer' && Array.isArray(b.data)) {
    try { b = JSON.parse(Buffer.from(b.data).toString('utf8')); } catch (e) { return {}; }
  }
  return (b && typeof b === 'object') ? b : {};
}

/* ------------------------------------------------------------------ 저장소 (Upstash Redis REST / 메모리) */
const KEY_PREFIX = 'ts:room:';
const NEW_SENTINEL = '__TIGER_SLOT_NEW__';

/* 값이 그대로일 때만 교체하는 CAS — 동시에 두 명이 STOP을 눌러도 업데이트가 유실되지 않습니다. */
const CAS_LUA = [
  "local cur = redis.call('GET', KEYS[1])",
  "if ARGV[1] == '__TIGER_SLOT_NEW__' then",
  "  if cur then return 0 end",
  "else",
  "  if cur ~= ARGV[1] then return 0 end",
  "end",
  "redis.call('SET', KEYS[1], ARGV[2], 'EX', tonumber(ARGV[3]))",
  "return 1",
].join('\n');

function redisConfig() {
  const url = process.env.UPSTASH_REDIS_REST_URL ||
    process.env.KV_REST_API_URL ||
    process.env.UPSTASH_REDIS_REST_KV_REST_API_URL || '';
  const token = process.env.UPSTASH_REDIS_REST_TOKEN ||
    process.env.KV_REST_API_TOKEN ||
    process.env.UPSTASH_REDIS_REST_KV_REST_API_TOKEN || '';
  return { url: String(url).trim().replace(/\/+$/, ''), token: String(token).trim() };
}

function hasRedis() {
  const c = redisConfig();
  return Boolean(c.url && c.token);
}

function storageMode() {
  return hasRedis() ? 'redis' : 'memory';
}

async function redisCmd(...command) {
  const { url, token } = redisConfig();
  if (!url || !token) throw new ApiError(503, 'redis_not_configured', '저장소가 설정되지 않았습니다.');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(command),
      cache: 'no-store',
      signal: ctrl.signal,
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch (e) { json = null; }
    if (!res.ok || (json && json.error)) {
      throw new ApiError(502, 'storage_error', '저장소 요청에 실패했습니다.');
    }
    return json ? json.result : null;
  } catch (e) {
    if (e instanceof ApiError) throw e;
    throw new ApiError(502, 'storage_error', '저장소 연결에 실패했습니다.');
  } finally {
    clearTimeout(timer);
  }
}

function memStore() {
  if (!globalThis.__tigerSlotMem) globalThis.__tigerSlotMem = new Map();
  return globalThis.__tigerSlotMem;
}

async function readRaw(code) {
  if (hasRedis()) return await redisCmd('GET', KEY_PREFIX + code);
  const v = memStore().get(code);
  return v === undefined ? null : v;
}

async function writeRaw(code, nextRaw, prevRaw, existed) {
  if (hasRedis()) {
    const ok = await redisCmd('EVAL', CAS_LUA, '1', KEY_PREFIX + code, existed ? prevRaw : NEW_SENTINEL, nextRaw, String(ROOM_TTL_SEC));
    return Number(ok) === 1;
  }
  const m = memStore();
  const cur = m.get(code);
  if (existed ? cur !== prevRaw : cur !== undefined) return false;
  if (m.size > 400 && !m.has(code)) m.delete(m.keys().next().value);
  m.set(code, nextRaw);
  return true;
}

function freshRoom(code) {
  const now = Date.now();
  return {
    v: ROOM_VERSION,
    code,
    phase: 'lobby',           // lobby → playing → ended
    rev: 0,
    createdAt: now,
    updatedAt: now,
    startedAt: 0,
    endedAt: 0,
    gameNo: 0,
    winner: null,
    winnerSeat: null,
    winnerIsBot: false,
    voucher: null,            // 1,000만원 달성 우승 시 발급되는 🎡 은진랜드 우승 교환권
    players: [],
    log: [],
    logSeq: 0,
  };
}

/** 1,000만원 달성 우승자에게 발급하는 결정적·고유 우승 교환권 (EUNJIN-XXXX-XXXX) */
function makeVoucher(room, winner, now) {
  const seed = [room.code, room.gameNo || 0, winner.seat, winner.name, room.startedAt || 0, now].join('|');
  const h = crypto.createHash('sha256').update(seed).digest('hex').toUpperCase();
  const code = 'EUNJIN-' + h.slice(0, 4) + '-' + h.slice(4, 8);
  return {
    code,
    title: '🎡 은진랜드 우승 교환권',
    prize: '1,000만원 달성 우승',
    winner: winner.name,
    winnerSeat: winner.seat,
    winnerIsBot: !!winner.isBot,
    finalBalance: winner.tokens,
    roomCode: room.code,
    gameNo: room.gameNo || 0,
    issuedAt: now,
    issuedAtKst: kstString(now),
  };
}

/**
 * 방 문서를 읽어 mutate(room, ctx)를 적용하고, 바뀌었으면 CAS로 저장합니다.
 * 충돌(다른 요청이 먼저 저장)하면 최신 문서로 다시 시도합니다.
 */
async function withRoom(code, mutate) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const raw = await readRaw(code);
    const existed = raw !== null;
    let room;
    try { room = existed ? JSON.parse(raw) : freshRoom(code); } catch (e) { room = freshRoom(code); }
    // 구버전 방 문서(v2 = 10만원 시작·잭팟 100만원, v1 이하 = 타이거 슬롯 100🐯)는 새 밸런스와 맞지 않으므로 깨끗하게 새 방으로 초기화합니다.
    let migrated = false;
    if (existed && (!room || room.v !== ROOM_VERSION)) {
      room = freshRoom(code);
      addLog(room, 'reset', '🎡 은진랜드 개편으로 방이 새로 초기화됐어요 — 다시 입장해 주세요!', {});
      migrated = true;
    }
    const ctx = { result: null };
    const changed = (mutate(room, ctx) === true) || migrated;
    if (!changed && existed) return { room, ctx, wrote: false };
    if (!changed && !existed) return { room, ctx, wrote: false };
    room.rev = (room.rev || 0) + 1;
    room.updatedAt = Date.now();
    const nextRaw = JSON.stringify(room);
    const ok = await writeRaw(code, nextRaw, raw, existed);
    if (ok) return { room, ctx, wrote: true };
    await new Promise((r) => setTimeout(r, 12 + Math.random() * 28));
  }
  throw new ApiError(503, 'busy', '요청이 몰리고 있습니다. 잠시 후 다시 시도해 주세요.');
}

/* ------------------------------------------------------------------ 입력 정규화 */
function sanitizeRoom(v) {
  const s = String(v == null ? '' : v).toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 16);
  return s || 'main';
}

function cleanClientId(v) {
  return String(v == null ? '' : v).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48);
}

function normalizeName(v) {
  const raw = typeof v === 'string' ? v.normalize('NFC').trim() : '';
  const chars = Array.from(raw);
  if (chars.length !== 3 || /\s/.test(raw) || /[\u0000-\u001F\u007F<>\\"`]/.test(raw)) {
    throw new ApiError(400, 'invalid_name', '이름은 공백·특수문자 없이 정확히 3글자여야 합니다.');
  }
  return raw;
}

/* ------------------------------------------------------------------ 게임 로직 도우미 */
function charsOf(p) { return Array.from(p.name); }
function pick(arr) { return arr[Math.floor(Math.random() * arr.length)]; }
function rand4() { return crypto.randomBytes(4).toString('hex'); }

/**
 * 클라이언트가 STOP을 누른 순간 중앙에 있던 글자(1글자)를 정규화합니다.
 * 문자열이 아니거나 정확히 한 글자가 아니면 빈 문자열(무효)을 돌려줍니다.
 */
function singleChar(v) {
  if (typeof v !== 'string') return '';
  const chars = Array.from(v.normalize('NFC').trim());
  return chars.length === 1 ? chars[0] : '';
}

/**
 * 타이밍 선택 검증: charIndex(0=1번 글자, 1=2번 글자) 위치에 해당하는
 * 살아 있는 플레이어의 글자 중 하나면 그 글자를, 아니면 null(→ 서버 랜덤 폴백)을 돌려줍니다.
 */
function pickTimedChar(players, charIndex, rawChar) {
  const c = singleChar(rawChar);
  if (!c) return null;
  for (const p of players) {
    if (charsOf(p)[charIndex] === c) return c;
  }
  return null;
}

function activePlayers(room) {
  return room.players.filter((p) => p.status === 'playing');
}

function findFreeSeat(room) {
  for (let s = 0; s < MAX_PLAYERS; s++) {
    if (!room.players.some((p) => p.seat === s)) return s;
  }
  return room.players.length;
}

function addLog(room, type, text, extra) {
  room.logSeq = (room.logSeq || 0) + 1;
  const entry = Object.assign({ id: room.logSeq, t: Date.now(), type, text }, extra || {});
  room.log.unshift(entry);
  if (room.log.length > LOG_MAX) room.log.length = LOG_MAX;
  return entry;
}

/* ---------------- 슬롯 확률 (모두 서버 결정) ---------------- */

/** 1번 슬롯: 살아 있는 5명(또는 남은 인원)의 이름 첫 글자 중 균등 랜덤 */
function pickReel1(players) {
  return pick(players.map((p) => charsOf(p)[0]));
}

/**
 * 2번 슬롯: P_PAIR_COMPLETE 확률로 1번 슬롯과 짝이 되는(같은 사람의 2번째 글자) 글자를 먼저 고르고,
 * 그 외에는 이름 둘째 글자 중 균등 랜덤. (짝이 맞을 때의 3번 슬롯 확률은 아래 pickReel3에서 정확히 지킵니다.)
 */
function pickReel2(players, r1) {
  if (Math.random() < P_PAIR_COMPLETE) {
    const cands = players.filter((p) => charsOf(p)[0] === r1);
    if (cands.length) return charsOf(pick(cands))[1];
  }
  return pick(players.map((p) => charsOf(p)[1]));
}

/**
 * 3번 슬롯(멈출 수 없는 랜덤):
 *  - 1·2번이 내 이름 앞 2글자와 일치: 10% 내 3번째 글자(잭팟), 25% 같은 앞 2글자인 다른 사람 3번째 글자(뺏기), 나머지 미스
 *  - 1·2번이 다른 사람 이름 앞 2글자와 일치: 50% 그 사람 3번째 글자(뺏기), 50% 미스
 *  - 아무와도 일치하지 않음: 미스 심볼 또는 아무 3번째 글자(매치 없음)
 */
function pickReel3(players, spinner, r1, r2) {
  const matches = players.filter((p) => charsOf(p)[0] === r1 && charsOf(p)[1] === r2);
  const own = matches.find((p) => p.seat === spinner.seat);
  if (own) {
    const r = Math.random();
    if (r < P_OWN_JACKPOT) {
      return { char: charsOf(own)[2], outcome: 'jackpot', targetSeat: spinner.seat };
    }
    const others = matches.filter((p) => p.seat !== spinner.seat && p.status === 'playing' && p.tokens > 0);
    if (r < P_OWN_JACKPOT + P_OWN_OTHER && others.length) {
      const t = pick(others);
      return { char: charsOf(t)[2], outcome: 'steal', targetSeat: t.seat };
    }
    return { char: pick(MISS_SYMBOLS), outcome: 'miss', targetSeat: null };
  }
  const targets = matches.filter((p) => p.seat !== spinner.seat && p.status === 'playing' && p.tokens > 0);
  if (targets.length) {
    if (Math.random() < P_OTHER_STEAL) {
      const t = pick(targets);
      return { char: charsOf(t)[2], outcome: 'steal', targetSeat: t.seat };
    }
    return { char: pick(MISS_SYMBOLS), outcome: 'miss', targetSeat: null };
  }
  if (Math.random() < P_RANDOM_CHAR_MISS) {
    return { char: charsOf(pick(players))[2], outcome: 'miss', targetSeat: null };
  }
  return { char: pick(MISS_SYMBOLS), outcome: 'miss', targetSeat: null };
}

/* ---------------- 게임 진행 ---------------- */

function beginGame(room, now, ctx, opts) {
  room.phase = 'playing';
  room.startedAt = now;
  room.endedAt = 0;
  room.gameNo = (room.gameNo || 0) + 1;
  room.winner = null;
  room.winnerSeat = null;
  room.winnerIsBot = false;
  room.voucher = null;
  for (const p of room.players) {
    p.tokens = START_TOKENS;
    p.status = 'playing';
    p.ready = true;
    p.lastDelta = 0;
    p.lastDeltaAt = 0;
    p.spin = null;
  }
  const n = room.players.length;
  const text = (opts && opts.force)
    ? `🚀 ${(opts && opts.by) ? opts.by + ' 님이 ' : ''}바로 시작! ${n}명 게임 시작 — 각자 ${won(START_TOKENS)} 지급!`
    : `🎉 ${n}명 모두 READY! 게임 시작 — 각자 ${won(START_TOKENS)} 지급!`;
  addLog(room, 'start', text, {});
  if (ctx) ctx.result = Object.assign(ctx.result || {}, { started: true, gameNo: room.gameNo, playerCount: n });
}

/** 대기실에서 2명 이상이고 전원이 READY 면 자동 시작 */
function canAutoStart(room) {
  return room.phase === 'lobby' && room.players.length >= MIN_PLAYERS && room.players.length <= MAX_PLAYERS &&
    room.players.every((p) => !!p.ready);
}

/**
 * - 누군가 WIN_TOKENS(10,000,000원) 이상에 도달하면 즉시 그 플레이어가 우승하며 게임 종료 + 우승 교환권 발급
 * - 잔액이 SPIN_COST(5,000원) 미만(스핀 진행 중이 아닌) 플레이어는 게임 오버, 생존자가 1명이면 우승 종료
 */
function settle(room, now) {
  if (room.phase !== 'playing') return;
  // 10,000,000원 달성 즉시 우승 + 🎡 은진랜드 우승 교환권 발급 (사람·봇 모두 동일)
  const achievers = room.players
    .filter((p) => p.status === 'playing' && p.tokens >= WIN_TOKENS)
    .sort((a, b) => (b.tokens - a.tokens) || (a.seat - b.seat));
  if (achievers.length) {
    const w = achievers[0];
    w.status = 'winner';
    room.phase = 'ended';
    room.endedAt = now;
    room.winner = w.name;
    room.winnerSeat = w.seat;
    room.winnerIsBot = !!w.isBot;
    room.voucher = makeVoucher(room, w, now);
    addLog(room, 'winner', `🏆 ${w.name} ${won(WIN_TOKENS)} 달성! 최종 우승!`, { seat: w.seat, amount: w.tokens, voucherCode: room.voucher.code });
    return;
  }
  for (const p of room.players) {
    if (p.status === 'playing' && p.tokens < SPIN_COST && !(p.spin && !p.spin.done)) {
      p.status = 'gameover';
      addLog(room, 'gameover', `💀 ${p.name} 게임 오버! 잔액 ${won(p.tokens)}`, { seat: p.seat });
    }
  }
  const playing = room.players.filter((p) => p.status === 'playing');
  const humansPlaying = playing.filter((p) => !p.isBot);
  if (playing.length === 1) {
    const w = playing[0];
    w.status = 'winner';
    room.phase = 'ended';
    room.endedAt = now;
    room.winner = w.name;
    room.winnerSeat = w.seat;
    room.winnerIsBot = !!w.isBot;
    room.voucher = null;
    addLog(room, 'winner', `🏆 ${w.name} 최종 우승! ${won(w.tokens)}`, { seat: w.seat, amount: w.tokens });
  } else if (playing.length === 0) {
    room.phase = 'ended';
    room.endedAt = now;
    room.winner = null;
    room.winnerSeat = null;
    room.winnerIsBot = false;
    room.voucher = null;
    addLog(room, 'winner', '🏁 게임 종료 — 모두 게임 오버!', {});
  } else if (humansPlaying.length === 0) {
    // 남은 생존자가 봇뿐이면(1인 테스트에서 내가 게임 오버된 경우 등) 더 진행할 사람이 없으므로 게임을 끝냅니다.
    const top = playing.slice().sort((a, b) => b.tokens - a.tokens)[0];
    room.phase = 'ended';
    room.endedAt = now;
    room.winner = top.name;
    room.winnerSeat = top.seat;
    room.winnerIsBot = !!top.isBot;
    const voucherEarned = top.tokens >= WIN_TOKENS;
    room.voucher = voucherEarned ? makeVoucher(room, top, now) : null;
    addLog(room, 'winner', voucherEarned
      ? `🏆 ${top.name} ${won(WIN_TOKENS)} 달성! 최종 우승!`
      : `🏁 모든 플레이어 게임 오버 — 게임 종료! 1위 ${top.name} (${won(top.tokens)})`, { seat: top.seat, amount: top.tokens });
  }
}

function resolveSpin(room, player, r3, now) {
  const spin = player.spin;
  spin.r3 = r3.char;
  spin.outcome = r3.outcome;
  spin.done = true;
  spin.doneAt = now;
  spin.targetSeat = r3.targetSeat == null ? null : r3.targetSeat;
  spin.delta = 0;
  const trio = `${spin.r1}${spin.r2}${spin.r3}`;

  if (r3.outcome === 'jackpot') {
    const delta = JACKPOT_AMOUNT;
    player.tokens += delta;
    player.lastDelta = delta;
    player.lastDeltaAt = now;
    spin.delta = delta;
    spin.targetName = player.name;
    addLog(room, 'jackpot', `👑 ${player.name} 잭팟!! 「${trio}」 자기 이름 완성 +${won(delta)}`, { seat: player.seat, amount: delta });
  } else if (r3.outcome === 'steal') {
    const target = room.players.find((p) => p.seat === r3.targetSeat);
    const amount = target ? Math.min(STEAL_AMOUNT, Math.max(0, target.tokens)) : 0;
    if (target && amount > 0) {
      target.tokens -= amount;
      player.tokens += amount;
      player.lastDelta = amount;
      player.lastDeltaAt = now;
      target.lastDelta = -amount;
      target.lastDeltaAt = now;
      spin.delta = amount;
      spin.targetName = target.name;
      addLog(room, 'steal', `😈 ${player.name} → ${target.name} 「${trio}」 완성! ${won(amount)} 뺏기!`, { seat: player.seat, targetSeat: target.seat, amount });
    } else {
      spin.outcome = 'miss';
      addLog(room, 'miss', `💨 ${player.name} 「${trio}」 — 아쉽게 무득`, { seat: player.seat, amount: 0 });
    }
  } else {
    addLog(room, 'miss', `💨 ${player.name} 「${trio}」 — 아쉽게 무득`, { seat: player.seat, amount: 0 });
  }
  settle(room, now);
}

/** 어느 요청에서든 호출: STOP을 안 누른 채 방치된 스핀을 서버가 자동 진행/정지 */
function autoAdvance(room, now) {
  if (room.phase !== 'playing') return false;
  let changed = false;
  for (const p of room.players) {
    const s = p.spin;
    if (!s || s.done) continue;
    if (s.step === 1 && now - s.startedAt >= SPIN_TIMEOUT_MS) {
      const act = activePlayers(room);
      if (!act.length) continue;
      s.r1 = pickReel1(act);
      s.step = 2;
      changed = true;
      addLog(room, 'stop', `⏱️ ${p.name} 시간 초과 — 1번 슬롯 자동 정지 「${s.r1}」`, { seat: p.seat });
    }
    if (s.step === 2 && now - s.startedAt >= SPIN_TIMEOUT_MS) {
      const act = activePlayers(room);
      if (!act.length) continue;
      s.r2 = pickReel2(act, s.r1);
      s.step = 3;
      s.stop2At = now;
      changed = true;
      addLog(room, 'stop', `⏱️ ${p.name} 시간 초과 — 2번 슬롯 자동 정지 「${s.r2}」`, { seat: p.seat });
    }
    if (s.step === 3 && s.stop2At && now - s.stop2At >= AUTO_STOP3_MS) {
      const act = activePlayers(room);
      if (!act.length) continue;
      const r3 = pickReel3(act, p, s.r1, s.r2);
      resolveSpin(room, p, r3, now);
      changed = true;
    }
  }
  return changed;
}

/* ------------------------------------------------------------------ 액션 */
function requireMe(room, body) {
  const clientId = cleanClientId(body.clientId);
  if (!clientId) throw new ApiError(400, 'missing_client', '클라이언트 ID가 없습니다.');
  const me = room.players.find((p) => !p.isBot && p.clientId === clientId);
  if (!me) throw new ApiError(404, 'not_in_room', '이 방에 참여하고 있지 않습니다.');
  return me;
}

function actJoin(room, body, now, ctx) {
  const clientId = cleanClientId(body.clientId);
  if (!clientId) throw new ApiError(400, 'missing_client', '클라이언트 ID가 없습니다.');
  const name = normalizeName(body.name);
  const already = room.players.find((p) => !p.isBot && p.clientId === clientId);
  if (already) {
    ctx.result = { joined: true, rejoined: true, seat: already.seat };
    return false;
  }
  if (room.phase === 'ended') {
    throw new ApiError(409, 'game_ended', '이미 게임이 끝났습니다. 새 게임이 시작된 뒤 참여해 주세요.');
  }
  if (room.players.some((p) => p.name === name)) {
    throw new ApiError(409, 'name_taken', '이미 누군가 쓰고 있는 이름입니다. 다른 3글자 이름을 써 주세요.');
  }
  if (room.players.length >= MAX_PLAYERS) {
    throw new ApiError(409, 'room_full', '방이 가득 찼습니다 (5/5).');
  }
  const seat = findFreeSeat(room);
  if (room.phase === 'playing') {
    // 게임 중 초대 합류 — 시드머니 지급 · READY 상태로 즉시 플레이(다음 스핀·이름 풀에 바로 포함)
    room.players.push({
      seat, name, clientId, isBot: false, ready: true,
      tokens: START_TOKENS, status: 'playing',
      lastDelta: 0, lastDeltaAt: 0, spin: null, joinedAt: now,
    });
    addLog(room, 'join', `🎉 ${name} 님이 게임에 합류했어요!`, { seat, amount: START_TOKENS });
    ctx.result = { joined: true, seat, midGame: true, tokens: START_TOKENS };
    return true;
  }
  room.players.push({
    seat, name, clientId, isBot: false, ready: false,
    tokens: START_TOKENS, status: 'waiting',
    lastDelta: 0, lastDeltaAt: 0, spin: null, joinedAt: now,
  });
  addLog(room, 'join', `👋 ${name} 입장 (${room.players.length}/${MAX_PLAYERS})`, { seat });
  ctx.result = { joined: true, seat };
  return true;
}

function actReady(room, body, now, ctx) {
  const me = requireMe(room, body);
  if (room.phase !== 'lobby') throw new ApiError(409, 'not_in_lobby', '대기실에서만 READY할 수 있습니다.');
  const want = body.ready !== false;
  const before = !!me.ready;
  me.ready = want;
  if (before !== want) {
    const n = room.players.filter((p) => p.ready).length;
    addLog(room, 'ready', want ? `✅ ${me.name} READY! (${n}/${room.players.length})` : `⬜ ${me.name} 준비 취소`, { seat: me.seat });
  }
  if (canAutoStart(room)) {
    beginGame(room, now, ctx);
    return true;
  }
  return before !== want;
}

/** 🚀 바로 시작 — 대기실에 2명 이상 모이면 누구든(READY 하지 않았어도) 즉시 게임 시작 */
function actStart(room, body, now, ctx) {
  const me = requireMe(room, body);
  if (room.phase !== 'lobby') throw new ApiError(409, 'not_in_lobby', '대기실에서만 게임을 시작할 수 있습니다.');
  if (room.players.length < MIN_PLAYERS) {
    throw new ApiError(409, 'not_enough_players', `최소 ${MIN_PLAYERS}명이 모여야 시작할 수 있습니다. (현재 ${room.players.length}명)`);
  }
  for (const p of room.players) p.ready = true;
  beginGame(room, now, ctx, { force: true, by: me.name });
  return true;
}

function actFillBots(room, body, now, ctx) {
  requireMe(room, body);
  if (room.phase !== 'lobby') throw new ApiError(409, 'not_in_lobby', '대기실에서만 테스트 봇을 채울 수 있습니다.');
  const used = new Set(room.players.map((p) => p.name));
  let added = 0;
  for (const n of BOT_POOL) {
    if (room.players.length >= MAX_PLAYERS) break;
    if (used.has(n)) continue;
    used.add(n);
    room.players.push({
      seat: findFreeSeat(room), name: n, clientId: null, isBot: true, ready: true,
      tokens: START_TOKENS, status: 'waiting',
      lastDelta: 0, lastDeltaAt: 0, spin: null, joinedAt: now,
    });
    added++;
  }
  if (!added) {
    ctx.result = { added: 0, started: false };
    return false;
  }
  addLog(room, 'bots', `🧪 테스트용 봇 ${added}명 추가 — 자동 READY (${room.players.length}/${MAX_PLAYERS})`, {});
  ctx.result = { added, started: false };
  if (canAutoStart(room)) {
    beginGame(room, now, ctx);
  }
  return true;
}

function actSpin(room, body, now, ctx) {
  const me = requireMe(room, body);
  if (room.phase !== 'playing') throw new ApiError(409, 'not_playing', '지금은 게임 중이 아닙니다.');
  if (me.status === 'gameover') throw new ApiError(409, 'game_over', '게임 오버된 플레이어입니다.');
  if (me.status !== 'playing') throw new ApiError(409, 'not_playing', '지금은 스핀할 수 없습니다.');
  if (me.spin && !me.spin.done) throw new ApiError(409, 'spin_in_progress', '이미 슬롯이 돌고 있습니다.');
  if (me.tokens < SPIN_COST) {
    throw new ApiError(409, 'not_enough_tokens', `잔액이 부족합니다 (${won(SPIN_COST)} 필요).`);
  }
  me.tokens -= SPIN_COST;
  me.lastDelta = -SPIN_COST;
  me.lastDeltaAt = now;
  me.spin = {
    id: rand4(), startedAt: now, step: 1,
    r1: null, r2: null, r3: null, stop2At: null,
    done: false, outcome: null, delta: null, targetSeat: null, targetName: null,
  };
  addLog(room, 'spin', `🎰 ${me.name} SPIN! (-${won(SPIN_COST)})`, { seat: me.seat, amount: -SPIN_COST });
  ctx.result = { spin: me.spin };
  return true;
}

function actStop(room, body, now, ctx, action) {
  const me = requireMe(room, body);
  if (room.phase !== 'playing') throw new ApiError(409, 'not_playing', '지금은 게임 중이 아닙니다.');
  const spin = me.spin;
  if (!spin || spin.done) throw new ApiError(409, 'no_active_spin', '돌고 있는 슬롯이 없습니다.');
  const reel = action === 'stop1' ? 1 : action === 'stop2' ? 2 : action === 'stop3' ? 3 : Number(body.reel);
  const act = activePlayers(room);

  if (reel === 1) {
    if (spin.step !== 1) throw new ApiError(409, 'wrong_step', '지금은 1번 슬롯을 멈출 수 없습니다.');
    if (!act.length) throw new ApiError(409, 'not_playing', '참여 중인 플레이어가 없습니다.');
    // 타이밍 선택: 클라이언트가 중앙에 보이던 글자를 보내면 그 글자로 고정합니다.
    // 누락·무효(타임아웃 자동 진행 등)면 기존처럼 첫 글자 중 랜덤 폴백.
    const timed1 = pickTimedChar(act, 0, body.char);
    spin.r1 = timed1 !== null ? timed1 : pickReel1(act);
    spin.step = 2;
    addLog(room, 'stop', `🛑 ${me.name} 1번 STOP → 「${spin.r1}」`, { seat: me.seat });
    ctx.result = { reel: 1, char: spin.r1, chosen: timed1 !== null, step: spin.step };
    return true;
  }
  if (reel === 2) {
    if (spin.step !== 2) throw new ApiError(409, 'wrong_step', '지금은 2번 슬롯을 멈출 수 없습니다.');
    if (!act.length) throw new ApiError(409, 'not_playing', '참여 중인 플레이어가 없습니다.');
    const timed2 = pickTimedChar(act, 1, body.char);
    spin.r2 = timed2 !== null ? timed2 : pickReel2(act, spin.r1);
    spin.step = 3;
    spin.stop2At = now;
    addLog(room, 'stop', `🛑 ${me.name} 2번 STOP → 「${spin.r2}」`, { seat: me.seat });
    ctx.result = { reel: 2, char: spin.r2, chosen: timed2 !== null, step: spin.step, stop2At: now };
    return true;
  }
  if (reel === 3) {
    if (spin.step !== 3) throw new ApiError(409, 'wrong_step', '지금은 3번 슬롯 차례가 아닙니다.');
    if (!act.length) throw new ApiError(409, 'not_playing', '참여 중인 플레이어가 없습니다.');
    const elapsed = now - (spin.stop2At || 0);
    if (elapsed < STOP3_MIN_WAIT_MS) {
      throw new ApiError(409, 'too_early', '3번 슬롯이 아직 돌고 있습니다.', { waitMs: STOP3_MIN_WAIT_MS - elapsed });
    }
    const r3 = pickReel3(act, me, spin.r1, spin.r2);
    resolveSpin(room, me, r3, now);
    ctx.result = { reel: 3, char: spin.r3, outcome: spin.outcome, delta: spin.delta };
    return true;
  }
  throw new ApiError(400, 'bad_reel', '잘못된 슬롯 번호입니다.');
}

function actReset(room, body, now, ctx) {
  const me = requireMe(room, body);
  room.players = room.players.filter((p) => !p.isBot).map((p) => Object.assign({}, p, {
    ready: false, tokens: START_TOKENS, status: 'waiting', lastDelta: 0, lastDeltaAt: 0, spin: null,
  }));
  room.phase = 'lobby';
  room.startedAt = 0;
  room.endedAt = 0;
  room.winner = null;
  room.winnerSeat = null;
  room.winnerIsBot = false;
  room.voucher = null;
  addLog(room, 'reset', `🔄 ${me.name} 님이 새 게임을 준비했습니다 — 다시 READY 해 주세요!`, {});
  ctx.result = { reset: true };
  return true;
}

function actLeave(room, body, now, ctx) {
  const me = requireMe(room, body);
  room.players = room.players.filter((p) => p !== me && (p.isBot ? true : p.clientId !== me.clientId));
  addLog(room, 'leave', `🚪 ${me.name} 퇴장`, {});
  if (room.phase === 'playing') settle(room, now);
  const humansLeft = room.players.filter((p) => !p.isBot);
  if (humansLeft.length === 0) {
    room.players = [];
    room.phase = 'lobby';
    room.startedAt = 0;
    room.endedAt = 0;
    room.winner = null;
    room.winnerSeat = null;
    room.winnerIsBot = false;
    room.voucher = null;
  }
  ctx.result = { left: true };
  return true;
}

function dispatch(room, body, now, ctx) {
  const action = String(body.action || '');
  switch (action) {
    case 'join': return actJoin(room, body, now, ctx);
    case 'ready': return actReady(room, body, now, ctx);
    case 'start': return actStart(room, body, now, ctx);
    case 'fill_bots': return actFillBots(room, body, now, ctx);
    case 'spin': return actSpin(room, body, now, ctx);
    case 'stop':
    case 'stop1':
    case 'stop2':
    case 'stop3': return actStop(room, body, now, ctx, action);
    case 'reset': return actReset(room, body, now, ctx);
    case 'leave': return actLeave(room, body, now, ctx);
    default: throw new ApiError(400, 'unknown_action', '알 수 없는 요청입니다.');
  }
}

/* ------------------------------------------------------------------ 공개 응답 */
function publicRoom(room) {
  const players = room.players.slice().sort((a, b) => a.seat - b.seat).map((p) => ({
    seat: p.seat,
    name: p.name,
    isBot: !!p.isBot,
    ready: !!p.ready,
    tokens: p.tokens,
    status: p.status,
    lastDelta: p.lastDelta || 0,
    lastDeltaAt: p.lastDeltaAt || 0,
    spinning: !!(p.spin && !p.spin.done),
    spinStep: p.spin && !p.spin.done ? p.spin.step : 0,
  }));
  return {
    v: room.v || ROOM_VERSION,
    code: room.code,
    phase: room.phase,
    rev: room.rev || 0,
    gameNo: room.gameNo || 0,
    startedAt: room.startedAt || 0,
    endedAt: room.endedAt || 0,
    winner: room.winner || null,
    winnerSeat: room.winnerSeat == null ? null : room.winnerSeat,
    winnerIsBot: !!room.winnerIsBot,
    voucher: room.voucher || null,
    players,
    log: (room.log || []).slice(0, LOG_MAX),
  };
}

function youOf(room, clientId) {
  if (!clientId) return null;
  const me = room.players.find((p) => !p.isBot && p.clientId === clientId);
  if (!me) return null;
  return {
    seat: me.seat,
    name: me.name,
    isBot: false,
    ready: !!me.ready,
    tokens: me.tokens,
    status: me.status,
    spin: me.spin || null,
  };
}

function payload(room, clientId, result) {
  return {
    ok: true,
    storageMode: storageMode(),
    serverTime: Date.now(),
    room: publicRoom(room),
    you: youOf(room, clientId),
    result: result || null,
  };
}

/* ------------------------------------------------------------------ HTTP 핸들러 */
async function handleGet(req, res, url) {
  const code = sanitizeRoom(url.searchParams.get('room'));
  const clientId = cleanClientId(url.searchParams.get('clientId'));
  const out = await withRoom(code, (room) => autoAdvance(room, Date.now()));
  return send(res, 200, payload(out.room, clientId, null));
}

async function handlePost(req, res) {
  const body = readBody(req);
  const code = sanitizeRoom(body.room);
  const clientId = cleanClientId(body.clientId);
  const out = await withRoom(code, (room, ctx) => {
    const now = Date.now();
    const autoChanged = autoAdvance(room, now);
    const actChanged = dispatch(room, Object.assign({}, body, { clientId }), now, ctx);
    return Boolean(autoChanged || actChanged);
  });
  return send(res, 200, payload(out.room, clientId, out.ctx.result));
}

async function handler(req, res) {
  try {
    const url = new URL(req.url || '/', 'http://localhost');
    if (req.method === 'GET' || req.method === 'HEAD') return await handleGet(req, res, url);
    if (req.method === 'POST') return await handlePost(req, res);
    res.setHeader('Allow', 'GET, POST');
    return send(res, 405, { ok: false, error: 'method_not_allowed', message: 'GET 또는 POST만 지원합니다.' });
  } catch (e) {
    return sendError(res, e);
  }
}

module.exports = handler;
/* 단위 테스트용 내부 함수 노출 (Vercel은 handler만 호출합니다.) */
module.exports.__internals = {
  ROOM_VERSION, MAX_PLAYERS, MIN_PLAYERS, START_TOKENS, SPIN_COST, STEAL_AMOUNT, JACKPOT_AMOUNT, WIN_TOKENS,
  canAutoStart,
  fmt, won, kstString, makeVoucher,
  MISS_SYMBOLS, BOT_POOL, P_PAIR_COMPLETE, P_OWN_JACKPOT, P_OWN_OTHER, P_OTHER_STEAL,
  pickReel1, pickReel2, pickReel3, pickTimedChar, singleChar, normalizeName, sanitizeRoom, freshRoom,
  beginGame, settle, resolveSpin, autoAdvance, dispatch, publicRoom, youOf,
};
