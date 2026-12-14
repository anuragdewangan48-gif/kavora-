/**
 * Constant-time worker authentication for internal KCIE routes.
 *
 * Uses length-checked HMAC digest comparison so neither secret length nor
 * bearer token prefixes leak via timing side channels. Never logs secret values.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export type WorkerAuthResult =
  | { ok: true }
  | { ok: false; status: 401 | 503; code: 'UNAUTHORIZED' | 'WORKER_SECRET_NOT_CONFIGURED' };

function hmacDigest(secret: string, value: string): Buffer {
  return createHmac('sha256', secret).update(value, 'utf8').digest();
}

export function verifyKcieWorkerAuth(
  request: Request,
  env: Record<string, string | undefined> = process.env,
): WorkerAuthResult {
  const configuredSecret = env.KAVORA_KCIE_WORKER_SECRET?.trim() ?? '';
  if (configuredSecret.length < 24) {
    return { ok: false, status: 503, code: 'WORKER_SECRET_NOT_CONFIGURED' };
  }

  const header = request.headers.get('authorization') ?? '';
  const match = /^Bearer\s+(\S+)$/.exec(header.trim());
  if (!match || !match[1]) {
    return { ok: false, status: 401, code: 'UNAUTHORIZED' };
  }

  const candidate = match[1];
  const expectedDigest = hmacDigest(configuredSecret, configuredSecret);
  const candidateDigest = hmacDigest(configuredSecret, candidate);

  if (
    expectedDigest.length !== candidateDigest.length ||
    !timingSafeEqual(expectedDigest, candidateDigest)
  ) {
    return { ok: false, status: 401, code: 'UNAUTHORIZED' };
  }

  return { ok: true };
}
