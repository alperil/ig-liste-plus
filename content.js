(() => {
  'use strict';

  // ---- Ayarlar ----
  const CACHE_TTL = 24 * 60 * 60 * 1000;     // İstatistikleri 24 saat önbellekte tut
  const CONCURRENCY = 4;                     // Aynı anda en fazla kaç profil okunur
  const REQUEST_GAP = 200;                   // Her işçinin istekleri arası bekleme (ms) - hesabı limitten korur
  const RATE_LIMIT_PAUSE = 60 * 1000;        // Limit yersek 1 dk bekle
  const PAGE_SIZE = 50;                      // Filtreli taramada her seferde çekilen liste sayfası
  const PAGE_GAP = 500;                      // Liste sayfaları arası bekleme (ms)
  const SCAN_BATCH = 300;                    // "Devam et"e basılmadan en fazla kaç hesap taranır
  const MAX_PENDING = 25;                    // Bu kadar profil sırada beklerken yeni sayfa çekme
  const APP_ID = '936619743392459';          // Instagram web uygulamasının public app id'si
  const HEADINGS = ['takipçiler', 'takip edilenler', 'takip ettikleri', 'followers', 'following'];
  const USER_RE = /^\/([A-Za-z0-9._]{1,30})\/$/;
  const LIST_PATH_RE = /^\/([A-Za-z0-9._]{1,30})\/(followers|following)\/?$/;
  const RESERVED = new Set(['explore', 'reels', 'direct', 'accounts', 'stories', 'p', 'reel', 'tv', 'about', 'legal', 'developer', 'web']);

  // Sayı filtreleri: boş (null) = sınır yok
  const NUM_FIELDS = [
    { key: 'minPosts', label: 'Gönderi en az' },
    { key: 'maxPosts', label: 'Gönderi en fazla' },
    { key: 'minFollowers', label: 'Takipçi en az' },
    { key: 'maxFollowers', label: 'Takipçi en fazla' },
    { key: 'minFollowing', label: 'Takip en az' },
    { key: 'maxFollowing', label: 'Takip en fazla' },
    { key: 'maxRatio', label: 'Takip / takipçi oranı en fazla', step: '0.1' },
  ];
  const EMPTY_NUM = Object.fromEntries(NUM_FIELDS.map((f) => [f.key, null]));

  const state = { keywords: [], enabled: true, num: { ...EMPTY_NUM } };
  const memCache = new Map();   // username -> Promise<stats>
  const ownerIds = new Map();   // username -> Promise<id>
  const queue = [];
  let active = 0;
  let pausedUntil = 0;

  const lower = (s) => s.toLocaleLowerCase('tr');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const fmt = new Intl.NumberFormat('tr-TR', { notation: 'compact', maximumFractionDigits: 1 });
  const num = (n) => (n < 10000 ? String(n) : fmt.format(n));
  const statsText = (s) => `gönderi: ${num(s.posts)} · takip: ${num(s.following)} · takipçi: ${num(s.followers)}`;

  // ---- DOM yardımcıları ----
  function usernameFromLink(a) {
    const m = (a.getAttribute('href') || '').match(USER_RE);
    return m && !RESERVED.has(m[1]) ? m[1] : null;
  }

  function distinctUsers(el, limit = 2) {
    const seen = new Set();
    for (const a of el.querySelectorAll('a[href]')) {
      if (a.closest('.igx-own')) continue;
      const u = usernameFromLink(a);
      if (u) seen.add(u);
      if (seen.size >= limit) break;
    }
    return seen.size;
  }

  function isListDialog(dialog) {
    if (LIST_PATH_RE.test(location.pathname)) return true;
    const h = dialog.querySelector('h1, h2, [role="heading"]');
    return !!h && HEADINGS.includes(lower(h.textContent.trim()));
  }

  // Bir kullanıcı linkinden yukarı çıkarak o kişiye ait satırı bulur
  // (başka kullanıcı linki içermeyen en büyük ata).
  function findRow(a, dialog) {
    let el = a;
    while (el.parentElement && el.parentElement !== dialog && distinctUsers(el.parentElement) <= 1) {
      el = el.parentElement;
    }
    return el;
  }

  // Kullanıcı adı + isim sütunu: avatar ve butonu içermeyen en büyük ata.
  function findTextCol(a, row) {
    let col = a;
    while (
      col.parentElement &&
      col.parentElement !== row &&
      !col.parentElement.querySelector('img, button, [role="button"]')
    ) {
      col = col.parentElement;
    }
    return col;
  }

  // ---- Ağ: istatistik ve liste çekme ----
  // Instagram'ın eski JSON API'si (web_profile_info) kaldırıldı. Profil sayfasının
  // <meta property="og:description"> etiketi "684M Takipçi, 180 Takip, 8,661 Gönderi - ..."
  // şeklinde sayıları içeriyor; sayfanın sadece başını okuyup gerisini iptal ediyoruz.
  const OG_RE = [
    /property="og:description"\s+content="([^"]*)"/,
    /content="([^"]*)"\s+property="og:description"/,
  ];
  const OWNER_RE = [/"page_id":"profilePage_(\d+)"/, /"profile_id":"(\d+)"/];
  // "B" = bin (Instagram'da milyarlık hesap yok, o yüzden hep bin kabul ediyoruz)
  const MULT = { k: 1e3, b: 1e3, bin: 1e3, m: 1e6, mn: 1e6, mio: 1e6 };
  const COUNT_RE = /(\d[\d.,]*)\s*(Mn|Mio|bin|K|M|B)?(?![\p{L}\d])/giu;

  const decodeEntities = (s) => new DOMParser().parseFromString('<p>' + s, 'text/html').body.textContent;

  function parseCount(raw, suffix) {
    if (!suffix) return parseInt(raw.replace(/[.,]/g, ''), 10);
    const s = raw.replace(/[.,](?=\d{3}(?!\d))/g, '').replace(',', '.');
    return Math.round(parseFloat(s) * (MULT[suffix.toLowerCase()] || 1));
  }

  function rateLimitError() {
    const err = new Error('rate limited');
    err.rateLimited = true;
    return err;
  }

  // Profil sayfasını parça parça okuyup verilen kalıplardan biri bulununca keser.
  async function readProfileUntil(username, patterns, maxBytes) {
    const res = await fetch(`${location.origin}/${encodeURIComponent(username)}/`, { credentials: 'include' });
    // Instagram frene bastığında 429 döner ya da giriş/doğrulama sayfasına yönlendirir
    if (res.status === 429 || (res.redirected && /\/(accounts\/login|challenge)/.test(res.url))) throw rateLimitError();
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let html = '';
    let match = null;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      html += decoder.decode(value, { stream: true });
      match = patterns.map((r) => html.match(r)).find(Boolean);
      if (match || html.length > maxBytes) break;
    }
    reader.cancel().catch(() => {});
    return match;
  }

  async function fetchStats(username) {
    const match = await readProfileUntil(username, OG_RE, 400000);
    if (!match) {
      const err = new Error('profil sayfasında sayı bulunamadı');
      err.soft = true; // üst üste gelirse Instagram'ın sessiz frenini gösterir
      throw err;
    }
    const head = decodeEntities(match[1]).split(' - ')[0];
    const nums = [...head.matchAll(COUNT_RE)].map((m) => parseCount(m[1], m[2]));
    if (nums.length < 3 || nums.some((n) => !Number.isFinite(n))) throw new Error('sayılar okunamadı: ' + head);
    // Sıra: takipçi, takip, gönderi
    return { followers: nums[0], following: nums[1], posts: nums[2], t: Date.now() };
  }

  function getOwnerId(username) {
    if (!ownerIds.has(username)) {
      const p = readProfileUntil(username, OWNER_RE, 1500000).then((m) => {
        if (!m) throw new Error('profil kimliği bulunamadı');
        return m[1];
      });
      ownerIds.set(username, p);
      p.catch(() => ownerIds.delete(username));
    }
    return ownerIds.get(username);
  }

  async function fetchListPage(ownerId, type, maxId) {
    const params = new URLSearchParams({ count: String(PAGE_SIZE) });
    if (type === 'followers') params.set('search_surface', 'follow_list_page');
    if (maxId) params.set('max_id', maxId);
    const res = await fetch(`${location.origin}/api/v1/friendships/${ownerId}/${type}/?${params}`, {
      credentials: 'include',
      headers: { 'X-IG-App-ID': APP_ID, 'X-Requested-With': 'XMLHttpRequest' },
    });
    if (res.status === 429) throw rateLimitError();
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || data.status !== 'ok') {
      throw new Error(data?.message || 'liste alınamadı (HTTP ' + res.status + ')');
    }
    return { users: data.users || [], next: data.next_max_id || null };
  }

  // ---- İstek kuyruğu (profil sayfaları) ----
  function enqueue(fn, isStale, onWait) {
    return new Promise((resolve, reject) => {
      queue.push({ fn, isStale, onWait, resolve, reject });
      pump();
    });
  }

  function pump() {
    while (active < CONCURRENCY && queue.length) {
      const job = queue.shift();
      // Liste kapandıysa, satır ekrandan çıktıysa ya da filtre değiştiyse boşuna istek atma
      if (job.isStale()) {
        job.reject(new Error('stale'));
        continue;
      }
      active++;
      runJob(job).finally(() => {
        active--;
        pump();
      });
    }
  }

  async function runJob(job) {
    await waitIfPaused(job.onWait);
    try {
      job.resolve(await job.fn());
      softFails = 0;
    } catch (e) {
      if (e.soft) softFails++;
      if (e.rateLimited || softFails >= 3) {
        softFails = 0;
        pauseFetching();
        queue.unshift(job);
      } else {
        job.reject(e);
      }
    }
    await sleep(REQUEST_GAP + Math.random() * 250);
  }

  async function waitIfPaused(onWait) {
    const wait = pausedUntil - Date.now();
    if (wait > 0) {
      onWait?.();
      await sleep(wait);
    }
  }

  let softFails = 0;
  let statusTimer = null;

  function pauseFetching() {
    pausedUntil = Date.now() + RATE_LIMIT_PAUSE;
    setStatus(`⏸ Instagram yavaşlattı, ${RATE_LIMIT_PAUSE / 1000} sn duraklatıldı`);
    clearTimeout(statusTimer);
    statusTimer = setTimeout(() => setStatus(''), RATE_LIMIT_PAUSE);
  }

  function setStatus(text) {
    document.querySelectorAll('.igx-status').forEach((el) => (el.textContent = text));
  }

  function getStats(username, isStale, onWait) {
    if (memCache.has(username)) return memCache.get(username);
    const p = (async () => {
      const key = 's:' + username;
      const cached = (await chrome.storage.local.get(key))[key];
      if (cached && Date.now() - cached.t < CACHE_TTL) return cached;
      const stats = await enqueue(() => fetchStats(username), isStale, onWait);
      await chrome.storage.local.set({ [key]: stats });
      return stats;
    })();
    memCache.set(username, p);
    p.catch(() => memCache.delete(username));
    return p;
  }

  async function purgeOldCache() {
    const all = await chrome.storage.local.get(null);
    const old = Object.keys(all).filter((k) => k.startsWith('s:') && Date.now() - all[k].t >= CACHE_TTL);
    if (old.length) await chrome.storage.local.remove(old);
  }

  // ---- Görünür satırlara istatistik yazma (Instagram listesi + kendi listemiz) ----
  const io = new IntersectionObserver((entries) => {
    for (const e of entries) {
      const row = e.target;
      row.igxVisible = e.isIntersecting;
      if (e.isIntersecting && !row.igxState) loadRow(row);
    }
  });

  function loadRow(row) {
    const box = row.querySelector('.igx-stats');
    const username = row.dataset.igxRow;
    if (!box || !username) return;
    row.igxState = 'loading';
    getStats(username, () => !row.isConnected || !row.igxVisible, () => (box.textContent = 'limit doldu, bekleniyor…'))
      .then((s) => {
        row.igxState = 'done';
        io.unobserve(row);
        box.textContent = statsText(s);
      })
      .catch((e) => {
        if (e.message === 'stale') {
          row.igxState = undefined;        // tekrar görünürse yeniden denenecek
          return;
        }
        row.igxState = 'done';
        io.unobserve(row);
        box.textContent = 'bilgi alınamadı';
        box.title = e.message;
      });
  }

  // ---- Filtre kuralları ----
  function activeNumCount() {
    return Object.values(state.num).filter((v) => v != null).length;
  }

  function hasFilters() {
    return state.enabled && (state.keywords.length > 0 || activeNumCount() > 0);
  }

  function keywordHit(text) {
    return state.keywords.some((k) => text.includes(k));
  }

  function failsNumFilters(s) {
    const f = state.num;
    const out = (v, min, max) => (min != null && v < min) || (max != null && v > max);
    if (out(s.posts, f.minPosts, f.maxPosts)) return true;
    if (out(s.followers, f.minFollowers, f.maxFollowers)) return true;
    if (out(s.following, f.minFollowing, f.maxFollowing)) return true;
    if (f.maxRatio != null && s.following / Math.max(s.followers, 1) > f.maxRatio) return true;
    return false;
  }

  // ---- Instagram'ın kendi listesi (filtre yokken) ----
  function processDialog(dialog) {
    if (!isListDialog(dialog)) return;
    // Liste henüz yüklenmediyse bekle: çubuğun yerini liste üzerinden buluyoruz
    if (!distinctUsers(dialog, 1)) return;
    ensureToolbar(dialog);

    for (const a of dialog.querySelectorAll('a[href]')) {
      if (a.dataset.igxDone || a.closest('.igx-own')) continue;
      const username = usernameFromLink(a);
      if (!username || !a.textContent.trim()) continue; // avatar linkini atla, yazılı olanı al
      a.dataset.igxDone = '1';

      const row = findRow(a, dialog);
      if (row.dataset.igxRow) continue;
      row.dataset.igxRow = username;

      const col = findTextCol(a, row);
      const box = document.createElement('div');
      box.className = 'igx-stats';
      box.textContent = '…';
      if (col === a) a.after(box);
      else col.appendChild(box);

      io.observe(row);
    }
    syncMode(dialog);
  }

  // ---- Filtreli mod: listeyi kendimiz tarayıp sadece eşleşenleri gösteriyoruz ----
  // Instagram'ın listesi gizlenen satırlarla çalışamıyor (en alta gelindiğini göremeyip takılıyor,
  // sayfaları durmadan çekip sekmeyi donduruyor). Bu yüzden filtre açıkken onun listesini
  // tamamen gizleyip takip/takipçi sayfalarını API'den kendimiz çekiyoruz.
  // Instagram listeyi açınca adresi her zaman /kullanici/following/ yapmıyor (çoğu zaman
  // /kullanici/ olarak kalıyor). Bu yüzden kişiyi adresteki profil adından, liste türünü
  // de pencere başlığından ("Takipçiler" / "Takip Ettikleri") çıkarıyoruz.
  const FOLLOWERS_TITLES = ['takipçiler', 'followers'];
  const FOLLOWING_TITLES = ['takip edilenler', 'takip ettikleri', 'following'];
  const PROFILE_PATH_RE = /^\/([A-Za-z0-9._]{1,30})(?:\/(followers|following))?\/?$/;

  function listInfo(dialog) {
    const m = location.pathname.match(PROFILE_PATH_RE);
    if (!m || RESERVED.has(m[1])) return null;
    let type = m[2];
    if (!type && dialog) {
      for (const h of dialog.querySelectorAll('h1, h2, [role="heading"]')) {
        const t = lower(h.textContent.trim());
        if (FOLLOWERS_TITLES.includes(t)) type = 'followers';
        else if (FOLLOWING_TITLES.includes(t)) type = 'following';
        if (type) break;
      }
    }
    return type ? { username: m[1], type } : null;
  }

  function nativeList(dialog) {
    const bar = dialog.querySelector('.igx-bar');
    if (!bar?.parentElement) return null;
    return [...bar.parentElement.children].find(
      (c) => c !== bar && !c.classList.contains('igx-own') && c.querySelector('[data-igx-row]')
    ) || null;
  }

  function syncMode(dialog) {
    const bar = dialog.querySelector('.igx-bar');
    if (!bar) return;
    const info = listInfo(dialog);
    const want = hasFilters() && !!info;
    const scan = dialog.igxScan;
    const key = want ? JSON.stringify([info, state.keywords, state.num]) : null;
    if (scan && scan.key === key) return;
    if (scan) stopScan(dialog);
    if (want) startScan(dialog, info, key);
    else updateCount(dialog);
  }

  function startScan(dialog, info, key) {
    const bar = dialog.querySelector('.igx-bar');
    const native = nativeList(dialog);
    if (native) native.classList.add('igx-native-off');

    const panel = document.createElement('div');
    panel.className = 'igx-own';
    panel.innerHTML = `
      <div class="igx-own-list"></div>
      <div class="igx-own-foot">
        <span class="igx-own-msg"></span>
        <button type="button" class="igx-btn igx-more" hidden>${SCAN_BATCH} hesap daha tara</button>
      </div>`;
    bar.after(panel);

    const scan = {
      key, info, panel, dialog,
      list: panel.querySelector('.igx-own-list'),
      seen: new Set(),
      scanned: 0, matched: 0, rejected: 0, failed: 0, pending: 0,
      limit: SCAN_BATCH, next: undefined, phase: 'running', error: '',
    };
    dialog.igxScan = scan;
    panel.querySelector('.igx-more').addEventListener('click', () => {
      scan.limit = scan.scanned + SCAN_BATCH;
      runScan(scan);
    });
    runScan(scan);
  }

  function stopScan(dialog) {
    const scan = dialog.igxScan;
    if (!scan) return;
    dialog.igxScan = null;
    scan.panel.remove();
    nativeList(dialog)?.classList.remove('igx-native-off');
  }

  const alive = (scan) => scan.dialog.igxScan === scan && scan.dialog.isConnected;

  async function runScan(scan) {
    if (scan.running) return;
    scan.running = true;
    scan.phase = 'running';
    renderProgress(scan);
    try {
      const ownerId = await getOwnerId(scan.info.username);
      while (alive(scan)) {
        if (scan.next === null) { scan.phase = 'done'; break; }
        if (scan.scanned >= scan.limit) { scan.phase = 'paused'; break; }
        // Profiller sırada birikmişken yeni sayfa çekme
        while (alive(scan) && scan.pending > MAX_PENDING) await sleep(300);
        if (!alive(scan)) break;

        let page;
        try {
          await waitIfPaused();
          page = await fetchListPage(ownerId, scan.info.type, scan.next);
        } catch (e) {
          if (!e.rateLimited) throw e;
          pauseFetching();
          continue;
        }
        if (!alive(scan)) break;
        for (const u of page.users) handleUser(scan, u);
        scan.next = page.next;
        renderProgress(scan);
        await sleep(PAGE_GAP);
      }
    } catch (e) {
      scan.phase = 'error';
      scan.error = e.message;
    }
    scan.running = false;
    if (alive(scan)) renderProgress(scan);
  }

  function handleUser(scan, u) {
    // Instagram'ın sayfaları bazen üst üste biniyor, aynı kişi iki sayfada gelebiliyor
    const id = String(u.pk || u.id || u.username);
    if (scan.seen.has(id)) return;
    scan.seen.add(id);
    scan.scanned++;
    if (keywordHit(lower(u.username + ' ' + (u.full_name || '')))) {
      scan.rejected++;
      return;
    }
    if (!activeNumCount()) {
      addResult(scan, u, null);
      return;
    }
    scan.pending++;
    getStats(u.username, () => !alive(scan))
      .then((s) => {
        if (!alive(scan)) return;
        if (failsNumFilters(s)) scan.rejected++;
        else addResult(scan, u, s);
      })
      .catch((e) => {
        if (e.message !== 'stale') scan.failed++;
      })
      .finally(() => {
        scan.pending--;
        if (alive(scan)) renderProgress(scan);
      });
  }

  function addResult(scan, u, stats) {
    scan.matched++;
    const row = document.createElement('div');
    row.className = 'igx-orow';
    row.dataset.igxRow = u.username;
    const href = `/${u.username}/`;

    const av = document.createElement('a');
    av.href = href;
    av.className = 'igx-oav';
    const img = document.createElement('img');
    img.src = u.profile_pic_url || '';
    img.alt = '';
    img.loading = 'lazy';
    img.referrerPolicy = 'no-referrer';
    av.appendChild(img);

    const col = document.createElement('div');
    col.className = 'igx-ocol';
    const name = document.createElement('a');
    name.href = href;
    name.className = 'igx-oname';
    name.textContent = u.username + (u.is_verified ? ' ✔' : '') + (u.is_private ? ' 🔒' : '');
    const full = document.createElement('div');
    full.className = 'igx-ofull';
    full.textContent = u.full_name || '';
    const box = document.createElement('div');
    box.className = 'igx-stats';
    box.textContent = stats ? statsText(stats) : '…';
    col.append(name, full, box);

    row.append(av, col);
    scan.list.appendChild(row);
    if (stats) row.igxState = 'done';
    else io.observe(row); // sadece kelime filtresi varsa sayıları görünce çek
  }

  function renderProgress(scan) {
    const parts = [`Taranan: ${scan.scanned}`, `Eşleşen: ${scan.matched}`, `Elenen: ${scan.rejected}`];
    if (scan.pending) parts.push(`Bekleyen: ${scan.pending}`);
    if (scan.failed) parts.push(`Okunamayan: ${scan.failed}`);
    const span = scan.dialog.querySelector('.igx-count');
    if (span) span.textContent = parts.join(' · ');

    const msg = scan.panel.querySelector('.igx-own-msg');
    const more = scan.panel.querySelector('.igx-more');
    more.hidden = scan.phase !== 'paused';
    msg.textContent = {
      running: 'Taranıyor…',
      paused: `${scan.scanned} hesap tarandı.`,
      done: 'Liste bitti.',
      error: 'Hata: ' + scan.error,
    }[scan.phase];
    if (scan.phase === 'done' && !scan.matched) msg.textContent = 'Liste bitti, filtreye uyan hesap yok.';
  }

  // ---- Filtre çubuğu ----
  function ensureToolbar(dialog) {
    if (dialog.querySelector('.igx-bar')) return;

    const bar = document.createElement('div');
    bar.className = 'igx-bar';
    bar.innerHTML = `
      <div class="igx-bar-top">
        <button type="button" class="igx-btn igx-toggle">Filtre</button>
        <label class="igx-switch"><input type="checkbox" class="igx-enabled"> açık</label>
        <span class="igx-count"></span>
      </div>
      <div class="igx-status"></div>
      <div class="igx-panel" hidden>
        <form class="igx-form">
          <input type="text" class="igx-input" placeholder="Gizlenecek kelime (ör. bot, free, 18+)">
          <button type="submit" class="igx-btn primary">Ekle</button>
        </form>
        <div class="igx-chips"></div>
        <div class="igx-section">Sayı filtreleri <small>(boş = sınır yok)</small></div>
        <div class="igx-nums">
          ${NUM_FIELDS.map((f) => `
            <label class="igx-num">
              <span>${f.label}</span>
              <input type="number" min="0" step="${f.step || '1'}" data-key="${f.key}">
            </label>`).join('')}
        </div>
        <div class="igx-hint">Örn. oran 5 → takip ettiği kişi sayısı takipçisinin 5 katından fazlaysa gizlenir.</div>
        <button type="button" class="igx-btn igx-reset">Sayı filtrelerini sıfırla</button>
      </div>`;

    const panel = bar.querySelector('.igx-panel');
    const input = bar.querySelector('.igx-input');
    bar.querySelector('.igx-toggle').addEventListener('click', () => {
      panel.hidden = !panel.hidden;
      if (!panel.hidden) input.focus();
    });
    bar.querySelector('.igx-enabled').addEventListener('change', (e) => {
      chrome.storage.sync.set({ enabled: e.target.checked });
    });
    bar.querySelector('.igx-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const words = input.value.split(',').map((w) => lower(w.trim())).filter(Boolean);
      if (!words.length) return;
      const keywords = [...new Set([...state.keywords, ...words])];
      chrome.storage.sync.set({ keywords });
      input.value = '';
    });
    let numTimer = null;
    bar.querySelector('.igx-nums').addEventListener('input', () => {
      clearTimeout(numTimer);
      numTimer = setTimeout(() => {
        const num = { ...EMPTY_NUM };
        for (const el of bar.querySelectorAll('.igx-nums input')) {
          const v = parseFloat(el.value.replace(',', '.'));
          num[el.dataset.key] = Number.isFinite(v) && v >= 0 ? v : null;
        }
        chrome.storage.sync.set({ numFilters: num });
      }, 600);
    });
    bar.querySelector('.igx-reset').addEventListener('click', () => {
      chrome.storage.sync.set({ numFilters: { ...EMPTY_NUM } });
    });
    // Instagram'ın klavye kısayolları yazmayı bölmesin
    for (const type of ['keydown', 'keyup', 'keypress']) {
      bar.addEventListener(type, (e) => e.stopPropagation());
    }

    // Arama kutusunun altına, yoksa diyaloğun en üstüne yerleştir
    let anchor = dialog.querySelector('input:not(.igx-input)');
    if (anchor) {
      while (anchor.parentElement && anchor.parentElement !== dialog && !distinctUsers(anchor.parentElement, 1)) {
        anchor = anchor.parentElement;
      }
      anchor.after(bar);
    } else {
      dialog.prepend(bar);
    }
    if (pausedUntil > Date.now()) bar.querySelector('.igx-status').textContent = '⏸ Instagram yavaşlattı, kısa süre duraklatıldı';
    renderToolbar(bar);
  }

  function renderToolbar(bar) {
    bar.querySelector('.igx-enabled').checked = state.enabled;
    bar.querySelector('.igx-toggle').textContent = `Filtre (${state.keywords.length + activeNumCount()})`;
    for (const el of bar.querySelectorAll('.igx-nums input')) {
      if (el === document.activeElement) continue; // yazılan değeri ezme
      const v = state.num[el.dataset.key];
      el.value = v == null ? '' : String(v);
    }
    const chips = bar.querySelector('.igx-chips');
    chips.replaceChildren(
      ...state.keywords.map((k) => {
        const chip = document.createElement('span');
        chip.className = 'igx-chip';
        chip.textContent = k;
        const x = document.createElement('button');
        x.type = 'button';
        x.textContent = '×';
        x.title = 'Kaldır';
        x.addEventListener('click', () => {
          chrome.storage.sync.set({ keywords: state.keywords.filter((w) => w !== k) });
        });
        chip.appendChild(x);
        return chip;
      })
    );
  }

  function updateCount(dialog) {
    const span = dialog.querySelector('.igx-count');
    if (!span || dialog.igxScan) return;
    span.textContent = hasFilters() && !listInfo(dialog) ? 'Filtre sadece takipçi/takip listelerinde çalışır' : '';
  }

  function refreshAll() {
    for (const dialog of document.querySelectorAll('[role="dialog"]')) {
      const bar = dialog.querySelector('.igx-bar');
      if (!bar) continue;
      renderToolbar(bar);
      syncMode(dialog);
    }
  }

  // ---- Başlatma ----
  let scanTimer = null;
  function scheduleScan() {
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      document.querySelectorAll('[role="dialog"]').forEach(processDialog);
    }, 200);
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync') return;
    if (changes.keywords) state.keywords = changes.keywords.newValue || [];
    if (changes.enabled) state.enabled = changes.enabled.newValue !== false;
    if (changes.numFilters) state.num = { ...EMPTY_NUM, ...changes.numFilters.newValue };
    refreshAll();
  });

  chrome.storage.sync.get({ keywords: [], enabled: true, numFilters: EMPTY_NUM }).then((s) => {
    state.keywords = s.keywords;
    state.enabled = s.enabled;
    state.num = { ...EMPTY_NUM, ...s.numFilters };
    new MutationObserver(scheduleScan).observe(document.body, { childList: true, subtree: true });
    scheduleScan();
  });

  purgeOldCache();
})();
