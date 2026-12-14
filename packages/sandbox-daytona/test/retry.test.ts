import { describe, expect, it, vi } from 'vitest';
import { isDaytonaNotFound, isRetriable, withDaytonaRetry } from '../src/retry.js';

/** An SDK 2.x-shaped error: `statusCode` plus an open-vocabulary `code`. */
function apiError(name: string, statusCode: number | undefined, code?: string): Error {
  const e = Object.assign(new Error(`${name} ${String(statusCode)}`), { statusCode, code });
  e.name = name;
  return e;
}

describe('isRetriable', () => {
  it('always retries a rate limit or an overloaded queue', () => {
    for (const err of [
      apiError('RateLimitError', 429, 'RATE_LIMITED'),
      apiError('RateLimitError', 429, 'OVERLOADED'),
      apiError('DaytonaError', 429),
    ]) {
      expect(isRetriable(err, true)).toBe(true);
      expect(isRetriable(err, false)).toBe(true);
    }
  });

  it('never retries an organization limit: waiting does not free capacity', () => {
    expect(isRetriable(apiError('LimitExceededError', 429, 'LIMIT_EXCEEDED'), true)).toBe(false);
  });

  it('retries a connection or request timeout only when ambiguous allowed', () => {
    for (const name of ['ConnectionError', 'ClientTimeoutError', 'RequestTimeoutError']) {
      const err = apiError(name, undefined);
      expect(isRetriable(err, true)).toBe(true);
      expect(isRetriable(err, false)).toBe(false);
    }
  });

  it('retries a 5xx only when ambiguous allowed', () => {
    expect(isRetriable(apiError('InternalServerError', 500), true)).toBe(true);
    expect(isRetriable(apiError('ServiceUnavailableError', 503), true)).toBe(true);
    expect(isRetriable(apiError('DaytonaError', 504), false)).toBe(false);
  });

  it('never retries a permanent 4xx', () => {
    expect(isRetriable(apiError('NotFoundError', 404, 'NOT_FOUND'), true)).toBe(false);
    expect(isRetriable(apiError('AuthenticationError', 401), true)).toBe(false);
    expect(isRetriable(apiError('BadRequestError', 400, 'BAD_REQUEST'), true)).toBe(false);
    expect(isRetriable(apiError('ConflictError', 409), true)).toBe(false);
    expect(isRetriable(apiError('ForbiddenError', 403), true)).toBe(false);
  });

  it('retries socket-level failures when ambiguous allowed', () => {
    expect(isRetriable({ code: 'ECONNRESET', message: 'reset' }, true)).toBe(true);
    expect(isRetriable({ code: 'ECONNRESET', message: 'reset' }, false)).toBe(false);
    expect(isRetriable({ code: 'ETIMEDOUT', message: 'timeout' }, true)).toBe(true);
    expect(isRetriable({ code: 'EAI_AGAIN', message: 'dns' }, true)).toBe(true);
  });

  it('reads a status from older response shapes too', () => {
    expect(isRetriable({ response: { status: 502 } }, true)).toBe(true);
    expect(isRetriable({ status: 504 }, true)).toBe(true);
  });

  it('does not retry random thrown values', () => {
    expect(isRetriable('boom', true)).toBe(false);
    expect(isRetriable(undefined, true)).toBe(false);
    expect(isRetriable(new Error('plain'), true)).toBe(false);
  });
});

describe('isDaytonaNotFound', () => {
  it('reads the code, the status or the message', () => {
    expect(isDaytonaNotFound(apiError('NotFoundError', 404, 'NOT_FOUND'))).toBe(true);
    expect(isDaytonaNotFound({ statusCode: 404 })).toBe(true);
    expect(isDaytonaNotFound(new Error('sandbox not found'))).toBe(true);
    expect(isDaytonaNotFound(apiError('ConflictError', 409))).toBe(false);
  });

  it('does not read a scope error that says "not found" as a missing resource', () => {
    expect(isDaytonaNotFound(apiError('BadRequestError', 400, 'BAD_REQUEST'))).toBe(false);
    const scoped = Object.assign(new Error('project not found'), { statusCode: 403 });
    expect(isDaytonaNotFound(scoped)).toBe(false);
  });
});

describe('withDaytonaRetry', () => {
  it('retries until success on transient 504s and returns the final value', async () => {
    let calls = 0;
    const onRetry = vi.fn();
    const result = await withDaytonaRetry(
      {
        method: 'test',
        retryOnAmbiguous: true,
        backoffMs: [1, 1, 1],
        attemptTimeoutMs: 1000,
        onRetry,
      },
      async () => {
        calls += 1;
        if (calls < 3) throw apiError('DaytonaError', 504);
        return 'ok';
      },
    );
    expect(result).toBe('ok');
    expect(calls).toBe(3);
    expect(onRetry).toHaveBeenCalledTimes(2);
    expect(onRetry.mock.calls[0]![0]).toMatch(/attempt 1 failed/);
    expect(onRetry.mock.calls[1]![0]).toMatch(/attempt 2 failed/);
  });

  it('does not retry on a 404 — surfaces the original typed error', async () => {
    let calls = 0;
    const original = apiError('NotFoundError', 404, 'NOT_FOUND');
    await expect(
      withDaytonaRetry(
        { method: 'test', retryOnAmbiguous: true, backoffMs: [1, 1, 1], onRetry: () => {} },
        async () => {
          calls += 1;
          throw original;
        },
      ),
    ).rejects.toBe(original);
    expect(calls).toBe(1);
  });

  it('does not retry on 504 when retryOnAmbiguous=false', async () => {
    let calls = 0;
    const original = apiError('DaytonaError', 504);
    await expect(
      withDaytonaRetry(
        { method: 'test', retryOnAmbiguous: false, backoffMs: [1, 1, 1], onRetry: () => {} },
        async () => {
          calls += 1;
          throw original;
        },
      ),
    ).rejects.toBe(original);
    expect(calls).toBe(1);
  });

  it('enforces per-attempt timeout, retries the synthetic timeout, surfaces it on exhaustion', async () => {
    let calls = 0;
    await expect(
      withDaytonaRetry(
        {
          method: 'test',
          retryOnAmbiguous: true,
          backoffMs: [1, 1],
          attemptTimeoutMs: 50,
          onRetry: () => {},
        },
        async () => {
          calls += 1;
          // Never resolves; the per-attempt timer fires.
          await new Promise(() => {});
        },
      ),
    ).rejects.toThrow(/per-attempt timeout after 50ms/);
    // backoffMs.length + 1 = 3 attempts
    expect(calls).toBe(3);
  });

  it('passes through the first-attempt result when no error', async () => {
    const onRetry = vi.fn();
    const result = await withDaytonaRetry(
      { method: 'test', retryOnAmbiguous: true, backoffMs: [1, 1, 1], onRetry },
      async () => 42,
    );
    expect(result).toBe(42);
    expect(onRetry).not.toHaveBeenCalled();
  });

  it('surfaces the original error after exhausting all retries', async () => {
    let calls = 0;
    const original = apiError('DaytonaError', 504);
    await expect(
      withDaytonaRetry(
        {
          method: 'test',
          retryOnAmbiguous: true,
          backoffMs: [1, 1],
          attemptTimeoutMs: 1000,
          onRetry: () => {},
        },
        async () => {
          calls += 1;
          throw original;
        },
      ),
    ).rejects.toBe(original);
    expect(calls).toBe(3);
  });
});
