import { describe, expect, it } from 'vitest';
import { classifyApiError, leadingHttpStatus } from '../src/history/api-errors.js';

describe('classifyApiError', () => {
  it('keeps the plan limit apart from throttling', () => {
    expect(classifyApiError({ status: 429, text: 'usage_limit_reached' })).toBe('plan-limit');
    expect(classifyApiError({ status: 429, text: 'Too many requests' })).toBe('rate-limit');
    expect(classifyApiError({ type: 'rate_limit_error' })).toBe('rate-limit');
    for (const text of [
      '5-hour limit reached ∙ resets 3pm',
      'Weekly limit reached ∙ resets Mon 9am',
      'Opus weekly limit reached',
      'Session limit reached',
    ]) {
      expect(classifyApiError({ text })).toBe('plan-limit');
    }
    expect(
      classifyApiError({ status: 429, text: 'Rate limit reached for gpt-x in organization' }),
    ).toBe('rate-limit');
  });

  it('reads the type before the status, the status before the text', () => {
    expect(classifyApiError({ status: 503, type: 'overloaded_error' })).toBe('overloaded');
    expect(classifyApiError({ status: 529 })).toBe('overloaded');
    expect(classifyApiError({ status: 502, text: 'whatever' })).toBe('server-error');
    expect(classifyApiError({ status: 401 })).toBe('auth');
    expect(classifyApiError({ status: 400, text: 'prompt is too long' })).toBe('invalid-request');
  });

  it('classifies connection errors and timeouts by code or text', () => {
    expect(classifyApiError({ code: 'ECONNRESET' })).toBe('connection');
    expect(classifyApiError({ text: 'fetch failed' })).toBe('connection');
    expect(classifyApiError({ text: 'Request timed out.' })).toBe('timeout');
    expect(classifyApiError({ code: 'ETIMEDOUT' })).toBe('timeout');
    expect(classifyApiError({})).toBe('unknown');
  });

  it('reads a leading status', () => {
    expect(leadingHttpStatus('429 {"type":"error"}')).toBe(429);
    expect(leadingHttpStatus('API Error: 500 oops')).toBe(500);
    expect(leadingHttpStatus('no status')).toBeUndefined();
  });
});
