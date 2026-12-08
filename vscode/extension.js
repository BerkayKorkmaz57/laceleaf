'use strict';
const vscode = require('vscode');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const VIEW_TYPE = 'laceleaf.pdf';
const STORE_FILE = 'laceleaf-data.json';
const LALE_SETTING = 'laceleaf.saveNextToPdf';

// book.pdf → book.lale, in the same folder.
function laleUri(pdfUri) {
  const base = path.posix.basename(pdfUri.path).replace(/\.pdf$/i, '');
  return vscode.Uri.joinPath(pdfUri, '..', `${base}.lale`);
}
const laleAuto = () => vscode.workspace.getConfiguration().get(LALE_SETTING, false);

/** @param {vscode.ExtensionContext} context */
function activate(context) {
  const provider = new LaceleafEditor(context);
  editor = provider;
  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider(VIEW_TYPE, provider, {
      webviewOptions: { retainContextWhenHidden: true },
      supportsMultipleEditorsPerDocument: true,
    }),
    vscode.commands.registerCommand('laceleaf.openWith', async (uri) => {
      if (!uri) {
        const picked = await vscode.window.showOpenDialog({ canSelectMany: false, filters: { PDF: ['pdf'] } });
        uri = picked?.[0];
      }
      if (uri) await vscode.commands.executeCommand('vscode.openWith', uri, VIEW_TYPE);
    }),
  );
}

class LaceleafEditor {
  constructor(context) {
    this.context = context;
    this.dir = context.globalStorageUri.fsPath;
    this.file = path.join(this.dir, STORE_FILE);
    this.data = this.load();
    this.writeTimer = null;
    context.subscriptions.push({ dispose: () => this.flush() });
    this.panels = new Set();
    this.media = vscode.Uri.joinPath(context.extensionUri, 'media');
    this.template = fs.readFileSync(path.join(context.extensionPath, 'media', 'read.html'), 'utf8');
  }

  openCustomDocument(uri) {
    return { uri, dispose() {} };
  }

  // Bookmarks and highlights live in a JSON file in the extension's storage folder,
  // written shortly after each change (and on exit), replacing the file in one step.
  load() {
    try { return JSON.parse(fs.readFileSync(this.file, 'utf8')) || {}; } catch { /* first run */ }
    try { return JSON.parse(fs.readFileSync(this.file + '.bak', 'utf8')) || {}; } catch { return {}; }
  }

  storage() {
    return this.data;
  }

  scheduleWrite() {
    clearTimeout(this.writeTimer);
    this.writeTimer = setTimeout(() => this.flush(), 400);
  }

