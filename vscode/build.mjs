// Builds the VS Code extension into vscode/build/ from the shared reader files.
import { cpSync, mkdirSync, rmSync, copyFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const out = join(here, 'build');
rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, 'media', 'icons'), { recursive: true });

for (const f of ['package.json', 'package.nls.json', 'package.nls.tr.json', 'extension.js', 'README.md', 'CHANGELOG.md']) {
  copyFileSync(join(here, f), join(out, f));
}
cpSync(join(here, 'l10n'), join(out, 'l10n'), { recursive: true });
copyFileSync(join(root, 'LICENSE'), join(out, 'LICENSE.txt'));
copyFileSync(join(root, 'icons', 'icon128.png'), join(out, 'icon.png'));

for (const f of ['read.html', 'viewer.js', 'viewer.css', 'store.js', 'i18n.js', 'i18n-tr.js', 'lale.js']) {
  copyFileSync(join(root, f), join(out, 'media', f));
}
copyFileSync(join(here, 'vscode-shim.js'), join(out, 'media', 'vscode-shim.js'));
copyFileSync(join(root, 'icons', 'icon32.png'), join(out, 'media', 'icons', 'icon32.png'));
copyFileSync(join(root, 'icons', 'icon.svg'), join(out, 'media', 'icons', 'tab.svg'));
cpSync(join(root, 'lib'), join(out, 'media', 'lib'), { recursive: true });
console.log('built', out);
