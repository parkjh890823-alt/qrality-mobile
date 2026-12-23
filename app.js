'use strict';
/* 오희마블 재고관리 - 모바일 앱 (Supabase 클라우드 & 로컬 서버 공용)
 * 기능: 실시간 카메라 QR 스캔으로 출고 · 입고 · 재고확인 · 재고조사 빠르게 처리
 */
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (n) => (Number(n) || 0).toLocaleString('ko-KR', { maximumFractionDigits: 2 });
const num = (v) => Number(String(v ?? '').replace(/,/g, '').trim()) || 0;
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const spec = (s) => [s.specT ? s.specT + 'T' : '', s.specW || s.specL ? `${s.specW || '-'}×${s.specL || '-'}` : ''].filter(Boolean).join(' · ') || '-';
const keyOfRow = (r) => [r.itemCode, r.specT, r.specW, r.specL, r.location, r.lot].map(x => String(x ?? '').trim()).join('|');
const ROLE = { admin: '관리자', staff: '사무실 직원', field: '야드' };
const LEVEL = { field: 1, staff: 2, admin: 3 };

const store = {
  get(k, d = '') { try { return localStorage.getItem('ohm.' + k) ?? d; } catch (_) { return d; } },
  set(k, v) { try { localStorage.setItem('ohm.' + k, v); } catch (_) {} },
  del(k) { try { localStorage.removeItem('ohm.' + k); } catch (_) {} }
};

let META = null;       // { user, company, partners, sites, locations, finishes }
let cart = [];
try { cart = JSON.parse(localStorage.getItem('ohm.cart') || '[]'); } catch (_) { cart = []; }
const saveCart = () => { try { localStorage.setItem('ohm.cart', JSON.stringify(cart)); } catch (_) {} };
let lastTab = 'pgScan';
let scanMode = 'out';  // 'out' | 'in' | 'check' | 'count'

// ---------- Supabase 연결 설정 로드 (URL 해시 > localStorage > config.js) ----------
function initSupabaseConfig() {
  const hash = String(location.hash || '').replace(/^#/, '');
  if (hash) {
    const sp = new URLSearchParams(hash);
    const sb = sp.get('sb'), key = sp.get('key');
    if (sb && key) {
      store.set('sbUrl', sb.trim().replace(/\/+$/, ''));
      store.set('sbKey', key.trim());
      try { history.replaceState(null, '', location.pathname + location.search); } catch (_) {}
      toast('Supabase 연결이 자동 설정되었습니다');
    }
  }
}
function getSbConfig() {
  const pre = window.QRALITY_CONFIG || {};
  const url = (store.get('sbUrl') || pre.supabaseUrl || '').trim().replace(/\/+$/, '');
  const key = (store.get('sbKey') || pre.supabaseKey || '').trim();
  return { url, key, enabled: !!(url && key) };
}
function updateConnBadge() {
  const sb = getSbConfig();
  const el = $('#connBadge');
  if (!el) return;
  if (sb.enabled) {
    el.className = 'conn-badge ok';
    el.textContent = 'Supabase 클라우드 연결됨';
  } else {
    el.className = 'conn-badge';
    el.textContent = '로컬 서버 모드 (Supabase 사용 시 아래에서 설정)';
  }
  if ($('#cfgSbUrl')) $('#cfgSbUrl').value = sb.url;
  if ($('#cfgSbKey')) $('#cfgSbKey').value = sb.key;
}

// ---------- 알림 / 소리 / 진동 ----------
function toast(msg, err) {
  // 알림은 항상 1개만 보여 준다(연속 스캔 때 여러 개가 쌓여 화면을 가리지 않게)
  const box = $('#toast');
  box.innerHTML = '';
  const d = document.createElement('div');
  d.className = 'toast' + (err ? ' err' : '');
  d.textContent = msg;
  box.appendChild(d);
  clearTimeout(toast._t);
  toast._t = setTimeout(() => d.remove(), err ? Math.max(3000, String(msg).length * 90) : 1500);
}
function vibrate(p) { try { navigator.vibrate && navigator.vibrate(p); } catch (_) {} }
function beep(ok = true) {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    const ac = new AC(), o = ac.createOscillator(), g = ac.createGain();
    o.frequency.value = ok ? 920 : 240;
    g.gain.value = 0.08;
    o.connect(g); g.connect(ac.destination);
    o.start(); o.stop(ac.currentTime + (ok ? 0.08 : 0.2));
    o.onended = () => ac.close();
  } catch (_) {}
}

// ---------- RPC 호출 (Supabase 직접 호출 또는 로컬 /api/rpc) ----------
// 20초 안에 응답이 없으면 끊는다. unsure = 서버에 저장됐는지 알 수 없는 오류
const RPC_MS = 20000;
const unsure = (msg) => Object.assign(new Error(msg), { unsure: true });
async function fetchJson(url, opt, downMsg) {
  const ac = new AbortController();
  let late = false;
  const t = setTimeout(() => { late = true; ac.abort(); }, RPC_MS);
  try {
    const res = await fetch(url, { ...opt, signal: ac.signal });
    const text = await res.text();
    let body = {};
    try { body = JSON.parse(text); } catch (_) { if (res.ok) throw new Error('bad json'); }
    return { res, body };
  } catch (_) {
    throw unsure(late ? '응답이 너무 늦습니다. 신호가 잘 잡히는 곳에서 다시 시도하세요.' : downMsg);
  } finally { clearTimeout(t); }
}
// 저장 요청은 번호를 붙여 한 번만 저장되게 한다. 응답을 못 받으면 같은 번호로 1번 더 보내고,
// 그래도 모르면 번호를 10분간 폰에 기억해 같은 내용으로 다시 보내도 중복되지 않는다 (PC supabaseClient.js createOnce 와 같음)
const ONCE = new Set(['mobileOutboundBatch', 'mobileInbound', 'mobileMove', 'mobileCount']);
const onceKept = () => {
  try { return Object.fromEntries(Object.entries(JSON.parse(store.get('once', '{}'))).filter(([, v]) => Date.now() - v.at < 600000)); } catch (_) { return {}; }
};
const onceKeep = (sig, rid) => { const m = onceKept(); if (rid) m[sig] = { rid, at: Date.now() }; else delete m[sig]; store.set('once', JSON.stringify(m)); };
const newRid = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
async function rpc(fn, ...args) {
  if (!ONCE.has(fn)) return rpcRaw(fn, ...args);
  const sig = JSON.stringify([fn, args]);
  const rid = (onceKept()[sig] || {}).rid || newRid();
  onceKeep(sig, rid);
  for (let i = 0; ; i++) {
    try {
      const r = await rpcRaw('once', rid, fn, args);
      onceKeep(sig, '');
      checkMine(true); // 방금 보낸 요청의 승인 결과를 기다리기 시작
      return r;
    } catch (e) {
      if (/알 수 없는 기능: once/.test(e.message)) { onceKeep(sig, ''); const r = await rpcRaw(fn, ...args); checkMine(true); return r; } // 서버가 아직 옛 버전
      if (!e.unsure) { onceKeep(sig, ''); throw e; }
      if (i === 0) { await new Promise(r => setTimeout(r, 1000)); continue; }
      throw unsure(e.message + ' 10분 안에 같은 내용으로 다시 보내면 중복되지 않습니다.');
    }
  }
}
async function rpcRaw(fn, ...args) {
  const sb = getSbConfig();
  if (sb.enabled) {
    const { res, body } = await fetchJson(sb.url + '/rest/v1/rpc/qrality_rpc', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          apikey: sb.key,
          Authorization: 'Bearer ' + sb.key
        },
        body: JSON.stringify({ p_token: store.get('token') || '', p_fn: fn, p_args: args })
      }, 'Supabase 서버에 연결할 수 없습니다. 인터넷 연결과 주소를 확인하세요.');
    if (!res.ok) {
      const msg = String((body && (body.message || body.error)) || '');
      if (msg.startsWith('AUTH_EXPIRED:')) {
        logout(true);
        throw new Error(msg.slice('AUTH_EXPIRED:'.length));
      }
      if (res.status === 401 || res.status === 403) throw new Error('Supabase API Key를 확인하세요.');
      throw (res.status >= 500 ? unsure : (m) => new Error(m))(msg || '오류가 발생했습니다 (' + res.status + ')');
    }
    return body;
  }

  const { res, body } = await fetchJson('/api/rpc', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + store.get('token') },
    body: JSON.stringify({ fn, args })
  }, '서버에 연결할 수 없습니다. 로그인 화면에서 Supabase 연결 설정을 확인하세요.');
  if (res.status === 401) { logout(true); throw new Error(body.error || '다시 로그인하세요.'); }
  if (!res.ok) throw new Error(body.error || '오류가 발생했습니다 (' + res.status + ')');
  return body.result;
}

