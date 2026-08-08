const view = document.getElementById('view');
const crumbs = document.getElementById('crumbs');
const toasts = document.getElementById('toasts');

const COMPANY_LOGOS = {
  UBISOFT: 'Ubisoft_logo_white.png',
  EA: 'EA_Logo.png',
  ROCKSTAR: 'Rockstar_Games_Logo.png',
  DENUVO: 'Denuvo_logo_white.png',
  PlayStation: 'PlayStation_logo.png',
  OTHERS: 'Other_games_logo.png'
};

const FIXES_PER_PAGE = 18;

// Button state per appId, so it survives re-renders (search, paging).
const installState = new Map();

const state = {
  route: { name: 'home' },
  onlineFix: { games: [], page: 1, filter: '' },
  bypass: { company: null, games: [], filter: '' }
};

// ---------- helpers ----------

const asset = (file) => `../../assets/logos/${file}`;

function el(html) {
  const template = document.createElement('template');
  template.innerHTML = html.trim();
  return template.content.firstElementChild;
}

function escapeHtml(text) {
  return String(text ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

function formatBytes(bytes) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = Number(bytes) || 0;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) { value /= 1024; i++; }
  return `${value.toFixed(1)} ${units[i]}`;
}

function formatSpeed(bytesPerSecond) {
  const units = ['B/s', 'KB/s', 'MB/s', 'GB/s'];
  let value = Number(bytesPerSecond) || 0;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) { value /= 1024; i++; }
  return `${value.toFixed(1)} ${units[i]}`;
}

function toast(message, kind = '') {
  const node = el(`<div class="toast ${kind}">${escapeHtml(message)}</div>`);
  toasts.appendChild(node);
  setTimeout(() => {
    node.style.opacity = '0';
    node.style.transition = 'opacity .3s';
    setTimeout(() => node.remove(), 320);
  }, kind === 'error' ? 8000 : 4500);
}

// Steam artwork with graceful degradation, same order the WPF app used.
function heroCandidates(appId, custom) {
  const list = [];
  if (custom) list.push(custom);
  list.push(`https://shared.cloudflare.steamstatic.com/store_item_assets/steam/apps/${appId}/library_600x900.jpg`);
  list.push(`https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${appId}/capsule_184x69.jpg`);
  return list;
}

// Online fix cards are landscape, so they fall back to capsule art, not portrait.
function capsuleCandidates(appId, custom) {
  const list = [];
  if (custom) list.push(custom);
  list.push(`https://shared.cloudflare.steamstatic.com/store_item_assets/steam/apps/${appId}/capsule_616x353.jpg`);
  list.push(`https://cdn.cloudflare.steamstatic.com/steam/apps/${appId}/header.jpg`);
  return list;
}

function backgroundCandidates(appId, custom) {
  const list = [];
  if (custom) list.push(custom);
  list.push(`https://shared.cloudflare.steamstatic.com/store_item_assets/steam/apps/${appId}/library_hero.jpg`);
  list.push(`https://cdn.cloudflare.steamstatic.com/steam/apps/${appId}/capsule_616x353.jpg`);
  return list;
}

/** Attaches a fallback chain to an <img>: try each URL until one loads. */
function withFallbacks(img, urls, onExhausted) {
  let index = 0;
  const next = () => {
    if (index >= urls.length) {
      img.remove();
      if (onExhausted) onExhausted();
      return;
    }
    img.src = urls[index++];
  };
  img.addEventListener('error', next);
  next();
}

function setCrumbs(items) {
  crumbs.innerHTML = '';
  items.forEach((item, i) => {
    if (i > 0) crumbs.appendChild(el('<span class="sep">›</span>'));
    if (item.go) {
      const button = el(`<button>${escapeHtml(item.label)}</button>`);
      button.addEventListener('click', item.go);
      crumbs.appendChild(button);
    } else {
      crumbs.appendChild(el(`<span class="current">${escapeHtml(item.label)}</span>`));
    }
  });
}

function showLoading(message = 'Loading...') {
  view.innerHTML = `<div class="loading">${escapeHtml(message)}</div>`;
}

// ---------- routing ----------

function go(route) {
  state.route = route;
  render();
}

