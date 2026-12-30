const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const { test } = require('node:test');

const requireFromEas = createRequire(require.resolve('eas-cli/package.json'));
const uuidV1 = /^[a-f0-9]{8}-[a-f0-9]{4}-1[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const eventId = /^node-[a-f0-9]{32}-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

test('the release logger generates a UUID for ordinary records', () => {
  const bunyan = requireFromEas('@expo/bunyan');
  const records = [];
  const logger = bunyan.createLogger({
    name: 'release-tools-fixture',
    streams: [{ type: 'raw', stream: { write: (record) => records.push(record) } }],
  });

  logger.info('Local release fixture');

  assert.equal(records.length, 1);
  assert.match(records[0].id, uuidV1);
});

test('the release analytics client adds a UUID before sending an event', (t) => {
  const { default: Analytics } = requireFromEas('@expo/rudder-sdk-node');
  const analytics = new Analytics('local-test-key', 'https://example.invalid', { flushInterval: 0 });
  const flush = t.mock.method(analytics, 'flush', () => {});

  analytics.track({ userId: 'fixture-user', event: 'Local release fixture' });

  assert.equal(flush.mock.callCount(), 1);
  assert.equal(analytics.queue.length, 1);
  assert.match(analytics.queue[0].message.messageId, eventId);
});

test('the release Xcode tool generates distinct PBX project identifiers', () => {
  const xcode = requireFromEas('xcode');
  const project = xcode.project('Fixture.pbxproj');
  const identifiers = {};
  project.hash = { project: { objects: { PBXFileReference: identifiers } } };

  for (let index = 0; index < 3; index += 1) {
    const id = project.generateUuid();
    assert.match(id, /^[0-9A-F]{24}$/);
    assert.equal(Object.hasOwn(identifiers, id), false);
    identifiers[id] = {};
  }
});