// ---------- 화면 전환 ----------
const PAGE_TITLE = { pgScan: 'QR 스캔', pgStock: '재고 조회', pgMine: '내 기록', pgDone: '출고 완료' };
function show(page) {
  closeSheet();
  if ($('#pgTitle')) $('#pgTitle').textContent = PAGE_TITLE[page] || '';
  if (page !== 'pgScan') stopLiveCam();
  else if (camWanted) setTimeout(startLiveCam, 0); // 스캔 화면으로 돌아오면 카메라 자동 재시작
  $$('.page').forEach(p => p.classList.toggle('hidden', p.id !== page));
  $$('.tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === page || (b.dataset.tab === lastTab && !['pgScan', 'pgStock', 'pgMine'].includes(page))));
  window.scrollTo(0, 0);
}
function tab(page) {
  lastTab = page;
  show(page);
  if (page === 'pgStock') loadStock();
  if (page === 'pgMine') loadMine();
}

// ---------- 폰 뒤로가기 ----------
// 뒤로가기는 한 단계씩: 재고 팝업 → 닫기, 완료·재고·내 기록 → 스캔 화면, 입력창·결과 → 닫기, 카메라 → 끄기, 첫 화면 → 안내 후 한 번 더 누르면 종료.
// 브라우저 기록을 미리 BACK_N칸 쌓아 두고(화면을 누를 때만 쌓을 수 있음 — 크롬 규칙) 한 칸씩 쓴다. 담아 둔 출고 목록은 그대로 둔다
const BACK_N = 5;
let backD = (history.state && history.state.d) || 0;
let backSkip = false; try { history.scrollRestoration = 'manual'; } catch (_) {} // 뒤로가기 때 목록 위치가 튀지 않게
function armBack() {
  if (!META) return;
  while (backD < BACK_N) history.pushState({ d: ++backD }, '');
}
function leaveNext() { // 다음 뒤로가기에서 바로 나가지도록 쌓아 둔 칸을 비움
  if (backD > 0) { backSkip = true; history.go(-backD); }
}
function backStep() {
  if (!$('#sheet').classList.contains('hidden')) { closeSheet(); return true; }
  if ($('#pgScan').classList.contains('hidden')) {
    const done = !$('#pgDone').classList.contains('hidden');
    tab('pgScan');
    if (done) setMode('out');
    return true;
  }
  if ($('#workBox').innerHTML.trim() || $('#scanStatus .list')) { $('#workBox').innerHTML = ''; $('#scanStatus').innerHTML = ''; return true; }
  if (camWanted || camStream) { camWanted = false; stopLiveCam(); return true; }
  return false;
}
document.addEventListener('click', armBack, true);
window.addEventListener('popstate', (e) => {
  const d = (e.state && e.state.d) || 0;
  const back = d < backD;
  backD = d;
  if (backSkip) { backSkip = false; return; }
  if (!back) return;
  if (!META) return leaveNext(); // 로그인 화면
  if (backStep()) return;
  toast('한 번 더 누르면 종료됩니다');
  leaveNext();
});

// ---------- 모드 전환 (출고 / 입고 / 재고확인 / 재고조사) ----------
const MODE_META = {
  out:   { title: '실시간 QR 출고 스캔', sub: 'QR을 비추면 출고 목록에 연속으로 담깁니다', hint: '[출고] QR을 비추면 목록에 자동 추가', cls: '' },
  in:    { title: '실시간 QR 입고 스캔', sub: 'QR을 비추면 품목·위치가 자동으로 채워집니다', hint: '[입고] 자재 QR을 비추세요', cls: 'mode-in' },
  check: { title: '실시간 QR 재고확인', sub: 'QR을 비추면 현재 수량·위치를 바로 보여줍니다', hint: '[재고확인] 자재 QR을 비추세요', cls: 'mode-check' },
  count: { title: '실시간 QR 재고조사', sub: 'QR을 비추고 실사수량만 입력해 빠르게 저장', hint: '[재고조사] 실사할 자재 QR을 비추세요', cls: 'mode-count' },
  move:  { title: '실시간 QR 위치이동', sub: 'QR을 비추고 새 보관위치를 고르면 이동 요청됩니다', hint: '[위치이동] 옮길 자재 QR을 비추세요', cls: 'mode-count' }
};
function setMode(m) {
  if (m === 'count' && META && LEVEL[META.user.role] < LEVEL.staff) {
    return toast('재고조사는 직원 이상 권한이 필요합니다', true);
  }
  scanMode = m;
  // 위치이동: PC에서 새로 등록한 보관위치가 바로 보이도록 목록 새로 받기
  if (m === 'move') rpc('mobileMeta').then(x => { if (x) META = x; }).catch(() => {});
  $$('#modeBar button').forEach(b => b.classList.toggle('on', b.dataset.mode === m));
  const mm = MODE_META[m];
  const cta = $('#btnStartCam');
  cta.className = 'scan-cta ' + mm.cls;
  $('#scanTitle').textContent = (m === 'out' && cart.length) ? '다음 QR 스캔 (출고)' : mm.title;
  $('#scanSub').textContent = mm.sub;
  $('#camModeHint').textContent = mm.hint;
  $('#scanStatus').innerHTML = '';
  $('#workBox').innerHTML = '';
  $('#cartBox').classList.toggle('hidden', m !== 'out');
  if (m === 'out') drawCart();
  if (camWanted) startLiveCam();
}

// ---------- 로그인 ----------
async function start() {
  initSupabaseConfig();
  updateConnBadge();
  if (!store.get('token')) return showLogin();
  try {
    META = await rpc('mobileMeta');
    enterApp();
  } catch (e) {
    showLogin(e.message);
  }
}
function showLogin(msg = '') {
  closeSheet();
  camWanted = false;
  stopLiveCam();
  updateConnBadge();
  $('#scrApp').classList.add('hidden');
  $('#scrLogin').classList.remove('hidden');
  $('#lId').value = store.get('lastId');
  $('#lMsg').textContent = msg && !/로그인/.test(msg) ? msg : '';
}
function enterApp() {
  $('#scrLogin').classList.add('hidden');
  $('#scrApp').classList.remove('hidden');
  $('#uName').textContent = META.user.name;
  $('#uRole').textContent = ROLE[META.user.role] || '';
  if (store.get('cartOwner') !== META.user.loginId) { cart = []; saveCart(); store.set('cartOwner', META.user.loginId); }
  const canStaff = LEVEL[META.user.role] >= LEVEL.staff;
  $$('#modeBar button').forEach(b => {
    if (b.dataset.mode === 'count') b.disabled = !canStaff; // 입고는 외부작업자도 가능 (사무실 승인 후 반영)
  });
  tab('pgScan');
  setMode('out');
  drawMineBadge();
  checkMine(true);
}
function logout(silent) {
  camWanted = false;
  stopLiveCam();
  if (!silent) rpc('logout').catch(() => {});
  store.del('token');
  META = null;
  showLogin();
}
$('#loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const id = $('#lId').value.trim(), pw = $('#lPw').value;
  if (!id || !pw) { $('#lMsg').textContent = '아이디와 비밀번호를 입력하세요.'; return; }
  $('#lMsg').textContent = '';
  try {
    const r = await rpc('login', id, pw, 'mobile');
    if (!r.ok) { $('#lMsg').textContent = r.msg; return; }
    store.set('token', r.token);
    store.set('lastId', id);
    $('#lPw').value = '';
    META = await rpc('mobileMeta');
    enterApp();
  } catch (err) { $('#lMsg').textContent = err.message; }
});
$('#btnSaveSb').onclick = () => {
  const u = $('#cfgSbUrl').value.trim().replace(/\/+$/, '');
  const k = $('#cfgSbKey').value.trim();
  if (!u || !k) return toast('Supabase URL과 API Key를 모두 입력하세요', true);
  store.set('sbUrl', u);
  store.set('sbKey', k);
  updateConnBadge();
  $('#sbCfgBox').open = false;
  toast('Supabase 연결을 저장했습니다');
};
$('#btnClearSb').onclick = () => {
  store.del('sbUrl'); store.del('sbKey');
  updateConnBadge();
  toast('연결 설정을 초기화했습니다');
};
$('#btnLogout').onclick = () => { if (confirm('로그아웃할까요?')) logout(); };
$$('.tabs button').forEach(b => b.onclick = () => tab(b.dataset.tab));
$$('#modeBar button').forEach(b => b.onclick = () => setMode(b.dataset.mode));

// ---------- 실시간 카메라 QR 스캐너 ----------
let camStream = null;
let camTimer = null;
let camWanted = false; // 사용자가 카메라를 켠 상태면 화면·모드가 바뀌어도 계속 켜 둔다(직접 끌 때까지)
let camBusy = false;
let lastScanText = '';
let lastScanAt = 0;
let detector = null;
const seenAt = new Map();      // QR 내용 → 화면에서 마지막으로 본 시각 (같은 QR을 계속 비추면 1번만 인식)
const SEEN_GAP = 700;          // 이 시간(ms) 동안 안 보이다가 다시 보여야 새로 인식
const COUNT_LOCK = 1500;       // 방금 담은 QR은 이 시간(ms) 동안 다시 비춰도 무시(손 떨림 방지). 같은 품목 라벨은 QR이 같아서 너무 길면 연속 스캔이 막힘
const countedAt = new Map();   // QR 내용 → 마지막으로 담은 시각
const lookupCache = new Map(); // QR 내용 → 조회 결과 (연속 스캔 속도용, 짧게만 보관)
let scanChain = Promise.resolve(); // 출고 연속 스캔: 카메라는 멈추지 않고 조회는 순서대로
let emptyFrames = 0;
if ('BarcodeDetector' in window) {
  try { detector = new BarcodeDetector({ formats: ['qr_code'] }); } catch (_) {}
}

