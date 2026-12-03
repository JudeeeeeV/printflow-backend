import type { ExecutionContext } from '@nestjs/common';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';

const READ_ONLY_PATHS = new Set(['/orders', '/orders/shop/queue']);
const MIN_KEY_LENGTH = 32;
const MAX_WINDOW_MS = 2 * 60 * 60_000;

const digest = (value: string) => createHash('sha256').update(value).digest();

/**
 * Lets the approved load test (NFR-PERF-01, NFR-PERF-04) skip the per-IP rate
 * limit. Off unless LOAD_TEST_KEY and LOAD_TEST_UNTIL are both set, and it ends
 * by itself: an end time more than two hours away is ignored. Signing in,
 * writing and every other endpoint stay limited, and a token is still required.
 */
export function isLoadTestRequest(
  context: ExecutionContext,
  now = Date.now(),
): boolean {
  const key = process.env.LOAD_TEST_KEY?.trim() || '';
  const until = Date.parse(process.env.LOAD_TEST_UNTIL?.trim() || '');
  if (
    key.length < MIN_KEY_LENGTH ||
    !(until > now && until - now <= MAX_WINDOW_MS) ||
    context.getType() !== 'http'
  )
    return false;
  const request = context.switchToHttp().getRequest<Request>();
  const sent = request.headers['x-load-test-key'];
  return (
    request.method === 'GET' &&
    READ_ONLY_PATHS.has(request.path) &&
    typeof sent === 'string' &&
    timingSafeEqual(digest(sent), digest(key))
  );
}
