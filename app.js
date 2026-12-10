'use strict';
// Reel for the phone: signs in to Plex, browses the server and plays through the phone's own video player.
// Everything is talked to straight from the page; nothing of the user's is stored anywhere but this device.

const APP = { name: 'Reel', version: '0.1.0' };
const $app = document.getElementById('app');
const isApple = /iPhone|iPad|iPod|Macintosh/.test(navigator.userAgent) && 'ontouchend' in document;

const store = {
  get(k, d) { try { const v = localStorage.getItem('reel.' + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { if (v == null) localStorage.removeItem('reel.' + k); else localStorage.setItem('reel.' + k, JSON.stringify(v)); },
};

function clientId() {
  let id = store.get('clientId');
  if (!id) {
    id = (crypto.randomUUID && crypto.randomUUID()) || String(Date.now()) + Math.random().toString(16).slice(2);
    store.set('clientId', id);
  }
  return id;
}

// Who we are, sent as query fields (not headers) so the browser needn't ask permission first.
function ident(token) {
  const p = {
    'X-Plex-Client-Identifier': clientId(),
    'X-Plex-Product': APP.name,
    'X-Plex-Version': APP.version,
    'X-Plex-Platform': isApple ? 'Safari' : 'Chrome',
    'X-Plex-Device': isApple ? 'iOS' : 'Web',
    'X-Plex-Device-Name': APP.name + ' (phone)',
  };
  if (token) p['X-Plex-Token'] = token;
  return p;
}

function query(params) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) if (v !== undefined && v !== null) q.append(k, v);
  return q.toString();
}

async function getJSON(url, opts) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), (opts && opts.timeout) || 20000);
  try {
    const res = await fetch(url, { method: (opts && opts.method) || 'GET', headers: { Accept: 'application/json' }, signal: ctl.signal });
    if (!res.ok) throw Object.assign(new Error('HTTP ' + res.status), { status: res.status });
    const text = await res.text();
    return text ? JSON.parse(text) : {};
  } finally { clearTimeout(timer); }
}

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let toastTimer;
function toast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 3500);
}

const ICON = {
  back: '<svg viewBox="0 0 24 24"><path d="M19 12H6M11 6l-6 6 6 6"/></svg>',
  play: '<svg viewBox="0 0 24 24"><path d="M7 4.5v15l13-7.5z"/></svg>',
};

/* ------------------------------------------------------------------ plex.tv */

const plexTv = (path, params, opts) => getJSON('https://plex.tv' + path + '?' + query({ ...ident(store.get('token')), ...params }), opts);

async function findServers() {
  const list = await getJSON('https://clients.plex.tv/api/v2/resources?' + query({ ...ident(store.get('token')), includeHttps: 1, includeRelay: 1 }));
  return list.filter((d) => (d.provides || '').split(',').includes('server'));
}

// The quickest address of a server that answers from here: home network first, then direct, then Plex's relay.
async function connect(device) {
  const conns = (device.connections || []).filter((c) => (c.uri || '').startsWith('https://'));
  const rank = (c) => (c.relay ? 2 : c.local ? 0 : 1);
  conns.sort((a, b) => rank(a) - rank(b));
  const tries = conns.map((c) => getJSON(c.uri + '/identity?' + query({ 'X-Plex-Token': device.accessToken }), { timeout: 6000 }).then(() => c));
  for (const t of tries) {
    try { const c = await t; return { id: device.clientIdentifier, name: device.name, uri: c.uri, token: device.accessToken }; } catch (e) { /* next */ }
  }
  return null;
}

async function pickServer() {
  const saved = store.get('server');
  if (saved) {
    try { await getJSON(saved.uri + '/identity?' + query({ 'X-Plex-Token': saved.token }), { timeout: 5000 }); return saved; } catch (e) { /* look again */ }
  }
  const devices = await findServers();
  devices.sort((a, b) => (saved && a.clientIdentifier === saved.id ? -1 : 0) - (saved && b.clientIdentifier === saved.id ? -1 : 0));
  for (const d of devices) {
    const s = await connect(d);
    if (s) { store.set('server', s); return s; }
  }
  return null;
}

