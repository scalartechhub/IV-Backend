/**
 * Helper for auto-completing interviews that are still stuck in `in_progress`
 * after their configured duration (+ 5-minute grace buffer) has elapsed.
 * Invoked by the combined `checkExpiredSubscriptions` scheduled function.
 */

import { bootstrapApplication } from '../bootstrap';
import { ensureAdmin } from '../utils/callable-auth';
import { completeInterview } from '../services/interview.service';
import { logger } from '../shared/logger';

const DEFAULT_DURATION_MINUTES = 30;
const GRACE_BUFFER_MS = 5 * 60 * 1000;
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
    .select('userId', 'startedAt', 'createdAt', 'config', 'liveElapsedSec', 'durationSec')
    .limit(100)
    .get();

  if (snap.empty) {
    return;
  }

  const expiredDocs = snap.docs.filter((doc) => {
    const data = doc.data() || {};
    const userId = typeof data['userId'] === 'string' ? data['userId'].trim() : '';
    if (!userId) return false;

    const startMs = toMillis(data['startedAt']) ?? toMillis(data['createdAt']);
    if (!startMs) return false;

    const durationMinutes =
      Number(data['config']?.['durationMinutes']) > 0
        ? Number(data['config']['durationMinutes'])
        : DEFAULT_DURATION_MINUTES;

    return nowMs >= startMs + durationMinutes * 60 * 1000 + GRACE_BUFFER_MS;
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

    const maxDurationSec = durationMinutes * 60;
    const recordedElapsed = Number(data['liveElapsedSec']) || Number(data['durationSec']) || 0;
    const elapsedSec = Math.min(
      maxDurationSec,
      Math.max(1, recordedElapsed > 0 ? Math.floor(recordedElapsed) : maxDurationSec),
    );

    try {
      await completeInterview(userId, {
        interviewId: doc.id,
        transcriptSummary: '',
        durationSec: elapsedSec,
        endReason: 'time_expired',
      });
      completedCount += 1;
      logger.info('[autoCompleteStaleInterviews] Auto-completed expired interview', {
        interviewId: doc.id,
        userId,
        durationMinutes,
        elapsedSec,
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
