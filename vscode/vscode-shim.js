// Runs before the reader inside a VS Code webview. It gives the shared reader code the small
// part of the Chrome extension API it uses, backed by the VS Code extension host.
(() => {
  'use strict';
  const vscode = acquireVsCodeApi();
  const init = window.__LACELEAF_INIT;
  const base = init.base; // webview URL of the media folder, ending in '/'

  // ---- storage: an in-memory copy, written through to the extension's globalState ----
  const store = init.storage || {};
  // An editor pane is narrower than a browser tab: start at Fit width unless the user chose a zoom.
  if (!store.settings || store.settings.defaultZoom == null) {
    store.settings = { ...(store.settings || {}), defaultZoom: 'page-width', zoomV2: true };
  }
  const changeListeners = new Set();
  const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  const pick = (keys) => {
    if (keys == null) return clone(store);
    if (typeof keys === 'string') keys = [keys];
    if (Array.isArray(keys)) {
      const out = {};
      for (const k of keys) if (k in store) out[k] = clone(store[k]);
      return out;
    }
    const out = {};
    for (const [k, def] of Object.entries(keys)) out[k] = k in store ? clone(store[k]) : def;
    return out;
  };
  const emit = (changes) => {
    for (const fn of changeListeners) { try { fn(changes, 'local'); } catch (e) { console.error(e); } }
  };
  const local = {
    get(keys, cb) { const r = pick(keys); cb?.(r); return Promise.resolve(r); },
    set(items, cb) {
      const changes = {};
      for (const [k, v] of Object.entries(items)) {
        changes[k] = { oldValue: clone(store[k]), newValue: clone(v) };
        store[k] = clone(v);
      }
      vscode.postMessage({ type: 'storage.set', items: clone(items) });
      cb?.(); emit(changes);
      return Promise.resolve();
    },
    remove(keys, cb) {
      if (typeof keys === 'string') keys = [keys];
      const changes = {};
      for (const k of keys) if (k in store) { changes[k] = { oldValue: clone(store[k]) }; delete store[k]; }
      vscode.postMessage({ type: 'storage.remove', keys });
      cb?.(); emit(changes);
      return Promise.resolve();
    },
    getBytesInUse() { return Promise.resolve(JSON.stringify(store).length); },
  };

  // Language: follow the saved setting, else VS Code's display language.
  try {
    const pref = store.settings?.lang || 'auto';
    localStorage.setItem('lectern.lang', pref);
  } catch { /* storage may be unavailable */ }

  let fileHandler = null;
  let laleAuto = false;
  const asBytes = (d) => (d == null ? null
    : d instanceof Uint8Array ? d
      : ArrayBuffer.isView(d) ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength)
        : d instanceof ArrayBuffer ? new Uint8Array(d)
          : new Uint8Array(Object.values(d)));
  let pendingFile = null;

  window.addEventListener('message', (e) => {
    const msg = e.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'file') {
      const data = asBytes(msg.data);
      const lale = asBytes(msg.lale);
      laleAuto = !!msg.laleAuto;
      if (fileHandler) fileHandler(data, msg.name, msg.path, lale);
      else pendingFile = [data, msg.name, msg.path, lale];
    } else if (msg.type === 'config') {
      laleAuto = !!msg.laleAuto;
    } else if (msg.type === 'storage.changed') {
      const changes = {};
      for (const [k, v] of Object.entries(msg.items || {})) {
        changes[k] = { oldValue: clone(store[k]), newValue: clone(v) };
        store[k] = clone(v);
      }
      for (const k of msg.removed || []) {
        if (k in store) { changes[k] = { oldValue: clone(store[k]) }; delete store[k]; }
      }
      if (Object.keys(changes).length) emit(changes);
    }
  });

  const noop = () => {};
  window.chrome = {
    storage: { local, onChanged: { addListener: (fn) => changeListeners.add(fn), removeListener: (fn) => changeListeners.delete(fn) } },
    runtime: {
      id: 'laceleaf-vscode',
      getURL: (p) => base + String(p).replace(/^\//, ''),
      onMessage: { addListener: noop, removeListener: noop },
      sendMessage: (msg) => { vscode.postMessage({ type: 'unsupported', what: msg?.type }); return Promise.resolve(); },
      openOptionsPage: () => vscode.postMessage({ type: 'unsupported', what: 'library' }),
    },
    i18n: { getUILanguage: () => init.uiLanguage || 'en' },
    extension: { isAllowedFileSchemeAccess: () => Promise.resolve(true) },
    tabs: { create: noop, update: noop, getCurrent: (cb) => cb?.(null) },
    windows: { update: noop },
  };

  window.laceleafHost = {
    // pdf.js wants a worker; webviews can only start one from a blob of the same origin.
    async workerPort() {
      const src = await (await fetch(base + 'lib/pdf.worker.min.mjs')).text();
      const url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
      return new Worker(url, { type: 'module' });
    },
    onFile(fn) {
      fileHandler = fn;
      if (pendingFile) { const f = pendingFile; pendingFile = null; fn(...f); }
      else vscode.postMessage({ type: 'ready' });
    },
    setFocus(on) { vscode.postMessage({ type: 'focus', on }); },
    laleAuto: () => laleAuto,
    writeLale(bytes) { vscode.postMessage({ type: 'lale.write', data: bytes }); },
    async save(blob, name) {
      const data = new Uint8Array(await blob.arrayBuffer());
      vscode.postMessage({ type: 'save', name, data });
    },
  };
})();
