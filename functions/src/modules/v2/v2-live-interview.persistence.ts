/**
 * Mid-call Firestore persistence for v2 live interviews — conversation, timer, resume state.
 */

import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { randomUUID } from 'crypto';
import type {
  InterviewCodeSnippet,
  InterviewConversationMessage,
  InterviewConversationRole,
  InterviewDoc,
} from '../../interfaces/interview.interface';
import { AppError } from '../../shared/utils';
import { logger } from '../../shared/logger';
import { ensureAdmin } from '../../utils/callable-auth';
import { interviewRef } from '../../utils/firestore-refs';
import { sanitizeLiveTranscript } from '../../shared/utils/live-transcript';

export type V2LiveResumeMode = 'fresh' | 'await_candidate' | 'generate_next';

const MAX_CONVERSATION_MESSAGES = 200;
/** Soft cap for Firestore docs; large enough that long spoken answers are not truncated in practice. */
const MAX_MESSAGE_CHARS = 20_000;

const clampMessage = (text: string): string =>
  sanitizeLiveTranscript(text).slice(0, MAX_MESSAGE_CHARS);

const timestampMs = (value?: unknown): number | null => {
  if (!value) return null;
  if (typeof (value as any).toMillis === 'function') return (value as any).toMillis();
  if (typeof (value as any).getTime === 'function') return (value as any).getTime();
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof (value as any)._seconds === 'number') {
    return (value as any)._seconds * 1000 + Math.floor(((value as any)._nanoseconds ?? 0) / 1e6);
  }
  if (typeof (value as any).seconds === 'number') {
    return (value as any).seconds * 1000 + Math.floor(((value as any).nanoseconds ?? 0) / 1e6);
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return null;
};

const durationSecondsFor = (interview: Pick<InterviewDoc, 'config'>): number => {
  if (typeof interview.config?.durationMinutes === 'number' && interview.config.durationMinutes > 0) {
    return Math.floor(interview.config.durationMinutes * 60);
  }
  return 30 * 60;
};

export const computeRemainingSeconds = (
  interview: Pick<InterviewDoc, 'startedAt' | 'config' | 'remainingSeconds' | 'liveElapsedSec'>,
  nowMs = Date.now(),
): number => {
  const durationSeconds = durationSecondsFor(interview);

  const startedMs = timestampMs(interview.startedAt ?? null);
  if (startedMs != null) {
    const elapsedFromStart = Math.max(0, Math.floor((nowMs - startedMs) / 1000));
    const elapsedFromPersisted =
      typeof interview.liveElapsedSec === 'number' && interview.liveElapsedSec >= 0
        ? interview.liveElapsedSec
        : typeof interview.remainingSeconds === 'number' && interview.remainingSeconds >= 0
          ? Math.max(0, durationSeconds - interview.remainingSeconds)
          : 0;
    const elapsed = Math.max(elapsedFromStart, elapsedFromPersisted);
    return Math.max(0, durationSeconds - elapsed);
  }

  if (typeof interview.remainingSeconds === 'number' && interview.remainingSeconds >= 0) {
    return Math.min(durationSeconds, Math.floor(interview.remainingSeconds));
  }

  if (typeof interview.liveElapsedSec === 'number' && interview.liveElapsedSec >= 0) {
    return Math.max(0, durationSeconds - Math.floor(interview.liveElapsedSec));
  }

  return durationSeconds;
};

export const computeLiveElapsedSec = (
  interview: Pick<InterviewDoc, 'startedAt' | 'config' | 'remainingSeconds' | 'liveElapsedSec'>,
  nowMs = Date.now(),
): number => {
  const durationSeconds = durationSecondsFor(interview);
  const remaining = computeRemainingSeconds(interview, nowMs);
  return Math.max(0, Math.min(durationSeconds, durationSeconds - remaining));
};

const positiveDurationSec = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : null;

/**
 * Actual session length. Early quits must not inherit the planned allotment.
 * Uses the shortest positive sample among the client timer, stored elapsed
 * fields, and startedAt → completedAt (or now).
 */
