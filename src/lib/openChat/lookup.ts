// Coalesce simultaneous indexed reads, never retain user data between turns.
// Detach the batch before awaiting Mongo so later joins get a fresh snapshot.
export function batchById<T extends { _id: unknown }>(
  read: (ids: string[]) => Promise<T[]>,
) {
  type Request = { id: string; resolve: (value: T | null) => void; reject: (error: unknown) => void };
  let pending: Request[] = [];
  async function flush(batch: Request[]) {
    try {
      const ids = [...new Set(batch.map(r => r.id))];
      const rows = new Map((await read(ids)).map(row => [String(row._id), row]));
      for (const request of batch) request.resolve(rows.get(request.id) ?? null);
    } catch (error) {
      for (const request of batch) request.reject(error);
    }
  }
  return (id: string) => new Promise<T | null>((resolve, reject) => {
    const batch = pending;
    if (!batch.length) {
      setImmediate(() => {
        if (pending === batch) pending = [];
        void flush(batch);
      });
    }
    batch.push({ id, resolve, reject });
    if (batch.length === 96) pending = [];
  });
}