function render() {
  view.scrollTop = 0;
  switch (state.route.name) {
    case 'home': return renderHome();
    case 'bypass': return renderCompanies();
    case 'bypassGames': return renderBypassGames();
    case 'bypassDetail': return renderBypassDetail();
    case 'onlinefix': return renderOnlineFix();
    default: return renderHome();
  }
}

// ---------- home ----------

function renderHome() {
  setCrumbs([{ label: 'Home' }]);
  view.innerHTML = `
    <h1 class="page-title">Choose a <span class="accent">tool</span></h1>
    <div class="home-grid">
      <button class="mode-card" id="cardBypass">
        <img src="${asset('bypass_logo.png')}" alt="Bypass" />
        <span>BYPASS</span>
      </button>
      <button class="mode-card" id="cardOnlineFix">
        <img src="${asset('onlineFix_logo.png')}" alt="Online Fix" />
        <span>ONLINE FIX</span>
      </button>
    </div>`;
  document.getElementById('cardBypass').addEventListener('click', () => go({ name: 'bypass' }));
  document.getElementById('cardOnlineFix').addEventListener('click', () => go({ name: 'onlinefix' }));
}

// ---------- bypass: company picker ----------

async function renderCompanies() {
  setCrumbs([{ label: 'Home', go: () => go({ name: 'home' }) }, { label: 'Bypass' }]);
  showLoading('Loading the bypass list...');

  let payload;
  try {
    payload = await window.api.catalog.companies();
  } catch (err) {
    view.innerHTML = `<div class="empty">${escapeHtml(err.message)}</div>`;
    return;
  }

  view.innerHTML = `
    <h1 class="page-title">Select an app to <span class="accent">get started</span></h1>
    ${payload.stale ? '<div class="stale-note">Offline - showing the last downloaded list.</div>' : ''}
    <div class="company-grid" id="companyGrid"></div>`;

  const grid = document.getElementById('companyGrid');
  payload.companies.forEach((company) => {
    const count = payload.counts[company] || 0;
    const button = el(`
      <button class="company-btn">
        <img src="${asset(COMPANY_LOGOS[company])}" alt="${escapeHtml(company)}" />
        <span class="count">${count} game${count === 1 ? '' : 's'}</span>
      </button>`);
    button.addEventListener('click', () => go({ name: 'bypassGames', company }));
    grid.appendChild(button);
  });
}

// ---------- bypass: game grid ----------

async function renderBypassGames() {
  const company = state.route.company;
  setCrumbs([
    { label: 'Home', go: () => go({ name: 'home' }) },
    { label: 'Bypass', go: () => go({ name: 'bypass' }) },
    { label: company }
  ]);

  if (state.bypass.company !== company) {
    showLoading(`Loading ${company} games...`);
    try {
      const payload = await window.api.catalog.bypassGames(company);
      state.bypass = { company, games: payload.games, filter: '' };
    } catch (err) {
      view.innerHTML = `<div class="empty">${escapeHtml(err.message)}</div>`;
      return;
    }
  }

  view.innerHTML = `
    <h1 class="page-title">${escapeHtml(company)}</h1>
    <div class="toolbar">
      <input class="search" id="searchBypass" placeholder="Search a game..." value="${escapeHtml(state.bypass.filter)}" />
      <span class="hint" id="bypassCount"></span>
    </div>
    <div class="game-grid" id="bypassGrid"></div>`;

  const search = document.getElementById('searchBypass');
  search.addEventListener('input', () => {
    state.bypass.filter = search.value;
    paintBypassGrid();
  });
  paintBypassGrid();
  search.focus();
}

function paintBypassGrid() {
  const grid = document.getElementById('bypassGrid');
  const counter = document.getElementById('bypassCount');
  if (!grid) return;

  const filter = state.bypass.filter.trim().toLowerCase();
  const games = state.bypass.games.filter((g) => !filter || (g.name || '').toLowerCase().includes(filter));

  counter.textContent = `${games.length} game${games.length === 1 ? '' : 's'}`;
  grid.innerHTML = '';

  if (games.length === 0) {
    grid.appendChild(el('<div class="empty">THERE ARE NO GAMES FOR NOW 🚧</div>'));
    return;
  }

  games.forEach((game) => {
    const card = el(`<div class="game-card" title="${escapeHtml(game.name)}"></div>`);
    const img = document.createElement('img');
    img.alt = game.name || '';
    card.appendChild(img);
    withFallbacks(img, heroCandidates(game.appId, game.heroImage), () => {
      card.appendChild(el(`<div class="fallback-name">${escapeHtml(game.name)}</div>`));
    });
    card.addEventListener('click', () => go({ name: 'bypassDetail', company: state.bypass.company, game }));
    grid.appendChild(card);
  });
}