// 사진으로 QR 읽기: 평소에는 숨기고, 카메라를 켤 수 없을 때만 보여 준다
const showPhotoBtn = (on) => $('#photoBtn').classList.toggle('hidden', !on);
let camStarting = false;
async function startLiveCam() {
  if (camStream || camStarting) return;
  if (!window.isSecureContext) {
    showPhotoBtn(true);
    $('#scanStatus').innerHTML = '<div class="notice err">실시간 카메라는 <b>https://</b> 주소로 접속해야 켜집니다.<br/>지금은 ' + esc(location.protocol) + '// 주소라 폰이 카메라를 막고 있습니다.<br/><small>지금은 위의 [사진] 버튼으로 QR을 찍거나, https 주소로 접속하세요.</small></div>';
    return;
  }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showPhotoBtn(true);
    $('#scanStatus').innerHTML = '<div class="notice err">이 브라우저는 실시간 카메라를 지원하지 않습니다.<br/><small>카카오톡 등 앱 안의 브라우저라면 크롬(안드로이드)이나 사파리(아이폰)로 열어 주세요.</small></div>';
    return;
  }
  camStarting = true; // 화면·모드가 같이 바뀔 때 두 번 켜지지 않게
  try {
    camStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
      audio: false
    });
    const v = $('#camVideo');
    v.srcObject = camStream;
    await v.play();
    // 가까이·멀리 움직여도 초점이 계속 맞도록 연속 자동초점 (지원하는 폰만)
    try {
      const tr = camStream.getVideoTracks()[0];
      const caps = (tr.getCapabilities && tr.getCapabilities()) || {};
      if (caps.focusMode && caps.focusMode.includes('continuous')) await tr.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
    } catch (_) {}
    $('#liveCamWrap').classList.remove('hidden');
    $('#scanActions').classList.add('hidden');
    showPhotoBtn(false);
    camTimer = setInterval(scanVideoFrame, detector ? 60 : 120);
  } catch (e) {
    showPhotoBtn(true);
    toast('카메라를 켤 수 없습니다. 폰 설정에서 카메라 권한을 허용하거나 [사진] 버튼으로 QR을 찍어 주세요.', true);
  } finally { camStarting = false; }
}

function stopLiveCam() {
  if (camTimer) { clearInterval(camTimer); camTimer = null; }
  if (camStream) { camStream.getTracks().forEach(t => t.stop()); camStream = null; }
  const v = $('#camVideo');
  if (v) v.srcObject = null;
  $('#liveCamWrap')?.classList.add('hidden');
  $('#scanActions')?.classList.remove('hidden');
}

async function scanVideoFrame() {
  if (camBusy || !camStream) return;
  const v = $('#camVideo');
  if (!v || v.readyState < 2 || !v.videoWidth) return;
  camBusy = true;
  try {
    // 화면에 보이는 QR을 전부 읽는다(여러 장이 한 화면에 있어도 빠짐없이)
    let texts = [];
    if (detector) {
      const codes = await detector.detect(v).catch(() => []);
      texts = (codes || []).map(c => c.rawValue || '').filter(Boolean);
    }
    // 폰 내장 인식기가 없으면 매 프레임, 있으면 못 읽었을 때 4프레임에 한 번만 보조 인식
    if (!texts.length && (!detector || ++emptyFrames % 4 === 0)) {
      const cv = $('#cv');
      const scale = Math.min(1, 960 / Math.max(v.videoWidth, v.videoHeight));
      const w = Math.round(v.videoWidth * scale), h = Math.round(v.videoHeight * scale);
      cv.width = w; cv.height = h;
      const ctx = cv.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(v, 0, 0, w, h);
      const img = ctx.getImageData(0, 0, w, h);
      const r = jsQR(img.data, w, h, { inversionAttempts: 'dontInvert' });
      if (r && r.data) texts = [r.data];
    }
    if (!texts.length) return;
    // 같은 QR은 화면에서 1.5초 이상 사라졌다가 다시 비출 때만 새로 인식 (여러 QR이 번갈아 잡혀도 중복 없음)
    const now = Date.now();
    const fresh = [];
    // 입력창이 열려 있으면(입고·실사·위치이동 입력 중) 카메라는 켠 채로 새 인식만 잠시 멈춘다
    const holding = scanMode !== 'out' && !!$('#workBox').querySelector('input,select,textarea');
    for (const t of new Set(texts)) {
      const last = seenAt.get(t) || 0;
      seenAt.set(t, now);
      if (holding) continue;
      if (now - last >= SEEN_GAP && now - (countedAt.get(t) || 0) >= COUNT_LOCK) { fresh.push(t); countedAt.set(t, now); }
    }
    if (seenAt.size > 200) for (const [k, ts] of seenAt) if (now - ts > 60000) { seenAt.delete(k); countedAt.delete(k); }
    if (!fresh.length) return;
    if (scanMode === 'out') {
      // 출고 모드: 읽는 즉시 진동으로 알려 주고(바로 다음 QR로 넘어가도 됨), 조회는 뒤에서 동시에 처리
      vibrate(30);
      fresh.forEach(t => { lookup(t, { quiet: true }).catch(() => {}); });
    } else {
      // 입고/확인/실사: 카메라는 계속 켜 둔다(입력창이 열려 있는 동안만 새 인식 보류)
      await lookup(fresh[0]);
    }
  } finally {
    camBusy = false;
  }
}

$('#btnStartCam').onclick = () => { camWanted = true; startLiveCam(); };
$('#btnStopCam').onclick = () => { camWanted = false; stopLiveCam(); };

// ---------- 사진 찍어 QR 인식 (폴백) ----------
function loadImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('사진을 열 수 없습니다.')); };
    img.src = url;
  });
}
async function decode(img) {
  // 안드로이드 크롬 등은 폰 내장 QR 인식기가 훨씬 강력함
  if (detector) {
    try { const c = await detector.detect(img); if (c && c.length && c[0].rawValue) return c[0].rawValue; } catch (_) {}
  }
  const cv = $('#cv');
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  const W = img.naturalWidth, H = img.naturalHeight;
  // 사진 전체 → 가운데 60% → 가운데 35% 확대 순서로 시도 (멀리서 찍어 QR이 작게 나온 경우 대응)
  for (const crop of [1, 0.6, 0.35]) {
    const cw = W * crop, ch = H * crop, sx = (W - cw) / 2, sy = (H - ch) / 2;
    for (const max of [1000, 1600, 2200]) {
      const scale = Math.min(1, max / Math.max(cw, ch));
      const w = Math.round(cw * scale), h = Math.round(ch * scale);
      cv.width = w; cv.height = h;
      ctx.drawImage(img, sx, sy, cw, ch, 0, 0, w, h);
      const r = jsQR(ctx.getImageData(0, 0, w, h).data, w, h, { inversionAttempts: 'attemptBoth' });
      if (r && r.data) return r.data;
    }
    await new Promise(r => setTimeout(r, 0));
  }
  return null;
}
$('#camInput').addEventListener('change', async (e) => {
  const file = e.target.files && e.target.files[0];
  e.target.value = '';
  if (!file) return;
  const st = $('#scanStatus');
  st.innerHTML = '<div class="notice info"><span class="spin"></span>QR을 읽는 중입니다...</div>';
  try {
    const img = await loadImage(file);
    await new Promise(r => setTimeout(r, 30));
    const text = await decode(img);
    if (!text) {
      vibrate([80, 60, 80]); beep(false);
      st.innerHTML = '<div class="notice err">사진에서 QR을 찾지 못했습니다.<br/>QR을 <b>사진 가운데</b>에 두고 가까이서 다시 찍어주세요.<br/><small>모니터 화면보다 출력한 라벨이 잘 읽힙니다. 급하면 위 입력칸에 품목코드를 직접 넣으세요.</small></div>';
      return;
    }
    await lookup(text);
  } catch (err) {
    st.innerHTML = `<div class="notice err">${esc(err.message)}</div>`;
  }
});
$('#codeForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const v = $('#codeInput').value.trim();
  if (!v) return;
  await lookup(v, { search: true });
});

// ---------- 스캔 결과 분기 (출고 / 입고 / 재고확인 / 재고조사) ----------
// 두 줄 목록: 품명 / 품목코드 · 규격 · Lot. 위치는 필요한 화면에서만(o.loc)
const itemHtml = (s, i, o = {}) => `<div class="it" data-i="${i}"><div class="m"><b>${esc(s.itemName)}</b><span>${[o.loc && s.location, s.itemCode, spec(s), s.lot && 'Lot ' + s.lot].filter(Boolean).map(esc).join(' · ')}</span></div><div class="q">${fmt(s.qty)}<small>${esc(s.unit || 'EA')}</small></div></div>`;

