import fs from 'node:fs';

const url = new URL(process.argv[2]);
if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error('Use the HTTPS Site URL returned by Sites');
const origin = url.origin;
const filename = 'apps/extension/manifest.json';
const manifest = JSON.parse(fs.readFileSync(filename, 'utf8'));
for (const key of ['host_permissions']) manifest[key] = [...new Set([...manifest[key], `${origin}/*`])];
manifest.externally_connectable.matches = [...new Set([...manifest.externally_connectable.matches, `${origin}/*`])];
fs.writeFileSync(filename, `${JSON.stringify(manifest, null, 2)}\n`);
fs.writeFileSync('apps/extension/src/sites-origins.js', `// Exact hosted origin returned by Sites; do not replace with a wildcard.\nexport const SITE_ORIGINS = ${JSON.stringify([origin])};\n`);
console.log(`[extension] enabled ${origin}`);
