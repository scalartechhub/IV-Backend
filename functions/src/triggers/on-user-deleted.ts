/**
 * Trigger: When a user account is deleted from Firebase Authentication,
 * cascade delete all associated data across Firestore and Storage,
 * and cancel any active payment subscriptions.
 */

import * as functions from "firebase-functions/v1";
import type { DocumentReference, Firestore, Query } from "firebase-admin/firestore";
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
      const trimmedEmail = email ? email.trim() : "";
      const normalizedEmail = trimmedEmail.toLowerCase();
      const emailVariants = Array.from(new Set([normalizedEmail, trimmedEmail].filter(Boolean)));

      // 1. Delete user document and all subcollections recursively
      try {
        const userRef = firestore.collection(COLLECTIONS.USERS).doc(uid);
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

      // 6. Delete top-level resumes & onboarding records
      await deleteByQuery(
        firestore,
        firestore.collection(COLLECTIONS.RESUMES).where("userId", "==", uid),
        "resumes",
        uid
      );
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

      // 9. Delete Storage files (resumes, audio recordings, profile photos, interview assets)
      try {
        const storage = ensureStorage();
        const bucketName = getStorageBucket();
        const bucket = bucketName ? storage.bucket(bucketName) : storage.bucket();
        const deletePrefixes = [
          bucket.deleteFiles({ prefix: `users/${uid}/`, force: true }),
          bucket.deleteFiles({ prefix: `resumes/${uid}/`, force: true }),
          bucket.deleteFiles({ prefix: `interviews/${uid}/`, force: true }),
          ...interviewIds.map((id) =>
            bucket.deleteFiles({ prefix: `interviews/${id}/`, force: true })
          ),
        ];
        await Promise.allSettled(deletePrefixes);
        logger.info("[onUserDeleted] Cleaned up user files from Storage", { uid });
      } catch (err: any) {
        logger.warn("[onUserDeleted] Note: Error cleaning Storage files", {
          uid,
          error: err.message,
        });
      }

      logger.info("[onUserDeleted] Cascade deletion completed successfully", { uid });
    })
  );
