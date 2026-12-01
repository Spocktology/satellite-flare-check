/* catalog.js — loads orbital element sets (TLE) from CelesTrak or user files,
 * caches them in IndexedDB, classifies objects and estimates brightness. */
(function (global) {
  'use strict';

  const CELESTRAK = 'https://celestrak.org/NORAD/elements/gp.php';
  const MAX_AGE_MS = 2 * 3600 * 1000; // CelesTrak updates every ~2 h — don't re-download sooner

  const GROUPS = [
    { id: 'active', label: 'All active satellites', hint: '~16,000 — Starlink, OneWeb, Kuiper, Qianfan, ISS…', on: true },
    { id: 'visual', label: 'Brightest objects', hint: '~150, includes big rocket bodies', on: true },
    { id: 'analyst', label: 'Analyst objects', hint: 'tracked but unidentified', on: false },
    { id: 'fengyun-1c-debris', label: 'Fengyun-1C debris', hint: '~6,000 small fragments', on: false },
    { id: 'cosmos-2251-debris', label: 'Cosmos 2251 debris', hint: '~1,700 fragments', on: false },
    { id: 'iridium-33-debris', label: 'Iridium 33 debris', hint: '~300 fragments', on: false },
  ];

  // ---------- IndexedDB ----------
  let dbp = null;
  function db() {
    if (dbp) return dbp;
    dbp = new Promise((res, rej) => {
      try {
        const r = indexedDB.open('satflare', 1);
        r.onupgradeneeded = () => r.result.createObjectStore('tle');
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      } catch (e) { rej(e); }
    });
    return dbp;
  }
  async function cacheGet(key) {
    try {
      const d = await db();
      return await new Promise((res) => {
        const q = d.transaction('tle').objectStore('tle').get(key);
        q.onsuccess = () => res(q.result || null);
        q.onerror = () => res(null);
      });
    } catch { return null; }
  }
  async function cachePut(key, val) {
    try {
      const d = await db();
      d.transaction('tle', 'readwrite').objectStore('tle').put(val, key);
    } catch { /* storage unavailable — fine */ }
  }

  // ---------- Site mirror (data/ folder published alongside the app) ----------
  const MIRROR_STALE_MS = 6 * 3600 * 1000;
  let metaP = null;
  function mirrorMeta() {
    if (!metaP) {
      metaP = fetch('data/meta.json', { cache: 'no-cache' })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null);
    }
    return metaP;
  }
  async function fetchMirror(id) {
    const meta = await mirrorMeta();
    const g = meta && meta.groups && meta.groups[id];
    if (!g) return null; // no mirror (e.g. local development)
    const r = await fetch('data/' + encodeURIComponent(id) + '.tle', { cache: 'no-cache' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return { text: await r.text(), fetched: g.fetched, from: 'site mirror' };
  }

  // ---------- Daily archive (history branch, built by the GitHub Action) ----------
  const DEFAULT_HISTORY = 'https://raw.githubusercontent.com/Spocktology/satellite-flare-check/history/';
  const historyBase = () => global.FLARE_HISTORY_BASE || DEFAULT_HISTORY;
  let histIndexP = null;
  function historyIndex() {
    if (!histIndexP) {
      histIndexP = fetch(historyBase() + 'index.json', { cache: 'no-cache' })
        .then((r) => (r.ok ? r.json() : null))
        .then((j) => (j && Array.isArray(j.days) ? j : { days: [], sources: {} }))
        .catch(() => ({ days: [], sources: {} }));
    }
    return histIndexP;
  }
  async function gunzipText(resp) {
    if (!('DecompressionStream' in global)) throw new Error('this browser cannot read compressed archive files');
    return await new Response(resp.body.pipeThrough(new DecompressionStream('gzip'))).text();
  }

  // ---------- Parsing ----------
  function tleEpochMs(l1) {
    const yy = parseInt(l1.substring(18, 20), 10);
    const doy = parseFloat(l1.substring(20, 32));
    const year = yy < 57 ? 2000 + yy : 1900 + yy;
    return Date.UTC(year, 0, 1) + (doy - 1) * 86400000;
  }

  function parseTLE(text, source) {
    const lines = text.split(/\r?\n/).map((l) => l.replace(/\s+$/, ''));
    const out = [];
    for (let i = 0; i < lines.length; i++) {
      const l1 = lines[i];
      if (!l1.startsWith('1 ') || l1.length < 64) continue;
      const l2 = lines[i + 1] || '';
      if (!l2.startsWith('2 ')) continue;
      let name = '';
      const prev = lines[i - 1] || '';
      if (i > 0 && !prev.startsWith('1 ') && !prev.startsWith('2 ')) name = prev.replace(/^0 /, '').trim();
      // Space-Track mixes "    5" and "00005" for the same object: use one form.
      const id = l1.substring(2, 7).trim().replace(/^0+(?=.)/, '');
      out.push({ name: name || 'NORAD ' + id, id, l1, l2, epochMs: tleEpochMs(l1), src: source });
      i++;
    }
    return out;
  }

  // ---------- Classification ----------
  const NADIR_PANEL = /^(STARLINK|ONEWEB|KUIPER|QIANFAN|GUOWANG|HULIANWANG|BLUEBIRD|SPACEMOBILE|AST SPACEMOBILE)/i;
  const KNOWN_MAG = [
    [/^ISS \(ZARYA\)/i, -1.8], [/^CSS \(TIANHE\)|^TIANHE/i, -1.0], [/^HST$/i, 2.2],
    [/^BLUEBIRD|SPACEMOBILE/i, 3.0], [/^STARLINK/i, 5.5], [/^ONEWEB/i, 7.5], [/^KUIPER/i, 6.0],
    [/^(QIANFAN|GUOWANG|HULIANWANG)/i, 6.0],
  ];

  function classify(rec) {
    const n = rec.name.toUpperCase();
    let type = 'payload';
    if (/R\/B|ROCKET BODY|\bAKM\b|\bPKM\b/.test(n)) type = 'rocket body';
    else if (/\bDEB\b|DEBRIS|COOLANT|\bOBJECT [A-Z]+\b/.test(n) && !/^ISS/.test(n)) type = /\bDEB\b|DEBRIS/.test(n) ? 'debris' : 'object';
    else if (/^UNKNOWN|^NORAD /.test(n)) type = 'unknown';
    let M0 = type === 'rocket body' ? 4.5 : type === 'debris' ? 8.5 : 6.5;
    for (const [re, m] of KNOWN_MAG) if (re.test(n)) { M0 = m; break; }
    let family = 'other';
    const fm = n.match(/^(STARLINK|ONEWEB|KUIPER|QIANFAN|GUOWANG|HULIANWANG|IRIDIUM|GLOBALSTAR|ORBCOMM|COSMOS|BLUEBIRD)/);
    if (fm) family = fm[1];
    // Approximate area (m²) of the flat Earth-facing surface, for the flare model
    let panelArea = 0;
    if (NADIR_PANEL.test(n)) {
      panelArea = /^STARLINK/.test(n) ? 11 : /BLUEBIRD|SPACEMOBILE/.test(n) ? 64 : /^ONEWEB/.test(n) ? 1.5 : 4;
    }
    return { type, M0, nadirPanel: panelArea > 0, panelArea, family };
  }

  // ---------- Store ----------
  const Catalog = {
    GROUPS,
    sources: new Map(), // key -> {label, records, fetched, kind}

    /* Load a CelesTrak group. Order of preference:
     *  1. this browser's cached copy, if under 2 h old
     *  2. the site's own mirror (data/<group>.tle, refreshed by a GitHub Action)
     *  3. CelesTrak directly (only if the mirror is missing or over 6 h old)
     *  4. any older cached copy
     * Throws if nothing usable was found, so the caller can warn the user. */
    async loadGroup(id) {
      const key = 'ct:' + id;
      const cached = await cacheGet(key);
      let best = cached ? { text: cached.text, fetched: cached.fetched, from: cached.from || 'browser cache' } : null;
      const errors = [];
      if (!best || Date.now() - best.fetched >= MAX_AGE_MS) {
        try {
          const m = await fetchMirror(id);
          if (m && (!best || m.fetched > best.fetched)) best = m;
        } catch (e) { errors.push('site mirror: ' + e.message); }
        if (!best || Date.now() - best.fetched > MIRROR_STALE_MS) {
          try {
            const r = await fetch(`${CELESTRAK}?GROUP=${encodeURIComponent(id)}&FORMAT=tle`);
            const text = await r.text();
            if (!r.ok || !/^1 /m.test(text)) {
              const why = text.trim().replace(/\s+/g, ' ').slice(0, 160) || 'HTTP ' + r.status;
              throw new Error(r.status === 403 ? why + ' (CelesTrak allows one download per group every 2 hours per internet connection)' : why);
            }
            best = { text, fetched: Date.now(), from: 'CelesTrak' };
          } catch (e) { errors.push('CelesTrak: ' + e.message); }
        }
        if (best && (!cached || best.fetched > cached.fetched)) cachePut(key, best);
      }
      if (!best) throw new Error(errors.join(' · ') || 'no data');
      const records = parseTLE(best.text, 'CelesTrak:' + id);
      if (!records.length) throw new Error('downloaded file contained no orbital data');
      const g = GROUPS.find((x) => x.id === id);
      const note = Date.now() - best.fetched > MIRROR_STALE_MS && errors.length ? 'older copy — ' + errors.join(' · ') : '';
      this.sources.set(key, { label: g ? g.label : id, records, fetched: best.fetched, from: best.from, kind: 'celestrak', note });
      return this.sources.get(key);
    },

    historyIndex,

    /* Load archived snapshots for the UTC days around a sighting (the snapshot
     * taken just after the sighting holds the best-fitting orbits). Returns the
     * days loaded, plus the archive's first day for messaging. */
    async loadHistoryFor(t0, t1) {
      const idx = await historyIndex();
      const days = idx.days, srcOf = idx.sources || {};
      if (!days.length) return { loaded: [], first: null };
      const want = new Set();
      for (let t = t0 - 86400e3; t <= t1 + 2 * 86400e3; t += 86400e3) want.add(new Date(t).toISOString().slice(0, 10));
      const pick = days.filter((d) => want.has(d)).slice(0, 4);
      const loaded = [];
      for (const day of pick) {
        const key = 'hist:' + day;
        if (!this.sources.has(key)) {
          let text = (await cacheGet(key) || {}).text;
          if (!text) {
            const r = await fetch(historyBase() + day.slice(0, 4) + '/' + day + '.tle.gz');
            if (!r.ok) throw new Error(`archive ${day}: HTTP ${r.status}`);
            text = await gunzipText(r);
            cachePut(key, { text, fetched: Date.now(), from: 'site archive' }); // snapshots never change
          }
          this.sources.set(key, { label: 'Archive ' + day, records: parseTLE(text, 'archive:' + day), fetched: Date.now(), kind: 'history' });
        }
        loaded.push(day);
      }
      const sources = [...new Set(loaded.map((d) => srcOf[d] || 'celestrak'))];
      return { loaded, sources, first: days[0], last: days[days.length - 1] };
    },

    addFile(name, text) {
      const records = parseTLE(text, 'file:' + name);
      if (!records.length) throw new Error('No TLE records found in ' + name);
      this.sources.set('file:' + name, { label: name, records, fetched: Date.now(), kind: 'file' });
      return this.sources.get('file:' + name);
    },

    remove(key) { this.sources.delete(key); },

    /* Build the working set for a sighting time: one element set per NORAD id,
     * choosing the epoch closest to the sighting (lets historical files win). */
    select(t0, activeKeys) {
      const DAY = 86400e3;
      const rank = (r) => (r.src.startsWith('file:') ? 2 : r.src.startsWith('archive:') ? 1 : 0);
      const best = new Map();
      const known = new Set(); // objects that archived or user-loaded data shows near the sighting date
      for (const [key, s] of this.sources) {
        if (activeKeys && !activeKeys.has(key)) continue;
        for (const r of s.records) {
          const cur = best.get(r.id);
          const d = Math.abs(r.epochMs - t0);
          if (rank(r) && d <= 12 * DAY) known.add(r.id);
          if (!cur || d < Math.abs(cur.epochMs - t0) - 1 || (d <= Math.abs(cur.epochMs - t0) + 1 && rank(r) > rank(cur))) {
            best.set(r.id, r);
          }
        }
      }
      // If archived or user-loaded data covers the sighting date, drop objects
      // known only from far-off (e.g. today's) data: they were probably not yet
      // launched, or had already re-entered, at the time of the sighting.
      let covered = false, dropped = 0;
      for (const r of best.values()) if (rank(r) && Math.abs(r.epochMs - t0) < 3 * DAY) { covered = true; break; }
      const out = [];
      for (const r of best.values()) {
        if (covered && !known.has(r.id) && Math.abs(r.epochMs - t0) > 5 * DAY) { if (!rank(r)) dropped++; continue; } // includes leftovers from files loaded for another date
        let satrec;
        try { satrec = satellite.twoline2satrec(r.l1, r.l2); } catch { continue; }
        if (!satrec || satrec.error) continue;
        out.push(Object.assign({}, r, classify(r), { satrec, ageDays: (t0 - r.epochMs) / 86400000 }));
      }
      this.lastSelect = { covered, dropped };
      return out;
    },

    classify, parseTLE,
  };

  global.Catalog = Catalog;
})(window);
