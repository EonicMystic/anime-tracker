/* Anime Tracker core: list storage and AniList sync.
 *
 * Shared by the tracker (/anime-tracker/) and the schedule site (/anime-schedule/).
 * Both sites are on eonicmystic.github.io, so they share this browser's storage
 * and see the same list and login.
 *
 * - Without logging in, the list is saved in this browser only.
 * - After logging in with AniList, every change is also saved to the AniList
 *   account, and the list is pulled from AniList on each visit.
 */
(function () {
  "use strict";

  // AniList API client ID for this site (public; created at anilist.co/settings/developer).
  const CLIENT_ID = "58441";
  const API = "https://graphql.anilist.co";
  const LIST_KEY = "tracker:list";
  const AUTH_KEY = "tracker:auth";

  const STATUSES = ["CURRENT", "REPEATING", "PLANNING", "COMPLETED", "PAUSED", "RETRY", "DROPPED"];
  const LABELS = { CURRENT: "Watching", REPEATING: "Rewatching", PLANNING: "Watchlist", COMPLETED: "Completed", PAUSED: "Paused", RETRY: "Second chance", DROPPED: "Dropped" };
  // Statuses only this site has, and the AniList / MyAnimeList status each one syncs as. The real one is kept here:
  // "Second chance" (shows you stopped but want to try again) shows as Paused / On-Hold on AniList and MyAnimeList.
  const SYNC_AS = { RETRY: "PAUSED" };
  const CHECKIN_AT = 3;  // the episode that triggers the "keep watching?" check-in
  const syncStatus = s => SYNC_AS[s] || s;

  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} },
    del(k) { try { localStorage.removeItem(k); } catch (e) {} },
  };

  const listeners = new Set();
  let data = load();
  let syncing = null;

  function load() {
    const d = store.get(LIST_KEY, null) || {};
    return { version: 1, entries: d.entries || {}, deleted: d.deleted || {} };
  }
  function save() { store.set(LIST_KEY, data); listeners.forEach(fn => { try { fn(); } catch (e) {} }); }

  // Other tabs (or the other site in another tab) changed the list.
  window.addEventListener("storage", e => { if (e.key === LIST_KEY || e.key === AUTH_KEY) { data = load(); listeners.forEach(fn => fn()); } });

  /* ---------- login (AniList implicit grant: the token comes back in the URL #fragment) ---------- */

  function auth() {
    const a = store.get(AUTH_KEY, null);
    if (!a || !a.token) return null;
    if (a.expires && Date.now() > a.expires) { store.del(AUTH_KEY); return null; }
    return a;
  }
  function loginUrl() {
    return `https://anilist.co/api/v2/oauth/authorize?client_id=${encodeURIComponent(CLIENT_ID)}&response_type=token`;
  }
  function configured() { return /^\d+$/.test(CLIENT_ID); }

  // Called on page load: picks up the token AniList sends back after login.
  async function finishLogin() {
    const m = location.hash.match(/access_token=([^&]+)/);
    if (!m) return false;
    const token = decodeURIComponent(m[1]);
    const exp = location.hash.match(/expires_in=(\d+)/);
    history.replaceState(null, "", location.pathname + location.search);
    store.set(AUTH_KEY, { token, expires: exp ? Date.now() + Number(exp[1]) * 1000 : null });
    try {
      const v = await gql(`{ Viewer { id name avatar { medium } } }`, {}, true);
      store.set(AUTH_KEY, { ...store.get(AUTH_KEY, {}), userId: v.Viewer.id, name: v.Viewer.name, avatar: v.Viewer.avatar && v.Viewer.avatar.medium });
    } catch (e) { store.del(AUTH_KEY); throw e; }
    return true;
  }
  function logout() { store.del(AUTH_KEY); listeners.forEach(fn => fn()); }

  /* ---------- AniList API ---------- */

  async function gql(query, variables, withAuth) {
    const headers = { "Content-Type": "application/json", Accept: "application/json" };
    const a = auth();
    if (withAuth) { if (!a) throw new Error("Not logged in"); headers.Authorization = "Bearer " + a.token; }
    for (let attempt = 0; attempt < 4; attempt++) {
      const r = await fetch(API, { method: "POST", headers, body: JSON.stringify({ query, variables }) });
      if (r.status === 429) {
        if (attempt === 3) throw new Error("AniList is limiting requests right now. Your changes are saved here; tap Sync now in a minute to finish uploading.");
        // AniList says how long to wait (usually up to a minute).
        const wait = (Number(r.headers.get("Retry-After")) || 60) * 1000;
        status(`AniList asked to slow down. Waiting ${Math.round(wait / 1000)} seconds, then continuing…`);
        await sleep(wait);
        continue;
      }
      const j = await r.json().catch(() => ({}));
      if (r.status === 401 || (j.errors || []).some(e => e.status === 401 || /invalid token/i.test(e.message || ""))) {
        store.del(AUTH_KEY); listeners.forEach(fn => fn());
        throw new Error("Your AniList login expired. Log in again to keep syncing.");
      }
      if (!r.ok || j.errors) throw new Error((j.errors && j.errors[0] && j.errors[0].message) || `AniList error ${r.status}`);
      return j.data;
    }
  }

  const sleep = ms => new Promise(res => setTimeout(res, ms));
  const statusListeners = new Set();
  function status(msg) { statusListeners.forEach(fn => { try { fn(msg); } catch (e) {} }); }

  // Upload many shows: 10 per request, paced to stay under AniList's rate limit.
  async function pushMany(list) {
    const BATCH = 10;
    let done = 0;
    for (let i = 0; i < list.length; i += BATCH) {
      const chunk = list.slice(i, i + BATCH);
      if (list.length > BATCH) status(`Uploading to AniList… ${done} of ${list.length}`);
      const vars = {}, defs = [], ops = [];
      chunk.forEach((e, k) => {
        defs.push(`$m${k}: Int, $s${k}: MediaListStatus, $p${k}: Int, $r${k}: Int, $x${k}: Int`);
        ops.push(`e${k}: SaveMediaListEntry(mediaId: $m${k}, status: $s${k}, progress: $p${k}, scoreRaw: $r${k}, repeat: $x${k}) { id }`);
        Object.assign(vars, { ["m" + k]: e.id, ["s" + k]: syncStatus(e.status), ["p" + k]: e.progress || 0, ["r" + k]: Math.round((e.score || 0) * 10), ["x" + k]: e.repeat || 0 });
      });
      const d = await gql(`mutation (${defs.join(", ")}) { ${ops.join(" ")} }`, vars, true);
      chunk.forEach((e, k) => {
        const cur = data.entries[e.id];
        if (cur && cur.updatedAt === e.updatedAt && d["e" + k]) { cur.synced = true; cur.listId = d["e" + k].id; }
      });
      save();
      done += chunk.length;
      if (i + BATCH < list.length) await sleep(2500);
    }
    if (list.length > BATCH) status("");
    return done;
  }

  const MEDIA = `id idMal title { english romaji } coverImage { medium large } episodes duration format season seasonYear status
    genres studios(isMain: true) { nodes { name } } nextAiringEpisode { episode airingAt } siteUrl externalLinks { site type url }`;

  function mediaInfo(m) {
    return {
      title: (m.title && (m.title.english || m.title.romaji)) || "Untitled",
      romaji: m.title && m.title.romaji,
      cover: m.coverImage && (m.coverImage.medium || m.coverImage.large),
      episodes: m.episodes || null,
      duration: m.duration || null,
      format: m.format || null,
      season: m.season || null,
      seasonYear: m.seasonYear || null,
      airStatus: m.status || null,
      aired: m.status === "FINISHED" ? (m.episodes || null) : (m.nextAiringEpisode ? m.nextAiringEpisode.episode - 1 : null),
      nextAiring: m.nextAiringEpisode ? m.nextAiringEpisode.airingAt * 1000 : null,
      genres: m.genres || [],
      studio: m.studios && m.studios.nodes && m.studios.nodes[0] ? m.studios.nodes[0].name : null,
      url: m.siteUrl || `https://anilist.co/anime/${m.id}`,
      malId: m.idMal || null,
      // Streaming links AniList lists: [{ site, url }].
      streams: (m.externalLinks || []).filter(l => l.type === "STREAMING" && l.site)
        .filter((l, i, a) => a.findIndex(x => x.site === l.site) === i).map(l => ({ site: l.site, url: l.url })),
    };
  }

  /* ---------- English dubs ----------
   * Three sources, any of which counts:
   * 1. MAL-Dubs (github.com/MAL-Dubs/MAL-Dubs, AGPL-3.0), a community list of every anime with an English dub by
   *    MyAnimeList ID. Fetched as-is and cached in this browser for a day. It can lag behind new dubs by a while.
   * 2. The anime schedule's own data (from AnimeSchedule.net): shows this season and next with a dub announced.
   * 3. dubs-extra.json next to this file: dubs checked by hand that the other two miss (add MAL IDs there). */
  const DUB_URL = "https://raw.githubusercontent.com/MAL-Dubs/MAL-Dubs/main/data/dubInfo.json", DUB_KEY = "tracker:dubs";
  const DUB_EXTRA_URL = "/anime-tracker/dubs-extra.json";
  let dubSets = null, dubLoading = null;
  function setDubs(d) { dubSets = { dubbed: new Set(d.dubbed || []), incomplete: new Set(d.incomplete || []), extra: new Set(d.extra || []), extraPartial: new Set(d.extraPartial || []) }; }
  { const c = store.get(DUB_KEY, null); if (c && c.dubbed) setDubs(c); }
  async function loadDubs() {
    const c = store.get(DUB_KEY, null);
    if (c && c.dubbed && c.v === 2 && Date.now() - c.at < 24 * 3600e3) return true;
    if (dubLoading) return dubLoading;
    dubLoading = (async () => {
      const out = { v: 2, at: Date.now(), dubbed: c ? c.dubbed : [], incomplete: c ? c.incomplete || [] : [], extra: [], extraPartial: [] };
      let ok = !!(c && c.dubbed);
      try {
        const d = await (await fetch(DUB_URL, { cache: "no-cache" })).json();
        if (Array.isArray(d.dubbed)) { out.dubbed = d.dubbed; out.incomplete = d.incomplete || []; ok = true; }
      } catch (e) { /* keep the copy we have */ }
      try {
        const x = await (await fetch(DUB_EXTRA_URL, { cache: "no-cache" })).json();
        out.extra.push(...(x.dubbed || [])); out.extraPartial.push(...(x.incomplete || []));
      } catch (e) { /* optional file */ }
      try {
        // The schedule marks a dub once it's announced, sometimes days or weeks before MAL-Dubs has it.
        for (const se of await loadSeasons()) for (const sh of se.shows) if (sh.dub && sh.malId) out.extraPartial.push(Number(sh.malId));
        ok = true;
      } catch (e) { /* schedule not built */ }
      if (!ok) return !!dubSets;
      store.set(DUB_KEY, out); setDubs(out); listeners.forEach(fn => fn());
      return true;
    })().finally(() => { dubLoading = null; });
    return dubLoading;
  }
  // "dub" (English dub), "partial" (dub announced or still coming out), "none", or null when unknown (no MAL ID or lists not loaded).
  function dubStatus(malId) {
    if (!dubSets || !malId) return null;
    malId = Number(malId);
    if (dubSets.dubbed.has(malId) || dubSets.extra.has(malId)) return dubSets.incomplete.has(malId) ? "partial" : "dub";
    if (dubSets.incomplete.has(malId) || dubSets.extraPartial.has(malId)) return "partial";
    return "none";
  }
  async function search(q) {
    const d = await gql(`query ($q: String) { Page(perPage: 20) { media(search: $q, type: ANIME, sort: SEARCH_MATCH, isAdult: false) { ${MEDIA} } } }`, { q });
    return d.Page.media.map(m => ({ id: m.id, ...mediaInfo(m) }));
  }
  // Refresh cover, episode counts and airing info for the given shows (public data, no login needed).
  async function refreshMedia(ids) {
    ids = [...new Set(ids.map(Number))].filter(id => id > 0);
    for (let i = 0; i < ids.length; i += 50) {
      const d = await gql(`query ($ids: [Int]) { Page(perPage: 50) { media(id_in: $ids, type: ANIME) { ${MEDIA} } } }`, { ids: ids.slice(i, i + 50) });
      d.Page.media.forEach(m => { const e = data.entries[m.id]; if (e) Object.assign(e, mediaInfo(m)); });
    }
    save();
  }

  /* ---------- custom entries (shows AniList doesn't have) ----------
   * Saved in this browser only, with a negative id so they never collide with AniList ids:
   * -<MyAnimeList id> when the show is on MAL, otherwise a random negative number. */

  const isCustom = e => !!(e && (e.custom || e.id < 0));
  function customId(malId) { return malId ? -Number(malId) : -(1000000000 + Math.floor(Math.random() * 999999999)); }

  // Add a custom entry. info: { title, episodes, duration, format, seasonYear, malId, url }
  async function addCustom(info, changes) {
    const id = customId(info.malId);
    return set(id, Object.assign({ status: "PLANNING" }, changes || {}), Object.assign({
      custom: true, title: info.title || "Untitled", episodes: info.episodes || null, duration: info.duration || null,
      format: info.format || null, seasonYear: info.seasonYear || null, season: info.season || null, malId: info.malId || null,
      url: info.url || (info.malId ? `https://myanimelist.net/anime/${info.malId}` : null), genres: [], aired: info.aired ?? null,
    }, info.extra || {}));
  }

  // Change a custom entry's details. A new MyAnimeList ID moves it to that ID (custom IDs are -malId)
  // so it can switch to AniList later. Throws if another custom entry already uses that MAL ID.
  async function editCustom(id, info, changes) {
    id = Number(id);
    const old = data.entries[id]; if (!old || !isCustom(old)) throw new Error("That custom entry isn't in your list anymore.");
    const malId = info.malId || null;
    let newId = id;
    if (malId && malId !== old.malId) {
      newId = -Number(malId);
      if (data.entries[newId]) throw new Error("Another custom entry already uses that MyAnimeList ID.");
      data.entries[newId] = Object.assign({}, old, { id: newId });
      delete data.entries[id];
    }
    const wasMalUrl = !old.url || /myanimelist\.net\/anime\//.test(old.url);
    const media = { title: info.title || old.title, episodes: info.episodes || null, duration: info.duration || null, format: info.format || null,
      seasonYear: info.seasonYear || null, malId, url: wasMalUrl ? (malId ? `https://myanimelist.net/anime/${malId}` : null) : old.url };
    const ch = Object.assign({}, changes || {});
    if (ch.status === old.status) delete ch.status;
    // A lower episode count can't leave progress past the end.
    if (media.episodes && (old.progress || 0) > media.episodes && ch.status == null) ch.progress = media.episodes;
    return set(newId, ch, media);
  }

  // Custom entries that AniList has since added (matched by MAL id) become normal AniList entries,
  // keeping status, progress, score and rewatches. Returns how many were converted.
  async function linkCustom() {
    const list = entries().filter(e => isCustom(e) && e.malId);
    let linked = 0;
    for (let i = 0; i < list.length; i += 50) {
      const chunk = list.slice(i, i + 50);
      const d = await gql(`query ($ids: [Int]) { Page(perPage: 50) { media(idMal_in: $ids, type: ANIME) { ${MEDIA} } } }`, { ids: chunk.map(c => c.malId) });
      for (const m of d.Page.media) {
        const c = chunk.find(x => Number(x.malId) === m.idMal);
        if (!c || data.entries[m.id]) { if (c) { delete data.entries[c.id]; linked++; } continue; }
        data.entries[m.id] = Object.assign({ id: m.id }, mediaInfo(m), {
          status: c.status, progress: c.progress, score: c.score, repeat: c.repeat, updatedAt: Date.now(), synced: false });
        delete data.entries[c.id];
        linked++;
      }
    }
    if (linked) { save(); if (auth()) await sync().catch(err => notifyError(err)); }
    return linked;
  }

  /* ---------- list changes ---------- */

  function entry(id) { return data.entries[id] || null; }
  function entries() { return Object.values(data.entries); }

  // Add or change a show. media: info from search or the schedule (title, cover, episodes...).
  async function set(id, changes, media) {
    id = Number(id);
    const now = Date.now();
    const old = data.entries[id];
    const e = Object.assign({ id, status: "PLANNING", progress: 0, score: 0, repeat: 0 }, old || {}, media || {}, changes, { updatedAt: now, synced: false });
    if (id < 0) { e.custom = true; e.synced = true; }  // custom entries live in this browser only
    e.progress = Math.max(0, e.progress || 0);
    // Status follows progress unless the change sets a status itself:
    // marking an episode starts a Watchlist show, and the last episode finishes it.
    // Starting a rewatch begins a fresh watch-through at episode 0.
    if (changes.status === "REPEATING" && (!old || old.status !== "REPEATING") && changes.progress == null) e.progress = 0;
    if (changes.progress != null && changes.status == null) {
      if (e.episodes && e.progress >= e.episodes) {
        // Finishing a rewatch adds one to the rewatch count.
        if (e.status === "REPEATING") e.repeat = (e.repeat || 0) + 1;
        e.progress = e.episodes; e.status = "COMPLETED";
      }
      else if (e.progress > 0 && e.status === "PLANNING") e.status = "CURRENT";
      else if (e.status === "COMPLETED" && e.episodes && e.progress < e.episodes) e.status = "CURRENT";
    }
    if (changes.status === "COMPLETED" && e.episodes) e.progress = e.episodes;
    // The 3-episode check-in: reaching episode 3 of a show you're watching asks once whether to keep going
    // (Keep watching, Pause, Second chance or Drop, plus a rating). Going back below 3 before answering resets it.
    const was = old ? old.progress || 0 : 0;
    if (changes.checkin == null) {
      if (was < CHECKIN_AT && e.progress >= CHECKIN_AT && ["CURRENT", "REPEATING"].includes(e.status) && !e.checkin) e.checkin = "due";
      else if (e.checkin === "due" && (e.progress < CHECKIN_AT || !["CURRENT", "REPEATING"].includes(e.status))) delete e.checkin;
    }
    data.entries[id] = e;
    delete data.deleted[id];
    save();
    // A check-in answer that only says "keep watching" changes nothing AniList keeps, so nothing to upload.
    if (Object.keys(changes).every(k => k === "checkin")) { e.synced = old ? old.synced : e.synced; save(); return e; }
    if (auth() && !isCustom(e)) await pushEntry(e).catch(err => { notifyError(err); });
    return e;
  }
  const checkinDue = e => !!(e && e.checkin === "due");
  // Answer a check-in: changes may set a status and/or a score; either way it won't ask again for this show.
  function answerCheckin(id, changes) { return set(id, Object.assign({}, changes || {}, { checkin: "done" })); }

  // The check-in card, the same on the Tracker and in binges. Pages call checkinHtml(entry) to draw it and
  // checkinClick(event) from a click listener; it returns { id, status, score } once answered.
  const CI_ESC = t => String(t ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  function checkinCss() {
    if (document.getElementById("ci-css")) return;
    const st = document.createElement("style"); st.id = "ci-css";
    st.textContent = `.ci{margin-top:8px;border:1px solid var(--accent);background:var(--accent-soft);border-radius:12px;padding:10px 12px;font-size:14px;color:var(--ink)}
.ci .ci-q{margin-bottom:8px}.ci .ci-q span{color:var(--muted)}
.ci .ci-b{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.ci button{border:1px solid var(--line);background:var(--surface);color:var(--ink);border-radius:999px;padding:6px 12px;font:600 13px inherit;font-family:inherit;cursor:pointer}
.ci button[data-ci="CURRENT"]{border-color:var(--accent);background:var(--accent);color:#fff}
.ci button:hover{border-color:var(--accent)}
.ci select{border:1px solid var(--line);background:var(--surface);color:var(--ink);border-radius:999px;padding:5px 10px;font:500 13px inherit;font-family:inherit}`;
    document.head.appendChild(st);
  }
  function checkinHtml(e) {
    if (!checkinDue(e)) return "";
    checkinCss();
    return `<div class="ci" data-ci-id="${e.id}" role="group" aria-label="Check-in for ${CI_ESC(e.title)}">
      <div class="ci-q"><b>${CHECKIN_AT} episodes in: ${CI_ESC(e.title)}</b> <span>How's it going?</span></div>
      <div class="ci-b"><select data-ci-score aria-label="Rate it (optional)">${scoreOptions(e.score, "Rate it (optional)")}</select>
        <button type="button" data-ci="CURRENT">Keep watching</button><button type="button" data-ci="PAUSED">Pause</button><button type="button" data-ci="RETRY">Second chance</button><button type="button" data-ci="DROPPED">Drop</button></div></div>`;
  }
  async function checkinClick(ev) {
    const b = ev.target.closest && ev.target.closest("[data-ci]"); if (!b) return null;
    const card = b.closest("[data-ci-id]"), id = Number(card.dataset.ciId);
    const score = Number((card.querySelector("[data-ci-score]") || {}).value || 0), changes = {};
    if (b.dataset.ci !== "CURRENT") changes.status = b.dataset.ci;
    if (score > 0) changes.score = score;
    await answerCheckin(id, changes);
    return { id, status: b.dataset.ci, score };
  }

  async function remove(id) {
    id = Number(id);
    const e = data.entries[id];
    if (!e) return;
    delete data.entries[id];
    if (isCustom(e)) { save(); return; }
    data.deleted[id] = { at: Date.now(), listId: e.listId || null };
    save();
    if (auth()) await pushDelete(id).catch(err => notifyError(err));
  }

  async function pushEntry(e) {
    const d = await gql(`mutation ($mediaId: Int, $status: MediaListStatus, $progress: Int, $scoreRaw: Int, $repeat: Int) {
      SaveMediaListEntry(mediaId: $mediaId, status: $status, progress: $progress, scoreRaw: $scoreRaw, repeat: $repeat) { id updatedAt } }`,
      { mediaId: e.id, status: syncStatus(e.status), progress: e.progress || 0, scoreRaw: Math.round((e.score || 0) * 10), repeat: e.repeat || 0 }, true);
    const cur = data.entries[e.id];
    if (cur && cur.updatedAt === e.updatedAt) { cur.synced = true; cur.listId = d.SaveMediaListEntry.id; save(); }
  }

  async function pushDelete(id) {
    const del = data.deleted[id];
    if (!del) return;
    let listId = del.listId;
    if (!listId) {
      const a = auth();
      const d = await gql(`query ($u: Int, $m: Int) { MediaList(userId: $u, mediaId: $m) { id } }`, { u: a.userId, m: id }, true).catch(() => null);
      listId = d && d.MediaList && d.MediaList.id;
    }
    if (listId) await gql(`mutation ($id: Int) { DeleteMediaListEntry(id: $id) { deleted } }`, { id: listId }, true);
    delete data.deleted[id];
    save();
  }

  /* ---------- sync with AniList ---------- */

  // Pull the AniList list and merge: newer change wins; local-only shows are uploaded.
  async function sync() {
    if (!auth()) return { pulled: 0, pushed: 0 };
    if (syncing) return syncing;
    syncing = (async () => {
      const a = auth();
      const d = await gql(`query ($u: Int) { MediaListCollection(userId: $u, type: ANIME) { lists { entries {
          id mediaId status progress repeat updatedAt score(format: POINT_10_DECIMAL) media { ${MEDIA} } } } } }`, { u: a.userId }, true);
      const remote = {};
      d.MediaListCollection.lists.forEach(l => l.entries.forEach(r => { remote[r.mediaId] = r; }));
      let pulled = 0;
      const toPush = [];
      // Remote shows: take AniList's version unless this browser changed it more recently.
      for (const [mid, r] of Object.entries(remote)) {
        const local = data.entries[mid];
        const del = data.deleted[mid];
        if (del && !del.synced && del.at > r.updatedAt * 1000) { del.listId = r.id; await pushDelete(Number(mid)); continue; }
        if (local && !local.synced && local.updatedAt > r.updatedAt * 1000) { local.listId = r.id; toPush.push(local); continue; }
        data.entries[mid] = Object.assign({}, local || {}, mediaInfo(r.media), {
          // AniList's status, unless it's just how one of ours syncs (Second chance shows as Paused there).
          id: Number(mid), listId: r.id, status: local && syncStatus(local.status) === r.status ? local.status : r.status,
          progress: r.progress || 0, score: r.score || 0, repeat: r.repeat || 0,
          updatedAt: r.updatedAt * 1000, synced: true,
        });
        delete data.deleted[mid];
        pulled++;
      }
      // Shows only in this browser: upload the ones added or changed here; drop ones removed on AniList.
      for (const [mid, e] of Object.entries(data.entries)) {
        if (remote[mid] || isCustom(e)) continue;
        if (!e.synced) toPush.push(e);
        else delete data.entries[mid];  // was synced before, so it was removed on AniList
      }
      for (const mid of Object.keys(data.deleted)) if (!remote[mid]) delete data.deleted[mid];
      save();
      const pushed = toPush.length ? await pushMany(toPush) : 0;
      return { pulled, pushed };
    })();
    try { return await syncing; } finally { syncing = null; }
  }

  function pending() { return entries().filter(e => !e.synced).length + Object.keys(data.deleted).length; }

  /* ---------- import / export ---------- */

  function exportJson() {
    return JSON.stringify({ app: "anime-tracker", version: 1, exported: new Date().toISOString(), entries: entries() }, null, 1);
  }

  // Whether imported values differ from what's already saved (status, progress, score, rewatches).
  function differs(old, v) {
    return !old || old.status !== v.status || (old.progress || 0) !== (v.progress || 0)
      || Math.round((old.score || 0) * 10) !== Math.round((v.score || 0) * 10) || (old.repeat || 0) !== (v.repeat || 0);
  }

  // Our own backup file. Returns the number of shows imported.
  function importJson(text) {
    const j = JSON.parse(text);
    if (!j || !Array.isArray(j.entries)) throw new Error("That file isn't an Anime Tracker backup.");
    let n = 0;
    j.entries.forEach(e => {
      if (!e || !e.id) return;
      n++;
      const old = data.entries[e.id];
      if (!differs(old, e)) return;  // already the same here: nothing to upload
      data.entries[e.id] = Object.assign({}, old || {}, e, { synced: e.id < 0, updatedAt: Date.now() });
    });
    save();
    return n;
  }

  // MyAnimeList XML export (Profile > Export > Anime List). Matches shows to AniList by MAL ID.
  async function importMalXml(text, onProgress) {
    const doc = new DOMParser().parseFromString(text, "text/xml");
    const rows = [...doc.querySelectorAll("anime")];
    if (!rows.length) throw new Error("No anime found in that file. Use the XML from MyAnimeList's Export page.");
    const map = { "Watching": "CURRENT", "Completed": "COMPLETED", "On-Hold": "PAUSED", "Dropped": "DROPPED", "Plan to Watch": "PLANNING" };
    const items = rows.map(r => {
      const t = s => (r.querySelector(s) || {}).textContent || "";
      return { mal: Number(t("series_animedb_id")), status: map[t("my_status")] || "PLANNING",
               progress: Number(t("my_watched_episodes")) || 0, score: Number(t("my_score")) || 0,
               repeat: Number(t("my_times_watched")) || 0, title: t("series_title"),
               rewatching: t("my_rewatching") === "1", rewatchEp: Number(t("my_rewatching_ep")) || 0,
               episodes: Number(t("series_episodes")) || null,
               type: ({ TV: "TV", Movie: "MOVIE", OVA: "OVA", ONA: "ONA", Special: "SPECIAL", "TV Special": "SPECIAL", Music: "MUSIC" })[t("series_type")] || null };
    }).filter(i => i.mal).map(i => i.rewatching ? Object.assign(i, { status: "REPEATING", progress: i.rewatchEp }) : i);
    let done = 0, matched = 0;
    const unmatched = [], seen = {}, merged = [];
    let changed = 0;
    for (let i = 0; i < items.length; i += 50) {
      const chunk = items.slice(i, i + 50);
      const d = await gql(`query ($ids: [Int]) { Page(perPage: 50) { media(idMal_in: $ids, type: ANIME) { ${MEDIA} } } }`, { ids: chunk.map(c => c.mal) });
      const byMal = {}; d.Page.media.forEach(m => { byMal[m.idMal] = m; });
      chunk.forEach(c => {
        const m = byMal[c.mal];
        if (!m) {
          unmatched.push({ title: c.title, mal: c.mal, status: c.status });
          // Not on AniList: keep it as a custom entry so nothing from MAL is left out.
          const id = customId(c.mal);
          data.entries[id] = Object.assign({}, data.entries[id] || {}, {
            id, custom: true, title: c.title, malId: c.mal, url: `https://myanimelist.net/anime/${c.mal}`,
            episodes: c.episodes || null, format: c.type || null, genres: [],
            status: c.status, progress: c.progress, score: c.score, repeat: c.repeat, updatedAt: Date.now(), synced: true });
          return;
        }
        delete data.entries[customId(c.mal)];  // replaces a custom entry from an earlier import
        if (seen[m.id]) merged.push({ title: c.title, into: seen[m.id] });
        seen[m.id] = (m.title && (m.title.english || m.title.romaji)) || c.title;
        {
          const old = data.entries[m.id];
          if (differs(old, c)) {
            data.entries[m.id] = Object.assign({}, old || {}, { id: m.id }, mediaInfo(m), { status: c.status, progress: c.progress, score: c.score, repeat: c.repeat, updatedAt: Date.now(), synced: false });
            changed++;
          } else Object.assign(old, mediaInfo(m));  // same values: just refresh show info, nothing to upload
          matched++;
        }
      });
      done += chunk.length;
      if (onProgress) onProgress(done, items.length);
    }
    save();
    return { total: items.length, matched, added: Object.keys(seen).length, unmatched, merged, changed };
  }

  /* ---------- schedule data and next-episode countdowns ----------
   * The anime schedule (/anime-schedule/) publishes each season's US release times in CST.
   * Both sites read it to show when each show's next episode comes out. */

  const CST = -6 * 3600e3;  // the schedule uses CST (UTC-6) all year
  let schedCache = null;
  async function loadSchedule() {
    if (schedCache && Date.now() - schedCache.at < 10 * 60e3) return schedCache.data;
    const idx = await (await fetch("/anime-schedule/data/index.json", { cache: "no-cache" })).json();
    if (!idx.current) return null;
    const season = await (await fetch(`/anime-schedule/data/seasons/${idx.current.key}.json`, { cache: "no-cache" })).json();
    schedCache = { at: Date.now(), data: season };
    return season;
  }
  // The schedule's current and next seasons, for following shows from the tracker: [{ key, label, slot, shows }].
  let seasonsCache = null;
  async function loadSeasons() {
    if (seasonsCache && Date.now() - seasonsCache.at < 10 * 60e3) return seasonsCache.data;
    const idx = await (await fetch("/anime-schedule/data/index.json", { cache: "no-cache" })).json();
    const out = [];
    for (const slot of ["current", "next", "later"]) {
      if (!idx[slot]) continue;
      try {
        const d = await (await fetch(`/anime-schedule/data/seasons/${idx[slot].key}.json`, { cache: "no-cache" })).json();
        out.push({ key: idx[slot].key, label: idx[slot].label, slot, shows: d.shows || [] });
      } catch (e) { /* that season isn't built yet */ }
    }
    seasonsCache = { at: Date.now(), data: out };
    return out;
  }
  // The schedule's per-season Follow lists (same keys and IDs the schedule page uses).
  const scheduleId = s => s.id > 0 ? "al" + s.id : s.malId ? "mal" + s.malId : "t:" + s.title;
  function followList(key) {
    let list = store.get("watchlist:" + key, null);
    if (list == null && key === "2027-winter") list = store.get("watchlist", []);  // the schedule's old single list
    return list || [];
  }
  function isFollowing(key, id) { return followList(key).includes(id); }
  function setFollowing(key, id, on) {
    const list = followList(key).filter(x => x !== id);
    if (on) list.push(id);
    store.set("watchlist:" + key, list);
    listeners.forEach(fn => fn());
  }
  // "YYYY-MM-DDTHH:MM" or "YYYY-MM-DD" in CST -> milliseconds
  function cstMs(text) {
    const [d, t] = text.split("T"), [y, mo, da] = d.split("-").map(Number), [h, mi] = (t || "00:00").split(":").map(Number);
    return Date.UTC(y, mo - 1, da, h, mi) - CST;
  }
  // When a schedule show's next US episode comes out: { at (ms), ep (number or null), est, out }.
  // "out" means it came out within the last hour. Null when nothing more is coming.
  function nextRelease(s, now = Date.now()) {
    if (!s) return null;
    for (const u of s.upcoming || []) {
      const at = cstMs(u.at);
      if (at > now - 3600e3) return { at, ep: u.ep || null, est: false, out: at <= now };
    }
    if (s.status === "FINISHED" || s.status === "CANCELLED" || !s.time || s.weekday == null) return null;
    // No timetable entry: use the weekly slot, starting no earlier than the premiere or the end of a break.
    let start = now;
    if (s.premiere) start = Math.max(start, cstMs(s.premiere));
    if (s.delay && s.delay.until) start = Math.max(start, cstMs(s.delay.until));
    const [h, mi] = s.time.split(":").map(Number);
    const local = new Date(start + CST);  // CST wall clock, read with UTC getters
    let at = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), h, mi) - CST;
    const dow = (new Date(at + CST).getUTCDay() + 6) % 7;  // 0 = Monday
    at += ((s.weekday - dow + 7) % 7) * 86400e3;
    if (at < start) at += 7 * 86400e3;
    const premiereAhead = s.premiere && cstMs(s.premiere) > now;
    let ep = premiereAhead ? 1 : (s.aired != null ? s.aired + 1 : null);
    if (ep && s.episodes && ep > s.episodes) return null;
    return { at, ep, est: true, out: false };
  }
  function countdown(at, now = Date.now()) {
    const d = at - now;
    if (d <= 0) return "Out now";
    const m = Math.floor(d / 60e3), h = Math.floor(m / 60), days = Math.floor(h / 24);
    if (m < 60) return `in ${m}m`;
    if (h < 24) return `in ${h}h ${m % 60}m`;
    return `in ${days}d ${h % 24}h`;
  }
  // "Sat 9:00 AM" in CST, with the date added when it's a week or more away.
  function whenText(at, now = Date.now()) {
    const d = new Date(at + CST);
    const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"], mons = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    let h = d.getUTCHours(); const ap = h < 12 ? "AM" : "PM"; h = h % 12 || 12;
    const t = `${h}:${String(d.getUTCMinutes()).padStart(2, "0")} ${ap}`;
    return `${days[d.getUTCDay()]}${at - now >= 7 * 86400e3 ? `, ${mons[d.getUTCMonth()]} ${d.getUTCDate()}` : ""} ${t}`;
  }

  /* ---------- MyAnimeList scores ----------
   * The anime schedule's daily update saves every show's MAL score to data/mal-scores.json ({ malId: score }).
   * Loaded once a day and kept in memory. */
  let malScores = null, malLoading = null;
  async function loadMalScores() {
    if (malScores) return true;
    if (malLoading) return malLoading;
    malLoading = (async () => {
      try {
        const r = await fetch("/anime-schedule/data/mal-scores.json", { cache: "no-cache" });
        if (!r.ok) return false;
        malScores = await r.json(); listeners.forEach(fn => fn());
        return true;
      } catch (e) { return false; } finally { malLoading = null; }
    })();
    return malLoading;
  }
  function malScore(malId) { return malScores && malId ? malScores[String(malId)] || null : null; }

  /* ---------- recommendations ----------
   * AniList users' recommendations for the shows you scored highest, merged and ranked.
   * A show recommended from several of your favorites, and by more people, ranks higher. Cached for a day. */
  const REC_KEY = "tracker:recs", REC_HIDE = "tracker:recs:hidden";
  let recBusy = null;
  async function findRecs(force) {
    if (recBusy) return recBusy;
    recBusy = (async () => {
      const cached = store.get(REC_KEY, null);
      if (!force && cached && cached.items && Date.now() - cached.at < 24 * 3600e3) return filterRecs(cached.items);
      // Your favorites: shows scored 8+, or your top 40 scored shows if fewer qualify.
      const scored = entries().filter(e => e.id > 0 && e.score > 0).sort((a, b) => b.score - a.score);
      let seeds = scored.filter(e => e.score >= 8);
      if (seeds.length < 10) seeds = scored.slice(0, 40);
      seeds = seeds.slice(0, 60);
      const found = {};
      for (let i = 0; i < seeds.length; i += 10) {
        const chunk = seeds.slice(i, i + 10);
        const d = await gql(`query ($ids: [Int]) { Page(perPage: 10) { media(id_in: $ids, type: ANIME) { id
          recommendations(sort: RATING_DESC, perPage: 8) { nodes { rating mediaRecommendation { id idMal type title { english romaji }
          coverImage { medium } format episodes duration season seasonYear status siteUrl genres externalLinks { site type url } } } } } } }`, { ids: chunk.map(e => e.id) });
        d.Page.media.forEach(m => {
          const seed = data.entries[m.id]; if (!seed) return;
          ((m.recommendations || {}).nodes || []).forEach(n => {
            const r = n.mediaRecommendation;
            if (!r || r.type !== "ANIME" || !(n.rating > 0)) return;
            const x = found[r.id] || (found[r.id] = { id: r.id, ...mediaInfo(r), weight: 0, from: [] });
            // Higher-scored favorites and more AniList votes count for more; votes have diminishing returns.
            x.weight += (seed.score - 5) * Math.sqrt(n.rating);
            x.from.push({ id: seed.id, title: seed.title, score: seed.score });
          });
        });
        if (i + 10 < seeds.length) await sleep(1500);
      }
      const items = Object.values(found).map(x => ({ ...x, from: x.from.sort((a, b) => b.score - a.score) })).sort((a, b) => b.weight - a.weight).slice(0, 150);
      store.set(REC_KEY, { at: Date.now(), items });
      return filterRecs(items);
    })();
    try { return await recBusy; } finally { recBusy = null; }
  }
  function recsHidden() { return store.get(REC_HIDE, []); }
  function filterRecs(items) { return items.filter(x => !data.entries[x.id] && !(x.malId && data.entries[-x.malId])); }
  function hideRec(id, on) { const h = recsHidden().filter(x => x !== id); if (on) h.push(id); store.set(REC_HIDE, h); listeners.forEach(fn => fn()); }

  /* ---------- filler ----------
   * MyAnimeList marks filler and recap episodes; Jikan (api.jikan.moe, a free public MAL API) serves them.
   * Fetched only when you ask for a show, a page of 100 episodes at a time, and cached on this device:
   * a week for finished shows, a day for ones still airing. */
  const FILL_KEY = "tracker:filler:";
  // The schedule's filler job prebuilds data/filler.json ({ malId: { f: "345-361,...", r: recaps, n: episodes } }),
  // so most shows never need a live Jikan request. Loaded once per visit.
  let fillerFile = null, fillerFileLoading = null;
  const unranges = t => (t || "").split(",").filter(Boolean).flatMap(p => { const [a, b] = p.split("-").map(Number); return Array.from({ length: (b || a) - a + 1 }, (_, i) => a + i); });
  async function loadFillerFile() {
    if (fillerFile) return true;
    if (fillerFileLoading) return fillerFileLoading;
    fillerFileLoading = (async () => {
      try {
        const r = await fetch("/anime-schedule/data/filler.json", { cache: "no-cache" });
        if (!r.ok) return false;
        fillerFile = await r.json(); listeners.forEach(fn => fn());
        return true;
      } catch (e) { return false; } finally { fillerFileLoading = null; }
    })();
    return fillerFileLoading;
  }
  const fileCache = new Map();
  function cachedFiller(malId) {
    if (!malId) return null;
    const x = fillerFile && fillerFile[String(malId)];
    if (x) {
      if (!fileCache.has(malId)) fileCache.set(malId, { total: x.n, done: !!x.done, filler: unranges(x.f), recap: unranges(x.r), from: "file" });
      return fileCache.get(malId);
    }
    const c = store.get(FILL_KEY + malId, null);
    return c && Date.now() - c.at < (c.done ? 7 : 1) * 24 * 3600e3 ? c : null;
  }
  // onProgress(page, lastPage) reports how far along it is. Each request gives up after 20 seconds and is
  // retried up to 3 times (Jikan is slow when it has to fetch a page from MyAnimeList itself).
  async function fillerFor(malId, finished, onProgress) {
    const c = cachedFiller(malId); if (c) return c;
    const filler = [], recap = [];
    let page = 1, total = 0, last = null;
    for (;;) {
      let d = null, why = "";
      for (let tries = 0; tries < 4 && !d; tries++) {
        if (tries) await sleep(2000 * tries);
        const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 20000);
        try {
          const r = await fetch(`https://api.jikan.moe/v4/anime/${malId}/episodes?page=${page}`, { signal: ctl.signal });
          if (r.ok) d = await r.json();
          else if (r.status === 404) throw new Error("MyAnimeList has no episode list for this show.");
          else why = r.status === 429 ? "busy" : "error " + r.status;
        } catch (e) {
          if (e.message && e.message.startsWith("MyAnimeList")) throw e;
          why = e.name === "AbortError" ? "timed out" : "unreachable";
        } finally { clearTimeout(timer); }
      }
      if (!d) throw new Error(`The filler guide couldn't load (Jikan ${why} on page ${page}${last ? ` of ${last}` : ""}). Try again in a few minutes.`);
      last = (d.pagination && d.pagination.last_visible_page) || last;
      for (const ep of d.data || []) { total = Math.max(total, ep.mal_id); if (ep.filler) filler.push(ep.mal_id); if (ep.recap) recap.push(ep.mal_id); }
      if (onProgress) onProgress(page, last);
      if (!(d.pagination && d.pagination.has_next_page)) break;
      page++; await sleep(450);  // Jikan allows about 3 requests a second
    }
    const out = { at: Date.now(), done: !!finished, total, filler, recap };
    store.set(FILL_KEY + malId, out);
    return out;
  }

  /* ---------- related anime ----------
   * Sequels, spin-offs and side stories of every show in your lists that aren't in your lists yet.
   * Checked in batches of 25 and cached for a day; shows added since the last check are looked up on their own. */
  const REL_KEY = "tracker:related", SEQ_DISMISS = "tracker:sequels:dismissed";
  const REL_TYPES = ["SEQUEL", "SPIN_OFF", "SIDE_STORY"];
  async function fetchRelations(ids, found) {
    for (let i = 0; i < ids.length; i += 25) {
      const d = await gql(`query ($ids: [Int]) { Page(perPage: 25) { media(id_in: $ids, type: ANIME) { id title { english romaji }
        relations { edges { relationType(version: 2) node { id idMal type format status episodes duration season seasonYear startDate { year month day }
        title { english romaji } coverImage { medium } siteUrl } } } } } }`, { ids: ids.slice(i, i + 25) });
      d.Page.media.forEach(m => (m.relations.edges || []).forEach(ed => {
        const n = ed.node;
        if (!REL_TYPES.includes(ed.relationType) || n.type !== "ANIME") return;
        const x = found[n.id] || (found[n.id] = { id: n.id, malId: n.idMal || null, title: (n.title.english || n.title.romaji), cover: n.coverImage && n.coverImage.medium, url: n.siteUrl,
          format: n.format, status: n.status, episodes: n.episodes, duration: n.duration, season: n.season, seasonYear: n.seasonYear,
          start: n.startDate && n.startDate.year ? [n.startDate.year, n.startDate.month, n.startDate.day] : null, links: [] });
        if (!x.links.some(l => l.id === m.id)) x.links.push({ id: m.id, title: (m.title.english || m.title.romaji), rel: ed.relationType });
      }));
      if (i + 25 < ids.length) await sleep(1500);
    }
  }
  let relBusy = null;
  async function findRelated(force) {
    if (relBusy) return relBusy;
    relBusy = (async () => {
      const ids = entries().filter(e => e.id > 0).map(e => e.id);
      const cached = store.get(REL_KEY, null);
      const fresh = cached && cached.items && Date.now() - cached.at < 24 * 3600e3;
      let found, checked, at;
      if (!force && fresh) {
        found = Object.fromEntries(cached.items.map(x => [x.id, x])); checked = new Set(cached.checked || []); at = cached.at;
        const missing = ids.filter(id => !checked.has(id));
        if (missing.length) { await fetchRelations(missing, found); missing.forEach(id => checked.add(id)); }
        else return filterRel(cached.items);
      } else {
        found = {}; checked = new Set(ids); at = Date.now();
        await fetchRelations(ids, found);
      }
      const items = Object.values(found);
      store.set(REL_KEY, { at, checked: [...checked], items });
      return filterRel(items);
    })();
    try { return await relBusy; } finally { relBusy = null; }
  }
  // Drop shows already in your lists (including as a custom entry) and links from shows you've since removed.
  function filterRel(items) {
    return items.map(x => ({ ...x, links: x.links.filter(l => data.entries[l.id]) }))
      .filter(x => x.links.length && !data.entries[x.id] && !(x.malId && data.entries[-x.malId]));
  }
  // The strongest relation wins for labels: a sequel to one show and a side story of another counts as a sequel.
  function relOf(x) { return REL_TYPES.find(t => x.links.some(l => l.rel === t)); }
  // New seasons panel: airing or announced sequels to shows you've started or finished.
  async function findSequels(force) {
    const dis = dismissed();
    return (await findRelated(force)).filter(x => !dis.includes(x.id) && ["RELEASING", "NOT_YET_RELEASED"].includes(x.status) &&
      x.links.some(l => l.rel === "SEQUEL" && ["COMPLETED", "CURRENT", "REPEATING", "PAUSED", "RETRY"].includes((data.entries[l.id] || {}).status)))
      .map(x => ({ ...x, after: x.links.find(l => l.rel === "SEQUEL").title }));
  }
  function dismissed() { return store.get(SEQ_DISMISS, []); }
  function dismissSequel(id) { const dis = dismissed(); if (!dis.includes(id)) dis.push(id); store.set(SEQ_DISMISS, dis); listeners.forEach(fn => fn()); }
  function undismiss(id) { store.set(SEQ_DISMISS, dismissed().filter(x => x !== id)); listeners.forEach(fn => fn()); }

  /* ---------- helpers ---------- */

  const errorListeners = new Set();
  function notifyError(err) { errorListeners.forEach(fn => fn(err)); }

  // Episodes out but not marked watched yet.
  function behind(e) { return e && e.aired != null ? Math.max(0, e.aired - (e.progress || 0)) : 0; }

  // What each score 1-10 means to you: your own words, saved to your account ("tracker:scoreLabels", synced with
  // your Blake's Sites account) and shown wherever you pick a score. Starts with MyAnimeList's wording.
  const SCORE_KEY = "tracker:scoreLabels";
  const SCORE_DEFAULTS = { 10: "Masterpiece", 9: "Great", 8: "Very good", 7: "Good", 6: "Fine", 5: "Average", 4: "Bad", 3: "Very bad", 2: "Horrible", 1: "Appalling" };
  function scoreLabels() {
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem(SCORE_KEY) || "{}") || {}; } catch (e) {}
    const out = {};
    for (let n = 1; n <= 10; n++) out[n] = typeof saved[n] === "string" ? saved[n] : SCORE_DEFAULTS[n];
    return out;
  }
  function setScoreLabels(labels) {
    const out = {};
    for (let n = 1; n <= 10; n++) out[n] = String((labels || {})[n] ?? SCORE_DEFAULTS[n]).trim().slice(0, 40);
    try { localStorage.setItem(SCORE_KEY, JSON.stringify(out)); } catch (e) {}
    return out;
  }
  // "<option>"s for a score picker: "10 · Masterpiece" ... "1 · Appalling", with the current score selected.
  function scoreOptions(current, placeholder = "Pick a score") {
    const L = scoreLabels(), cur = Math.round(Number(current) || 0), esc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
    return `<option value="0">${esc(placeholder)}</option>` + [10, 9, 8, 7, 6, 5, 4, 3, 2, 1]
      .map(n => `<option value="${n}" ${cur === n ? "selected" : ""}>${n}${L[n] ? " · " + esc(L[n]) : ""}</option>`).join("");
  }
  const scoreLabel = n => scoreLabels()[Math.round(Number(n) || 0)] || "";

  window.Tracker = {
    SCORE_DEFAULTS, scoreLabels, setScoreLabels, scoreOptions, scoreLabel,
    STATUSES, LABELS, checkinDue, answerCheckin, checkinHtml, checkinClick, CHECKIN_AT, loadSchedule, loadSeasons, scheduleId, isFollowing, setFollowing, nextRelease, countdown, whenText, findSequels, findRelated, relOf, dismissed, dismissSequel, undismiss, isCustom, addCustom, editCustom, linkCustom, configured, loginUrl, finishLogin, logout, auth,
    entry, entries, set, remove, sync, pending, search, refreshMedia, loadDubs, dubStatus, loadMalScores, malScore, findRecs, recsHidden, hideRec, loadFillerFile, cachedFiller, fillerFor, behind,
    exportJson, importJson, importMalXml,
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    onError(fn) { errorListeners.add(fn); return () => errorListeners.delete(fn); },
    onStatus(fn) { statusListeners.add(fn); return () => statusListeners.delete(fn); },
  };
})();
