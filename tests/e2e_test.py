"""은진랜드(구 TIGER SLOT) — 로컬 실제 HTTP 서버 + Playwright 종단 간(E2E) 테스트.

- tests/test_server.js(실제 api/game.js 핸들러 + 메모리 저장소)를 띄우고
- 브라우저 5인 흐름(입장·READY·튜토리얼·SPIN/STOP·뺏기·잭팟·게임오버·우승·리셋)과
- 1인 봇 테스트 흐름(🧪 봇 채우기 → 시작 → 뺏기 → 게임 오버 → 리셋)을 검증합니다.
- 결과: 모바일 스크린샷 저장.

usage:
  NODE_BIN=<node 실행파일> python3 tests/e2e_test.py
  (Chromium 공유 라이브러리는 LD_LIBRARY_PATH 로 지정)
"""
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
WORKSPACE = ROOT.parent.parent
PORT = int(os.environ.get("E2E_PORT", "8791"))
BASE = f"http://127.0.0.1:{PORT}"
NODE = os.environ.get("NODE_BIN", "node")
SHOTS = ROOT / "tests" / "tmp" / "shots"
SHOTS.mkdir(parents=True, exist_ok=True)
PREVIEW = WORKSPACE / "downloads" / "eunjinland-preview.png"
TUTORIAL_PREVIEW = WORKSPACE / "downloads" / "eunjinland-tutorial-1.png"
DESKTOP_PREVIEW = WORKSPACE / "downloads" / "eunjinland-preview-desktop.png"

PASS = 0
FAIL = 0
FAILS = []


def check(cond, name, detail=""):
    global PASS, FAIL
    if cond:
        PASS += 1
        print("  [PASS]", name)
    else:
        FAIL += 1
        FAILS.append(name)
        print("  [FAIL]", name, ("-> " + str(detail)) if detail != "" else "")


def http_json(path, data=None):
    req = urllib.request.Request(
        BASE + path,
        data=None if data is None else json.dumps(data).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="GET" if data is None else "POST",
    )
    with urllib.request.urlopen(req, timeout=10) as r:
        return json.loads(r.read().decode("utf-8"))


def api(room, cid, action, **extra):
    body = {"room": room, "clientId": cid, "action": action}
    body.update(extra)
    return http_json("/api/game", body)


def t_queue(values):
    return http_json("/__test__/queue", {"values": values})


def t_patch(room, players=None, **extra):
    body = {"room": room}
    if players is not None:
        body["players"] = players
    body.update(extra)
    return http_json("/__test__/patch", body)


def t_delay(ms):
    """POST /api/game 응답을 인위적으로 ms 만큼 늦춥니다(네트워크 지연 시뮬레이션)."""
    return http_json("/__test__/delay", {"ms": ms})


def wait_text(page, sel, sub, timeout=7000):
    page.wait_for_function(
        "([sel, sub]) => { const el = document.querySelector(sel); return !!(el && el.textContent.includes(sub)); }",
        arg=[sel, sub],
        timeout=timeout,
    )


def wait_action_mode(page, mode, enabled=True, timeout=8000):
    """단일 중앙 액션 버튼(#btnAction)이 mode 로 바뀌고 활성/비활성 상태가 될 때까지 기다립니다."""
    page.wait_for_function(
        "([mode, enabled]) => { const b = document.getElementById('btnAction'); return !!b && b.dataset.mode === mode && b.disabled === !enabled; }",
        arg=[mode, enabled],
        timeout=timeout,
    )


def click_action_when_center(page, reel_k, target, timeout=6000):
    """릴의 중앙 글자가 target 이 되는 순간 같은 프레임(rAF)에서 중앙 액션 버튼을 클릭합니다.
    STOP 시점의 중앙 글자를 서버로 보내는 실제 타이밍 선택 경로를 그대로 탑니다.
    클릭 직후부터 스트립 transform/클래스 변화를 window.__settleLog 에 기록해
    정지 스냅(오버슈트 + 스프링 안착)을 검증할 수 있게 합니다."""
    return page.evaluate(
        """([reelK, target, timeout]) => new Promise((resolve) => {
            const reel = document.getElementById('reel' + reelK);
            const t0 = performance.now();
            const tick = () => {
              const btn = document.getElementById('btnAction');
              if (reel && reel.dataset.center === target && btn && !btn.disabled && btn.dataset.mode === ('stop' + reelK)) {
                const strip = document.getElementById('strip' + reelK);
                const log = [];
                const tClick = performance.now();
                window.__settleLog = log;
                window.__settleReel = reelK;
                window.__lastActionClickAt = tClick; // STOP 2 클릭 → 3번 릴 안착까지 총 시간 측정용
                const rec = () => {
                  const tr = strip ? strip.style.transform : '';
                  const m = /translate3d\(\s*0(?:px)?\s*,\s*(-?[\d.]+)px/.exec(tr || '');
                  log.push({
                    t: performance.now() - tClick,
                    v: m ? parseFloat(m[1]) : null,
                    spinning: reel.classList.contains('spinning'),
                    settling: reel.classList.contains('settling'),
                    stopped: reel.classList.contains('stopped'),
                  });
                  if (performance.now() - tClick < 700) requestAnimationFrame(rec);
                };
                requestAnimationFrame(rec);
                btn.click();
                return resolve(true);
              }
              if (performance.now() - t0 > timeout) return resolve(false);
              requestAnimationFrame(tick);
            };
            tick();
        })""",
        [reel_k, target, timeout],
    )


def sample_strip_transforms(page, reel_k, duration_ms=240):
    """회전 중인 reel_k 스트립의 style.transform 을 rAF 마다 샘플링해 반환합니다."""
    return page.evaluate(
        """([reelK, durationMs]) => new Promise((resolve) => {
            const strip = document.getElementById('strip' + reelK);
            const vals = [];
            const t0 = performance.now();
            const loop = () => {
                const tr = strip ? strip.style.transform : '';
                const m = /translate3d\(\s*0(?:px)?\s*,\s*(-?[\d.]+)px/.exec(tr || '');
                vals.push({ t: performance.now() - t0, tr: tr, v: m ? parseFloat(m[1]) : null });
                if (performance.now() - t0 < durationMs) requestAnimationFrame(loop);
                else resolve(vals);
            };
            requestAnimationFrame(loop);
        })""",
        [reel_k, duration_ms],
    )


def wait_settle_log(page, min_t=690, timeout=3000):
    page.wait_for_function(
        "(minT) => { const l = window.__settleLog; return !!(l && l.length > 0 && l[l.length - 1].t >= minT); }",
        arg=min_t,
        timeout=timeout,
    )
    return page.evaluate("window.__settleLog")


def analyze_settle(log, pitch):
    """클릭 후 정지 스냅 기록 분석: 연속 이동 → settling(오버슈트) → 정확한 셀 정렬 안착."""
    vals = [x["v"] for x in log if x["v"] is not None]
    if len(vals) < 4:
        return {"ok": False, "reason": "too few samples", "n": len(vals)}
    final = vals[-1]
    saw_settling = any(x["settling"] for x in log)
    end_entry = log[-1]
    ended = (not end_entry["settling"]) and end_entry["stopped"]
    over = None
    reversed_ok = False
    first_settle_idx = next((i for i, x in enumerate(log) if x["settling"] and x["v"] is not None), None)
    if first_settle_idx is not None:
        settle_vals = [x["v"] for x in log[first_settle_idx:] if x["v"] is not None]
        if len(settle_vals) >= 3:
            # settling 첫 구간의 진행 방향
            d1 = 0
            for a, b in zip(settle_vals, settle_vals[1:]):
                if abs(b - a) > 0.05:
                    d1 = 1 if b > a else -1
                    break
            if d1 == 0:
                d1 = 1
            # 목표 셀(final)을 지나치는 오버슈트 정도(px)
            past = [d1 * (v - final) for v in settle_vals]
            over = max(past)
            ip = past.index(over)
            # 오버슈트 뒤 목표 셀로 되돌아와 안착했는지
            reversed_ok = any(abs(v - final) < 0.05 for v in settle_vals[ip + 1:]) or abs(settle_vals[-1] - final) < 0.05
    travel_vals = [x["v"] for x in log if x["spinning"] and x["v"] is not None]
    distinct = len(set(round(v, 2) for v in list(vals)))
    aligned = abs(final / pitch - round(final / pitch)) < 0.02
    ok = bool(saw_settling and ended and aligned and over is not None and over >= 1.5 and reversed_ok and distinct >= 3)
    return {
        "ok": ok, "distinct": distinct, "saw_settling": saw_settling, "ended": ended,
        "aligned": aligned, "overshoot_px": None if over is None else round(over, 2),
        "reversed": reversed_ok, "final": round(final, 2), "spin_frames": len(travel_vals),
    }


def unwrap_log(log, pitch, cycle_h=None):
    """mod(cycle) 접기로 스트립 translate 값이 cycle 만큼 되돌아가는 프레임을 이어 붙여(unwrap)
    연속 이동값으로 만든 로그 사본. cycle_h 를 모르면 cycle = pitch × (정수) 대신 자동으로 찾습니다."""
    out = []
    add = 0.0
    prev = None
    for x in log:
        y = dict(x)
        if y.get("v") is not None:
            if prev is not None:
                drop = prev - y["v"]
                if cycle_h:
                    if drop > cycle_h * 0.5:
                        add += cycle_h
                elif drop > pitch * 3:
                    # cycle_h 미지정: 드롭 크기에서 cycle(정수×pitch)을 추정
                    add += round(drop / pitch) * pitch
            prev = y["v"]
            y["v"] = y["v"] + add
        out.append(y)
    return out


def analyze_reel3_log(log, pitch, cycle_h=None):
    """3번 릴: 빠른 연속 회전 → 서버 지정 글자로 감속 정지(easeOut v0 일치 + 3~4px 미세 오버슈트 → smoothstep 단일 복귀) 후 정확한 셀에 안착."""
    log = unwrap_log(log, pitch, cycle_h)
    spin_vals = [x["v"] for x in log if x["spinning"] and x["v"] is not None]
    distinct_spin = len(set(round(v, 2) for v in spin_vals))
    saw_settling = any(x["settling"] for x in log)
    end_entry = log[-1]
    final = end_entry["v"]
    ended = (not end_entry["settling"]) and end_entry["stopped"]
    aligned = final is not None and abs(final / pitch - round(final / pitch)) < 0.02
    over = None
    reversed_ok = False
    idx = next((i for i, x in enumerate(log) if x["settling"] and x["v"] is not None), None)
    decel_ms = None
    settle_centers = []
    if idx is not None:
        settle_entries = [x for x in log[idx:] if x["settling"]]
        if settle_entries:
            decel_ms = settle_entries[-1]["t"] - settle_entries[0]["t"]
            last_c = None
            for x in settle_entries:
                c = x.get("center")
                if c != last_c:
                    settle_centers.append((round(x["t"] - settle_entries[0]["t"], 1), c))
                    last_c = c
    if idx is not None and final is not None:
        settle_vals = [x["v"] for x in log[idx:] if x["v"] is not None]
        if len(settle_vals) >= 3:
            d1 = 0
            for a, b in zip(settle_vals, settle_vals[1:]):
                if abs(b - a) > 0.05:
                    d1 = 1 if b > a else -1
                    break
            if d1 == 0:
                d1 = 1
            past = [d1 * (v - final) for v in settle_vals]
            over = max(past)
            ip = past.index(over)
            reversed_ok = any(abs(v - final) < 0.05 for v in settle_vals[ip + 1:]) or abs(settle_vals[-1] - final) < 0.05
    ok = bool(distinct_spin >= 6 and saw_settling and ended and aligned and over is not None and over >= 0.5 and reversed_ok)
    return {
        "ok": ok, "spin_unique": distinct_spin, "saw_settling": saw_settling, "ended": ended,
        "aligned": aligned, "overshoot_px": None if over is None else round(over, 2),
        "reversed": reversed_ok, "decel_ms": None if decel_ms is None else round(decel_ms, 1),
        "settle_symbols": len(settle_centers),
        "final": None if final is None else round(final, 2), "center": end_entry.get("center"),
    }


def analyze_reel3_cells(log, expect_r3):
    """3번 릴 스트립 셀 분석(v13):
    - 모든 settling 프레임에서 스트립의 중앙 셀이 DOM 복사본 범위(0..5n-1) 안에 있고 글자가 그려져 있음(무한 드럼 — 바닥나 빈칸 없음)
    - 안착 직전 마지막 settling 프레임에서 중앙 셀에 실제로 그려진 글자와 dataset.center 가 최종 결과 글자(r3)와
      같아, settling 해제 순간 다른 글자가 튀는 교체(swap)가 없음."""
    settling = [x for x in log if x.get("settling")]
    oob = [x for x in settling if x.get("cellIdx") is None or x["cellIdx"] < 0 or x["cellIdx"] >= (x.get("stripLen") or 0)
           or x.get("cellSym") is None]
    centers = []
    for x in settling:
        c = x.get("center")
        if not centers or centers[-1] != c:
            centers.append(c)
    last = settling[-1] if settling else None
    ok = bool(len(settling) >= 3 and not oob
              and last and last.get("cellSym") == expect_r3 and last.get("center") == expect_r3
              and centers and centers[-1] == expect_r3 and log[-1].get("center") == expect_r3)
    return {
        "ok": ok, "settling_frames": len(settling), "oob_frames": len(oob),
        "last_cell_sym": last.get("cellSym") if last else None,
        "last_cell_idx": last.get("cellIdx") if last else None,
        "strip_len": last.get("stripLen") if last else None,
        "centers": centers,
    }


def arm_reel3_decel_probe(page):
    """3번 릴 감속 정지 프로브: settling 시작 → 안착(settling 해제·stopped)까지 시간과
    감속 중 중앙 글자(dataset.center)가 바뀌는 시각, 프레임별 스트립 이동값, 안착 직전 마지막 settling 프레임의
    중앙 글자를 window.__decelProbe 에 기록합니다."""
    page.evaluate("""() => {
        const reel = document.getElementById('reel3');
        const strip = document.getElementById('strip3');
        const t0 = performance.now();
        window.__decelProbe = new Promise((resolve) => {
            let settleStart = null, lastCenter = null, lastSettlingCellSym = null, lastSettlingT = null, lastSettlingCellIdx = null;
            const centers = [];
            const series = [];
            let maxCellIdx = -1, minCellIdx = 1e9, oob = 0, settlingFrames = 0;
            let prevRaw = null, wrapAdd = 0;
            const tick = () => {
                const settling = reel.classList.contains('settling');
                const stopped = reel.classList.contains('stopped');
                const pitch = parseFloat(reel.dataset.pitch || '56');
                const cycle = parseFloat(reel.dataset.cycle || '0');
                const tr = strip ? strip.style.transform : '';
                const m = /translate3d\\(\\s*0(?:px)?\\s*,\\s*(-?[\\d.]+)px/.exec(tr || '');
                const raw = m ? parseFloat(m[1]) : null;
                let v = null;
                if (raw !== null) {
                    // mod(cycle) 접기로 스트립 값이 cycle 만큼 되돌아가는 프레임은 이어 붙여(unwrap) 연속 이동값으로 기록합니다.
                    if (prevRaw !== null && cycle > 0 && raw < prevRaw - cycle * 0.5) wrapAdd += cycle;
                    prevRaw = raw;
                    v = raw + wrapAdd;
                }
                if (settling && settleStart === null) {
                    settleStart = performance.now();
                    lastCenter = reel.dataset.center;
                    centers.push({ t: 0, c: lastCenter });
                }
                if (settling && reel.dataset.center !== lastCenter) {
                    lastCenter = reel.dataset.center;
                    centers.push({ t: performance.now() - settleStart, c: lastCenter });
                }
                if (settling && raw !== null) {
                    const t = performance.now() - settleStart;
                    series.push({ t: t, v: v });
                    settlingFrames++;
                    const j = Math.round(-raw / pitch);
                    maxCellIdx = Math.max(maxCellIdx, j);
                    minCellIdx = Math.min(minCellIdx, j);
                    const n = strip ? strip.children.length : 0;
                    if (j < 0 || j >= n) oob++;
                    if (strip && j >= 0 && j < n) {
                        lastSettlingCellSym = strip.children[j].textContent;
                        lastSettlingCellIdx = j;
                        lastSettlingT = t;
                    }
                }
                if (settleStart !== null && !settling && stopped) {
                    const ms = performance.now() - settleStart;
                    // 결과 공개(배너·버튼 해제)가 릴 안착과 같은 프레임인지 확인하기 위해 현재 DOM 도 함께 기록합니다.
                    const btn = document.getElementById('btnAction');
                    const sym3 = document.getElementById('sym3');
                    const peek3d = document.getElementById('peek3d');
                    const belowSym = (strip && lastSettlingCellIdx != null && lastSettlingCellIdx + 1 >= 0 && lastSettlingCellIdx + 1 < strip.children.length)
                        ? strip.children[lastSettlingCellIdx + 1].textContent : null;
                    const clickAt = window.__lastActionClickAt;
                    resolve({ ok: true, decelMs: ms, centers: centers, center: reel.dataset.center,
                              series: series, settlingFrames: settlingFrames, oobFrames: oob,
                              minCellIdx: minCellIdx, maxCellIdx: maxCellIdx, stripLen: strip ? strip.children.length : 0,
                              lastSettlingCellSym: lastSettlingCellSym, lastSettlingCellIdx: lastSettlingCellIdx, lastSettlingT: lastSettlingT,
                              belowSym: belowSym,
                              sym3: sym3 ? sym3.textContent : null, peek3d: peek3d ? peek3d.textContent : null,
                              clickToLandMs: (clickAt != null) ? (performance.now() - clickAt) : null,
                              banner: document.getElementById('resultBanner').textContent,
                              btnMode: btn.dataset.mode, btnDisabled: btn.disabled });
                }
                if (performance.now() - t0 > 9000) return resolve({ ok: false, centers: centers, settleStart: settleStart !== null });
                requestAnimationFrame(tick);
            };
            tick();
        });
    }""")


def read_reel3_decel(page):
    return page.evaluate("() => window.__decelProbe")


def wait_reel3_settling(page, timeout=7000):
    page.wait_for_function("() => document.getElementById('reel3').classList.contains('settling')", timeout=timeout)


def reel3_hold_snapshot(page):
    """3번 릴 감속 정지가 진행 중인 순간의 화면 — 결과 연출·배너·버튼·토큰이 아직 공개 전인지 확인합니다."""
    return page.evaluate("""() => {
        const b = document.getElementById('btnAction');
        const victim = document.querySelector('.pcard[data-seat=\"1\"]');
        const me = document.querySelector('.pcard[data-seat=\"0\"]');
        return {
            banner: document.getElementById('resultBanner').textContent,
            btnMode: b.dataset.mode,
            btnDisabled: b.disabled,
            btnText: b.textContent,
            myTokens: document.getElementById('myTokens').textContent.trim(),
            stealToastHidden: document.getElementById('stealToast').classList.contains('hidden'),
            jackpotHidden: document.getElementById('jackpotOverlay').classList.contains('hidden'),
            cabinetSteal: document.getElementById('cabinet').classList.contains('is-steal'),
            reel3Settling: document.getElementById('reel3').classList.contains('settling'),
            reel3Stopped: document.getElementById('reel3').classList.contains('stopped'),
            endedHidden: document.getElementById('endedModal').classList.contains('hidden'),
            feed: document.getElementById('feed').textContent,
            victimCard: victim ? victim.textContent : '',
            meCard: me ? me.textContent : '',
        };
    }""")


