const { createHash } = require('node:crypto');
const { readFileSync, renameSync, writeFileSync } = require('node:fs');
const { dirname, join } = require('node:path');

const easPackage = require.resolve('eas-cli/package.json');
const easRoot = dirname(easPackage);

function replaceOnce(source, marker, replacement) {
  const start = source.indexOf(marker);
  if (start === -1 || start !== source.lastIndexOf(marker)) {
    throw new Error('The expected EAS tar compatibility marker changed.');
  }
  return source.slice(0, start) + replacement + source.slice(start + marker.length);
}

const patches = [
  {
    file: 'build/commandUtils/new/commands.js',
    before: 'd2f8edc1aa2b74c0719407c83dba75fe9a6aa763c28f3e8826a116d87d6b334d',
    after: '2ddcd4966bef9f7b3f02f47939d80b483224abc1646599c700a7b90bc409fc0a',
    apply(source) {
      const extraction = replaceOnce(
        source,
        'await (0, promises_1.pipeline)(tarballResponse.body, (0, tar_1.extract)({ cwd: targetProjectDir, strip: 1 }));',
        'await (0, tar_1.extract)({ input: tarballResponse.body, cwd: targetProjectDir, strip: 1 });',
      );
      return replaceOnce(extraction, 'const promises_1 = require("stream/promises");\n', '');
    },
  },
  {
    file: 'build/commands/upload.js',
    before: 'fe712e166f5774aacf45041f81acc39541e9af312cbaf932089d39cab0910edb',
    after: '8cb31a79f8d4c860fc63315fd9643280dcfe042196f52e0ce5fdf34c6599d66a',
    apply(source) {
      const start = source.indexOf('            let fingerprintHashPromise;\n');
      const end = source.indexOf('                ({ simulator, appIdentifier, appName }', start);
      if (start === -1 || end === -1) {
        throw new Error('The expected EAS upload metadata code changed.');
      }
      return source.slice(0, start) + `            let archiveFingerprint;
            let infoPlistBuffer;
            await tar.list({
                file: buildPath,
                async onEntry(entry) {
                    if (entry.path.endsWith(devMenuBundlePath)) {
                        developmentClient = true;
                    }
                    if (entry.path.endsWith(fingerprintFilePath)) {
                        archiveFingerprint = Buffer.from(await entry.bytes()).toString('utf8');
                    }
                    if (entry.path.endsWith('Info.plist')) {
                        infoPlistBuffer = Buffer.from(await entry.bytes());
                    }
                },
            });
            if (archiveFingerprint !== undefined) {
                fingerprintHash = archiveFingerprint;
            }
            if (infoPlistBuffer !== undefined) {
                const infoPlist = (0, plist_1.parseBinaryPlistBuffer)(infoPlistBuffer);
` + source.slice(end);
    },
  },
];

function sha256(source) {
  return createHash('sha256').update(source).digest('hex');
}

const updates = patches.map((patch) => {
  const path = join(easRoot, patch.file);
  const source = readFileSync(path, 'utf8');
  if (sha256(source) === patch.after) return null;
  if (sha256(source) !== patch.before) {
    throw new Error(`Unexpected EAS source for ${patch.file}; update the tar compatibility patch.`);
  }
  const contents = patch.apply(source);
  if (sha256(contents) !== patch.after) {
    throw new Error(`Unexpected patched output for ${patch.file}.`);
  }
  return { path, contents };
});

for (const update of updates.filter(Boolean)) {
  const temporaryPath = `${update.path}.qr-tar-${process.pid}`;
  writeFileSync(temporaryPath, update.contents, { flag: 'wx' });
  renameSync(temporaryPath, update.path);
}
