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
  trialDone: false,
  busy: false,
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
    await dbRun('sessions', 'readwrite', s => s.put({ ...S.session, log: S.log }));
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

const chunkRange = sid => IDBKeyRange.bound([sid], [sid, []]);
const loadChunks = sid => dbRun('chunks', 'readonly', s => s.getAll(chunkRange(sid)));

async function deleteSession(sid) {
  await dbRun('chunks', 'readwrite', s => s.delete(chunkRange(sid)));
  await dbRun('sessions', 'readwrite', s => s.delete(sid));
}

async function saveChunk(chunk) {
  try {
    await dbRun('chunks', 'readwrite', s => s.put(chunk));
  } catch {
    try { // некоторые браузеры не всегда умеют класть в IndexedDB именно Blob
      const blob = await chunk.blob.arrayBuffer();
      await dbRun('chunks', 'readwrite', s => s.put({ ...chunk, blob }));
    } catch (e) {
      S.memChunks.push(chunk);
      storageFailed(e);
      refresh();
    }
  }
}

// ---------- вход ----------

const redirectUri = () => CONFIG.redirectUri || location.origin + location.pathname;

function base64url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

const randomString = () => base64url(crypto.getRandomValues(new Uint8Array(32)));

// Попытка входа живёт в sessionStorage, чтобы отсчёт пережил уход на GitLab и возврат.
let attempt = JSON.parse(sessionStorage.getItem('gitlabAttempt') || 'null');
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
    countdown('GitLab не отвечает, пробуем ещё, осталось', true);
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
    ? 'Войти через GitLab не получилось. Укажите ФИО и продолжайте.'
    : 'GitLab не отвечает. Попробуйте ещё раз позже.';
  if (CONFIG.manualFallback) showFioForm(reason);
}

