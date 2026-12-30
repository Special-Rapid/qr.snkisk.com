const { createHash } = require('node:crypto');
const { readFileSync, renameSync, writeFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { dirname, join } = require('node:path');

const easPackage = require.resolve('eas-cli/package.json');
const requireFromEas = createRequire(easPackage);
const path = join(dirname(easPackage), 'build/commandUtils/new/projectFiles.js');
const originalHash = 'b61e6791d125d548662d8bd142adde7f2966d58f5bbcdc43346e710d2e02740d';
const patchedHash = '0554ce5e0eab5490086d441ae6a606aded276ee1227cd9911892984e8e52ddab';

function sha256(source) {
  return createHash('sha256').update(source).digest('hex');
}

if (require(easPackage).version !== '27.11.0' || typeof requireFromEas('ts-deepmerge').merge !== 'function') {
  throw new Error('Review the EAS project-config compatibility patch for the installed dependencies.');
}

const source = readFileSync(path, 'utf8');
const currentHash = sha256(source);
if (currentHash !== patchedHash) {
  if (currentHash !== originalHash) {
    throw new Error('Unexpected EAS project-config source.');
  }

  // ts-deepmerge 8 exposes merge as a named export.
  const patched = source.replace('ts_deepmerge_1.default)(baseExpoConfig', 'ts_deepmerge_1.merge)(baseExpoConfig');
  if (sha256(patched) !== patchedHash) {
    throw new Error('Unexpected patched EAS project-config output.');
  }

  const temporaryPath = `${path}.qr-config-${process.pid}`;
  writeFileSync(temporaryPath, patched, { flag: 'wx' });
  renameSync(temporaryPath, path);
}