async function lookup(text, opts = {}) {
  const quiet = !!opts.quiet; // 연속 스캔: 큰 안내 박스 없이 짧은 알림 1개만
  const st = $('#scanStatus');
  if (!quiet) st.innerHTML = '<div class="notice info"><span class="spin"></span>재고를 확인하는 중...</div>';
  try {
    let r;
    const c = quiet && lookupCache.get(text);
    if (c && Date.now() - c.t < 10000) r = c.r;
    else {
      r = opts.search ? await rpc('scanLookup', text, { search: true }) : await rpc('scanLookup', text);
      if (quiet) lookupCache.set(text, { t: Date.now(), r });
    }
    $('#codeInput').value = '';

    // 입고 모드는 현재 재고가 0이어도 QR/품목 마스터 정보로 바로 입고 가능
    if (scanMode === 'in') {
      if (r.search) { // 제품명 일부로 찾음: 품목을 고르면 그 코드로 다시 조회
        const seen = new Map();
        (r.items || []).forEach(x => seen.set(x.code, { ...x, itemName: x.name, itemCode: x.code }));
        (r.hits || []).forEach(x => { if (!seen.has(x.itemCode)) seen.set(x.itemCode, x); });
        const c = [...seen.values()];
        if (c.length === 1) return lookup(c[0].itemCode);
        if (c.length) {
          st.innerHTML = `<div class="card flush"><div class="card-t">어느 품목인가요? <small class="muted">${c.length}건${c.length >= 50 ? ' (더 자세히 입력하면 좁혀집니다)' : ''}</small></div><div class="list">${c.map((s, i) => `<div class="it" data-i="${i}"><div class="m"><b>${esc(s.itemName)}</b><span>${[s.itemCode, spec(s)].filter(Boolean).map(esc).join(' · ')}</span></div></div>`).join('')}</div></div>`;
          $$('[data-i]', st).forEach(el => el.onclick = () => lookup(c[Number(el.dataset.i)].itemCode));
          return;
        }
      }
      const base = (r.hits && r.hits[0]) || null;
      const p = r.parsed || {};
      const it = r.item || {};
      const code = (base && base.itemCode) || p.code || it.code || '';
      if (!code) {
        vibrate([80, 60, 80]); beep(false);
        st.innerHTML = `<div class="notice err">등록된 품목을 찾을 수 없습니다.<br/><small>${esc(text.slice(0, 60))}</small></div>`;
        return;
      }
      vibrate(60); beep(true);
      st.innerHTML = '';
      return renderInboundForm({
        itemCode: code,
        itemName: (base && base.itemName) || it.name || p.name || code,
        category: (base && base.category) || it.category || '',
        specT: (base && base.specT) || it.specT || '',
        specW: (base && base.specW) || it.specW || '',
        specL: (base && base.specL) || it.specL || '',
        finish: (base && base.finish) || '',
        location: p.loc || (base && base.location) || ((META.locations || [])[0] || ''),
        lot: p.lot || (base && base.lot) || '',
        curQty: base ? base.qty : 0,
        unit: (base && base.unit) || it.unit || 'EA'
      });
    }

    if (!r.hits || !r.hits.length) {
      vibrate([80, 60, 80]); beep(false);
      if (quiet) return toast('현재 재고가 없는 QR입니다', true);
      st.innerHTML = `<div class="notice err">${r.search && !(r.items || []).length ? '검색된 제품이 없습니다.' : '현재 재고가 없습니다.'}<br/><small>${esc(text.length > 60 ? text.slice(0, 60) + '…' : text)}</small></div>`;
      return;
    }
    vibrate(60); beep(true);
    if (!quiet || r.hits.length > 1) st.innerHTML = '';

    // 제품명으로 찾은 출고는 1건이어도 확인하고 담는다 (다른 자재가 바로 담기지 않게)
    if (r.hits.length === 1 && !(r.search && scanMode === 'out')) return handleStockPick(r.hits[0]);
    st.innerHTML = `<div class="card flush"><div class="card-t">어느 재고인가요?${r.search ? ` <small class="muted">${r.hits.length}건${r.hits.length >= 50 ? ' (더 자세히 입력하면 좁혀집니다)' : ''}</small>` : ''}</div><div class="list">${r.hits.map((s, i) => itemHtml(s, i, { loc: true })).join('')}</div></div>`;
    $$('[data-i]', st).forEach(el => el.onclick = () => { st.innerHTML = ''; handleStockPick(r.hits[Number(el.dataset.i)]); });
  } catch (err) {
    beep(false);
    if (quiet) return toast(err.message, true);
    st.innerHTML = `<div class="notice err">${esc(err.message)}</div>`;
  }
}

function handleStockPick(s) {
  if (scanMode === 'out') return addToCart(s);
  if (scanMode === 'check') return renderStockCheck(s);
  if (scanMode === 'count') return renderCountForm(s);
  if (scanMode === 'move') return renderMoveForm(s);
  if (scanMode === 'in') return renderInboundForm({ ...s, curQty: s.qty });
}

// ---------- 모드 2: QR 재고확인 ----------
function renderStockCheck(s, box = $('#workBox')) {
  box.innerHTML = `<div class="hero">
    <h2>${esc(s.itemName)}</h2>
    <div class="sub">${esc(s.itemCode)} · ${esc(s.category || '-')}</div>
    <div class="remain"><span>현재 재고</span><b>${fmt(s.qty)} <small style="font-size:15px">${esc(s.unit || 'EA')}</small></b></div>
    <div class="kv">
      <div><span>위치</span><b>${esc(s.location || '-')}</b></div>
      <div><span>Lot</span><b>${esc(s.lot || '-')}</b></div>
      <div><span>규격</span><b>${esc(spec(s))}</b></div>
      <div><span>마감 / 면적</span><b>${esc(s.finish || '-')} · ${fmt(s.area)} ㎡</b></div>
    </div>
    <div class="quick-acts">
      <button type="button" class="btn primary" id="qaOut">출고 담기</button>
      <button type="button" class="btn" id="qaIn">입고</button><button type="button" class="btn" id="qaMove">위치이동</button>
    </div>
  </div>`;
  // 팝업에서 눌렀으면 스캔 화면으로 옮겨서 이어서 처리
  const go = (m, fn) => () => { if (box.id === 'sheetBody') tab('pgScan'); setMode(m); fn(); };
  $('#qaOut', box).onclick = go('out', () => addToCart(s));
  $('#qaIn', box).onclick = go('in', () => renderInboundForm({ ...s, curQty: s.qty }));
  $('#qaMove', box).onclick = go('move', () => renderMoveForm(s));
}
// 재고 탭: 화면을 옮기지 않고 팝업으로 보여 준다 (보던 위치·검색어 유지)
function openSheet(s) {
  renderStockCheck(s, $('#sheetBody'));
  $('#sheet').classList.remove('hidden');
  document.body.style.overflow = 'hidden';
}
function closeSheet() {
  $('#sheet').classList.add('hidden');
  $('#sheetBody').innerHTML = '';
  document.body.style.overflow = '';
}
$('#sheetX').onclick = closeSheet;
$('#sheet').addEventListener('click', (e) => { if (e.target.id === 'sheet') closeSheet(); });

// ---------- 모드: QR 위치이동 요청 (사무실 승인 후 실제 이동) ----------
function renderMoveForm(s) {
  const locs = ((META && META.locations) || []).filter(l => l !== s.location);
  $('#workBox').innerHTML = `<div class="card">
    <div class="card-t">QR 위치이동 요청</div>
    <div style="margin-bottom:12px">
      <b style="font-size:17px">${esc(s.itemName)}</b>
      <div class="muted" style="font-size:13px">${esc(s.itemCode)} · 지금 위치 <b>${esc(s.location)}</b>${s.lot ? ' · Lot ' + esc(s.lot) : ''} · 현재고 ${fmt(s.qty)} ${esc(s.unit || 'EA')}</div>
    </div>
    <div class="row2"><label class="fld"><span>이동 수량 <span class="req">*</span></span>
      <div class="stepper">
        <button type="button" id="mvDec">−</button>
        <input id="mvQty" type="number" inputmode="decimal" value="${esc(s.qty)}" />
        <button type="button" id="mvInc">+</button>
      </div>
    </label>
    <label class="fld"><span>새 보관위치 <span class="req">*</span></span>
      <select id="mvTo"><option value="">선택</option>${locs.map(l => `<option value="${esc(l)}">${esc(l)}</option>`).join('')}</select>
    </label></div>
    <label class="fld">메모<input id="mvMemo" placeholder="(선택)" /></label>
    <button type="button" class="btn primary big" id="btnDoMove" style="background:#b45309;border-color:#b45309">위치이동 요청</button>
    <p class="muted" style="font-size:12.5px;margin:10px 0 0">사무실에서 승인하면 실제로 위치가 바뀝니다.</p>
  </div>`;
  $('#mvDec').onclick = () => { $('#mvQty').value = Math.max(1, num($('#mvQty').value) - 1); };
  $('#mvInc').onclick = () => { $('#mvQty').value = Math.min(s.qty, num($('#mvQty').value) + 1); };
  $('#btnDoMove').onclick = async () => {
    const qty = num($('#mvQty').value), to = $('#mvTo').value;
    if (qty <= 0) return toast('이동 수량을 입력하세요', true);
    if (qty > s.qty) return toast(`현재고(${fmt(s.qty)})보다 많이 옮길 수 없습니다`, true);
    if (!to) return toast('새 보관위치를 선택하세요', true);
    const btn = $('#btnDoMove');
    btn.disabled = true; btn.innerHTML = '<span class="spin"></span>요청 중...';
    try {
      const res = await rpc('mobileMove', { key: s.key, qty, to, memo: $('#mvMemo').value.trim() });
      vibrate(100); beep(true);
      toast(`이동 요청 완료: ${res.itemName} ${fmt(res.qty)} → ${res.to} (사무실 승인 후 반영)`);
      $('#workBox').innerHTML = `<div class="notice info">위치이동 요청 완료 (승인 대기): <b>${esc(res.itemName)}</b> ${fmt(res.qty)}<br/>${esc(res.from)} → <b>${esc(res.to)}</b><br/>사무실에서 승인하면 위치가 바뀝니다.</div>`;
    } catch (e) {
      beep(false); toast(e.message, true);
      btn.disabled = false; btn.textContent = '위치이동 요청';
    }
  };
}

