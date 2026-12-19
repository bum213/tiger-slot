# 🐯 TIGER SLOT

5명이 실시간으로 즐기는 **3글자 이름 슬롯 머신** 웹/PWA 대시보드 게임입니다.
정적 페이지(`index.html`) + Vercel 서버리스 함수(`api/game.js`) 하나로 동작하며, 저장소는 **Upstash Redis (Vercel KV)** 또는(환경변수가 없을 때) **프로세스 메모리**를 씁니다.

- 라이브(배포 후): Vercel 프로젝트 URL (예: `https://tiger-slot.vercel.app`)
- 방 코드: URL 쿼리 `?room=xxxx` (파라미터가 없으면 공용 방 `main`)

---

## 🎮 게임 규칙 (요청 사양 그대로)

1. **5명 · 3글자 이름**: 방은 5자리. 정확히 **3글자** 이름/닉네임으로 입장(같은 방에 중복 이름 불가)하고 **READY**를 누릅니다.
2. **5명 모두 READY**가 되면 자동 시작 → 각자 **100 타이거토큰** 지급.
3. 시작 시 **튜토리얼 모달**이 자동으로 뜹니다(헤더의 `?` 버튼으로 언제든 다시 열기).
4. **SPIN** 1회에 **2 타이거토큰** 소모.
5. 슬롯 3개:
   - **1번 슬롯**: 5명 이름의 첫 글자 순환 → **STOP 1** 로 정지.
   - **2번 슬롯**: 5명 이름의 둘째 글자 순환 → **STOP 2** 로 정지.
   - **3번 슬롯**: **멈출 수 없는 랜덤**(`🔒 RANDOM`) — 2번 STOP 약 1초 뒤 **서버가** 자동 정지·판정.
6. **본인 이름 3글자 완성 → +10,000 타이거코인(토큰) 잭팟**.
7. **다른 사람 이름 3글자 완성 → 그 사람에게서 20 타이거토큰 뺏기** (`min(20, 대상 토큰)`).
8. **토큰이 0개(2개 미만)가 되면 게임 오버**, 마지막 생존자가 **우승**(게임 종료).
9. **🔄 새 게임 / 리셋**: 우승자가 나오면 결과 모달, 게임 중에도 머신 하단 `🔄 새 게임` 버튼으로 누구나 리셋 가능(봇은 제거되고 사람만 대기실로 복귀).

### 🧪 1인 테스트용 봇 채우기

대기실에 5명이 다 차지 않았을 때 **`🧪 테스트용 봇 채우기 (1인 테스트)`** 버튼이 보입니다.
한 번 누르면 빈자리를 봇 4명(**김철수 · 이영희 · 박민수 · 최지우**)이 **자동 READY** 상태로 채웁니다.
내가 READY를 누르면 바로 시작 → 튜토리얼 → 스핀 → 뺏기 → 잭팟 → 게임 오버/우승까지 혼자서 전부 해볼 수 있습니다.
봇은 따로 스핀하지 않고, 내가 뺏는 대상(상대 토큰 0이 되면 봇도 게임 오버)이 됩니다.
내가 게임 오버되면 남은 생존자가 봇뿐이므로 게임이 종료되며, 봇 중 토큰이 가장 많은 사람이 1위로 표시됩니다.

---

## 🎲 확률 설계 (전부 서버에서 결정)

클라이언트는 **STOP 시점**만 서버에 보내고, 어떤 글자가 멈출지·결과가 무엇인지는 `api/game.js` 가 정합니다.
확률 상수 (`api/game.js` 상단):

