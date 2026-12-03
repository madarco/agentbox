import { describe, expect, it } from 'vitest';
import { mergeOwnerStamp, ownerStampOf, registrationFromRecord } from '../src/index.js';

describe('ownerStampOf', () => {
  it('keeps well-formed ids and drops the rest', () => {
    expect(ownerStampOf({ ownerUserId: 'u-a', createdByUserId: 'u-b' })).toEqual({
      ownerUserId: 'u-a',
      createdByUserId: 'u-b',
    });
    expect(ownerStampOf({ ownerUserId: '', createdByUserId: 7 })).toEqual({});
    expect(ownerStampOf({ ownerUserId: 'x'.repeat(129) })).toEqual({});
    expect(ownerStampOf(undefined)).toEqual({});
  });
});

describe('mergeOwnerStamp', () => {
  it('keeps a stored owner over an incoming one', () => {
    expect(mergeOwnerStamp({ ownerUserId: 'u-x' }, { ownerUserId: 'u-a' })).toEqual({
      ownerUserId: 'u-a',
    });
  });
  it("fills a missing creator from a stamp naming the same owner, never another owner's", () => {
    expect(
      mergeOwnerStamp({ ownerUserId: 'u-a', createdByUserId: 'u-b' }, { ownerUserId: 'u-a' }),
    ).toEqual({ ownerUserId: 'u-a', createdByUserId: 'u-b' });
    expect(
      mergeOwnerStamp({ ownerUserId: 'u-x', createdByUserId: 'u-b' }, { ownerUserId: 'u-a' }),
    ).toEqual({ ownerUserId: 'u-a' });
  });
  it('takes the incoming one when nothing is stored', () => {
    expect(mergeOwnerStamp({ ownerUserId: 'u-x', createdByUserId: 'u-y' }, undefined)).toEqual({
      ownerUserId: 'u-x',
      createdByUserId: 'u-y',
    });
  });
});

describe('registrationFromRecord', () => {
  it('carries the owner stamp, so a re-register sends it', () => {
    expect(registrationFromRecord({ ownerUserId: 'u-a', createdByUserId: 'u-b' })).toMatchObject({
      ownerUserId: 'u-a',
      createdByUserId: 'u-b',
    });
    expect(registrationFromRecord({})).not.toHaveProperty('ownerUserId');
  });
});
