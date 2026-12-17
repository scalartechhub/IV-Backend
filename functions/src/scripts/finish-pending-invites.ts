/**
 * Repair tool for candidateInvites left pending after the allotted duration.
 * The live interview server and the 10-minute scheduled job already complete
 * these sessions and generate the report. Run this only when a row is still pending:
 *
 *   npm run finish-pending-invites
 */
import { bootstrapApplication } from '../bootstrap';
import { firestoreConfigService } from '../config/firestore-config.service';
import type { InterviewDoc } from '../interfaces/interview.interface';
import { settleInterviewWhenTimeExpires } from '../services/interview.service';
import { ensureAdmin } from '../utils/callable-auth';

const PENDING = ['STARTED', 'IN_PROGRESS', 'PENDING'];

function toMillis(value: unknown): number | null {
  if (!value) return null;
  if (typeof (value as { toDate?: () => Date }).toDate === 'function') {
    const date = (value as { toDate: () => Date }).toDate();
    return Number.isNaN(date.getTime()) ? null : date.getTime();
  }
  if (typeof (value as { _seconds?: number })._seconds === 'number') {
    return (value as { _seconds: number })._seconds * 1000;
  }
  if (typeof (value as { seconds?: number }).seconds === 'number') {
    return (value as { seconds: number }).seconds * 1000;
  }
  return null;
}

async function main(): Promise<void> {
  await bootstrapApplication();
  const db = ensureAdmin();
  const now = Date.now();
  let finished = 0;
  let failed = 0;

  for (const status of PENDING) {
    const snap = await db.collection('candidateInvites').where('status', '==', status).get();
    for (const doc of snap.docs) {
      const invite = doc.data();
      const interviewId = String(invite.interviewId || invite.interviewSessionId || '').trim();
      if (!interviewId) continue;
      const ivSnap = await db.collection('interviews').doc(interviewId).get();
      if (!ivSnap.exists) continue;
      const interview = ivSnap.data() as InterviewDoc;
      if (interview.status === 'completed' || interview.status === 'expired' || interview.status === 'abandoned') {
        continue;
      }
      const userId = typeof interview.userId === 'string' ? interview.userId.trim() : '';
      if (!userId) continue;
      const minutes =
        typeof interview.config?.durationMinutes === 'number' && interview.config.durationMinutes > 0
          ? interview.config.durationMinutes
          : 30;
      const startedMs =
        toMillis(interview.startedAt) ?? toMillis(invite.startedAt) ?? toMillis((interview as { createdAt?: unknown }).createdAt);
      const timeUp = startedMs != null && now >= startedMs + minutes * 60 * 1000;
      if (!timeUp) continue;

      try {
        const settled = await settleInterviewWhenTimeExpires(userId, interviewId);
        const freshInvite = await doc.ref.get();
        const freshInterview = await db.collection('interviews').doc(interviewId).get();
        const interviewData = freshInterview.data() as InterviewDoc | undefined;
        console.log(
          JSON.stringify({
            inviteId: doc.id,
            interviewId,
            outcome: settled.outcome,
            interviewStatus: interviewData?.status ?? settled.status,
            inviteStatus: freshInvite.data()?.status ?? null,
            reportId: interviewData?.reportId ?? null,
            score: interviewData?.results?.overallScore ?? null,
          }),
        );
        finished += 1;
      } catch (error) {
        failed += 1;
        console.error(
          JSON.stringify({
            inviteId: doc.id,
            interviewId,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    }
  }

  console.log(JSON.stringify({ finished, failed }));
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => {
    firestoreConfigService.stopRealtimeListener();
    setTimeout(() => process.exit(process.exitCode ?? 0), 250);
  });