// Пробный запрос уже проходил, но сама страница входа могла зависнуть.
function waitForLoginPage() {
  if (!CONFIG.manualFallback) return;
  countdown('Если страница входа GitLab не открывается, вход по ФИО появится через');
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
  $('loginError').textContent = `Не удалось войти: ${e.message}. Попробуйте войти ещё раз.`;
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

function setUser(user) {
  S.user = user;
  log('login', user);
  $('who').textContent = user.auth === 'no-gitlab' ? `${user.name} - вход без GitLab` : user.name ? `${user.name} (${user.login})` : user.login;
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
    if (S.recording) {
      saveSession();
      beep();
    }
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
  const permission = isMac
    ? 'Если окно выбора не появилось или в нём нет экрана: «Системные настройки → Конфиденциальность и безопасность → Запись экрана», включите свой браузер, закройте его через Cmd+Q и откройте страницу снова.'
    : 'Если окно выбора не появляется, проверьте, не запрещена ли запись экрана в настройках сайта (значок слева от адреса), и перезапустите браузер.';
  const reason = {
    NotAllowedError: 'выбор отменён или нет разрешения. Нажмите кнопку ещё раз и выберите весь экран.',
    NotFoundError: 'браузер не нашёл ни одного экрана.',
    NotReadableError: 'система не дала записывать экран. Закройте другие программы записи и попробуйте ещё раз.',
    AbortError: 'захват прервался. Нажмите кнопку ещё раз.',
    InvalidStateError: 'браузеру нужен ещё один клик. Нажмите кнопку ещё раз.',
  }[e.name] || `${errText(e)}. Нажмите кнопку ещё раз.`;
  return `Экран не выбран: ${reason} ${permission} (${e.name})`;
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
    throw new Error(`Выбран${surface === 'browser' ? 'а вкладка браузера' : 'о окно'}, а нужен весь экран. Нажмите кнопку ещё раз и выберите «Весь экран».`);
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
    ? ` Проверьте «Системные настройки → Конфиденциальность и безопасность → ${NAMES[kind]}»: браузер должен быть включён, после этого перезапустите его.`
    : isWindows
      ? ` Проверьте «Параметры → Конфиденциальность → ${NAMES[kind]}»: доступ должен быть разрешён, в том числе классическим приложениям.`
      : '';
  const reason = {
    NotAllowedError: 'нет разрешения. Разрешите доступ в настройках сайта (значок у адреса страницы) и нажмите кнопку ещё раз.' + system,
    NotFoundError: 'устройство не найдено. Проверьте, что оно подключено и не выключено кнопкой или шторкой, и нажмите кнопку ещё раз.' + system,
    NotReadableError: 'устройство занято или не отвечает. Закройте другие программы и вкладки с камерой и микрофоном (Zoom, Телемост) и нажмите кнопку ещё раз.' + system,
  }[e.name] || `${errText(e)}. Нажмите кнопку ещё раз.`;
  return `${NAMES[kind]}: ${reason}`;
}

async function pickCamAndMic() {
  try {
    return await getDevices(['cam', 'mic']);
  } catch { /* ниже пробуем по отдельности, чтобы понять, что именно не работает */ }
  const errors = [];
  for (const kind of ['cam', 'mic']) {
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
    $('silence').textContent = '';
    return;
  }
  const buf = new Float32Array(analyser.fftSize);
  analyser.getFloatTimeDomainData(buf);
  const peak = buf.reduce((m, x) => Math.max(m, Math.abs(x)), 0);
  const db = 20 * Math.log10(peak + 1e-6);
  $('level').style.width = `${Math.max(0, Math.min(100, (db + 60) / 60 * 100))}%`;
  if (peak > 0.003) {
    lastSound = Date.now();
    silenceLogged = false;
  }
  const quiet = Date.now() - lastSound;
  $('silence').textContent = quiet > 6000 ? 'Тишина - скажите что-нибудь, полоска должна двигаться' : '';
  if (S.recording && quiet > 120_000 && !silenceLogged) {
    silenceLogged = true;
    log('mic-silent', { seconds: Math.round(quiet / 1000) });
  }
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
    const write = saveChunk({ sid, stream, seg, num: num++, mime: cur.rec.mimeType, blob });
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
  if (S.mutedSince[kind] && Date.now() - S.mutedSince[kind] > CONFIG.muteMs) return 'приостановлено, картинка или звук не поступают';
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

  const broken = S.recording && !S.starting ? S.expected.filter(problem) : [];
  const key = broken.map(k => k + problem(k)).join() + S.storageError;
  if (key === bannerKey) return;
  bannerKey = key;
  if (broken.length) log('banner', { broken: broken.map(k => `${k}: ${problem(k)}`) });
  const parts = broken.map(kind => {
    const row = document.createElement('div');
    row.className = 'row';
    const btn = document.createElement('button');
    btn.textContent = 'Восстановить';
    btn.onclick = () => restore(kind, btn);
    row.append(`${NAMES[kind]}: ${problem(kind)}. Уже записанное сохранено.`, btn);
    return row;
  });
  if (S.storageError) parts.push('Браузер не даёт сохранять запись на диск, она копится в памяти. Не закрывайте вкладку и освободите место.');
  $('banner').replaceChildren(...parts);
  $('banner').hidden = !parts.length;
  document.title = broken.length ? '!!! ЗАПИСЬ ПРЕРВАНА' : S.recording ? 'Идёт запись экзамена' : 'Запись экзамена';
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
    $('space').textContent = `Браузеру доступно примерно ${formatBytes(free)}. Час записи занимает около 300 МБ, и ещё столько же нужно для скачивания.`;
    $('spaceWarn').textContent = `Мало свободного места: браузеру доступно только ${formatBytes(free)}. Освободите место на диске (нужно хотя бы 1 ГБ).`;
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

let lastSpaceCheck = 0;

function tick() {
  if (!S.recording) return;
  const s = Math.floor((Date.now() - S.session.startedAt) / 1000);
  $('timer').textContent = [s / 3600, s / 60 % 60, s % 60].map(x => String(Math.floor(x)).padStart(2, '0')).join(':');
  $('size').textContent = `записано ${formatBytes(S.bytes)}`;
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
      await stopped;
      return new Blob(chunks, { type: rec.mimeType });
    });
    for (let left = CONFIG.trialMs / 1000; left > 0; left--) {
      $('trialState').textContent = `Идёт пробная запись, говорите: ${Math.ceil(left)}`;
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
    S.trialDone = true;
    log('trial', { sizes: blobs.map(b => b?.size) });
    $('trialVideos').hidden = false;
    $('trialState').textContent = 'Посмотрите оба видео: виден весь экран, видно вас, слышен голос.';
  } catch (e) {
    log('trial-error', { error: errText(e) });
    $('trialState').textContent = `Пробная запись не удалась: ${e.message}. Попробуйте ещё раз или откройте страницу в другом браузере.`;
  }
  S.busy = false;
  refresh();
}

