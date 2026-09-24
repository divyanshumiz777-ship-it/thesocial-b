/**
 * Lets a query run alongside an authorization/existence check without its
 * failure pre-empting that check.
 *
 * Resolves to an accessor that returns the query's result — or rethrows its
 * error — only when the caller invokes it, which callers do after their
 * checks pass. So a request that fails a check still gets the 403/404/400 it
 * always got (e.g. a malformed id that passes ObjectId.isValid but fails the
 * query cast), never a 500 from a read that used to run only after the check.
 * The returned promise itself never rejects, so it's safe inside Promise.all.
 */
export function deferFailure<T>(query: PromiseLike<T>): Promise<() => T> {
  return Promise.resolve(query).then(
    (value) => () => value,
    (error) => () => {
      throw error;
    }
  );
}
