/**
 * One interviewer reply per candidate turn.
 * A second model turn while the candidate still owes an answer is dropped.
 * A blank turn never opens the microphone. Spoken feedback is the reply;
 * a follow-up that only tells the next question is not requested.
 */
export type AiTurnDecision =
  | { action: 'drop' }
  | { action: 'ignore_empty' }
  | { action: 'correct_wrap' }
  | { action: 'deliver'; awaitAnswer: boolean };

export const decideAiTurn = (input: {
  text: string;
  /** Candidate has not submitted, or is still speaking. Another interviewer turn must not go out. */
  suppressed: boolean;
  firstSignalReceived: boolean;
  awaitingReply: boolean;
  looksLikeQuestion: boolean;
  timeWrapSent: boolean;
  prematureWrap: boolean;
  canPrompt: boolean;
}): AiTurnDecision => {
  if (input.suppressed) return { action: 'drop' };

  const text = input.text.trim();
  if (!text) {
    if (!input.firstSignalReceived || input.awaitingReply) return { action: 'ignore_empty' };
    return { action: 'deliver', awaitAnswer: false };
  }

  if (input.prematureWrap && input.canPrompt) return { action: 'correct_wrap' };

  if (input.looksLikeQuestion || input.awaitingReply) {
    return { action: 'deliver', awaitAnswer: true };
  }

  return { action: 'deliver', awaitAnswer: false };
};
