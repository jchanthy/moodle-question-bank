import { describe, it, expect } from 'vitest';
import { buildPaginationTokens } from './pagination-utils';

describe('buildPaginationTokens', () => {
  it('returns [1] when totalPages is 1 or less', () => {
    expect(buildPaginationTokens(1, 1)).toEqual([1]);
    expect(buildPaginationTokens(1, 0)).toEqual([1]);
  });

  it('returns all pages without ellipsis when totalPages <= 7', () => {
    expect(buildPaginationTokens(1, 5)).toEqual([1, 2, 3, 4, 5]);
    expect(buildPaginationTokens(4, 7)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it('renders trailing ellipsis near the start of a large list', () => {
    expect(buildPaginationTokens(1, 112)).toEqual([1, 2, 3, 4, 'ellipsis', 112]);
    expect(buildPaginationTokens(3, 112)).toEqual([1, 2, 3, 4, 'ellipsis', 112]);
  });

  it('renders both ellipses in the middle of a large list', () => {
    expect(buildPaginationTokens(50, 112)).toEqual([1, 'ellipsis', 49, 50, 51, 'ellipsis', 112]);
  });

  it('renders leading ellipsis near the end of a large list', () => {
    expect(buildPaginationTokens(110, 112)).toEqual([1, 'ellipsis', 109, 110, 111, 112]);
    expect(buildPaginationTokens(112, 112)).toEqual([1, 'ellipsis', 109, 110, 111, 112]);
  });
});