// ---------- 모드 3: QR 입고 ----------
function renderInboundForm(d) {
  const locs = (META && META.locations) || [];
  const fins = (META && META.finishes) || [];
  $('#workBox').innerHTML = `<div class="card">
    <div class="card-t">QR 빠른 입고</div>
    <div style="margin-bottom:12px">
      <b style="font-size:17px">${esc(d.itemName)}</b>
      <div class="muted" style="font-size:13px">${esc(d.itemCode)} · ${esc(spec(d))}${d.curQty ? ` · 현재고 ${fmt(d.curQty)} ${esc(d.unit || 'EA')}` : ''}</div>
    </div>
    <div class="row2"><label class="fld"><span>입고 수량 <span class="req">*</span></span>
      <div class="stepper">
        <button type="button" id="inDec">−</button>
        <input id="inQty" type="number" inputmode="decimal" value="1" />
        <button type="button" id="inInc">+</button>
      </div>
    </label>
    <label class="fld"><span>입고 위치 <span class="req">*</span></span>
      <select id="inLoc">${locs.map(l => `<option value="${esc(l)}" ${l === d.location ? 'selected' : ''}>${esc(l)}</option>`).join('')}${d.location && !locs.includes(d.location) ? `<option value="${esc(d.location)}" selected>${esc(d.location)}</option>` : ''}</select>
    </label></div>
    <div class="row2">
      <label class="fld">Lot<input id="inLot" value="${esc(d.lot || '')}" placeholder="선택" /></label>
      <label class="fld">마감<input id="inFin" list="dlFin" value="${esc(d.finish || '')}" placeholder="선택" /><datalist id="dlFin">${fins.map(f => `<option value="${esc(f)}"></option>`).join('')}</datalist></label>
    </div>
    <label class="fld">메모<input id="inMemo" placeholder="입고 비고 (선택)" /></label>
    <button type="button" class="btn primary big" id="btnDoIn" style="background:var(--green);border-color:var(--green)">입고 저장</button>
  </div>`;
  $('#inDec').onclick = () => { $('#inQty').value = Math.max(1, num($('#inQty').value) - 1); };
  $('#inInc').onclick = () => { $('#inQty').value = num($('#inQty').value) + 1; };
  $('#btnDoIn').onclick = async () => {
    const qty = num($('#inQty').value);
    if (qty <= 0) return toast('입고 수량을 입력하세요', true);
    const btn = $('#btnDoIn');
    btn.disabled = true; btn.innerHTML = '<span class="spin"></span>저장 중...';
    try {
      const res = await rpc('mobileInbound', {
        itemCode: d.itemCode, itemName: d.itemName, category: d.category,
        specT: d.specT, specW: d.specW, specL: d.specL,
        finish: $('#inFin').value.trim(), location: $('#inLoc').value,
        lot: $('#inLot').value.trim(), qty, memo: $('#inMemo').value.trim()
      });
      vibrate(100); beep(true);
      toast(`입고 기록 완료: ${res.itemName} +${fmt(res.qty)} (사무실 승인 후 재고 반영)`);
      $('#workBox').innerHTML = `<div class="notice info">입고 기록 완료 (승인 대기): <b>${esc(res.itemName)}</b> +${fmt(res.qty)}<br/>사무실에서 승인하면 재고에 반영됩니다.</div>`;
    } catch (e) {
      beep(false); toast(e.message, true);
      btn.disabled = false; btn.textContent = '입고 저장';
    }
  };
}

// ---------- 모드 4: QR 재고조사 (실사) ----------
function renderCountForm(s) {
  const isAdm = META && META.user.role === 'admin';
  $('#workBox').innerHTML = `<div class="card">
    <div class="card-t">QR 재고조사 (실사)</div>
    <div style="margin-bottom:12px">
      <b style="font-size:17px">${esc(s.itemName)}</b>
      <div class="muted" style="font-size:13px">${esc(s.itemCode)} · ${esc(s.location)}${s.lot ? ' · Lot ' + esc(s.lot) : ''}</div>
    </div>
    <div class="diff-box">
      <span>전산 재고: <b>${fmt(s.qty)} ${esc(s.unit || 'EA')}</b></span>
      <span id="cntDiff" class="badge g">일치</span>
    </div>
    <label class="fld"><span>실사 수량 <span class="req">*</span></span>
      <div class="stepper">
        <button type="button" id="cntDec">−</button>
        <input id="cntQty" type="number" inputmode="decimal" value="${esc(s.qty)}" />
        <button type="button" id="cntInc">+</button>
      </div>
    </label>
    ${isAdm ? `<label class="chk-row"><input type="checkbox" id="cntApply" checked />차이만큼 재고 즉시 반영 (관리자)</label>` : ''}
    <label class="fld">메모<input id="cntMemo" placeholder="실사 특이사항 (선택)" /></label>
    <button type="button" class="btn primary big" id="btnDoCnt" style="background:#b45309;border-color:#b45309">실사 저장</button>
  </div>`;
  const updDiff = () => {
    const d = r2(num($('#cntQty').value) - s.qty);
    const el = $('#cntDiff');
    if (d === 0) { el.className = 'badge g'; el.textContent = '일치'; }
    else if (d > 0) { el.className = 'badge b'; el.textContent = `+${fmt(d)} 과잉`; }
    else { el.className = 'badge r'; el.textContent = `${fmt(d)} 부족`; }
  };
  $('#cntDec').onclick = () => { $('#cntQty').value = Math.max(0, num($('#cntQty').value) - 1); updDiff(); };
  $('#cntInc').onclick = () => { $('#cntQty').value = num($('#cntQty').value) + 1; updDiff(); };
  $('#cntQty').oninput = updDiff;
  $('#btnDoCnt').onclick = async () => {
    const realQty = num($('#cntQty').value);
    if (realQty < 0) return toast('실사 수량은 0 이상이어야 합니다', true);
    const apply = !!($('#cntApply') && $('#cntApply').checked);
    const btn = $('#btnDoCnt');
    btn.disabled = true; btn.innerHTML = '<span class="spin"></span>저장 중...';
    try {
      const res = await rpc('mobileCount', { key: s.key, realQty, apply, memo: $('#cntMemo').value.trim() });
      vibrate(100); beep(true);
      const diffTxt = res.diff === 0 ? '일치' : `${res.diff > 0 ? '+' : ''}${fmt(res.diff)}${res.applied ? ' (재고 반영됨)' : ''}`;
      toast(`실사 저장 완료: ${res.itemName} · ${diffTxt}`);
      $('#workBox').innerHTML = `<div class="notice info">실사 완료: <b>${esc(res.itemName)}</b> 전산 ${fmt(res.sysQty)} → 실사 <b>${fmt(res.realQty)}</b> (${esc(diffTxt)})</div>`;
    } catch (e) {
      beep(false); toast(e.message, true);
      btn.disabled = false; btn.textContent = '실사 저장';
    }
  };
}