/* ------------------------------------------------------------------ server */

let server = null;

const api = (path, params) => getJSON(server.uri + path + '?' + query({ ...ident(server.token), ...params })).then((d) => d.MediaContainer || {});

function image(path, w, h) {
  if (!path) return '';
  if (/^https?:/.test(path)) return path;
  return server.uri + '/photo/:/transcode?' + query({ width: w, height: h, minSize: 1, upscale: 1, url: path, 'X-Plex-Token': server.token });
}

const displayTitle = (it) => (it.type === 'episode' ? it.grandparentTitle || it.title : it.type === 'season' ? it.parentTitle || it.title : it.title) || '';

function subtitle(it) {
  if (it.type === 'episode') return 'S' + it.parentIndex + ' · E' + it.index + '  ' + (it.title || '');
  if (it.type === 'season') return it.title || '';
  if (it.type === 'show') return it.childCount ? it.childCount + (it.childCount === 1 ? ' season' : ' seasons') : String(it.year || '');
  return String(it.year || '');
}

function progress(it) {
  const off = Number(it.viewOffset) || 0, dur = Number(it.duration) || 0;
  return off > 0 && dur > 0 ? Math.min(1, off / dur) : 0;
}

function runtime(ms) {
  const m = Math.round((Number(ms) || 0) / 60000);
  if (!m) return '';
  return m >= 60 ? Math.floor(m / 60) + 'h ' + (m % 60) + 'm' : m + 'm';
}

const clock = (s) => {
  s = Math.max(0, Math.floor(s));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0');
};

const isWide = (it, hub) => {
  const id = hub ? (hub.hubIdentifier || '') + (hub.context || '') : '';
  return /continue|ondeck|inprogress/i.test(id) || (hub && (hub.type === 'episode' || hub.type === 'clip')) || it.type === 'episode' || it.type === 'clip';
};

/* ------------------------------------------------------------------ pieces */

function card(it, wide) {
  const path = wide ? (it.type === 'episode' ? it.thumb || it.art || it.grandparentArt : it.art || it.thumb) : (it.type === 'episode' ? it.grandparentThumb || it.thumb : it.thumb);
  const src = wide ? image(path, 640, 360) : image(path, 340, 510);
  const p = progress(it);
  const left = it.type === 'show' || it.type === 'season' ? (Number(it.leafCount) || 0) - (Number(it.viewedLeafCount) || 0) : 0;
  return `<button class="card${wide ? ' wide' : ''}" data-open="${esc(it.ratingKey)}">
    <div class="pic">${src ? `<img loading="lazy" alt="" src="${esc(src)}">` : ''}
      ${wide ? `<div class="cap"><b>${esc(displayTitle(it))}</b><span>${esc(subtitle(it))}</span></div>` : ''}
      ${left > 0 ? `<div class="badge">${left}</div>` : ''}
      ${p > 0.01 ? `<div class="prog"><i style="width:${(p * 100).toFixed(1)}%"></i></div>` : ''}
    </div>
    ${wide ? '' : `<div class="under"><b>${esc(displayTitle(it))}</b><span>${esc(subtitle(it))}</span></div>`}
  </button>`;
}

function row(title, items, wide) {
  if (!items || !items.length) return '';
  return `<section class="row"><h2>${esc(title)}</h2><div class="strip">${items.map((it) => card(it, wide)).join('')}</div></section>`;
}

function header() {
  const user = store.get('user') || {};
  const face = user.thumb ? `style="background-image:url('${esc(user.thumb)}')"` : '';
  return `<header class="bar"><div class="logo">${APP.name}</div><div class="grow"></div>
    <div class="server">${esc(server ? server.name : '')}</div>
    <button class="avatar" data-act="menu" ${face} aria-label="Account">${user.thumb ? '' : esc((user.title || '?')[0].toUpperCase())}</button></header>`;
}