def analyze_decel_probe(probe, expect_min, expect_max, min_changes=4):
    """감속 프로브 분석(v13):
    - 지속 시간(ms)이 기대 범위 안 (무일치 ≈600ms · 앞 2글자 일치 ≈900ms)
    - 감속 중 글자 경계를 min_changes회 이상 지나며
    - 프레임별 스트립 이동 속도로 계산한 감속: 시작 구간 속도 대비 A구간 끝 직전 속도가 확실히 느려졌는지 확인합니다.
    - 스트립이 복사본 범위를 벗어난 프레임(oob)이 하나도 없고, 안착·안착 직전 마지막 settling 프레임 중앙 글자가 일치하는지
      (글자 튐 없음)를 함께 돌려줍니다."""
    if not probe or not probe.get("ok"):
        return {"ok": False, "reason": "probe timeout", "probe": probe}
    decel_ms = probe["decelMs"]
    centers = probe.get("centers") or []
    gaps = [round(b["t"] - a["t"], 1) for a, b in zip(centers, centers[1:])]
    changes = len(centers) - 1
    dur_ok = expect_min <= decel_ms <= expect_max
    series = probe.get("series") or []

    def v_at(t):
        if t <= series[0]["t"]:
            return series[0]["v"]
        if t >= series[-1]["t"]:
            return series[-1]["v"]
        for a, b in zip(series, series[1:]):
            if a["t"] <= t <= b["t"]:
                dt = b["t"] - a["t"]
                return a["v"] if dt <= 0 else a["v"] + (b["v"] - a["v"]) * (t - a["t"]) / dt
        return series[-1]["v"]

    start_speed = late_speed = None
    slowing = False
    if len(series) >= 6:
        ta = min(80.0, decel_ms * 0.25)
        start_speed = (v_at(ta) - v_at(0.0)) / (ta / 1000.0)
        # 안착 직전 오버슈트 복귀(110ms) 전, 감속 주행(A구간)의 마지막 120ms 평균 속도
        end_a = max(ta + 60.0, decel_ms - 110.0)
        late_from = max(ta + 30.0, end_a - 120.0)
        late_speed = (v_at(end_a) - v_at(late_from)) / ((end_a - late_from) / 1000.0)
        slowing = bool(start_speed > 50 and late_speed < start_speed * 0.6)
        start_speed, late_speed = round(start_speed, 1), round(late_speed, 1)
    else:
        slowing = len(gaps) >= 2 and gaps[-1] > gaps[0] * 1.25
    ok = bool(dur_ok and changes >= min_changes and slowing)
    no_swap = bool(probe.get("lastSettlingCellSym") == probe.get("center") == probe.get("sym3"))
    in_bounds = bool(probe.get("oobFrames") == 0 and probe.get("settlingFrames", 0) >= 3)
    return {
        "ok": ok, "decel_ms": round(decel_ms, 1), "symbol_changes": changes,
        "first_gap": gaps[0] if gaps else None, "last_gap": gaps[-1] if gaps else None,
        "gaps": gaps[:12], "final_center": probe.get("center"),
        "start_speed": start_speed, "late_speed": late_speed, "slowing": slowing,
        "no_swap": no_swap, "in_bounds": in_bounds, "oob_frames": probe.get("oobFrames"),
        "last_settling_sym": probe.get("lastSettlingCellSym"), "sym3": probe.get("sym3"),
        "peek3d": probe.get("peek3d"), "below_sym": probe.get("belowSym"), "click_to_land_ms": None if probe.get("clickToLandMs") is None else round(probe["clickToLandMs"], 1),
        "strip_len": probe.get("stripLen"), "min_cell": probe.get("minCellIdx"), "max_cell": probe.get("maxCellIdx"),
        "banner_at_land": probe.get("banner"), "btn_at_land": probe.get("btnMode"),
    }


def arm_reel3_log(page, ms=3000):
    """3번 릴 rAF 프레임별 스트립 transform 기록 시작 (스핀→감속 물리 연속성·글자 연속성 검증용)."""
    page.evaluate(
        """(ms) => {
            const reel = document.getElementById('reel3');
            const strip = document.getElementById('strip3');
            const log = [];
            const t0 = performance.now();
            window.__r3log = log;
            const rec = (ts) => {
              const tr = strip ? strip.style.transform : '';
              const m = /translate3d\\(\\s*0(?:px)?\\s*,\\s*(-?[\\d.]+)px/.exec(tr || '');
              const raw = m ? parseFloat(m[1]) : null;
              const pitch = parseFloat(reel.dataset.pitch || '56');
              let cellSym = null, cellIdx = null;
              if (raw !== null && strip) {
                const j = Math.round(-raw / pitch);
                cellIdx = j;
                if (j >= 0 && j < strip.children.length) cellSym = strip.children[j].textContent;
              }
              log.push({ t: (ts != null ? ts : performance.now()) - t0, v: raw,
                spinning: reel.classList.contains('spinning'), settling: reel.classList.contains('settling'),
                stopped: reel.classList.contains('stopped'), center: reel.dataset.center,
                cellIdx: cellIdx, cellSym: cellSym, stripLen: strip ? strip.children.length : 0 });
              if (performance.now() - t0 < ms) requestAnimationFrame(rec);
            };
            requestAnimationFrame(rec);
        }""",
        ms,
    )


