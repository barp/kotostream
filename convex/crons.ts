import { cronJobs } from 'convex/server';
import { internal } from './_generated/api';

const crons = cronJobs();

// Prune unused translation cache entries older than 90 days every Sunday at 03:00 UTC
crons.weekly(
  'prune-stale-translation-cache',
  { dayOfWeek: 'sunday', hourUTC: 3, minuteUTC: 0 },
  internal.internal.pruneTranslationCache,
  { olderThanMs: 90 * 24 * 60 * 60 * 1000 }
);

export default crons;
