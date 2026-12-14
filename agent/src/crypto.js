// Chaves do dispositivo e assinaturas (ECDSA P-256, formato compatível com WebCrypto).
const crypto = require('crypto');

function generateKeys() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return {
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    publicKeyB64: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
  };
}

function sign(privateKeyPem, message) {
  return crypto.sign('sha256', Buffer.from(message, 'utf8'), {
    key: privateKeyPem, dsaEncoding: 'ieee-p1363',
  }).toString('base64');
}

function verify(publicKeyB64, message, signatureB64) {
  try {
    const key = crypto.createPublicKey({ key: Buffer.from(publicKeyB64, 'base64'), format: 'der', type: 'spki' });
    return crypto.verify('sha256', Buffer.from(message, 'utf8'),
      { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(signatureB64, 'base64'));
  } catch { return false; }
}

// Código de verificação de 6 dígitos que aparece nos dois aparelhos depois de emparelhar.
function safetyCode(computerPubB64, phonePubB64) {
  const h = crypto.createHash('sha256').update(`ponte-safety|${computerPubB64}|${phonePubB64}`).digest();
  const n = h.readUInt32BE(0) % 1000000;
  const s = String(n).padStart(6, '0');
  return `${s.slice(0, 3)} ${s.slice(3)}`;
}

const nonce = () => crypto.randomBytes(24).toString('base64url');

module.exports = { generateKeys, sign, verify, safetyCode, nonce };
