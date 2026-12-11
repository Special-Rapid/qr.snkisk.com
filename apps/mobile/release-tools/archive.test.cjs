const assert = require('node:assert/strict');
const { createReadStream } = require('node:fs');
const { mkdir, mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { createRequire } = require('node:module');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const { test } = require('node:test');
const { compileFunction } = require('node:vm');

const easPackage = require.resolve('eas-cli/package.json');
const requireFromEas = createRequire(easPackage);
const easRoot = dirname(easPackage);
const tar = requireFromEas('tar');

test('EAS can create, list, and extract a regular gzip archive', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'qr-release-archive-'));
  t.after(() => rm(directory, { recursive: true, force: true }));

  const project = join(directory, 'project');
  const files = join(directory, 'files');
  const streamed = join(directory, 'streamed');
  const downloaded = join(directory, 'downloaded');
  const archive = join(directory, 'project.tar.gz');
  const message = 'QR release archive';
  await Promise.all([mkdir(project), mkdir(files), mkdir(streamed)]);
  await writeFile(join(project, 'README.txt'), message);

  await tar.create({ cwd: directory, file: archive, gzip: true }, ['project']);
  const entries = [];
  let listedMessage;
  await tar.list({
    file: archive,
    async onEntry(entry) {
      entries.push(entry.path);
      if (entry.path.endsWith('/README.txt')) {
        listedMessage = Buffer.from(await entry.bytes()).toString('utf8');
      }
    },
  });
  assert.deepEqual(entries, ['project/', 'project/README.txt']);
  assert.equal(listedMessage, message);

  await tar.extract({ cwd: files, file: archive });
  assert.equal(await readFile(join(files, 'project', 'README.txt'), 'utf8'), message);

  await tar.extract({ input: createReadStream(archive), cwd: streamed, strip: 1 });
  assert.equal(await readFile(join(streamed, 'README.txt'), 'utf8'), message);

  const fetchModule = require(join(easRoot, 'build/fetch.js'));
  const tarballUrl = 'https://example.invalid/qr-template.tgz';
  const fetchMock = t.mock.method(fetchModule, 'default', async (url) => {
    assert.equal(url, tarballUrl);
    return { body: createReadStream(archive) };
  });
  const { downloadTemplateAsync } = require(join(easRoot, 'build/commandUtils/new/commands.js'));
  assert.equal(await downloadTemplateAsync(downloaded, { tarballUrl, version: '1.0.0' }), downloaded);
  assert.equal(fetchMock.mock.callCount(), 1);
  assert.equal(await readFile(join(downloaded, 'README.txt'), 'utf8'), message);
});

test('EAS reads the metadata of a simulator app archive', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'qr-release-metadata-'));
  t.after(() => rm(directory, { recursive: true, force: true }));

  const app = join(directory, 'Fixture.app');
  const archive = join(directory, 'fixture.tar.gz');
  await Promise.all([
    mkdir(join(app, 'EXDevMenu.bundle'), { recursive: true }),
    mkdir(join(app, 'EXUpdates.bundle'), { recursive: true }),
  ]);

  // Binary plist with the fixture name, example bundle id, and simulator platform.
  const plist = Buffer.from(
    'YnBsaXN0MDDTAQIDBAUGXxATQ0ZCdW5kbGVEaXNwbGF5TmFtZV8QEkNGQnVuZGxlSWRlbnRpZmllcl5EVFBsYXRmb3JtTmFtZV8QElFSIEFyY2hpdmUgRml4dHVyZV8QEmV4YW1wbGUucXIuZml4dHVyZV8QD2lwaG9uZXNpbXVsYXRvcggPJTpJXnMAAAAAAAABAQAAAAAAAAAHAAAAAAAAAAAAAAAAAAAAhQ==',
    'base64',
  );
  await Promise.all([
    writeFile(join(app, 'Info.plist'), plist),
    writeFile(join(app, 'EXUpdates.bundle', 'fingerprint'), 'fixture-fingerprint'),
  ]);
  await tar.create({ cwd: directory, file: archive, gzip: true }, ['Fixture.app']);

  // Invoke the actual installed parser without starting the upload command.
  const uploadPath = join(easRoot, 'build/commands/upload.js');
  const source = await readFile(uploadPath, 'utf8');
  const loadParser = compileFunction(source + '\nreturn extractAppMetadataAsync;', ['require', 'exports'], {
    filename: uploadPath,
  });
  const extractMetadata = loadParser(createRequire(uploadPath), {});
  const { Platform } = requireFromEas('@expo/eas-build-job');
  assert.deepEqual(await extractMetadata(archive, Platform.IOS), {
    developmentClient: true,
    fingerprintHash: 'fixture-fingerprint',
    simulator: true,
    appName: 'QR Archive Fixture',
    appIdentifier: 'example.qr.fixture',
  });
});
