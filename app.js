'use strict';

const CONFIG = {
  gitlabUrl: 'https://gitlab.qcourse.ru',
  clientId: '4be53ab2136c0e76f5e54a8445a4724edf72c84a1d6ab0d721242415a510e6e5',             // Application ID из GitLab; пусто - вход без GitLab, по ФИО
  redirectUri: '',          // пусто - адрес самой страницы без параметров
  manualFallback: true,     // пускать по ФИО, если GitLab не отвечает дольше gitlabTimeoutMs
  gitlabTimeoutMs: 60_000,
  allowMissingDevices: true, // разрешить начать без камеры или микрофона после предупреждения

  screen: { width: 1920, height: 1080, fps: 5, bitrate: 400_000 },
  cam: { width: 320, height: 240, fps: 15, bitrate: 120_000 },
  audioBitrate: 32_000,
  mimeTypes: [
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm;codecs=h264,opus',
    'video/webm',
    'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
    'video/mp4',
  ],
  timesliceMs: 5000,
  trialMs: 7000,
  stallMs: 30_000,
  muteMs: 10_000,
  lowSpaceBytes: 1e9,
  resumeMaxAgeMs: 3 * 3600_000, // более старые прерванные записи не предлагать продолжить
  keepSessions: 2,              // при старте новой записи более старые удаляются из браузера,
  keepMinAgeMs: 24 * 3600_000,  // но только если им больше суток
  signal: { // предупреждения на шаге «Проверка»
    everyMs: 2000,
    checks: 4,        // столько плохих проверок подряд до предупреждения
    stillDiff: 0.05,  // средняя разница соседних кадров, 0-255
    dark: 12,         // средняя яркость, 0-255
    micQuiet: 0.003,  // пик до первого услышанного звука, около -50 дБ
    micDead: 0.0001,  // пик после него, около -80 дБ: молчать можно
  },
};

const $ = id => document.getElementById(id);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const isMac = /Mac/.test(navigator.platform || navigator.userAgent);
const isWindows = /Win/.test(navigator.platform || navigator.userAgent);
const isSafari = /Safari/.test(navigator.userAgent) && !/Chrom/.test(navigator.userAgent);
const NAMES = { screen: 'Экран', cam: 'Камера', mic: 'Микрофон' };
const STREAMS = ['screen', 'cam'];

const S = {
  step: 'login',
  user: null,
  tracks: { screen: null, cam: null, mic: null },
  mutedSince: {},
  recs: { screen: null, cam: null },
  seg: { screen: 0, cam: 0 },
  failures: { screen: 0, cam: 0 },
  recording: false,
  expected: [],
  session: null,
  log: [],
  bytes: 0,
  memChunks: [],
  pending: new Set(),
  storageError: false,
  busy: false,
  signals: { cam: '', mic: '' },
  files: [],
};

// ---------- журнал ----------

let logDirty = false;

function log(event, data) {
  S.log.push({ t: new Date().toISOString(), event, ...data });
  logDirty = true;
}

const errText = e => (e && e.name ? `${e.name}: ${e.message}` : String(e));

async function saveSession() {
  if (!S.session) return;
  logDirty = false;
  try {
    await within(dbRun('sessions', 'readwrite', s => s.put({ ...S.session, log: S.log })));
  } catch (e) {
    logDirty = true;
    storageFailed(e);
  }
}

function storageFailed(e) {
  if (S.storageError) return;
  S.storageError = true;
  log('storage-error', { error: errText(e) });
}

// ---------- IndexedDB ----------

let dbPromise = null;

function openDb() {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open('exam-recorder', 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('sessions', { keyPath: 'id' });
      req.result.createObjectStore('chunks', { keyPath: ['sid', 'stream', 'seg', 'num'] });
    };
    req.onsuccess = () => {
      req.result.onclose = () => { dbPromise = null; };
      resolve(req.result);
    };
    req.onerror = () => reject(req.error);
  }).catch(e => { dbPromise = null; throw e; });
  return dbPromise;
}

async function dbRun(store, mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode, { durability: 'strict' });
    const req = fn(tx.objectStore(store));
    tx.oncomplete = () => resolve(req.result);
    tx.onabort = tx.onerror = () => reject(tx.error || req.error);
  });
}

// Зависшая операция IndexedDB не должна держать запись и завершение.
function within(promise, ms = 20_000) {
  return Promise.race([promise, sleep(ms).then(() => { throw Object.assign(new Error('хранилище не отвечает'), { timeout: true }); })]);
}

const chunkKey = c => `${c.stream}/${c.seg}/${c.num}`;
const chunkRange = sid => IDBKeyRange.bound([sid], [sid, []]);
const loadChunks = sid => dbRun('chunks', 'readonly', s => s.getAll(chunkRange(sid)));

async function deleteSession(sid) {
  await dbRun('chunks', 'readwrite', s => s.delete(chunkRange(sid)));
  await dbRun('sessions', 'readwrite', s => s.delete(sid));
}

async function saveChunk(chunk) {
  try {
    await within(dbRun('chunks', 'readwrite', s => s.put(chunk)));
  } catch (first) {
    try { // некоторые браузеры не всегда умеют класть в IndexedDB именно Blob
      if (first?.timeout) throw first;
      const blob = await chunk.blob.arrayBuffer();
      await within(dbRun('chunks', 'readwrite', s => s.put({ ...chunk, blob })));
    } catch (e) {
      S.memChunks.push(chunk);
      storageFailed(e);
      refresh();
      return;
    }
  }
  if (S.storageError) {
    S.storageError = false;
    log('storage-ok');
    refresh();
  }
}

// ---------- вход ----------

const redirectUri = () => CONFIG.redirectUri || location.origin + location.pathname;

function base64url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

const randomString = () => base64url(crypto.getRandomValues(new Uint8Array(32)));

// Попытка входа живёт в sessionStorage, чтобы отсчёт пережил уход на GitLab и возврат.
let attempt = null, storageBlocked = false;
try {
  attempt = JSON.parse(sessionStorage.getItem('gitlabAttempt') || 'null');
} catch {
  storageBlocked = true;
}
let loginTimer = 0;

function saveAttempt(value) {
  attempt = value;
  if (value) sessionStorage.setItem('gitlabAttempt', JSON.stringify(value));
  else sessionStorage.removeItem('gitlabAttempt');
}

const newAttempt = () => ({ first: Date.now(), left: false, probes: [] });
const timeLeft = () => Math.max(0, attempt.first + CONFIG.gitlabTimeoutMs - Date.now());