const loading = () => { $app.innerHTML = '<div class="centre"><div class="spin"></div></div>'; };

function problem(title, detail, retry) {
  $app.innerHTML = `<div class="centre"><div class="panel"><div class="logo">${APP.name}</div>
    <p class="err">${esc(title)}</p><p>${esc(detail || '')}</p>
    <button class="btn primary wide" data-act="${retry || 'reload'}">Try again</button>
    <div class="note"><button data-act="signout">Sign out</button></div></div></div>`;
}

/* ------------------------------------------------------------------ sign in */

let pinPoll;

async function signIn() {
  clearInterval(pinPoll);
  $app.innerHTML = `<div class="centre"><div class="panel"><div class="logo">${APP.name}</div><p>Your media, your way</p><div class="spin"></div></div></div>`;
  let pin;
  try { pin = await plexTv('/api/v2/pins', {}, { method: 'POST' }); } catch (e) {
    return problem("Can't reach Plex to sign in", String(e.message || e), 'signin');
  }
  const link = 'https://app.plex.tv/auth#?' + query({ clientID: clientId(), code: pin.code, 'context[device][product]': APP.name });
  $app.innerHTML = `<div class="centre"><div class="panel"><div class="logo">${APP.name}</div>
    <p>Sign in with your Plex account to see your server.</p>
    <a class="btn primary wide" href="${esc(link)}" target="_blank" rel="noopener">Sign in with Plex</a>
    <div class="note">Or go to <b>plex.tv/link</b> on any device and enter</div>
    <div class="code">${esc(pin.code)}</div>
    <div class="note">This page carries on by itself once you've signed in.</div></div></div>`;
  const started = Date.now();
  const check = async () => {
    if (Date.now() - started > (Number(pin.expiresIn) || 900) * 1000) { clearInterval(pinPoll); return signIn(); }
    try {
      const p = await plexTv('/api/v2/pins/' + pin.id);
      if (p.authToken) {
        clearInterval(pinPoll);
        store.set('token', p.authToken);
        start();
      }
    } catch (e) { /* keep waiting */ }
  };
  pinPoll = setInterval(check, 2500);
  document.addEventListener('visibilitychange', () => { if (!document.hidden && !store.get('token')) check(); });
}

function signOut() {
  for (const k of ['token', 'user', 'server']) store.set(k, null);
  server = null;
  location.hash = '';
  signIn();
}

/* ------------------------------------------------------------------ home */

async function home() {
  loading();
  let cont = [], hubs = [];
  try {
    const [c, h] = await Promise.all([
      api('/hubs/continueWatching', { count: 20 }).catch(() => ({})),
      api('/hubs', { count: 20, excludeContinueWatching: 1 }),
    ]);
    cont = ((c.Hub || [])[0] || {}).Metadata || [];
    hubs = (h.Hub || []).filter((x) => (x.Metadata || []).length && !/continue/i.test(x.hubIdentifier || ''));
  } catch (e) {
    return problem("Couldn't load " + server.name, String(e.message || e));
  }
  const hero = cont[0] || (hubs[0] && hubs[0].Metadata[0]);
  let html = header();
  if (hero) {
    const art = image(hero.art || hero.grandparentArt || hero.thumb, 1280, 720);
    const p = progress(hero);
    html += `<section class="hero"><div class="art" style="background-image:url('${esc(art)}')"></div><div class="info">
      <div class="kicker">${hero.type === 'episode' || hero.type === 'show' ? 'Series' : 'Film'}</div>
      <h1>${esc(displayTitle(hero))}</h1>
      <div class="meta">${esc(hero.type === 'episode' ? subtitle(hero) : [hero.year, runtime(hero.duration)].filter(Boolean).join('  ·  '))}</div>
      <div class="actions">
        ${hero.type === 'movie' || hero.type === 'episode' ? `<button class="btn primary" data-play="${esc(hero.ratingKey)}">${ICON.play}${p > 0.01 ? 'Resume' : 'Play'}</button>` : ''}
        <button class="btn" data-open="${esc(hero.ratingKey)}">More info</button>
      </div></div></section>`;
  }
  html += row('Continue Watching', cont, true);
  for (const hub of hubs) html += row(hub.title, hub.Metadata, isWide(hub.Metadata[0], hub));
  $app.innerHTML = `<main class="page">${html}</main>`;
}