async function start() {
  const missing = ['cam', 'mic'].filter(k => !live(S.tracks[k]));
  const doubts = [
    missing.length && `Не работает: ${missing.map(k => NAMES[k].toLowerCase()).join(', ')}.`,
    !S.trialDone && 'Пробная запись не сделана.',
  ].filter(Boolean);
  if (doubts.length && !confirm(doubts.join('\n') + '\nВсё равно начать запись экзамена?')) return;

  const now = new Date();
  const base = `${S.user.login.replace(/[^\w.-]/g, '_')}-${stamp(now)}`;
  S.session = { id: base, login: S.user.login, name: S.user.name, auth: S.user.auth, base, startedAt: +now, status: 'recording' };
  navigator.locks?.request(`exam-recorder-${base}`, () => new Promise(() => {}));
  S.expected = ['screen', 'cam', 'mic'].filter(k => !missing.includes(k));
  log('start', { userAgent: navigator.userAgent, missing, screen: `${screen.width}x${screen.height}@${devicePixelRatio}`, multiMonitor: window.screen.isExtended, mimeTypes });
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

async function finish() {
  if (!confirm('Завершить запись экзамена?')) return;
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
  let chunks = [];
  try {
    chunks = await loadChunks(S.session.id);
  } catch (e) {
    log('load-error', { error: errText(e) });
  }
  S.files = buildFiles({ ...S.session, log: S.log }, chunks.concat(S.memChunks));
  $('doneTitle').textContent = 'Запись завершена, скачайте файлы';
  $('doneBody').hidden = false;
  renderFiles($('files'), S.files);
  downloadFinal();
}

// ---------- файлы ----------

function buildFiles(session, chunks) {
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
    return { name: `${session.base}-${key}${part}.${ext}`, blob: new Blob(list.map(c => c.blob), { type }) };
  });
  const { log: events, ...info } = session;
  const report = { ...info, startedAt: new Date(session.startedAt).toISOString(), finishedAt: session.finishedAt && new Date(session.finishedAt).toISOString(), files: files.map(f => ({ name: f.name, size: f.blob.size })), events };
  files.push({ name: `${session.base}-log${part}.json`, blob: new Blob([JSON.stringify(report, null, 1)], { type: 'application/json' }) });
  return files;
}

function download(file) {
  file.url ??= URL.createObjectURL(file.blob);
  const a = document.createElement('a');
  a.href = file.url;
  a.download = file.name;
  document.body.append(a);
  a.click();
  a.remove();
}

async function downloadAll(files) {
  for (const file of files) {
    download(file);
    await sleep(1500);
  }
}

async function downloadFinal() {
  $('againBtn').disabled = $('confirmed').disabled = true;
  $('doneState').textContent = 'Файлы скачиваются по очереди, подождите...';
  await downloadAll(S.files);
  $('againBtn').disabled = $('confirmed').disabled = false;
  $('doneState').textContent = `Должно скачаться файлов: ${S.files.length}. Проверьте «Загрузки».`;
}

function renderFiles(root, files) {
  root.replaceChildren(...files.map(file => {
    const row = document.createElement('div');
    row.className = 'file';
    const name = document.createElement('code');
    name.textContent = file.name;
    const btn = document.createElement('button');
    btn.textContent = 'Скачать ещё раз';
    btn.onclick = () => download(file);
    row.append(name, formatBytes(file.blob.size), btn);
    return row;
  }));
}

