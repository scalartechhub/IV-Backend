/**
 * Completes interviews still `in_progress` once the allotted time has passed,
 * including sessions whose page was closed (`autoSettleAt`).
 * Own schedule — not the Razorpay subscription job.
 */

import { onSchedule } from 'firebase-functions/v2/scheduler';
import { bootstrapApplication } from '../bootstrap';
import { ensureAdmin } from '../utils/callable-auth';
import { settleInterviewWhenTimeExpires } from '../services/interview.service';
import { withTeamsAlert } from '../shared/with-teams-alert';
import { logger } from '../shared/logger';

export const autoCompleteStaleInterviews = onSchedule(
  {
    schedule: 'every 30 minutes',
    timeZone: 'UTC',
    region: 'us-central1',
    memory: '1GiB',
    timeoutSeconds: 300,
  },
  withTeamsAlert('autoCompleteStaleInterviews', async () => {
    await runAutoCompleteStaleInterviews();
  }),
);

const DEFAULT_DURATION_MINUTES = 30;
const MAX_PER_RUN = 25;

let bootstrapped = false;

function toMillis(value: unknown): number | null {
  if (!value) return null;
  if (value instanceof Date) return value.getTime();
  if (typeof (value as { toDate?: () => Date }).toDate === 'function') {
    const d = (value as { toDate: () => Date }).toDate();
    return Number.isNaN(d.getTime()) ? null : d.getTime();
  }
  if (typeof (value as { _seconds?: number; seconds?: number })._seconds === 'number') {
    return (value as { _seconds: number })._seconds * 1000;
  }
  if (typeof (value as { seconds?: number }).seconds === 'number') {
    return (value as { seconds: number }).seconds * 1000;
  }
  const parsed = new Date(value as string | number);
  return Number.isNaN(parsed.getTime()) ? null : parsed.getTime();
}

export async function runAutoCompleteStaleInterviews(): Promise<void> {
  const db = ensureAdmin();
  const nowMs = Date.now();

  const snap = await db
    .collection('interviews')
    .where('status', 'in', ['in_progress', 'in-progress'])
    .select(
      'userId',
      'startedAt',
      'createdAt',
      'config',
      'liveElapsedSec',
      'durationSec',
      'autoSettleAt',
    )
    .limit(100)
    .get();

  if (snap.empty) {
    return;
  }

  const expiredDocs = snap.docs.filter((doc) => {
    const data = doc.data() || {};
    const userId = typeof data['userId'] === 'string' ? data['userId'].trim() : '';
    if (!userId) return false;

    const autoSettleMs = toMillis(data['autoSettleAt']);
    if (autoSettleMs != null && nowMs >= autoSettleMs) return true;

    const startMs = toMillis(data['startedAt']) ?? toMillis(data['createdAt']);
    if (!startMs) return false;

    const durationMinutes =
      Number(data['config']?.['durationMinutes']) > 0
        ? Number(data['config']['durationMinutes'])
        : DEFAULT_DURATION_MINUTES;

    return nowMs >= startMs + durationMinutes * 60 * 1000;
  });

  if (expiredDocs.length === 0) {
    return;
  }

  if (!bootstrapped) {
    await bootstrapApplication();
    bootstrapped = true;
  }

  let completedCount = 0;

  for (const doc of expiredDocs) {
    if (completedCount >= MAX_PER_RUN) break;

    const data = doc.data() || {};
    const userId = String(data['userId']).trim();
    const durationMinutes =
      Number(data['config']?.['durationMinutes']) > 0
        ? Number(data['config']['durationMinutes'])
        : DEFAULT_DURATION_MINUTES;

    try {
      const settled = await settleInterviewWhenTimeExpires(userId, doc.id);
      if (settled.outcome === 'skipped' && settled.status === 'in_progress') {
        continue;
      }
      completedCount += 1;
      logger.info('[autoCompleteStaleInterviews] Settled expired interview', {
        interviewId: doc.id,
        userId,
        durationMinutes,
        outcome: settled.outcome,
        status: settled.status,
      });
    } catch (err) {
      logger.warn('[autoCompleteStaleInterviews] Failed to auto-complete interview', {
        interviewId: doc.id,
        userId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (completedCount > 0) {
    logger.info('[autoCompleteStaleInterviews] Sweep finished', {
      checked: snap.size,
      autoCompleted: completedCount,
    });
  }
}
