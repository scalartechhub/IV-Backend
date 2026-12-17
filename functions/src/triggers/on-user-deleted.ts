/**
 * Trigger: When a user account is deleted from Firebase Authentication,
 * cascade delete all associated data across Firestore and Storage,
 * and cancel any active payment subscriptions.
 */

import * as functions from "firebase-functions/v1";
import type { DocumentReference, Firestore, Query } from "firebase-admin/firestore";
import { getAuth } from "firebase-admin/auth";
import { initializeFirebase, db, getStorageBucket } from "../config/firebase";
import { ensureAdmin, ensureStorage } from "../utils/callable-auth";
import { getRazorpay, isRazorpayConfigured } from "../config/razorpay";
import { CHAT_COLLECTIONS, COLLECTIONS } from "../shared/constants";
import { logger } from "../shared/logger";
import { withTeamsAlert } from "../shared/with-teams-alert";

const BATCH_LIMIT = 450;
const IN_QUERY_LIMIT = 30;

async function deleteDocRefsInBatches(
  firestore: Firestore,
  refs: DocumentReference[]
): Promise<number> {
  if (refs.length === 0) return 0;
  for (let i = 0; i < refs.length; i += BATCH_LIMIT) {
    const batch = firestore.batch();
    refs.slice(i, i + BATCH_LIMIT).forEach((ref) => batch.delete(ref));
    await batch.commit();
  }
  return refs.length;
}

async function deleteByQuery(
  firestore: Firestore,
  q: Query,
  label: string,
  uid: string
): Promise<number> {
  try {
    const snap = await q.get();
    if (snap.empty) return 0;
    const count = await deleteDocRefsInBatches(
      firestore,
      snap.docs.map((d) => d.ref)
    );
    logger.info(`[onUserDeleted] Deleted ${label}`, { uid, count });
    return count;
  } catch (err: any) {
    logger.warn(`[onUserDeleted] Note: Error cleaning ${label}`, {
      uid,
      error: err.message,
    });
    return 0;
  }
}

async function deleteByInChunks(
  firestore: Firestore,
  collectionName: string,
  field: string,
  values: string[],
  label: string,
  uid: string
): Promise<number> {
  const unique = Array.from(new Set(values.filter(Boolean)));
  if (unique.length === 0) return 0;
  let total = 0;
  for (let i = 0; i < unique.length; i += IN_QUERY_LIMIT) {
    const chunk = unique.slice(i, i + IN_QUERY_LIMIT);
    total += await deleteByQuery(
      firestore,
      firestore.collection(collectionName).where(field, "in", chunk),
      label,
      uid
    );
  }
  return total;
}

const OWNED_STORAGE_PREFIXES = [
  "users/",
  "resumes/",
  "interviews/",
  "profile-photos/",
  "admin-avatars/",
  "archived-transcripts/",
];

/** Pull a bucket-relative path out of a stored path or Firebase download URL. */
function storagePathFromValue(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("gs://")) {
    const withoutScheme = trimmed.slice("gs://".length);
    const slash = withoutScheme.indexOf("/");
    return slash === -1 ? null : withoutScheme.slice(slash + 1);
  }

  if (trimmed.includes("firebasestorage.googleapis.com")) {
    const encoded = trimmed.split("/o/")[1]?.split("?")[0];
    if (!encoded) return null;
    try {
      return decodeURIComponent(encoded);
    } catch {
      return null;
    }
  }

  const path = trimmed.split("?")[0];
  if (OWNED_STORAGE_PREFIXES.some((prefix) => path.startsWith(prefix))) {
    return path;
  }
  return null;
}

function rememberStoragePaths(value: unknown, into: Set<string>): void {
  if (typeof value === "string") {
    const path = storagePathFromValue(value);
    if (path) into.add(path);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item) => rememberStoragePaths(item, into));
    return;
  }
  if (value && typeof value === "object") {
    Object.values(value as Record<string, unknown>).forEach((item) => rememberStoragePaths(item, into));
  }
}

