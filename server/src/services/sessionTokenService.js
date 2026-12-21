import fs from "fs";
import path from "path";
import crypto from "crypto";
import { dbStore, getActiveServerKey } from "./dbStore.js";

// Session secret key derived from persistent environment or cryptographically generated file
function getSessionSecret() {
  if (process.env.SESSION_SECRET && process.env.SESSION_SECRET.trim().length >= 16) {
    return process.env.SESSION_SECRET.trim();
  }
  if (process.env.DB_ENCRYPTION_KEY && process.env.DB_ENCRYPTION_KEY.trim().length >= 16) {
    return crypto.createHmac("sha256", process.env.DB_ENCRYPTION_KEY.trim()).update("pantryo-session-salt-v1").digest("hex");
  }

  const secretFile = path.join(process.cwd(), "server", "data", "session_secret.meta");
  try {
    if (fs.existsSync(secretFile)) {
      const existing = fs.readFileSync(secretFile, "utf8").trim();
      if (existing.length >= 32) return existing;
    }
    const generated = crypto.randomBytes(64).toString("hex");
    const dataDir = path.dirname(secretFile);
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
    }
    fs.writeFileSync(secretFile, generated, { encoding: "utf8", mode: 0o600 });
    return generated;
  } catch {
    // Stable HMAC fallback derived from master key so sessions survive restarts on readonly volumes
    const master = getActiveServerKey();
    return crypto.createHmac("sha512", master).update("pantryo-session-salt-stable-v1").digest("hex");
  }
}

const SESSION_SECRET = getSessionSecret();

// Server-side revocation list (token signature -> expiresAt) for immediate logout invalidation (CWE-613)
const revokedTokens = new Map();

function pruneRevokedTokens() {
  const now = Date.now();
  for (const [sig, exp] of revokedTokens.entries()) {
    if (exp < now) revokedTokens.delete(sig);
  }
}
const pruneInterval = setInterval(pruneRevokedTokens, 10 * 60 * 1000);
if (typeof pruneInterval.unref === "function") pruneInterval.unref();

/**
 * Issues a cryptographically signed HMAC-SHA512 session token (256-bit post-quantum MAC margin)
 * Token format: pst2.<base64Payload>.<hmacSha512Hex>
 */
export function issueSessionToken(user, expiresInDays = 7) {
  if (!user || !user.id) {
    throw new Error("Cannot issue session token for invalid user");
  }

  const payload = {
    userId: user.id,
    role: user.role || "MEMBER",
    issuedAt: Date.now(),
    expiresAt: Date.now() + expiresInDays * 24 * 60 * 60 * 1000,
  };

  const payloadBase64 = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = crypto
    .createHmac("sha512", SESSION_SECRET)
    .update(`pst2.${payloadBase64}`)
    .digest("hex");

  return `pst2.${payloadBase64}.${signature}`;
}

/**
 * Issues a short-lived (5 min) signed pending-2FA token (HMAC-SHA512) after password verification (CWE-287)
 */
export function issuePending2FAToken(user, ttlMinutes = 5) {
  if (!user || !user.id) {
    throw new Error("Cannot issue pending 2FA token for invalid user");
  }

  const payload = {
    userId: user.id,
    purpose: "pending_2fa",
    issuedAt: Date.now(),
    expiresAt: Date.now() + ttlMinutes * 60 * 1000,
  };

  const payloadBase64 = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = crypto
    .createHmac("sha512", SESSION_SECRET)
    .update(`p2fa2.${payloadBase64}`)
    .digest("hex");

  return `p2fa2.${payloadBase64}.${signature}`;
}

/**
 * Verifies a short-lived pending-2FA token (supports p2fa2 HMAC-SHA512 and legacy p2fa HMAC-SHA256)
 */
export function verifyPending2FAToken(tokenString) {
  if (!tokenString || typeof tokenString !== "string") {
    return null;
  }

  const isV2 = tokenString.startsWith("p2fa2.");
  const isV1 = !isV2 && tokenString.startsWith("p2fa.");
  if (!isV2 && !isV1) return null;

  const parts = tokenString.split(".");
  if (parts.length !== 3) return null;

  const [prefix, payloadBase64, signature] = parts;
  const expectedSignature = isV2
    ? crypto.createHmac("sha512", SESSION_SECRET).update(`${prefix}.${payloadBase64}`).digest("hex")
    : crypto.createHmac("sha256", SESSION_SECRET).update(`${prefix}.${payloadBase64}`).digest("hex");

  const sigBuffer = Buffer.from(signature, "hex");
  const expectedBuffer = Buffer.from(expectedSignature, "hex");
  if (sigBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(sigBuffer, expectedBuffer)) {
    return null;
  }

  try {
    const payload = JSON.parse(Buffer.from(payloadBase64, "base64url").toString("utf8"));
    if (!payload.userId || payload.purpose !== "pending_2fa" || !payload.expiresAt) {
      return null;
    }
    if (Date.now() > payload.expiresAt) return null;
    return payload;
  } catch {
    return null;
  }
}