  flush() {
    clearTimeout(this.writeTimer);
    this.writeTimer = null;
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(this.data));
      if (fs.existsSync(this.file)) fs.copyFileSync(this.file, this.file + '.bak');
      fs.renameSync(tmp, this.file);
    } catch (e) {
      vscode.window.showErrorMessage(`Laceleaf: ${vscode.l10n.t('Couldn’t save your bookmarks and highlights')} (${e?.message || e})`);
    }
  }

  /** @param {{uri: vscode.Uri}} document @param {vscode.WebviewPanel} panel */
  async resolveCustomEditor(document, panel) {
    const webview = panel.webview;
    webview.options = { enableScripts: true, localResourceRoots: [this.media] };
    panel.iconPath = vscode.Uri.joinPath(this.context.extensionUri, 'media', 'icons', 'tab.svg');
    panel.iconPath = vscode.Uri.joinPath(this.media, 'icons', 'icon32.png');
    webview.html = this.html(webview);
    this.panels.add(panel);
    const cfg = vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration(LALE_SETTING)) webview.postMessage({ type: 'config', laleAuto: laleAuto() });
    });
    panel.onDidDispose(() => {
      this.panels.delete(panel);
      cfg.dispose();
      if (this.zen) { this.zen = false; vscode.commands.executeCommand('workbench.action.exitZenMode'); }
    });

    webview.onDidReceiveMessage(async (msg) => {
      try {
        switch (msg?.type) {
          case 'ready': {
            const data = await vscode.workspace.fs.readFile(document.uri);
            const name = path.posix.basename(document.uri.path);
            const shown = document.uri.scheme === 'file' ? document.uri.fsPath : document.uri.toString();
            // Plain array of bytes in a fresh buffer: survives the trip into the webview everywhere.
            let lale = null;
            try { lale = new Uint8Array(await vscode.workspace.fs.readFile(laleUri(document.uri))); } catch { /* none */ }
            webview.postMessage({ type: 'file', name, path: shown, data: new Uint8Array(data), lale, laleAuto: laleAuto() });
            break;
          }
          case 'storage.set': {
            for (const [k, v] of Object.entries(msg.items || {})) {
              if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
              this.data[k] = v;
            }
            this.scheduleWrite();
            this.broadcast(panel, { type: 'storage.changed', items: msg.items });
            break;
          }
          case 'storage.remove': {
            for (const k of msg.keys || []) delete this.data[k];
            this.scheduleWrite();
            this.broadcast(panel, { type: 'storage.changed', removed: msg.keys || [] });
            break;
          }
          case 'focus': {
            // Focus mode = VS Code's Zen Mode (full screen, no side bars), toggled with the reader.
            if (msg.on && !this.zen) {
              this.zen = true;
              await vscode.commands.executeCommand('workbench.action.toggleZenMode');
              // Zen Mode centers the editor in a narrow column by default; a page reads better full width.
              if (vscode.workspace.getConfiguration('zenMode').get('centerLayout', true)) {
                await vscode.commands.executeCommand('workbench.action.toggleCenteredLayout');
              }
            }
            else if (!msg.on && this.zen) { this.zen = false; await vscode.commands.executeCommand('workbench.action.exitZenMode'); }
            break;
          }
          case 'lale.write': {
            if (!laleAuto()) break;
            await vscode.workspace.fs.writeFile(laleUri(document.uri), new Uint8Array(msg.data));
            break;
          }
          case 'save': {
            const dir = vscode.Uri.joinPath(document.uri, '..');
            const safeName = path.basename(String(msg.name || 'document')).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 200) || 'document';
            const target = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.joinPath(dir, safeName) });
            if (!target) return;
            await vscode.workspace.fs.writeFile(target, new Uint8Array(msg.data));
            const open = vscode.l10n.t('Open');
            const choice = await vscode.window.showInformationMessage(vscode.l10n.t('Saved {0}', path.posix.basename(target.path)), open);
            if (choice === open) {
              if (/\.pdf$/i.test(target.path)) await vscode.commands.executeCommand('vscode.openWith', target, VIEW_TYPE);
              else await vscode.commands.executeCommand('vscode.open', target);
            }
            break;
          }
          case 'unsupported':
            vscode.window.showInformationMessage(vscode.l10n.t('This is available in the Laceleaf Chrome extension.'));
            break;
        }
      } catch (e) {
        vscode.window.showErrorMessage(`Laceleaf: ${e?.message || e}`);
      }
    });
  }

  broadcast(from, msg) {
    for (const p of this.panels) if (p !== from) p.webview.postMessage(msg);
  }

  html(webview) {
    const nonce = crypto.randomBytes(16).toString('base64');
    const base = webview.asWebviewUri(this.media).toString().replace(/\/?$/, '/');
    const src = webview.cspSource;
    const init = JSON.stringify({ base, storage: this.storage(), uiLanguage: vscode.env.language })
      .replace(/</g, '\\u003c');
    const csp = [
      "default-src 'none'",
      `img-src ${src} blob: data:`,
      `style-src ${src} 'unsafe-inline'`,
      `font-src ${src} blob: data:`,
      `script-src ${src} 'nonce-${nonce}' 'wasm-unsafe-eval' blob:`,
      `worker-src ${src} blob:`,
      `connect-src ${src} blob: data:`,
    ].join('; ');
    const head = `<base href="${base}">
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  <script nonce="${nonce}">window.__LACELEAF_INIT = ${init};</script>
  <script nonce="${nonce}" src="vscode-shim.js"></script>`;
    return this.template
      .replace('<head>', `<head>\n  ${head}`)
      .replace('<script type="module" src="viewer.js">', `<script type="module" nonce="${nonce}" src="viewer.js">`);
  }
}

let editor = null;
function deactivate() { editor?.flush(); }

module.exports = { activate, deactivate };