// ---------- bypass: game detail ----------

function renderBypassDetail() {
  const { company, game } = state.route;
  setCrumbs([
    { label: 'Home', go: () => go({ name: 'home' }) },
    { label: 'Bypass', go: () => go({ name: 'bypass' }) },
    { label: company, go: () => go({ name: 'bypassGames', company }) },
    { label: game.name }
  ]);

  const requirements = game.requirements.length
    ? `<ul>${game.requirements.map((r) => `<li>${escapeHtml(r)}</li>`).join('')}</ul>`
    : '<p class="muted">No additional programs are required.</p>';

  const errors = game.errors.length
    ? `<ul>${game.errors.map((r) => `<li>${escapeHtml(r)}</li>`).join('')}</ul>`
    : '<p class="muted">No known issues.</p>';

  view.innerHTML = `
    <div class="detail-hero" id="detailHero">
      <div class="veil"></div>
      <h2 id="detailTitle">${escapeHtml(game.name)}</h2>
    </div>

    <div class="detail-body">
      <div class="card">
        <div class="launch-row">
          <div>Launch via Steam: <span class="${game.launchSteam ? 'yes' : 'no'}">${game.launchSteam ? '✔' : '✘'}</span></div>
          <div>Launch via .exe: <span class="${game.launchExe ? 'yes' : 'no'}">${game.launchExe ? '✔' : '✘'}</span></div>
        </div>
        <h3>Required programs</h3>
        ${requirements}
        <h3 style="margin-top:20px">Known issues</h3>
        ${errors}
        ${game.comments ? `<h3 style="margin-top:20px">Notes</h3><p>${escapeHtml(game.comments)}</p>` : ''}
      </div>

      <div class="card install-panel">
        <h3>Install the bypass</h3>
        <p class="muted">
          Pick the game's own folder inside <code>steamapps\\common</code>.
          Existing files with the same name will be replaced.
        </p>
        <button class="btn" id="btnInstall">Apply Bypass</button>
        <div class="progress-wrap" id="progressWrap">
          <div class="progress-track"><div class="progress-fill" id="progressFill"></div></div>
          <div class="progress-meta">
            <span id="progressStage">Downloading...</span>
            <span id="progressPercent">0%</span>
            <span id="progressSpeed"></span>
            <span id="progressSize"></span>
          </div>
        </div>
      </div>
    </div>`;

  paintDetailArtwork(game);

  const button = document.getElementById('btnInstall');
  applyButtonState(button, installState.get(game.appId), 'Apply Bypass');
  button.addEventListener('click', () => startInstall({
    kind: 'bypass',
    game,
    button,
    defaultLabel: 'Apply Bypass',
    progressNodes: {
      wrap: document.getElementById('progressWrap'),
      fill: document.getElementById('progressFill'),
      stage: document.getElementById('progressStage'),
      percent: document.getElementById('progressPercent'),
      speed: document.getElementById('progressSpeed'),
      size: document.getElementById('progressSize')
    }
  }));
}

/**
 * Hero art comes from the Nexus worker (SteamGridDB) when available, since it
 * covers games Steam has no library_hero for. Steam URLs remain the fallback.
 */
async function paintDetailArtwork(game) {
  const hero = document.getElementById('detailHero');
  if (!hero) return;

  const art = await window.api.artwork(game.appId).catch(() => null);

  // The user may have navigated away while the lookup was in flight.
  if (!document.body.contains(hero)) return;

  const bg = document.createElement('img');
  bg.className = 'bg';
  bg.alt = '';
  hero.insertBefore(bg, hero.firstChild);
  withFallbacks(bg, backgroundCandidates(game.appId, game.background || art?.hero), () => {});

  const logo = document.createElement('img');
  logo.className = 'logo';
  logo.alt = '';
  logo.addEventListener('load', () => {
    const title = document.getElementById('detailTitle');
    if (title) title.remove();
  });
  logo.addEventListener('error', () => logo.remove());
  logo.src = art?.logo
    || `https://shared.cloudflare.steamstatic.com/store_item_assets/steam/apps/${game.appId}/logo.png`;
  hero.appendChild(logo);
}

