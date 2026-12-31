import { ThinkingLevel } from "@google/genai";
import { getActiveGeminiModel, getGenAI, getGeminiFallbackModels, GEMINI_REQUEST_TIMEOUT_MS } from "../../config/gemini";
import { appConfig } from "../../config/app.config";
import { logger } from "../../shared/logger";
import { AppError, safeJsonParse } from "../../shared/utils";

const MAX_PROMPT_CHARS = 24_000;
const MAX_ATTEMPTS_PER_MODEL = 3;
const BASE_RETRY_MS = 2000;

const RETRYABLE_PATTERN =
  /503|429|UNAVAILABLE|RESOURCE_EXHAUSTED|high demand|overloaded|temporarily unavailable/i;

const BILLING_QUOTA_PATTERN =
  /prepayment credits|credits are depleted|credit balance|insufficient credit|payment required/i;

const RATE_LIMIT_PATTERN = /429|RESOURCE_EXHAUSTED|exceeded your current quota|rate.?limit|too many requests/i;

const INVALID_API_KEY_PATTERN =
  /api.?key|invalid.*key|API_KEY_INVALID|permission denied|UNAUTHENTICATED|ACCESS_TOKEN_TYPE_UNSUPPORTED|invalid authentication credentials|OAuth 2/i;

const trimPrompt = (prompt: string): string =>
  prompt.length > MAX_PROMPT_CHARS ? prompt.slice(0, MAX_PROMPT_CHARS) : prompt;

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const isBillingQuotaError = (error: unknown): boolean =>
  BILLING_QUOTA_PATTERN.test(errorMessage(error));

const isRateLimitError = (error: unknown): boolean =>
  RATE_LIMIT_PATTERN.test(errorMessage(error));

const isInvalidApiKeyError = (error: unknown): boolean =>
  INVALID_API_KEY_PATTERN.test(errorMessage(error));

/** 504 timeouts and 502 unreadable/truncated AI JSON are worth retrying. */
const isRetryableAppError = (error: AppError): boolean =>
  error.statusCode === 504 || error.statusCode === 502;

const isRetryableError = (error: unknown): boolean => {
  if (error instanceof AppError) return isRetryableAppError(error);
  if (isBillingQuotaError(error)) return false;
  if (isInvalidApiKeyError(error)) return false;
  return RETRYABLE_PATTERN.test(errorMessage(error));
};

const isHighDemandError = (error: unknown): boolean => {
  const message = errorMessage(error);
  return /503|UNAVAILABLE|high demand/i.test(message);
};

const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;

  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new AppError(504, "AI request timed out. Please try again.")),
      ms
    );
  });

  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
};

/** Gemini 2.5 accepts budget 0; Gemini 3 Flash/Lite use minimal level so thinking does not cut off JSON. */
const thinkingConfigFor = (
  model: string,
): { thinkingConfig?: { thinkingBudget: number } | { thinkingLevel: ThinkingLevel } } => {
  if (/gemini-2\.5-(flash|lite)/i.test(model)) {
    return { thinkingConfig: { thinkingBudget: 0 } };
  }
  if (/gemini-3(?:\.\d+)?-(?:flash|lite)/i.test(model)) {
    return { thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL } };
  }
  return {};
};

export type GenerateJSONOptions = {
  maxOutputTokens?: number;
  temperature?: number;
};

const resolveGenerateJSONOptions = (
  options?: number | GenerateJSONOptions
): { maxOutputTokens: number; temperature: number } => {
  if (typeof options === "number") {
    return { maxOutputTokens: options, temperature: 0.3 };
  }
  return {
    maxOutputTokens: options?.maxOutputTokens ?? 8192,
    temperature: options?.temperature ?? 0.3,
  };
};

