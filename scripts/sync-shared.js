import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = path.join(root, 'packages/shared/src/crypto.js');
const target = path.join(root, 'apps/extension/src/crypto.js');

fs.copyFileSync(source, target);
fs.copyFileSync(path.join(root, 'packages/shared/src/agent-settings.js'), path.join(root, 'apps/extension/src/agent-settings.js'));
fs.copyFileSync(path.join(root, 'packages/shared/src/computer.js'), path.join(root, 'apps/extension/src/computer-key.js'));
fs.copyFileSync(path.join(root, 'packages/shared/src/follows.js'), path.join(root, 'apps/extension/src/follows.js'));
fs.copyFileSync(path.join(root, 'packages/shared/src/polling.js'), path.join(root, 'apps/extension/src/polling.js'));
fs.copyFileSync(path.join(root, 'packages/shared/src/recommendation.js'), path.join(root, 'apps/extension/src/recommendation.js'));
fs.copyFileSync(path.join(root, 'packages/shared/src/seen.js'), path.join(root, 'apps/extension/src/seen.js'));
console.log(`[sync] ${path.relative(root, source)} -> ${path.relative(root, target)}`);