/**
 * Revokes an active session token immediately (e.g., on logout)
 */
export function revokeSessionToken(tokenString) {
  if (
    !tokenString ||
    typeof tokenString !== "string" ||
    (!tokenString.startsWith("pst2.") && !tokenString.startsWith("pst."))
  ) {
    return false;
  }
  const parts = tokenString.split(".");
  if (parts.length !== 3) return false;
  const [, payloadBase64, signature] = parts;
  let expiresAt = Date.now() + 7 * 24 * 60 * 60 * 1000;
  try {
    const payload = JSON.parse(Buffer.from(payloadBase64, "base64url").toString("utf8"));
    if (payload?.expiresAt) expiresAt = payload.expiresAt;
  } catch (_) {}
  revokedTokens.set(signature, expiresAt);
  return true;
}

/**
 * Validates a session token string (supports pst2 HMAC-SHA512 and legacy pst HMAC-SHA256)
 * Returns { userId, role, issuedAt, expiresAt } or null if invalid/expired/revoked
 */
export function verifySessionToken(tokenString) {
  if (!tokenString || typeof tokenString !== "string") {
    return null;
  }

  const isV2 = tokenString.startsWith("pst2.");
  const isV1 = !isV2 && tokenString.startsWith("pst.");
  if (!isV2 && !isV1) {
    return null;
  }

  const parts = tokenString.split(".");
  if (parts.length !== 3) {
    return null;
  }

  const [, payloadBase64, signature] = parts;

  // Reject explicitly revoked tokens
  if (revokedTokens.has(signature)) {
    return null;
  }

  // Compute expected signature
  const expectedSignature = isV2
    ? crypto.createHmac("sha512", SESSION_SECRET).update(`pst2.${payloadBase64}`).digest("hex")
    : crypto.createHmac("sha256", SESSION_SECRET).update(payloadBase64).digest("hex");

  // Constant-time comparison to prevent timing attacks
  const sigBuffer = Buffer.from(signature, "hex");
  const expectedBuffer = Buffer.from(expectedSignature, "hex");

  if (sigBuffer.length !== expectedBuffer.length) {
    return null;
  }

  if (!crypto.timingSafeEqual(sigBuffer, expectedBuffer)) {
    return null;
  }

  try {
    const payload = JSON.parse(Buffer.from(payloadBase64, "base64url").toString("utf8"));
    if (!payload.userId || !payload.expiresAt) {
      return null;
    }

    if (Date.now() > payload.expiresAt) {
      return null; // Expired
    }

    return payload;
  } catch {
    return null;
  }
}

/**
 * Extracts raw session token string from headers or cookie
 */
export function extractTokenFromRequest(req) {
  const authHeader = req.headers["authorization"] || req.headers["x-auth-token"];
  let token = null;

  if (authHeader) {
    if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
      token = authHeader.substring(7).trim();
    } else if (typeof authHeader === "string") {
      token = authHeader.trim();
    }
  }

  // Also support extracting from secure cookie if headers not provided
  if (!token && req.headers?.cookie) {
    const match = req.headers.cookie.match(/(?:^|;\s*)pantryo_session=([^;]+)/);
    if (match) {
      token = decodeURIComponent(match[1]).trim();
    }
  }

  return token;
}

/**
 * Extracts and verifies the session token from an Express request
 */
export function getAuthenticatedUserFromRequest(req) {
  const token = extractTokenFromRequest(req);
  if (!token) {
    return null;
  }

  const verifiedPayload = verifySessionToken(token);
  if (!verifiedPayload) {
    return null;
  }

  // Cross-reference user against database to ensure account wasn't deleted or role changed
  const dbUser = dbStore.users.find((u) => u.id === verifiedPayload.userId);
  if (!dbUser) {
    return null;
  }

  // Invalidate tokens issued prior to the user's most recent password change (CWE-613)
  if (dbUser.passwordChangedAt && verifiedPayload.issuedAt) {
    const pwdChangedMs = new Date(dbUser.passwordChangedAt).getTime();
    if (!Number.isNaN(pwdChangedMs) && verifiedPayload.issuedAt < pwdChangedMs - 1000) {
      return null;
    }
  }

  return {
    ...dbUser,
    activeRole: dbUser.role,
  };
}

/**
 * Express middleware: requires any valid authenticated household member session
 */
export function requireAuth(req, res, next) {
  const authUser = getAuthenticatedUserFromRequest(req);
  if (!authUser) {
    return res.status(401).json({
      error: "Authentication required. Please provide a valid session token.",
    });
  }
  req.user = authUser;
  return next();
}
