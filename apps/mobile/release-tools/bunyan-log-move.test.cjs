const assert = require('node:assert/strict');
const { once } = require('node:events');
const { mkdtemp, readFile, realpath, rm } = require('node:fs/promises');
const { createRequire } = require('node:module');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const test = require('node:test');

test('Bunyan uses the local filesystem rename and keeps logging after rotation', { timeout: 5000 }, async () => {
  const bunyan = require('bunyan');
  const bunyanRequire = createRequire(require.resolve('bunyan'));
  assert.equal(await realpath(bunyanRequire.resolve('mv')), await realpath(join(__dirname, 'bunyan-log-move', 'index.cjs')));
  const directory = await mkdtemp(join(tmpdir(), 'qr-eas-log-'));
  const path = join(directory, 'release.log');
  const logger = bunyan.createLogger({ name: 'rotation-fixture', streams: [{ type: 'rotating-file', path, period: '1h', count: 2 }] });
  const rotating = logger.streams[0].stream;
  try {
    await new Promise((resolve, reject) => rotating.stream.write('before\n', error => error ? reject(error) : resolve()));
    clearTimeout(rotating.timeout);
    rotating.rotAt = Date.now();
    const rotated = once(rotating, 'drain');
    rotating.rotate();
    await rotated;
    await new Promise((resolve, reject) => rotating.stream.write('after\n', error => error ? reject(error) : resolve()));
    assert.equal(await readFile(path + '.0', 'utf8'), 'before\n');
    assert.equal(await readFile(path, 'utf8'), 'after\n');
  } finally {
    clearTimeout(rotating.timeout);
    await new Promise(resolve => rotating.stream.end(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});