export class AIService {
  async generateJSON<T>(
    prompt: string,
    options?: number | GenerateJSONOptions
  ): Promise<T> {
    const { maxOutputTokens, temperature } = resolveGenerateJSONOptions(options);
    const trimmedPrompt = trimPrompt(prompt);
    let lastError: unknown;
    const primaryModel = getActiveGeminiModel();
    const configured = getGeminiFallbackModels();
    const fallbackModels = [
      primaryModel,
      ...configured.filter((model) => model !== primaryModel),
    ].filter((model, index, list) => Boolean(model) && list.indexOf(model) === index);
    let maxTokens = maxOutputTokens;

    for (const model of fallbackModels) {
      for (let attempt = 1; attempt <= MAX_ATTEMPTS_PER_MODEL; attempt++) {
        const startedAt = Date.now();

        try {
          const genai = getGenAI();
          const response = await withTimeout(
            genai.models.generateContent({
              model,
              contents: trimmedPrompt,
              config: {
                responseMimeType: "application/json",
                temperature,
                maxOutputTokens: maxTokens,
                // Thinking tokens count against maxOutputTokens and cut JSON off mid-string.
                ...thinkingConfigFor(model),
              },
            }),
            GEMINI_REQUEST_TIMEOUT_MS
          );

          const text = response.text?.trim();
          const finishReason = response.candidates?.[0]?.finishReason;
          if (!text) {
            console.warn(
              `[Gemini] Model "${model}" returned an empty response.\n` +
              `  HOW TO FIX: The model may have blocked the prompt or hit output limits.\n` +
              `  Try: (1) Check if your prompt contains restricted content. (2) Reduce maxOutputTokens. (3) Inspect prompt for unusual characters.`
            );
            throw new AppError(502, "AI returned an empty response. Please try again.");
          }

          const elapsedMs = Date.now() - startedAt;
          if (model !== primaryModel) {
            logger.info(`[AIService] succeeded with fallback model ${model}`, { elapsedMs });
          } else {
            logger.debug(`[AIService] ${model} completed`, { elapsedMs });
          }

          const parsed = safeJsonParse<T>(text);
          if (finishReason === "MAX_TOKENS" && attempt < MAX_ATTEMPTS_PER_MODEL && maxTokens < 16384) {
            maxTokens = Math.min(maxTokens * 2, 16384);
            throw new AppError(502, "AI response was truncated. Please try again.");
          }
          return parsed;
        } catch (error) {
          lastError = error;

          if (error instanceof AppError && !isRetryableAppError(error)) {
            throw error;
          }

          if (isInvalidApiKeyError(error)) {
            console.error(
              `[Gemini] ❌ Invalid or unauthorized API key.\n` +
              `  HOW TO FIX:\n` +
              `  1. Get a valid Google AI Studio key (starts with AIzaSy...): https://aistudio.google.com/app/apikey\n` +
              `  2. Update Firestore collection "config", document "genai" (field: apiKey) or your .env file.\n` +
              `  Raw error: ${errorMessage(error)}`
            );
            throw new AppError(
              401,
              "Gemini API authentication failed: Invalid, unauthorized, or expired API key. Please check your Google AI Studio key (starting with AIzaSy...) in Firestore config/genai or .env."
            );
          }

          if (isRateLimitError(error)) {
            console.warn(
              `[Gemini] ⚠️ Rate/quota limit hit on model "${model}" — moving to next fallback model.\n` +
              `  Raw error: ${errorMessage(error).replace(/AIza[0-9A-Za-z\-_]{10,}|AQ\.[0-9A-Za-z\-_]{10,}/g, '[key]')}`
            );
            if (model !== fallbackModels[fallbackModels.length - 1]) {
              break;
            }
            throw new AppError(
              429,
              "Gemini API quota or rate limit exceeded across configured models. Please try again later."
            );
          }

          if (isBillingQuotaError(error)) {
            console.error(
              `[Gemini] ❌ Billing quota exceeded or credits depleted.\n` +
              `  HOW TO FIX:\n` +
              `  1. Go to Google AI Studio: https://ai.studio/projects\n` +
              `  2. Check your billing/credits under your project.\n` +
              `  3. Enable billing or top up prepaid credits.\n` +
              `  Raw error: ${errorMessage(error).replace(/AIza[0-9A-Za-z\-_]{10,}|AQ\.[0-9A-Za-z\-_]{10,}/g, '[key]')}`
            );
            throw new AppError(
              402,
              "AI service quota has been reached. Please try again later or contact support."
            );
          }

          const retryable = isRetryableError(error);

          logger.warn(
            `[AIService] ${model} attempt ${attempt}/${MAX_ATTEMPTS_PER_MODEL} failed`,
            error instanceof Error ? error.message : error
          );

          if (error instanceof AppError && error.statusCode === 502 && maxTokens < 16384) {
            maxTokens = Math.min(maxTokens * 2, 16384);
          }

          if (!retryable) {
            console.error(
              `[Gemini] ❌ Non-retryable error on model "${model}".\n` +
              `  Error: ${errorMessage(error)}`
            );
            break;
          }

          if (attempt < MAX_ATTEMPTS_PER_MODEL) {
            const waitMs = BASE_RETRY_MS * attempt;
            console.warn(
              `[Gemini] ⚠️ Retrying model "${model}" in ${waitMs / 1000}s (attempt ${attempt + 1}/${MAX_ATTEMPTS_PER_MODEL})...`
            );
            await sleep(waitMs);
          }
        }
      }
    }

    if (isHighDemandError(lastError)) {
      console.error(
        `[Gemini] ❌ All models failed due to high demand / service unavailable.\n` +
        `  HOW TO FIX:\n` +
        `  1. This is a temporary Gemini outage. Wait 1-2 minutes and try again.\n` +
        `  2. Check the Gemini status page: https://status.cloud.google.com\n` +
        `  3. Consider adding more fallback models in config/gemini.ts if outages are frequent.`
      );
      throw new AppError(
        503,
        "AI service is temporarily busy. Please wait a moment and try again."
      );
    }

    if (lastError instanceof AppError && lastError.statusCode === 504) {
      console.error(
        `[Gemini] ❌ Request timed out after ${GEMINI_REQUEST_TIMEOUT_MS / 1000}s.\n` +
        `  HOW TO FIX:\n` +
        `  1. Increase GEMINI_TIMEOUT_MS in your .env or app config.\n` +
        `  2. Reduce the prompt size (current limit: ${MAX_PROMPT_CHARS} chars).\n` +
        `  3. Reduce maxOutputTokens if it is set very high.`
      );
      throw lastError;
    }

    console.error(
      `[Gemini] ❌ All retry attempts exhausted across all models.\n` +
      `  HOW TO FIX:\n` +
      `  1. Check your GEMINI_API_KEY is valid and has available quota.\n` +
      `  2. Check Gemini status: https://status.cloud.google.com\n` +
      `  3. Verify your network can reach Google APIs.\n` +
      `  Last error: ${errorMessage(lastError)}`
    );

    const message =
      appConfig.isDevelopment && lastError instanceof Error
        ? `AI service failed: ${lastError.message}`
        : "AI service is temporarily unavailable. Please try again in a few moments.";

    throw new AppError(502, message);
  }
}

export const aiService = new AIService();
