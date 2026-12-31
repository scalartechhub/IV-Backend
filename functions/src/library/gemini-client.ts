/**
 * Thin Gemini client shared by Cloud Functions (text scoring / resume / roadmap) and the
 * v2 live-interview WebSocket bridge (modules/v2/live-interview-ws.ts).
 */

import { GoogleGenAI, Modality, ThinkingLevel, type FunctionDeclaration } from '@google/genai';
import { firestoreConfigService } from '../config/firestore-config.service';
import { TRANSCRIBE_ANSWER_PROMPT } from '../prompts/interview/transcription.prompt';

import { AppError, parseModelJson } from '../shared/utils';

/** Dynamic model getters: Fetched strictly from Firestore config/genai document or process.env */
export function getDefaultModel(): string {
  const model = (
    firestoreConfigService.getGenAIConfig().model ||
    process.env.GEMINI_MODEL ||
    ''
  ).trim();
  if (!model) {
    throw new AppError(
      503,
      'Gemini AI model is not configured. Please set the "model" field in Firestore collection "config", document "genai" (e.g. "gemini-3.6-flash").',
    );
  }
  return model;
}

export function getResumeModel(): string {
  const resumeModel = (
    firestoreConfigService.getGenAIConfig().resumeModel ||
    process.env.RESUME_GEMINI_MODEL ||
    ''
  ).trim();
  return resumeModel || getDefaultModel();
}

export function getDefaultLiveModel(): string {
  const liveModel = (
    firestoreConfigService.getGenAIConfig().liveModel ||
    process.env.GEMINI_LIVE_MODEL ||
    ''
  ).trim();
  if (!liveModel) {
    throw new AppError(
      503,
      'Gemini Live model is not configured. Please set the "liveModel" field in Firestore collection "config", document "genai" (e.g. "gemini-2.5-flash-native-audio-preview-12-2025").',
    );
  }
  return liveModel;
}

export const RESUME_GEMINI_MODEL = 'RESUME_GEMINI_MODEL';

/** Gemini 2.5 Flash accepts budget 0. Gemini 2.0 rejects thinkingConfig with HTTP 400. */
function thinkingConfigFor(
  model: string,
): { thinkingConfig?: { thinkingBudget: number } | { thinkingLevel: ThinkingLevel } } {
  if (/gemini-2\.5-(flash|lite)/i.test(model)) {
    return { thinkingConfig: { thinkingBudget: 0 } };
  }
  if (/gemini-3(?:\.\d+)?-(?:flash|lite)/i.test(model)) {
    return { thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL } };
  }
  return {};
}

function geminiErrorStatus(err: unknown): number {
  const status = Number((err as { status?: unknown })?.status);
  return Number.isFinite(status) ? status : 0;
}

function geminiErrorText(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return String(err ?? '');
}

function shortGeminiReason(status: number, message: string): string {
  const clean = message
    .replace(/AIza[0-9A-Za-z\-_]{10,}/g, '[key]')
    .replace(/AQ\.[0-9A-Za-z\-_]{10,}/g, '[key]')
    .replace(/\s+/g, ' ')
    .trim();
  const embedded = clean.match(/"message"\s*:\s*"((?:\\.|[^"\\])*)"/);
  const text = (embedded?.[1] || clean).replace(/\\n/g, ' ').slice(0, 180);
  const codeFromBody = Number(clean.match(/"code"\s*:\s*(\d+)/)?.[1] || 0);
  const code = status || codeFromBody;
  const lower = `${clean} ${text}`.toLowerCase();
  const isQuotaError = code === 429 || /resource_exhausted|exceeded your current quota|quota/i.test(lower);
  const isTrueCreditsDepleted =
    code === 402 ||
    (!isQuotaError && /prepayment credits|credits are depleted|credit balance|insufficient credit|payment required/.test(lower));
  if (isTrueCreditsDepleted) {
    return `402 credits depleted — ${text}`;
  }
  if (code === 404 || /not_found|no longer available|is not found/.test(lower)) {
    return `404 model not found — ${text}`;
  }
  if (isQuotaError) {
    return `429 quota — ${text}`;
  }
  if (code === 401 || /unauthenticated|api_key_invalid|invalid authentication credentials/.test(lower)) {
    return `401 invalid API key — ${text}`;
  }
  if (code === 503 || code === 500 || code === 504 || /unavailable|high demand|overloaded/.test(lower)) {
    return `${code || 503} unavailable — ${text}`;
  }
  return code ? `${code} — ${text}` : text.slice(0, 180);
}

