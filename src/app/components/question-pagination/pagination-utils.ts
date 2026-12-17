export type PaginationToken = number | 'ellipsis';

export function buildPaginationTokens(currentPage: number, totalPages: number): PaginationToken[] {
  if (totalPages <= 1) return [1];
  if (totalPages <= 7) {
    return Array.from({ length: totalPages }, (_, i) => i + 1);
  }

  const safeCurrent = Math.max(1, Math.min(currentPage, totalPages));
  const tokens: PaginationToken[] = [1];

  let start = Math.max(2, safeCurrent - 1);
  let end = Math.min(totalPages - 1, safeCurrent + 1);

  if (safeCurrent <= 3) {
    start = 2;
    end = 4;
  } else if (safeCurrent >= totalPages - 2) {
    start = totalPages - 3;
    end = totalPages - 1;
  }

  if (start > 2) {
    tokens.push('ellipsis');
  }
  for (let p = start; p <= end; p++) {
    tokens.push(p);
  }
  if (end < totalPages - 1) {
    tokens.push('ellipsis');
  }

  tokens.push(totalPages);
  return tokens;
}
