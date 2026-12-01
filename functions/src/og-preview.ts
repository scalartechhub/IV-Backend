import crypto from "crypto";
import { onRequest } from "firebase-functions/v2/https";
import { db, initializeFirebase } from "./config/firebase";
import { logger } from "./shared/logger";

export interface OgMetadata {
  title: string;
  description: string;
  image: string;
  url: string;
  siteName: string;
}

export type ParsedShareRoute =
  | { kind: "jd"; id: string }
  | { kind: "invite"; token: string };

const DEFAULT_ORIGIN = "https://www.app.interviewup.ai";
const DEFAULT_SITE_NAME = "InterviewUp";
const DEFAULT_TITLE = "InterviewUp – AI Interview Platform";
const DEFAULT_DESCRIPTION =
  "Complete your AI-powered interview and explore career opportunities on InterviewUp.";

const CRAWLER_UA_REGEX =
  /bot|crawl|spider|slurp|whatsapp|facebookexternalhit|facebot|twitterbot|linkedinbot|slackbot|discordbot|telegrambot|applebot|pinterest|embedly|quora|outbrain|vkshare|w3c_validator|skypeuripreview|redditbot|bingpreview/i;

const ALLOWED_HOST_REGEX =
  /^(?:[a-z0-9-]+\.)?(?:interviewup\.ai|web\.app|firebaseapp\.com)$/i;

const INDEX_HTML_CACHE_TTL_MS = 5 * 60 * 1000;
const indexHtmlCache = new Map<string, { html: string; expiresAt: number }>();

/** Parse a shareable frontend path into a JD or Invite lookup target. */
export function parseShareRoute(pathname: string): ParsedShareRoute | null {
  const clean = pathname.split("?")[0].replace(/\/+$/, "");
  const segments = clean.split("/").filter(Boolean);
  if (segments.length < 2) return null;

  const [prefix, rawParam] = segments;
  const param = decodeURIComponent(rawParam || "").trim();
  if (!param) return null;

  if (prefix === "jd-view" || prefix === "apply") {
    return { kind: "jd", id: param };
  }
  if (prefix === "invite" || prefix === "candidate-invite") {
    return { kind: "invite", token: param };
  }
  return null;
}

/** Detect social link-preview crawlers by User-Agent. */
export function isCrawlerUserAgent(userAgent?: string): boolean {
  if (!userAgent) return false;
  return CRAWLER_UA_REGEX.test(userAgent);
}

/** Escape HTML special characters for safe attribute/text interpolation. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Resolve a safe https origin from forwarded host headers. */
export function resolveSafeOrigin(
  forwardedHost?: string | string[],
  host?: string | string[]
): string {
  const raw = Array.isArray(forwardedHost)
    ? forwardedHost[0]
    : forwardedHost || (Array.isArray(host) ? host[0] : host) || "";
  const cleanHost = raw.split(",")[0].trim().split(":")[0].toLowerCase();
  if (cleanHost && ALLOWED_HOST_REGEX.test(cleanHost)) {
    return `https://${cleanHost}`;
  }
  return DEFAULT_ORIGIN;
}

