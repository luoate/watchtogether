import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sharedSrc = path.join(root, 'packages/shared/src');
const extensionSrc = path.join(root, 'apps/extension/src');

const SHARED_FILES = [
  'agent-settings.js',
  'computer.js',
  'crypto.js',
  'follows.js',
  'media.js',
  'sites.js',
  'site-settings-form.js',
  'polling.js',
  'recommendation.js',
  'seen.js',
  'short-links.js',
];

fs.copyFileSync(path.join(sharedSrc, 'site-settings-style.js'), path.join(extensionSrc, 'site-settings-style.js'));

for (const name of SHARED_FILES) {
  const target = name === 'computer.js' ? 'computer-key.js' : name;
  fs.copyFileSync(path.join(sharedSrc, name), path.join(extensionSrc, target));
  console.log(`[sync] packages/shared/src/${name} -> apps/extension/src/${target}`);
}

// The extension has no bundler, so the synced agent-core copies import this
// flat barrel instead of the npm package name.
const barrel = `${SHARED_FILES.map((name) => {
  const target = name === 'computer.js' ? 'computer-key.js' : name;
  return `export * from './${target}';`;
}).join('\n')}\n`;
fs.writeFileSync(path.join(extensionSrc, 'shared.js'), barrel);
console.log('[sync] packages/shared/src -> apps/extension/src/shared.js');

const agentCoreSrc = path.join(root, 'packages/agent-core/src');
const agentCoreTarget = path.join(extensionSrc, 'agent-core');
fs.mkdirSync(agentCoreTarget, { recursive: true });

for (const name of fs.readdirSync(agentCoreSrc)) {
  if (!name.endsWith('.js')) continue;
  const source = fs.readFileSync(path.join(agentCoreSrc, name), 'utf8');
  const rewritten = source.replace(/from '@wt\/shared'/g, "from '../shared.js'");
  fs.writeFileSync(path.join(agentCoreTarget, name), rewritten);
  console.log(`[sync] packages/agent-core/src/${name} -> apps/extension/src/agent-core/${name}`);
}
