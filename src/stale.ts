export const STALE_AFTER_MS = 30 * 60 * 1000;
export const stalePredicate = `c.status='progress' AND c.updated_at<=now()-${STALE_AFTER_MS}*interval '1 millisecond'`;
