import type { Id } from '../_generated/dataModel';
import type { MutationCtx, QueryCtx } from '../_generated/server';

export interface UserStatsDelta {
  known?: number;
  learning?: number;
  ignored?: number;
  minedCards?: number;
}

export function statusToDelta(status: string, sign: 1 | -1): UserStatsDelta {
  if (status === 'known') return { known: sign };
  if (status === 'learning') return { learning: sign };
  if (status === 'ignored') return { ignored: sign };
  return {};
}

export async function getUserStats(ctx: QueryCtx | MutationCtx, userId: Id<'users'>) {
  const doc = await ctx.db
    .query('userStats')
    .withIndex('by_user', (q) => q.eq('userId', userId))
    .unique();

  const known = Math.max(0, doc?.knownCount ?? 0);
  const learning = Math.max(0, doc?.learningCount ?? 0);
  const ignored = Math.max(0, doc?.ignoredCount ?? 0);
  const minedCards = Math.max(0, doc?.minedCardsCount ?? 0);

  return {
    known,
    learning,
    ignored,
    total: known + learning + ignored,
    minedCards,
  };
}

export async function applyUserStatsDelta(
  ctx: MutationCtx,
  userId: Id<'users'>,
  delta: UserStatsDelta
): Promise<void> {
  const dk = delta.known ?? 0;
  const dl = delta.learning ?? 0;
  const di = delta.ignored ?? 0;
  const dm = delta.minedCards ?? 0;
  if (dk === 0 && dl === 0 && di === 0 && dm === 0) return;

  const existing = await ctx.db
    .query('userStats')
    .withIndex('by_user', (q) => q.eq('userId', userId))
    .unique();

  const now = Date.now();
  if (existing) {
    await ctx.db.patch(existing._id, {
      knownCount: Math.max(0, existing.knownCount + dk),
      learningCount: Math.max(0, existing.learningCount + dl),
      ignoredCount: Math.max(0, existing.ignoredCount + di),
      minedCardsCount: Math.max(0, existing.minedCardsCount + dm),
      updatedAt: now,
    });
    return;
  }

  await ctx.db.insert('userStats', {
    userId,
    knownCount: Math.max(0, dk),
    learningCount: Math.max(0, dl),
    ignoredCount: Math.max(0, di),
    minedCardsCount: Math.max(0, dm),
    updatedAt: now,
  });
}
