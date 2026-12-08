// ==UserScript==
// @name         Steam - Clean free licenses by date
// @namespace    local.steam.license.cleaner
// @version      2.0
// @description  Reads all pages, preview, CSV backup and batch removal of free licenses between two dates
// @match        https://store.steampowered.com/account/licenses*
// @grant        none
// ==/UserScript==

/*
 * Steam - Clean free licenses by date
 *
 * Removes free licenses (demos, free-to-keep promos, etc.) from your own Steam account
 * that were added between two dates.
 *
 * Usage:
 *   1. Install with Tampermonkey / Violentmonkey in a regular browser (not the Steam client).
 *   2. Set Steam's language to English and open https://store.steampowered.com/account/licenses/
 *   3. Click "Clean licenses", pick a date range, press Preview, review the list, then delete.
 *
 * Notes:
 *   - Removal is usually IRREVERSIBLE. A CSV backup is downloaded before every deletion run.
 *   - Only licenses that show a "Remove" link on the page can be affected (purchases are not).
 *   - Requests are throttled (1.5-3 s per removal). Use at your own risk; not affiliated with Valve.
 */

(function () {
  'use strict';

  const BASE = 'https://store.steampowered.com/account/licenses/';
  const MAX_PAGES = 80;

  // ---------- Utilities ----------
  const MONTHS = {
    jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
    jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
  };

  // Supports "7 Dec, 2026", "7 DEC 2026" and "Dec 7, 2026" (case-insensitive, comma optional)
  function parseDate(raw) {
    const t = raw.replace(/\./g, '').trim().toLowerCase();
    let m = t.match(/^(\d{1,2})\s+([a-z]+),?\s+(\d{4})/);
    let d, mon, y;
    if (m) { d = +m[1]; mon = m[2]; y = +m[3]; }
    else {
      m = t.match(/^([a-z]+)\s+(\d{1,2}),?\s+(\d{4})/);
      if (!m) return null;
      mon = m[1]; d = +m[2]; y = +m[3];
    }
    const mi = MONTHS[mon.slice(0, 3)];
    if (mi === undefined) return null;
    return new Date(y, mi, d);
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const rand = (a, b) => a + Math.random() * (b - a);
  const pad = (n) => String(n).padStart(2, '0');
  const fmt = (d) => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  const clean = (s) => s.replace(/\s+/g, ' ').trim();

  function getSessionId() {
    if (typeof g_sessionID !== 'undefined') return g_sessionID; // eslint-disable-line no-undef
    const m = document.cookie.match(/(?:^|;\s*)sessionid=([^;]+)/);
    return m ? m[1] : null;
  }

  // ---------- Reading the table ----------
  // Only free licenses have a "Remove" link (RemoveFreeLicense),
  // so purchased licenses are naturally left out.
  function parseRows(doc) {
    const out = [];
    doc.querySelectorAll('a[href*="RemoveFreeLicense"]').forEach((link) => {
      const idm = link.getAttribute('href').match(/RemoveFreeLicense\(\s*(\d+)/);
      const row = link.closest('tr');
      if (!idm || !row) return;
      const dateCell = row.querySelector('td.license_date_col') || row.querySelector('td');
      const acqCell = row.querySelector('td.license_acquisition_col');
      const nameCell = link.closest('td');
      const clone = nameCell.cloneNode(true);
      clone.querySelectorAll('a, .free_license_remove_link').forEach((e) => e.remove());
      const dateTxt = clean(dateCell.textContent);
      out.push({
        id: idm[1],
        name: clean(clone.textContent),
        dateTxt,
        date: parseDate(dateTxt),
        acquisition: acqCell ? clean(acqCell.textContent) : '',
      });
    });
    return out;
  }

  // Walks through all pages by following the "Next" link
  async function scanAll(onProgress) {
    const all = new Map();
    const seen = new Set();
    let url = BASE;
    let pages = 0;
    let rowsSeen = 0;
    let totalDeclared = null;
    while (url && pages < MAX_PAGES && !seen.has(url)) {
      seen.add(url);
      const res = await fetch(url, { credentials: 'include' });
      if (!res.ok) throw new Error('HTTP ' + res.status + ' reading page ' + (pages + 1));
      const doc = new DOMParser().parseFromString(await res.text(), 'text/html');
      parseRows(doc).forEach((r) => all.set(r.id, r));
      rowsSeen += doc.querySelectorAll('td.license_date_col').length;
      if (totalDeclared === null) {
        // Matches "Showing licenses 1-100 of 769"
        const m = clean(doc.body.textContent).match(/(\d+)\s*-\s*(\d+)\s+of\s+(\d+)/i);
        if (m) totalDeclared = +m[3];
      }
      pages++;
      onProgress(pages, rowsSeen, totalDeclared);
      const nx = doc.querySelector('a.license_paginator_next');
      const href = nx && nx.getAttribute('href');
      url = href ? new URL(href, BASE).href : null;
      if (url) await sleep(rand(600, 1200));
    }
    return {
      items: [...all.values()],
      pages,
      rowsSeen,
      totalDeclared,
      truncated: !!url && pages >= MAX_PAGES,
    };
  }

  function toCsv(items) {
    const esc = (v) => '"' + String(v).replace(/"/g, '""') + '"';
    const lines = ['packageid,name,date,acquisition'];
    items.forEach((i) => lines.push([i.id, esc(i.name), esc(i.dateTxt), esc(i.acquisition)].join(',')));
    return '\ufeff' + lines.join('\n');
  }

  function download(name, text) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  // ---------- Removal ----------
  async function removeLicense(id) {
    const sessionid = getSessionId();
    if (!sessionid) return { ok: false, fatal: true, msg: 'Session not found' };
    let res;
    try {
      res = await fetch('https://store.steampowered.com/account/removelicense', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
        body: new URLSearchParams({ sessionid, packageid: id }).toString(),
      });
    } catch (e) {
      return { ok: false, fatal: false, msg: 'Network error' };
    }
    if (res.status === 429 || res.status === 403) {
      return { ok: false, fatal: true, msg: 'HTTP ' + res.status + ' (rate limit or expired session)' };
    }
    let data;
    try { data = await res.json(); } catch (e) {
      return { ok: false, fatal: true, msg: 'Invalid response (expired session or CAPTCHA?)' };
    }
    if (data && data.success === 1) return { ok: true };
    if (data && data.success === 84) return { ok: false, fatal: true, msg: 'Steam rate limit reached (wait a few minutes)' };
    return { ok: false, fatal: false, msg: 'Steam returned success=' + (data && data.success) };
  }

  // ---------- Interface ----------
  const css = `
    #slc-panel{position:fixed;top:70px;right:16px;width:480px;max-height:88vh;overflow:auto;z-index:99999;
      background:#1b2838;color:#c6d4df;border:1px solid #3d5a73;border-radius:6px;padding:12px;font:13px Arial,sans-serif;box-shadow:0 4px 20px #000a}
    #slc-panel h3{margin:0 0 8px;color:#fff;font-size:15px}
    #slc-panel label{display:block;margin:6px 0 2px}
    #slc-panel input[type=date],#slc-panel input[type=text],#slc-panel select{width:100%;box-sizing:border-box;padding:4px;background:#0e1620;color:#fff;border:1px solid #3d5a73}
    #slc-panel button{margin:8px 6px 0 0;padding:5px 10px;border:0;border-radius:3px;cursor:pointer;background:#2a475e;color:#fff}
    #slc-panel button.danger{background:#a33}
    #slc-panel button:disabled{opacity:.4;cursor:default}
    #slc-list{margin-top:8px;max-height:260px;overflow:auto;border:1px solid #2a475e}
    #slc-list div{padding:2px 6px;border-bottom:1px solid #16202d;display:flex;gap:6px;align-items:center}
    #slc-list div.ok{color:#7c7}#slc-list div.err{color:#e88}
    #slc-status{margin-top:8px;font-weight:bold;white-space:pre-line}
    #slc-toggle{position:fixed;top:70px;right:16px;z-index:99998;background:#2a475e;color:#fff;border:0;padding:6px 10px;border-radius:4px;cursor:pointer}
  `;
  const style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);

  const toggle = document.createElement('button');
  toggle.id = 'slc-toggle';
  toggle.textContent = 'Clean licenses';
  document.body.appendChild(toggle);

  const ALL_METHODS = 'All (those with Remove)';

  const panel = document.createElement('div');
  panel.id = 'slc-panel';
  panel.style.display = 'none';
  panel.innerHTML = `
    <h3 title="Click to hide" style="cursor:pointer">Clean free licenses</h3>
    <label>From</label><input type="date" id="slc-from">
    <label>To (inclusive)</label><input type="date" id="slc-to">
    <label>Acquisition method</label>
    <select id="slc-method"><option value="">${ALL_METHODS}</option></select>
    <label>Exclude if the name contains (comma separated)</label>
    <input type="text" id="slc-excl" placeholder="e.g. Half-Life, Portal, Dota">
    <div>
      <button id="slc-scan">Preview</button>
      <button id="slc-rescan">Reload from Steam</button>
      <button id="slc-csv" disabled>Export CSV</button>
    </div>
    <div id="slc-status"></div>
    <div>
      <button id="slc-all" disabled>Select all</button>
      <button id="slc-none" disabled>Deselect all</button>
    </div>
    <div id="slc-list"></div>
    <label>To delete, type DELETE followed by the number of selected licenses</label>
    <input type="text" id="slc-confirm" placeholder="DELETE 0" disabled>
    <div>
      <button id="slc-run" class="danger" disabled>Delete selected</button>
      <button id="slc-stop" disabled>Stop</button>
    </div>
  `;
  document.body.appendChild(panel);

  const $ = (id) => panel.querySelector('#' + id);
  let cache = null;     // all free licenses read from Steam
  let current = [];     // the ones shown in the preview
  let stopFlag = false;
  let running = false;
  let scanning = false;

  const status = (t) => { $('slc-status').textContent = t; };

  toggle.onclick = () => {
    const hidden = panel.style.display === 'none';
    panel.style.display = hidden ? 'block' : 'none';
    toggle.style.display = hidden ? 'none' : 'block';
  };
  panel.querySelector('h3').onclick = toggle.onclick;

  function checkedItems() {
    return current.filter((i) => i.cb && i.cb.checked && !i.cb.disabled);
  }

  function refreshConfirm() {
    const n = checkedItems().length;
    $('slc-confirm').placeholder = 'DELETE ' + n;
    $('slc-run').disabled = running || scanning || n === 0 || $('slc-confirm').value.trim() !== 'DELETE ' + n;
  }
  $('slc-confirm').oninput = refreshConfirm;

  function fillMethods(items) {
    const sel = $('slc-method');
    const prev = sel.value;
    sel.textContent = '';
    const o0 = document.createElement('option');
    o0.value = '';
    o0.textContent = ALL_METHODS;
    sel.appendChild(o0);
    [...new Set(items.map((i) => i.acquisition).filter(Boolean))].sort().forEach((m) => {
      const o = document.createElement('option');
      o.value = m;
      o.textContent = m + ' (' + items.filter((i) => i.acquisition === m).length + ')';
      sel.appendChild(o);
    });
    // Default: only the "Free" acquisition method if present
    const pref = [...sel.options].find((o) => /^free$/i.test(o.value));
    sel.value = prev || (pref ? pref.value : '');
  }

  async function loadAll() {
    scanning = true;
    ['slc-scan', 'slc-rescan'].forEach((id) => ($(id).disabled = true));
    try {
      const r = await scanAll((p, rows, total) =>
        status('Reading page ' + p + '… (' + rows + (total ? ' of ' + total : '') + ' licenses)'));
      cache = r.items;
      fillMethods(cache);
      let warn = '';
      if (r.totalDeclared !== null && r.rowsSeen !== r.totalDeclared) {
        warn += '\n⚠ Steam reports ' + r.totalDeclared + ' licenses but ' + r.rowsSeen + ' were read. Check before deleting.';
      }
      if (r.truncated) warn += '\n⚠ Page limit reached; the list may be incomplete.';
      return { ok: true, info: r.pages + ' pages, ' + r.rowsSeen + ' licenses in total, ' + cache.length + ' free.' + warn };
    } catch (e) {
      cache = null;
      return { ok: false, info: 'Error reading licenses: ' + e.message };
    } finally {
      scanning = false;
      ['slc-scan', 'slc-rescan'].forEach((id) => ($(id).disabled = false));
    }
  }

  async function preview() {
    const fromV = $('slc-from').value, toV = $('slc-to').value;
    if (!fromV || !toV) { status('Please enter both dates.'); return; }
    let info = '';
    if (!cache) {
      const r = await loadAll();
      info = r.info;
      if (!r.ok) { status(info); return; }
    }
    const from = new Date(fromV + 'T00:00:00');
    const to = new Date(toV + 'T23:59:59');
    const method = $('slc-method').value;
    const excl = $('slc-excl').value.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

    const unparsed = cache.filter((i) => !i.date).length;
    current = cache.filter((i) => i.date && i.date >= from && i.date <= to && (!method || i.acquisition === method));

    const list = $('slc-list');
    list.textContent = '';
    current.forEach((i) => {
      const div = document.createElement('div');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = !excl.some((e) => i.name.toLowerCase().includes(e));
      cb.onchange = refreshConfirm;
      i.cb = cb;
      i.div = div;
      const label = document.createElement('span');
      label.textContent = '[' + i.dateTxt + ' → ' + fmt(i.date) + '] ' + i.name + ' (' + i.id + ')';
      div.append(cb, label);
      list.appendChild(div);
    });
    status(
      (info ? info + '\n' : '') +
      current.length + ' free licenses in the range' +
      (unparsed ? '\n⚠ ' + unparsed + ' with unreadable date (excluded). Is Steam set to English?' : '')
    );
    ['slc-csv', 'slc-all', 'slc-none', 'slc-confirm'].forEach((id) => ($(id).disabled = current.length === 0));
    $('slc-confirm').value = '';
    refreshConfirm();
  }

  $('slc-scan').onclick = preview;
  $('slc-rescan').onclick = () => { cache = null; preview(); };
  $('slc-all').onclick = () => { current.forEach((i) => { if (!i.cb.disabled) i.cb.checked = true; }); refreshConfirm(); };
  $('slc-none').onclick = () => { current.forEach((i) => { i.cb.checked = false; }); refreshConfirm(); };
  $('slc-csv').onclick = () => download('steam-licenses-backup-' + fmt(new Date()) + '.csv', toCsv(checkedItems()));
  $('slc-stop').onclick = () => { stopFlag = true; status('Stopping after the current license...'); };

  $('slc-run').onclick = async () => {
    const todo = checkedItems();
    if (!todo.length) return;

    const times = todo.map((i) => i.date.getTime());
    const first = todo.find((i) => i.date.getTime() === Math.min(...times));
    const last = todo.find((i) => i.date.getTime() === Math.max(...times));
    const msg =
      todo.length + ' licenses are about to be deleted. This is usually IRREVERSIBLE.\n\n' +
      'CHECK HOW THE DATES WERE READ:\n' +
      'Oldest: "' + first.dateTxt + '" → ' + fmt(first.date) + '\n' +
      'Newest: "' + last.dateTxt + '" → ' + fmt(last.date) + '\n\n' +
      'Range you requested: ' + $('slc-from').value + ' to ' + $('slc-to').value + '\n\n' +
      'Do the interpreted dates match what you see on Steam?';
    if (!window.confirm(msg)) return;

    // Automatic backup before deleting
    download('steam-licenses-backup-' + fmt(new Date()) + '.csv', toCsv(todo));

    running = true;
    stopFlag = false;
    ['slc-run', 'slc-scan', 'slc-rescan', 'slc-csv', 'slc-all', 'slc-none'].forEach((id) => ($(id).disabled = true));
    $('slc-stop').disabled = false;

    const deleted = new Set();
    let ok = 0, fail = 0, fatalMsg = '';
    for (let n = 0; n < todo.length; n++) {
      if (stopFlag) break;
      const it = todo[n];
      status('Deleting ' + (n + 1) + '/' + todo.length + ' · OK: ' + ok + ' · Failed: ' + fail);
      const r = await removeLicense(it.id);
      if (r.ok) {
        ok++;
        deleted.add(it.id);
        it.div.className = 'ok';
        it.cb.checked = false;
        it.cb.disabled = true;
      } else {
        fail++;
        it.div.className = 'err';
        it.div.append(' — ' + r.msg);
        if (r.fatal) { fatalMsg = r.msg; break; }
      }
      await sleep(rand(1500, 3000));
    }

    if (cache) cache = cache.filter((i) => !deleted.has(i.id));
    running = false;
    $('slc-stop').disabled = true;
    ['slc-scan', 'slc-rescan', 'slc-csv', 'slc-all', 'slc-none'].forEach((id) => ($(id).disabled = false));
    $('slc-confirm').value = '';
    refreshConfirm();
    status(
      (fatalMsg ? 'Stopped: ' + fatalMsg + '\n' : stopFlag ? 'Stopped by you.\n' : 'Finished.\n') +
      'Deleted: ' + ok + ' · Failed: ' + fail + '\nReload the page to see the updated table.'
    );
  };
})();