def analyze_reel3_motion(log, pitch, cycle_h=None):
    """3번 릴 감속 정지의 물리 연속성 검증:
    - 스핀→감속 전환(첫 감속 프레임) 속도가 회전 속도 v0(pitch*1000/85)와 연속 — 급증(>1.05×) 없음
    - 감속 주행 중 속도가 단조 감소(프레임 dt 지터 허용, 재가속 없음)
    - 끝에서 1.5~5.5px만 살짝 지나친 뒤 진동 없이 한 번만 매끄럽게 복귀(방향 전환 1회)
    """
    log = unwrap_log(log, pitch, cycle_h)
    v0 = pitch * 1000.0 / 85.0
    idx = next((i for i, x in enumerate(log) if x["settling"] and x["v"] is not None), None)
    if idx is None or idx < 2:
        return {"ok": False, "reason": "no settling"}
    # 스핀 구간 이동 속도(cycle wrap 으로 인한 큰 음수·점프 제외)
    spin_vels = []
    for a, b in zip(log[:idx], log[1:idx + 1]):
        if a["v"] is None or b["v"] is None:
            continue
        dt = (b["t"] - a["t"]) / 1000.0
        dv = b["v"] - a["v"]
        if dt > 0 and 0 < dv < pitch * 3:
            spin_vels.append(dv / dt)
    # 마지막 스핀 프레임을 기준점으로 잡아 '스핀→감속 첫 프레임' 전환 이동까지 측정
    start = idx - 1 if idx > 0 and log[idx - 1]["v"] is not None else idx
    entries = [x for x in log[start:] if x["v"] is not None]
    steps = []
    for a, b in zip(entries, entries[1:]):
        dt = (b["t"] - a["t"]) / 1000.0
        if dt <= 0:
            continue
        steps.append({"t": b["t"] - entries[0]["t"], "dv": b["v"] - a["v"], "vel": (b["v"] - a["v"]) / dt})
    if len(steps) < 8:
        return {"ok": False, "reason": "too few settle steps", "n": len(steps)}
    first3 = [st["vel"] for st in steps[:3]]
    first_vel = max(first3)
    first_ratio = first_vel / v0
    no_surge = first_ratio <= 1.05 and min(first3) >= v0 * 0.55
    pos = [st for st in steps if st["dv"] > 0.01]
    neg = [st for st in steps if st["dv"] < -0.01]
    pos_vels = [st["vel"] for st in pos]
    monotonic = True
    worst_ratio = 1.0
    for a, b in zip(pos_vels, pos_vels[1:]):
        ratio = b / a if a > 1 else 1.0
        worst_ratio = max(worst_ratio, ratio)
        if b > a * 1.12 + 2.0:  # 프레임 dt 지터 허용, 뚜렷한 재가속은 실패
            monotonic = False
    dirs = [1 if st["dv"] > 0.01 else (-1 if st["dv"] < -0.01 else 0) for st in steps]
    nz = [d for d in dirs if d != 0]
    dir_changes = sum(1 for a, b in zip(nz, nz[1:]) if a != b)
    final = entries[-1]["v"]
    peak = max(x["v"] for x in entries)
    overshoot = peak - final
    total_back = sum(-st["dv"] for st in neg)
    slowed = len(pos_vels) >= 3 and pos_vels[-1] < pos_vels[0] * 0.30
    settled = abs(entries[-1]["v"] - entries[-2]["v"]) < 0.01 and not log[-1]["settling"]
    over_ok = 1.5 <= overshoot <= 5.5
    spin_med = sorted(spin_vels)[len(spin_vels) // 2] if spin_vels else None
    spin_ok = spin_med is not None and abs(spin_med / v0 - 1) <= 0.15
    ok = bool(no_surge and monotonic and dir_changes == 1 and over_ok and slowed and settled and spin_ok)
    return {
        "ok": ok, "v0": round(v0, 1), "first_vel": round(first_vel, 1), "first_ratio": round(first_ratio, 3),
        "spin_med": None if spin_med is None else round(spin_med, 1), "no_surge": no_surge,
        "monotonic": monotonic, "worst_step_ratio": round(worst_ratio, 3), "dir_changes": dir_changes,
        "overshoot_px": round(overshoot, 2), "back_px": round(total_back, 2), "slowed": slowed,
        "over_ok": over_ok, "settled": settled, "spin_ok": spin_ok, "last_dv": round(entries[-1]["v"] - entries[-2]["v"], 4), "last_settling": log[-1]["settling"],
        "first_pos_vel": round(pos_vels[0], 1) if pos_vels else None,
        "last_pos_vel": round(pos_vels[-1], 1) if pos_vels else None,
        "steps": len(steps),
    }


def measure_reel_interval(page, reel_k, timeout_ms=5000):
    """reel_k 의 dataset.center 가 바뀌는 실제 간격(ms) 평균을 잽니다 (3번 바뀔 때까지 = 구간 2개)."""
    return page.evaluate(
        """([reelK, timeoutMs]) => new Promise((resolve) => {
            const reel = document.getElementById('reel' + reelK);
            const times = [];
            let last = reel.dataset.center;
            const t0 = performance.now();
            const iv = setInterval(() => {
              const cur = reel.dataset.center;
              if (cur !== last) { times.push(performance.now()); last = cur; }
              if (times.length >= 3 || performance.now() - t0 > timeoutMs) {
                clearInterval(iv);
                if (times.length < 3) return resolve(null);
                resolve((times[2] - times[0]) / 2);
              }
            }, 8);
        })""",
        [reel_k, timeout_ms],
    )


def boxes_close(a, b, tol=2.0):
    return bool(a and b) and all(abs(a[k] - b[k]) <= tol for k in ("x", "y", "width", "height"))


def spin_pick(page, ch1, ch2, seq3, timeout=8000):
    """단일 중앙 버튼으로 SPIN → 1번/2번 STOP 타이밍 선택 → 3번 자동 랜덤 정지 직전까지."""
    t_queue(seq3)
    page.click("#btnAction")
    wait_action_mode(page, "stop1", True, timeout)
    ok1 = click_action_when_center(page, 1, ch1, timeout)
    wait_action_mode(page, "stop2", True, timeout)
    ok2 = click_action_when_center(page, 2, ch2, timeout)
    wait_action_mode(page, "wait3", False, timeout)
    page.wait_for_function("() => document.getElementById('reel3').classList.contains('spinning')")
    return ok1, ok2


def start_server():
    proc = subprocess.Popen(
        [NODE, str(ROOT / "tests" / "test_server.js"), str(PORT)],
        cwd=str(ROOT),
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
    )
    for _ in range(80):
        try:
            if http_json("/__test__/ping").get("ok"):
                return proc
        except Exception:
            time.sleep(0.15)
    out = proc.stdout.read().decode("utf-8", "replace") if proc.stdout else ""
    raise RuntimeError("test server did not start: " + out)


def main():
    proc = start_server()
    print("■ test server up on", BASE)
    errors = []
    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch()

            def new_mobile_ctx(**kw):
                ctx = browser.new_context(
                    viewport={"width": 390, "height": 844},
                    device_scale_factor=2,
                    is_mobile=True,
                    has_touch=True,
                    locale="ko-KR",
                    **kw,
                )
                return ctx

            # ======================================================= A. 5인 게임
            print("■ A. 5인 흐름 — 입장·READY·튜토리얼·스핀·뺏기·잭팟")
            ctx1 = new_mobile_ctx()
            p1 = ctx1.new_page()
            p1.on("console", lambda m: errors.append("console: " + m.text) if m.type == "error" else None)
            p1.on("pageerror", lambda e: errors.append("pageerror: " + str(e)))

            room = "main"
            p1.goto(f"{BASE}/?room={room}", wait_until="domcontentloaded")
            p1.wait_for_selector("#viewJoin:not(.hidden)")
            check(p1.inner_text("#joinRoomCode") == room, "join 화면에 방 코드 표시")
            check(p1.title() == "🎡 은진랜드" and p1.inner_text(".brand-txt h1").strip() == "은진랜드",
                  "브랜드 은진랜드: <title>·헤더 타이틀", (p1.title(), p1.inner_text(".brand-txt h1")))
            join_txt = p1.inner_text("#viewJoin")
            check("은진랜드 입장" in join_txt and "50만원" in join_txt and "1,000만원" in join_txt,
                  "입장 화면 카피: 은진랜드 입장 · 시작 50만원 → 1,000만원 우승 교환권")
            p1.wait_for_function("() => { const i = document.querySelector('#viewJoin .join-mascot img'); return !!(i && i.complete && i.naturalWidth > 0); }", timeout=5000)
            check(p1.is_visible("#viewJoin .join-mascot img") and p1.evaluate("getComputedStyle(document.querySelector('#viewJoin .join-mascot')).borderRadius") == "50%",
                  "은진랜드 마스코트: 입장 화면 원형 아바타(object-fit:cover) 로드")
            p1.wait_for_function("() => { const i = document.querySelector('.brand-mascot img'); return !!(i && i.complete && i.naturalWidth > 0); }", timeout=5000)
            check(p1.is_visible(".brand-mascot") and p1.evaluate("getComputedStyle(document.querySelector('.brand-mascot')).borderRadius") == "50%",
                  "헤더 브랜드 배지: 은진랜드 옆 마스코트 원형 아바타 로드")
            check(p1.evaluate("getComputedStyle(document.querySelector('#viewJoin .join-mascot img')).objectFit") == "cover" and p1.evaluate("document.querySelector('#viewJoin .join-mascot img').naturalWidth") == 512,
                  "마스코트 이미지 object-fit: cover · 512px 원본 로드")

            # --- 사운드 토글: 기본 ON, 클릭 시 OFF/ON, localStorage 유지(새로고침 후에도 유지)
            check(p1.inner_text("#btnSound").strip() == "🔊", "사운드 토글 기본 활성(🔊)")
            p1.click("#btnSound")
            check(p1.inner_text("#btnSound").strip() == "🔇" and p1.evaluate("localStorage.getItem('tigerSlotSound')") == "off",
                  "사운드 토글 클릭 → 🔇 · localStorage 'off' 저장")
            p1.reload(wait_until="domcontentloaded")
            p1.wait_for_selector("#viewJoin:not(.hidden)")
            check(p1.inner_text("#btnSound").strip() == "🔇", "새로고침 후에도 🔇 사운드 꺼짐 상태 유지")
            p1.click("#btnSound")
            check(p1.inner_text("#btnSound").strip() == "🔊" and p1.evaluate("localStorage.getItem('tigerSlotSound')") == "on",
                  "다시 클릭 → 🔊 · localStorage 'on' 저장")

            p1.fill("#nameInput", "김철수")
            check(p1.inner_text("#nameCount").strip() == "3/3", "이름 3글자 입력 → 카운터 3/3")
            check(p1.is_enabled("#btnJoin"), "3글자 입력 시 입장 버튼 활성화")
            p1.click("#btnJoin")
            p1.wait_for_selector("#viewLobby:not(.hidden)")
            wait_text(p1, "#seats", "김철수")
            check(p1.inner_text("#lobbySub").strip() == "READY 0/1명 · 1/5자리", "대기실: READY 0/1명 · 1/5자리")
            check(p1.is_visible("#btnFillBots"), "1명일 때 🧪 봇 채우기 버튼 보임")
            hero_txt = p1.inner_text("#viewLobby .lobby-hero")
            check(p1.is_visible("#viewLobby .lobby-hero .mascot-lg img") and "은진랜드에 오신 걸 환영해요" in hero_txt and "50만원" in hero_txt and "1,000만원" in hero_txt and "우승 교환권" in hero_txt,
                  "대기실 히어로: 마스코트 원형 아바타 + 은진랜드 환영 배너(50만원 시작)", hero_txt)
            check(p1.evaluate("() => { const i = document.querySelector('#viewLobby .lobby-hero img'); return !!(i && i.complete && i.naturalWidth > 0); }"),
                  "대기실 히어로 마스코트 이미지 로드 완료")

            # 나머지 4명은 API 로 입장 (같은 방)
            others = [("c2", "이영희"), ("c3", "박민수"), ("c4", "최지우"), ("c5", "한지민")]
            for cid, name in others:
                r = api(room, cid, "join", name=name)
                check(r.get("ok") and r["room"]["players"][-1]["name"] == name, f"{name} 입장(API)")
            p1.wait_for_function("() => document.getElementById('lobbySub').textContent.includes('READY 0/5명')")
            wait_text(p1, "#seats", "한지민")
            seats_txt = p1.text_content("#seats")
            check(all(n in seats_txt for _, n in others) and "김철수" in seats_txt, "5명 좌석 카드 모두 표시", seats_txt)
            check(not p1.is_visible("#btnFillBots"), "5명 가득 → 봇 채우기 버튼 숨김")
            p1.screenshot(path=str(SHOTS / "01_lobby_5players.png"))

            # READY: p1 UI 로, 나머지 API 로. 5번째에 시작 + 튜토리얼 자동
            p1.click("#btnReady")
            wait_text(p1, "#lobbySub", "READY 1/5명")
            check("준비 완료" in p1.inner_text("#btnReady"), "READY 후 버튼이 '준비 완료'로 바뀜")
            for cid, _ in others[:3]:
                r = api(room, cid, "ready", ready=True)
                check(r["room"]["phase"] == "lobby", f"{cid} READY → 아직 대기실({r['room']['players'][0]['ready']})")
            r = api(room, "c5", "ready", ready=True)
            check(r["room"]["phase"] == "playing" and (r.get("result") or {}).get("started"), "5번째 READY → 게임 시작")
            p1.wait_for_selector("#tutorialModal:not(.hidden)", timeout=6000)
            tut = p1.inner_text("#tutorialModal")
            check("은진랜드 게임 방법" in tut, "게임 시작 시 5장 카드 튜토리얼 모달 자동 표시 (은진랜드)")
            check(p1.locator("#tutorialModal .tut-dots .tut-dot").count() == 5, "튜토리얼 카드 5장 (진행 점 5개)")
            check(p1.locator("#tutorialModal .tut-slide").count() == 5, "튜토리얼 슬라이드 5장")
            check(p1.locator("#tutorialModal .tut-step, #btnTutSpin, #btnTutJackpot, #btnTutSteal").count() == 0, "기존 4단계 인터랙티브 미니게임 제거 — 카드 넘기기 방식")
            check(p1.locator("#tutorialModal .tut-slide.active").get_attribute("data-step") == "1", "처음 열면 카드 1/5 활성")
            check(p1.inner_text("#tutCount").replace(" ", "") == "1/5" and p1.inner_text("#tutNow").strip() == "1", "진행 표시 '1 / 5'", p1.inner_text("#tutCount"))
            check(p1.locator("#tutorialModal #tutDots .tut-dot.on").get_attribute("data-step") == "1", "1번 진행 점 활성")
            s1 = p1.inner_text("#tutorialModal .tut-slide.active")
            for kw in ["💰", "시드머니", "500,000원", "50만 원"]:
                check(kw in s1, f"카드 1/5 문구 포함: {kw}", s1)
            check(p1.locator("#tutorialModal .tut-slide[aria-hidden='false']").count() == 1, "한 번에 카드 1장만 표시(aria-hidden=false 1개)")
            t_big_px = float(p1.evaluate("parseFloat(getComputedStyle(document.querySelector('#tutorialModal .tut-slide.active .tut-big')).fontSize)"))
            t_desc_px = float(p1.evaluate("parseFloat(getComputedStyle(document.querySelector('#tutorialModal .tut-slide.active .tut-desc')).fontSize)"))
            t_title_px = float(p1.evaluate("parseFloat(getComputedStyle(document.querySelector('#tutorialModal .tut-top')).fontSize)"))
            t_emoji_px = float(p1.evaluate("parseFloat(getComputedStyle(document.querySelector('#tutorialModal .tut-slide.active .tut-emoji')).fontSize)"))
            check(t_big_px >= 38, f"카드 핵심 금액 큰 글씨 (≥38px, 측정 {t_big_px}px)", t_big_px)
            check(t_desc_px >= 17, f"카드 설명 큰 글씨 (≥17px, 측정 {t_desc_px}px)", t_desc_px)
            check(t_title_px >= 16 and t_emoji_px >= 50, f"제목·이모지 크게 (제목 {t_title_px}px · 이모지 {t_emoji_px}px)", (t_title_px, t_emoji_px))
            modal_box = p1.locator("#tutorialModal .tut-card").bounding_box()
            check(bool(modal_box) and modal_box["height"] <= 844 * 0.92, "튜토리얼 카드가 한 화면 안에 여유롭게 들어옴", modal_box)
            check(p1.evaluate("() => { const m = document.querySelector('#tutorialModal .tut-card'); return m.scrollHeight <= m.clientHeight + 1; }"), "튜토리얼 모달 내부 스크롤 없음")
            check(p1.locator("#tutorialModal .tut-top .mascot-avatar img").count() == 1 and p1.evaluate("() => { const i = document.querySelector('#tutorialModal .tut-top img'); return !!(i && i.complete && i.naturalWidth > 0); }"),
                  "튜토리얼 상단 마스코트 아바타 로드")
            check(p1.is_disabled("#tutPrev") and "이전" in p1.inner_text("#tutPrev"), "카드 1/5: '← 이전' 버튼 비활성")
            check(p1.is_visible("#tutNext") and "다음" in p1.inner_text("#tutNext"), "카드 1/5: '다음 →' 버튼 표시")
            check(p1.is_visible("#tutSkip") and "바로 시작" in p1.inner_text("#tutSkip"), "카드 1/5: '바로 시작' 건너뛰기 링크 표시")
            check(not p1.is_visible("#tutClose"), "카드 1/5: '🚀 게임 시작하기' 버튼은 숨김")
            TUTORIAL_PREVIEW.parent.mkdir(parents=True, exist_ok=True)
            p1.screenshot(path=str(TUTORIAL_PREVIEW))
            check(TUTORIAL_PREVIEW.exists() and TUTORIAL_PREVIEW.stat().st_size > 20000, "튜토리얼 카드 1/5 미리보기 저장: downloads/eunjinland-tutorial-1.png")
            p1.screenshot(path=str(SHOTS / "02_tutorial.png"))

            # --- 카드 넘기기: 다음 → (2/5 ~ 5/5) 각 카드의 핵심 문구·큰 글씨·버튼 상태
            cards_expect = [
                (2, ["🎰", "한 판", "5,000원", "타이밍 스탑", "랜덤"]),
                (3, ["👑", "내 이름", "잭팟", "+2,000,000원", "200만 원"]),
                (4, ["😈", "남의 이름", "200,000원", "20만 원", "뺏기"]),
                (5, ["🏆", "10,000,000원", "우승 교환권", "0원 되면 탈락"]),
            ]
            prev_tf = ""
            for step_no, kws in cards_expect:
                p1.click("#tutNext")
                p1.wait_for_function(f"() => document.querySelector('#tutorialModal .tut-slide.active').dataset.step === '{step_no}'")
                p1.wait_for_timeout(340)
                s = p1.inner_text("#tutorialModal .tut-slide.active")
                for kw in kws:
                    check(kw in s, f"카드 {step_no}/5 문구 포함: {kw}", s)
                check(p1.inner_text("#tutCount").replace(" ", "") == f"{step_no}/5", f"진행 표시 '{step_no} / 5'", p1.inner_text("#tutCount"))
                check(p1.locator("#tutorialModal #tutDots .tut-dot.on").get_attribute("data-step") == str(step_no), f"{step_no}번 진행 점 활성")
                tf = p1.evaluate("document.getElementById('tutTrack').style.transform")
                check(f"-{(step_no - 1) * 100}%" in tf and tf != prev_tf, f"카드 {step_no}/5: 트랙이 가로로 슬라이드 이동 ({tf})", tf)
                prev_tf = tf
                if step_no == 5:
                    check(p1.is_visible("#tutClose") and "🚀 게임 시작하기" in p1.inner_text("#tutClose"), "카드 5/5: 메인 버튼 '🚀 게임 시작하기' 표시")
                    check(not p1.is_visible("#tutNext") and not p1.is_visible("#tutSkip"), "카드 5/5: '다음'·'바로 시작' 숨김")
                    check(p1.is_enabled("#tutPrev"), "카드 5/5: '← 이전' 버튼 활성")
                    s5_big_px = float(p1.evaluate("parseFloat(getComputedStyle(document.querySelector('#tutorialModal .tut-slide.active .tut-big')).fontSize)"))
                    check(s5_big_px >= 38, f"카드 5/5 핵심 금액 큰 글씨 (≥38px, 측정 {s5_big_px}px)", s5_big_px)
                    p1.screenshot(path=str(SHOTS / "02c_tutorial_card5.png"))

            # --- 터치 스와이프: 카드 5/5에서 오른쪽 스와이프 → 4/5, 왼쪽 스와이프 → 5/5
            def swipe_tutorial(page, dx):
                page.evaluate("""(dx) => {
                    const vp = document.getElementById('tutViewport');
                    const r = vp.getBoundingClientRect();
                    const x0 = r.left + r.width / 2, y = r.top + r.height / 2;
                    const o = { bubbles: true, cancelable: true, pointerId: 21, isPrimary: true, pointerType: 'touch' };
                    vp.dispatchEvent(new PointerEvent('pointerdown', Object.assign({ clientX: x0, clientY: y }, o)));
                    vp.dispatchEvent(new PointerEvent('pointerup', Object.assign({ clientX: x0 + dx, clientY: y }, o)));
                }""", dx)
            p1.wait_for_timeout(320)
            swipe_tutorial(p1, 160)
            p1.wait_for_function("() => document.querySelector('#tutorialModal .tut-slide.active').dataset.step === '4'", timeout=3000)
            check(p1.inner_text("#tutCount").replace(" ", "") == "4/5", "터치 스와이프 오른쪽 → 카드 4/5", p1.inner_text("#tutCount"))
            p1.wait_for_timeout(320)
            swipe_tutorial(p1, -160)
            p1.wait_for_function("() => document.querySelector('#tutorialModal .tut-slide.active').dataset.step === '5'", timeout=3000)
            check(p1.inner_text("#tutCount").replace(" ", "") == "5/5", "터치 스와이프 왼쪽 → 카드 5/5", p1.inner_text("#tutCount"))
            p1.wait_for_timeout(320)
            swipe_tutorial(p1, -160)
            p1.wait_for_timeout(150)
            check(p1.inner_text("#tutNow").strip() == "5", "마지막 카드 5/5에서 왼쪽 스와이프해도 5/5 유지")

            # --- 카드 1/5로 점(탭) 클릭 이동 → '바로 시작'으로 닫기
            p1.click("#tutDots .tut-dot[data-step='1']")
            p1.wait_for_function("() => document.querySelector('#tutorialModal .tut-slide.active').dataset.step === '1'", timeout=3000)
            check(p1.locator("#tutorialModal .tut-slide.active").get_attribute("data-step") == "1", "진행 점 클릭 → 카드 1/5로 바로 이동")
            p1.click("#tutSkip")
            p1.wait_for_function("() => document.getElementById('tutorialModal').classList.contains('hidden')")
            # ? 버튼으로 다시 열기 → 카드 1/5부터 · ✕ 로 닫기
            p1.click("#btnTutorial")
            p1.wait_for_selector("#tutorialModal:not(.hidden)", timeout=3000)
            check(p1.inner_text("#tutCount").replace(" ", "") == "1/5", "? 버튼으로 다시 열면 카드 1/5부터")
            p1.click("#tutX")
            p1.wait_for_function("() => document.getElementById('tutorialModal').classList.contains('hidden')")
            p1.wait_for_function("() => document.getElementById('tutorialModal').classList.contains('hidden')")
            p1.wait_for_selector("#viewGame:not(.hidden)")
            p1.wait_for_function("() => document.querySelectorAll('#cards .pcard').length === 5")
            check(p1.inner_text("#myTokens").strip() == "500,000", "게임 시작: 내 잔액 500,000원")
            cards = p1.text_content("#cards")
            check(cards.count("500,000") >= 5 and "PLAYING" in cards, "5명 카드 500,000원·PLAYING")
            check(p1.locator("#btnStop1").count() == 0 and p1.locator("#btnStop2").count() == 0, "기존 STOP 1·2 버튼 제거 — 버튼은 단일 중앙 액션 버튼 하나")
            check(p1.locator("#btnAction").count() == 1, "단일 중앙 액션 버튼(#btnAction) 존재")
            check(p1.get_attribute("#btnAction", "data-mode") == "spin" and p1.is_enabled("#btnAction"), "게임 시작: 단일 버튼 SPIN 모드로 활성")
            check("SPIN" in p1.inner_text("#btnAction") and "-5,000원" in p1.inner_text("#btnAction"), "대기 버튼 라벨: SPIN (-5,000원)")
            check("STOP 1 · 느림" in p1.inner_text("#tag1") and "STOP 2 · 빠름" in p1.inner_text("#tag2"), "릴 아래 태그에 1번 느림 · 2번 빠름 표시")
            check("🔒 RANDOM" in p1.inner_text(".reel-tag.lock"), "3번 슬롯 🔒 RANDOM 표시")
            check(p1.is_visible("#storageNotice"), "메모리 모드 안내 표시 (Redis 미연결)")
            box_idle = p1.locator("#btnAction").bounding_box()
            p1.screenshot(path=str(SHOTS / "03_game_start.png"))

            # --- 뺏기: 김철수(나)가 「이영희」를 타이밍으로 고르고 이영희에게서 +200,000원
            #     1·2번은 STOP 타이밍 선택이라 3번 슬롯(뺏기 확률+대상 선택)용 random 만 큐에 넣습니다.
            #     이영희 잔액을 500,000원으로 패치해 200,000원 뺏기가 그대로 보이도록 함
            t_patch(room, {"1": {"tokens": 500000}})
            p1.wait_for_function("() => document.querySelector('.pcard[data-seat=\"1\"]').textContent.includes('500,000')", timeout=5000)
            t_queue([0.0, 0.0])
            p1.click("#btnAction")
            wait_action_mode(p1, "stop1", True)
            wait_text(p1, "#myTokens", "495,000")
            check(True, "SPIN 클릭 → -5,000원 (500,000→495,000)")
            check(p1.get_attribute("#btnAction", "data-mode") == "stop1", "같은 버튼이 같은 자리에서 STOP 1 모드로 전환 (data-mode=stop1)")
            check("STOP 1" in p1.inner_text("#btnAction") and "고정" in p1.inner_text("#btnAction"), "STOP 1 라벨·'지금 중앙 글자로 고정!' 안내")
            check(p1.is_visible("#reel1.spinning") and p1.is_visible("#reel1.stepping"), "1번 슬롯 회전 중 (연속 드럼 rAF)")
            check(not p1.is_visible("#reel2.spinning") and not p1.is_visible("#reel3.spinning"), "2·3번 슬롯은 아직 회전 전")
            check(p1.evaluate("document.getElementById('reel1').dataset.stepMs") == "400", "1번 릴 속도 = 400ms/글자 (0.40s · 빠릿하게 읽기 편함)")
            check(p1.evaluate("document.getElementById('reel2').dataset.stepMs") == "320", "2번 릴 속도 = 320ms/글자 (1번보다 한 단계 빠름)")
            check(p1.evaluate("document.getElementById('reel3').dataset.stepMs") == "85", "3번 릴 속도 = 85ms/글자 (랜덤 고속)")
            check(p1.evaluate("document.getElementById('reel1').dataset.drum") == "raf", "1번 릴 드럼 = rAF 연속 회전 스트립")
            pitch1 = float(p1.evaluate("document.getElementById('reel1').dataset.pitch"))
            check(48 <= pitch1 <= 56, "드럼 글자 셀 높이 48–56px 범위 (측정 " + f"{pitch1:.0f}px)", pitch1)
            box_stop1 = p1.locator("#btnAction").bounding_box()
            check(boxes_close(box_idle, box_stop1), "STOP 1 모드에서도 버튼 위치·크기 동일 (같은 자리)", {"idle": box_idle, "stop1": box_stop1})

            # 연속 드럼 검증: 회전 중 스트립이 매 프레임 translate3d 로 연속 이동 (이산 글자 스왑 아님)
            motion1 = sample_strip_transforms(p1, 1, 240)
            vals1 = [m["v"] for m in motion1 if m["v"] is not None]
            tr_ok = len(motion1) >= 4 and all(str(m["tr"]).startswith("translate3d(") for m in motion1)
            uniq1 = len(set(round(v, 2) for v in vals1))
            down1 = sum(1 for a, b in zip(vals1, vals1[1:]) if b > a)
            check(tr_ok and uniq1 >= 5 and down1 >= max(1, int(len(vals1) * 0.8)),
                  "1번 릴 스트립이 매 프레임 translate3d(0, y, 0)로 연속 글라이드",
                  {"frames": len(vals1), "unique": uniq1, "down_steps": down1})

            # 실제 글자 전환 간격 측정 — 1번 릴 ≈ 400ms
            iv1 = measure_reel_interval(p1, 1, timeout_ms=6000)
            check(iv1 is not None and 320 <= iv1 <= 520, "1번 릴 실제 글자 전환 간격 ≈ 400ms (측정 " + (f"{iv1:.0f}" if iv1 else "timeout") + "ms)", iv1)
            picked1 = click_action_when_center(p1, 1, "이")
            check(picked1, "1번 릴 중앙에 '이'가 온 순간 같은 버튼 클릭 → char='이' 전송")
            wait_action_mode(p1, "stop2", True)
            check(p1.inner_text("#sym1").strip() == "이", "STOP 1 → 보낸 글자 '이'가 1번 슬롯에 그대로 고정", p1.inner_text("#sym1"))
            check(not p1.is_visible("#reel1.spinning") and p1.is_visible("#reel1.stopped"), "1번 슬롯 정지")
            log1 = wait_settle_log(p1)
            s1 = analyze_settle(log1, pitch1)
            check(s1["ok"], "STOP 1 → 중앙 글자에 오버슈트 후 스프링 안착(200ms)해 정확한 셀에 정렬", s1)
            check(not p1.evaluate("document.getElementById('reel1').classList.contains('settling')"), "STOP 1 안착 완료 후 settling 클래스 해제")
            check(p1.evaluate("document.getElementById('reel1').dataset.center") == "이", "안착 후 중앙 고정 글자 dataset.center = '이'")
            check(p1.evaluate("getComputedStyle(document.getElementById('sym1')).opacity") == "1", "안착 후 최종 글자 심볼 표시")
            check(p1.evaluate("getComputedStyle(document.getElementById('strip1')).display") == "none", "안착 후 드럼 스트립 숨김")
            check(p1.get_attribute("#btnAction", "data-mode") == "stop2" and "STOP 2" in p1.inner_text("#btnAction"), "같은 버튼이 STOP 2 모드로 전환")
            check(p1.is_visible("#reel2.spinning") and p1.is_visible("#reel2.stepping"), "2번 슬롯 회전 중 (연속 드럼 rAF)")
            box_stop2 = p1.locator("#btnAction").bounding_box()
            check(boxes_close(box_idle, box_stop2), "STOP 2 모드에서도 버튼 위치·크기 동일 (같은 자리)", {"idle": box_idle, "stop2": box_stop2})

            motion2 = sample_strip_transforms(p1, 2, 220)
            vals2 = [m["v"] for m in motion2 if m["v"] is not None]
            uniq2 = len(set(round(v, 2) for v in vals2))
            down2 = sum(1 for a, b in zip(vals2, vals2[1:]) if b > a)
            check(all(str(m["tr"]).startswith("translate3d(") for m in motion2) and uniq2 >= 5 and down2 >= max(1, int(len(vals2) * 0.8)),
                  "2번 릴 스트립도 매 프레임 translate3d로 연속 글라이드",
                  {"frames": len(vals2), "unique": uniq2, "down_steps": down2})

            # 실제 글자 전환 간격 측정 — 2번 릴 ≈ 320ms (1번보다 한 단계 빠름)
            iv2 = measure_reel_interval(p1, 2, timeout_ms=4500)
            check(iv2 is not None and 240 <= iv2 <= 430, "2번 릴 실제 글자 전환 간격 ≈ 320ms (측정 " + (f"{iv2:.0f}" if iv2 else "timeout") + "ms)", iv2)
            check(iv1 is not None and iv2 is not None and iv2 < iv1 * 0.90, "2번 릴이 1번 릴보다 확실히 빠름 (320ms < 400ms)", {"reel1": iv1, "reel2": iv2})
            arm_reel3_decel_probe(p1)
            picked2 = click_action_when_center(p1, 2, "영")
            check(picked2, "2번 릴 중앙에 '영'이 온 순간 같은 버튼 클릭 → char='영' 전송")
            wait_action_mode(p1, "wait3", False)
            check("🔒 3번 랜덤 정지 중" in p1.inner_text("#btnAction") and p1.is_disabled("#btnAction"), "3번 슬롯 차례: 버튼이 '🔒 3번 랜덤 정지 중…' 잠금 상태")
            box_wait3 = p1.locator("#btnAction").bounding_box()
            check(boxes_close(box_idle, box_wait3), "3번 랜덤 대기 중에도 버튼 위치·크기 동일 (같은 자리)", {"idle": box_idle, "wait3": box_wait3})
            check(p1.inner_text("#sym2").strip() == "영", "STOP 2 → 보낸 글자 '영'이 2번 슬롯에 그대로 고정", p1.inner_text("#sym2"))
            pitch2 = float(p1.evaluate("document.getElementById('reel2').dataset.pitch"))
            # 3번 릴 자동 정지가 600ms 로 빨라져 STOP 2 직후 바로 확인합니다(낙관적 즉시 반영).
            check(p1.is_visible("#reel3.spinning") and p1.is_visible("#reel3.fast"), "3번 슬롯 고속 랜덤 회전 중 (연속 드럼 rAF)")
            check(p1.evaluate("document.getElementById('reel3').dataset.drum") == "raf", "3번 릴도 rAF 연속 드럼 회전")
            # 3번 릴 기록 시작: 빠른 연속 회전 → 서버 지정 글자로 오버슈트 스프링 안착 검증
            # (매 프레임 스트립 translate 값 + 그 프레임에 실제로 중앙 셀에 그려진 글자(cellSym)까지 기록)
            p1.evaluate("""(k) => {
                const reel = document.getElementById('reel' + k);
                const strip = document.getElementById('strip' + k);
                const log = [];
                const t0 = performance.now();
                window.__r3log = log;
                const rec = (ts) => {
                  const tr = strip ? strip.style.transform : '';
                  const m = /translate3d\(\s*0(?:px)?\s*,\s*(-?[\d.]+)px/.exec(tr || '');
                  const raw = m ? parseFloat(m[1]) : null;
                  const pitch = parseFloat(reel.dataset.pitch || '56');
                  let cellSym = null, cellIdx = null;
                  if (raw !== null && strip) {
                    const j = Math.round(-raw / pitch);
                    cellIdx = j;
                    if (j >= 0 && j < strip.children.length) cellSym = strip.children[j].textContent;
                  }
                  log.push({ t: (ts != null ? ts : performance.now()) - t0, v: raw,
                    spinning: reel.classList.contains('spinning'), settling: reel.classList.contains('settling'),
                    stopped: reel.classList.contains('stopped'), center: reel.dataset.center,
                    cellIdx: cellIdx, cellSym: cellSym, stripLen: strip ? strip.children.length : 0 });
                  if (performance.now() - t0 < 2600) requestAnimationFrame(rec);
                };
                requestAnimationFrame(rec);
            }""", 3)
            check("이영" in p1.inner_text("#resultBanner") and "강탈 찬스" in p1.inner_text("#resultBanner"), "타이밍 선택 「이영」 → 2매치 텐션 배너")
            check(p1.locator("#btnStop3").count() == 0, "3번 슬롯은 STOP 버튼 없음(랜덤)")
            log2 = wait_settle_log(p1)
            s2 = analyze_settle(log2, pitch2)
            check(s2["ok"], "STOP 2 → 중앙 글자에 오버슈트 후 스프링 안착(200ms)해 정확한 셀에 정렬", s2)
            # --- 3번 릴 감속 정지 중(안착 전)에는 결과 연출·배너·버튼·토큰이 아직 공개되지 않아야 합니다.
            wait_reel3_settling(p1)
            hold_snap = reel3_hold_snapshot(p1)
            check(hold_snap["reel3Settling"] and hold_snap["reel3Stopped"],
                  "3번 릴 감속 정지 시작: settling+stopped 상태로 서서히 굴러가는 중", hold_snap)
            check("강탈 찬스" in hold_snap["banner"] and "뺏기" not in hold_snap["banner"],
                  "감속 중 결과 배너 스포일러 없음 — 아직 2매치 텐션 배너 유지", hold_snap["banner"])
            check(hold_snap["btnMode"] == "wait3" and hold_snap["btnDisabled"],
                  "감속 중 버튼은 SPIN 복귀 전 잠금(wait3) 유지", {"mode": hold_snap["btnMode"], "disabled": hold_snap["btnDisabled"]})
            check(hold_snap["stealToastHidden"] and not hold_snap["cabinetSteal"],
                  "감속 중 강탈 배지·is-steal 네온 연출은 아직 숨김", hold_snap)
            check(hold_snap["myTokens"] == "495,000", "감속 중 내 잔액은 아직 495,000원 (+200,000원 미반영)", hold_snap["myTokens"])
            check("500,000" in hold_snap["victimCard"] and "-200,000" not in hold_snap["victimCard"],
                  "감속 중 피해자 카드는 아직 500,000원 (-200,000원 델타 미반영)", hold_snap["victimCard"])
            check("뺏기" not in hold_snap["feed"], "감속 중 라이브 피드에도 결과 스포일러 없음", hold_snap["feed"][-120:])
            check("뺏기" not in hold_snap["meCard"] and "+200,000" not in hold_snap["meCard"],
                  "감속 중 리더보드 내 카드에 +200,000원 델타 미표시", hold_snap["meCard"])
            p1.wait_for_function("() => document.getElementById('resultBanner').textContent.includes('뺏기')", timeout=8000)
            steal_t0 = time.time()
            # ---- 뺏기 연출(공격자): is-steal 네온 플래시 · 떠오르는 강탈 배지 · 리더보드 강조 팝
            check(p1.evaluate("document.getElementById('cabinet').classList.contains('is-steal')"),
                  "뺏기 연출: 캐비닛 is-steal 바이올렛/시안 네온 플래시 활성")
            check(p1.evaluate("document.getElementById('machine').classList.contains('is-steal')"),
                  "뺏기 연출: 머신 is-steal 쉐이크 상태 활성")
            check(p1.evaluate("getComputedStyle(document.getElementById('cabinet')).animationName.includes('stealCabinetGlow')"),
                  "뺏기 연출: 캐비닛 stealCabinetGlow 네온 글로우 애니메이션 적용")
            check(p1.evaluate("getComputedStyle(document.getElementById('machine')).animationName.includes('stealShake')"),
                  "뺏기 연출: 머신 @keyframes stealShake 적용")
            toast_visible = p1.is_visible("#stealToast")
            toast_txt = p1.inner_text("#stealToast") if toast_visible else ""
            check(toast_visible and "😈" in toast_txt and "이영희" in toast_txt and "+200,000원 강탈!" in toast_txt,
                  "뺏기 연출: 떠오르는 강탈 배지 '😈 이영희 → +200,000원 강탈!' 표시", toast_txt)
            check(p1.evaluate("getComputedStyle(document.getElementById('stealToast')).position === 'absolute'"),
                  "강탈 배지는 캐비닛 위에 떠 있는 absolute 오버레이")
            check(p1.evaluate("""() => {
                const b = document.getElementById('btnAction');
                const r = b.getBoundingClientRect();
                const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
                return !!(el && (el === b || b.contains(el)));
            }"""), "강탈 배지가 SPIN 버튼을 가리지 않음 (버튼 중심 hit-test = #btnAction)")
            check(p1.evaluate("document.querySelector('.pcard[data-seat=\"0\"]').classList.contains('steal-gain')"),
                  "리더보드 강조: 공격자 김철수 카드 steal-gain 팝")
            check(p1.evaluate("document.querySelector('.pcard[data-seat=\"1\"]').classList.contains('steal-loss')"),
                  "리더보드 강조: 피해자 이영희 카드 steal-loss 팝")
            gain_badge = p1.text_content('.pcard[data-seat="0"] .p-delta.plus') or ""
            loss_badge = p1.text_content('.pcard[data-seat="1"] .p-delta.minus') or ""
            check("+200,000원" in gain_badge, "리더보드 강조: 공격자 +200,000원 이득 배지", gain_badge)
            check("-200,000원" in loss_badge, "리더보드 강조: 피해자 -200,000원 손실 배지", loss_badge)
            check(p1.inner_text("#sym3").strip() == "희", "3번 슬롯 감속 정지 후 → '희'")
            p1.wait_for_function("() => { const l = window.__r3log; return !!(l && l.length > 0 && l[l.length - 1].t >= 2580); }", timeout=4500)
            r3log = p1.evaluate("window.__r3log")
            pitch3 = float(p1.evaluate("document.getElementById('reel3').dataset.pitch"))
            cells3 = float(p1.evaluate("document.getElementById('reel3').dataset.cells"))
            cycle3 = pitch3 * cells3
            r3 = analyze_reel3_log(r3log, pitch3, cycle3)
            check(r3["ok"], "3번 릴: 연속 고속 회전 → 서버 지정 '희'로 감속 정지(easeOut 시작 속도 일치 + 미세 오버슈트 단일 복귀) 안착", r3)
            r3_motion = analyze_reel3_motion(r3log, pitch3, cycle3)
            check(r3_motion["ok"], f"3번 릴 물리 연속성: 회전→감속 속도 급증 없음(첫 감속 프레임 {r3_motion.get('first_ratio')}×v0) · 단조 감속 · {r3_motion.get('overshoot_px')}px 한 번만 복귀", r3_motion)
            check(r3_motion.get("first_ratio") is not None and r3_motion["first_ratio"] <= 1.05,
                  f"3번 릴 감속 시작 속도 연속: 첫 감속 프레임 {r3_motion.get('first_vel')}px/s ≤ 회전 속도 {r3_motion.get('v0')}px/s × 1.05 (비율 {r3_motion.get('first_ratio')})", r3_motion)
            check(r3_motion.get("monotonic") and r3_motion.get("dir_changes") == 1 and 1.5 <= (r3_motion.get("overshoot_px") or 0) <= 5.5,
                  f"3번 릴 안착: 속도 단조 감소({r3_motion.get('first_pos_vel')}→{r3_motion.get('last_pos_vel')}px/s) · {r3_motion.get('overshoot_px')}px 오버슈트 · 진동 없이 1회 복귀(방향 전환 {r3_motion.get('dir_changes')}회)", r3_motion)
            r3_cells = analyze_reel3_cells(r3log, "희")
            check(r3_cells["ok"], f"3번 릴 무한 드럼·글자 튐 없음: settling {r3_cells['settling_frames']}프레임 모두 스트립 범위 안(벗어남 {r3_cells['oob_frames']}회, 스트립 {r3_cells['strip_len']}칸) · 안착 직전 마지막 프레임 중앙 셀 글자 '{r3_cells['last_cell_sym']}' = 최종 '희' (교체 없음)", r3_cells)
            r3_probe_raw = read_reel3_decel(p1)
            r3_probe = analyze_decel_probe(r3_probe_raw, 800, 1000, 4)
            check(r3_probe["ok"], f"3번 릴 감속 정지: 2매치(쫄깃·4~5칸) 프리픽스 「이영」 → 약 900ms에 걸쳐 점점 느려지며 안착 (측정 {r3_probe.get('decel_ms')}ms · 경계 {r3_probe.get('symbol_changes')}회 · 속도 {r3_probe.get('start_speed')}→{r3_probe.get('late_speed')}px/s)", r3_probe)
            check(r3_probe.get("btn_at_land") == "spin" and "뺏기" in str(r3_probe.get("banner_at_land")),
                  "결과 공개는 릴이 박히는 순간 — 안착 프레임에 버튼 SPIN 해제·결과 배너 표시", r3_probe)
            check(r3_probe.get("no_swap") and r3_probe.get("in_bounds"),
                  f"3번 릴 감속 프로브: 스트립 범위 이탈 0회 · 안착 직전 settling 프레임 중앙 글자 '{r3_probe.get('last_settling_sym')}' = #sym3 '{r3_probe.get('sym3')}' (튐 없음)", r3_probe)
            check(r3_probe.get("click_to_land_ms") is not None and 1000 <= r3_probe["click_to_land_ms"] <= 1500,
                  f"STOP 2 클릭 → 3번 릴 안착까지 총 시간이 짧아짐(0.3초 자동 정지 + 0.9초 감속 ≈ 1.25s): 측정 {r3_probe.get('click_to_land_ms')}ms", r3_probe)
            check(r3["decel_ms"] is not None and 800 <= r3["decel_ms"] <= 1000 and 4 <= r3["settle_symbols"] <= 7,
                  f"3번 릴 감속 주행 시간 {r3['decel_ms']}ms · 감속 중 글자 경계 {r3['settle_symbols']}칸 통과(4~5칸)", r3)
            check(p1.evaluate("document.getElementById('reel3').dataset.center") == "희" and not p1.evaluate("document.getElementById('reel3').classList.contains('settling')"), "3번 릴 안착 완료, 중앙 고정 글자 dataset.center = '희'")
            check(p1.inner_text("#myTokens").strip() == "695,000", "뺏기: 내 잔액 500,000-5,000+200,000 = 695,000원")
            check("이영희에게서 +200,000원" in p1.inner_text("#resultBanner"), "결과 배너: 이영희에게서 +200,000원 뺏기")
            wait_action_mode(p1, "spin", True)
            check("SPIN" in p1.inner_text("#btnAction") and "-5,000원" in p1.inner_text("#btnAction"), "결과 후 같은 버튼이 SPIN 모드로 복귀 (SPIN → STOP 1 → STOP 2 → SPIN)")
            b_card = p1.text_content('.pcard[data-seat="1"]')
            check("300,000" in b_card and "-200,000원" in b_card, "이영희 카드 300,000원 · -200,000원 델타", b_card)
            feed = p1.inner_text("#feed")
            check("뺏기" in feed and "이영희" in feed, "활동 피드에 뺏기 기록")
            p1.screenshot(path=str(SHOTS / "04_steal.png"))
            p1.wait_for_function("() => document.getElementById('stealToast').classList.contains('hidden')", timeout=6000)
            toast_elapsed = time.time() - steal_t0
            check(1.0 <= toast_elapsed <= 3.2, f"강탈 배지가 약 1.6초 후 자동 해제 (측정 {toast_elapsed:.2f}s)", toast_elapsed)
            check(p1.evaluate("!document.getElementById('cabinet').classList.contains('is-steal') && !document.getElementById('machine').classList.contains('is-steal')"),
                  "is-steal 네온 플래시·쉐이크가 약 1.5초 후 자동 해제")

            # --- 다른 기기(이영희)를 미리 열어 두고, 잭팟이 터질 때 방 전체 실시간 경고를 확인
            ctx2 = new_mobile_ctx()
            ctx2.add_init_script("localStorage.setItem('tigerSlotClientId','c2'); localStorage.setItem('tigerSlotName','이영희');")
            p2 = ctx2.new_page()
            p2.on("console", lambda m: errors.append("console: " + m.text) if m.type == "error" else None)
            p2.on("pageerror", lambda e: errors.append("pageerror: " + str(e)))
            p2.goto(f"{BASE}/?room={room}", wait_until="domcontentloaded")
            p2.wait_for_selector("#tutorialModal:not(.hidden)", timeout=6000)
            p2.click("#tutSkip")
            p2.wait_for_selector("#viewGame:not(.hidden)")
            p2.wait_for_function("() => document.getElementById('myTokens').textContent.trim() === '300,000'")
            check(True, "다른 기기(이영희): 튜토리얼 1회 표시 후 내 잔액 300,000원 반영")
            check("695,000" in p2.text_content('.pcard[data-seat="0"]'), "다른 기기에서도 김철수 695,000원 실시간 반영")
            p2.wait_for_timeout(600)
            check(p2.evaluate("document.getElementById('stolenAlert').classList.contains('hidden') && !document.getElementById('cabinet').classList.contains('is-stolen')"),
                  "피해자 기기: 초기 로드 시 과거 뺏기 로그는 재생하지 않음(털림 경고·is-stolen 숨김)")
            # 3번 릴 감속 정지(약 1.25초) 동안 다른 기기의 상대 잭팟 경고(3.2초)가 먼저 끝날 수 있으므로
            # 경고가 뜨고 사라지는 순간의 DOM 을 MutationObserver 로 기록해 둡니다.
            p2.evaluate("""() => {
                const el = document.getElementById('rivalJackpotAlert');
                const cab = document.getElementById('cabinet');
                window.__rivalLog = [];
                const rec = () => {
                    const vis = !el.classList.contains('hidden');
                    const last = window.__rivalLog[window.__rivalLog.length - 1];
                    if (vis) {
                        if (!last || last.state !== 'show') {
                            window.__rivalLog.push({ state: 'show', t: performance.now(), text: el.textContent,
                                pos: getComputedStyle(el).position, cabinet: cab.classList.contains('is-rival-jackpot'),
                                overlayHidden: document.getElementById('jackpotOverlay').classList.contains('hidden') });
                        }
                    } else if (last && last.state === 'show') {
                        window.__rivalLog.push({ state: 'hide', t: performance.now(), cabinet: cab.classList.contains('is-rival-jackpot') });
                    }
                };
                new MutationObserver(rec).observe(el, { attributes: true, attributeFilter: ['class'] });
                new MutationObserver(rec).observe(cab, { attributes: true, attributeFilter: ['class'] });
                rec();
                const sa = document.getElementById('stolenAlert');
                window.__stolenLog = [];
                const recStolen = () => {
                    const vis = !sa.classList.contains('hidden');
                    const last = window.__stolenLog[window.__stolenLog.length - 1];
                    if (vis) {
                        if (!last || last.state !== 'show') window.__stolenLog.push({ state: 'show', t: performance.now(), text: sa.textContent });
                    } else if (last && last.state === 'show') {
                        window.__stolenLog.push({ state: 'hide', t: performance.now() });
                    }
                };
                new MutationObserver(recStolen).observe(sa, { attributes: true, attributeFilter: ['class'] });
                recStolen();
                const vf = document.getElementById('stealVictimFlash');
                window.__flashLog = [];
                const recFlash = () => {
                    const on = vf.classList.contains('flash');
                    const last = window.__flashLog[window.__flashLog.length - 1];
                    if (on) {
                        if (!last || last.state !== 'show') window.__flashLog.push({ state: 'show', t: performance.now(), pos: getComputedStyle(vf).position });
                    } else if (last && last.state === 'show') {
                        window.__flashLog.push({ state: 'hide', t: performance.now() });
                    }
                };
                new MutationObserver(recFlash).observe(vf, { attributes: true, attributeFilter: ['class'] });
                recFlash();
            }""")

            # --- 잭팟: 김철수 「김철수」를 타이밍으로 고르기 → +2,000,000원
            t_queue([0.01])  # 3번 슬롯: 내 이름 앞2글자 일치 → 잭팟 10%
            p1.click("#btnAction")
            wait_action_mode(p1, "stop1", True)
            wait_text(p1, "#myTokens", "690,000")
            picked1 = click_action_when_center(p1, 1, "김")
            check(picked1, "1번 릴 중앙에 '김'이 온 순간 같은 버튼 클릭")
            wait_action_mode(p1, "stop2", True)
            check(p1.inner_text("#sym1").strip() == "김", "STOP 1 → '김' 고정")
            arm_reel3_decel_probe(p1)
            picked2 = click_action_when_center(p1, 2, "철")
            check(picked2, "2번 릴 중앙에 '철'이 온 순간 같은 버튼 클릭")
            wait_action_mode(p1, "wait3", False)
            check(p1.inner_text("#sym2").strip() == "철", "STOP 2 → '철' 고정")
            check("내 이름 앞 2글자 일치" in p1.inner_text("#resultBanner"), "내 이름 앞2글자 일치 안내")
            # --- 잭팟도 3번 릴 감속 정지가 끝나 박히기 전까지는 오버레이·팡파르·배너·버튼 해제를 보류합니다.
            wait_reel3_settling(p1)
            jp_snap = reel3_hold_snapshot(p1)
            check(jp_snap["jackpotHidden"] and "잭팟" not in jp_snap["banner"] and "내 이름 앞 2글자 일치" in jp_snap["banner"],
                  "잭팟 감속 중 스포일러 없음 — JACKPOT 오버레이·결과 배너는 아직 숨김, 텐션 배너 유지",
                  {"banner": jp_snap["banner"], "hidden": jp_snap["jackpotHidden"]})
            check(jp_snap["btnMode"] == "wait3" and jp_snap["btnDisabled"],
                  "잭팟 감속 중 버튼은 SPIN 복귀 전 잠금(wait3) 유지", {"mode": jp_snap["btnMode"], "disabled": jp_snap["btnDisabled"]})
            check(jp_snap["myTokens"] == "690,000" and "2,000,000" not in jp_snap["meCard"],
                  "잭팟 감속 중 내 잔액·카드는 아직 690,000원 (+2,000,000원 미반영)", {"tokens": jp_snap["myTokens"], "card": jp_snap["meCard"]})
            check("잭팟" not in jp_snap["feed"], "잭팟 감속 중 라이브 피드에도 스포일러 없음", jp_snap["feed"][-120:])
            p1.wait_for_function("() => document.getElementById('resultBanner').textContent.includes('잭팟')", timeout=8000)
            jp_probe = analyze_decel_probe(read_reel3_decel(p1), 800, 1000, 4)
            check(jp_probe["ok"], f"잭팟 감속 정지: 「김철」 프리픽스 → 약 900ms에 걸쳐 점점 느려지며 안착 (측정 {jp_probe.get('decel_ms')}ms · 경계 {jp_probe.get('symbol_changes')}회 · 속도 {jp_probe.get('start_speed')}→{jp_probe.get('late_speed')}px/s)", jp_probe)
            check(jp_probe.get("no_swap") and jp_probe.get("in_bounds") and jp_probe.get("click_to_land_ms") is not None and 1000 <= jp_probe["click_to_land_ms"] <= 1500,
                  f"잭팟 릴: 스트립 범위 이탈 0회 · 안착 직전 글자 '{jp_probe.get('last_settling_sym')}' = #sym3 '{jp_probe.get('sym3')}' (튐 없음) · STOP 2 → 안착 {jp_probe.get('click_to_land_ms')}ms", jp_probe)
            check(jp_probe.get("btn_at_land") == "spin" and "잭팟" in str(jp_probe.get("banner_at_land")),
                  "잭팟 연출·배너·SPIN 해제는 릴 안착 프레임에 동시에 공개", jp_probe)
            # ---- 잭팟 풀 연출: 오버레이 롤링 카운트·is-jackpot·셰이크·골드 플래시·코인 캔버스
            p1.wait_for_selector("#jackpotOverlay:not(.hidden)", timeout=3000)
            check("🎰 JACKPOT!!" in p1.inner_text("#jackpotOverlay .jackpot-card") and p1.inner_text("#jpName").strip() == "김철수",
                  "잭팟 오버레이 카드 표시: 🎰 JACKPOT!! · 플레이어 이름 김철수")
            mid_text = p1.inner_text("#jpAmount")
            mid_val = int("".join(ch for ch in mid_text if ch.isdigit()) or "0")
            check(0 <= mid_val < 2000000, f"롤링 카운트 진행 중간값이 2,000,000 미만 (측정 {mid_text})", mid_text)
            check(p1.evaluate("getComputedStyle(document.getElementById('jpAmount')).fontVariantNumeric.includes('tabular-nums')"),
                  "롤링 카운터 숫자 고정폭(tabular-nums)")
            check(p1.evaluate("document.getElementById('cabinet').classList.contains('is-jackpot')"), "캐비닛 is-jackpot 상태 활성")
            check(p1.evaluate("document.getElementById('machine').classList.contains('is-jackpot')"), "스테이지/머신 is-jackpot 상태 활성")
            check(p1.evaluate("getComputedStyle(document.getElementById('machine')).animationName.includes('jackpotShake')"),
                  "머신에 @keyframes jackpotShake 셰이크 적용")
            check(p1.evaluate("getComputedStyle(document.getElementById('cabinet')).animationName.includes('jackpotCabinetGlow')"),
                  "캐비닛 골드/크림슨 펄스 애니메이션 적용")
            check(p1.evaluate("document.getElementById('goldFlash').classList.contains('flash')"), "골드 풀스크린 플래시 발동")
            check(p1.evaluate("document.getElementById('fxCanvas').dataset.active") == "1", "코인·컨페티 캔버스 파티클 시작(data-active=1)")
            p1.wait_for_function("() => Number(document.getElementById('fxCanvas').dataset.frames) > 0", timeout=2000)
            frames1 = int(p1.evaluate("document.getElementById('fxCanvas').dataset.frames"))
            p1.wait_for_timeout(240)
            frames2 = int(p1.evaluate("document.getElementById('fxCanvas').dataset.frames"))
            check(frames2 > frames1, "코인·컨페티 캔버스가 rAF로 계속 프레임 렌더링", {"before": frames1, "after": frames2})
            check(p1.evaluate("""() => {
                const c = document.getElementById('fxCanvas');
                const g = c.getContext('2d');
                if (!c.width || !c.height) return false;
                const d = g.getImageData(0, 0, c.width, c.height).data;
                for (let i = 3; i < d.length; i += 4) { if (d[i] > 0) return true; }
                return false;
            }"""), "캔버스에 실제 코인·컨페티 픽셀이 그려짐")
            # 오버레이가 열려 있는 동안(자동 닫힘 3.2초 전) 스크린샷 후 즉시 탭/클릭 닫기
            p1.evaluate("window.scrollTo(0, 0)")
            p1.screenshot(path=str(SHOTS / "05_jackpot.png"))
            p1.click("#jackpotOverlay .jackpot-card")
            p1.wait_for_function("() => document.getElementById('jackpotOverlay').classList.contains('hidden')", timeout=2000)
            check(p1.evaluate("!document.getElementById('cabinet').classList.contains('is-jackpot') && !document.getElementById('machine').classList.contains('is-jackpot')"),
                  "탭/클릭 즉시 잭팟 오버레이 닫힘 · is-jackpot 상태 해제")
            check(p1.evaluate("document.getElementById('fxCanvas').dataset.active") == "0", "닫힘 즉시 캔버스 파티클 정지(data-active=0)")
            check(p1.evaluate("""() => {
                const c = document.getElementById('fxCanvas');
                const g = c.getContext('2d');
                if (!c.width || !c.height) return false;
                const d = g.getImageData(0, 0, c.width, c.height).data;
                for (let i = 3; i < d.length; i += 4) { if (d[i] > 0) return false; }
                return true;
            }"""), "캔버스가 완전히 비워져 잔상 없음")
            check(p1.inner_text("#sym3").strip() == "수", "3번 슬롯 '수' → 「김철수」 완성")
            check(p1.inner_text("#myTokens").strip() == "2,690,000", "잭팟: 695,000-5,000+2,000,000 = 2,690,000원")
            check("+2,000,000원" in p1.inner_text(".pcard.me"), "내 카드에 +2,000,000원 델타 배지")
            feed = p1.inner_text("#feed")
            check("잭팟" in feed and "2,000,000원" in feed, "활동 피드에 잭팟 기록 (+2,000,000원)")
            wait_action_mode(p1, "spin", True)
            check(p1.locator("#btnAction").bounding_box() == box_idle or boxes_close(p1.locator("#btnAction").bounding_box(), box_idle), "결과 후에도 버튼이 원래 자리·크기 그대로")
            PREVIEW.parent.mkdir(parents=True, exist_ok=True)
            # 미리보기에서는 메모리 모드 안내를 잠시 숨기고 게임 화면만 담습니다(안내 표시 자체는 위에서 이미 확인).
            p1.evaluate("document.getElementById('storageNotice').classList.add('hidden')")
            p1.evaluate("document.fonts.ready.then(() => true)")
            p1.wait_for_timeout(60)
            p1.screenshot(path=str(PREVIEW))
            check(PREVIEW.exists() and PREVIEW.stat().st_size > 20000, "모바일 미리보기 스크린샷 저장: downloads/eunjinland-preview.png")
            p1.screenshot(path=str(SHOTS / "05b_jackpot_after_dismiss.png"))

            # --- 다른 기기(이영희): 방 전체 잭팟 폭발 경고 배너 + 캐비닛 골드 펄스
            p2.wait_for_function("() => window.__rivalLog && window.__rivalLog.some(x => x.state === 'show')", timeout=8000)
            rival_log1 = p2.evaluate("window.__rivalLog")
            rshow = next(x for x in rival_log1 if x["state"] == "show")
            alert_txt = rshow["text"]
            check("🚨" in alert_txt and "김철수" in alert_txt and "잭팟 폭발!!" in alert_txt and "+2,000,000원" in alert_txt,
                  "다른 플레이어 화면: 실시간 '🚨 김철수 잭팟 폭발!! +2,000,000원' 경고 배너", alert_txt)
            check(rshow["pos"] == "fixed", "상대 잭팟 경고 배너가 화면 상단에 고정(fixed) 표시", rshow["pos"])
            check(rshow["cabinet"], "다른 플레이어 화면 캐비닛도 골드 펄스(is-rival-jackpot) 활성", rshow)
            check(rshow["overlayHidden"], "다른 사람의 잭팟에는 내 롤링 오버레이가 뜨지 않음", rshow)
            if p2.evaluate("() => !document.getElementById('rivalJackpotAlert').classList.contains('hidden')"):
                p2.screenshot(path=str(SHOTS / "05c_rival_jackpot_alert.png"))
            p2.wait_for_function("() => document.getElementById('rivalJackpotAlert').classList.contains('hidden')", timeout=7000)
            p2.wait_for_function("() => window.__rivalLog && window.__rivalLog.some(x => x.state === 'hide')", timeout=2000)
            rival_log2 = p2.evaluate("window.__rivalLog")
            rhide = next(x for x in rival_log2 if x["state"] == "hide")
            rival_ms = rhide["t"] - rshow["t"]
            check(2500 <= rival_ms <= 4300, f"상대 잭팟 경고·캐비닛 골드 펄스가 약 3.2초 후 자동 해제 (측정 {rival_ms / 1000:.2f}s)", rival_ms)
            check(not rhide["cabinet"] and not p2.evaluate("document.getElementById('cabinet').classList.contains('is-rival-jackpot')"),
                  "자동 해제 후 상대 캐비닛 is-rival-jackpot 해제", rhide)
            p2.wait_for_function("() => document.querySelector('.pcard[data-seat=\"0\"]').textContent.includes('2,690,000')", timeout=5000)
            kim_card = p2.text_content('.pcard[data-seat="0"]')
            check("2,690,000" in kim_card, "다른 기기에서도 김철수 2,690,000원 실시간 반영", kim_card)
            # --- 피해자 연출: 김철수가 다시 이영희에게서 20 뺏기 → 이영희 기기(p2)에 털림 경고·화면 틴트·is-stolen
            ok1, ok2 = spin_pick(p1, "이", "영", [0.0, 0.0])
            check(ok1 and ok2, "피해자 테스트 스핀: 김철수가 타이밍으로 「이」「영」 선택")
            p1.wait_for_function("() => document.getElementById('resultBanner').textContent.includes('뺏기')", timeout=8000)
            check(p1.is_visible("#stealToast") and "이영희" in p1.inner_text("#stealToast"),
                  "공격자 화면에도 강탈 배지 재표시")
            p2.wait_for_selector("#stolenAlert:not(.hidden)", timeout=8000)
            stolen_t0 = time.time()
            stolen_txt = p2.inner_text("#stolenAlert")
            check("😱" in stolen_txt and "김철수" in stolen_txt and "200,000원" in stolen_txt and "털렸어요!!" in stolen_txt,
                  "피해자 기기: '😱 김철수한테 200,000원 털렸어요!!' 경고 배너", stolen_txt)
            check(p2.evaluate("getComputedStyle(document.getElementById('stolenAlert')).position === 'fixed'"),
                  "피해자 경고 배너가 화면 상단에 고정(fixed) 표시")
            check(p2.evaluate("document.getElementById('cabinet').classList.contains('is-stolen')"),
                  "피해자 기기: 캐비닛 is-stolen 크림슨 상태 활성")
            check(p2.evaluate("document.getElementById('machine').classList.contains('is-stolen')"),
                  "피해자 기기: 머신 is-stolen 쉐이크 상태 활성")
            check(p2.evaluate("getComputedStyle(document.getElementById('machine')).animationName.includes('stolenShake')"),
                  "피해자 기기: 머신 @keyframes stolenShake 적용")
            check(p2.evaluate("getComputedStyle(document.getElementById('cabinet')).animationName.includes('stolenCabinetGlow')"),
                  "피해자 기기: 캐비닛 stolenCabinetGlow 크림슨 펄스 적용")
            flash_log = p2.evaluate("window.__flashLog")
            flash_shows = [x for x in flash_log if x["state"] == "show"]
            check(len(flash_shows) >= 1 and flash_shows[0].get("pos") == "fixed",
                  "피해자 기기: 붉은 화면 틴트 #stealVictimFlash 발동 (1.25초 플래시 — DOM 관찰 기록)", flash_log)
            stolen_show = next((x for x in (p2.evaluate("window.__stolenLog") or []) if x["state"] == "show"), None)
            check(bool(flash_shows) and bool(stolen_show) and abs(flash_shows[0]["t"] - stolen_show["t"]) < 120,
                  "피해자 기기: 털림 경고 배너와 붉은 틴트가 같은 순간 동시 발동",
                  {"flash_t": flash_shows[0]["t"] if flash_shows else None, "alert_t": stolen_show["t"] if stolen_show else None})
            check(p2.evaluate("getComputedStyle(document.getElementById('stealVictimFlash')).position === 'fixed'"),
                  "피해자 화면 틴트는 전체 화면 fixed 오버레이")
            check(p2.evaluate("document.querySelector('.pcard[data-seat=\"1\"]').classList.contains('is-stolen')"),
                  "피해자 기기: 내 카드 is-stolen 강조")
            check(p2.inner_text("#myTokens").strip() == "100,000" and p1.inner_text("#myTokens").strip() == "2,885,000",
                  "피해자 테스트 후 잔액: 이영희 100,000원 · 김철수 2,885,000원",
                  {"victim": p2.inner_text("#myTokens"), "attacker": p1.inner_text("#myTokens")})
            p2.screenshot(path=str(SHOTS / "05d_stolen_victim.png"))
            p2.wait_for_function("() => document.getElementById('stolenAlert').classList.contains('hidden')", timeout=6000)
            p2.wait_for_function("() => window.__stolenLog && window.__stolenLog.some(x => x.state === 'hide')", timeout=2000)
            slog = p2.evaluate("window.__stolenLog")
            sshow = next(x for x in slog if x["state"] == "show")
            shide = next(x for x in slog if x["state"] == "hide")
            stolen_elapsed = (shide["t"] - sshow["t"]) / 1000.0
            check(2.3 <= stolen_elapsed <= 4.2, f"피해자 털림 경고가 약 2.8초 후 자동 해제 (기록 {stolen_elapsed:.2f}s)", stolen_elapsed)
            check(p2.evaluate("!document.getElementById('cabinet').classList.contains('is-stolen') && !document.getElementById('machine').classList.contains('is-stolen') && !document.querySelector('.pcard[data-seat=\"1\"]').classList.contains('is-stolen')"),
                  "피해자 is-stolen 셰이크·카드 강조 자동 해제")
            ctx2.close()

            # --- 게임 오버 & 우승: 내 토큰 5 → 미스 스핀 → 0 → GAME OVER, 마지막 생존 한지민 우승
            print("■ B. 게임 오버·우승·새 게임 리셋")
            t_patch(room, {
                "0": {"tokens": 5000},
                "1": {"tokens": 0, "status": "gameover"},
                "2": {"tokens": 0, "status": "gameover"},
                "3": {"tokens": 0, "status": "gameover"},
                "4": {"tokens": 50000, "status": "playing"},
            })
            p1.wait_for_function("() => document.getElementById('myTokens').textContent.trim() === '5,000'", timeout=5000)
            check(True, "상태 패치 반영: 내 잔액 5,000원 (다음 폴링)")
            ok1, ok2 = spin_pick(p1, "김", "철", [0.5, 0.2])  # 「김철」 타이밍 선택 → 3번 슬롯 💎 미스
            check(ok1 and ok2, "게임 오버 스핀: 타이밍으로 「김」「철」 선택")
            p1.wait_for_selector("#endedModal:not(.hidden)", timeout=8000)
            wait_text(p1, "#endedWinner", "한지민")
            check("한지민" in p1.text_content("#endedWinner") and "50,000" in p1.text_content("#endedWinner"), "잔액 0원 → GAME OVER · 마지막 생존 한지민 우승 (50,000원)", p1.text_content("#endedWinner"))
            check("GAME OVER" in p1.inner_text("#reelOverlay"), "슬롯 위 GAME OVER 오버레이")
            check("게임 종료" in p1.inner_text("#endedTitle"), "게임 종료 모달 제목")
            check(p1.locator("#endedStats .es-row").count() == 5, "결과 모달에 5명 순위")
            check(p1.locator("#endedVoucher.hidden").count() == 1, "10,000,000원 달성 없는 종료 → 우승 교환권 없음 (숨김)")
            p1.screenshot(path=str(SHOTS / "06_ended.png"))
            p1.click("#btnEndedReset")
            p1.wait_for_selector("#viewLobby:not(.hidden)", timeout=6000)
            p1.wait_for_function("() => document.getElementById('lobbySub').textContent.includes('READY 0/5명')")
            check(p1.inner_text("#lobbySub").strip() == "READY 0/5명 · 5/5자리", "🔄 새 게임 → 로비 복귀, 전원 미READY")
            check(p1.locator("#seats .seat:not(.empty)").count() == 5, "로비에 5명 유지")
            p1.screenshot(path=str(SHOTS / "07_lobby_after_reset.png"))
            ctx1.close()

            # ======================================================= B. 2명 시작·게임 중 초대 합류·초대 링크 복사
            print("■ B. 2명 시작(🚀 게임 시작) · 🔗 초대 링크 복사 · ?room= 게임 중 초대 합류")
            two = "e2e_two"
            ctxa = new_mobile_ctx()
            ctxa.grant_permissions(["clipboard-read", "clipboard-write"])
            pa = ctxa.new_page()
            pa.on("console", lambda m: errors.append("console: " + m.text) if m.type == "error" else None)
            pa.on("pageerror", lambda e: errors.append("pageerror: " + str(e)))
            pa.goto(f"{BASE}/?room={two}", wait_until="domcontentloaded")
            pa.wait_for_selector("#viewJoin:not(.hidden)")
            check("2~5명이면 바로 시작" in pa.inner_text("#viewJoin"), "입장 카피: 2~5명이면 바로 시작")
            check(pa.is_visible("#btnInvite") and pa.get_attribute("#btnInvite", "aria-label") == "초대 링크 복사", "헤더에 🔗 초대 링크 복사 버튼 표시")
            pa.fill("#nameInput", "유재석")
            pa.click("#btnJoin")
            pa.wait_for_selector("#viewLobby:not(.hidden)")
            wait_text(pa, "#seats", "유재석")
            check(pa.inner_text("#lobbySub").strip() == "READY 0/1명 · 1/5자리", "1명 대기실: READY 0/1명 · 1/5자리", pa.inner_text("#lobbySub"))
            check(pa.locator("#btnStart.hidden").count() == 1, "1명일 때는 🚀 게임 시작 버튼 숨김")
            check("최소 2명부터 시작" in pa.inner_text("#lobbyHint"), "1명 대기실 힌트: 최소 2명부터 시작 안내", pa.inner_text("#lobbyHint"))
            check(pa.is_visible("#btnCopy2") and "🔗 초대 링크 복사" in pa.inner_text("#btnCopy2"), "대기실에 '🔗 초대 링크 복사' 버튼 표시")

            # 두 번째 플레이어 입장(API) → 2명이면 🚀 게임 시작 (N명) 버튼 등장
            r = api(two, "c2", "join", name="노홍철")
            check(r.get("ok") and r["room"]["players"][-1]["name"] == "노홍철", "노홍철 입장(API)")
            pa.wait_for_function("() => !document.getElementById('btnStart').classList.contains('hidden')", timeout=5000)
            check(pa.inner_text("#btnStart").strip() == "🚀 게임 시작 (2명)" and pa.is_enabled("#btnStart"), "2명 입장 → '🚀 게임 시작 (2명)' 버튼 활성", pa.inner_text("#btnStart"))
            check(pa.inner_text("#lobbySub").strip() == "READY 0/2명 · 2/5자리", "2명 대기실: READY 0/2명 · 2/5자리", pa.inner_text("#lobbySub"))
            check("🚀 게임 시작 (2명)" in pa.inner_text("#lobbyHint"), "2명 대기실 힌트: 모두 READY 또는 🚀 게임 시작 안내", pa.inner_text("#lobbyHint"))
            pa.screenshot(path=str(SHOTS / "19_lobby_2players.png"))

            # 초대 링크 복사 (대기실 버튼 · 헤더 버튼) → ?room=e2e_two 링크가 클립보드에 복사됨
            pa.click("#btnCopy2")
            pa.wait_for_function("() => !document.getElementById('toast').classList.contains('hidden') && document.getElementById('toast').textContent.includes('초대 링크')", timeout=3000)
            copied = pa.evaluate("navigator.clipboard.readText()")
            check(copied == f"{BASE}/?room={two}", "대기실 '🔗 초대 링크 복사' → 현재 방 초대 링크 클립보드 복사", copied)
            pa.wait_for_timeout(150)
            pa.click("#btnInvite")
            pa.wait_for_timeout(150)
            copied2 = pa.evaluate("navigator.clipboard.readText()")
            check(copied2 == f"{BASE}/?room={two}", "헤더 '🔗 초대' 버튼으로도 같은 초대 링크 복사", copied2)

            # 🚀 게임 시작 (2명) 클릭 → READY 없이도 2명 게임 시작 + 튜토리얼 카드 1/5
            pa.click("#btnStart")
            pa.wait_for_selector("#tutorialModal:not(.hidden)", timeout=6000)
            check(pa.locator("#tutorialModal .tut-slide.active").get_attribute("data-step") == "1" and pa.inner_text("#tutCount").replace(" ", "") == "1/5",
                  "2명 게임 시작 → 튜토리얼 카드 1/5 자동 표시")
            pa.click("#tutSkip")
            pa.wait_for_selector("#viewGame:not(.hidden)")
            pa.wait_for_function("() => document.querySelectorAll('#cards .pcard').length === 2", timeout=6000)
            check(pa.inner_text("#myTokens").strip() == "500,000" and "500,000" in pa.text_content('#cards .pcard[data-seat="1"]'),
                  "2명 게임 시작: 두 플레이어 500,000원 지급", pa.inner_text("#myTokens"))
            check("바로 시작! 2명 게임 시작" in pa.inner_text("#feed"), "피드에 '🚀 유재석 님이 바로 시작! 2명 게임 시작' 로그", pa.inner_text("#feed"))

            # 2명 게임에서도 스핀·판정이 정상 동작 (1·2번 풀이 2명 이름 글자)
            ok1, ok2 = spin_pick(pa, "유", "재", [0.5, 0.2])  # 자신의 앞 2글자 → 3번 슬롯 미스 💎
            check(ok1 and ok2, "2명 게임: 타이밍으로 「유」「재」 STOP 선택")
            pa.wait_for_function("() => document.getElementById('resultBanner').textContent.includes('무득')", timeout=8000)
            check(pa.inner_text("#myTokens").strip() == "495,000" and pa.inner_text("#sym1").strip() == "유" and pa.inner_text("#sym2").strip() == "재",
                  "2명 게임: 스핀 -5,000원(500,000→495,000) · 3번 랜덤 미스 판정", pa.inner_text("#myTokens"))

            # 게임 중 초대 링크(?room=...)로 3번째 플레이어 합류
            ctxb = new_mobile_ctx()
            pb = ctxb.new_page()
            pb.on("console", lambda m: errors.append("console: " + m.text) if m.type == "error" else None)
            pb.on("pageerror", lambda e: errors.append("pageerror: " + str(e)))
            pb.goto(f"{BASE}/?room={two}", wait_until="domcontentloaded")
            pb.wait_for_selector("#viewJoin:not(.hidden)")
            pb.wait_for_timeout(500)
            check("🎮 현재 2명 게임 진행 중! 닉네임 입력하면 바로 합류해요" in pb.inner_text("#joinStatus"),
                  "게임 중 ?room= 초대 링크: 합류 안내 문구 표시", pb.inner_text("#joinStatus"))
            check(pb.locator("#tutorialModal.hidden").count() == 1, "게임 중 합류 화면에서는 튜토리얼이 가리지 않음")
            check(pb.is_disabled("#btnJoin"), "닉네임 입력 전에는 합류 버튼 비활성")
            pb.fill("#nameInput", "강하늘")
            check(pb.is_enabled("#btnJoin") and "합류" in pb.inner_text("#btnJoin"), "3글자 닉네임 입력 → '🎮 지금 바로 합류하기' 버튼 활성", pb.inner_text("#btnJoin"))
            pb.screenshot(path=str(SHOTS / "20_midgame_join_card.png"))
            pb.click("#btnJoin")
            pb.wait_for_selector("#viewGame:not(.hidden)", timeout=6000)
            pb.wait_for_function("() => document.querySelectorAll('#cards .pcard').length === 3", timeout=6000)
            check(pb.locator("#tutorialModal.hidden").count() == 1, "게임 중 합류 → 튜토리얼 없이 바로 라이브 게임 진입")
            check(pb.inner_text("#myTokens").strip() == "500,000", "게임 중 합류자 시드머니 500,000원 지급", pb.inner_text("#myTokens"))
            check("강하늘" in pb.text_content("#cards") and "PLAYING" in pb.text_content('#cards .pcard[data-seat="2"]'), "합류자 카드 PLAYING · 500,000원")
            pb.wait_for_function("() => document.getElementById('feed').textContent.includes('🎉 강하늘 님이 게임에 합류했어요!')", timeout=5000)
            check(True, "라이브 피드에 '🎉 강하늘 님이 게임에 합류했어요!'")
            pb.wait_for_timeout(320)
            pb.screenshot(path=str(SHOTS / "21_midgame_joined.png"))
            # 기존 플레이어 화면에도 3명 반영
            pa.wait_for_function("() => document.querySelectorAll('#cards .pcard').length === 3", timeout=6000)
            check("강하늘" in pa.text_content("#cards") and "🎉 강하늘 님이 게임에 합류했어요!" in pa.inner_text("#feed"), "기존 플레이어 화면에도 합류자·피드 실시간 반영")

            # 합류자 스핀: -5,000원 · 1번 릴 글자 풀에 합류자 이름('강') 포함 · 타이밍 선택으로 '강·하' 고정
            pb.click("#btnAction")
            pb.wait_for_function("() => document.getElementById('btnAction').dataset.mode === 'stop1'", timeout=5000)
            pb.wait_for_function("() => document.getElementById('myTokens').textContent.trim() === '495,000'", timeout=5000)
            check(True, "합류자 SPIN → -5,000원 (500,000→495,000)")
            pb.wait_for_function("() => document.getElementById('strip1').textContent.includes('강')", timeout=3000)
            check("강" in pb.text_content("#strip1"), "합류자 이름 첫 글자 '강'이 1번 릴 글자 풀에 포함")
            picked1 = click_action_when_center(pb, 1, "강")
            check(picked1, "합류자 이름 첫 글자 '강'을 타이밍으로 STOP 1")
            wait_action_mode(pb, "stop2", True)
            check(pb.inner_text("#sym1").strip() == "강", "1번 릴 '강' 고정", pb.inner_text("#sym1"))
            picked2 = click_action_when_center(pb, 2, "하")
            check(picked2, "합류자 이름 둘째 글자 '하'를 타이밍으로 STOP 2")
            wait_action_mode(pb, "wait3", False)
            check(pb.inner_text("#sym2").strip() == "하", "2번 릴 '하' 고정", pb.inner_text("#sym2"))
            pb.wait_for_function("() => document.getElementById('btnAction').dataset.mode === 'spin' && !document.getElementById('btnAction').disabled", timeout=12000)
            check(pb.inner_text("#sym1").strip() == "강" and pb.inner_text("#sym2").strip() == "하", "합류자 이름 글자로 스핀 완료")

            # 2명 자동 시작(둘 다 READY) + 0원 게임 오버 → 최후 생존 우승 (API 흐름)
            twoapi = "e2e_twoapi"
            api(twoapi, "a1", "join", name="김철수")
            api(twoapi, "a2", "join", name="이영희")
            r = api(twoapi, "a1", "ready", ready=True)
            check(r["room"]["phase"] == "lobby", "2명 중 1명만 READY → 아직 대기실")
            r = api(twoapi, "a2", "ready", ready=True)
            check(r["room"]["phase"] == "playing" and (r.get("result") or {}).get("playerCount") == 2 and r["room"]["players"][0]["tokens"] == 500000
                  and r["room"]["log"][0]["text"] == "🎉 2명 모두 READY! 게임 시작 — 각자 500,000원 지급!",
                  "2명 모두 READY → 자동 게임 시작 (2명 · 500,000원)", r["room"]["log"][0])
            t_patch(twoapi, {"0": {"tokens": 5000}})
            api(twoapi, "a1", "spin")
            api(twoapi, "a1", "stop1", char="김")
            api(twoapi, "a1", "stop2", char="철")
            time.sleep(0.36)
            t_queue([0.5, 0.2])
            r = api(twoapi, "a1", "stop3")
            check(r["you"]["status"] == "gameover" and r["room"]["phase"] == "ended" and r["room"]["winner"] == "이영희" and r["room"]["voucher"] is None,
                  "2명 게임: 0원 게임 오버 → 마지막 생존자 이영희 우승", {"phase": r["room"]["phase"], "winner": r["room"]["winner"]})
            try:
                urllib.request.urlopen(urllib.request.Request(BASE + "/api/game", data=json.dumps({"room": twoapi, "clientId": "a3", "action": "join", "name": "늦은자"}).encode("utf-8"), headers={"Content-Type": "application/json"}, method="POST"), timeout=10)
                late_status, late_body = 200, {}
            except urllib.error.HTTPError as e:
                late_status, late_body = e.code, json.loads(e.read().decode("utf-8"))
            check(late_status == 409 and late_body.get("error") == "game_ended", "종료된 방 입장 → 409 game_ended", late_body)
            ctxa.close()
            ctxb.close()

            # ======================================================= C. 1인 봇 테스트
            print("■ C. 1인 봇 채우기 (🧪 테스트용 봇 채우기) — 혼자서 전체 흐름")
            ctx3 = new_mobile_ctx()
            p3 = ctx3.new_page()
            p3.on("console", lambda m: errors.append("console: " + m.text) if m.type == "error" else None)
            p3.on("pageerror", lambda e: errors.append("pageerror: " + str(e)))
            solo = "e2e_solo"
            p3.goto(f"{BASE}/?room={solo}", wait_until="domcontentloaded")
            p3.wait_for_selector("#viewJoin:not(.hidden)")
            p3.fill("#nameInput", "유재석")
            p3.click("#btnJoin")
            p3.wait_for_selector("#viewLobby:not(.hidden)")
            wait_text(p3, "#seats", "유재석")
            check(p3.is_visible("#btnFillBots"), "혼자 대기실: 🧪 테스트용 봇 채우기 버튼 보임")
            check("테스트용 봇 채우기 (1인 테스트)" in p3.inner_text("#btnFillBots"), "버튼 문구 확인")
            p3.screenshot(path=str(SHOTS / "08_lobby_bots_button.png"))

            p3.click("#btnFillBots")
            wait_text(p3, "#seats", "김철수")
            seats_txt = p3.text_content("#seats")
            check(all(n in seats_txt for n in ["김철수", "이영희", "박민수", "최지우"]), "봇 4명: 김철수·이영희·박민수·최지우", seats_txt)
            check(seats_txt.count("🤖 봇 · READY") == 4, "봇 4명 자동 READY 표시")
            check(p3.inner_text("#lobbySub").strip() == "READY 4/5명 · 5/5자리", "봇 4명 자동 READY → READY 4/5명 (내가 누르면 시작)")
            check(not p3.is_visible("#btnFillBots"), "5명 채워지면 봇 버튼 숨김")
            p3.screenshot(path=str(SHOTS / "09_lobby_with_bots.png"))

            p3.click("#btnReady")
            p3.wait_for_selector("#tutorialModal:not(.hidden)", timeout=6000)
            check("은진랜드 게임 방법" in p3.inner_text("#tutorialModal"), "봇과 함께 시작 → 5장 카드 튜토리얼 자동 표시")
            p3.click("#tutSkip")
            p3.wait_for_selector("#viewGame:not(.hidden)")
            p3.wait_for_function("() => document.querySelectorAll('#cards .pcard').length === 5")
            check(p3.inner_text("#myTokens").strip() == "500,000" and "PLAYING" in p3.text_content("#cards"), "봇 포함 5명 PLAYING · 500,000원")

            # 봇 이영희(seat2)에게서 뺏기 — 타이밍으로 「이」「영」 선택 (봇 잔액 500,000원에서 200,000원 뺏기 → 300,000원 생존)
            ok1, ok2 = spin_pick(p3, "이", "영", [0.0, 0.0])
            check(ok1 and ok2, "봇 뺏기 스핀: 타이밍으로 「이」「영」 선택")
            p3.wait_for_function("() => document.getElementById('resultBanner').textContent.includes('뺏기')", timeout=8000)
            solo_toast = p3.inner_text("#stealToast") if p3.is_visible("#stealToast") else ""
            check("😈" in solo_toast and "이영희" in solo_toast and "+200,000원 강탈!" in solo_toast,
                  "봇 뺏기에서도 강탈 배지 표시 (+200,000원)", solo_toast)
            p3.click("#stealToast")
            p3.wait_for_function("() => document.getElementById('stealToast').classList.contains('hidden')", timeout=1500)
            check(True, "강탈 배지를 탭하면 즉시 닫힘")
            check(p3.inner_text("#myTokens").strip() == "695,000", "봇 이영희 잔액 500,000원에서 200,000원 뺏기 → 내 잔액 695,000원")
            e_card = p3.text_content('.pcard[data-seat="2"]')
            check("300,000" in e_card and "-200,000원" in e_card and "PLAYING" in e_card, "봇 이영희 500,000→300,000원 · 한 번 뺏기로는 게임 오버 아님", e_card)
            p3.screenshot(path=str(SHOTS / "10_solo_steal_bot.png"))

            # 내가 게임 오버 → 봇만 남음 → 게임 종료(봇 1위)
            t_patch(solo, {"0": {"tokens": 5000}})
            p3.wait_for_function("() => document.getElementById('myTokens').textContent.trim() === '5,000'", timeout=5000)
            ok1, ok2 = spin_pick(p3, "유", "재", [0.5, 0.2])  # 내 이름 앞2글자 「유재」 → 3번 슬롯 💎 미스 → 0원 GAME OVER
            check(ok1 and ok2, "솔로 게임 오버 스핀: 타이밍으로 「유」「재」 선택")
            p3.wait_for_selector("#endedModal:not(.hidden)", timeout=8000)
            check("GAME OVER" in p3.inner_text("#reelOverlay"), "내 잔액 0원 → GAME OVER")
            check("봇 1위" in p3.inner_text("#endedTitle"), "남은 생존자가 봇뿐 → 게임 종료(봇 1위)", p3.inner_text("#endedTitle"))
            check("김철수" in p3.text_content("#endedWinner") and "500,000" in p3.text_content("#endedWinner"), "봇 중 최다 잔액 김철수 1위 표시 (500,000원)", p3.text_content("#endedWinner"))
            p3.screenshot(path=str(SHOTS / "11_solo_ended.png"))
            p3.click("#btnEndedReset")
            p3.wait_for_selector("#viewLobby:not(.hidden)", timeout=6000)
            check(p3.locator("#seats .seat:not(.empty)").count() == 1, "새 게임 리셋 → 봇 제거, 나만 남음")
            check(p3.is_visible("#btnFillBots"), "리셋 후 봇 채우기 버튼 다시 표시")
            p3.screenshot(path=str(SHOTS / "12_lobby_after_solo_reset.png"))
            ctx3.close()

            # ======================================================= C2. 데스크톱 레이아웃
            print("■ C2. 데스크톱 레이아웃")
            droom = "e2e_desk"
            for cid, name in [("c1", "김철수"), ("c2", "이영희"), ("c3", "박민수"), ("c4", "최지우"), ("c5", "한지민")]:
                api(droom, cid, "join", name=name)
            r = api(droom, "c1", "start")
            check(r["room"]["phase"] == "playing", "데스크톱 확인용 방 시작")
            ctxd = browser.new_context(viewport={"width": 1280, "height": 900}, locale="ko-KR")
            ctxd.add_init_script("localStorage.setItem('tigerSlotClientId','c1'); localStorage.setItem('tigerSlotName','김철수');")
            pd = ctxd.new_page()
            pd.goto(f"{BASE}/?room={droom}", wait_until="domcontentloaded")
            pd.wait_for_selector("#tutorialModal:not(.hidden)", timeout=6000)
            pd.click("#tutSkip")
            pd.wait_for_selector("#viewGame:not(.hidden)")
            pd.wait_for_function("() => document.querySelectorAll('#cards .pcard').length === 5")
            pd.evaluate("document.getElementById('storageNotice').classList.add('hidden')")
            pd.evaluate("document.fonts.ready.then(() => true)")
            pd.wait_for_timeout(250)
            mbox = pd.locator("#machine").bounding_box()
            cbox = pd.locator("#cards").bounding_box()
            fbox = pd.locator("#feed").bounding_box()
            mcenter = (mbox["x"] + mbox["width"] / 2) if mbox else -1
            check(bool(mbox) and abs(mcenter - 640) < 48, "데스크톱: 슬롯 머신이 메인 스테이지 정중앙 배치", {"machine": mbox, "center_x": mcenter})
            check(bool(mbox and cbox and fbox) and cbox["x"] < mbox["x"] and fbox["x"] > mbox["x"] + mbox["width"],
                  "데스크톱: 리더보드(좌) · 머신(중앙) · 라이브 피드(우) 3단 배치", {"cards": cbox, "machine": mbox, "feed": fbox})

            # 데스크톱 미리보기: 잭팟 한 번 연출한 뒤 저장 (같은 단일 버튼으로 타이밍 선택)
            t_queue([0.01])
            pd.click("#btnAction")
            wait_action_mode(pd, "stop1", True)
            check(click_action_when_center(pd, 1, "김"), "데스크톱: 1번 릴 '김' 타이밍 클릭")
            wait_action_mode(pd, "stop2", True)
            check(click_action_when_center(pd, 2, "철"), "데스크톱: 2번 릴 '철' 타이밍 클릭")
            wait_action_mode(pd, "wait3", False)
            pd.wait_for_function("() => document.getElementById('resultBanner').textContent.includes('잭팟')", timeout=8000)
            jackpot_t0 = time.time()
            pd.wait_for_selector("#jackpotOverlay:not(.hidden)", timeout=3000)
            check(pd.inner_text("#jpName").strip() == "김철수", "데스크톱: 잭팟 오버레이·플레이어 이름 표시")
            # 스핀 후 재렌더로 메모리 모드 안내가 다시 보이므로 미리보기용으로 한 번 더 숨깁니다(표시 여부는 위에서 확인 완료).
            pd.evaluate("document.getElementById('storageNotice').classList.add('hidden')")
            pd.wait_for_timeout(650)
            pd.screenshot(path=str(SHOTS / "13_desktop.png"))
            pd.wait_for_function("() => document.getElementById('jpAmount').textContent.trim() === '+2,000,000원'", timeout=2500)
            check(True, "롤링 카운트 +0원 → +2,000,000원 도달 (약 1.4초)")
            # ---- 자동 닫힘: 클릭 없이 약 3.2초 뒤 오버레이·is-jackpot·캔버스가 스스로 정리
            pd.wait_for_function("() => document.getElementById('jackpotOverlay').classList.contains('hidden')", timeout=6000)
            auto_elapsed = time.time() - jackpot_t0
            check(2.4 <= auto_elapsed <= 5.0, f"잭팟 오버레이가 클릭 없이 약 3.2초 후 자동 닫힘 (측정 {auto_elapsed:.2f}s)", auto_elapsed)
            check(pd.evaluate("!document.getElementById('cabinet').classList.contains('is-jackpot') && !document.getElementById('machine').classList.contains('is-jackpot')"),
                  "자동 닫힘 후 is-jackpot 상태 해제")
            check(pd.evaluate("document.getElementById('fxCanvas').dataset.active") == "0", "자동 닫힘 후 캔버스 파티클 정지(data-active=0)")
            # 데스크톱 미리보기: 잭팟 오버레이가 닫힌 뒤 대시보드 테마의 3단 화면 전체가 보이도록 저장
            pd.evaluate("const sn = document.getElementById('storageNotice'); if (sn) sn.classList.add('hidden');")
            pd.evaluate("document.fonts.ready.then(() => true)")
            pd.wait_for_timeout(120)
            DESKTOP_PREVIEW.parent.mkdir(parents=True, exist_ok=True)
            pd.screenshot(path=str(DESKTOP_PREVIEW))
            check(DESKTOP_PREVIEW.exists() and DESKTOP_PREVIEW.stat().st_size > 20000, "데스크톱 미리보기 스크린샷 저장: downloads/eunjinland-preview-desktop.png")
            ctxd.close()

            # ======================================================= C3. 10,000,000원 달성 즉시 우승 + 우승 교환권
            print("■ C3. 10,000,000원 달성 즉시 우승 — 결과 모달·배너·오버레이·🎡 은진랜드 우승 교환권")
            groom = "e2e_goal"
            for cid, name in [("c1", "김철수"), ("c2", "이영희"), ("c3", "박민수"), ("c4", "최지우"), ("c5", "한지민")]:
                api(groom, cid, "join", name=name)
            r = api(groom, "c1", "start")
            check(r["room"]["phase"] == "playing", "10,000,000원 확인용 방 시작")
            t_patch(groom, {"1": {"tokens": 10000000}})
            r = api(groom, "c5", "leave")
            check(r["room"]["phase"] == "ended" and r["room"]["winner"] == "이영희" and r["room"]["winnerIsBot"] is False,
                  "10,000,000원 달성 즉시 우승: phase=ended · winner 이영희", {"phase": r["room"]["phase"], "winner": r["room"]["winner"]})
            check(r["room"]["log"][0]["text"] == "🏆 이영희 10,000,000원 달성! 최종 우승!", "우승 피드 로그 문구 (10,000,000원)", r["room"]["log"][0])
            voucher = r["room"].get("voucher") or {}
            check(re.match(r"^EUNJIN-[0-9A-F]{4}-[0-9A-F]{4}$", voucher.get("code", "")) is not None,
                  "우승 교환권 발급: EUNJIN-XXXX-XXXX", voucher.get("code"))
            check(voucher.get("title") == "🎡 은진랜드 우승 교환권" and voucher.get("winner") == "이영희" and voucher.get("finalBalance") == 10000000
                  and voucher.get("roomCode") == groom and "KST" in voucher.get("issuedAtKst", ""),
                  "교환권 내용: 제목·우승자·최종 잔액 10,000,000원·방 코드·발급 시각(KST)", voucher)

            ctxg = new_mobile_ctx()
            ctxg.add_init_script("localStorage.setItem('tigerSlotClientId','c1'); localStorage.setItem('tigerSlotName','김철수');")
            pg = ctxg.new_page()
            pg.on("console", lambda m: errors.append("console: " + m.text) if m.type == "error" else None)
            pg.on("pageerror", lambda e: errors.append("pageerror: " + str(e)))
            pg.goto(f"{BASE}/?room={groom}", wait_until="domcontentloaded")
            pg.wait_for_selector("#endedModal:not(.hidden)", timeout=8000)
            gt = pg.inner_text("#endedTitle")
            check("10,000,000원" in gt and "달성 우승" in gt, "다른 사람 화면: 결과 모달 제목에 10,000,000원 달성 우승 축하", gt)
            ew = pg.text_content("#endedWinner")
            check("이영희" in ew and "10,000,000원" in ew and "달성" in ew, "결과 모달에 10,000,000원 달성 우승자·금액 표시", ew)
            check("우승" in pg.inner_text("#resultBanner"), "상단 배너에도 우승 축하 표시", pg.inner_text("#resultBanner"))
            check("10,000,000원" in pg.text_content("#endedStats"), "순위표에도 10,000,000원 달성 우승자 표시", pg.text_content("#endedStats"))
            check(pg.locator("#endedVoucher:not(.hidden)").count() == 1 and "🎡 은진랜드 우승 교환권" in pg.inner_text("#endedVoucher"),
                  "다른 사람 화면에도 우승 교환권 티켓 표시")
            pg.screenshot(path=str(SHOTS / "14_goal_1000man_other.png"))
            ctxg.close()

            ctxw = new_mobile_ctx(permissions=["clipboard-read", "clipboard-write"])
            ctxw.add_init_script("localStorage.setItem('tigerSlotClientId','c2'); localStorage.setItem('tigerSlotName','이영희');")
            pw2 = ctxw.new_page()
            pw2.on("console", lambda m: errors.append("console: " + m.text) if m.type == "error" else None)
            pw2.on("pageerror", lambda e: errors.append("pageerror: " + str(e)))
            pw2.goto(f"{BASE}/?room={groom}", wait_until="domcontentloaded")
            pw2.wait_for_selector("#endedModal:not(.hidden)", timeout=8000)
            wt = pw2.inner_text("#endedTitle")
            check("10,000,000원" in wt and "우승" in wt, "우승자 본인 화면: 10,000,000원 달성 우승!! 축하 모달", wt)
            check("10,000,000원" in pw2.inner_text("#endedWinner") and "돌파" in pw2.inner_text("#endedWinner"), "우승자 화면: 10,000,000원 돌파 축하 문구", pw2.inner_text("#endedWinner"))
            check("1,000만원 달성!" in pw2.inner_text("#reelOverlay"), "우승자 슬롯 오버레이에 1,000만원 달성 표시", pw2.inner_text("#reelOverlay"))
            vtxt = pw2.inner_text("#endedVoucher")
            for kw in ["🎡 은진랜드 우승 교환권", "이영희", "10,000,000원", "10,000,000원+", f"#{groom}", "KST", voucher.get("code", "")]:
                check(kw in vtxt, f"결과 모달 우승 교환권 티켓에 '{kw}' 표시", vtxt)
            check(pw2.locator("#endedVoucher .voucher").count() == 1 and pw2.is_visible("#btnCopyVoucher"), "티켓 스타일 우승 교환권 카드 + 교환권 복사 버튼")
            check(pw2.locator("#endedVoucher .voucher-emblem img").count() == 1 and pw2.evaluate("() => { const i = document.querySelector('#endedVoucher .voucher-emblem img'); return !!(i && i.complete && i.naturalWidth > 0); }"),
                  "우승 교환권 티켓에 마스코트 엠블럼(스탬프) 표시")
            check("📋 교환권 복사" in pw2.inner_text("#btnCopyVoucher"), "교환권 복사 버튼 라벨: 📋 교환권 복사")
            pw2.screenshot(path=str(SHOTS / "15_goal_1000man_winner.png"))
            pw2.click("#btnCopyVoucher")
            pw2.wait_for_function("() => !document.getElementById('toast').classList.contains('hidden') && document.getElementById('toast').textContent.includes('교환권')", timeout=3000)
            clip = pw2.evaluate("() => navigator.clipboard.readText().catch(() => '')")
            check("은진랜드 우승 교환권" in clip and "이영희" in clip and voucher.get("code", "") in clip and "10,000,000원" in clip,
                  "📋 교환권 복사 클릭 → 클립보드에 은진랜드 우승 교환권 텍스트 복사", clip)
            ctxw.close()

            # ======================================================= C4. 0ms 낙관적 즉시 반응 + 순차 백그라운드 동기화
            print("■ C4. 0ms 낙관적 즉시 반응 — /api/game 400ms 지연에도 SPIN→STOP 1→STOP 2 즉시 반응·순차 동기화")
            oroom = "e2e_opt"
            for cid, name in [("c1", "김철수"), ("c2", "이영희"), ("c3", "박민수"), ("c4", "최지우"), ("c5", "한지민")]:
                api(oroom, cid, "join", name=name)
            r = api(oroom, "c1", "start")
            check(r["room"]["phase"] == "playing", "0ms 반응 확인용 방 시작")

            ctxo = new_mobile_ctx()
            ctxo.add_init_script("localStorage.setItem('tigerSlotClientId','c1'); localStorage.setItem('tigerSlotName','김철수');")
            po = ctxo.new_page()
            po.on("console", lambda m: errors.append("console: " + m.text) if m.type == "error" else None)
            po.on("pageerror", lambda e: errors.append("pageerror: " + str(e)))
            po.goto(f"{BASE}/?room={oroom}", wait_until="domcontentloaded")
            po.wait_for_selector("#tutorialModal:not(.hidden)", timeout=6000)
            po.click("#tutSkip")
            po.wait_for_selector("#viewGame:not(.hidden)")
            po.wait_for_function("() => document.querySelectorAll('#cards .pcard').length === 5")
            po.wait_for_function("() => document.getElementById('myTokens').textContent.trim() === '500,000'")

            # --- 터치 지연 제거(touch-action: manipulation)
            ta = po.evaluate("getComputedStyle(document.getElementById('btnAction')).touchAction")
            check(ta == "manipulation", "액션 버튼에 touch-action: manipulation 적용 (모바일 탭 지연 제거)", ta)

            # --- 폰트: 업권현황 대시보드와 동일한 Paperlogy
            ff_body = po.evaluate("getComputedStyle(document.body).fontFamily")
            ff_btn = po.evaluate("getComputedStyle(document.getElementById('btnAction')).fontFamily")
            ff_sym = po.evaluate("getComputedStyle(document.getElementById('sym1')).fontFamily")
            check("Paperlogy" in ff_body and "Paperlogy" in ff_btn and "Paperlogy" in ff_sym,
                  "본문·버튼·릴 글자가 모두 Paperlogy 폰트", {"body": ff_body[:40], "btn": ff_btn[:40], "reel": ff_sym[:40]})
            page_html = po.content()
            check("Chakra Petch" not in page_html and "Pretendard" not in page_html, "이전 폰트(Chakra Petch·Pretendard) 참조 제거")
            po.evaluate("document.fonts.ready.then(() => true)")
            fonts_loaded = po.evaluate("Array.from(document.fonts).filter(f => f.family.replace(/[\"']/g, '') === 'Paperlogy' && f.status === 'loaded').length")
            check(fonts_loaded >= 1, f"Paperlogy 웹폰트 실제 로드됨 (로드된 굵기 {fonts_loaded}종)", fonts_loaded)

            # --- 업권현황 라이트 대시보드 테마
            bg = po.evaluate("getComputedStyle(document.body).backgroundColor")
            check(bg == "rgb(241, 245, 249)", "페이지 배경 = 업권현황 라이트 #f1f5f9", bg)
            hdr_bg = po.evaluate("getComputedStyle(document.querySelector('.hdr')).backgroundImage")
            check("18, 38, 78" in hdr_bg and "28, 61, 122" in hdr_bg, "헤더 = 업권현황 네이비(#12264e → #1c3d7a) 브랜드 바", hdr_bg[:90])
            card_bg = po.evaluate("getComputedStyle(document.querySelector('.pcard:not(.me)')).backgroundColor")
            check(card_bg == "rgb(255, 255, 255)", "리더보드 카드 = 화이트 패널(#ffffff)", card_bg)
            me_border = po.evaluate("getComputedStyle(document.querySelector('.pcard.me')).borderColor")
            check(me_border == "rgb(29, 78, 216)", "내 카드 = 대시보드 블루(#1d4ed8) 강조", me_border)
            cab_bg = po.evaluate("getComputedStyle(document.getElementById('cabinet')).backgroundImage")
            check("29, 39, 64" in cab_bg or "18, 26, 46" in cab_bg, "슬롯 캐비닛은 딥네이비·크롬 메탈 그대로 유지", cab_bg[:90])

            # --- 서버 응답을 400ms 인위적으로 늦춥니다.
            t_delay(400)
            try:
                # 1) SPIN 탭 → 서버 응답 전(동기 0ms)에 버튼 STOP 1 + 1번 릴 회전 + 토큰 95
                r1 = po.evaluate("""() => {
                    const b = document.getElementById('btnAction');
                    const t0 = performance.now();
                    b.click();
                    return {
                      ms: performance.now() - t0,
                      mode: b.dataset.mode,
                      spinning1: document.getElementById('reel1').classList.contains('spinning'),
                      tokens: document.getElementById('myTokens').textContent.trim(),
                      label: b.textContent,
                    };
                }""")
                check(r1["mode"] == "stop1" and r1["spinning1"] and r1["tokens"] == "495,000" and "STOP 1" in r1["label"] and r1["ms"] < 120,
                      "SPIN 탭 동기 즉시(" + f"{r1['ms']:.1f}ms" + ") STOP 1 전환·1번 릴 회전·-5,000원(495,000) — 서버 응답 대기 없음", r1)

                # 아직 서버에는 반영 전(지연 400ms 중) → 화면이 서버보다 먼저(낙관적) 움직였음을 확인
                srv0 = http_json(f"/__test__/room?room={oroom}")["raw"]
                srv0_me = next(p for p in srv0["players"] if p["seat"] == 0)
                check(srv0_me["tokens"] == 500000 and srv0_me["spin"] is None,
                      "탭 직후 서버 상태는 아직 이전(잔액 500,000원·스핀 없음) — 화면이 0ms 앞서 반영", {"tokens": srv0_me["tokens"], "spin": srv0_me["spin"]})

                # 2) STOP 1 탭(동기 0ms) → STOP 2 전환·1번 고정·2번 회전
                r2 = po.evaluate("""() => {
                    const b = document.getElementById('btnAction');
                    const t0 = performance.now();
                    const ch1 = document.getElementById('reel1').dataset.center;
                    b.click();
                    return {
                      ms: performance.now() - t0,
                      mode: b.dataset.mode,
                      sym1: document.getElementById('sym1').textContent.trim(),
                      ch1: ch1,
                      spinning2: document.getElementById('reel2').classList.contains('spinning'),
                      stopped1: document.getElementById('reel1').classList.contains('stopped'),
                    };
                }""")
                check(r2["mode"] == "stop2" and r2["spinning2"] and r2["stopped1"] and r2["sym1"] == r2["ch1"] and r2["ms"] < 120,
                      "STOP 1 탭 동기 즉시(" + f"{r2['ms']:.1f}ms" + ") STOP 2 전환·1번 고정('" + str(r2['sym1']) + "')·2번 회전", r2)

                # 3) STOP 2 탭(동기 0ms) → 3번 랜덤 대기(잠금)·2번 고정·3번 회전
                r3 = po.evaluate("""() => {
                    const b = document.getElementById('btnAction');
                    const t0 = performance.now();
                    const ch2 = document.getElementById('reel2').dataset.center;
                    b.click();
                    return {
                      ms: performance.now() - t0,
                      mode: b.dataset.mode,
                      disabled: b.disabled,
                      sym2: document.getElementById('sym2').textContent.trim(),
                      ch2: ch2,
                      spinning3: document.getElementById('reel3').classList.contains('spinning'),
                      stopped2: document.getElementById('reel2').classList.contains('stopped'),
                    };
                }""")
                check(r3["mode"] == "wait3" and r3["disabled"] and r3["spinning3"] and r3["stopped2"] and r3["sym2"] == r3["ch2"] and r3["ms"] < 120,
                      "STOP 2 탭 동기 즉시(" + f"{r3['ms']:.1f}ms" + ") 3번 랜덤 대기·2번 고정('" + str(r3['sym2']) + "')·3번 고속 회전", r3)

                # 서버는 순차(spin → stop1 → stop2)로 처리되어 최종 결과까지 자동 동기화
                po.wait_for_function("() => document.getElementById('btnAction').dataset.mode === 'spin' && !document.getElementById('btnAction').disabled", timeout=12000)
                check(True, "400ms 지연에도 백그라운드 순차 동기화 후 서버 결과로 복귀")
            finally:
                t_delay(0)

            srv1 = http_json(f"/__test__/room?room={oroom}")["raw"]
            srv1_me = next(p for p in srv1["players"] if p["seat"] == 0)
            p1_spin = srv1_me["spin"] or {}
            ui_tokens = po.inner_text("#myTokens").strip()
            check(p1_spin.get("done") is True, "서버 스핀 완료(done=true) — 순차 동기화 성공", p1_spin.get("step"))
            check(p1_spin.get("r1") == r2["sym1"] and p1_spin.get("r2") == r3["sym2"],
                  "서버 확정 r1·r2가 0ms 낙관적 화면의 글자와 일치", {"r1": p1_spin.get("r1"), "r2": p1_spin.get("r2")})
            check(po.inner_text("#sym1").strip() == p1_spin.get("r1") and po.inner_text("#sym2").strip() == p1_spin.get("r2") and po.inner_text("#sym3").strip() == p1_spin.get("r3"),
                  "서버 최종 결과(r1·r2·r3)가 화면 슬롯과 일치", {"r1": p1_spin.get("r1"), "r2": p1_spin.get("r2"), "r3": p1_spin.get("r3")})
            check(ui_tokens == f"{srv1_me['tokens']:,}", "동기화 후 표시 토큰이 서버 토큰과 일치", {"ui": ui_tokens, "server": srv1_me["tokens"]})
            logs = srv1["log"]
            spin_idx = next((i for i, e in enumerate(logs) if e["type"] == "spin" and "김철수 SPIN" in e["text"]), None)
            stop_logs = [e for e in logs if e["type"] == "stop" and e["seat"] == 0]
            order_ok = (spin_idx is not None and len(stop_logs) >= 2
                        and logs.index(stop_logs[0]) < logs.index(stop_logs[1]) < spin_idx)
            check(order_ok, "서버 활동 로그 순서: SPIN → 1번 STOP → 2번 STOP (정확한 순차 처리)", [e["text"] for e in logs[:4]])
            check(any(e["type"] == "stop" and f"1번 STOP → 「{r2['sym1']}」" in e["text"] for e in stop_logs)
                  and any(e["type"] == "stop" and f"2번 STOP → 「{r3['sym2']}」" in e["text"] for e in stop_logs),
                  "서버 STOP 로그의 글자가 화면에서 고른 글자와 일치")
            po.screenshot(path=str(SHOTS / "16_optimistic_light_dashboard.png"))
            ctxo.close()

            # ======================================================= C5. 3번 릴 감속 정지 — 일반 스핀(무일치) 600ms
            print("■ C5. 3번 릴 감속 정지 — 무일치 일반 스핀 600ms(3~4칸) · 글자 경계 틱 동기화 · 결과 지연 공개")
            proom = "e2e_decel"
            for cid, name in [("c1", "김철수"), ("c2", "이영희"), ("c3", "박민수"), ("c4", "최지우"), ("c5", "한지민")]:
                api(proom, cid, "join", name=name)
            r = api(proom, "c1", "start")
            check(r["room"]["phase"] == "playing", "감속 정지 확인용 방 시작")
            ctxp = new_mobile_ctx()
            ctxp.add_init_script("localStorage.setItem('tigerSlotClientId','c1'); localStorage.setItem('tigerSlotName','김철수');")
            pp = ctxp.new_page()
            pp.on("console", lambda m: errors.append("console: " + m.text) if m.type == "error" else None)
            pp.on("pageerror", lambda e: errors.append("pageerror: " + str(e)))
            pp.goto(f"{BASE}/?room={proom}", wait_until="domcontentloaded")
            pp.wait_for_selector("#tutorialModal:not(.hidden)", timeout=6000)
            pp.click("#tutSkip")
            pp.wait_for_selector("#viewGame:not(.hidden)")
            pp.wait_for_function("() => document.getElementById('myTokens').textContent.trim() === '500,000'")
            # 「김」+「영」 → 어떤 플레이어의 앞 2글자와도 일치하지 않음 → 텐션 없음 → 600ms 빠릿한 감속
            t_queue([0.5, 0.2])  # 3번 슬롯: 무일치 프리픽스 → 항상 미스(무득)
            pp.click("#btnAction")
            wait_action_mode(pp, "stop1", True)
            check(click_action_when_center(pp, 1, "김"), "일반 스핀: 1번 릴 '김' 타이밍 클릭")
            wait_action_mode(pp, "stop2", True)
            arm_reel3_decel_probe(pp)
            arm_reel3_log(pp)
            check(click_action_when_center(pp, 2, "영"), "일반 스핀: 2번 릴 '영' 타이밍 클릭 (무일치 프리픽스 「김영」)")
            wait_action_mode(pp, "wait3", False)
            wait_reel3_settling(pp)
            plain_snap = reel3_hold_snapshot(pp)
            check("무득" not in plain_snap["banner"] and plain_snap["btnMode"] == "wait3" and plain_snap["btnDisabled"],
                  "일반 감속 중 결과 배너·버튼 잠금 유지 (무득 결과 미리 공개 안 함)",
                  {"banner": plain_snap["banner"], "mode": plain_snap["btnMode"], "disabled": plain_snap["btnDisabled"]})
            check(plain_snap["myTokens"] == "495,000" and plain_snap["reel3Settling"],
                  "일반 감속 중 settling 상태 · 내 잔액 495,000원", {"tokens": plain_snap["myTokens"], "settling": plain_snap["reel3Settling"]})
            pp.wait_for_function("() => document.getElementById('resultBanner').textContent.includes('무득')", timeout=8000)
            plain_probe = analyze_decel_probe(read_reel3_decel(pp), 500, 700, 3)
            check(plain_probe["ok"], f"일반 스핀(무일치) 3번 릴 감속 정지: 약 600ms에 걸쳐 3~4칸 점점 느려지며 안착 (측정 {plain_probe.get('decel_ms')}ms · 경계 {plain_probe.get('symbol_changes')}회 · 속도 {plain_probe.get('start_speed')}→{plain_probe.get('late_speed')}px/s)", plain_probe)
            check(plain_probe.get("btn_at_land") == "spin" and "무득" in str(plain_probe.get("banner_at_land")),
                  "무득 결과·SPIN 해제도 릴 안착 프레임에 공개", plain_probe)
            check(plain_probe.get("no_swap") and plain_probe.get("in_bounds"),
                  f"일반 감속: 스트립 범위 이탈 0회 · 안착 직전 글자 '{plain_probe.get('last_settling_sym')}' = #sym3 '{plain_probe.get('sym3')}' (튐 없음)", plain_probe)
            check(plain_probe.get("click_to_land_ms") is not None and 800 <= plain_probe["click_to_land_ms"] <= 1150,
                  f"STOP 2 클릭 → 3번 릴 안착 총 시간(0.3초 자동 정지 + 0.6초 감속 ≈ 0.92s): 측정 {plain_probe.get('click_to_land_ms')}ms", plain_probe)
            srvp = http_json(f"/__test__/room?room={proom}")["raw"]
            srvp_me = next(p for p in srvp["players"] if p["seat"] == 0)
            check(srvp_me["spin"]["done"] and plain_probe.get("final_center") == srvp_me["spin"]["r3"],
                  "3번 릴 최종 안착 글자가 서버 r3와 일치", {"center": plain_probe.get("final_center"), "r3": srvp_me["spin"]["r3"]})
            wait_action_mode(pp, "spin", True)
            pp.wait_for_function("() => { const l = window.__r3log; return !!(l && l.length > 0 && l[l.length - 1].t >= 2850); }", timeout=5000)
            plain_log = pp.evaluate("window.__r3log")
            plain_pitch3 = float(pp.evaluate("document.getElementById('reel3').dataset.pitch"))
            plain_cells3 = float(pp.evaluate("document.getElementById('reel3').dataset.cells"))
            plain_cycle3 = plain_pitch3 * plain_cells3
            plain_motion = analyze_reel3_motion(plain_log, plain_pitch3, plain_cycle3)
            check(plain_motion["ok"], f"일반 스핀 3번 릴 물리 연속성: 첫 감속 프레임 {plain_motion.get('first_ratio')}×v0(급증 없음) · 단조 감속 · {plain_motion.get('overshoot_px')}px 한 번만 복귀", plain_motion)
            plain_cells_chk = analyze_reel3_cells(plain_log, srvp_me["spin"]["r3"])
            check(plain_cells_chk["ok"], f"일반 스핀 3번 릴 무한 드럼·글자 튐 없음: settling {plain_cells_chk['settling_frames']}프레임 모두 스트립 범위 안(이탈 {plain_cells_chk['oob_frames']}회) · 마지막 settling 셀 글자 '{plain_cells_chk['last_cell_sym']}' = r3 '{srvp_me['spin']['r3']}'", plain_cells_chk)
            pp.screenshot(path=str(SHOTS / "17_decel_plain.png"))

            # ======================================================= C6. 2글자 일치 근접 미스 — '그 글자에서 멈출 것 같다가'
            print("■ C6. 3번 릴 근접 미스(아슬아슬 1칸 넘김) — 「이영」 2글자 일치 후 r3 미스 → 안착 칸 바로 앞에 '희' 배치")
            # pickReel3: 「이영」은 이영희의 앞 2글자와 일치 → random 0.5(>=0.5) 면 미스, 다음 random 0.2 → MISS_SYMBOLS[1] = 💎
            t_queue([0.5, 0.2])
            pp.click("#btnAction")
            wait_action_mode(pp, "stop1", True)
            check(click_action_when_center(pp, 1, "이"), "근접 미스 스핀: 1번 릴 '이' 타이밍 클릭")
            wait_action_mode(pp, "stop2", True)
            arm_reel3_decel_probe(pp)
            arm_reel3_log(pp)
            check(click_action_when_center(pp, 2, "영"), "근접 미스 스핀: 2번 릴 '영' 타이밍 클릭 (이영희 앞 2글자 일치 「이영」)")
            wait_action_mode(pp, "wait3", False)
            check("강탈 찬스" in pp.inner_text("#resultBanner"), "근접 미스: 2매치 텐션 배너(강탈 찬스) 표시", pp.inner_text("#resultBanner"))
            wait_reel3_settling(pp)
            pp.wait_for_function("() => document.getElementById('resultBanner').textContent.includes('무득')", timeout=8000)
            nm_probe = analyze_decel_probe(read_reel3_decel(pp), 800, 1000, 4)
            check(nm_probe["ok"], f"근접 미스 감속 정지(쫄깃·4~5칸): 약 900ms 감속 (측정 {nm_probe.get('decel_ms')}ms · 경계 {nm_probe.get('symbol_changes')}회 · 속도 {nm_probe.get('start_speed')}→{nm_probe.get('late_speed')}px/s)", nm_probe)
            check(nm_probe.get("final_center") == "💎" and nm_probe.get("sym3") == "💎",
                  f"근접 미스: r3='💎' 안착 (#sym3 '{nm_probe.get('sym3')}' · center '{nm_probe.get('final_center')}')", nm_probe)
            check(nm_probe.get("no_swap") and nm_probe.get("in_bounds"),
                  f"근접 미스: 스트립 범위 이탈 0회 · 안착 직전 마지막 settling 프레임 중앙 셀 '{nm_probe.get('last_settling_sym')}' = #sym3 '{nm_probe.get('sym3')}' (튐 없음)", nm_probe)
            check(nm_probe.get("peek3d") == "희" and nm_probe.get("below_sym") == "희",
                  f"근접 미스: 안착 후 중앙 바로 아래 peek3d = '{nm_probe.get('peek3d')}' (이영희의 3번째 글자 '희') · 스트립 아래 칸도 '{nm_probe.get('below_sym')}'", nm_probe)
            srvn = http_json(f"/__test__/room?room={proom}")["raw"]
            srvn_me = next(p for p in srvn["players"] if p["seat"] == 0)
            check(srvn_me["spin"]["done"] and srvn_me["spin"]["r3"] == "💎" and srvn_me["spin"]["outcome"] == "miss",
                  "근접 미스: 서버 결과 r3='💎' · outcome=miss(이영희는 빼앗기지 않음)", srvn_me["spin"])
            wait_action_mode(pp, "spin", True)
            # r3log 는 STOP 2 클릭 전에 무장되므로, 안착 후 settling 이 빠진 정지 프레임이 2개 이상 쌓일 때까지 기다립니다.
            pp.wait_for_function("() => { const l = window.__r3log; if (!l || l.length < 4) return false; const a = l[l.length-1], b = l[l.length-2]; return !a.settling && a.stopped && a.center === '💎' && !b.settling && b.center === '💎'; }", timeout=6000)
            pp.wait_for_timeout(40)
            nm_log = pp.evaluate("window.__r3log")
            nm_pitch3 = float(pp.evaluate("document.getElementById('reel3').dataset.pitch"))
            nm_cells3 = float(pp.evaluate("document.getElementById('reel3').dataset.cells"))
            nm_cycle3 = nm_pitch3 * nm_cells3
            nm_cells = analyze_reel3_cells(nm_log, "💎")
            check(nm_cells["ok"], f"근접 미스: settling 프레임 모두 스트립 안(이탈 {nm_cells['oob_frames']}회) · 마지막 settling 셀 글자 '{nm_cells['last_cell_sym']}' = '💎' · 중앙 글자 진행 {'→'.join(str(c) for c in nm_cells['centers'])}", nm_cells)
            check(len(nm_cells["centers"]) >= 2 and nm_cells["centers"][-2] == "희" and nm_cells["centers"][-1] == "💎",
                  f"근접 미스 연출: 감속 중 '희'가 중앙에 와서 멈출 것처럼 보이다가 바로 한 칸 더 넘어가 '💎'에 박힘 ({nm_cells['centers'][-2:]})", nm_cells["centers"])
            nm_motion = analyze_reel3_motion(nm_log, nm_pitch3, nm_cycle3)
            check(nm_motion["ok"], f"근접 미스 3번 릴 물리 연속성: 첫 감속 프레임 {nm_motion.get('first_ratio')}×v0 · 단조 감속 · {nm_motion.get('overshoot_px')}px 한 번만 복귀", nm_motion)
            check(nm_probe.get("click_to_land_ms") is not None and 1000 <= nm_probe["click_to_land_ms"] <= 1500,
                  f"근접 미스 STOP 2 → 안착 총 시간: {nm_probe.get('click_to_land_ms')}ms (0.3초 + 0.9초)", nm_probe)
            pp.screenshot(path=str(SHOTS / "18_near_miss.png"))
            # 새로고침으로 회전 없이 정지 화면만 복원되는 경로에서도 같은 근접 미스 배치(peek3d='희')가 유지되는지 확인
            pp.reload(wait_until="domcontentloaded")
            pp.wait_for_selector("#viewGame:not(.hidden)", timeout=6000)
            pp.wait_for_function("() => document.getElementById('sym3').textContent.trim() === '💎'", timeout=6000)
            check(pp.inner_text("#sym3").strip() == "💎" and pp.inner_text("#peek3d").strip() == "희",
                  f"새로고침 복원 경로에서도 근접 미스: #sym3 '💎' · 안착 칸 바로 아래 peek3d '{pp.inner_text('#peek3d').strip()}' (희)")
            ctxp.close()

            # ======================================================= D. PWA 파일
            print("■ D. PWA 파일·서비스워커")
            for path in ["/manifest.webmanifest", "/sw.js", "/assets/eunjin-mascot.png", "/icons/icon-192.png?v=17", "/icons/icon-512.png?v=17", "/icons/icon-maskable-512.png?v=17", "/icons/apple-touch-icon.png?v=17", "/icons/favicon-32.png?v=17"]:
                try:
                    st = urllib.request.urlopen(BASE + path, timeout=5).status
                except Exception as e:
                    st = str(e)
                check(st == 200, f"{path} → 200", st)
            man = http_json("/manifest.webmanifest")
            check(man.get("name") == "🎡 은진랜드" and man.get("short_name") == "은진랜드" and len(man.get("icons", [])) == 3,
                  "매니페스트 이름 은진랜드·아이콘 3종", man.get("name"))
            icon_srcs = [ic.get("src") for ic in man.get("icons", [])]
            check(icon_srcs == ["/icons/icon-192.png?v=17", "/icons/icon-512.png?v=17", "/icons/icon-maskable-512.png?v=17"],
                  "매니페스트 아이콘 경로: 마스코트 아이콘 192/512/maskable + 캐시 버스팅 ?v=17", icon_srcs)
            sw_txt = urllib.request.urlopen(BASE + "/sw.js", timeout=5).read().decode("utf-8")
            check("const VERSION = 'v17'" in sw_txt and "eunjinland-' + VERSION" in sw_txt and "은진랜드" in sw_txt,
                  "서비스워커 캐시 버전 v17 · 은진랜드")
            mascot_resp = urllib.request.urlopen(BASE + "/assets/eunjin-mascot.png", timeout=5)
            mascot_bytes = mascot_resp.read()
            check(mascot_resp.status == 200 and mascot_bytes[:8] == b"\x89PNG\r\n\x1a\n" and len(mascot_bytes) > 20000,
                  "마스코트 에셋 /assets/eunjin-mascot.png → 200 PNG", len(mascot_bytes))
            check("'/assets/eunjin-mascot.png'" in sw_txt and "'/icons/icon-192.png?v=17'" in sw_txt and "'/icons/icon-512.png?v=17'" in sw_txt
                  and "'/icons/icon-maskable-512.png?v=17'" in sw_txt and "'/icons/apple-touch-icon.png?v=17'" in sw_txt and "'/icons/favicon-32.png?v=17'" in sw_txt
                  and "icon.svg" not in sw_txt,
                  "서비스워커 CORE 캐시에 마스코트·새 PWA 아이콘 5종(?v=17) 포함")
            for ic_path in ["/icons/icon-192.png?v=17", "/icons/icon-512.png?v=17", "/icons/icon-maskable-512.png?v=17", "/icons/apple-touch-icon.png?v=17", "/icons/favicon-32.png?v=17"]:
                ic_bytes = urllib.request.urlopen(BASE + ic_path, timeout=5).read()
                check(ic_bytes[:8] == b"\x89PNG\r\n\x1a\n" and len(ic_bytes) > 1000, f"PWA 아이콘 {ic_path} PNG", len(ic_bytes))
            html_txt = urllib.request.urlopen(BASE + "/", timeout=5).read().decode("utf-8")
            check("<link rel=\"apple-touch-icon\" sizes=\"180x180\" href=\"/icons/apple-touch-icon.png?v=17\" />" in html_txt
                  and "<link rel=\"icon\" type=\"image/png\" sizes=\"32x32\" href=\"/icons/favicon-32.png?v=17\" />" in html_txt
                  and "/icons/icon.svg" not in html_txt,
                  "index.html 아이콘 링크: 마스코트 PNG + 캐시 버스팅 ?v=17 · icon.svg 참조 제거")
            check("<title>🎡 은진랜드</title>" in html_txt and "TIGER SLOT" not in html_txt and "타이거토큰" not in html_txt,
                  "배포본 index.html: 제목·브랜드 은진랜드 · 옛 TIGER SLOT 문구 제거")
            check("const START_TOKENS = 500000, SPIN_COST = 5000, STEAL_AMOUNT = 200000, JACKPOT_AMOUNT = 2000000, WIN_TOKENS = 10000000" in html_txt,
                  "배포본 index.html: 원화 경제 상수 (500,000 / 5,000 / 200,000 / 2,000,000 / 10,000,000)")
            check("EUNJIN-" in (ROOT / "api" / "game.js").read_text(encoding="utf-8") and "voucherHtml" in html_txt and "🎡 은진랜드 우승 교환권" in html_txt and "📋 교환권 복사" in html_txt and "v.code" in html_txt,
                  "배포본: 우승 교환권 티켓(voucherHtml · v.code · 🎡 은진랜드 우승 교환권 · 📋 교환권 복사) + 서버 EUNJIN- 코드 포함")
            check("tutGo" in html_txt and "tutTrack" in html_txt and "tutSwipeBy" in html_txt and "data-step=\"5\"" in html_txt and "🚀 게임 시작하기" in html_txt
                  and "시드머니" in html_txt and "타이밍 스탑" in html_txt and "+2,000,000원" in html_txt and "남의 이름" in html_txt and "탈취" in html_txt and "우승 교환권" in html_txt
                  and "tutShowStep" not in html_txt and "btnTutSpin" not in html_txt,
                  "배포본 index.html: 5장 카드 플리퍼 튜토리얼(스와이프·다음/이전·5가지 핵심 규칙·🚀 게임 시작하기) 코드 포함")
            check("MIN_PLAYERS = 2" in html_txt and "btnStart" in html_txt and "🚀 게임 시작 (" in html_txt and "btnInvite" in html_txt and "🔗 초대 링크 복사" in html_txt,
                  "배포본 index.html: 2명 시작(🚀 게임 시작 버튼)·초대 링크 복사 버튼 코드 포함")
            game_js_static = (ROOT / "api" / "game.js").read_text(encoding="utf-8")
            check("midGame" in html_txt and "지금 바로 합류하기" in html_txt and "게임 진행 중! 닉네임 입력하면 바로 합류해요" in html_txt,
                  "배포본 index.html: 게임 중 초대 합류(join card · 바로 합류) 코드 포함")
            check("MIN_PLAYERS = 2" in game_js_static and "actStart" in game_js_static and "midGame: true" in game_js_static,
                  "배포본 api/game.js: MIN_PLAYERS=2 · start 액션 · 게임 중 합류(midGame) 코드 포함")
            check(html_txt.count("/assets/eunjin-mascot.png") >= 4 and "brand-mascot" in html_txt and "lobby-hero" in html_txt and "tut-top" in html_txt and "voucher-emblem" in html_txt,
                  "배포본 index.html: 마스코트 이미지 4곳(헤더·입장/대기실·튜토리얼 상단·교환권 엠블럼) 탑재")
            check("requestAnimationFrame(drumFrame)" in html_txt and "translate3d(0, " in html_txt, "배포본 index.html에 rAF 연속 드럼 스트립 코드 포함")
            check("REEL1_STEP_MS = 400, REEL2_STEP_MS = 320, REEL3_STEP_MS = 85" in html_txt, "배포본 index.html 속도 상수 400/320/85")
            check("REEL3_SETTLE_MS = 600" in html_txt and "REEL3_SETTLE_SUSPENSE_MS = 900" in html_txt and "REEL3_SETTLE_PLAIN_MS = 600" in html_txt,
                  "배포본 index.html에 3번 릴 감속 정지 상수(기본/일반 600ms · 텐션 900ms) 포함")
            check("kind: 'decel3'" in html_txt and "b * b * (3 - 2 * b)" in html_txt and "Math.cos(b * Math.PI * 2.5)" not in html_txt and "tickCell" in html_txt and "finishReveal3" in html_txt and "S.reveal3" in html_txt,
                  "배포본 index.html에 3번 릴 연속 감속 곡선(easeOut v0 일치 + smoothstep 단일 복귀, 다중 바운스 제거)·경계 동기화 틱·결과 공개 보류 코드 포함")
            check("const v0 = st.speed || (pitch * 1000 / REEL3_STEP_MS)" in html_txt and "let power = v0 * T / L" in html_txt and "while (cells < 0.5) cells += n" in html_txt and "const prevT = S.drumLastT" in html_txt,
                  "배포본 index.html에 3번 릴 감속 시작 속도(v0) 일치·짧은 칸 수(3~5칸)·지수 보정·프레임 연속 시작 코드 포함")
            check("function drumTranslate(st, s) { return mod(s, st.cycleH) - 2 * st.n * st.pitch; }" in html_txt and "arrangeReel3Strip" in html_txt and "prepareReel3Strip" in html_txt and "reel3TemptChar" in html_txt and "REEL3_MISS_SYMBOLS" in html_txt and "reel3PrefixMatchers" in html_txt,
                  "배포본 index.html에 무한 드럼(mod cycle 래핑)·근접 미스 배치(arrangeReel3Strip/prepareReel3Strip/reel3TemptChar)·미스 심볼 6종 코드 포함")
            game_js_txt = (ROOT / "api" / "game.js").read_text(encoding="utf-8")
            check("STOP3_DELAY_MS = 300" in html_txt and "STOP3_MIN_WAIT_MS = 300" in game_js_txt, "3번 슬롯 자동 정지 300ms (클라이언트 STOP3_DELAY_MS·서버 STOP3_MIN_WAIT_MS 일치)")
            check("touch-action: manipulation" in html_txt and "optimisticSpin" in html_txt and "flushSpinQueue" in html_txt, "배포본 index.html에 0ms 낙관적 UI·순차 동기화 큐·touch-action 코드 포함")
            check("@font-face" in html_txt and "font-family:'Paperlogy'" in html_txt and "Paperlogy-8ExtraBold.woff2" in html_txt and "--font-ui: 'Paperlogy'" in html_txt,
                  "배포본 index.html에 Paperlogy 웹폰트(@font-face 400~800) 적용")
            check("Chakra Petch" not in html_txt and "Pretendard" not in html_txt and "fonts.googleapis.com" not in html_txt, "이전 폰트(Chakra Petch·Pretendard·Google Fonts) import 제거")
            check("--bg: #f1f5f9" in html_txt and "--navy: #12264e" in html_txt and "--panel: #ffffff" in html_txt,
                  "배포본 index.html에 업권현황 대시보드 라이트 팔레트 적용")
            check("@keyframes jackpotShake" in html_txt and "AudioContext" in html_txt and "fxCanvas" in html_txt and "rivalJackpotAlert" in html_txt and "navigator.vibrate([80, 40, 120, 40, 200])" in html_txt,
                  "배포본 index.html에 잭팟 셰이크·Web Audio·코인 캔버스·상대 경고·진동 코드 포함")
            check("@keyframes stolenShake" in html_txt and "@keyframes stealCabinetGlow" in html_txt and "stealVictimFlash" in html_txt and "stolenAlert" in html_txt and "stealToast" in html_txt and "is-steal" in html_txt and "is-stolen" in html_txt and "navigator.vibrate([45, 30, 75])" in html_txt and "navigator.vibrate([60, 40, 60])" in html_txt and "stolen()" in html_txt,
                  "배포본 index.html에 뺏기·털림 연출(네온 플래시·강탈 배지·화면 틴트·셰이크·진동·전용 사운드) 코드 포함")
            ctx4 = new_mobile_ctx()
            p4 = ctx4.new_page()
            p4.goto(f"{BASE}/?room=pwa_check", wait_until="domcontentloaded")
            sw_ok = p4.evaluate("""async () => {
              if (!('serviceWorker' in navigator)) return 'unsupported';
              try {
                const reg = await Promise.race([
                  navigator.serviceWorker.ready,
                  new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 4000)),
                ]);
                return reg && reg.active ? 'active' : 'registered';
              } catch (e) { return 'err: ' + e.message; }
            }""")
            check(sw_ok in ("active", "registered"), "서비스워커 등록·활성화", sw_ok)
            ctx4.close()
            browser.close()

        print("\n■ 콘솔 오류:", errors if errors else "없음")
        check(len(errors) == 0, "브라우저 콘솔 에러 없음", errors)
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=3)
        except Exception:
            proc.kill()

    print(f"\nE2E 결과: PASS {PASS} / FAIL {FAIL}")
    if FAILS:
        print("실패 항목:", FAILS)
    sys.exit(1 if FAIL else 0)


if __name__ == "__main__":
    main()