/* ------------------------------------------------------------------ title page */

async function item(key, seasonKey) {
  loading();
  let it;
  try { it = ((await api('/library/metadata/' + key, { includeChildren: 1 })).Metadata || [])[0]; } catch (e) {
    return problem("Couldn't load this title", String(e.message || e));
  }
  if (!it) return problem("Couldn't load this title", 'The server no longer lists it.');
  if (it.type === 'season') return item(it.parentRatingKey, it.ratingKey);

  const playable = it.type === 'movie' || it.type === 'episode';
  const p = progress(it);
  const art = image(it.art || it.grandparentArt || it.thumb, 1280, 720);
  const bits = [it.year, it.contentRating, runtime(it.duration), it.audienceRating ? Number(it.audienceRating).toFixed(1) + '/10' : null].filter(Boolean);
  let html = `<header class="bar"><button class="iconbtn" data-act="back" aria-label="Back">${ICON.back}</button></header>
    <section class="hero"><div class="art" style="background-image:url('${esc(art)}')"></div><div class="info">
      ${it.type === 'episode' ? `<div class="kicker">${esc(it.grandparentTitle || '')}  ·  ${esc('S' + it.parentIndex + ' · E' + it.index)}</div>` : ''}
      <h1>${esc(it.title)}</h1>
      <div class="meta">${esc(bits.join('  ·  '))}</div>
      <div class="actions">
        ${playable ? `<button class="btn primary" data-play="${esc(it.ratingKey)}">${ICON.play}${p > 0.01 ? 'Resume from ' + clock(it.viewOffset / 1000) : 'Play'}</button>` : ''}
        ${playable && p > 0.01 ? `<button class="btn" data-play="${esc(it.ratingKey)}" data-from="0">From the start</button>` : ''}
        ${it.type === 'episode' ? `<button class="btn" data-open="${esc(it.grandparentRatingKey)}">Go to show</button>` : ''}
      </div>
      <p class="summary" data-act="more">${esc(it.summary || '')}</p>
    </div></section>`;

  if (it.type === 'show') {
    const seasons = ((it.Children || {}).Metadata || []).filter((s) => s.type === 'season');
    // open on the season being watched: the chosen one, else the first with something left
    const current = seasons.find((s) => s.ratingKey === seasonKey)
      || seasons.find((s) => Number(s.index) > 0 && Number(s.viewedLeafCount) < Number(s.leafCount))
      || seasons.find((s) => Number(s.index) > 0) || seasons[0];
    html += `<div class="tabs">${seasons.map((s) => `<button class="tab${s === current ? ' on' : ''}" data-season="${esc(s.ratingKey)}">${esc(s.title || 'Season ' + s.index)}</button>`).join('')}</div>
      <div class="eps" id="eps"><div class="spin"></div></div>`;
    $app.innerHTML = `<main class="page">${html}</main>`;
    if (current) episodes(current.ratingKey);
    return;
  }
  $app.innerHTML = `<main class="page">${html}</main>`;
}

async function episodes(seasonKey) {
  const box = document.getElementById('eps');
  if (!box) return;
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('on', t.dataset.season === seasonKey));
  box.innerHTML = '<div class="spin"></div>';
  let eps = [];
  try { eps = (await api('/library/metadata/' + seasonKey + '/children')).Metadata || []; } catch (e) {
    box.innerHTML = `<p class="err">Couldn't load the episodes: ${esc(e.message || e)}</p>`;
    return;
  }
  box.innerHTML = eps.map((e) => {
    const p = progress(e);
    const seen = (Number(e.viewCount) || 0) > 0 && p === 0;
    return `<button class="ep" data-play="${esc(e.ratingKey)}">
      <div class="pic"><img loading="lazy" alt="" src="${esc(image(e.thumb || e.art, 480, 270))}">${p > 0.01 ? `<div class="prog"><i style="width:${(p * 100).toFixed(1)}%"></i></div>` : ''}</div>
      <div class="txt"><b>${esc(e.index + '. ' + (e.title || ''))}</b><small>${esc(runtime(e.duration))}${seen ? ' <span class="tick">· Watched</span>' : ''}</small><p>${esc(e.summary || '')}</p></div>
    </button>`;
  }).join('') || '<p class="meta">No episodes here yet.</p>';
}