function geminiAppError(statusCode: number, message: string, attempts: string[]): AppError {
  const error = new AppError(statusCode, message);
  if (attempts.length) error.detail = attempts.join('\n');
  return error;
}

/** Models that just returned 429 are skipped so the next request does not wait on them. */
const quotaCooldownUntil = new Map<string, number>();
const QUOTA_COOLDOWN_MS = 10 * 60 * 1000;

function isQuotaLimited(message: string): boolean {
  return /429|RESOURCE_EXHAUSTED|exceeded your current quota/i.test(message);
}

function rememberQuotaLimit(model: string): void {
  quotaCooldownUntil.set(model, Date.now() + QUOTA_COOLDOWN_MS);
}

function isQuotaCoolingDown(model: string): boolean {
  const until = quotaCooldownUntil.get(model) ?? 0;
  if (until <= Date.now()) {
    quotaCooldownUntil.delete(model);
    return false;
  }
  return true;
}

let client: GoogleGenAI | null = null;
let currentApiKey: string | null = null;

/** Shared GoogleGenAI client, reused by text generation and the v2 live WS bridge. */
export function getClient(): GoogleGenAI {
  const config = firestoreConfigService.getGenAIConfig();
  const apiKey = (config.apiKey || process.env.GEMINI_API_KEY || '').trim();

  if (!apiKey) {
    throw new AppError(
      503,
      'GEMINI_API_KEY is not configured. Please set a valid Google AI Studio API key in Firestore collection "config", document "genai".',
    );
  }

  if (!client || currentApiKey !== apiKey) {
    currentApiKey = apiKey;
    client = new GoogleGenAI({ apiKey });
  }

  return client;
}

export function getFallbackModels(): string[] {
  const configured = firestoreConfigService.getGenAIConfig().fallbackModels;
  if (Array.isArray(configured) && configured.length > 0) {
    return configured;
  }
  return [];
}

const MAX_JSON_OUTPUT_TOKENS = 16384;

interface GeneratedContent {
  text?: string;
  candidates?: Array<{
    finishReason?: string;
    content?: { parts?: Array<{ text?: string; thought?: boolean }> };
  }>;
}

/** Prefer answer text. Thought parts are not JSON and make parse fail with 502. */
function readGeneratedText(result: GeneratedContent): string {
  const parts = result.candidates?.[0]?.content?.parts ?? [];
  const fromParts = parts
    .filter((part) => part.text && part.thought !== true)
    .map((part) => part.text ?? '')
    .join('')
    .trim();
  if (fromParts) return fromParts;
  try {
    return (result.text ?? '').trim();
  } catch {
    return '';
  }
}

/**
 * Generate structured JSON from a system + user prompt pair using the models configured
 * in Firestore `config/genai` (`model` / `resumeModel`, then `fallbackModels`).
 */