// ---------- 재고 조회 탭 ----------
let stockTimer = null;
// 보기 방식: 위치별(접기/펼치기) · 날짜별(월 선택, 입고일 최신순). 폰에 기억
const ym = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
function stkMode() { return store.get('stockMode', 'loc') === 'date' ? 'date' : 'loc'; }
function stkMonth() { return store.get('stockMonth', '') || ym(new Date()); }
function initStockBar() {
  const sel = $('#stkMonth');
  const now = new Date(), cur = stkMonth();
  const opts = [];
  for (let i = 0; i < 36; i++) { const d = new Date(now.getFullYear(), now.getMonth() - i, 1); opts.push(ym(d)); }
  if (cur !== 'all' && !opts.includes(cur)) opts.push(cur);
  sel.innerHTML = opts.map(m => `<option value="${m}">${m.slice(0, 4)}년 ${Number(m.slice(5))}월</option>`).join('') + '<option value="all">전체 기간</option>';
  sel.value = cur;
  sel.onchange = () => { store.set('stockMonth', sel.value); loadStock(); };
  $$('#stkMode button').forEach(b => b.onclick = () => { store.set('stockMode', b.dataset.mode); $('#stockList').innerHTML = ''; loadStock(); });
}
function paintStockBar() {
  const mode = stkMode();
  $$('#stkMode button').forEach(b => b.classList.toggle('on', b.dataset.mode === mode));
  $('#stkMonth').classList.toggle('hidden', mode !== 'date');
}
const WD = ['일', '월', '화', '수', '목', '금', '토'];
function dateLabel(d) {
  if (!d) return '입고일 없음';
  const t = new Date(d + 'T00:00:00');
  return isNaN(t) ? d : `${t.getMonth() + 1}월 ${t.getDate()}일 (${WD[t.getDay()]})`;
}
// 묶음 접기/펼치기. '모두' 버튼은 하나: 하나라도 펼쳐져 있으면 '모두 접기', 다 접혀 있으면 '모두 펼치기'
function bindFold(box, headSel, allSel, setShut, saveFold) {
  const heads = $$(headSel, box), all = $(allSel, box);
  const anyOpen = () => heads.some(h => !h.classList.contains('shut'));
  const label = () => { if (all) all.textContent = anyOpen() ? '모두 접기' : '모두 펼치기'; };
  heads.forEach(h => h.onclick = () => { setShut(h, !h.classList.contains('shut')); saveFold(); label(); });
  if (all) all.onclick = () => { const shut = anyOpen(); heads.forEach(h => setShut(h, shut)); saveFold(); label(); };
  label();
}
let stockSeq = 0; // 늦게 온 이전 검색 결과가 새 결과를 덮지 않게
async function loadStock() {
  const seq = ++stockSeq;
  const box = $('#stockList');
  if (!$('#stkMonth').options.length) initStockBar();
  paintStockBar();
  if (!box.innerHTML) box.innerHTML = '<div class="empty"><span class="spin"></span>불러오는 중</div>';
  if (stkMode() === 'date') return loadStockByDate(box, seq);
  try {
    const list = await rpc('stockList', $('#stockQ').value);
    if (seq !== stockSeq) return;
    // 보관위치별로 묶어서 표시 (위치 가나다순, 위치 안은 품명순). 위치 제목을 누르면 접기/펼치기 (폰에 기억)
    const groups = {};
    list.forEach((s, i) => { const k = s.location || '(위치 미지정)'; (groups[k] = groups[k] || []).push(i); });
    const locs = Object.keys(groups).sort((a, b) => a.localeCompare(b, 'ko'));
    const searching = !!$('#stockQ').value.trim();
    let fold; try { fold = new Set(JSON.parse(store.get('stockFold', '[]'))); } catch (_) { fold = new Set(); }
    const totQ = list.reduce((a, s) => a + num(s.qty), 0);
    const totA = list.reduce((a, s) => a + num(s.area), 0);
    const sum = list.length ? `<div class="stk-sum"><b>${searching ? '검색 ' : ''}현재고 ${fmt(totQ)}</b><span>${locs.length}곳 · ${list.length}건 · ${fmt(r2(totA))}㎡</span>${locs.length > 1 ? '<button type="button" class="link" data-fold></button>' : ''}</div>${list.length >= 150 ? '<div class="notice info">많아서 150건까지만 보입니다. 검색으로 좁혀 보세요.</div>' : ''}` : '';
    box.innerHTML = list.length ? sum + locs.map(loc => {
      const idx = groups[loc];
      const tot = idx.reduce((a, i) => a + num(list[i].qty), 0);
      const shut = !searching && fold.has(loc);
      return `<button type="button" class="loc-h ${shut ? 'shut' : ''}" data-loc="${esc(loc)}"><span class="chev">›</span><b>${esc(loc)}</b><span class="cnt">${idx.length}건 · 합계 <b>${fmt(tot)}</b></span></button>`
        + `<div class="loc-body ${shut ? 'hidden' : ''}">${idx.map(i => itemHtml(list[i], i)).join('')}</div>`;
    }).join('') : '<div class="empty">검색된 재고가 없습니다.</div>';
    const saveFold = () => store.set('stockFold', JSON.stringify([...fold]));
    const setShut = (h, shut) => {
      h.classList.toggle('shut', shut);
      h.nextElementSibling.classList.toggle('hidden', shut);
      shut ? fold.add(h.dataset.loc) : fold.delete(h.dataset.loc);
    };
    bindFold(box, '.loc-h', '[data-fold]', setShut, saveFold);
    $$('[data-i]', box).forEach(el => el.onclick = () => openSheet(list[Number(el.dataset.i)]));
  } catch (err) { if (seq === stockSeq) box.innerHTML = `<div class="notice err">${esc(err.message)}</div>`; }
}
async function loadStockByDate(box, seq) {
  const month = stkMonth();
  try {
    let list = await rpc('stockList', $('#stockQ').value, { month });
    if (seq !== stockSeq || stkMode() !== 'date' || stkMonth() !== month) return; // 그새 바뀜
    // 서버가 옛 버전이어도 맞게: 이 폰에서도 월로 거르고 입고일 최신순
    list = list.filter(s => month === 'all' || String(s.date || '').startsWith(month))
      .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')) || String(a.itemName).localeCompare(String(b.itemName), 'ko'));
    const searching = !!$('#stockQ').value.trim();
    const totQ = list.reduce((a, s) => a + num(s.qty), 0);
    const totA = list.reduce((a, s) => a + num(s.area), 0);
    const days = [...new Set(list.map(s => s.date || ''))];
    const mLabel = month === 'all' ? '전체 기간' : `${Number(month.slice(5))}월`;
    const sum = `<div class="stk-sum"><b>${mLabel} 입고분 ${fmt(totQ)}${searching ? ' (검색)' : ''}</b><span>${new Set(list.map(s => s.location || '')).size}곳 · ${list.length}건 · ${fmt(r2(totA))}㎡</span></div>${list.length >= 1000 ? '<div class="notice info">많아서 1,000건까지만 보입니다. 검색으로 좁혀 보세요.</div>' : ''}`;
    if (!list.length) {
      box.innerHTML = sum + `<div class="empty">${esc(mLabel)}에 입고된 재고(남아 있는 것)가 없습니다.<br/>위에서 다른 달을 골라 보세요.</div>`;
      return;
    }
    let html = sum, last = null;
    list.forEach((s, i) => {
      const d = s.date || '';
      if (d !== last) {
        const same = list.filter(x => (x.date || '') === d);
        html += `<div class="date-h"><b>${esc(dateLabel(d))}</b><span class="cnt">${same.length}건 · 합계 <b>${fmt(same.reduce((a, x) => a + num(x.qty), 0))}</b></span></div>`;
        last = d;
      }
      html += itemHtml(s, i, { loc: true });
    });
    box.innerHTML = html;
    $$('[data-i]', box).forEach(el => el.onclick = () => openSheet(list[Number(el.dataset.i)]));
  } catch (err) { if (seq === stockSeq) box.innerHTML = `<div class="notice err">${esc(err.message)}</div>`; }
}
$('#stockQ').addEventListener('input', () => { clearTimeout(stockTimer); stockTimer = setTimeout(loadStock, 300); });
let mineTimer = null;
$('#mineQ').addEventListener('input', () => { clearTimeout(mineTimer); mineTimer = setTimeout(loadMine, 400); });

// ---------- 승인·반려 결과 알림 ----------
// 승인 대기 중인 내 요청이 있을 때만 8초마다 확인한다(바뀐 게 있을 때만 목록을 받음 — 전송량 절약).
// 화면을 가리지 않게 상단바 빈 곳에 잠깐 + [내 기록] 탭에 숫자(내 기록을 열면 지워짐)
const MINE_MS = 8000;
let mineBusy = false, mineAgain = false, mineRev = null, chipTimer = null;
const watchGet = () => {
  let w = null;
  try { w = JSON.parse(store.get('mineWatch', 'null')); } catch (_) {}
  return w && META && w.who === META.user.loginId ? w : null;
};
const watchSet = (w) => store.set('mineWatch', JSON.stringify(w));
/** 받은 기록을 이전 대기 목록과 비교. 새로 승인·반려된 건수를 돌려준다 */
function noteMine(list) {
  const old = watchGet() || { pend: [], ok: 0, no: 0 };
  const now = new Map(list.map(r => [r._col + '|' + r.id, r.review]));
  let ok = 0, no = 0;
  old.pend.forEach(k => { const v = now.get(k); if (v === 'approved' || v === 'edited') ok++; else if (v === 'rejected') no++; });
  watchSet({ who: META.user.loginId, pend: [...now].filter(([, v]) => v === 'pending').map(([k]) => k), ok: old.ok + ok, no: old.no + no });
  return { ok, no };
}
function drawMineBadge() {
  const w = watchGet() || { ok: 0, no: 0 }, n = w.ok + w.no, b = $('#mineCnt');
  b.textContent = n > 99 ? '99+' : n;
  b.className = 'tab-cnt' + (w.no ? ' no' : '') + (n ? '' : ' hidden');
  b.setAttribute('aria-label', [w.ok && `승인 ${w.ok}건`, w.no && `반려 ${w.no}건`].filter(Boolean).join(', '));
}
function clearMineBadge() { const w = watchGet(); if (w) watchSet({ ...w, ok: 0, no: 0 }); drawMineBadge(); }
function showMineChip({ ok, no }) {
  const c = $('#mineChip');
  c.textContent = no ? `반려 ${no}건${ok ? ` · 승인 ${ok}` : ''}` : (ok > 1 ? `✓ 승인 ${ok}건` : '✓ 승인됨');
  c.className = 'mine-chip' + (no ? ' no' : '');
  clearTimeout(chipTimer);
  chipTimer = setTimeout(() => c.classList.add('hidden'), no ? 8000 : 5000);
  vibrate(40);
}
async function checkMine(force = false) {
  if (!META || document.hidden) return;
  if (mineBusy) { mineAgain = mineAgain || force; return; }
  const w = watchGet();
  if (!force && w && !w.pend.length) return;
  mineBusy = true;
  try {
    const rev = await rpcRaw('rev');
    if (force || rev !== mineRev) {
      const list = await rpcRaw('myRecent', {});
      if (!META) return;
      const r = noteMine(list);
      mineRev = rev;
      drawMineBadge();
      if (r.ok || r.no) {
        showMineChip(r);
        // 내 기록을 보고 있으면 목록도 새로 고침 (펼쳐 보거나 입력 중이면 그대로 둠)
        if (!$('#pgMine').classList.contains('hidden') && !$('#mineQ').value.trim() && !$('#mineList .resub-form, #mineList .mr-d:not(.hidden)')) {
          const y = window.scrollY;
          await loadMine();
          window.scrollTo(0, y);
        }
      }
    }
  } catch (_) { /* 신호가 끊기면 다음 차례에 다시 확인 */ } finally {
    mineBusy = false;
    if (mineAgain) { mineAgain = false; checkMine(true); }
  }
}
setInterval(checkMine, MINE_MS);
document.addEventListener('visibilitychange', () => { if (!document.hidden) checkMine(); });
$('#mineChip').onclick = () => { $('#mineChip').classList.add('hidden'); tab('pgMine'); };

