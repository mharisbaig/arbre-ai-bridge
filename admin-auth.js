/**
 * Dashboard sign-in check.
 *
 * The admin dashboard signs in with Firebase Auth and sends its ID token as
 * "Authorization: Bearer <token>". This verifies that token by hand, so the
 * bridge needs no Firebase dependency and the dashboard holds no shared secret.
 * Ref: https://firebase.google.com/docs/auth/admin/verify-id-tokens#verify_id_tokens_using_a_third-party_jwt_library
 */

import { createVerify } from 'crypto';

const CERTS_URL = 'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
const FIREBASE_PROJECT_ID = process.env.FIREBASE_PROJECT_ID;
const ADMIN_EMAIL = process.env.ADMIN_EMAIL;

let certs = { keys: {}, expires: 0 };

export async function isFirebaseAdmin(token) {
  if (!FIREBASE_PROJECT_ID || !ADMIN_EMAIL) return false;
  try {
    const [head, body, signature] = token.split('.');
    const header = JSON.parse(Buffer.from(head, 'base64url'));
    const claims = JSON.parse(Buffer.from(body, 'base64url'));
    if (header.alg !== 'RS256') return false;

    if (Date.now() > certs.expires) {
      const res = await fetch(CERTS_URL);
      const maxAge = Number(/max-age=(\d+)/.exec(res.headers.get('cache-control') || '')?.[1] || 3600);
      certs = { keys: await res.json(), expires: Date.now() + maxAge * 1000 };
    }

    const cert = certs.keys[header.kid];
    const now = Date.now() / 1000;
    return Boolean(cert)
      && createVerify('RSA-SHA256').update(`${head}.${body}`).verify(cert, signature, 'base64url')
      && claims.aud === FIREBASE_PROJECT_ID
      && claims.iss === `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`
      && claims.exp > now
      && claims.iat <= now + 60
      && Boolean(claims.sub)
      && claims.email === ADMIN_EMAIL;
  } catch {
    return false;
  }
}