export async function generateJson<T>(params: {
  systemInstruction: string;
  userPrompt: string;
  model?: string;
  temperature?: number;
  maxOutputTokens?: number;
}): Promise<T> {
  const rawModel =
    !params.model || params.model === 'RESUME_GEMINI_MODEL'
      ? params.model === 'RESUME_GEMINI_MODEL'
        ? getResumeModel()
        : getDefaultModel()
      : params.model;
  const primaryModel = /gemini-/i.test(rawModel) ? rawModel : getDefaultModel();
  const fallbacks = getFallbackModels();

  const modelsToTry = [
    primaryModel,
    ...fallbacks.filter((model) => model !== primaryModel),
  ].filter((model, index, list) => Boolean(model) && list.indexOf(model) === index);
  const readyModels = modelsToTry.filter((model) => !isQuotaCoolingDown(model));
  const models = readyModels.length > 0 ? readyModels : modelsToTry;

  let lastErr: unknown = null;
  const attempts: string[] = [];

  for (const model of models) {
    let tokenBudget = Math.min(
      Math.max(params.maxOutputTokens ?? 8192, 1024),
      MAX_JSON_OUTPUT_TOKENS,
    );
    let omitThinking = false;
    for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const result = await getClient().models.generateContent({
        model,
        contents:
          attempt === 0
            ? params.userPrompt
            : `${params.userPrompt}\n\nReturn one complete JSON value and nothing else.`,
        config: {
          systemInstruction: params.systemInstruction,
          temperature: attempt === 0 ? (params.temperature ?? 0.2) : 0,
          maxOutputTokens: tokenBudget,
          responseMimeType: 'application/json',
          // One attempt. The SDK otherwise waits on Retry-After before our fallback can run.
          httpOptions: { retryOptions: { attempts: 1 } },
          // Thinking tokens delay the first JSON byte and can cut the answer off mid-string.
          ...(omitThinking ? {} : thinkingConfigFor(model)),
        },
      });

      const raw = readGeneratedText(result);
      const finishReason = String(result.candidates?.[0]?.finishReason ?? '');
      if (!raw) {
        throw new AppError(502, 'AI returned an empty response. Please try again.');
      }

      const parsed = parseModelJson<T>(raw);
      if (finishReason === 'MAX_TOKENS' && attempt === 0 && tokenBudget < MAX_JSON_OUTPUT_TOKENS) {
        tokenBudget = Math.min(tokenBudget * 2, MAX_JSON_OUTPUT_TOKENS);
        console.warn(
          `[gemini-client] Model "${model}" truncated JSON at ${tokenBudget / 2} tokens, retrying with ${tokenBudget}.`,
        );
        continue;
      }
      return parsed;
    } catch (err: unknown) {
      lastErr = err;
      const msg = geminiErrorText(err);
      const status = geminiErrorStatus(err);
      attempts.push(`${model} attempt ${attempt + 1}: ${shortGeminiReason(status, msg)}`);
      console.warn(
        `[gemini-client] Model "${model}" attempt ${attempt + 1} failed (${status || 'n/a'}): ${msg.slice(0, 180)}`,
      );

      if (err instanceof AppError) {
        if (err.statusCode === 502 && attempt === 0) {
          tokenBudget = Math.min(Math.max(tokenBudget * 2, 8192), MAX_JSON_OUTPUT_TOKENS);
          console.warn(
            `[gemini-client] Model "${model}" returned unreadable JSON, retrying with a larger limit...`,
          );
          continue;
        }
        if (err.statusCode === 502 && model !== models[models.length - 1]) {
          console.warn(
            `[gemini-client] Model "${model}" returned unreadable JSON, retrying with fallback model...`,
          );
          break;
        }
        if (attempts.length) err.detail = attempts.join('\n');
        throw err;
      }

      if (
        msg.includes('401') ||
        msg.includes('UNAUTHENTICATED') ||
        msg.includes('ACCESS_TOKEN_TYPE_UNSUPPORTED') ||
        msg.includes('invalid authentication credentials') ||
        msg.includes('API_KEY_INVALID')
      ) {
        client = null;
        currentApiKey = null;
        firestoreConfigService.clearCache();

        throw geminiAppError(
          401,
          'Gemini API Authentication Failed: The API key in Firestore (config/genai) or .env is invalid, unauthorized, or expired. Please set a valid Google AI Studio Key (starting with AIzaSy...) at https://aistudio.google.com/app/apikey and update Firestore collection "config", document "genai".',
          attempts,
        );
      }

      const isParseError =
        (err instanceof Error && err.name === 'SyntaxError') ||
        msg.includes('Unexpected non-whitespace character after JSON') ||
        msg.includes('Unexpected token') ||
        msg.includes('is not valid JSON');

      if (isParseError && model !== models[models.length - 1]) {
        console.warn(
          `[gemini-client] Model "${model}" returned invalid JSON, retrying with fallback model...`,
        );
        break;
      }

      if (isParseError) {
        throw geminiAppError(
          502,
          'AI returned a response we could not read. Please try again.',
          attempts,
        );
      }

      const isNotFound =
        msg.includes('404') ||
        msg.includes('NOT_FOUND') ||
        msg.includes('no longer available') ||
        msg.includes('is not found');

      if (isNotFound && model !== models[models.length - 1]) {
        console.warn(
          `[gemini-client] Model "${model}" is no longer available (404), retrying with fallback model...`,
        );
        break;
      }

      const isRateOrQuota = status === 429 || isQuotaLimited(msg);
      const isCreditsDepleted =
        status === 402 ||
        (!isRateOrQuota &&
          (msg.includes('"code":402') ||
            msg.includes('"code": 402') ||
            /prepayment credits|credits are depleted|credit balance|insufficient credit|payment required/i.test(msg)));

      if (isCreditsDepleted) {
        throw geminiAppError(
          402,
          'Gemini API prepayment credits are depleted. Please manage your project and billing in Google AI Studio at https://ai.studio/projects.',
          attempts,
        );
      }

      if (isRateOrQuota) {
        rememberQuotaLimit(model);
        if (model !== models[models.length - 1]) {
          console.warn(
            `[gemini-client] Model "${model}" hit quota/rate limit (429), moving to fallback model...`,
          );
          break;
        }
        throw geminiAppError(
          429,
          'Gemini API quota or rate limit exceeded across configured models. Please wait a moment or check your plan/quota in Google AI Studio at https://ai.studio/projects.',
          attempts,
        );
      }

      const thinkingRejected =
        (status === 400 || msg.includes('400') || msg.includes('INVALID_ARGUMENT')) &&
        /thinking/i.test(msg);
      if (thinkingRejected && !omitThinking) {
        omitThinking = true;
        console.warn(`[gemini-client] Model "${model}" rejected thinking config, retrying without it.`);
        continue;
      }

      const isTransientOrRetryable =
        status === 429 ||
        status === 500 ||
        status === 503 ||
        status === 504 ||
        msg.includes('503') ||
        msg.includes('500') ||
        msg.includes('429') ||
        msg.includes('high demand') ||
        msg.includes('UNAVAILABLE') ||
        msg.includes('RESOURCE_EXHAUSTED') ||
        msg.includes('INTERNAL') ||
        msg.includes('overloaded') ||
        msg.includes('ETIMEDOUT') ||
        msg.includes('ECONNRESET') ||
        msg.includes('fetch failed');

      if (isQuotaLimited(msg) || status === 429) {
        rememberQuotaLimit(model);
      }

      if (model !== models[models.length - 1]) {
        console.warn(`[gemini-client] Model "${model}" failed, retrying with fallback model...`);
        break;
      }

      if (attempt === 0) {
        tokenBudget = Math.min(Math.max(tokenBudget * 2, 8192), MAX_JSON_OUTPUT_TOKENS);
        continue;
      }

      if (isTransientOrRetryable) {
        throw geminiAppError(
          503,
          'Gemini AI is temporarily busy or unavailable. Please try again in a few moments.',
          attempts,
        );
      }

      throw geminiAppError(
        502,
        'Failed to generate AI response. Please try again.',
        attempts,
      );
    }
    }
  }

  const lastMsg = String((lastErr as any)?.message || lastErr);
  if (
    lastMsg.includes('503') ||
    lastMsg.includes('high demand') ||
    lastMsg.includes('UNAVAILABLE')
  ) {
    throw geminiAppError(
      503,
      'Gemini AI is currently experiencing high demand across all models. Spikes in demand are temporary, please try again in a few moments.',
      attempts,
    );
  }

  if (lastErr instanceof AppError) {
    if (attempts.length) lastErr.detail = attempts.join('\n');
    throw lastErr;
  }
  throw geminiAppError(
    502,
    'Failed to generate AI response. Please try again.',
    attempts,
  );
}