// ---------- 내 기록 탭 (출고 · 입고 · 실사 통합 표시) ----------
let mineSeq = 0;
async function loadMine() {
  const seq = ++mineSeq;
  const box = $('#mineList');
  box.innerHTML = '<div class="empty"><span class="spin"></span>불러오는 중</div>';
  try {
    const mq = $('#mineQ').value.trim();
    const list = await rpc('myRecent', { q: mq });
    if (seq !== mineSeq) return;
    if (!mq) { noteMine(list); clearMineBadge(); } // 여기서 직접 보므로 표시를 지움
    // 확인할 것 먼저: 반려 → 승인 대기 → 처리 완료(한 줄). 줄을 누르면 상세가 펼쳐진다
    const KIND = { outbound: '출고', inbound: '입고', moves: '이동', counts: '실사' };
    const md = (d) => { const m = /^\d{4}-(\d{2})-(\d{2})/.exec(d || ''); return m ? `${Number(m[1])}/${Number(m[2])}` : (d || ''); };
    const qtyOf = (o) => {
      if (o._col === 'counts') { const d = num(o.diff); return d === 0 ? '일치' : (d > 0 ? '+' : '') + fmt(d); }
      const q = fmt(o.review === 'rejected' ? (o.origQty ?? o.qty) : o.qty);
      return ({ inbound: '+', outbound: '-' }[o._col] || '') + q;
    };
    const detail = (o) => {
      const changed = o.review === 'edited' && o.origQty != null && num(o.origQty) !== num(o.qty);
      const kv = [
        ['날짜', o.date], ['품목코드', o.itemCode || o.code], ['규격', spec(o) === '-' ? '' : spec(o)], ['Lot', o.lot],
        ...(o._col === 'moves' ? [['이동', `${o.from} → ${o.to}`]] : [['위치', o.location]]),
        ...(o._col === 'outbound' ? [['거래처', o.partner || '미입력'], ['현장', o.site], ['전표번호', o.invoice]] : []),
        ...(o._col === 'counts' ? [['전산 → 실사', `${fmt(o.sysQty)} → ${fmt(o.realQty)}`], ['재고 반영', o.applied ? '반영됨' : '반영 안 됨']] : []),
        ['수량 변경', changed ? `${fmt(o.origQty)} → ${fmt(o.qty)}` : ''],
        [o.review === 'rejected' ? '반려한 사람' : '승인자', o.reviewedBy], ['사무실 메모', o.reviewNote], ['반려 사유', o.rejectReason],
        ['보낸 메시지', o.resubmitMsg], ['메모', o.memo]
      ].filter(([, v]) => v);
      return `<div class="mr-d hidden">${kv.map(([k, v]) => `<div><span>${k}</span><b>${esc(v)}</b></div>`).join('')}</div>`;
    };
    const wrap = (o, line) => `<div class="mr"><div class="it">${line}</div>${detail(o)}</div>`;
    // 반려·대기: 두 줄 + 버튼
    const big = (o) => {
      const rej = o.review === 'rejected';
      const place = o._col === 'moves' ? `${o.from} → ${o.to}` : o.location;
      const info = rej ? `사유: ${o.rejectReason || '-'}`
        : [md(o.date), o._col === 'outbound' && (o.partner || '거래처 미입력'), place, o.lot && 'Lot ' + o.lot].filter(Boolean).join(' · ');
      const again = !rej && num(o.resubmitCount) > 0 ? '<span class="badge w">재요청함</span>' : '';
      const id = `${o._col}|${esc(o.id)}`;
      const btn = rej ? `<button class="act-btn" type="button" data-resub="${id}" aria-label="재승인 요청">재요청</button>`
        : `<button class="act-btn del" type="button" data-cancel="${id}" aria-label="기록 취소">취소</button>`;
      return wrap(o, `<div class="m"><b><i>${KIND[o._col]}</i>${esc(o.itemName)}</b><span class="${rej ? 'rej' : ''}">${esc(info)}</span>${again}</div><div class="q">${qtyOf(o)}</div><div class="it-acts">${btn}</div>`);
    };
    // 처리 완료: 한 줄
    const small = (o) => wrap(o, `<span class="dt">${md(o.date)}</span><div class="m"><b><i>${KIND[o._col]}</i>${esc(o.itemName)}</b></div>${o.review === 'edited' ? '<span class="badge b">수정 승인</span>' : ''}<div class="q">${qtyOf(o)}</div>`);
    const rejs = list.filter(o => o.review === 'rejected'), pends = list.filter(o => o.review === 'pending');
    const dones = list.filter(o => o.review !== 'rejected' && o.review !== 'pending');
    let fold; try { fold = new Set(JSON.parse(store.get('mineFold', '[]'))); } catch (_) { fold = new Set(); }
    const doneShut = !mq && fold.has('done');
    const sec = (cls, title, hint, rows) => rows.length ? `<div class="loc-h ${cls}"><b>${title} ${rows.length}</b><span class="cnt">${hint}</span></div><div class="loc-body">${rows.map(big).join('')}</div>` : '';
    box.innerHTML = list.length
      ? (mq ? `<div class="stk-sum"><b>검색 결과 ${list.length}건${list.length >= 300 ? ' (300건까지)' : ''}</b></div>` : '')
        + sec('h-rej', '반려', '확인 후 다시 요청하세요', rejs) + sec('h-pend', '승인 대기', '사무실 확인 중', pends)
        + (dones.length ? `<button type="button" class="loc-h ${doneShut ? 'shut' : ''}" data-mk="done"><span class="chev">›</span><b>처리 완료 ${dones.length}</b><span class="cnt">${mq ? '' : '최근 기록'}</span></button><div class="loc-body ${doneShut ? 'hidden' : ''}">${dones.map(small).join('')}</div>` : '')
      : `<div class="empty">${mq ? '검색된 기록이 없습니다.' : '아직 모바일로 처리한 기록이 없습니다.'}</div>`;
    const saveFold = () => store.set('mineFold', JSON.stringify([...fold]));
    const setShut = (h, shut) => {
      h.classList.toggle('shut', shut);
      h.nextElementSibling.classList.toggle('hidden', shut);
      shut ? fold.add(h.dataset.mk) : fold.delete(h.dataset.mk);
    };
    bindFold(box, '[data-mk]', '[data-mfold]', setShut, saveFold);
    $$('.mr > .it', box).forEach(it => it.onclick = () => it.nextElementSibling.classList.toggle('hidden'));
    $$('[data-cancel]', box).forEach(b => b.onclick = async (e) => {
      e.stopPropagation();
      const [col, id] = b.dataset.cancel.split('|');
      const o = list.find(x => x._col === col && String(x.id) === id);
      if (!confirm(`${col === 'inbound' ? '입고' : col === 'moves' ? '위치이동' : '출고'} 기록을 취소할까요?\n${o ? o.itemName + ' ' + fmt(o.qty) : ''}\n\n(승인 전이라 재고에는 영향이 없습니다)`)) return;
      b.disabled = true;
      try { await rpc('mobileCancel', col, id); toast('기록을 취소했습니다'); loadMine(); }
      catch (err) { toast(err.message, true); b.disabled = false; }
    });
    // 반려된 기록: 메시지(+필요하면 수량 수정) 보내고 다시 승인 요청
    $$('[data-resub]', box).forEach(b => b.onclick = (e) => {
      e.stopPropagation();
      const mr = b.closest('.mr');
      const old = mr.querySelector('.resub-form');
      if (old) { old.remove(); return; }
      const [col, id] = b.dataset.resub.split('|');
      const o = list.find(x => x._col === col && String(x.id) === id);
      if (!o) return;
      const f = document.createElement('div');
      f.className = 'resub-form';
      f.innerHTML = `<div class="muted" style="font-size:13px;margin-bottom:10px">반려 사유: <b>${esc(o.rejectReason || '-')}</b>${o.reviewedBy ? ' (' + esc(o.reviewedBy) + ')' : ''}</div>
        <label class="fld">사무실에 보낼 메시지<input class="rs-msg" placeholder="예) 수량 다시 확인했습니다 / 위치 맞습니다" /></label>
        <label class="fld"><span>수량 <span class="muted" style="font-weight:400">(고칠 때만 바꾸세요)</span></span><input class="rs-qty" type="number" inputmode="decimal" step="any" value="${esc(o.origQty ?? o.qty)}" /></label>
        <div class="btns"><button type="button" class="btn rs-close">닫기</button><button type="button" class="btn primary rs-ok">재승인 요청 보내기</button></div>`;
      mr.append(f);
      f.querySelector('.rs-msg').focus();
      f.querySelector('.rs-close').onclick = () => f.remove();
      f.querySelector('.rs-ok').onclick = async (ev) => {
        const msg = f.querySelector('.rs-msg').value.trim();
        if (!msg) return toast('사무실에 보낼 메시지를 입력하세요', true);
        const q = num(f.querySelector('.rs-qty').value);
        if (q <= 0) return toast('수량을 확인하세요', true);
        ev.target.disabled = true;
        try { await rpc('mobileResubmit', col, id, msg, q); toast('재승인 요청을 보냈습니다'); await loadMine(); checkMine(true); }
        catch (err) { toast(err.message, true); ev.target.disabled = false; }
      };
    });
  } catch (err) { box.innerHTML = `<div class="notice err">${esc(err.message)}</div>`; }
}

