import { hash as argonHash, verify as argonVerify } from '@node-rs/argon2';

// argon2id (Algorithm.Argon2id = 2); parâmetros recomendados pela OWASP.
const ARGON_OPTIONS = { algorithm: 2, memoryCost: 19456, timeCost: 2, parallelism: 1 } as const;

export function hashPassword(password: string): Promise<string> {
  return argonHash(password, ARGON_OPTIONS);
}

export async function verifyPassword(hash: string, password: string): Promise<boolean> {
  try {
    return await argonVerify(hash, password);
  } catch {
    return false;
  }
}