| 상수 | 값 | 의미 |
| --- | --- | --- |
| `P_PAIR_COMPLETE` | 0.40 | 2번 슬롯이 1번 슬롯과 **짝이 되는 글자**(같은 사람의 둘째 글자)를 먼저 고를 확률. 나머지는 둘째 글자 균등 랜덤 |
| `P_OWN_JACKPOT` | 0.05 | **내 이름 앞 2글자 일치 시** 3번 슬롯 = 내 3번째 글자 → **잭팟 +10,000** |
| `P_OWN_OTHER` | 0.25 | **내 이름 앞 2글자 일치 시** 3번 슬롯 = 같은 앞 2글자를 쓰는 다른 사람의 3번째 글자 → **뺏기 20** (그런 사람이 없으면 미스) |
| `P_OTHER_STEAL` | 0.35 | **남의 이름 앞 2글자 일치 시** 3번 슬롯 = 그 사람의 3번째 글자 → **뺏기 20** |
| `P_RANDOM_CHAR_MISS` | 0.50 | 앞 2글자가 누구와도 일치하지 않을 때 3번 슬롯이 아무 3번째 글자일 확률(나머지는 미스 심볼 🐯💎🍒🔔⭐🍀) |

- 1번 슬롯: 살아 있는 플레이어들의 **첫 글자** 중 균등 랜덤.
- 2번 슬롯: 위 `P_PAIR_COMPLETE` 확률로 짝 글자, 아니면 **둘째 글자** 중 균등 랜덤.
- 3번 슬롯: 위 표의 조건부 확률을 정확히 따릅니다.
- 대상이 이미 게임 오버면 뺏기 후보에서 제외합니다.
- STOP을 누르지 않고 방치하면 40초 뒤 서버가 자동 진행하고, 2번 STOP 후 클라이언트가 끊겨도 2.5초 뒤 서버가 3번 슬롯을 자동 정지합니다.
- 동시에 여러 명이 STOP을 눌러도 업데이트가 유실되지 않도록 방 문서 전체를 Lua CAS(값 비교 후 교체)로 저장합니다.

---

## 🖥️ 화면 구성

- **디자인**: 밝고 깔끔한 모던 아케이드 대시보드(배경 `#F6F8FB`, 화이트 카드 + `#E5E8EB` 보더, 타이거 오렌지 `#FF6B2C` = SPIN/브랜드, 블루 `#3182F6` = STOP/액션, 에메랄드 `#10B981` = 획득, 코랄 레드 `#EF4444` = 뺏기/게임 오버). 폰트는 **Pretendard Variable**(jsDelivr CDN)을 불러오고 시스템 산세리프로 폴백합니다.
- **레이아웃 — 슬롯 머신이 화면 정중앙(히어로)**:
  - 모바일(390×844): 컴팩트 헤더 → **5인 플레이어 스트립**(이름 3글자·토큰·상태를 한 줄 5칸으로) → **중앙 3릴 슬롯 머신**(화이트/바이올렛 틴트 타일, `1번 · STOP` / `2번 · STOP` / `🔒 RANDOM`, `SPIN (-2)` + `STOP 1` + `STOP 2` 컨트롤 데크) → 하단 컴팩트 **LIVE FEED**(한 줄 항목).
  - 데스크톱(≥1080px): **리더보드(좌) · 슬롯 머신(중앙) · 라이브 피드(우)** 3단 배치로 머신이 메인 스테이지 정중앙에 옵니다.
- **헤더**: `🐯 TIGER SLOT`, 방 코드 칩(누르면 초대 링크 복사), `?` 튜토리얼, 🔊 Web Audio 사운드 토글(외부 오디오 파일 없이 합성: 스핀 틱·STOP 클랙·코인 뺏기·잭팟 팡파레·게임 오버·우승음).
- **대기실**: 5자리 좌석 카드, READY 진행 바, READY 토글, `🧪 테스트용 봇 채우기 (1인 테스트)`, 초대 링크 복사 / 새 방 만들기 / 나가기.
- **게임**:
  - 3릴 슬롯 머신(1·2번 STOP 가능, 3번 `🔒 RANDOM`), `SPIN (-2 🐯)`, `STOP 1`, `STOP 2`, 결과 배너(앞 2글자 일치 안내 포함)
  - **LIVE LEADERBOARD**: 5명 카드(3글자 이름, 토큰, 상태 `PLAYING/GAME OVER/WINNER`, 최근 델타 `+20 / -20 / +10,000`, 회전 중 표시)
  - **LIVE FEED**: 스핀·정지·뺏기·잭팟·게임 오버·우승 실시간 로그
  - 결과 모달(우승자·순위·새 게임), 게임 중 `🔄 새 게임` / `🚪 나가기`