// ---------- 모드 1: QR 출고 목록 (연속 스캔) ----------
function addToCart(st) {
  const ex = cart.find(c => c.key === st.key);
  if (ex) {
    ex.qty = Math.min(st.qty, num(ex.qty) + 1);
    ex.s = st;
    toast(`${st.itemName} 수량 +1 → ${fmt(ex.qty)}`);
  } else {
    cart.push({ key: st.key, qty: Math.min(1, st.qty), s: st });
    toast(`담김: ${st.itemName} (현재 재고 ${fmt(st.qty)})`);
  }
  vibrate(60);
  saveCart();
  drawCart();
}
// 거래처·현장·메모 입력값과 펼침 상태. 수량 변경·추가 스캔으로 목록을 다시 그려도 유지한다 (null = 지난번 값으로 시작)
let cartForm = null;
const cartOptText = () => [cartForm.partner, cartForm.site, cartForm.memo].map(x => x.trim()).filter(Boolean).join(' · ');
function drawCart() {
  const box = $('#cartBox');
  if (!box) return;
  if (scanMode === 'out') {
    $('#scanTitle').textContent = cart.length ? '다음 QR 스캔 (출고)' : MODE_META.out.title;
  }
  if (!cart.length) { box.innerHTML = ''; cartForm = null; return; }
  const partners = (META && META.partners) || [];
  if (!cartForm) cartForm = { open: false, partner: store.get('lastPartner') || '', site: store.get('lastSite') || '', memo: '' };
  const total = cart.reduce((a, c) => a + num(c.qty), 0);
  box.innerHTML = `<div class="card cart">
    <div class="card-t row" style="justify-content:space-between;align-items:center"><span>출고 목록 <span class="cnt-pill">${cart.length}</span></span><button class="link" id="cartClear" type="button">모두 비우기</button></div>
    <div class="list">${cart.map((c, i) => `<div class="ci">
      <div class="m"><b>${esc(c.s.itemName)}</b><span>${esc(c.s.location)}${c.s.lot ? ' · Lot ' + esc(c.s.lot) : ''}</span><span>현재 재고 ${fmt(c.s.qty)}<button class="all" type="button" data-all="${i}">전체</button></span></div>
      <div class="stepper sm"><button type="button" data-dec="${i}" aria-label="빼기">−</button><input data-q="${i}" type="number" inputmode="decimal" value="${esc(c.qty)}" /><button type="button" data-inc="${i}" aria-label="더하기">+</button></div>
      <button class="rm" type="button" data-rm="${i}" aria-label="삭제">×</button></div>`).join('')}</div>
    <details class="opt" id="cOpt" ${cartForm.open ? 'open' : ''}><summary><span class="t"><b>거래처 · 현장 · 메모</b><small id="cOptSum">${esc(cartOptText()) || '선택 입력 · 눌러서 펼치기'}</small></span><svg class="chev" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg></summary><div class="opt-b">
      <label class="fld">거래처<input id="cPartner" list="dlP" value="${esc(cartForm.partner)}" placeholder="비워두면 사무실에서 입력" /></label>
      <label class="fld">현장<input id="cSite" value="${esc(cartForm.site)}" placeholder="(선택) 직접 입력" autocomplete="off" /></label>
      <label class="fld">메모<input id="cMemo" value="${esc(cartForm.memo)}" placeholder="차량번호, 특이사항 등" /></label>
      <datalist id="dlP">${partners.map(p => `<option value="${esc(p)}"></option>`).join('')}</datalist>
    </div></details>
    <div class="sticky-go"><button class="btn primary big" id="goOut" type="button">${cart.length}건 출고 (총 ${fmt(total)})</button></div>
  </div>`;
  $('#cOpt').ontoggle = (e) => { if (cartForm) cartForm.open = e.target.open; };
  [['#cPartner', 'partner'], ['#cSite', 'site'], ['#cMemo', 'memo']].forEach(([id, k]) => {
    $(id).oninput = (e) => { cartForm[k] = e.target.value; $('#cOptSum').textContent = cartOptText() || '선택 입력 · 눌러서 펼치기'; };
  });
  const clamp = (c, v) => Math.max(0, Math.min(c.s.qty, v));
  const upd = () => { saveCart(); drawCart(); };
  $$('[data-dec]', box).forEach(b => b.onclick = () => { const c = cart[b.dataset.dec]; c.qty = clamp(c, num(c.qty) - 1); upd(); });
  $$('[data-inc]', box).forEach(b => b.onclick = () => { const c = cart[b.dataset.inc]; c.qty = clamp(c, num(c.qty) + 1); upd(); });
  $$('[data-all]', box).forEach(b => b.onclick = () => { const c = cart[b.dataset.all]; c.qty = c.s.qty; upd(); });
  $$('[data-rm]', box).forEach(b => b.onclick = () => { cart.splice(Number(b.dataset.rm), 1); upd(); });
  $$('[data-q]', box).forEach(inp => inp.onchange = () => { const c = cart[inp.dataset.q]; c.qty = clamp(c, num(inp.value)); upd(); });
  $('#cartClear').onclick = () => { if (confirm('출고 목록을 모두 비울까요?')) { cart = []; upd(); } };
  $('#goOut').onclick = submitCart;
}
async function submitCart() {
  const bad = cart.find(c => num(c.qty) <= 0);
  if (bad) return toast(`${bad.s.itemName}: 수량을 입력하세요`, true);
  const partner = ($('#cPartner') || {}).value?.trim() || '';
  const site = ($('#cSite') || {}).value?.trim() || '';
  const memo = ($('#cMemo') || {}).value?.trim() || '';
  const lines = cart.map(c => `· ${c.s.itemName} ${fmt(c.qty)}${c.s.unit ? ' ' + c.s.unit : ''}`).join('\n');
  if (!confirm(`${cart.length}건 출고할까요?\n\n${lines}\n\n거래처: ${partner || '(사무실에서 입력)'}`)) return;
  const btn = $('#goOut');
  btn.disabled = true; btn.innerHTML = '<span class="spin"></span>처리 중...';
  try {
    const rows = await rpc('mobileOutboundBatch', { items: cart.map(c => ({ key: c.key, qty: num(c.qty) })), partner, site, memo });
    if (partner) { store.set('lastPartner', partner); if (!META.partners.includes(partner)) META.partners.push(partner); }
    store.set('lastSite', site);
    const units = Object.fromEntries(cart.map(c => [c.key, c.s.unit || 'EA']));
    cart = []; cartForm = null; saveCart(); lookupCache.clear();
    vibrate(120); beep(true);
    showDone(rows, units);
  } catch (err) {
    beep(false); toast(err.message, true);
    btn.disabled = false; drawCart();
  }
}
function showDone(rows, units) {
  const r0 = rows[0];
  $('#pgDone').innerHTML = `<div class="done">
    <div class="ok"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg></div>
    <h2>출고 기록 완료</h2>
    <p>${esc(r0.invoice)} · ${r0.partner ? esc(r0.partner) : '거래처는 사무실에서 입력'}${r0.site ? ' / ' + esc(r0.site) : ''}</p>
    <div class="list boxed">${rows.map(r => `<div class="it"><div class="m"><b>${esc(r.itemName)}</b><span>${esc(r.location)}${r.lot ? ' · Lot ' + esc(r.lot) : ''} · 승인 후 현재 재고 ${fmt(r.remain)}</span></div><div class="q">-${fmt(r.qty)}<small>${esc(units[keyOfRow(r)] || 'EA')}</small></div></div>`).join('')}</div>
    <p style="font-size:13px;margin-top:12px"><span class="badge w">사무실 승인 대기</span> 승인되면 재고에 반영됩니다. 결과는 [내 기록]에서 볼 수 있습니다</p>
    <div class="btns"><button class="btn primary big" id="dHome">확인</button></div></div>`;
  show('pgDone');
  $('#dHome').onclick = () => { tab('pgScan'); setMode('out'); };
}

start();
