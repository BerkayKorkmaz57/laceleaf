// Interface language. English text is the key; Turkish comes from i18n-tr.js.
// The choice ("auto", "en" or "tr") lives in settings.lang and is mirrored in
// localStorage so pages can translate before they first paint.
import TR from './i18n-tr.js';

const LANG_KEY = 'lectern.lang';
let lang = 'en';

function uiLanguage() {
  try { return (globalThis.chrome?.i18n?.getUILanguage?.() || globalThis.navigator?.language || 'en').toLowerCase(); }
  catch { return 'en'; }
}

export function resolveLang(pref) {
  if (pref === 'en' || pref === 'tr') return pref;
  return uiLanguage().startsWith('tr') ? 'tr' : 'en';
}

export function setLang(pref) {
  lang = resolveLang(pref);
  try { globalThis.localStorage?.setItem(LANG_KEY, pref || 'auto'); } catch { /* not available */ }
  if (globalThis.document) document.documentElement.lang = lang;
  return lang;
}

export function getLang() { return lang; }

// t('Page {n}', { n: 4 }) → "Page 4" / "Sayfa 4"
export function t(text, vars) {
  let out = (lang === 'tr' && TR[text]) || text;
  if (vars) out = out.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
  return out;
}

// Bookmarks are saved as "Page N" unless renamed; show that default in the current language.
export function bmLabel(b) {
  if (!b) return '';
  if (!b.label || b.label === `Page ${b.page}`) return t('Page {n}', { n: b.page });
  return b.label;
}

// Translate the static text of a page: text nodes plus title / placeholder / aria-label.
export function translatePage(root = globalThis.document?.body) {
  if (lang === 'en' || !root) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.parentElement?.closest('script, style, svg, kbd, [data-no-i18n]')
      ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const raw = n.nodeValue;
    const key = raw.replace(/\s+/g, ' ').trim();
    if (!key || !TR[key]) continue;
    const lead = /^\s/.test(raw) ? ' ' : '';
    const tail = /\s$/.test(raw) ? ' ' : '';
    n.nodeValue = lead + TR[key] + tail;
  }
  for (const attr of ['title', 'placeholder', 'aria-label']) {
    for (const el of root.querySelectorAll(`[${attr}]`)) {
      const v = el.getAttribute(attr);
      if (TR[v]) el.setAttribute(attr, TR[v]);
    }
  }
  if (TR[document.title]) document.title = TR[document.title];
}

// The page was translated from the last language we saw; if the saved setting
// says otherwise (first run, or changed elsewhere), switch and reload once.
// Returns true when a reload is under way.
export function syncLang(pref) {
  let saved = null;
  try { saved = localStorage.getItem(LANG_KEY); } catch { return false; }
  if ((pref || 'auto') === saved) return false;
  const before = lang;
  if (setLang(pref || 'auto') === before) return false;
  location.reload();
  return true;
}

// Synchronous first guess, so text can be translated before the first paint.
try { setLang(globalThis.localStorage?.getItem(LANG_KEY) || 'auto'); } catch { setLang('auto'); }
