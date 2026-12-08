import { getSettings, viewerUrl } from './store.js';
import { t, setLang } from './i18n.js';

const RULE_PDF_TYPE = 1;
const RULE_PDF_EXT = 2;

// Redirect top-level PDF navigations to our viewer.
async function applyRules(enabled) {
  const target = chrome.runtime.getURL('read.html') + '?\\0';
  const noAttachment = [{ header: 'content-disposition', values: ['attachment*'] }];
  const rules = [
    {
      id: RULE_PDF_TYPE,
      priority: 1,
      action: { type: 'redirect', redirect: { regexSubstitution: target } },
      condition: {
        regexFilter: '^https?://.*',
        resourceTypes: ['main_frame'],
        requestMethods: ['get'], // form-submitted (POST) PDFs stay in Chrome's viewer
        responseHeaders: [{ header: 'content-type', values: ['application/pdf*', 'application/x-pdf*'] }],
        excludedResponseHeaders: noAttachment,
      },
    },
    {
      // Servers that send .pdf files as octet-stream.
      id: RULE_PDF_EXT,
      priority: 1,
      action: { type: 'redirect', redirect: { regexSubstitution: target } },
      condition: {
        regexFilter: '^https?://[^?#]*\\.pdf([?#].*)?$',
        isUrlFilterCaseSensitive: false,
        resourceTypes: ['main_frame'],
        requestMethods: ['get'], // form-submitted (POST) PDFs stay in Chrome's viewer
        responseHeaders: [{ header: 'content-type', values: ['application/octet-stream*', 'binary/octet-stream*'] }],
        excludedResponseHeaders: noAttachment,
      },
    },
  ];
  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: [RULE_PDF_TYPE, RULE_PDF_EXT],
    addRules: enabled ? rules : [],
  });
}

async function sync() {
  if (Date.now() < pauseUntil) return;
  const { autoOpen } = await getSettings();
  try {
    await applyRules(autoOpen);
  } catch (e) {
    console.error('Laceleaf: could not register redirect rules', e);
  }
}

// Right-click menu items, in the interface language.
async function buildMenus() {
  setLang((await getSettings()).lang);
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'open-link', title: t('Open with Laceleaf'), contexts: ['link'] });
    const pdfPages = ['*://*/*.pdf*', '*://*/*.PDF*', 'file:///*.pdf*', 'file:///*.PDF*', '*://arxiv.org/pdf/*'];
    chrome.contextMenus.create({ id: 'open-page', title: t('Open this PDF with Laceleaf'), contexts: ['page'], documentUrlPatterns: pdfPages });
    chrome.contextMenus.create({ id: 'bookmark-pdf', title: t('Place a PDF bookmark…'), contexts: ['page'], documentUrlPatterns: pdfPages });
  });
}

chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  sync();
  buildMenus();
  // First install: show the Library, which explains the one switch needed for local PDFs.
  if (reason === 'install' && !(await chrome.extension.isAllowedFileSchemeAccess())) {
    chrome.tabs.create({ url: chrome.runtime.getURL('library.html') });
  }
});
chrome.runtime.onStartup.addListener(() => {
  sync();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.settings) return;
  sync();
  if (changes.settings.oldValue?.lang !== changes.settings.newValue?.lang) buildMenus();
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === 'open-link' && info.linkUrl) {
    chrome.tabs.create({ url: viewerUrl({ file: info.linkUrl }), index: tab ? tab.index + 1 : undefined });
  } else if (info.menuItemId === 'bookmark-pdf') {
    // The popup detects the PDF in this tab and shows the quick-bookmark form.
    chrome.action.openPopup().catch(() => {});
  } else if (info.menuItemId === 'open-page' && tab?.url && /^(https?|file):/.test(tab.url)) {
    chrome.tabs.update(tab.id, { url: viewerUrl({ file: tab.url }) });
  }
});

// Open a PDF URL without our redirect, so Google Scholar PDF Reader or Chrome's viewer
// handles it: pause our redirect rules until that tab has loaded, then restore them.
const fileBypass = new Map(); // file:// URL → expiry time
let pauseUntil = 0;

async function openExternally(url, tabId) {
  const clean = url.split('#')[0];
  if (clean.startsWith('file:')) fileBypass.set(clean, Date.now() + 20000);
  pauseUntil = Date.now() + 15000;
  await applyRules(false);
  const tab = tabId != null ? await chrome.tabs.update(tabId, { url }) : await chrome.tabs.create({ url });
  const restore = () => {
    chrome.tabs.onUpdated.removeListener(onUpd);
    clearTimeout(timer);
    pauseUntil = 0;
    sync();
  };
  const onUpd = (id, info) => { if (id === tab.id && info.status === 'complete') setTimeout(restore, 300); };
  chrome.tabs.onUpdated.addListener(onUpd);
  const timer = setTimeout(restore, 15000);
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === 'openExternal' && msg.url) {
    const tabId = msg.newTab ? null : (msg.tabId ?? sender.tab?.id ?? null);
    openExternally(msg.url, tabId)
      .then(() => sendResponse({ ok: true }))
      .catch((e) => sendResponse({ ok: false, error: String(e) }));
    return true;
  }
});

// Local files (file://) aren't covered by network rules. Without "Allow access to file URLs"
// we can't read them, so leave them to Chrome's own viewer instead of a dead end.
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
  const url = changeInfo.url;
  if (!url || !url.startsWith('file://') || !/\.pdf$/i.test(url.split(/[?#]/)[0])) return;
  if (!(await chrome.extension.isAllowedFileSchemeAccess())) return;
  const { autoOpen } = await getSettings();
  if (!autoOpen) return;
  if ((fileBypass.get(url.split('#')[0]) || 0) > Date.now()) return;
  const page = /#page=(\d+)/.exec(url)?.[1];
  chrome.tabs.update(tabId, { url: viewerUrl({ file: url.split('#')[0], page }) });
});

// Service workers restart often; make sure the rules match the setting every time.
sync();