- **실시간 동기화**: 접속 중 1.5초 간격으로 `GET /api/game?room=…&clientId=…` 폴링.
- **PWA**: `manifest.webmanifest`, `sw.js`(화면은 네트워크 우선, 아이콘·매니페스트는 캐시 우선, `/api/*` 는 캐시 안 함), `icons/`(192·512·maskable·apple-touch·favicon, SVG 원본 + 재생성 스크립트).

---

## 🔌 API

`POST /api/game` — 본문 `{ room, clientId, action, ... }`

| action | 파라미터 | 설명 |
| --- | --- | --- |
| `join` | `name` (정확히 3글자) | 빈 자리 입장. 같은 `clientId` 재요청은 기존 자리 유지. 중복 이름·만원·게임 중 입장은 409 |
| `ready` | `ready` (bool) | 대기실 READY 토글. 5명 모두 READY가 되면 게임 시작(`result.started: true`) |
| `fill_bots` | – | 대기실에서 빈자리를 봇(김철수·이영희·박민수·최지우…)으로 자동 READY 채움 |
| `spin` | – | `-2` 토큰, 1번 슬롯 회전 시작 (`you.spin.step = 1`) |
| `stop1` / `stop2` | – | 1·2번 슬롯 정지(서버가 글자 결정). `stop2` 후 `stop2At` 기록 |
| `stop3` | – | 2번 STOP 후 800ms 이상 지나면 서버가 3번 슬롯 글자·결과 결정. 너무 빠르면 409 `too_early` + `waitMs` |
| `reset` | – | 새 게임: 봇 제거, 사람은 대기실로(미READY·100토큰) |
| `leave` | – | 방에서 나가기 |

`GET /api/game?room=…&clientId=…` — 방 상태(공개 플레이어 목록·로그·phase·우승자) + `you`(내 자리·내 스핀 상세) + `storageMode`(`redis` | `memory`). `clientId` 와 다른 사람의 스핀 내부값은 공개 목록에 내려가지 않습니다.

---

## 🗄️ 저장소 (Vercel 배포 시 필수: Upstash Redis / KV)

`api/game.js` 는 아래 환경변수가 있으면 **Redis 모드**로 동작합니다.

- `UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN`
- 또는 Vercel KV 가 만들어 주는 `KV_REST_API_URL` + `KV_REST_API_TOKEN`

없으면 **메모리 모드**로 떨어지고 응답의 `storageMode: "memory"` + 화면 상단 안내 배너로 알립니다.
메모리 모드는 로컬 개발·테스트용입니다(서버리스 인스턴스마다 메모리가 달라 실기기 간 동기화가 깨질 수 있음). **Vercel 에 배포한 뒤에는 반드시 Upstash Redis 를 연결하세요.**

방 문서 키: `ts:room:<room>` (JSON 하나, TTL 24시간). Upstash REST 만 사용하므로 별도 npm 패키지가 필요 없습니다.

---

## 🚀 Vercel 배포 방법

1. 이 저장소를 Vercel 에서 **Import** (Framework Preset: **Other**, Build Command 없음, Output Directory 없음 — 정적 파일과 `api/game.js` 를 그대로 사용).
2. 프로젝트 → **Storage (또는 Marketplace)** → **Upstash Redis** 생성·연결 (또는 기존 KV 연결).
   연결하면 `UPSTASH_REDIS_REST_URL/TOKEN` 또는 `KV_REST_API_URL/TOKEN` 환경변수가 자동으로 붙습니다.
3. **Redeploy** (환경변수를 붙인 뒤 한 번 재배포해야 반영).
4. 배포 URL 확인 → 화면 상단에 메모리 모드 경고가 **사라지면** 정상입니다.
5. 필요하면 **Settings → Deployment Protection** 에서 보호를 꺼서 친구들이 로그인 없이 열 수 있게 합니다.
6. PiP/홈 화면 설치는 모바일 브라우저에서 URL을 열고 "홈 화면에 추가".

### 친구 초대

