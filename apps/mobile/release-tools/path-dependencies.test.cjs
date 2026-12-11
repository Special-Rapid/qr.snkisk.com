const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { mkdir, mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { createRequire } = require('node:module');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { test } = require('node:test');
const { promisify } = require('node:util');

const requireFromEas = createRequire(require.resolve('eas-cli/package.json'));
const requireFromPrebuild = createRequire(requireFromEas.resolve('@expo/prebuild-config/package.json'));

test('Expo config and prebuild find the native QR project files', async () => {
  const project = resolve(__dirname, '..');
  for (const requireFromTool of [requireFromEas, requireFromPrebuild]) {
    const { getDefaultTarget } = requireFromTool('@expo/config');
    const { AndroidConfig, IOSConfig } = requireFromTool('@expo/config-plugins');

    assert.equal(getDefaultTarget(project, {}), 'bare');
    assert.equal(IOSConfig.Paths.getAppDelegate(project).path, join(project, 'ios/QRScan/AppDelegate.swift'));
    assert.equal(IOSConfig.Paths.getPodfilePath(project), join(project, 'ios/Podfile'));
    const activity = await AndroidConfig.Paths.getMainActivityAsync(project);
    assert.equal(activity.path, join(project, 'android/app/src/main/java/com/snkisk/qrscan/MainActivity.kt'));
  }
});

test('Sucrase reads ordinary TypeScript include patterns', async (t) => {
  const project = await mkdtemp(join(tmpdir(), 'qr-release-paths-'));
  t.after(() => rm(project, { recursive: true, force: true }));
  await mkdir(join(project, 'src'));
  await writeFile(join(project, 'src/main.ts'), 'const answer: number = 42;\n');
  await writeFile(join(project, 'src/types.d.ts'), 'declare const ambient: number;\n');
  await writeFile(join(project, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { outDir: 'dist' },
    include: ['src/**/*.ts'],
  }));

  const sucrase = requireFromEas.resolve('sucrase/bin/sucrase');
  await promisify(execFile)(process.execPath, [sucrase, '--project', '.'], { cwd: project });
  assert.match(await readFile(join(project, 'dist/src/main.js'), 'utf8'), /const answer = 42/);
  await assert.rejects(readFile(join(project, 'dist/src/types.d.js')), { code: 'ENOENT' });
});

test('Oclif can distinguish supported plugin names with its installed matcher', () => {
  const requireFromOclif = createRequire(requireFromEas.resolve('@oclif/core'));
  const { minimatch } = requireFromOclif('minimatch');

  const names = ['@expo/plugin-fixture', '@expo/config', '@oclif/plugin-help'];
  assert.deepEqual(names.filter((name) => minimatch(name, '@expo/plugin-*')), ['@expo/plugin-fixture']);
});

test('EAS project configuration retains template settings', async (t) => {
  const { generateAppConfigAsync } = requireFromEas('./build/commandUtils/new/projectFiles.js');
  const project = await mkdtemp(join(tmpdir(), 'qr-release-expo-config-'));
  t.after(() => rm(project, { recursive: true, force: true }));
  const file = join(project, 'app.json');
  await writeFile(file, JSON.stringify({ expo: { ios: { supportsTablet: true }, plugins: ['expo-router'] } }));

  const projectId = '00000000-0000-4000-8000-000000000001';
  await generateAppConfigAsync(project, {
    id: projectId,
    name: 'Fixture',
    slug: 'local-check',
    ownerAccount: { name: 'fixture' },
  });

  const { expo } = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(expo.ios, { supportsTablet: true, bundleIdentifier: 'com.fixture.localcheck' });
  assert.deepEqual(expo.plugins, ['expo-router']);
  assert.equal(expo.extra.eas.projectId, projectId);
  assert.equal(expo.updates.url, `https://u.expo.dev/${projectId}`);
});

test('EAS fingerprint reports removed and added lines', (t) => {
  const log = requireFromEas('./build/log.js').default;
  const output = t.mock.method(log, 'log', () => {});
  const { abridgedDiff } = requireFromEas('./build/fingerprint/diff.js');

  abridgedDiff('Retained\nBefore\n', 'Retained\nAfter\n');

  assert.equal(output.mock.callCount(), 1);
  const [message] = output.mock.calls[0].arguments;
  assert.match(message, /Retained/);
  assert.match(message, /Before/);
  assert.match(message, /After/);
});
