// Copies the root package version into extension/manifest.json so the two never drift.
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const rootPackage = JSON.parse(await readFile(fileURLToPath(new URL('package.json', root)), 'utf8'));
const manifestPath = fileURLToPath(new URL('extension/manifest.json', root));
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));

if (manifest.version !== rootPackage.version) {
  manifest.version = rootPackage.version;
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  console.log(`manifest version set to ${rootPackage.version}`);
} else {
  console.log(`manifest version already ${rootPackage.version}`);
}
