import "./load-env";
import type { Application } from "express";
import { setGlobalOptions } from "firebase-functions/v2";
import { onRequest, type HttpsOptions } from "firebase-functions/v2/https";
import { bootstrapApplication } from "./bootstrap";

// ============================================================================
// ACTIVE TRIGGERS & SCHEDULED FUNCTIONS
// ============================================================================
export { onUserDeleted, onUserDocumentDeleted } from "./triggers/on-user-deleted";
export { checkExpiredSubscriptions } from "./scheduled/check-expired-subscriptions";
export { autoCompleteStaleInterviews } from "./scheduled/auto-complete-stale-interviews";
export { computeCareerProgress } from "./scheduled/compute-career-progress";
export { resetWeeklyDeltas } from "./scheduled/reset-weekly-deltas";
export { ogPreview } from "./og-preview";

// ============================================================================
// DUMMY / UNUSED FUNCTIONS (COMMENTED OUT — NOT IN ACTIVE USE)
// All core application features are handled by the domain HTTPS functions below.
// ============================================================================

// Callable functions (Unused / Dummy — not going to be used)
// export { startInterview } from "./callable/start-interview";
// export { completeInterview } from "./callable/complete-interview";
// export { submitCodingSolution } from "./callable/submit-coding-solution";
// export { saveProfileSettings } from "./callable/save-profile-settings";
// export { refreshCareerProgress } from "./callable/refresh-career-progress";

// Triggers (Unused / Dummy — not going to be used)
// export { onInterviewComplete } from "./triggers/on-interview-complete";
// export { onResumeUploaded } from "./triggers/on-resume-uploaded";
// export { onAchievementCheck } from "./triggers/on-achievement-check";

// Scheduled (Unused / Dummy — not going to be used)
// export { computeJobMatches } from "./scheduled/compute-job-matches";
// export { archiveOldTranscripts } from "./scheduled/archive-old-transcripts";

setGlobalOptions({
  region: "us-central1",
  maxInstances: 10,
});

type AppModule = { default: Application };

let bootstrapPromise: Promise<void> | null = null;

function ensureBootstrapped(): Promise<void> {
  if (!bootstrapPromise) {
    bootstrapPromise = bootstrapApplication().catch((error: unknown) => {
      bootstrapPromise = null;
      throw error;
    });
  }
  return bootstrapPromise;
}

function bindFunction(options: HttpsOptions, load: () => Promise<AppModule>) {
  let app: Application | null = null;
  return onRequest(options, async (req, res) => {
    if (!app) {
      await ensureBootstrapped();
      app = (await load()).default;
    }
    app(req, res);
  });
}

const light: HttpsOptions = { memory: "512MiB", timeoutSeconds: 60, cors: false };
const heavy: HttpsOptions = { memory: "1GiB", timeoutSeconds: 300, cors: false };

export const user = bindFunction(light, () => import("./apps/user.app"));
export const interview = bindFunction(heavy, () => import("./apps/interview.app"));
export const resume = bindFunction(heavy, () => import("./apps/resume.app"));
export const learning = bindFunction(heavy, () => import("./apps/learning.app"));
export const billing = bindFunction(light, () => import("./apps/billing.app"));
export const admin = bindFunction(light, () => import("./apps/admin.app"));


