import { BadInputError } from 'service-surfaces-host';

const LARGEST_PAGE = 100;
const LARGEST_POSITION = 2n ** 63n - 1n;

export interface PageArgs {
  first?: number | null;
  after?: string | null;
}

/** Which rows a query finds: one by its ID, or those after a position. */
export interface Range {
  id?: string | null;
  after?: string;
  limit?: number;
}

/**
 * One page of what `find` finds, in the order of its rows' positions. A
 * cursor is the last row's position, so it still works once that row is gone.
 */
export async function page<Row extends { position: string }>(
  { first, after }: PageArgs,
  find: (range: { after: string; limit: number }) => Promise<Row[]>,
): Promise<{ items: Row[]; next: string | null }> {
  if (first != null && first < 1) throw new BadInputError('`first` has to be at least 1.');
  if (after != null && (!/^[1-9][0-9]{0,18}$/.test(after) || BigInt(after) > LARGEST_POSITION)) {
    throw new BadInputError("`after` isn't the `next` of a page.");
  }
  const size = Math.min(first ?? LARGEST_PAGE, LARGEST_PAGE);
  // One more than the page holds, to learn whether another page follows.
  const found = await find({ after: after ?? '0', limit: size + 1 });
  const items = found.slice(0, size);
  return { items, next: found.length > size ? items.at(-1)!.position : null };
}