/** Validate that a logo URL is an https raster image usable in social cards. */
export function resolvePreviewImage(
  candidateUrl: unknown,
  origin: string
): string {
  const fallback = `${origin}/assets/logo.png`;
  if (typeof candidateUrl !== "string") return fallback;
  const trimmed = candidateUrl.trim();
  if (!/^https:\/\//i.test(trimmed)) return fallback;
  // Social crawlers (WhatsApp, LinkedIn) frequently reject SVG/ICO images.
  if (/\.(?:svg|ico)(?:\?|$)/i.test(trimmed)) return fallback;
  return trimmed;
}

/** Build the Open Graph + Twitter meta tag block. */
export function buildMetaTags(meta: OgMetadata): string {
  const title = escapeHtml(meta.title);
  const description = escapeHtml(meta.description);
  const image = escapeHtml(meta.image);
  const url = escapeHtml(meta.url);
  const siteName = escapeHtml(meta.siteName);

  return [
    `<title>${title}</title>`,
    `<meta name="description" content="${description}">`,
    `<meta property="og:type" content="website">`,
    `<meta property="og:site_name" content="${siteName}">`,
    `<meta property="og:title" content="${title}">`,
    `<meta property="og:description" content="${description}">`,
    `<meta property="og:image" content="${image}">`,
    `<meta property="og:url" content="${url}">`,
    `<meta name="twitter:card" content="summary_large_image">`,
    `<meta name="twitter:title" content="${title}">`,
    `<meta name="twitter:description" content="${description}">`,
    `<meta name="twitter:image" content="${image}">`,
  ].join("\n  ");
}

/** Inject dynamic title + OG/Twitter tags into an existing index.html document. */
export function injectMetaIntoIndexHtml(html: string, meta: OgMetadata): string {
  const stripped = html
    .replace(/<title>[\s\S]*?<\/title>/i, "")
    .replace(/<meta\s+name=["']description["'][^>]*>\s*/gi, "")
    .replace(/<meta\s+property=["']og:[^"']+["'][^>]*>\s*/gi, "")
    .replace(/<meta\s+name=["']twitter:[^"']+["'][^>]*>\s*/gi, "");

  const tags = buildMetaTags(meta);
  if (/<\/head>/i.test(stripped)) {
    return stripped.replace(/<\/head>/i, `  ${tags}\n</head>`);
  }
  return buildCrawlerHtml(meta);
}

/** Build a lightweight HTML response for social crawlers. */
export function buildCrawlerHtml(meta: OgMetadata): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  ${buildMetaTags(meta)}
</head>
<body>
  <h1>${escapeHtml(meta.title)}</h1>
  <p>${escapeHtml(meta.description)}</p>
</body>
</html>`;
}

async function resolveJdMetadata(
  id: string,
  origin: string,
  fullUrl: string
): Promise<OgMetadata | null> {
  let linkData: Record<string, any> | null = null;
  for (const col of ["InterviewLinks", "interviewLinks"]) {
    const snap = await db.collection(col).doc(id).get();
    if (snap.exists) {
      linkData = snap.data() || null;
      break;
    }
  }

  const targetJdId =
    (typeof linkData?.jdId === "string" && linkData.jdId.trim()) || id;

  let jdData: Record<string, any> | null = null;
  const jdSnap = await db.collection("jobDescription").doc(targetJdId).get();
  if (jdSnap.exists) {
    jdData = jdSnap.data() || null;
  } else if (targetJdId !== id) {
    const fallbackSnap = await db.collection("jobDescription").doc(id).get();
    if (fallbackSnap.exists) {
      jdData = fallbackSnap.data() || null;
    }
  }

  if (!jdData && !linkData) return null;

  const jobTitle = String(
    jdData?.title || jdData?.jobTitle || linkData?.title || "Interview Role"
  ).trim();
  const companyName = String(
    jdData?.companyName || jdData?.company || linkData?.companyName || ""
  ).trim();
  const location = String(jdData?.location || "").trim();
  const logoCandidate =
    jdData?.companyLogoUrl || jdData?.logoUrl || linkData?.companyLogoUrl;

  const title = companyName
    ? `${jobTitle} – ${companyName} | ${DEFAULT_SITE_NAME}`
    : `${jobTitle} | ${DEFAULT_SITE_NAME}`;

  const description = companyName
    ? `Apply and complete your AI interview for ${jobTitle} at ${companyName}${location ? ` (${location})` : ""}.`
    : `Apply and complete your AI interview for ${jobTitle}${location ? ` (${location})` : ""} on ${DEFAULT_SITE_NAME}.`;

  return {
    title,
    description,
    image: resolvePreviewImage(logoCandidate, origin),
    url: fullUrl,
    siteName: DEFAULT_SITE_NAME,
  };
}

async function resolveInviteMetadata(
  token: string,
  origin: string,
  fullUrl: string
): Promise<OgMetadata | null> {
  const tokenHash = crypto
    .createHash("sha256")
    .update(token.trim())
    .digest("hex");

  const snap = await db
    .collection("interviewInvites")
    .where("tokenHash", "==", tokenHash)
    .limit(1)
    .get();

  if (snap.empty) return null;
  const invite = snap.docs[0].data() || {};
  const jdSnapshot = (invite.jdSnapshot || {}) as Record<string, any>;

  const jobTitle = String(jdSnapshot.title || "AI Interview").trim();
  const companyName = String(jdSnapshot.companyName || "").trim();
  const durationMinutes = Number(invite.durationMinutes) || 0;

  let logoCandidate: unknown = jdSnapshot.companyLogoUrl;
  if (!logoCandidate && typeof invite.jdId === "string" && invite.jdId.trim()) {
    const jdSnap = await db
      .collection("jobDescription")
      .doc(invite.jdId.trim())
      .get();
    if (jdSnap.exists) {
      const jdData = jdSnap.data() || {};
      logoCandidate = jdData.companyLogoUrl || jdData.logoUrl;
    }
  }

  const title = companyName
    ? `Interview Invitation: ${jobTitle} – ${companyName} | ${DEFAULT_SITE_NAME}`
    : `Interview Invitation: ${jobTitle} | ${DEFAULT_SITE_NAME}`;

  const durationText = durationMinutes > 0 ? `${durationMinutes}-minute ` : "";
  const description = companyName
    ? `You are invited to complete your ${durationText}AI interview for ${jobTitle} at ${companyName} on ${DEFAULT_SITE_NAME}.`
    : `You are invited to complete your ${durationText}AI interview for ${jobTitle} on ${DEFAULT_SITE_NAME}.`;

  return {
    title,
    description,
    image: resolvePreviewImage(logoCandidate, origin),
    url: fullUrl,
    siteName: DEFAULT_SITE_NAME,
  };
}

async function resolveOgMetadata(
  pathname: string,
  origin: string,
  fullUrl: string
): Promise<OgMetadata> {
  const fallback: OgMetadata = {
    title: DEFAULT_TITLE,
    description: DEFAULT_DESCRIPTION,
    image: `${origin}/assets/logo.png`,
    url: fullUrl,
    siteName: DEFAULT_SITE_NAME,
  };

  const parsed = parseShareRoute(pathname);
  if (!parsed) return fallback;

  try {
    initializeFirebase();
    const resolved =
      parsed.kind === "jd"
        ? await resolveJdMetadata(parsed.id, origin, fullUrl)
        : await resolveInviteMetadata(parsed.token, origin, fullUrl);

    return resolved || fallback;
  } catch (err) {
    logger.warn("[ogPreview] Failed to resolve Firestore OG metadata", {
      pathname,
      error: err instanceof Error ? err.message : String(err),
    });
    return fallback;
  }
}

async function fetchIndexHtml(origin: string): Promise<string | null> {
  const cached = indexHtmlCache.get(origin);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.html;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch(`${origin}/index.html`, {
      signal: controller.signal,
      headers: { Accept: "text/html" },
    });
    if (!response.ok) return null;
    const html = await response.text();
    if (!html || !/<html/i.test(html)) return null;

    indexHtmlCache.set(origin, {
      html,
      expiresAt: Date.now() + INDEX_HTML_CACHE_TTL_MS,
    });
    return html;
  } catch (err) {
    logger.warn("[ogPreview] Failed to fetch hosting index.html", {
      origin,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

export const ogPreview = onRequest(
  {
    invoker: "public",
    memory: "512MiB",
    timeoutSeconds: 30,
    cors: false,
  },
  async (req, res) => {
    const origin = resolveSafeOrigin(
      req.headers["x-forwarded-host"],
      req.headers.host
    );
    const requestPath = req.originalUrl || req.url || "/";
    const fullUrl = `${origin}${requestPath.startsWith("/") ? requestPath : `/${requestPath}`}`;
    const meta = await resolveOgMetadata(requestPath, origin, fullUrl);

    if (isCrawlerUserAgent(req.get("user-agent"))) {
      res
        .status(200)
        .set("Content-Type", "text/html; charset=utf-8")
        .set("Cache-Control", "public, max-age=300, s-maxage=300")
        .set("Vary", "User-Agent")
        .send(buildCrawlerHtml(meta));
      return;
    }

    const indexHtml = await fetchIndexHtml(origin);
    if (indexHtml) {
      res
        .status(200)
        .set("Content-Type", "text/html; charset=utf-8")
        .set("Cache-Control", "no-cache")
        .set("Vary", "User-Agent")
        .send(injectMetaIntoIndexHtml(indexHtml, meta));
      return;
    }

    res
      .status(200)
      .set("Content-Type", "text/html; charset=utf-8")
      .set("Cache-Control", "no-cache")
      .send(buildCrawlerHtml(meta));
  }
);
