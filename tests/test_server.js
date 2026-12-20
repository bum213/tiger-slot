'use strict';
/**
 * 로컬 테스트용 HTTP 서버 (Node 18+)
 *  - 정적 파일: 웹사이트 루트(../)
 *  - /api/game : 실제 Vercel 함수 api/game.js 를 그대로 호출 (메모리 저장소 모드)
 *  - /__test__/* : 테스트 전용 제어(확률 고정용 Math.random 큐, 방 상태 패치) — 배포본에는 없음
 *
 * usage: node tests/test_server.js [port]
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.argv[2] || process.env.PORT || 8765);

// 테스트에서는 항상 메모리 저장소를 쓰도록 Redis 환경변수를 비웁니다.
for (const k of Object.keys(process.env)) {
  if (/^(UPSTASH_REDIS|KV_REST_API)/.test(k)) delete process.env[k];
}

const game = require(path.join(ROOT, 'api', 'game.js'));

/* ---- 테스트용 Math.random 큐 ---- */
const origRandom = Math.random;
const randomQueue = [];
Math.random = function () {
  if (randomQueue.length) return randomQueue.shift();
  return origRandom();
};

/* ---- 테스트용 API 인위적 지연(네트워크 지연 시뮬레이션, ms) ---- */
let apiDelayMs = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
};

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 1024 * 1024) { req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(''));
  });
}

function json(res, status, obj) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(obj));
}

function memStore() {
  if (!globalThis.__tigerSlotMem) globalThis.__tigerSlotMem = new Map();
  return globalThis.__tigerSlotMem;
}

function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  if (rel.endsWith('/')) rel += 'index.html';
  const filePath = path.normalize(path.join(ROOT, rel));
  if (!filePath.startsWith(ROOT + path.sep) && filePath !== path.join(ROOT, 'index.html')) {
    res.statusCode = 403; res.end('forbidden'); return;
  }
  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('not found: ' + pathname);
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.statusCode = 200;
    res.setHeader('Content-Type', MIME[ext] || 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-store');
    fs.createReadStream(filePath).pipe(res);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;

  /* ---------- 테스트 제어 ---------- */
  if (p === '/__test__/ping') return json(res, 200, { ok: true, storageMode: 'memory' });

  if (p === '/__test__/queue' && req.method === 'POST') {
    const body = JSON.parse((await readBody(req)) || '{}');
    randomQueue.length = 0;
    for (const v of (body.values || [])) randomQueue.push(Number(v));
    return json(res, 200, { ok: true, queued: randomQueue.length });
  }

  if (p === '/__test__/room' && req.method === 'GET') {
    const code = url.searchParams.get('room') || 'main';
    const raw = memStore().get(code) || null;
    return json(res, 200, { ok: true, raw: raw ? JSON.parse(raw) : null });
  }

  if (p === '/__test__/patch' && req.method === 'POST') {
    const body = JSON.parse((await readBody(req)) || '{}');
    const code = String(body.room || 'main');
    const raw = memStore().get(code);
    if (!raw) return json(res, 404, { ok: false, error: 'no_room' });
    const room = JSON.parse(raw);
    if (body.phase) room.phase = body.phase;
    if (body.winner != null) room.winner = body.winner;
    if (body.players && typeof body.players === 'object') {
      for (const seatStr of Object.keys(body.players)) {
        const seat = Number(seatStr);
        const pl = room.players.find((x) => x.seat === seat);
        if (pl) Object.assign(pl, body.players[seatStr]);
      }
    }
    room.rev = (room.rev || 0) + 1;
    room.updatedAt = Date.now();
    memStore().set(code, JSON.stringify(room));
    return json(res, 200, { ok: true, room });
  }

  if (p === '/__test__/clear' && req.method === 'POST') {
    memStore().clear();
    randomQueue.length = 0;
    apiDelayMs = 0;
    return json(res, 200, { ok: true });
  }

  if (p === '/__test__/delay' && req.method === 'POST') {
    const body = JSON.parse((await readBody(req)) || '{}');
    apiDelayMs = Math.max(0, Math.min(5000, Number(body.ms) || 0));
    return json(res, 200, { ok: true, ms: apiDelayMs });
  }

  /* ---------- 실제 API ---------- */
  if (p === '/api/game') {
    if (req.method === 'POST') {
      req.body = await readBody(req);
      if (apiDelayMs > 0) await sleep(apiDelayMs);
    }
    res.setHeader('Access-Control-Allow-Origin', '*');
    try {
      await game(req, res);
    } catch (e) {
      if (!res.headersSent) json(res, 500, { ok: false, error: 'server_error' });
    }
    return;
  }

  /* ---------- 정적 파일 ---------- */
  if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, p);
  res.statusCode = 405; res.end('method not allowed');
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('tiger-slot test server listening on http://127.0.0.1:' + PORT);
});