// ---------- online fix ----------

async function renderOnlineFix() {
  setCrumbs([{ label: 'Home', go: () => go({ name: 'home' }) }, { label: 'Online Fix' }]);

  if (state.onlineFix.games.length === 0) {
    showLoading('Loading the online fix list...');
    try {
      const payload = await window.api.catalog.onlineFixGames();
      state.onlineFix.games = payload.games;
      state.onlineFix.stale = payload.stale;
    } catch (err) {
      view.innerHTML = `<div class="empty">${escapeHtml(err.message)}</div>`;
      return;
    }
  }

  view.innerHTML = `
    <h1 class="page-title">Online <span class="accent">Fix</span></h1>
    ${state.onlineFix.stale ? '<div class="stale-note">Offline - showing the last downloaded list.</div>' : ''}
    <div class="toolbar">
      <input class="search" id="searchFix" placeholder="Search a game or fix..." value="${escapeHtml(state.onlineFix.filter)}" />
      <span class="hint" id="fixCount"></span>
    </div>
    <div class="game-grid" id="fixGrid"></div>
    <div class="pagination" id="fixPagination"></div>`;

  const search = document.getElementById('searchFix');
  search.addEventListener('input', () => {
    state.onlineFix.filter = search.value;
    state.onlineFix.page = 1;
    paintOnlineFix();
  });
  paintOnlineFix();
  search.focus();
}

function filteredFixes() {
  const filter = state.onlineFix.filter.trim().toLowerCase();
  if (!filter) return state.onlineFix.games;
  return state.onlineFix.games.filter((g) =>
    (g.name || '').toLowerCase().includes(filter) || String(g.appId).includes(filter));
}

function paintOnlineFix() {
  const grid = document.getElementById('fixGrid');
  const pagination = document.getElementById('fixPagination');
  const counter = document.getElementById('fixCount');
  if (!grid) return;

  const games = filteredFixes();
  counter.textContent = `${games.length} game${games.length === 1 ? '' : 's'}`;

  const totalPages = Math.max(1, Math.ceil(games.length / FIXES_PER_PAGE));
  if (state.onlineFix.page > totalPages) state.onlineFix.page = totalPages;

  const start = (state.onlineFix.page - 1) * FIXES_PER_PAGE;
  const pageGames = games.slice(start, start + FIXES_PER_PAGE);

  grid.innerHTML = '';
  if (pageGames.length === 0) {
    grid.appendChild(el('<div class="empty">NO FIXES FOUND 🚧</div>'));
  }

  pageGames.forEach((game) => {
    const card = el(`
      <div class="fix-card">
        <div class="name">${escapeHtml(game.name)}</div>
        <div class="spacer"></div>
        <div class="progress-line">
          <div class="progress-wrap">
            <div class="progress-track"><div class="progress-fill"></div></div>
            <div class="progress-meta">
              <span class="stage">Downloading...</span>
              <span class="percent">0%</span>
              <span class="speed"></span>
              <span class="size"></span>
            </div>
          </div>
        </div>
        <div class="card-actions"><button class="btn">Apply Fix</button></div>
      </div>`);

    const img = document.createElement('img');
    img.alt = game.name || '';
    card.insertBefore(img, card.firstChild);
    withFallbacks(img, capsuleCandidates(game.appId, game.image), () => {});

    const button = card.querySelector('.btn');
    applyButtonState(button, installState.get(game.appId), 'Apply Fix');
    button.addEventListener('click', () => startInstall({
      kind: 'onlinefix',
      game,
      button,
      defaultLabel: 'Apply Fix',
      progressNodes: {
        wrap: card.querySelector('.progress-wrap'),
        fill: card.querySelector('.progress-fill'),
        stage: card.querySelector('.stage'),
        percent: card.querySelector('.percent'),
        speed: card.querySelector('.speed'),
        size: card.querySelector('.size')
      }
    }));

    grid.appendChild(card);
  });

  pagination.innerHTML = '';
  if (totalPages > 1) {
    for (let page = 1; page <= totalPages; page++) {
      const button = el(`<button class="${page === state.onlineFix.page ? 'active' : ''}">${page}</button>`);
      button.addEventListener('click', () => {
        state.onlineFix.page = page;
        paintOnlineFix();
        view.scrollTop = 0;
      });
      pagination.appendChild(button);
    }
  }
}