function countdown(text, busy = false) {
  clearInterval(loginTimer);
  $('loginStatus').classList.toggle('busy', busy);
  const show = () => {
    const s = Math.ceil(timeLeft() / 1000);
    $('loginStatus').textContent = `${text} ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
    $('loginStatus').style.setProperty('--left', `${timeLeft() / CONFIG.gitlabTimeoutMs * 100}%`);
  };
  show();
  loginTimer = setInterval(show, 500);
}

function stopCountdown() {
  clearInterval(loginTimer);
  $('loginStatus').textContent = '';
  $('loginStatus').classList.remove('busy');
  $('loginStatus').style.removeProperty('--left');
}

// Возвращает { status, body } или null, если GitLab не ответил (сеть, таймаут, 5xx).
async function askGitlab(step, path, options, maxMs = 10_000) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), maxMs);
  let answer = null, result;
  try {
    const resp = await fetch(CONFIG.gitlabUrl + path, { cache: 'no-store', ...options, signal: abort.signal });
    const body = await resp.json().catch(() => null);
    result = resp.status;
    if (resp.status < 500 && !(resp.ok && !body)) answer = { status: resp.status, body: body || {} };
  } catch (e) {
    result = abort.signal.aborted ? 'timeout' : errText(e);
  }
  clearTimeout(timer);
  if (attempt) {
    attempt.probes.push({ t: new Date().toISOString(), step, result, online: navigator.onLine });
    saveAttempt(attempt);
  }
  return answer;
}

async function waitGitlab(step, path, options) {
  stopCountdown();
  $('loginStatus').textContent = 'Проверяем GitLab...';
  $('loginStatus').classList.add('busy');
  for (;;) {
    const answer = await askGitlab(step, path, options, Math.min(10_000, Math.max(3000, timeLeft())));
    if (answer) {
      stopCountdown();
      return answer;
    }
    if (!timeLeft()) {
      stopCountdown();
      throw Object.assign(new Error('GitLab не отвечает'), { noAnswer: true });
    }
    countdown('GitLab не отвечает, повторяем, осталось', true);
    await sleep(Math.min(3000, timeLeft()));
  }
}

function showFioForm(reason) {
  $('fioForm').dataset.reason = reason;
  $('fioForm').hidden = false;
}

function offerFio(reason) {
  stopCountdown();
  $('loginError').textContent = CONFIG.manualFallback
    ? 'Вход через GitLab не удался. Укажите ФИО.'
    : 'GitLab не отвечает. Повторите позже.';
  if (CONFIG.manualFallback) showFioForm(reason);
}

// Пробный запрос уже проходил, но сама страница входа могла зависнуть.
function waitForLoginPage() {
  if (!CONFIG.manualFallback) return;
  countdown('Вход по ФИО через');
  const timer = setInterval(() => {
    if (S.user || !attempt?.left) return clearInterval(timer);
    if (timeLeft()) return;
    clearInterval(timer);
    offerFio('страница входа GitLab не открылась или вход не закончен');
  }, 500);
}

function loginFailed(e) {
  log('login-error', { error: errText(e), attempt });
  if (e.noAnswer) return offerFio(e.message);
  saveAttempt(null);
  stopCountdown();
  $('loginError').textContent = `Не удалось войти: ${e.message}. Войдите ещё раз.`;
}

async function loginClick() {
  $('oauthBtn').disabled = true;
  $('loginError').textContent = '';
  saveAttempt(attempt ? { ...attempt, left: false } : newAttempt());
  try {
    await waitGitlab('probe', '/api/v4/version');
    if (S.user) return;
    saveAttempt({ ...attempt, left: true });
    await oauthStart();
    waitForLoginPage();
  } catch (e) {
    loginFailed(e);
  }
  $('oauthBtn').disabled = false;
}

const TRANSLIT = Object.fromEntries('а-a б-b в-v г-g д-d е-e ё-e ж-zh з-z и-i й-y к-k л-l м-m н-n о-o п-p р-r с-s т-t у-u ф-f х-kh ц-ts ч-ch ш-sh щ-shch ъ- ы-y ь- э-e ю-yu я-ya'
  .split(' ').map(x => x.split('-')));

function fioToLogin(fio) {
  const latin = fio.normalize('NFC').replace(/[а-яё]/gi, c => {
    const t = TRANSLIT[c.toLowerCase()];
    return c === c.toLowerCase() ? t : t.charAt(0).toUpperCase() + t.slice(1);
  });
  const safe = latin.normalize('NFD').replace(/\p{M}/gu, '').replace(/[^A-Za-z0-9]+/g, '-').slice(0, 60).replace(/^-|-$/g, '');
  return `nogitlab-${safe || 'noname'}`;
}

function fioLogin(fio) {
  window.stop(); // переход на GitLab мог ещё висеть и увести со страницы
  log('login-without-gitlab', {
    fio,
    reason: $('fioForm').dataset.reason,
    firstAttempt: attempt && new Date(attempt.first).toISOString(),
    probes: attempt?.probes || [],
  });
  setUser({ login: fioToLogin(fio), name: fio, auth: 'no-gitlab' });
}

async function oauthStart() {
  const verifier = randomString();
  const state = randomString();
  sessionStorage.setItem('oauth', JSON.stringify({ verifier, state }));
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  location.assign(`${CONFIG.gitlabUrl}/oauth/authorize?` + new URLSearchParams({
    client_id: CONFIG.clientId,
    redirect_uri: redirectUri(),
    response_type: 'code',
    scope: 'read_user',
    state,
    code_challenge: base64url(new Uint8Array(hash)),
    code_challenge_method: 'S256',
  }));
}

async function oauthFinish(params) {
  const saved = JSON.parse(sessionStorage.getItem('oauth') || 'null');
  sessionStorage.removeItem('oauth');
  history.replaceState(null, '', location.pathname);
  if (!saved || params.get('state') !== saved.state) throw new Error('не совпал параметр state');
  if (params.get('error')) throw new Error(params.get('error_description') || params.get('error'));
  saveAttempt({ ...(attempt || newAttempt()), first: Date.now(), left: false });
  const { status, body } = await waitGitlab('token', '/oauth/token', {
    method: 'POST',
    body: new URLSearchParams({
      client_id: CONFIG.clientId,
      code: params.get('code'),
      grant_type: 'authorization_code',
      redirect_uri: redirectUri(),
      code_verifier: saved.verifier,
    }),
  });
  if (status !== 200) throw new Error(body.error_description || `GitLab ответил ${status}`);
  sessionStorage.setItem('token', body.access_token);
}

async function fetchUser() {
  const token = sessionStorage.getItem('token');
  if (!token) return null;
  if (!attempt) saveAttempt(newAttempt());
  const { status, body } = await waitGitlab('user', '/api/v4/user', { headers: { Authorization: `Bearer ${token}` } });
  if (status !== 200) sessionStorage.removeItem('token');
  if (status === 401) {
    saveAttempt(null);
    return null;
  }
  if (status !== 200) throw new Error(`GitLab ответил ${status}`);
  saveAttempt(null);
  return { login: body.username, name: body.name, auth: 'gitlab' };
}

function showUser(user) {
  S.user = user;
  $('who').textContent = user.auth === 'no-gitlab' ? `${user.name} - вход без GitLab` : user.name ? `${user.name} (${user.login})` : user.login;
}

function setUser(user) {
  log('login', user);
  showUser(user);
  setStep('check');
}

async function initLogin() {
  setStep('login');
  if (!CONFIG.clientId) {
    showFioForm('clientId не задан');
    return;
  }
  try {
    const params = new URLSearchParams(location.search);
    if (params.has('code') || params.has('error')) await oauthFinish(params);
    const user = await fetchUser();
    if (user) return setUser(user);
  } catch (e) {
    loginFailed(e);
  }
  $('oauthBtn').hidden = false;
  if (attempt?.left) {
    askGitlab('return', '/api/v4/version');
    waitForLoginPage();
  }
}

// ---------- устройства ----------

const live = track => (track && track.readyState === 'live' ? track : null);

function trackInfo(track) {
  return { label: track.label, settings: track.getSettings(), muted: track.muted };
}

function setTrack(kind, track) {
  const old = S.tracks[kind];
  S.tracks[kind] = track;
  S.mutedSince[kind] = track.muted ? Date.now() : 0;
  log('track', { kind, ...trackInfo(track) });
  track.addEventListener('ended', () => {
    if (S.tracks[kind] !== track) return;
    log('track-ended', { kind });
    if (S.recording) saveSession();
    sync();
    refresh();
  });
  track.addEventListener('mute', () => {
    if (S.tracks[kind] !== track) return;
    S.mutedSince[kind] = Date.now();
    log('track-mute', { kind });
    refresh();
  });
  track.addEventListener('unmute', () => {
    if (S.tracks[kind] !== track) return;
    S.mutedSince[kind] = 0;
    log('track-unmute', { kind });
    refresh();
  });
  if (kind === 'screen') {
    track.addEventListener('configurationchange', () => log('screen-config', trackInfo(track)));
  }
  resetSignal(kind);
  if (kind === 'mic') attachMeter(track);
  else $(`v-${kind}`).srcObject = new MediaStream([track]);
  const done = sync();
  if (old) done.then(() => old.stop());
  refresh();
  return done;
}

// После отказа браузер может потребовать новый клик, поэтому выбор простых параметров запоминается.
let plainScreenOptions = false;

async function askScreen() {
  const { width, height, fps } = CONFIG.screen;
  const video = { width: { max: width }, height: { max: height }, frameRate: { ideal: fps, max: fps } };
  if (!plainScreenOptions) {
    try {
      return await navigator.mediaDevices.getDisplayMedia({
        video: { ...video, displaySurface: 'monitor' },
        audio: false,
        monitorTypeSurfaces: 'include',
        selfBrowserSurface: 'exclude',
        surfaceSwitching: 'exclude',
      });
    } catch (e) {
      if (e.name !== 'TypeError' && e.name !== 'OverconstrainedError') throw e;
      log('screen-options-rejected', { error: errText(e) });
      plainScreenOptions = true;
    }
  }
  const stream = await navigator.mediaDevices.getDisplayMedia({ video: true });
  await stream.getVideoTracks()[0].applyConstraints(video).catch(e => log('screen-constraints-error', { error: errText(e) }));
  return stream;
}

function screenErrorText(e) {
  const again = isMac
    ? 'Выберите весь экран. Нет окна выбора - включите браузер в «Системные настройки → Конфиденциальность и безопасность → Запись экрана» и перезапустите его.'
    : 'Выберите весь экран. Нет окна выбора - перезапустите браузер.';
  return {
    NotAllowedError: `Экран не выбран. ${again}`,
    NotFoundError: `Экран не найден. ${again}`,
    NotReadableError: 'Экран недоступен. Закройте другие программы записи и выберите снова.',
    AbortError: 'Захват экрана прервался. Выберите снова.',
    InvalidStateError: 'Экран не выбран. Нажмите ещё раз.',
  }[e.name] || `Экран не выбран (${errText(e)}). Нажмите ещё раз.`;
}

async function pickScreen() {
  let stream;
  try {
    stream = await askScreen();
  } catch (e) {
    log('screen-error', { error: errText(e) });
    throw new Error(screenErrorText(e));
  }
  const track = stream.getVideoTracks()[0];
  const surface = track.getSettings().displaySurface;
  if (surface && surface !== 'monitor') {
    track.stop();
    log('screen-rejected', { surface });
    throw new Error(`Выбран${surface === 'browser' ? 'а вкладка' : 'о окно'}. Выберите весь экран.`);
  }
  if (!surface) log('screen-surface-unknown', { label: track.label });
  $('surfaceWarn').hidden = !!surface;
  if ('contentHint' in track) track.contentHint = 'detail';
  await setTrack('screen', track);
}

function deviceConstraints(kind) {
  const deviceId = $(`${kind}Sel`).value;
  const device = deviceId ? { deviceId: { exact: deviceId } } : {};
  if (kind === 'mic') {
    return { audio: { ...device, channelCount: { ideal: 1 }, echoCancellation: true, noiseSuppression: true } };
  }
  const { width, height, fps } = CONFIG.cam;
  return { video: { ...device, width: { ideal: width }, height: { ideal: height }, frameRate: { ideal: fps } } };
}

async function getDevices(kinds) {
  let constraints = Object.assign({}, ...kinds.map(deviceConstraints));
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia(constraints);
  } catch (e) {
    log('device-error', { kinds, error: errText(e) });
    if (e.name !== 'OverconstrainedError' && e.name !== 'NotFoundError' || !kinds.some(k => $(`${k}Sel`).value)) throw e;
    for (const kind of kinds) $(`${kind}Sel`).value = '';
    constraints = Object.assign({}, ...kinds.map(deviceConstraints));
    stream = await navigator.mediaDevices.getUserMedia(constraints);
  }
  await Promise.all(stream.getTracks().map(t => setTrack(t.kind === 'audio' ? 'mic' : 'cam', t)));
  fillDevices();
}

function deviceErrorText(kind, e) {
  const system = isMac
    ? ` и в «Системные настройки → Конфиденциальность и безопасность → ${NAMES[kind]}»`
    : isWindows
      ? ` и в «Параметры → Конфиденциальность → ${NAMES[kind]}»`
      : '';
  const reason = {
    NotAllowedError: `нет доступа. Разрешите в настройках сайта${system}.`,
    NotFoundError: 'не найдено. Подключите устройство и повторите.',
    NotReadableError: 'занято. Закройте Zoom, Телемост и другие вкладки, повторите.',
  }[e.name] || `ошибка (${errText(e)}). Повторите.`;
  return `${NAMES[kind]}: ${reason}`;
}

async function pickCamAndMic(kinds = ['cam', 'mic']) {
  try {
    return await getDevices(kinds);
  } catch { /* ниже пробуем по отдельности, чтобы понять, что именно не работает */ }
  const errors = [];
  for (const kind of kinds) {
    try {
      await getDevices([kind]);
    } catch (e) {
      errors.push(deviceErrorText(kind, e));
    }
  }
  if (errors.length) throw new Error(errors.join(' '));
}

async function fillDevices() {
  const devices = await navigator.mediaDevices.enumerateDevices();
  for (const [kind, type] of [['cam', 'videoinput'], ['mic', 'audioinput']]) {
    const current = live(S.tracks[kind])?.getSettings().deviceId;
    const options = devices.filter(d => d.kind === type && d.deviceId)
      .map((d, i) => new Option(d.label || `${NAMES[kind]} ${i + 1}`, d.deviceId, false, d.deviceId === current));
    $(`${kind}Sel`).replaceChildren(...(options.length ? options : [new Option('по умолчанию', '')]));
  }
}

// ---------- микрофон: уровень и сигнал ----------

let audioCtx = null, analyser = null, meterSource = null;
let lastSound = Date.now(), silenceLogged = false;

function attachMeter(track) {
  try {
    audioCtx ??= new AudioContext();
    audioCtx.resume();
    if (!analyser) {
      analyser = audioCtx.createAnalyser();
      analyser.fftSize = 2048;
    }
    meterSource?.disconnect();
    meterSource = null;
    meterSource = audioCtx.createMediaStreamSource(new MediaStream([track]));
    meterSource.connect(analyser);
    lastSound = Date.now();
  } catch (e) {
    log('meter-error', { error: errText(e) });
  }
}

function updateMeter() {
  if (!analyser || !live(S.tracks.mic)) {
    $('level').style.width = '0';
    return;
  }
  const buf = new Float32Array(analyser.fftSize);
  analyser.getFloatTimeDomainData(buf);
  const peak = buf.reduce((m, x) => Math.max(m, Math.abs(x)), 0);
  micPeak = Math.max(micPeak, peak);
  const db = 20 * Math.log10(peak + 1e-6);
  $('level').style.width = `${Math.max(0, Math.min(100, (db + 60) / 60 * 100))}%`;
  if (peak > 0.003) {
    lastSound = Date.now();
    silenceLogged = false;
  }
  const quiet = Date.now() - lastSound;
  if (S.recording && quiet > 120_000 && !silenceLogged) {
    silenceLogged = true;
    log('mic-silent', { seconds: Math.round(quiet / 1000) });
  }
}

// ---------- картинка и звук на шаге «Проверка» ----------

const frameCanvas = document.createElement('canvas');
frameCanvas.width = 32;
frameCanvas.height = 24;
const frameCtx = frameCanvas.getContext('2d', { willReadFrequently: true });
let prevFrame = null, stillCount = 0, darkCount = 0;
let micPeak = 0, micHeard = false, quietCount = 0;
let signalTimer = 0;

function resetSignal(kind) {
  if (kind === 'cam') {
    prevFrame = null;
    stillCount = darkCount = 0;
  }
  if (kind === 'mic') {
    micPeak = quietCount = 0;
    micHeard = false;
  }
}

function checkCam() {
  const video = $('v-cam');
  if (problem('cam') || video.readyState < 2) {
    resetSignal('cam');
    return '';
  }
  const { checks, stillDiff, dark } = CONFIG.signal;
  // Без сглаживания: усреднение съело бы шум матрицы, по которому видно живую камеру.
  frameCtx.imageSmoothingEnabled = false;
  frameCtx.drawImage(video, 0, 0, 32, 24);
  const frame = frameCtx.getImageData(0, 0, 32, 24).data;
  let sum = 0, diff = 0;
  for (let i = 0; i < frame.length; i++) {
    if (i % 4 === 3) continue;
    sum += frame[i];
    if (prevFrame) diff += Math.abs(frame[i] - prevFrame[i]);
  }
  const values = 32 * 24 * 3;
  darkCount = sum / values < dark ? darkCount + 1 : 0;
  stillCount = prevFrame && diff / values < stillDiff ? stillCount + 1 : 0;
  prevFrame = frame;
  return darkCount >= checks ? 'Камера: темно' : stillCount >= checks ? 'Камера: картинка не меняется' : '';
}

function checkMic() {
  const peak = micPeak;
  micPeak = 0;
  if (problem('mic') || audioCtx?.state !== 'running' || !meterSource) {
    quietCount = 0;
    return '';
  }
  const { checks, micQuiet, micDead } = CONFIG.signal;
  if (peak > micQuiet) micHeard = true;
  quietCount = peak < (micHeard ? micDead : micQuiet) ? quietCount + 1 : 0;
  return quietCount >= checks ? 'Микрофон: нет звука, скажите что-нибудь' : '';
}

function checkSignals() {
  if (document.hidden) {
    stillCount = darkCount = quietCount = 0;
    return;
  }
  showSignals({ cam: checkCam(), mic: checkMic() });
}

function showSignals(signals) {
  const texts = Object.values(signals).filter(Boolean);
  const changed = texts.join() !== Object.values(S.signals).filter(Boolean).join();
  S.signals = signals;
  if (!changed) return;
  $('signalWarn').hidden = !texts.length;
  $('signalWarn').replaceChildren(...texts.map(text => {
    const row = document.createElement('div');
    row.textContent = text;
    return row;
  }));
}

function beep() {
  if (!audioCtx) return;
  for (let i = 0; i < 3; i++) {
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.frequency.value = 880;
    gain.gain.value = 0.2;
    osc.connect(gain).connect(audioCtx.destination);
    osc.start(audioCtx.currentTime + i * 0.4);
    osc.stop(audioCtx.currentTime + i * 0.4 + 0.2);
  }
}

// ---------- рекордеры ----------

const mimeTypes = window.MediaRecorder ? CONFIG.mimeTypes.filter(m => MediaRecorder.isTypeSupported(m)) : [];
// В Safari запись в mp4 старше и надёжнее, чем в webm; профиль H.264 пусть выбирает сам.
if (isSafari) mimeTypes.sort((a, b) => (b === 'video/mp4') - (a === 'video/mp4') || b.includes('mp4') - a.includes('mp4'));

function createRecorder(stream, video, audio, onData) {
  let lastError = new Error('нет подходящего формата записи');
  for (const mime of mimeTypes) {
    try {
      const rec = new MediaRecorder(new MediaStream(audio ? [video, audio] : [video]), {
        mimeType: audio ? mime : mime.replace(/,(opus|mp4a.*)$/, ''),
        videoBitsPerSecond: CONFIG[stream].bitrate,
        audioBitsPerSecond: CONFIG.audioBitrate,
      });
      rec.ondataavailable = e => { if (e.data.size) onData(e.data); };
      rec.start(CONFIG.timesliceMs);
      return rec;
    } catch (e) {
      lastError = e;
      log('recorder-create-error', { stream, mime, error: errText(e) });
    }
  }
  throw lastError;
}

function startSegment(stream, video, audio) {
  const seg = S.seg[stream] + 1;
  const sid = S.session.id;
  const cur = { video, audio, seg, started: Date.now(), lastData: Date.now() };
  let num = 0;
  cur.rec = createRecorder(stream, video, audio, blob => {
    const now = Date.now();
    if (now - cur.lastData > CONFIG.timesliceMs * 4) log('data-gap', { stream, seg, seconds: Math.round((now - cur.lastData) / 1000) });
    cur.lastData = now;
    S.bytes += blob.size;
    const write = saveChunk({ sid, stream, seg, num: num++, mime: cur.rec.mimeType, t: now, blob });
    S.pending.add(write);
    write.finally(() => S.pending.delete(write));
    if (S.recording) tick();
  });
  S.seg[stream] = seg;
  S.recs[stream] = cur;
  cur.rec.onerror = e => log('recorder-error', { stream, seg, error: errText(e.error) });
  cur.stopped = new Promise(resolve => {
    cur.rec.onstop = () => {
      resolve();
      log('segment-stop', { stream, seg });
      if (!S.recording || cur.stopping) return;
      if (live(video)) {
        S.failures[stream] = Date.now() - cur.started < 10_000 ? S.failures[stream] + 1 : 0;
        if (S.failures[stream]) mimeTypes.push(mimeTypes.shift());
      }
      sync();
    };
  });
  log('segment-start', { stream, seg, mime: cur.rec.mimeType, videoBitrate: cur.rec.videoBitsPerSecond, audioBitrate: cur.rec.audioBitsPerSecond, audio: !!audio, settings: video.getSettings() });
}

// Приводит рекордеры в соответствие с живыми дорожками: состав дорожек у MediaRecorder
// менять нельзя, поэтому при любом изменении начинается новый сегмент.
let syncQueue = Promise.resolve();

function sync() {
  syncQueue = syncQueue.then(async () => {
    if (!S.session) return;
    await Promise.all(STREAMS.map(async stream => {
      const video = live(S.tracks[stream]);
      const audio = live(S.tracks.mic);
      const cur = S.recs[stream];
      if (cur && (!S.recording || cur.restart || cur.rec.state === 'inactive' || cur.video !== video || cur.audio !== audio)) {
        cur.stopping = true;
        if (cur.rec.state !== 'inactive') cur.rec.stop();
        await Promise.race([cur.stopped, sleep(5000)]);
        S.recs[stream] = null;
      }
      if (S.recording && !S.recs[stream] && live(video) && S.failures[stream] < 3) startSegment(stream, video, live(audio));
    }));
  }).catch(e => log('sync-error', { error: errText(e) })).then(refresh);
  return syncQueue;
}

// ---------- состояние источников ----------

function problem(kind) {
  const track = live(S.tracks[kind]);
  if (!track) return 'нет сигнала';
  if (S.mutedSince[kind] && Date.now() - S.mutedSince[kind] > CONFIG.muteMs) return 'приостановлено';
  if (!S.recording || kind === 'mic') return '';
  const cur = S.recs[kind];
  if (!cur || cur.rec.state !== 'recording') return 'запись остановилась';
  if (cur.audio && Date.now() - cur.lastData > CONFIG.stallMs) return 'данные не поступают';
  return '';
}

let bannerKey = '';

function refresh() {
  for (const kind of ['screen', 'cam', 'mic']) {
    const bad = problem(kind);
    $(`lamp-${kind}`).className = 'lamp ' + (bad ? (S.recording || S.tracks[kind] ? 'bad' : '') : 'ok');
    $(`lamp-${kind}`).textContent = NAMES[kind] + (bad ? ` - ${bad}` : '');
  }
  $('trialBtn').disabled = S.busy || !live(S.tracks.screen) && !live(S.tracks.cam);
  $('startBtn').disabled = S.busy || !live(S.tracks.screen)
    || !CONFIG.allowMissingDevices && !(live(S.tracks.cam) && live(S.tracks.mic));
  showCheck();

  const broken = S.recording && !S.starting ? S.expected.filter(problem) : [];
  const key = broken.map(k => k + problem(k)).join() + S.storageError;
  document.title = broken.length ? '!!! ЗАПИСЬ ПРЕРВАНА' : S.recording ? 'Идёт запись - Биг Брат 2' : 'Биг Брат 2';
  if (key === bannerKey) return;
  bannerKey = key;
  if (broken.length) {
    log('banner', { broken: broken.map(k => `${k}: ${problem(k)}`) });
    beep();
  }
  const parts = broken.map(kind => {
    const row = document.createElement('div');
    row.className = 'row';
    const btn = document.createElement('button');
    btn.textContent = 'Восстановить';
    btn.onclick = () => restore(kind, btn);
    row.append(`${NAMES[kind]}: ${problem(kind)}. Записанное сохранено.`, btn);
    return row;
  });
  if (S.storageError) parts.push('Запись не сохраняется на диск. Освободите место, не закрывайте вкладку.');
  $('banner').replaceChildren(...parts);
  $('banner').hidden = !parts.length;
}

async function restore(kind, btn) {
  btn.disabled = true;
  log('restore', { kind });
  try {
    if (kind !== 'mic') S.failures[kind] = 0;
    if (kind === 'screen' && live(S.tracks.screen) && !S.mutedSince.screen) {
      if (S.recs.screen) S.recs.screen.restart = true;
      await sync();
    } else if (kind === 'screen') {
      await pickScreen();
    } else {
      await getDevices([kind]);
    }
  } catch (e) {
    alert(kind === 'screen' ? e.message : deviceErrorText(kind, e));
  }
  await saveSession();
  btn.disabled = false;
  refresh();
}

// ---------- запись ----------

const formatBytes = n => (n < 1e6 ? `${Math.round(n / 1e3)} КБ` : n < 1e9 ? `${(n / 1e6).toFixed(1)} МБ` : `${(n / 1e9).toFixed(1)} ГБ`);

function stamp(d) {
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

async function checkSpace() {
  try {
    const { quota, usage } = await navigator.storage.estimate();
    const free = quota - usage;
    $('space').textContent = `Свободно ${formatBytes(free)}, на час нужно 600 МБ`;
    $('spaceWarn').textContent = `Мало места: ${formatBytes(free)}. Освободите хотя бы 1 ГБ.`;
    $('spaceWarn').hidden = free > CONFIG.lowSpaceBytes;
    log('storage', { quota, usage });
  } catch (e) {
    log('storage-estimate-error', { error: errText(e) });
  }
}

async function wakeLock() {
  try {
    await navigator.wakeLock?.request('screen');
  } catch { /* не критично */ }
}

const clock = s => [s / 3600, s / 60 % 60, s % 60].map(x => String(Math.floor(x)).padStart(2, '0')).join(':');

let lastSpaceCheck = 0;

function tick() {
  if (!S.recording) return;
  const s = Math.floor((Date.now() - S.session.startedAt) / 1000);
  const gap = (S.session.gaps || []).reduce((sum, g) => sum + g.seconds, 0);
  $('timer').textContent = clock(s);
  $('size').textContent = `записано ${formatBytes(S.bytes)}${gap ? `, разрыв ${clock(gap)}` : ''}`;
  refresh();
  if (logDirty) saveSession();
  if (Date.now() - lastSpaceCheck > 300_000) {
    lastSpaceCheck = Date.now();
    checkSpace();
  }
}

async function trial() {
  S.busy = true;
  refresh();
  $('trialVideos').hidden = true;
  const audio = live(S.tracks.mic);
  try {
    const results = STREAMS.map(async stream => {
      const video = live(S.tracks[stream]);
      if (!video) return null;
      const chunks = [];
      const rec = createRecorder(stream, video, audio, b => chunks.push(b));
      const stopped = new Promise((resolve, reject) => {
        rec.onstop = resolve;
        rec.onerror = e => reject(e.error || new Error('ошибка записи'));
      });
      await Promise.race([sleep(CONFIG.trialMs), stopped]);
      if (rec.state !== 'inactive') rec.stop();
      await Promise.race([stopped, sleep(5000)]);
      return new Blob(chunks, { type: rec.mimeType });
    });
    for (let left = CONFIG.trialMs / 1000; left > 0; left--) {
      $('trialState').textContent = `Говорите: ${Math.ceil(left)}`;
      await sleep(1000);
    }
    const blobs = await Promise.all(results);
    STREAMS.forEach((stream, i) => {
      const v = $(`t-${stream}`);
      if (v.src) URL.revokeObjectURL(v.src);
      v.hidden = !blobs[i];
      if (blobs[i]) v.src = URL.createObjectURL(blobs[i]);
    });
    const empty = blobs.some(b => b && !b.size);
    if (empty) throw new Error('получился пустой файл');
    log('trial', { sizes: blobs.map(b => b?.size) });
    $('trialVideos').hidden = false;
    $('trialState').textContent = 'Проверьте: весь экран, лицо, голос';
  } catch (e) {
    log('trial-error', { error: errText(e) });
    $('trialState').textContent = `Пробная запись не удалась: ${e.message}. Повторите или смените браузер.`;
  }
  S.busy = false;
  refresh();
}

async function start() {
  if (S.session) return;
  const missing = ['cam', 'mic'].filter(k => !live(S.tracks[k]));
  if (missing.some(k => !check.skip.includes(k)) && !confirm(`Не работает: ${missing.map(k => NAMES[k].toLowerCase()).join(', ')}.\nВсё равно начать?`)) return;

  const now = new Date();
  const base = `${S.user.login.replace(/[^\w.-]/g, '_')}-${stamp(now)}`;
  S.session = { id: base, login: S.user.login, name: S.user.name, auth: S.user.auth, base, startedAt: +now, status: 'recording' };
  takeLock(base);
  pruneOld();
  S.expected = ['screen', 'cam', 'mic'].filter(k => !missing.includes(k));
  log('start', { userAgent: navigator.userAgent, missing, skipped: missing.filter(k => check.skip.includes(k)), warnings: Object.values(S.signals).filter(Boolean), screen: `${screen.width}x${screen.height}@${devicePixelRatio}`, multiMonitor: window.screen.isExtended, mimeTypes });
  await beginRecording();
}

async function beginRecording() {
  S.recording = true;
  S.starting = true;
  lastSpaceCheck = Date.now();
  setStep('rec');
  await sync();
  S.starting = false;
  await saveSession();
  tick();
  wakeLock();
}

const lockName = sid => `exam-recorder-${sid}`;
const heldLocks = async () => (await navigator.locks?.query())?.held.map(l => l.name) || [];
let releaseLock = null;

function takeLock(sid) {
  if (!navigator.locks || releaseLock) return Promise.resolve(true);
  return new Promise(resolve => {
    navigator.locks.request(lockName(sid), { ifAvailable: true }, lock => {
      resolve(!!lock);
      return lock && new Promise(release => { releaseLock = release; });
    });
  });
}

// ---------- продолжение после падения ----------

async function findInterrupted() {
  const sessions = await dbRun('sessions', 'readonly', s => s.getAll());
  const found = [];
  for (const session of sessions.filter(s => s.status === 'recording')) {
    const seg = { screen: 0, cam: 0 };
    let bytes = 0, last = session.startedAt;
    for (const c of await loadChunks(session.id)) {
      seg[c.stream] = Math.max(seg[c.stream], c.seg);
      bytes += c.blob.size ?? c.blob.byteLength;
      last = Math.max(last, c.t || 0);
    }
    if (Date.now() - last < CONFIG.resumeMaxAgeMs) found.push({ session, seg, bytes, last });
  }
  found.sort((a, b) => b.last - a.last);
  if (!found.length) return null;
  const alive = async () => {
    const locks = await heldLocks();
    return found.filter(f => locks.includes(lockName(f.session.id)));
  };
  // После перезагрузки страницы её старая блокировка может пропасть не сразу.
  if ((await alive()).length) await sleep(1000);
  const busy = await alive();
  return found.find(f => !busy.includes(f)) || null;
}

function offerResume(found) {
  const { session, last } = found;
  setStep('login');
  $('s-login').hidden = true;
  showHistory(false);
  $('resumeTitle').textContent = `Запись прервана в ${new Date(last).toLocaleTimeString('ru')}`;
  $('resumeWho').textContent = session.name || session.login;
  $('resume').hidden = false;
  $('resumeBtn').onclick = async () => {
    $('resumeBtn').disabled = $('resumeNo').disabled = true;
    $('resumeError').textContent = '';
    try {
      await resume(found);
    } catch (e) {
      $('resumeError').textContent = e.message;
    }
    $('resumeBtn').disabled = $('resumeNo').disabled = false;
  };
  $('resumeNo').onclick = () => {
    for (const kind of Object.keys(S.tracks)) {
      S.tracks[kind]?.stop();
      S.tracks[kind] = null;
    }
    releaseLock?.();
    releaseLock = null;
    $('resume').hidden = true;
    log('resume-declined', { id: session.id });
    showSaved().then(sessions => showHistory(sessions.length > 0));
    initLogin();
  };
}

async function resume({ session, seg, bytes, last }) {
  const locked = takeLock(session.id); // без await: Safari открывает выбор экрана только сразу после клика
  if (!live(S.tracks.screen)) await pickScreen();
  if (!await locked) {
    S.tracks.screen.stop();
    throw new Error('Запись открыта в другой вкладке.');
  }
  let missing = ['cam', 'mic'].filter(k => !live(S.tracks[k]));
  if (missing.length) {
    try {
      await pickCamAndMic(missing);
    } catch (e) {
      if (!CONFIG.allowMissingDevices || !confirm(`${e.message}\nВсё равно продолжить?`)) throw e;
    }
    missing = missing.filter(k => !live(S.tracks[k]));
  }
  if (!live(S.tracks.screen)) throw new Error('Экран не выбран. Нажмите ещё раз.');

  const { log: events, ...info } = session;
  const now = Date.now();
  const gap = { from: new Date(last).toISOString(), to: new Date(now).toISOString(), seconds: Math.max(0, Math.round((now - last) / 1000)) };
  S.session = { ...info, gaps: [...(info.gaps || []).filter(g => g.from !== gap.from), gap] };
  S.log = [...events, ...S.log];
  S.seg = { ...seg };
  S.bytes = bytes;
  S.expected = ['screen', 'cam', 'mic'].filter(k => !missing.includes(k));
  showUser({ login: info.login, name: info.name, auth: info.auth });
  log('resume', { interruptedAt: gap.from, resumedAt: gap.to, gapSeconds: gap.seconds, lastSegments: seg, missing, userAgent: navigator.userAgent });
  $('resume').hidden = true;
  await beginRecording();
}

async function finish() {
  if (!confirm('Завершить запись?')) return;
  $('finishBtn').disabled = true;
  S.recording = false;
  log('stop');
  setStep('done');
  await sync();
  await Promise.all(S.pending);
  for (const track of Object.values(S.tracks)) track?.stop();
  S.session.finishedAt = Date.now();
  S.session.status = 'done';
  await saveSession();
  let chunks = null;
  for (let i = 0; i < 2 && !chunks; i++) {
    try {
      chunks = await within(loadChunks(S.session.id), 30_000);
    } catch (e) {
      log('load-error', { error: errText(e) });
      await sleep(1000);
    }
  }
  const stored = new Set((chunks || []).map(chunkKey));
  S.files = await buildFiles({ ...S.session, log: S.log }, (chunks || []).concat(S.memChunks.filter(c => !stored.has(chunkKey(c)))));
  $('doneTitle').textContent = chunks ? 'Скачайте файлы' : 'Запись не читается из браузера. Скачайте, что есть, обновите страницу и скачайте из «Истории».';
  $('doneBody').hidden = false;
  renderFiles($('files'), S.files);
  $('doneState').textContent = `Файлов: ${S.files.length}`;
  sessionStorage.removeItem('historySkip');
  releaseLock?.();
  releaseLock = null;
}

// ---------- длительность webm ----------

// MediaRecorder не знает длительность заранее: Chrome не пишет её в заголовок, Firefox пишет 0.
const EBML = {
  head: 0x1A45DFA3, segment: 0x18538067, seekHead: 0x114D9B74, info: 0x1549A966, scale: 0x2AD7B1, duration: 0x4489,
  cluster: 0x1F43B675, time: 0xE7, group: 0xA0, block: 0xA1, simpleBlock: 0xA3, crc: 0xBF, empty: 0xEC,
};
const CLUSTER_PARTS = [0xEC, 0xBF, 0xA7, 0xAB, 0x5854, 0x9B, 0xFA, 0xFB, 0xFD, 0xA4, 0x75A1, 0x75A2, 0x1C53BB6B, 0x1254C367];

function vint(b, pos, maxLen, isId) {
  const len = Math.clz32(b[pos]) - 23;
  if (len > maxLen || pos + len > b.length) return null;
  let value = isId ? b[pos] : b[pos] & (0xFF >> len);
  for (let i = 1; i < len; i++) value = value * 256 + b[pos + i];
  return { value: !isId && value === 2 ** (7 * len) - 1 ? Infinity : value, len };
}

function element(b, pos) {
  const id = vint(b, pos, 4, true);
  const size = id && vint(b, pos + id.len, 8, false);
  if (!size) return null;
  const data = pos + id.len + size.len;
  return { id: id.value, size: size.value, sizeLen: size.len, start: pos, data, end: data + size.value };
}

const uint = (b, el) => b.subarray(el.data, el.end).reduce((n, x) => n * 256 + x, 0);

function readWebmHeader(b, fileSize) {
  const bad = what => { throw new Error(`заголовок webm: ${what}`); };
  const head = element(b, 0);
  if (head?.id !== EBML.head) bad('нет EBML');
  const segment = element(b, head.end);
  if (segment?.id !== EBML.segment) bad('нет Segment');
  if (segment.size !== Infinity && segment.end !== fileSize) bad('размер Segment');
  let info = element(b, segment.data), seek = false;
  while (info && (info.id === EBML.seekHead || info.id === EBML.empty)) {
    if (info.id === EBML.seekHead && info.size) seek = true;
    info = element(b, info.end);
  }
  if (info?.id !== EBML.info || info.end > b.length) bad('нет Info');
  let scale = 1e6, duration = null;
  for (let pos = info.data; pos < info.end;) {
    const el = element(b, pos);
    if (!el || el.end > info.end || el.id === EBML.crc) bad('состав Info');
    if (el.id === EBML.scale) scale = uint(b, el);
    if (el.id === EBML.duration) duration = el;
    pos = el.end;
  }
  if (!scale) bad('TimecodeScale');
  if (duration ? duration.size !== 4 && duration.size !== 8 : seek) bad(duration ? 'размер Duration' : 'SeekHead');
  return { segment, info, scale, duration };
}

// Последняя метка времени, если от кластера в start до конца файла всё разбирается, иначе null.
function lastTimeFrom(b, start) {
  let cluster = null, last = null;
  for (let pos = start; pos < b.length;) {
    const el = element(b, pos);
    if (!el) return b.length - pos < 12 ? last : null;
    pos = el.end;
    if (el.id === EBML.cluster) {
      cluster = null;
      pos = el.data;
    } else if (el.id === EBML.time && el.size <= 8) {
      if (el.end <= b.length) cluster = uint(b, el);
    } else if (el.id === EBML.group) {
      pos = el.data;
    } else if (el.id === EBML.simpleBlock || el.id === EBML.block) {
      const track = vint(b, el.data, 8, false);
      const at = el.data + track?.len;
      if (cluster === null || el.size < 4) return null;
      if (at + 2 <= b.length) last = Math.max(last, cluster + ((b[at] << 8 | b[at + 1]) << 16 >> 16));
    } else if (!CLUSTER_PARTS.includes(el.id) || el.size === Infinity) {
      return null;
    }
  }
  return last;
}

const readBlob = async (blob, from, to) => new Uint8Array(await blob.slice(from, to).arrayBuffer());

async function lastWebmTime(blob) {
  for (const size of [2 ** 18, 2 ** 21, 2 ** 24]) {
    const b = await readBlob(blob, Math.max(0, blob.size - size), blob.size);
    for (let i = b.length - 4; (i = b.lastIndexOf(0x1F, i)) >= 0; i--) {
      if (b[i + 1] !== 0x43 || b[i + 2] !== 0xB6 || b[i + 3] !== 0x75) continue;
      const last = lastTimeFrom(b, i);
      if (last) return last;
    }
    if (b.length === blob.size) break;
  }
  return null;
}

async function withDuration(blob, clockMs, note) {
  const b = await readBlob(blob, 0, 2 ** 16);
  const { segment, info, scale, duration } = readWebmHeader(b, blob.size);
  let ticks = await lastWebmTime(blob);
  if (!ticks) {
    if (!(clockMs > 0)) throw new Error('длительность неизвестна');
    ticks = clockMs * 1e6 / scale;
    note('webm-duration-by-clock', { seconds: clockMs / 1000 });
  }

  if (duration) {
    const value = new DataView(new ArrayBuffer(duration.size));
    if (duration.size === 8) value.setFloat64(0, ticks);
    else value.setFloat32(0, ticks);
    return new Blob([b.subarray(0, duration.data), value, blob.slice(duration.end)], { type: blob.type });
  }
  const infoHead = new DataView(new ArrayBuffer(8));
  infoHead.setUint32(0, EBML.info);
  infoHead.setUint32(4, 0x10000000 + info.size + 11);
  const added = new DataView(new ArrayBuffer(11));
  added.setUint16(0, EBML.duration);
  added.setUint8(2, 0x88);
  added.setFloat64(3, ticks);
  const start = b.slice(0, info.start);
  if (segment.size !== Infinity) {
    let size = segment.size + 11 + 8 - (info.data - info.start);
    if (size >= 2 ** (7 * segment.sizeLen) - 1) throw new Error('размер Segment не помещается');
    for (let i = segment.data - 1; i >= segment.data - segment.sizeLen; i--) {
      start[i] = size % 256;
      size = Math.floor(size / 256);
    }
    start[segment.data - segment.sizeLen] |= 0x80 >> (segment.sizeLen - 1);
  }
  return new Blob([start, infoHead, b.subarray(info.data, info.end), added, blob.slice(info.end)], { type: blob.type });
}

// ---------- файлы ----------

async function fixDuration(file, list, events) {
  const note = (event, data) => events.push({ t: new Date().toISOString(), event, file: file.name, ...data });
  try {
    const { stream, seg } = list[0];
    const started = events.findLast(e => e.event === 'segment-start' && e.stream === stream && e.seg === seg);
    file.blob = await within(withDuration(file.blob, list.at(-1).t - Date.parse(started?.t), note), 5000);
  } catch (e) {
    note('webm-duration-error', { error: errText(e) });
  }
}

async function buildFiles(session, chunks) {
  const part = session.status === 'done' ? '' : '-part';
  const groups = new Map();
  chunks.sort((a, b) => a.seg - b.seg || a.num - b.num);
  for (const stream of STREAMS) {
    for (const c of chunks.filter(c => c.stream === stream)) {
      const key = stream + (c.seg > 1 ? `-${c.seg}` : '');
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(c);
    }
  }
  const files = [...groups].map(([key, list]) => {
    const type = list[0].mime.split(';')[0];
    const ext = type.includes('mp4') ? 'mp4' : 'webm';
    return { name: `${session.base}-${key}${part}.${ext}`, blob: new Blob(list.map(c => c.blob), { type }), list };
  });
  const { log: saved, ...info } = session;
  const events = [...saved || []];
  await Promise.all(files.map(f => f.name.endsWith('.webm') && fixDuration(f, f.list, events)));
  const report = { ...info, startedAt: new Date(session.startedAt).toISOString(), finishedAt: session.finishedAt && new Date(session.finishedAt).toISOString(), files: files.map(f => ({ name: f.name, size: f.blob.size })), events };
  files.push({ name: `${session.base}-log${part}.json`, blob: new Blob([JSON.stringify(report, null, 1)], { type: 'application/json' }) });
  return files;
}

function renderFiles(root, files) {
  root.replaceChildren(...files.map(file => {
    file.url ??= URL.createObjectURL(file.blob);
    const row = document.createElement('div');
    row.className = 'file';
    const a = document.createElement('a');
    a.href = file.url;
    a.download = file.name;
    a.textContent = file.name;
    row.append(a, formatBytes(file.blob.size));
    return row;
  }));
}

// ---------- история ----------

let savedRun = 0;

async function showSaved() {
  const run = ++savedRun;
  let sessions;
  try {
    sessions = await dbRun('sessions', 'readonly', s => s.getAll());
  } catch (e) {
    storageFailed(e);
    refresh();
    $('savedList').textContent = `Записи не читаются: ${errText(e)}`;
    return [];
  }
  const locks = await heldLocks();
  if (run !== savedRun) return sessions;
  sessions.sort((a, b) => b.startedAt - a.startedAt);
  const time = t => new Date(t).toLocaleString('ru');
  const rows = sessions.map(session => {
    const row = document.createElement('div');
    const text = document.createElement('div');
    const busy = session.status !== 'done' && session.id !== S.session?.id && locks.includes(lockName(session.id));
    const who = session.name && session.name !== session.login ? `${session.name} (${session.login})` : session.login;
    const title = `${who}, ${time(session.startedAt)}${session.finishedAt ? ` - ${time(session.finishedAt)}` : ''} - `
      + (session.status === 'done' ? 'завершена' : busy ? 'идёт в другой вкладке' : 'прервана');
    text.textContent = title;
    row.append(text);
    if (busy) return { row };
    const list = document.createElement('div');
    list.textContent = 'Готовим файлы...';
    const buttons = document.createElement('div');
    buttons.className = 'row';
    const del = document.createElement('button');
    del.className = 'danger';
    del.textContent = 'Удалить из браузера';
    del.onclick = async () => {
      if (!confirm('Удалить запись? Восстановить нельзя. Файлы скачаны и открываются?')) return;
      if (session.status !== 'done' && (await heldLocks()).includes(lockName(session.id))) return showSaved();
      await deleteSession(session.id);
      showSaved();
    };
    buttons.append(del);
    row.append(buttons, list);
    return { row, session, list, text, title };
  });
  if (rows.length) $('savedList').replaceChildren(...rows.map(r => r.row));
  else $('savedList').textContent = 'Записей нет';
  (async () => {
    for (const { session, list, text, title } of rows) {
      if (!list) continue;
      try {
        const chunks = await loadChunks(session.id);
        if (run !== savedRun) return;
        const files = await buildFiles(session, chunks);
        if (run !== savedRun) return;
        renderFiles(list, files);
        text.textContent = `${title}, ${formatBytes(files.reduce((sum, f) => sum + f.blob.size, 0))}`;
      } catch (e) {
        list.textContent = `Запись не читается: ${errText(e)}`;
      }
    }
  })();
  return sessions;
}

function showHistory(on) {
  document.body.classList.toggle('history', on);
  $('saved').hidden = !on;
  $('historyBtn').textContent = on ? 'Назад' : 'История';
  if (on) scrollTo(0, 0);
}

async function pruneOld() {
  try {
    const sessions = await dbRun('sessions', 'readonly', s => s.getAll());
    const locks = await heldLocks();
    const now = Date.now();
    const old = sessions.sort((a, b) => b.startedAt - a.startedAt).slice(CONFIG.keepSessions)
      .filter(s => s.id !== S.session?.id && now - (s.finishedAt || s.startedAt) > CONFIG.keepMinAgeMs && !locks.includes(lockName(s.id)));
    for (const s of old) await deleteSession(s.id);
    if (old.length) log('old-deleted', { sessions: old.map(s => ({ id: s.id, status: s.status })) });
  } catch (e) {
    log('prune-error', { error: errText(e) });
  }
}

// ---------- шаг «Проверка»: действия по очереди ----------

const check = { asked: false, skip: [], seen: 1, cur: 0 };
const WITHOUT = { cam: 'камеры', mic: 'микрофона' };

function placePreview(inCheck) {
  $('preview').hidden ||= inCheck;
  const videos = STREAMS.map(s => $(`v-${s}`));
  if (inCheck === (videos[0].parentNode !== $('videos'))) return;
  const meter = $('level').parentNode;
  if (inCheck) {
    STREAMS.forEach((s, i) => $(`shot-${s}`).append(videos[i]));
    $('micRow').append(meter);
    $('devs').after($('signalWarn'));
  } else {
    $('videos').append(...videos);
    $('preview').firstElementChild.append(meter);
    $('videos').before($('signalWarn'));
  }
  for (const v of videos) if (v.srcObject) v.play().catch(() => {});
}

function showCheck() {
  if (S.step !== 'check') return;
  const on = { screen: !!live(S.tracks.screen), cam: !!live(S.tracks.cam), mic: !!live(S.tracks.mic) };
  const missing = ['cam', 'mic'].filter(k => !on[k]);
  const unskipped = missing.filter(k => !check.skip.includes(k));
  const without = missing.map(k => WITHOUT[k]).join(' и ');
  const cur = !on.screen ? 1 : unskipped.length ? 2 : 3;
  check.seen = Math.max(check.seen, cur);
  const done = [on.screen, !missing.length, false];
  ['st-screen', 'st-dev', 's-trial'].forEach((id, i) => {
    const state = i + 1 > check.seen ? 'todo' : i + 1 === cur ? 'now' : done[i] ? 'done' : '';
    $(id).className = `card stage ${state}`;
  });

  $('shot-screen').hidden = !on.screen;
  if (!on.screen) $('surfaceWarn').hidden = true;
  $('screenBtn').textContent = on.screen ? 'Выбрать другой' : 'Выбрать экран';
  $('screenBtn').classList.toggle('main', cur === 1);

  $('shot-cam').hidden = !on.cam;
  $('devs').hidden = missing.length === 2;
  $('devHint').hidden = check.asked || missing.length < 2;
  for (const kind of ['cam', 'mic']) {
    const bad = problem(kind);
    $(`ck-${kind}`).className = `lamp ${bad ? 'bad' : 'ok'}`;
    $(`ck-${kind}`).textContent = NAMES[kind] + (bad ? ` - ${bad}` : '');
  }
  $('camBtn').hidden = !missing.length;
  $('camBtn').textContent = check.asked ? 'Повторить' : 'Включить камеру и микрофон';
  $('camBtn').classList.toggle('main', cur === 2);
  $('skipBtn').hidden = !(check.asked && unskipped.length && CONFIG.allowMissingDevices);
  $('skipBtn').textContent = `Продолжить без ${without}`;
  $('skipWarn').hidden = !missing.length || !!unskipped.length;
  $('skipWarn').textContent = `Запись пойдёт без ${without}`;
  $('startBtn').classList.toggle('main', cur === 3);

  if (cur === check.cur) return;
  check.cur = cur;
  $('macHint').open = cur === 1;
  const btn = [$('screenBtn'), $('camBtn'), $('startBtn')][cur - 1];
  btn.focus({ preventScroll: true });
  btn.closest('.stage').scrollIntoView({ block: 'nearest', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
}

// ---------- страница ----------

function setStep(step) {
  S.step = step;
  for (const li of document.querySelectorAll('#steps li')) li.classList.toggle('on', li.dataset.step === step);
  for (const s of ['login', 'check', 'rec', 'done']) $(`s-${s}`).hidden = s !== step;
  $('s-trial').hidden = step !== 'check';
  $('preview').hidden = step !== 'check' && step !== 'rec';
  $('videos').classList.toggle('small', step === 'rec');
  placePreview(step === 'check');
  $('historyBtn').hidden = step === 'rec';
  if (step === 'rec') showHistory(false);
  clearInterval(signalTimer);
  showSignals({ cam: '', mic: '' });
  if (step === 'check') {
    checkSpace();
    signalTimer = setInterval(checkSignals, CONFIG.signal.everyMs);
  }
  if (step === 'rec') for (const v of document.querySelectorAll('#trialVideos video')) v.pause();
  refresh();
}

async function guarded(btn, fn, error = $('checkError')) {
  error.textContent = '';
  btn.disabled = true;
  try {
    await fn();
  } catch (e) {
    error.textContent = e.message;
  }
  btn.disabled = false;
  if (document.activeElement === document.body) btn.focus({ preventScroll: true });
  refresh();
}

function fatal(text) {
  $('fatal').textContent = text;
  $('fatal').hidden = false;
}

function init() {
  $('historyBtn').onclick = () => {
    const on = $('saved').hidden;
    if (on) showSaved();
    showHistory(on);
  };
  $('historyNew').onclick = () => {
    sessionStorage.setItem('historySkip', '1');
    if (S.step === 'done') location.reload();
    else showHistory(false);
  };
  prepare();
  if ($('fatal').hidden) startPage();
  else showSaved().then(() => showHistory(true));
}

async function startPage() {
  let found = null;
  try {
    found = await Promise.race([findInterrupted(), sleep(5000)]);
  } catch (e) {
    log('resume-check-error', { error: errText(e) });
  }
  if (found) return offerResume(found);
  const sessions = await Promise.race([showSaved(), sleep(3000)]) || [];
  if (sessions.some(s => s.status === 'done') && !sessionStorage.getItem('historySkip')) showHistory(true);
  initLogin();
}

function prepare() {
  if (/Android|iPhone|iPad|Mobile/.test(navigator.userAgent)) return fatal('Телефон и планшет не подходят. Откройте на компьютере.');
  if (storageBlocked) return fatal('Браузер запрещает сайту хранить данные. Разрешите cookie и данные сайтов для этой страницы или откройте другой браузер.');
  if (!window.isSecureContext) return fatal('Страница открыта без HTTPS. Откройте по https://.');
  if (!navigator.mediaDevices?.getDisplayMedia || !mimeTypes.length) return fatal('Браузер не записывает экран. Откройте в свежем Chrome, Edge, Firefox или Safari.');

  $('browserWarn').hidden = !isSafari && mimeTypes[0].includes('webm');
  $('macHint').hidden = !isMac;
  $('macHint').open = isMac;
  navigator.storage?.persist?.().then(ok => log('persist', { ok }), () => {});

  $('oauthBtn').onclick = loginClick;
  $('fioForm').onsubmit = e => {
    e.preventDefault();
    const fio = $('fio').value.trim().replace(/\s+/g, ' ');
    if (fio) fioLogin(fio);
  };
  window.addEventListener('pageshow', e => {
    if (e.persisted && S.step === 'login') location.reload();
  });
  $('screenBtn').onclick = e => guarded(e.target, pickScreen, $('screenError'));
  $('camBtn').onclick = e => guarded(e.target, () => {
    const kinds = ['cam', 'mic'].filter(k => !live(S.tracks[k]));
    return pickCamAndMic(kinds.length ? kinds : undefined).finally(() => { check.asked = true; });
  }, $('devError'));
  $('skipBtn').onclick = () => {
    check.skip = ['cam', 'mic'].filter(k => !live(S.tracks[k]));
    $('devError').textContent = '';
    refresh();
  };
  for (const kind of ['cam', 'mic']) {
    $(`${kind}Sel`).onchange = e => guarded(e.target, () => getDevices([kind]).catch(err => { throw new Error(deviceErrorText(kind, err)); }), $('devError'));
  }
  $('trialBtn').onclick = () => trial().then(() => $('trialVideos').scrollIntoView({ block: 'nearest' }));
  $('startBtn').onclick = e => guarded(e.target, start);
  $('finishBtn').onclick = finish;
  $('confirmed').onchange = e => { $('deleteBtn').disabled = $('newBtn').disabled = !e.target.checked; };
  $('newBtn').onclick = () => {
    sessionStorage.setItem('historySkip', '1');
    location.reload();
  };
  $('deleteBtn').onclick = async () => {
    if (!confirm('Удалить запись? Восстановить нельзя.')) return;
    await deleteSession(S.session.id);
    location.reload();
  };

  document.addEventListener('visibilitychange', () => {
    log('visibility', { state: document.visibilityState });
    if (S.recording && document.visibilityState === 'visible') wakeLock();
  });
  window.addEventListener('beforeunload', e => {
    if (S.recording || S.step === 'done' && !$('confirmed').checked) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
  window.addEventListener('error', e => log('js-error', { error: e.message, line: e.lineno }));
  window.addEventListener('unhandledrejection', e => log('js-rejection', { error: errText(e.reason) }));
  document.addEventListener('click', () => audioCtx?.resume());
  setInterval(tick, 1000);
  setInterval(updateMeter, 100);
}

init();
