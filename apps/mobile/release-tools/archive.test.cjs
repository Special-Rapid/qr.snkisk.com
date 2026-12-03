const assert = require('node:assert/strict');
const { createReadStream } = require('node:fs');
const { mkdir, mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { createRequire } = require('node:module');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { pipeline } = require('node:stream/promises');
const { test } = require('node:test');

const requireFromEas = createRequire(require.resolve('eas-cli/package.json'));
const tar = requireFromEas('tar');

test('EAS can create, list, and extract a regular gzip archive', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'qr-release-archive-'));
  t.after(() => rm(directory, { recursive: true, force: true }));

  const project = join(directory, 'project');
  const files = join(directory, 'files');
  const streamed = join(directory, 'streamed');
  const archive = join(directory, 'project.tar.gz');
  const message = 'QR release archive';
  await Promise.all([mkdir(project), mkdir(files), mkdir(streamed)]);
  await writeFile(join(project, 'README.txt'), message);

  await tar.create({ cwd: directory, file: archive, gzip: true }, ['project']);
  const entries = [];
  await tar.list({ file: archive, onentry: (entry) => entries.push(entry.path) });
  assert.deepEqual(entries, ['project/', 'project/README.txt']);

  await tar.extract({ cwd: files, file: archive });
  assert.equal(await readFile(join(files, 'project', 'README.txt'), 'utf8'), message);

  await pipeline(createReadStream(archive), tar.extract({ cwd: streamed, strip: 1 }));
  assert.equal(await readFile(join(streamed, 'README.txt'), 'utf8'), message);
});
