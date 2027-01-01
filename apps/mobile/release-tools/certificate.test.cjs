const assert = require('node:assert/strict');
const { verify } = require('node:crypto');
const { createRequire } = require('node:module');
const { test } = require('node:test');

const requireFromEas = createRequire(require.resolve('eas-cli/package.json'));
const signing = requireFromEas('@expo/code-signing-certificates');

test('EAS verifies a fixture signature and preserves the certificate request through PEM conversion', () => {
  const keyPair = signing.generateKeyPair();
  const commonName = 'Local EAS fixture';
  const now = Date.now();
  const certificate = signing.generateSelfSignedCodeSigningCertificate({
    keyPair,
    commonName,
    validityNotBefore: new Date(now - 60_000),
    validityNotAfter: new Date(now + 86_400_000),
  });
  const pem = signing.convertCertificateToCertificatePEM(certificate);
  const restored = signing.convertCertificatePEMToCertificate(pem);
  signing.validateSelfSignedCertificate(restored, keyPair);

  const payload = Buffer.from('Local release fixture');
  const signature = signing.signBufferRSASHA256AndVerify(keyPair.privateKey, restored, payload);
  assert.ok(verify('sha256', payload, pem, Buffer.from(signature, 'base64')));

  const request = signing.generateCSR(keyPair, commonName);
  const csr = signing.convertCSRPEMToCSR(signing.convertCSRToCSRPEM(request));
  assert.ok(csr.verify());
  assert.equal(csr.subject.getField('CN').value, commonName);
});
