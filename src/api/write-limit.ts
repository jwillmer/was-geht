/**
 * How fast one account may write.
 *
 * A bucket of `burst` writes that refills at `perSecond`. The burst has to stay well above 100:
 * a phone that was offline sends up to 100 parked entries at once (`public/js/api.js`), and it
 * drops one that is refused. In memory, one process; a restart hands everybody a full bucket.
 */
export function writeLimiter({ burst = 300, perSecond = 1 }: { burst?: number; perSecond?: number } = {}) {
  const buckets = new Map<number, { left: number; at: number }>();
  const fullAfterMs = (burst / perSecond) * 1000;

  /** Seconds this account has to wait, or 0 when the write may go ahead (and is counted). */
  return (userId: number, now: number): number => {
    let bucket = buckets.get(userId);
    if (bucket === undefined) {
      // One that has had time to refill says nothing any more.
      if (buckets.size >= 1_000) {
        for (const [id, b] of buckets) if (now - b.at >= fullAfterMs) buckets.delete(id);
      }
      buckets.set(userId, (bucket = { left: burst, at: now }));
    }
    bucket.left = Math.min(burst, bucket.left + (Math.max(0, now - bucket.at) / 1000) * perSecond);
    bucket.at = now;
    if (bucket.left < 1) return Math.max(1, Math.ceil((1 - bucket.left) / perSecond));
    bucket.left -= 1;
    return 0;
  };
}