// ---------- install flow ----------

function applyButtonState(button, status, defaultLabel) {
  button.classList.remove('downloading', 'ready');
  button.disabled = false;
  if (status === 'downloading') {
    button.classList.add('downloading');
    button.textContent = 'Downloading';
    button.disabled = true;
  } else if (status === 'ready') {
    button.classList.add('ready');
    button.textContent = 'Ready';
  } else {
    button.textContent = defaultLabel;
  }
}

let installCounter = 0;
const progressTargets = new Map();

window.api.onInstallProgress((payload) => {
  const nodes = progressTargets.get(payload.installId);
  if (!nodes) return;

  nodes.wrap.classList.add('visible');
  if (payload.message) nodes.stage.textContent = payload.message;
  if (payload.stage === 'extracting') nodes.stage.textContent = 'Extracting...';

  if (typeof payload.percent === 'number') {
    nodes.fill.classList.remove('indeterminate');
    nodes.fill.style.width = `${payload.percent.toFixed(1)}%`;
    nodes.percent.textContent = `${payload.percent.toFixed(1)}%`;
  } else if (payload.stage === 'downloading') {
    // File hosts do not always send a content length, so there is no percentage
    // to show - run the bar as a marquee and report bytes instead.
    nodes.fill.classList.add('indeterminate');
    nodes.percent.textContent = '';
  }

  if (typeof payload.speed === 'number') nodes.speed.textContent = formatSpeed(payload.speed);
  if (typeof payload.downloaded === 'number') {
    nodes.size.textContent = payload.total > 0
      ? `${formatBytes(payload.downloaded)} / ${formatBytes(payload.total)}`
      : formatBytes(payload.downloaded);
  }
});

async function startInstall({ kind, game, button, defaultLabel, progressNodes }) {
  // Online fixes always warn; bypasses only when the catalog flags them.
  if (kind === 'onlinefix' || game.exclusion) {
    const confirmed = await confirmDefender();
    if (!confirmed) {
      toast('Cancelled. Add the antivirus exclusion, then try again.', 'error');
      return;
    }
  }

  const destination = await window.api.pickFolder(`Select the game folder of ${game.name}`);
  if (!destination) {
    toast('No folder selected.', 'error');
    return;
  }

  const installId = `install-${++installCounter}`;
  progressTargets.set(installId, progressNodes);
  installState.set(game.appId, 'downloading');
  applyButtonState(button, 'downloading', defaultLabel);
  progressNodes.wrap.classList.add('visible');

  const result = await window.api.install({
    installId,
    kind,
    appId: game.appId,
    uris: game.uris,
    gameName: game.name,
    destination
  });

  progressTargets.delete(installId);

  if (result.ok) {
    installState.set(game.appId, 'ready');
    applyButtonState(button, 'ready', defaultLabel);
    progressNodes.stage.textContent = 'Done';
    toast(`${game.name}: game ready to play.`, 'ok');
  } else {
    installState.delete(game.appId);
    applyButtonState(button, null, defaultLabel);
    progressNodes.wrap.classList.remove('visible');
    progressNodes.fill.style.width = '0%';
    toast(result.error, 'error');
  }
}

// ---------- Windows Defender warning ----------

const defenderModal = document.getElementById('defenderModal');

/** Resolves true when the user chooses to continue. */
function confirmDefender() {
  return new Promise((resolve) => {
    const yes = document.getElementById('btnDefenderYes');
    const no = document.getElementById('btnDefenderNo');

    const cleanup = (answer) => {
      defenderModal.classList.add('hidden');
      yes.removeEventListener('click', onYes);
      no.removeEventListener('click', onNo);
      resolve(answer);
    };
    const onYes = () => cleanup(true);
    const onNo = () => cleanup(false);

    yes.addEventListener('click', onYes);
    no.addEventListener('click', onNo);
    defenderModal.classList.remove('hidden');
  });
}

// ---------- window chrome ----------

document.getElementById('btnMin').addEventListener('click', () => window.api.window.minimize());
document.getElementById('btnMax').addEventListener('click', () => window.api.window.maximize());
document.getElementById('btnClose').addEventListener('click', () => window.api.window.close());

render();