- 상단 `#room` 칩 또는 대기실의 `📋 초대 링크 복사` → `https://…/?room=xxxx` 링크를 보내면 같은 방으로 입장합니다.
- `➕ 새 방 만들기` 는 임의의 6자리 방 코드를 만들어 URL을 바꿉니다.
- 방 코드를 주지 않으면 기본 공용 방 **`main`** 입니다.

---

## 🧪 로컬 실행 · 테스트

```bash
# 정적 파일 + api/game.js 를 그대로 돌리는 로컬 서버 (Node 18+)
node tests/test_server.js 8765   # → http://127.0.0.1:8765  (메모리 저장소 모드)

# 1) 확률·로직 단위 테스트 (12만 회 시뮬레이션)
node tests/prob_test.js

# 2) API 흐름 테스트 (입장·READY·잭팟·뺏기·min(20) 뺏기·게임 오버·우승·리셋·봇·자동 타임아웃)
node tests/api_test.js

# 2-1) Redis(Upstash REST) 모드 경로 테스트 — 가짜 REST 서버로 EVAL CAS·TTL·재시도 확인
node tests/redis_mode_test.js

# 3) 실제 서버 + Playwright 종단 간 테스트 (모바일 5인 흐름 + 1인 봇 흐름 + 데스크톱 레이아웃 + PWA)
#    → downloads/tiger-slot-preview.png · downloads/tiger-slot-preview-desktop.png 미리보기 스크린샷도 저장
python3 tests/e2e_test.py
```

> `tests/test_server.js` 의 `/__test__/*` 엔드포인트(확률 고정용 `Math.random` 큐·방 상태 패치)는 테스트 전용이며 Vercel 배포본에는 없습니다.

### 테스트 검증 항목 요약

- `tests/prob_test.js`: `pickReel3` 조건부 확률(잭팟 5% / 같은 앞2글자 타인 25% / 남의 이름 35% / 무일치 시 잭팟·뺏기 0), 2번 슬롯 짝 완성 확률, `min(20, 토큰)` 뺏기, 게임 오버·우승 판정.
- `tests/api_test.js`: 입장/이름 검증/중복/만원, READY 5인 시작, SPIN -2, STOP 단계 검증, `too_early`, 잭팟 +10,000, 뺏기 ±20, 미스, 게임 오버, 우승·ended, reset·재경기, `fill_bots`(이름·자동 READY·1인 우승·내 게임 오버 시 봇 1위 종료), leave, 40초 자동 진행.
- `tests/redis_mode_test.js`: 가짜 Upstash REST 서버로 Redis 경로 확인 — 키 형식, EVAL CAS·TTL 86400, CAS 충돌 재시도, `UPSTASH_*`/`KV_*` 환경변수 모두 인식, 없는 방 GET 은 쓰기 없음, 인증 실패 시 502.
- `tests/e2e_test.py`: 실제 브라우저(모바일 390×844) 5인 입장→READY→튜토리얼 자동 표시→SPIN/STOP1/STOP2→3번 슬롯 자동 정지→뺏기→잭팟→다른 기기 동기화→게임 오버/우승 모달→새 게임 리셋, 1인 봇 채우기 전체 흐름, 데스크톱 1280×900에서 슬롯 머신 중앙·리더보드(좌)·피드(우) 3단 배치 확인, PWA 파일·서비스워커, 콘솔 오류 없음.

---

## 📁 파일 구조

```
index.html               단일 페이지 앱 (CSS·JS 포함, 외부 의존성 없음)
api/game.js              Vercel Serverless Function — 게임 상태·확률·동시성(CAS)
manifest.webmanifest     PWA 매니페스트
sw.js                    Service Worker (app shell 캐시, /api 캐시 안 함)
vercel.json              cleanUrls, trailingSlash:false, 함수 메모리/타임아웃, 캐시 헤더
icons/                   icon.svg / icon-maskable.svg + PNG(192·512·maskable·apple-touch·favicon-32) + render_icons.py
tests/                   test_server.js · prob_test.js · api_test.js · redis_mode_test.js · e2e_test.py
```