function storageBucketNames(): string[] {
  const names = new Set<string>();
  const add = (raw?: string) => {
    const cleaned = (raw || "").replace(/^gs:\/\//, "").trim();
    if (cleaned) names.add(cleaned);
  };
  add(getStorageBucket());
  add(process.env.FIREBASE_STORAGE_BUCKET);
  add(process.env.FB_STORAGE_BUCKET);
  add(process.env.STORAGE_BUCKET);
  const project = (
    process.env.GCLOUD_PROJECT ||
    process.env.GCP_PROJECT ||
    process.env.FIREBASE_PROJECT_ID ||
    ""
  ).trim();
  if (project) {
    add(`${project}.firebasestorage.app`);
    add(`${project}.appspot.com`);
  }
  return [...names];
}

async function deleteUserStorage(
  uid: string,
  interviewIds: string[],
  extraPaths: Set<string>,
): Promise<void> {
  const storage = ensureStorage();
  const names = storageBucketNames();
  const buckets = names.length > 0 ? names.map((name) => storage.bucket(name)) : [storage.bucket()];
  const prefixes = [
    `users/${uid}/`,
    `resumes/${uid}/`,
    `profile-photos/${uid}/`,
    `admin-avatars/${uid}/`,
    `archived-transcripts/${uid}/`,
    `interviews/${uid}/`,
    ...interviewIds.map((id) => `interviews/${id}/`),
  ];

  const jobs: Promise<unknown>[] = [];
  for (const bucket of buckets) {
    for (const prefix of prefixes) {
      jobs.push(
        bucket.deleteFiles({ prefix, force: true }).catch((err: unknown) => {
          logger.warn("[onUserDeleted] Storage prefix delete failed", {
            uid,
            bucket: bucket.name,
            prefix,
            error: err instanceof Error ? err.message : String(err),
          });
        }),
      );
    }
    for (const path of extraPaths) {
      jobs.push(
        bucket.file(path).delete({ ignoreNotFound: true }).catch((err: unknown) => {
          logger.warn("[onUserDeleted] Storage file delete failed", {
            uid,
            bucket: bucket.name,
            path,
            error: err instanceof Error ? err.message : String(err),
          });
        }),
      );
    }
  }
  await Promise.all(jobs);
  logger.info("[onUserDeleted] Cleaned up user files from Storage", {
    uid,
    buckets: names,
    prefixes: prefixes.length,
    files: extraPaths.size,
  });
}

export const onUserDeleted = functions
  .runWith({
    memory: "512MB",
    timeoutSeconds: 300,
  })
  .region("us-central1")
  .auth.user()
  .onDelete(
    withTeamsAlert("onUserDeleted", async (user) => {
      const uid = (user.uid || "").trim();
      const email = user.email;
      if (!uid) {
        logger.warn("[onUserDeleted] Triggered without uid — aborting");
        return;
      }

      logger.info("[onUserDeleted] User deleted from Auth — starting cascade deletion", {
        uid,
        email,
      });

      // Ensure Firebase Admin & Firestore are properly initialized
      try {
        initializeFirebase();
      } catch (initErr: any) {
        logger.warn("[onUserDeleted] Note on initializeFirebase:", { error: initErr.message });
      }

      const firestore = db || ensureAdmin();
      const storagePaths = new Set<string>();
      const trimmedEmail = email ? email.trim() : "";
      const normalizedEmail = trimmedEmail.toLowerCase();
      const emailVariants = Array.from(new Set([normalizedEmail, trimmedEmail].filter(Boolean)));

      // 1. Delete user document and all subcollections recursively
      try {
        const userRef = firestore.collection(COLLECTIONS.USERS).doc(uid);
        const userSnap = await userRef.get();
        if (userSnap.exists) rememberStoragePaths(userSnap.data(), storagePaths);
        await firestore.recursiveDelete(userRef);
        logger.info("[onUserDeleted] Deleted user doc and all subcollections", { uid });
      } catch (err: any) {
        logger.error("[onUserDeleted] Error deleting user doc", { uid, error: err.message });
      }

      // 1b. Delete admin portal doc if this user was an admin/company/staff
      try {
        await firestore.collection("admin").doc(uid).delete();
      } catch (err: any) {
        logger.warn("[onUserDeleted] Note: Error deleting admin doc", { uid, error: err.message });
      }

      // 2. Delete all interviews belonging to the user (and their subcollections)
      const interviewIds: string[] = [];
      try {
        const interviewsSnap = await firestore
          .collection(COLLECTIONS.INTERVIEWS)
          .where("userId", "==", uid)
          .get();

        for (const doc of interviewsSnap.docs) {
          interviewIds.push(doc.id);
          rememberStoragePaths(doc.data(), storagePaths);
          await firestore.recursiveDelete(doc.ref);
        }
        logger.info("[onUserDeleted] Deleted user interviews", {
          uid,
          count: interviewsSnap.size,
        });
      } catch (err: any) {
        logger.error("[onUserDeleted] Error deleting interviews", { uid, error: err.message });
      }

      // 3. Cancel active Razorpay subscriptions and delete subscription docs
      const razorpaySubscriptionIds: string[] = [];
      try {
        const subsSnap = await firestore
          .collection(COLLECTIONS.SUBSCRIPTIONS)
          .where("userId", "==", uid)
          .get();

        const razorpay = isRazorpayConfigured() ? getRazorpay() : null;

        for (const doc of subsSnap.docs) {
          const subData = doc.data();
          if (subData?.razorpaySubscriptionId) {
            razorpaySubscriptionIds.push(String(subData.razorpaySubscriptionId));
          }
          if (
            razorpay &&
            subData?.razorpaySubscriptionId &&
            subData?.status === "active"
          ) {
            try {
              await (razorpay.subscriptions as any).cancel(
                subData.razorpaySubscriptionId,
                false
              );
              logger.info("[onUserDeleted] Cancelled Razorpay subscription", {
                uid,
                subId: subData.razorpaySubscriptionId,
              });
            } catch (cancelErr: any) {
              logger.warn("[onUserDeleted] Note: Could not cancel Razorpay subscription", {
                uid,
                subId: subData.razorpaySubscriptionId,
                error: cancelErr.message,
              });
            }
          }
          await doc.ref.delete();
        }
        logger.info("[onUserDeleted] Deleted subscription records", {
          uid,
          count: subsSnap.size,
        });
      } catch (err: any) {
        logger.error("[onUserDeleted] Error processing subscriptions", { uid, error: err.message });
      }

      // 4. Delete payment history records
      await deleteByQuery(
        firestore,
        firestore.collection(COLLECTIONS.PAYMENTS).where("userId", "==", uid),
        "payments",
        uid
      );

      // 4b. Delete Razorpay webhook event records associated with user or their subscriptions
      await deleteByQuery(
        firestore,
        firestore.collection(COLLECTIONS.RAZORPAY_EVENTS).where("userId", "==", uid),
        "razorpayEvents (userId)",
        uid
      );
      await deleteByInChunks(
        firestore,
        COLLECTIONS.RAZORPAY_EVENTS,
        "razorpaySubscriptionId",
        razorpaySubscriptionIds,
        "razorpayEvents (razorpaySubscriptionId)",
        uid
      );

      // 5. Delete interview feedback records
      await deleteByQuery(
        firestore,
        firestore.collection("interviewFeedback").where("userId", "==", uid),
        "interviewFeedback (userId)",
        uid
      );
      await deleteByInChunks(
        firestore,
        "interviewFeedback",
        "interviewId",
        interviewIds,
        "interviewFeedback (interviewId)",
        uid
      );

      // 6. Delete top-level resumes, reports, and the subscription doc keyed by uid
      const resumeDoc = await firestore.collection(COLLECTIONS.RESUMES).doc(uid).get();
      if (resumeDoc.exists) rememberStoragePaths(resumeDoc.data(), storagePaths);
      await deleteByQuery(
        firestore,
        firestore.collection(COLLECTIONS.RESUMES).where("userId", "==", uid),
        "resumes",
        uid
      );
      await firestore.collection(COLLECTIONS.RESUMES).doc(uid).delete();
        await deleteByQuery(
          firestore,
          firestore.collection("reports").where("userId", "==", uid),
          "reports",
          uid
        );
        await firestore.collection(COLLECTIONS.SUBSCRIPTIONS).doc(uid).delete();
      try {
        await firestore.collection("onboarding").doc(uid).delete();
      } catch (err: any) {
        logger.warn("[onUserDeleted] Note: Error deleting onboarding doc", {
          uid,
          error: err.message,
        });
      }
      await deleteByQuery(
        firestore,
        firestore.collection("onboarding").where("userId", "==", uid),
        "onboarding (userId)",
        uid
      );

      // 7. Delete candidate invitations & applications for this user's uid/email only
      await deleteByQuery(
        firestore,
        firestore.collection("candidateInvites").where("candidateUid", "==", uid),
        "candidateInvites (candidateUid)",
        uid
      );
      await deleteByQuery(
        firestore,
        firestore.collection("candidateInvites").where("userId", "==", uid),
        "candidateInvites (userId)",
        uid
      );
      await deleteByInChunks(
        firestore,
        "candidateInvites",
        "email",
        emailVariants,
        "candidateInvites (email)",
        uid
      );

      await deleteByQuery(
        firestore,
        firestore.collection("applications").where("userId", "==", uid),
        "applications (userId)",
        uid
      );
      await deleteByQuery(
        firestore,
        firestore.collection("jobApplications").where("userId", "==", uid),
        "jobApplications (userId)",
        uid
      );
      await deleteByQuery(
        firestore,
        firestore.collection("jobApplications").where("candidateUid", "==", uid),
        "jobApplications (candidateUid)",
        uid
      );

      // 8. Delete user notifications & chat conversations
      await deleteByQuery(
        firestore,
        firestore.collection(COLLECTIONS.NOTIFICATIONS).where("userId", "==", uid),
        "notifications",
        uid
      );
      try {
        const chatsSnap = await firestore
          .collection(CHAT_COLLECTIONS.CONVERSATIONS)
          .where("userId", "==", uid)
          .get();
        for (const doc of chatsSnap.docs) {
          await firestore.recursiveDelete(doc.ref);
        }
        if (!chatsSnap.empty) {
          logger.info("[onUserDeleted] Deleted chatConversations", {
            uid,
            count: chatsSnap.size,
          });
        }
      } catch (err: any) {
        logger.warn("[onUserDeleted] Note: Error cleaning chatConversations", {
          uid,
          error: err.message,
        });
      }

      // 9. Delete Storage files (resumes, profile photos, archived transcripts, interview assets)
      try {
        await deleteUserStorage(uid, interviewIds, storagePaths);
      } catch (err: any) {
        logger.warn("[onUserDeleted] Note: Error cleaning Storage files", {
          uid,
          error: err.message,
        });
      }

      logger.info("[onUserDeleted] Cascade deletion completed successfully", { uid });
    })
  );

/**
 * Deleting `users/{uid}` in the console does not delete the Auth user, so the
 * Auth trigger never runs. This path removes the rest of the account, including Storage.
 */
export const onUserDocumentDeleted = functions
  .runWith({ timeoutSeconds: 300, memory: "512MB" })
  .region("us-central1")
  .firestore.document("users/{uid}")
  .onDelete(
    withTeamsAlert("onUserDocumentDeleted", async (snap, context) => {
      const uid = String(context.params.uid || "").trim();
      if (!uid) return;
      const data = snap.data() as Record<string, unknown>;
      const email = typeof data?.email === "string" ? data.email : undefined;
      logger.info("[onUserDocumentDeleted] User document deleted — removing the rest of the account", {
        uid,
        email,
      });
      try {
        initializeFirebase();
      } catch (initErr: any) {
        logger.warn("[onUserDocumentDeleted] Note on initializeFirebase:", {
          error: initErr.message,
        });
      }
      const firestore = db || ensureAdmin();
      const storagePaths = new Set<string>();
      rememberStoragePaths(data, storagePaths);
      const interviewIds: string[] = [];

      try {
        const interviewsSnap = await firestore
          .collection(COLLECTIONS.INTERVIEWS)
          .where("userId", "==", uid)
          .get();
        for (const doc of interviewsSnap.docs) {
          interviewIds.push(doc.id);
          rememberStoragePaths(doc.data(), storagePaths);
          await firestore.recursiveDelete(doc.ref);
        }
      } catch (err: any) {
        logger.warn("[onUserDocumentDeleted] Error deleting interviews", {
          uid,
          error: err.message,
        });
      }

      const resumeDoc = await firestore.collection(COLLECTIONS.RESUMES).doc(uid).get();
      if (resumeDoc.exists) rememberStoragePaths(resumeDoc.data(), storagePaths);
      await deleteByQuery(
        firestore,
        firestore.collection(COLLECTIONS.RESUMES).where("userId", "==", uid),
        "resumes",
        uid
      );
      await firestore.collection(COLLECTIONS.RESUMES).doc(uid).delete();
      await deleteByQuery(
        firestore,
        firestore.collection("reports").where("userId", "==", uid),
        "reports",
        uid
      );
      await firestore.collection(COLLECTIONS.SUBSCRIPTIONS).doc(uid).delete();
      await deleteByQuery(
        firestore,
        firestore.collection(COLLECTIONS.SUBSCRIPTIONS).where("userId", "==", uid),
        "subscriptions",
        uid
      );
      await deleteByQuery(
        firestore,
        firestore.collection(COLLECTIONS.PAYMENTS).where("userId", "==", uid),
        "payments",
        uid
      );
      await deleteByQuery(
        firestore,
        firestore.collection("interviewFeedback").where("userId", "==", uid),
        "interviewFeedback",
        uid
      );
      await deleteByQuery(
        firestore,
        firestore.collection("onboarding").where("userId", "==", uid),
        "onboarding",
        uid
      );
      await firestore.collection("onboarding").doc(uid).delete().catch(() => undefined);
      await deleteByQuery(
        firestore,
        firestore.collection(COLLECTIONS.NOTIFICATIONS).where("userId", "==", uid),
        "notifications",
        uid
      );

      try {
        await deleteUserStorage(uid, interviewIds, storagePaths);
      } catch (err: any) {
        logger.warn("[onUserDocumentDeleted] Error cleaning Storage files", {
          uid,
          error: err.message,
        });
      }

      try {
        await getAuth().deleteUser(uid);
      } catch (err: unknown) {
        const code = (err as { code?: string })?.code;
        if (code !== "auth/user-not-found") {
          logger.warn("[onUserDocumentDeleted] Auth user delete failed", {
            uid,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }),
  );