export const resolveInterviewDurationSec = (
  interview: Pick<
    InterviewDoc,
    'startedAt' | 'completedAt' | 'config' | 'durationSec' | 'liveElapsedSec'
  >,
  clientSec?: number | null,
  nowMs = Date.now(),
): number => {
  const planned = durationSecondsFor(interview);
  const completedMs = timestampMs(interview.completedAt ?? null);
  // Open interviews keep the stored live timer. Wall clock to "now" is only
  // used when finishing, or after completedAt is already written.
  const endMs = completedMs ?? (clientSec != null ? nowMs : null);
  const startedMs = timestampMs(interview.startedAt ?? null);
  const wallSec =
    startedMs != null && endMs != null
      ? Math.max(0, Math.floor((endMs - startedMs) / 1000))
      : null;

  const samples = [
    positiveDurationSec(clientSec),
    positiveDurationSec(interview.durationSec),
    positiveDurationSec(interview.liveElapsedSec),
    wallSec != null && wallSec > 0 ? wallSec : null,
  ].filter((value): value is number => value != null);

  if (!samples.length) return 0;
  return Math.min(planned, Math.min(...samples));
};

export const resolveResumeMode = (
  interview: Pick<InterviewDoc, 'conversation' | 'lastSpeaker'>,
): V2LiveResumeMode => {
  const conversation = interview.conversation ?? [];
  if (!conversation.length) return 'fresh';
  if (interview.lastSpeaker === 'candidate') return 'generate_next';
  if (interview.lastSpeaker === 'assistant') return 'await_candidate';

  const last = conversation[conversation.length - 1];
  if (last?.role === 'candidate') return 'generate_next';
  if (last?.role === 'assistant') return 'await_candidate';
  return 'fresh';
};

export const formatConversationTranscript = (
  conversation: InterviewConversationMessage[] | undefined,
): string => {
  if (!conversation?.length) {
    return 'No conversation was captured during this session.';
  }
  return conversation
    .map((entry) => {
      const speaker = entry.role === 'assistant' ? 'Interviewer' : 'Candidate';
      if (entry.codeSnippet) {
        return (
          `${speaker} [CODE SNIPPET - ${entry.codeSnippet.language}]: ${entry.text}\n` +
          `\`\`\`${entry.codeSnippet.language}\n${entry.codeSnippet.code}\n\`\`\``
        );
      }
      return `${speaker}: ${entry.text}`;
    })
    .join('\n');
};

const assertConversationFitsDocument = (conversation: InterviewConversationMessage[]): void => {
  if (conversation.length > MAX_CONVERSATION_MESSAGES) {
    throw new AppError(
      409,
      'This interview has reached its transcript storage limit. Please finish the interview.',
    );
  }
};

const buildTimerPatch = (
  interview: InterviewDoc,
  now: Timestamp,
): { remainingSeconds: number; liveElapsedSec: number } => {
  const remainingSeconds = computeRemainingSeconds(
    {
      startedAt: interview.startedAt ?? now,
      config: interview.config,
      remainingSeconds: interview.remainingSeconds,
    },
    now.toMillis(),
  );
  const liveElapsedSec = Math.max(0, durationSecondsFor(interview) - remainingSeconds);
  return { remainingSeconds, liveElapsedSec };
};

/** Persist timer snapshot to Firestore (called on WS connect + periodic ticks). */
export const syncInterviewTimer = async (
  interviewId: string,
): Promise<{ remainingSeconds: number; liveElapsedSec: number }> => {
  const db = ensureAdmin();
  const ref = interviewRef(db, interviewId);

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new AppError(404, 'Interview not found.');

    const interview = snap.data() as InterviewDoc;
    if (interview.status === 'completed') {
      throw new AppError(400, 'This interview is already completed.');
    }

    const now = Timestamp.now();
    const timer = buildTimerPatch(interview, now);

    tx.update(ref, {
      ...timer,
      updatedAt: FieldValue.serverTimestamp(),
    });

    return timer;
  });
};

