// Server RAM only. Call ONLY after fresh JWT, registry and RLS checks.
// Responses stay private/no-store; nothing is published or persisted to disk.
export function createImageByteCache({
  ttlMs = 60000,
  maxBytes = 16 * 1024 * 1024,
  maxEntryBytes = 4 * 1024 * 1024,
  maxEntries = 128,
  now = Date.now,
} = {}) {
  const entries = new Map(),
    pending = new Map();
  let bytes = 0;
  function remove(id) {
    const e = entries.get(id);
    if (e) {
      bytes -= e.value.image.byteLength;
      entries.delete(id);
    }
  }
  return {
    async read(id, load) {
      const time = now();
      for (const [key, e] of entries) if (e.expiresAt <= time) remove(key);
      const hit = entries.get(id);
      if (hit) {
        entries.delete(id);
        entries.set(id, hit);
        return hit.value;
      }
      if (pending.has(id)) return pending.get(id);
      const run = (async () => {
        const value = await load(),
          size = value.image.byteLength;
        if (size > 0 && size <= maxEntryBytes && size <= maxBytes) {
          while (
            entries.size &&
            (bytes + size > maxBytes || entries.size >= maxEntries)
          )
            remove(entries.keys().next().value);
          entries.set(id, { value, expiresAt: now() + ttlMs });
          bytes += size;
        }
        return value;
      })();
      if (pending.size < maxEntries) pending.set(id, run);
      try {
        return await run;
      } finally {
        if (pending.get(id) === run) pending.delete(id);
      }
    },
  };
}