export const DEFAULT_LIVE_MODEL = 'DEFAULT_LIVE_MODEL';

/**
 * Without an explicit language, Gemini Live auto-detects language per utterance and can
 * mis-transcribe accented English as Hindi/Marathi/Telugu, confusing the interviewer model. Pin
 * transcription and speech synthesis to English (en-US only) so answers stay Latin-script English.
 */
export const INTERVIEW_LANGUAGE_CODES = ['en-US'];

/**
 * Gemini Live otherwise waits silently for the candidate to speak first. With automatic VAD
 * disabled, the bridge kicks off via sendClientContent({ turnComplete: true }) using this text
 * so the interviewer greets and asks the opening question without waiting for the candidate.
 */
export const LIVE_KICKOFF_MESSAGE =
  'The candidate has just joined the call and is ready to begin. Greet them briefly and ask ' +
  'your first interview question now — do not wait for them to speak first.';

/**
 * Build Gemini Live client-side session config (instructions only — no live handling).
 * Still returned as informational metadata from /v2/interviews/start.
 */
export interface GeminiSessionConfig {
  modelVersion: string;
  systemInstructions: string;
  temperature: number;
}

export function buildGeminiSessionConfig(
  systemInstructions: string,
): GeminiSessionConfig {
  return {
    modelVersion: getDefaultLiveModel(),
    systemInstructions,
    temperature: 0.7,
  };
}