/** Marks interview in_progress and sets timer fields. Always syncs timer to Firestore. */
export const ensureInterviewLiveStarted = async (
  interviewId: string,
  markStarted = false,
): Promise<{ interview: InterviewDoc; created: boolean }> => {
  const db = ensureAdmin();
  const ref = interviewRef(db, interviewId);

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new AppError(404, 'Interview not found.');

    const interview = snap.data() as InterviewDoc;
    if (interview.status === 'completed') {
      throw new AppError(400, 'This interview is already completed.');
    }
    if (interview.status === 'abandoned' || interview.status === 'expired') {
      throw new AppError(400, 'This interview is no longer active.');
    }

    const now = Timestamp.now();
    const shouldStartTimer =
      markStarted ||
      Boolean(interview.startedAt) ||
      Boolean(interview.conversation?.length);
    const startedAt = shouldStartTimer ? (interview.startedAt ?? now) : null;
    const timer = startedAt
      ? buildTimerPatch({ ...interview, startedAt }, now)
      : {
          remainingSeconds:
            typeof interview.remainingSeconds === 'number' &&
            interview.remainingSeconds >= 0
              ? interview.remainingSeconds
              : durationSecondsFor(interview),
          liveElapsedSec:
            typeof interview.liveElapsedSec === 'number' &&
            interview.liveElapsedSec >= 0
              ? interview.liveElapsedSec
              : 0,
        };

    const patch: Partial<InterviewDoc> = {
      status: 'in_progress',
      ...(startedAt ? { startedAt } : {}),
      remainingSeconds: timer.remainingSeconds,
      liveElapsedSec: timer.liveElapsedSec,
      conversation: interview.conversation ?? [],
    };

    tx.update(ref, {
      ...patch,
      updatedAt: FieldValue.serverTimestamp(),
    });

    const created = !interview.startedAt && Boolean(startedAt);
    return {
      interview: { ...interview, ...patch, updatedAt: now },
      created,
    };
  });
};

export const appendAssistantTurn = async (
  interviewId: string,
  questionText: string,
  codeSnippet?: InterviewCodeSnippet,
): Promise<{
  conversation: InterviewConversationMessage[];
  lastSpeaker: InterviewConversationRole;
  remainingSeconds: number;
  liveElapsedSec: number;
  created: boolean;
  codeSnippetQuestionsAsked: number;
}> => {
  const messageText = clampMessage(questionText);
  if (!messageText) {
    throw new AppError(400, 'AI question text is empty.');
  }

  const db = ensureAdmin();
  const ref = interviewRef(db, interviewId);
  const messageId = `m-${randomUUID()}-a`;

  const result = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new AppError(404, 'Interview not found.');

    const interview = snap.data() as InterviewDoc;
    if (interview.status === 'completed') {
      throw new AppError(400, 'This interview is already completed.');
    }

    const now = Timestamp.now();
    const timer = buildTimerPatch(interview, now);
    const conversation = [...(interview.conversation ?? [])];
    const last = conversation[conversation.length - 1];
    const priorSnippetCount = interview.codeSnippetQuestionsAsked ?? 0;

    if (last?.role === 'assistant' && last.text === messageText) {
      tx.update(ref, {
        lastSpeaker: 'assistant',
        remainingSeconds: timer.remainingSeconds,
        liveElapsedSec: timer.liveElapsedSec,
        updatedAt: FieldValue.serverTimestamp(),
      });
      return {
        conversation,
        lastSpeaker: 'assistant' as const,
        remainingSeconds: timer.remainingSeconds,
        liveElapsedSec: timer.liveElapsedSec,
        created: false,
        codeSnippetQuestionsAsked: priorSnippetCount,
      };
    }

    let nextConversation: InterviewConversationMessage[];
    const created = true;
    // Only count a NEW snippet if the turn being replaced/appended didn't already carry one —
    // avoids double-counting when partial transcript updates re-persist the same turn.
    const isNewSnippet = Boolean(codeSnippet) && !last?.codeSnippet;
    const nextSnippetCount = isNewSnippet ? priorSnippetCount + 1 : priorSnippetCount;

    if (last?.role === 'assistant') {
      nextConversation = [
        ...conversation.slice(0, -1),
        {
          ...last,
          text: messageText,
          createdAt: now,
          ...(codeSnippet ? { codeSnippet } : {}),
        },
      ];
    } else {
      const message: InterviewConversationMessage = {
        id: messageId,
        role: 'assistant',
        text: messageText,
        createdAt: now,
        ...(codeSnippet ? { codeSnippet } : {}),
      };
      nextConversation = [...conversation, message];
    }

    assertConversationFitsDocument(nextConversation);

    const patch: Partial<InterviewDoc> = {
      status: 'in_progress',
      startedAt: interview.startedAt ?? now,
      conversation: nextConversation,
      lastSpeaker: 'assistant',
      remainingSeconds: timer.remainingSeconds,
      liveElapsedSec: timer.liveElapsedSec,
      ...(isNewSnippet ? { codeSnippetQuestionsAsked: nextSnippetCount } : {}),
    };

    tx.update(ref, {
      ...patch,
      updatedAt: FieldValue.serverTimestamp(),
    });

    return {
      conversation: nextConversation,
      lastSpeaker: 'assistant' as const,
      remainingSeconds: timer.remainingSeconds,
      liveElapsedSec: timer.liveElapsedSec,
      created,
      codeSnippetQuestionsAsked: nextSnippetCount,
    };
  });

  logger.info(
    `[v2-live-interview] assistant turn persisted interviewId=${interviewId} created=${result.created} messages=${result.conversation.length}` +
      (result.codeSnippetQuestionsAsked ? ` codeSnippetQuestionsAsked=${result.codeSnippetQuestionsAsked}` : ''),
  );
  return result;
};

