/* =========================================================================
   repo/scope — application logic
   Talks to the GitHub REST API to search repositories and render search
   results, plus a detailed view with languages, contributors, and recent
   activity for a single repository. No frameworks, no build step.
   ========================================================================= */

(() => {
  'use strict';

  /* ---------------------------------------------------------------------
     Config
     --------------------------------------------------------------------- */
  const API_ROOT = 'https://api.github.com';
  const PER_PAGE = 12;
  const MAX_SEARCH_RESULTS = 1000; // GitHub search API hard cap
  const THEME_KEY = 'repo-scope:theme';

  // Approximate GitHub linguist colors, used for the language dots/bars.
  const LANGUAGE_COLORS = {
    JavaScript: '#f1e05a', TypeScript: '#3178c6', Python: '#3572A5',
    Go: '#00ADD8', Rust: '#dea584', Java: '#b07219', 'C++': '#f34b7d',
    C: '#555555', 'C#': '#178600', Ruby: '#701516', PHP: '#4F5D95',
    HTML: '#e34c26', CSS: '#563d7c', Shell: '#89e051', Swift: '#F05138',
    Kotlin: '#A97BFF', Dart: '#00B4AB', Vue: '#41b883', Scala: '#c22d40',
    Elixir: '#6e4a7e', Haskell: '#5e5086', Lua: '#000080', Perl: '#0298c3',
    Objective_C: '#438eff', Jupyter_Notebook: '#DA5B0B',
  };
  const FALLBACK_LANG_COLORS = ['#d72828', '#bffcf9', '#643b47', '#f2a93b', '#835769', '#9fe8e4'];

  // GitHub public event types worth surfacing in the activity feed.
  const ACTIVITY_VERBS = {
    PushEvent: (e) => {
      const n = e.payload?.size ?? e.payload?.commits?.length ?? 1;
      return `pushed ${n} commit${n === 1 ? '' : 's'} to ${shortRef(e.payload?.ref)}`;
    },
    PullRequestEvent: (e) => `${e.payload?.action ?? 'updated'} pull request #${e.payload?.number ?? ''}`,
    IssuesEvent: (e) => `${e.payload?.action ?? 'updated'} issue #${e.payload?.issue?.number ?? ''}`,
    IssueCommentEvent: (e) => `commented on #${e.payload?.issue?.number ?? ''}`,
    WatchEvent: () => `starred the repository`,
    ForkEvent: () => `forked the repository`,
    CreateEvent: (e) => `created ${e.payload?.ref_type ?? 'ref'} ${e.payload?.ref ?? ''}`.trim(),
    DeleteEvent: (e) => `deleted ${e.payload?.ref_type ?? 'ref'} ${e.payload?.ref ?? ''}`.trim(),
    ReleaseEvent: (e) => `published release ${e.payload?.release?.tag_name ?? ''}`.trim(),
    PublicEvent: () => `made the repository public`,
    MemberEvent: (e) => `${e.payload?.action ?? 'updated'} collaborator access`,
  };

  /* ---------------------------------------------------------------------
     State
     --------------------------------------------------------------------- */
  const state = {
    query: '',
    language: '',
    sort: 'best-match',
    page: 1,
    totalCount: 0,
    hasSearched: false,
    loading: false,
  };

  /* ---------------------------------------------------------------------
     DOM refs
     --------------------------------------------------------------------- */
  const $ = (id) => document.getElementById(id);

  const root = document.documentElement;
  const navSearchBtn = $('nav-search-btn');
  const themeToggle = $('theme-toggle');
  const rateLimitPill = $('rate-limit-pill');
  const rateLimitText = $('rate-limit-text');

  const searchForm = $('search-form');
  const searchInput = $('search-input');
  const filterLanguage = $('filter-language');
  const filterSort = $('filter-sort');
  const quickChips = $('quick-chips');

  const statusRegion = $('status-region');
  const statusIdle = $('status-idle');
  const statusLoading = $('status-loading');
  const statusError = $('status-error');
  const statusErrorText = $('status-error-text');
  const statusRetry = $('status-retry');
  const statusEmpty = $('status-empty');

  const resultsSection = $('results-section');
  const resultsMeta = $('results-meta');
  const resultsGrid = $('results-grid');
  const pagination = $('pagination');
  const pagePrev = $('page-prev');
  const pageNext = $('page-next');
  const pageIndicator = $('page-indicator');

  const repoDetail = $('repo-detail');
  const backToResults = $('back-to-results');
  const detailAvatar = $('detail-avatar');
  const detailOwner = $('detail-owner');
  const detailName = $('detail-name');
  const detailDescription = $('detail-description');
  const detailTopics = $('detail-topics');
  const detailGithubLink = $('detail-github-link');

  const statStars = $('stat-stars');
  const statForks = $('stat-forks');
  const statWatchers = $('stat-watchers');
  const statIssues = $('stat-issues');
  const statLicense = $('stat-license');
  const statUpdated = $('stat-updated');

  const languageBar = $('language-bar');
  const languageLegend = $('language-legend');
  const contributorsGrid = $('contributors-grid');
  const activityFeed = $('activity-feed');

  const repoCardTpl = $('repo-card-template');
  const contributorTpl = $('contributor-template');
  const activityItemTpl = $('activity-item-template');
  const skeletonCardTpl = $('skeleton-card-template');

  /* ---------------------------------------------------------------------
     Init
     --------------------------------------------------------------------- */
  function init() {
    initTheme();
    bindEvents();
    showStatus('idle');
  }

  /* ---------------------------------------------------------------------
     Theme
     --------------------------------------------------------------------- */
  function initTheme() {
    const stored = safeLocalStorageGet(THEME_KEY);
    const prefersLight = window.matchMedia?.('(prefers-color-scheme: light)').matches;
    const theme = stored || (prefersLight ? 'light' : 'dark');
    applyTheme(theme);
  }

  function applyTheme(theme) {
    root.setAttribute('data-theme', theme);
    themeToggle.setAttribute('aria-pressed', String(theme === 'light'));
    safeLocalStorageSet(THEME_KEY, theme);
  }

  function toggleTheme() {
    const current = root.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
    applyTheme(current === 'light' ? 'dark' : 'light');
  }

  function safeLocalStorageGet(key) {
    try { return window.localStorage.getItem(key); } catch { return null; }
  }
  function safeLocalStorageSet(key, val) {
    try { window.localStorage.setItem(key, val); } catch { /* ignore */ }
  }

  /* ---------------------------------------------------------------------
     Event bindings
     --------------------------------------------------------------------- */
  function bindEvents() {
    themeToggle.addEventListener('click', toggleTheme);

    navSearchBtn.addEventListener('click', () => {
      searchInput.focus();
      searchInput.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });

    searchForm.addEventListener('submit', (event) => {
      event.preventDefault();
      const q = searchInput.value.trim();
      if (!q) return;
      state.query = q;
      state.page = 1;
      runSearch();
    });

    filterLanguage.addEventListener('change', () => {
      state.language = filterLanguage.value;
      if (state.hasSearched) {
        state.page = 1;
        runSearch();
      }
    });

    filterSort.addEventListener('change', () => {
      state.sort = filterSort.value;
      if (state.hasSearched) {
        state.page = 1;
        runSearch();
      }
    });

    quickChips.addEventListener('click', (event) => {
      const chip = event.target.closest('.chip');
      if (!chip) return;
      searchInput.value = chip.dataset.query || '';
      state.query = searchInput.value.trim();
      state.page = 1;
      runSearch();
    });

    statusRetry.addEventListener('click', () => {
      if (state.query) runSearch();
    });

    pagePrev.addEventListener('click', () => {
      if (state.page <= 1) return;
      state.page -= 1;
      runSearch({ scroll: true });
    });

    pageNext.addEventListener('click', () => {
      state.page += 1;
      runSearch({ scroll: true });
    });

    resultsGrid.addEventListener('click', (event) => {
      const card = event.target.closest('.repo-card');
      if (!card) return;
      openRepoDetail(card.dataset.owner, card.dataset.repo);
    });

    resultsGrid.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      const card = event.target.closest('.repo-card');
      if (!card) return;
      event.preventDefault();
      openRepoDetail(card.dataset.owner, card.dataset.repo);
    });

    backToResults.addEventListener('click', () => {
      repoDetail.classList.add('hidden');
      resultsSection.classList.remove('hidden');
      statusRegion.classList.remove('hidden');
    });
  }

  /* ---------------------------------------------------------------------
     Search
     --------------------------------------------------------------------- */
  function buildSearchQuery() {
    let q = state.query;
    if (state.language && !/\blanguage:/i.test(q)) {
      q += ` language:${state.language}`;
    }
    return q.trim();
  }

  function buildSearchUrl() {
    const params = new URLSearchParams({
      q: buildSearchQuery(),
      per_page: String(PER_PAGE),
      page: String(state.page),
    });
    if (state.sort !== 'best-match') {
      params.set('sort', state.sort);
      params.set('order', 'desc');
    }
    return `${API_ROOT}/search/repositories?${params.toString()}`;
  }

  async function runSearch({ scroll = false } = {}) {
    if (state.loading) return;
    state.loading = true;
    state.hasSearched = true;

    repoDetail.classList.add('hidden');
    resultsSection.classList.remove('hidden');
    resultsSection.querySelector('.results-header')?.classList.remove('hidden');
    renderSkeletons();
    showStatus('loading');
    pagination.classList.add('hidden');

    if (scroll) {
      resultsSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }

    try {
      const response = await fetch(buildSearchUrl(), {
        headers: { Accept: 'application/vnd.github+json' },
      });
      updateRateLimit(response.headers);

      if (!response.ok) {
        throw await apiError(response, 'search');
      }

      const data = await response.json();
      state.totalCount = data.total_count || 0;

      if (!data.items || data.items.length === 0) {
        resultsGrid.innerHTML = '';
        showStatus('empty');
        pagination.classList.add('hidden');
        resultsMeta.textContent = '';
        return;
      }

      showStatus('none');
      renderResults(data.items);
      renderPagination();
      resultsMeta.textContent =
        `${formatNumber(state.totalCount)} repositor${state.totalCount === 1 ? 'y' : 'ies'} found`;
    } catch (err) {
      console.error(err);
      resultsGrid.innerHTML = '';
      pagination.classList.add('hidden');
      resultsMeta.textContent = '';
      statusErrorText.textContent = err.message || 'Something went wrong talking to the GitHub API.';
      showStatus('error');
    } finally {
      state.loading = false;
    }
  }

  function renderResults(items) {
    resultsGrid.innerHTML = '';
    const frag = document.createDocumentFragment();

    items.forEach((repo) => {
      const node = repoCardTpl.content.cloneNode(true);
      const card = node.querySelector('.repo-card');
      card.dataset.owner = repo.owner?.login ?? '';
      card.dataset.repo = repo.name ?? '';

      const avatar = node.querySelector('.repo-card-avatar');
      avatar.src = repo.owner?.avatar_url ?? '';
      avatar.alt = repo.owner?.login ? `${repo.owner.login} avatar` : '';

      node.querySelector('.repo-card-owner').textContent = repo.owner?.login ?? '';
      node.querySelector('.repo-card-name').textContent = repo.name ?? '';
      node.querySelector('.repo-card-desc').textContent = repo.description || 'No description provided.';

      const langDot = node.querySelector('.repo-card-lang-dot');
      const langColor = colorForLanguage(repo.language);
      langDot.style.setProperty('--lang-color', langColor);
      langDot.style.display = repo.language ? 'block' : 'none';

      node.querySelector('[data-stat="stars"] span').textContent = formatNumber(repo.stargazers_count);
      node.querySelector('[data-stat="forks"] span').textContent = formatNumber(repo.forks_count);
      node.querySelector('.repo-card-lang').textContent = repo.language || '';
      node.querySelector('.repo-card-updated').textContent = repo.pushed_at ? timeAgo(repo.pushed_at) : '';

      frag.appendChild(node);
    });

    resultsGrid.appendChild(frag);
  }

  function renderSkeletons() {
    resultsGrid.innerHTML = '';
    const frag = document.createDocumentFragment();
    for (let i = 0; i < 6; i += 1) {
      frag.appendChild(skeletonCardTpl.content.cloneNode(true));
    }
    resultsGrid.appendChild(frag);
  }

  function renderPagination() {
    const maxPages = Math.max(1, Math.floor(MAX_SEARCH_RESULTS / PER_PAGE));
    const totalPages = Math.min(Math.ceil(state.totalCount / PER_PAGE), maxPages);
    pagination.classList.toggle('hidden', totalPages <= 1);
    pagePrev.disabled = state.page <= 1;
    pageNext.disabled = state.page >= totalPages;
    pageIndicator.textContent = `page ${state.page} of ${totalPages}`;
  }

  /* ---------------------------------------------------------------------
     Repository detail view
     --------------------------------------------------------------------- */
  async function openRepoDetail(owner, repoName) {
    if (!owner || !repoName) return;

    resultsSection.classList.add('hidden');
    statusRegion.classList.add('hidden');
    repoDetail.classList.remove('hidden');
    repoDetail.scrollIntoView({ behavior: 'smooth', block: 'start' });
    setDetailLoadingState();

    try {
      const [repoRes, langRes, contribRes, eventsRes] = await Promise.all([
        fetch(`${API_ROOT}/repos/${owner}/${repoName}`, { headers: { Accept: 'application/vnd.github+json' } }),
        fetch(`${API_ROOT}/repos/${owner}/${repoName}/languages`, { headers: { Accept: 'application/vnd.github+json' } }),
        fetch(`${API_ROOT}/repos/${owner}/${repoName}/contributors?per_page=8`, { headers: { Accept: 'application/vnd.github+json' } }),
        fetch(`${API_ROOT}/repos/${owner}/${repoName}/events?per_page=10`, { headers: { Accept: 'application/vnd.github+json' } }),
      ]);

      updateRateLimit(repoRes.headers);

      if (!repoRes.ok) throw await apiError(repoRes, 'repository');

      const repo = await repoRes.json();
      const languages = langRes.ok ? await langRes.json() : {};
      const contributors = contribRes.ok ? await contribRes.json() : [];
      const events = eventsRes.ok ? await eventsRes.json() : [];

      renderRepoHeader(repo);
      renderStats(repo);
      renderLanguages(languages);
      renderContributors(Array.isArray(contributors) ? contributors : []);
      renderActivity(Array.isArray(events) ? events : []);
    } catch (err) {
      console.error(err);
      detailName.textContent = 'Could not load repository';
      detailDescription.textContent = err.message || 'Something went wrong talking to the GitHub API.';
      detailOwner.textContent = '';
      detailTopics.innerHTML = '';
      detailAvatar.removeAttribute('src');
      languageBar.innerHTML = '';
      languageLegend.innerHTML = '';
      contributorsGrid.innerHTML = '';
      activityFeed.innerHTML = '';
      [statStars, statForks, statWatchers, statIssues, statLicense, statUpdated].forEach((n) => { n.textContent = '—'; });
    }
  }

  function setDetailLoadingState() {
    detailName.textContent = 'Loading…';
    detailOwner.textContent = '';
    detailDescription.textContent = '';
    detailTopics.innerHTML = '';
    detailAvatar.removeAttribute('src');
    detailGithubLink.href = '#';
    [statStars, statForks, statWatchers, statIssues, statLicense, statUpdated].forEach((n) => { n.textContent = '—'; });
    languageBar.innerHTML = '';
    languageLegend.innerHTML = '';
    contributorsGrid.innerHTML = '';
    activityFeed.innerHTML = '';
  }

  function renderRepoHeader(repo) {
    detailAvatar.src = repo.owner?.avatar_url ?? '';
    detailAvatar.alt = repo.owner?.login ? `${repo.owner.login} avatar` : '';
    detailOwner.textContent = repo.owner?.login ?? '';
    detailName.textContent = repo.name ?? '';
    detailDescription.textContent = repo.description || 'No description provided.';
    detailGithubLink.href = repo.html_url || '#';

    detailTopics.innerHTML = '';
    (repo.topics || []).slice(0, 10).forEach((topic) => {
      const tag = document.createElement('span');
      tag.className = 'topic-tag';
      tag.textContent = topic;
      detailTopics.appendChild(tag);
    });
  }

  function renderStats(repo) {
    statStars.textContent = formatNumber(repo.stargazers_count);
    statForks.textContent = formatNumber(repo.forks_count);
    statWatchers.textContent = formatNumber(repo.subscribers_count ?? repo.watchers_count);
    statIssues.textContent = formatNumber(repo.open_issues_count);
    statLicense.textContent = licenseLabel(repo.license);
    statUpdated.textContent = repo.pushed_at ? timeAgo(repo.pushed_at) : '—';
  }

  function renderLanguages(languages) {
    languageBar.innerHTML = '';
    languageLegend.innerHTML = '';

    const entries = Object.entries(languages || {});
    const total = entries.reduce((sum, [, bytes]) => sum + bytes, 0);

    if (entries.length === 0 || total === 0) {
      const empty = document.createElement('li');
      empty.textContent = 'No language data available.';
      languageLegend.appendChild(empty);
      return;
    }

    entries
      .sort((a, b) => b[1] - a[1])
      .forEach(([lang, bytes]) => {
        const pct = (bytes / total) * 100;
        const color = colorForLanguage(lang);

        const segment = document.createElement('span');
        segment.className = 'language-segment';
        segment.style.setProperty('--seg-color', color);
        segment.style.width = `${pct}%`;
        segment.title = `${lang} — ${pct.toFixed(1)}%`;
        languageBar.appendChild(segment);

        const item = document.createElement('li');
        const swatch = document.createElement('span');
        swatch.className = 'lang-swatch';
        swatch.style.setProperty('--sw-color', color);
        const label = document.createElement('span');
        label.textContent = `${lang} · ${pct.toFixed(1)}%`;
        item.appendChild(swatch);
        item.appendChild(label);
        languageLegend.appendChild(item);
      });
  }

  function renderContributors(contributors) {
    contributorsGrid.innerHTML = '';

    if (contributors.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'status-text';
      empty.textContent = 'No contributor data available.';
      contributorsGrid.appendChild(empty);
      return;
    }

    const frag = document.createDocumentFragment();
    contributors.slice(0, 12).forEach((contributor) => {
      const node = contributorTpl.content.cloneNode(true);
      const link = node.querySelector('.contributor-chip');
      link.href = contributor.html_url || '#';

      const avatar = node.querySelector('.contributor-avatar');
      avatar.src = contributor.avatar_url ?? '';
      avatar.alt = contributor.login ? `${contributor.login} avatar` : '';

      node.querySelector('.contributor-login').textContent = contributor.login ?? 'unknown';
      const commits = contributor.contributions ?? 0;
      node.querySelector('.contributor-commits').textContent = `${formatNumber(commits)} commit${commits === 1 ? '' : 's'}`;

      frag.appendChild(node);
    });
    contributorsGrid.appendChild(frag);
  }

  function renderActivity(events) {
    activityFeed.innerHTML = '';

    const relevant = events.filter((e) => ACTIVITY_VERBS[e.type]).slice(0, 8);

    if (relevant.length === 0) {
      const empty = document.createElement('li');
      empty.className = 'status-text';
      empty.textContent = 'No recent public activity found for this repository.';
      activityFeed.appendChild(empty);
      return;
    }

    const frag = document.createDocumentFragment();
    relevant.forEach((event) => {
      const node = activityItemTpl.content.cloneNode(true);
      const avatar = node.querySelector('.activity-avatar');
      avatar.src = event.actor?.avatar_url ?? '';
      avatar.alt = event.actor?.login ? `${event.actor.login} avatar` : '';

      const verb = ACTIVITY_VERBS[event.type]?.(event) ?? 'updated the repository';
      node.querySelector('.activity-message').textContent = `${event.actor?.login ?? 'someone'} ${verb}`;
      node.querySelector('.activity-meta').textContent = event.created_at ? timeAgo(event.created_at) : '';

      frag.appendChild(node);
    });
    activityFeed.appendChild(frag);
  }

  /* ---------------------------------------------------------------------
     Status region helpers
     --------------------------------------------------------------------- */
  function showStatus(which) {
    const panels = { idle: statusIdle, loading: statusLoading, error: statusError, empty: statusEmpty };
    Object.entries(panels).forEach(([key, panel]) => {
      panel.classList.toggle('hidden', key !== which);
    });
    statusRegion.classList.toggle('hidden', which === 'none');
  }

  /* ---------------------------------------------------------------------
     Rate limit pill
     --------------------------------------------------------------------- */
  function updateRateLimit(headers) {
    const remaining = headers.get('x-ratelimit-remaining');
    const limit = headers.get('x-ratelimit-limit');
    if (remaining === null || limit === null) return;
    rateLimitText.textContent = `${remaining}/${limit}`;
    const low = Number(remaining) <= Math.max(5, Math.floor(Number(limit) * 0.1));
    if (low) {
      rateLimitPill.setAttribute('data-low', '');
      rateLimitPill.title = 'GitHub API rate limit is running low — unauthenticated requests reset hourly.';
    } else {
      rateLimitPill.removeAttribute('data-low');
      rateLimitPill.title = 'GitHub API rate limit remaining';
    }
  }

  /* ---------------------------------------------------------------------
     API error mapping
     --------------------------------------------------------------------- */
  async function apiError(response, context) {
    let message = `Something went wrong talking to the GitHub API (${context}).`;
    try {
      const body = await response.json();
      if (body?.message) message = body.message;
    } catch { /* ignore parse errors */ }

    if (response.status === 403 || response.status === 429) {
      message = 'GitHub API rate limit reached. Unauthenticated requests are limited — wait a bit and try again.';
    } else if (response.status === 422) {
      message = 'That search couldn\u2019t be understood. Try simplifying your query or filters.';
    } else if (response.status === 404) {
      message = 'Repository not found.';
    }
    return new Error(message);
  }

  /* ---------------------------------------------------------------------
     Formatting helpers
     --------------------------------------------------------------------- */
  function formatNumber(n) {
    const num = Number(n) || 0;
    if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1).replace(/\.0$/, '')}m`;
    if (num >= 1_000) return `${(num / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
    return String(num);
  }

  function timeAgo(dateString) {
    const then = new Date(dateString).getTime();
    if (Number.isNaN(then)) return '';
    const seconds = Math.max(0, Math.floor((Date.now() - then) / 1000));

    const units = [
      ['year', 31536000],
      ['month', 2592000],
      ['week', 604800],
      ['day', 86400],
      ['hour', 3600],
      ['minute', 60],
    ];
    for (const [label, secs] of units) {
      const value = Math.floor(seconds / secs);
      if (value >= 1) return `${value} ${label}${value === 1 ? '' : 's'} ago`;
    }
    return 'just now';
  }

  function licenseLabel(license) {
    if (!license) return 'None';
    if (license.spdx_id && license.spdx_id !== 'NOASSERTION') return license.spdx_id;
    return license.name || 'None';
  }

  function colorForLanguage(lang) {
    if (!lang) return 'var(--text-muted)';
    if (LANGUAGE_COLORS[lang]) return LANGUAGE_COLORS[lang];
    const idx = Math.abs(hashString(lang)) % FALLBACK_LANG_COLORS.length;
    return FALLBACK_LANG_COLORS[idx];
  }

  function hashString(str) {
    let hash = 0;
    for (let i = 0; i < str.length; i += 1) {
      hash = (hash << 5) - hash + str.charCodeAt(i);
      hash |= 0;
    }
    return hash;
  }

  function shortRef(ref) {
    if (!ref) return 'the repository';
    return ref.replace('refs/heads/', '').replace('refs/tags/', '');
  }

  /* ---------------------------------------------------------------------
     Boot
     --------------------------------------------------------------------- */
  document.addEventListener('DOMContentLoaded', init);
})();