/* ------------------------------------------------------------------ player */

let playing = null;   // { it, session, video, hls, timer }

const QUALITY_KBPS = 8000;

function streamUrl(it, session) {
  // HLS made by the server: video is copied untouched when the phone can show it, sound becomes AAC
  const profile = 'add-transcode-target(type=videoProfile&context=streaming&protocol=hls&container=mpegts&videoCodec=h264&audioCodec=aac,mp3)'
    + '+add-limitation(scope=videoAudioCodec&scopeName=aac&type=upperBound&name=audio.channels&value=2)';
  return server.uri + '/video/:/transcode/universal/start.m3u8?' + query({
    ...ident(server.token),
    path: '/library/metadata/' + it.ratingKey,
    mediaIndex: 0, partIndex: 0, protocol: 'hls',
    directPlay: 0, directStream: 1, directStreamAudio: 1,
    videoResolution: '1920x1080', maxVideoBitrate: QUALITY_KBPS,
    fastSeek: 1, location: 'wan', subtitles: 'none', subtitleSize: 100, audioBoost: 100,
    session, 'X-Plex-Session-Identifier': session,
    'X-Plex-Client-Profile-Extra': profile,
  });
}

function report(state) {
  const p = playing;
  if (!p || !p.video) return;
  const url = server.uri + '/:/timeline?' + query({
    ...ident(server.token), 'X-Plex-Session-Identifier': p.session,
    ratingKey: p.it.ratingKey, key: '/library/metadata/' + p.it.ratingKey, state,
    time: Math.floor((p.video.currentTime || 0) * 1000), duration: Number(p.it.duration) || Math.floor((p.video.duration || 0) * 1000),
  });
  fetch(url, { keepalive: true, headers: { Accept: 'application/json' } }).catch(() => {});
}

function loadScript(src) {
  return new Promise((ok, fail) => {
    const s = document.createElement('script');
    s.src = src; s.onload = ok; s.onerror = () => fail(new Error("couldn't load " + src));
    document.head.appendChild(s);
  });
}

async function play(key, from) {
  let it;
  try { it = ((await api('/library/metadata/' + key)).Metadata || [])[0]; } catch (e) { return toast("Couldn't start: " + (e.message || e)); }
  if (!it) return toast("Couldn't start: the server no longer lists it");
  closePlayer();
  const startAt = from != null ? Number(from) : (Number(it.viewOffset) || 0) / 1000;
  const session = clientId().slice(0, 8) + '-' + Date.now().toString(36);
  const el = document.createElement('div');
  el.className = 'player';
  const name = it.type === 'episode' ? `${it.grandparentTitle} · S${it.parentIndex} E${it.index} · ${it.title}` : it.title;
  el.innerHTML = `<div class="top"><button class="iconbtn" data-act="closeplayer" aria-label="Back">${ICON.back}</button><b>${esc(name)}</b></div>
    <video playsinline controls autoplay preload="auto"></video><div class="msg">Getting the stream ready…</div>`;
  document.body.appendChild(el);
  const video = el.querySelector('video');
  const msg = el.querySelector('.msg');
  playing = { it, session, video, el };
  const url = streamUrl(it, session);
  const fail = (why) => { msg.hidden = false; msg.innerHTML = `<span class="err">Can't play this</span><br>${esc(why)}`; };

  let sought = startAt < 5;
  video.addEventListener('loadedmetadata', () => {
    if (!sought) { sought = true; try { video.currentTime = startAt; } catch (e) { /* stays at the start */ } }
  });
  video.addEventListener('playing', () => { msg.hidden = true; report('playing'); });
  video.addEventListener('pause', () => report('paused'));
  video.addEventListener('ended', () => { report('stopped'); closePlayer(); route(); });
  video.addEventListener('error', () => fail('The phone refused the stream (error ' + ((video.error && video.error.code) || '?') + ').'));

  if (video.canPlayType('application/vnd.apple.mpegurl')) {
    video.src = url;
  } else {
    try {
      if (!window.Hls) await loadScript('vendor/hls.min.js');
      if (!window.Hls.isSupported()) return fail("This browser can't play streamed video.");
      const hls = new window.Hls({ startPosition: startAt >= 5 ? startAt : -1 });
      sought = true;
      playing.hls = hls;
      hls.on(window.Hls.Events.ERROR, (_, d) => { if (d.fatal) fail(d.details || 'stream error'); });
      hls.loadSource(url);
      hls.attachMedia(video);
    } catch (e) { return fail(String(e.message || e)); }
  }
  video.play().catch(() => { /* waits for a tap */ });
  playing.timer = setInterval(() => { if (!video.paused) report('playing'); }, 10000);
}