/**
 * Gemini `live.connect` config for the v2 server-side WebSocket bridge: audio-only responses,
 * English pinned for transcription/speech (see INTERVIEW_LANGUAGE_CODES), with live transcripts
 * enabled on both sides so the bridge can relay captions to the browser.
 */
export function buildLiveConnectConfig(
  systemInstructions: string,
  functionDeclarations?: FunctionDeclaration[],
) {
  return {
    responseModalities: [Modality.AUDIO],
    systemInstruction: systemInstructions,
    speechConfig: {
      voiceConfig: {
        prebuiltVoiceConfig: {
          voiceName: firestoreConfigService.getGenAIConfig().voiceName || 'Charon',
        },
      },
    },
    inputAudioTranscription: {
      languageHints: { languageCodes: ['en-US'] },
    },
    outputAudioTranscription: {
      languageHints: { languageCodes: ['en-US'] },
    },
    // Client controls turn boundaries via activityStart/activityEnd so long answers with
    // thinking pauses are not cut off by Gemini's default automatic VAD.
    realtimeInputConfig: {
      automaticActivityDetection: { disabled: true },
    },
    // Gemini 2.5+ models enable thinking by default which adds seconds of latency before speaking.
    // Explicitly disable thinking budget so the interviewer speaks promptly without deliberation delay.
    thinkingConfig: { thinkingBudget: 0 },
    ...(functionDeclarations?.length ? { tools: [{ functionDeclarations }] } : {}),
  };
}

const pcm16ToWav = (pcm: Buffer, sampleRate: number): Buffer => {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
};

/**
 * Transcribe the candidate's mic audio. Live inputTranscription often returns only a
 * fragment (or nothing) even when the model understood the audio.
 */
export async function transcribeInterviewAudio(
  pcm16le: Buffer,
  sampleRate = 16000,
  timeoutMs = 4500,
): Promise<string> {
  if (pcm16le.length < sampleRate * 2 * 0.35) return '';
  const model = getDefaultModel();
  try {
    const fetchPromise = getClient().models.generateContent({
      model,
      contents: [
        {
          role: 'user',
          parts: [
            {
              inlineData: {
                mimeType: 'audio/wav',
                data: pcm16ToWav(pcm16le, sampleRate).toString('base64'),
              },
            },
            {
              text: TRANSCRIBE_ANSWER_PROMPT,
            },
          ],
        },
      ],
      config: {
        temperature: 0,
        maxOutputTokens: 1024,
        ...thinkingConfigFor(model),
      },
    });

    const timeoutPromise = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('transcribeInterviewAudio timeout')), timeoutMs),
    );

    const result = await Promise.race([fetchPromise, timeoutPromise]);
    return (result.text ?? '')
      .replace(/^["'`]+|["'`]+$/g, '')
      .trim();
  } catch {
    return '';
  }
}
