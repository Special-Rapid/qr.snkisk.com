const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const { test } = require('node:test');

const manifest = require('../scripts/security-patches/braces.json');
const script = join(__dirname, '../scripts/patch-dependency-security.mts');
const run = file => spawnSync(process.execPath, [file, '--release-tools'], { encoding: 'utf8' });

test('EAS uses the pinned braces files and matches ordinary project paths', () => {
  const eas = createRequire(require.resolve('eas-cli/package.json'));
  const glob = createRequire(eas.resolve('fast-glob'));
  const matcher = createRequire(glob.resolve('micromatch'));
  const root = dirname(matcher.resolve('braces/package.json'));
  assert.equal(root, join(__dirname, 'node_modules/braces'));
  assert.equal(matcher('braces/package.json').version, manifest.version);
  function checkFiles() {
    for (const { file, after } of manifest.files) {
      const bytes = readFileSync(join(root, file));
      assert.equal(createHash('sha256').update(bytes).digest('hex'), after, file);
    }
  }
  checkFiles();
  const result = run(script);
  assert.equal(result.status, 0, result.stderr);
  checkFiles();
  const paths = ['src/main.ts', 'src/app.tsx', 'src/icon.png'];
  assert.deepEqual(glob('micromatch')(paths, 'src/*.{ts,tsx}'), paths.slice(0, 2));
});

test('an incomplete release install cannot use the mobile braces copy', t => {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'qr-glob-')));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const scripts = join(temp, 'scripts');
  mkdirSync(join(scripts, 'security-patches'), { recursive: true });
  const localScript = join(scripts, 'patch-dependency-security.mts');
  copyFileSync(script, localScript);
  writeFileSync(join(scripts, 'security-patches/braces.json'), JSON.stringify(manifest));
  for (const name of ['eas-cli', 'fast-glob', 'micromatch', 'braces']) {
    const base = name === 'braces' ? temp : join(temp, 'release-tools');
    const folder = join(base, 'node_modules', name);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'package.json'), JSON.stringify({ name, version: '3.0.3' }));
  }
  const result = run(localScript);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /braces: 配布ツールの依存配置/);
});