function closePlayer() {
  const p = playing;
  if (!p) return;
  report('stopped');
  clearInterval(p.timer);
  if (p.hls) p.hls.destroy();
  p.video.removeAttribute('src');
  p.video.load();
  p.el.remove();
  fetch(server.uri + '/video/:/transcode/universal/stop?' + query({ ...ident(server.token), session: p.session }), { keepalive: true }).catch(() => {});
  playing = null;
}

/* ------------------------------------------------------------------ menu, routing */

function menu() {
  const user = store.get('user') || {};
  const el = document.createElement('div');
  el.className = 'sheet';
  el.innerHTML = `<div class="box"><div class="who">${esc(user.title || user.username || '')}${server ? ' · ' + esc(server.name) : ''}</div>
    <button data-act="refresh">Refresh</button>
    <button data-act="signout">Sign out</button></div>`;
  el.addEventListener('click', (e) => { if (e.target === el || e.target.closest('button')) el.remove(); });
  document.body.appendChild(el);
}

function route() {
  if (!server) return;
  const m = location.hash.match(/^#\/item\/([^/]+)/);
  window.scrollTo(0, 0);
  if (m) item(decodeURIComponent(m[1])); else home();
}

document.addEventListener('click', (e) => {
  const t = e.target.closest('[data-play],[data-open],[data-season],[data-act]');
  if (!t) return;
  if (t.dataset.play) return play(t.dataset.play, t.dataset.from);
  if (t.dataset.open) { location.hash = '#/item/' + encodeURIComponent(t.dataset.open); return; }
  if (t.dataset.season) return episodes(t.dataset.season);
  const act = t.dataset.act;
  if (act === 'back') { if (history.length > 1) history.back(); else location.hash = ''; }
  else if (act === 'menu') menu();
  else if (act === 'refresh' || act === 'reload') start();
  else if (act === 'signout') signOut();
  else if (act === 'signin') signIn();
  else if (act === 'more') t.classList.toggle('open');
  else if (act === 'closeplayer') { closePlayer(); route(); }
});

window.addEventListener('hashchange', () => { closePlayer(); route(); });
window.addEventListener('pagehide', () => { if (playing) report('stopped'); });

async function start() {
  if (!store.get('token')) return signIn();
  loading();
  try {
    const user = await plexTv('/api/v2/user');
    store.set('user', { title: user.title || user.username, username: user.username, thumb: user.thumb });
  } catch (e) {
    if (e.status === 401) return signOut();
    // plex.tv unreachable: carry on with the saved server if there is one
  }
  try { server = await pickServer(); } catch (e) { server = null; }
  if (!server) return problem("Couldn't reach your server", "It may be offline, or this network can't get to it.");
  route();
}

if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
start();