export const appendCandidateTurn = async (
  interviewId: string,
  answerText: string,
): Promise<{
  conversation: InterviewConversationMessage[];
  lastSpeaker: InterviewConversationRole;
  remainingSeconds: number;
  liveElapsedSec: number;
  created: boolean;
}> => {
  const messageText = clampMessage(answerText);
  if (!messageText) {
    throw new AppError(400, 'Candidate answer text is empty.');
  }

  const db = ensureAdmin();
  const ref = interviewRef(db, interviewId);

  const result = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new AppError(404, 'Interview not found.');

    const interview = snap.data() as InterviewDoc;
    if (interview.status === 'completed') {
      throw new AppError(400, 'This interview is already completed.');
    }

    const now = Timestamp.now();
    const timer = buildTimerPatch(interview, now);
    const conversation = [...(interview.conversation ?? [])];
    const last = conversation[conversation.length - 1];

    if (last?.role === 'candidate' && last.text === messageText) {
      tx.update(ref, {
        lastSpeaker: 'candidate',
        remainingSeconds: timer.remainingSeconds,
        liveElapsedSec: timer.liveElapsedSec,
        updatedAt: FieldValue.serverTimestamp(),
      });
      return {
        conversation,
        lastSpeaker: 'candidate' as const,
        remainingSeconds: timer.remainingSeconds,
        liveElapsedSec: timer.liveElapsedSec,
        created: false,
      };
    }

    if (last?.role === 'candidate') {
      const nextConversation = [
        ...conversation.slice(0, -1),
        { ...last, text: messageText, createdAt: now },
      ];
      assertConversationFitsDocument(nextConversation);
      tx.update(ref, {
        conversation: nextConversation,
        lastSpeaker: 'candidate',
        remainingSeconds: timer.remainingSeconds,
        liveElapsedSec: timer.liveElapsedSec,
        updatedAt: FieldValue.serverTimestamp(),
      });
      return {
        conversation: nextConversation,
        lastSpeaker: 'candidate' as const,
        remainingSeconds: timer.remainingSeconds,
        liveElapsedSec: timer.liveElapsedSec,
        created: true,
      };
    }

    if (last?.role !== 'assistant') {
      throw new AppError(400, 'No active interviewer question to answer.');
    }

    const message: InterviewConversationMessage = {
      id: `m-${randomUUID()}-c`,
      role: 'candidate',
      text: messageText,
      createdAt: now,
    };

    const nextConversation = [...conversation, message];
    assertConversationFitsDocument(nextConversation);

    tx.update(ref, {
      conversation: nextConversation,
      lastSpeaker: 'candidate',
      remainingSeconds: timer.remainingSeconds,
      liveElapsedSec: timer.liveElapsedSec,
      updatedAt: FieldValue.serverTimestamp(),
    });

    return {
      conversation: nextConversation,
      lastSpeaker: 'candidate' as const,
      remainingSeconds: timer.remainingSeconds,
      liveElapsedSec: timer.liveElapsedSec,
      created: true,
    };
  });

  logger.info(
    `[v2-live-interview] candidate turn persisted interviewId=${interviewId} created=${result.created} messages=${result.conversation.length}`,
  );
  return result;
};

