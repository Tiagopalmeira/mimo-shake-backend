import { pbkdf2Sync, randomBytes, timingSafeEqual } from 'node:crypto';

export const PIN_ITERATIONS = 100_000;
const KEY_LENGTH = 32;

export interface PinVerifier {
  salt: string; // base64
  hash: string; // base64
  iterations: number;
}

/** Verificador PBKDF2-SHA256 do PIN — o mesmo enviado aos dispositivos para validação offline. */
export function createPinVerifier(pin: string): PinVerifier {
  const salt = randomBytes(16);
  const hash = pbkdf2Sync(pin, salt, PIN_ITERATIONS, KEY_LENGTH, 'sha256');
  return { salt: salt.toString('base64'), hash: hash.toString('base64'), iterations: PIN_ITERATIONS };
}

export function verifyPin(pin: string, v: PinVerifier): boolean {
  const expected = Buffer.from(v.hash, 'base64');
  const actual = pbkdf2Sync(pin, Buffer.from(v.salt, 'base64'), v.iterations, expected.length, 'sha256');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