async function showSaved() {
  let sessions;
  try {
    sessions = await dbRun('sessions', 'readonly', s => s.getAll());
  } catch (e) {
    storageFailed(e);
    refresh();
    return;
  }
  const locks = (await navigator.locks?.query())?.held.map(l => l.name) || [];
  $('savedList').replaceChildren(...sessions.map(session => {
    const row = document.createElement('div');
    const text = document.createElement('div');
    const busy = locks.includes(`exam-recorder-${session.id}`);
    text.textContent = `${session.login}, ${new Date(session.startedAt).toLocaleString('ru')} - `
      + (busy ? 'открыта в другой вкладке, вернитесь в неё' : session.status === 'done' ? 'завершена' : 'прервана (вкладка была закрыта или упала)');
    row.append(text);
    if (busy) return row;
    const list = document.createElement('div');
    const buttons = document.createElement('div');
    buttons.className = 'row';
    const get = document.createElement('button');
    get.textContent = 'Скачать';
    get.onclick = async () => {
      get.disabled = true;
      try {
        const files = buildFiles(session, await loadChunks(session.id));
        renderFiles(list, files);
        await downloadAll(files);
      } catch (e) {
        alert(`Не удалось прочитать запись: ${errText(e)}`);
      }
      get.disabled = false;
    };
    const del = document.createElement('button');
    del.className = 'danger';
    del.textContent = 'Удалить из браузера';
    del.onclick = async () => {
      if (!confirm('Удалить эту запись из браузера? Восстановить её будет нельзя. Убедитесь, что файлы скачаны и открываются.')) return;
      await deleteSession(session.id);
      showSaved();
    };
    buttons.append(get, del);
    row.append(buttons, list);
    return row;
  }));
  $('saved').hidden = !sessions.length;
}

// ---------- страница ----------

function setStep(step) {
  S.step = step;
  for (const li of document.querySelectorAll('#steps li')) li.classList.toggle('on', li.dataset.step === step);
  for (const s of ['login', 'check', 'rec', 'done']) $(`s-${s}`).hidden = s !== step;
  $('s-trial').hidden = step !== 'check';
  $('preview').hidden = step !== 'check' && step !== 'rec';
  $('videos').classList.toggle('small', step === 'rec');
  if (step === 'rec' || step === 'done') $('saved').hidden = true;
  if (step === 'check') checkSpace();
  if (step === 'rec') for (const v of document.querySelectorAll('#trialVideos video')) v.pause();
  refresh();
}

async function guarded(btn, fn) {
  $('checkError').textContent = '';
  btn.disabled = true;
  try {
    await fn();
  } catch (e) {
    $('checkError').textContent = e.message;
  }
  btn.disabled = false;
  refresh();
}

function fatal(text) {
  $('fatal').textContent = text;
  $('fatal').hidden = false;
}

function init() {
  showSaved();
  if (/Android|iPhone|iPad|Mobile/.test(navigator.userAgent)) return fatal('Нужен компьютер: с телефона или планшета записать экран нельзя. Откройте страницу на компьютере с macOS, Windows или Linux.');
  if (!window.isSecureContext) return fatal('Страница открыта не по HTTPS, браузер не даст доступ к экрану и камере.');
  if (!navigator.mediaDevices?.getDisplayMedia || !mimeTypes.length) return fatal('Этот браузер не умеет записывать экран. Нужен компьютер и свежая версия Chrome, Edge, Firefox или Safari.');

  $('browserWarn').hidden = !isSafari && mimeTypes[0].includes('webm');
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
  $('screenBtn').onclick = e => guarded(e.target, pickScreen);
  $('camBtn').onclick = e => guarded(e.target, pickCamAndMic);
  for (const kind of ['cam', 'mic']) {
    $(`${kind}Sel`).onchange = e => guarded(e.target, () => getDevices([kind]).catch(err => { throw new Error(deviceErrorText(kind, err)); }));
  }
  $('trialBtn').onclick = trial;
  $('startBtn').onclick = e => guarded(e.target, start);
  $('finishBtn').onclick = finish;
  $('againBtn').onclick = downloadFinal;
  $('confirmed').onchange = e => { $('deleteBtn').disabled = $('newBtn').disabled = !e.target.checked; };
  $('newBtn').onclick = () => location.reload();
  $('deleteBtn').onclick = async () => {
    if (!confirm('Удалить запись из браузера? Останутся только скачанные файлы.')) return;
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

  initLogin();
}

init();