/**
 * Replace the short live caption with the transcript of the audio that was actually sent.
 * Finds the candidate line that stored `previousText`, even after the next question was saved.
 */
export const reviseCandidateAnswer = async (
  interviewId: string,
  previousText: string,
  nextText: string,
): Promise<{
  conversation: InterviewConversationMessage[];
  lastSpeaker: InterviewConversationRole;
  remainingSeconds: number;
  liveElapsedSec: number;
} | null> => {
  const messageText = clampMessage(nextText);
  const previous = clampMessage(previousText);
  if (!messageText || messageText === previous) return null;

  const db = ensureAdmin();
  const ref = interviewRef(db, interviewId);

  const result = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new AppError(404, 'Interview not found.');

    const interview = snap.data() as InterviewDoc;
    if (interview.status === 'completed') return null;

    const now = Timestamp.now();
    const timer = buildTimerPatch(interview, now);
    const conversation = [...(interview.conversation ?? [])];

    let index = -1;
    if (previous) {
      for (let i = conversation.length - 1; i >= 0; i--) {
        if (conversation[i].role === 'candidate' && conversation[i].text.trim() === previous) {
          index = i;
          break;
        }
      }
    } else {
      const last = conversation[conversation.length - 1];
      if (last?.role === 'candidate' && last.text.trim().length < 80 && last.text.trim().length < messageText.length) {
        index = conversation.length - 1;
      }
    }

    let nextConversation: InterviewConversationMessage[];
    if (index >= 0) {
      nextConversation = conversation.map((entry, entryIndex) =>
        entryIndex === index ? { ...entry, text: messageText, createdAt: now } : entry,
      );
    } else if (!previous && conversation[conversation.length - 1]?.role === 'assistant') {
      const last = conversation[conversation.length - 1];
      nextConversation = [
        ...conversation.slice(0, -1),
        {
          id: `m-${randomUUID()}-c`,
          role: 'candidate',
          text: messageText,
          createdAt: now,
        },
        last,
      ];
    } else if (!previous) {
      nextConversation = [
        ...conversation,
        {
          id: `m-${randomUUID()}-c`,
          role: 'candidate',
          text: messageText,
          createdAt: now,
        },
      ];
    } else {
      return null;
    }

    assertConversationFitsDocument(nextConversation);
    tx.update(ref, {
      conversation: nextConversation,
      lastSpeaker: nextConversation[nextConversation.length - 1]?.role === 'assistant'
        ? 'assistant'
        : 'candidate',
      remainingSeconds: timer.remainingSeconds,
      liveElapsedSec: timer.liveElapsedSec,
      updatedAt: FieldValue.serverTimestamp(),
    });

    return {
      conversation: nextConversation,
      lastSpeaker: (nextConversation[nextConversation.length - 1]?.role ?? 'candidate') as InterviewConversationRole,
      remainingSeconds: timer.remainingSeconds,
      liveElapsedSec: timer.liveElapsedSec,
    };
  });

  if (!result) return null;
  logger.info(
    `[v2-live-interview] candidate answer revised interviewId=${interviewId} messages=${result.conversation.length}`,
  );
  return result;
};

/** Wait for queued live-session writes before disconnect (best-effort). */
export const awaitPersistQueue = (queue: Promise<void>): Promise<void> =>
  queue.catch(() => undefined);
