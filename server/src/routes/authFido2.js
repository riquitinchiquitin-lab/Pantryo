import express from "express";
import { dbStore } from "../services/dbStore.js";
import { fido2Service } from "../services/fido2Service.js";
import {
  getAuthenticatedUserFromRequest,
  issueSessionToken,
  verifyPending2FAToken,
  requireAuth,
} from "../services/sessionTokenService.js";
import { requireAdmin } from "./admin.js";
import { rateLimiter } from "../services/rateLimiter.js";
import {
  generateTotpSecret,
  verifyTotpCode,
  generateOtpAuthUri,
} from "../services/totpService.js";

const router = express.Router();

/**
 * Helper to look up user by ID, email, or username
 */
function findUser(identifier) {
  if (!identifier) return null;
  let decoded = identifier;
  try {
    decoded = decodeURIComponent(identifier);
  } catch (_) {}
  const idStr = String(decoded).trim().toLowerCase();
  const rawIdStr = String(identifier).trim().toLowerCase();

  return dbStore.users.find(
    (u) =>
      u.id === identifier ||
      u.id === decoded ||
      u.id?.toLowerCase() === idStr ||
      u.id?.toLowerCase() === rawIdStr ||
      u.email?.toLowerCase() === idStr ||
      u.email?.toLowerCase() === rawIdStr ||
      u.name?.toLowerCase() === idStr ||
      u.name?.toLowerCase() === rawIdStr
  );
}

/**
 * GET /api/v1/auth/fido2/policy
 * Returns global FIDO2 security policy requiring all household users to use FIDO2
 */
router.get("/policy", (req, res) => {
  try {
    const authUser = getAuthenticatedUserFromRequest(req);
    const policy = dbStore.fido2Policy || { allUsersRequired: false, enforced: false };
    const totalUsers = dbStore.users.length;
    const compliantUsers = dbStore.users.filter(
      (u) => Boolean(u.fido2Enabled && u.fido2Credentials?.length > 0)
    ).length;

    const usersList = authUser
      ? dbStore.users
          .filter((u) => authUser.role === "ADMIN" || u.id === authUser.id)
          .map((u) => ({
            id: u.id,
            name: u.name,
            email: u.email,
            role: u.role,
            avatarUrl: u.avatarUrl,
            fido2Enabled: Boolean(u.fido2Enabled && u.fido2Credentials?.length > 0),
            fido2Enforced: Boolean(u.fido2Enforced),
            credentialsCount: (u.fido2Credentials || []).length,
            isCompliant: Boolean(u.fido2Enabled && u.fido2Credentials?.length > 0) || Boolean(u.totpEnabled && u.totpSecret),
          }))
      : [];

    res.json({
      allUsersRequired: policy.allUsersRequired ?? false,
      enforced: policy.enforced ?? false,
      totalUsers,
      compliantUsers,
      nonCompliantUsers: totalUsers - compliantUsers,
      users: usersList,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/v1/auth/fido2/status/:userId
 * Returns FIDO2 status, enrolled credentials summary, and remaining recovery codes count
 */
router.get("/status/:userId", (req, res) => {
  try {
    const authUser = getAuthenticatedUserFromRequest(req);
    const user = findUser(req.params.userId);
    if (!user) {
      return res.status(404).json({ error: "User not found" });
    }

    const canViewDetails = Boolean(authUser && (authUser.role === "ADMIN" || authUser.id === user.id));

    const credentials = canViewDetails
      ? (user.fido2Credentials || []).map((c) => ({
          id: c.id,
          friendlyName: c.friendlyName,
          counter: c.counter,
          deviceType: c.deviceType,
          createdAt: c.createdAt,
          lastUsedAt: c.lastUsedAt || null,
        }))
      : [];

    const isGlobalEnforced = dbStore.fido2Policy?.allUsersRequired ?? false;
    const hasCredentials = Boolean(user.fido2Enabled && (user.fido2Credentials || []).length > 0);
    const hasTotp = Boolean(user.totpEnabled && user.totpSecret);

    res.json({
      fido2Enabled: hasCredentials,
      fido2Enforced: isGlobalEnforced || Boolean(user.fido2Enforced),
      allUsersRequired: isGlobalEnforced,
      totpEnabled: hasTotp,
      isCompliant: hasCredentials || hasTotp,
      requiresEnrollment: isGlobalEnforced && !hasCredentials && !hasTotp,
      credentialsCount: canViewDetails ? credentials.length : (hasCredentials ? 1 : 0),
      credentials,
      recoveryCodesRemaining: canViewDetails ? (user.recoveryCodes || []).length : 0,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/v1/auth/fido2/register-options
 * Generates WebAuthn registration options for enrolling a hardware key / passkey
 */
router.post("/register-options", requireAuth, async (req, res) => {
  try {
    const { userId } = req.body || {};
    const targetUserId = (req.user.role === "ADMIN" && userId) ? userId : req.user.id;
    const user = findUser(targetUserId);
    if (!user) {
      return res.status(404).json({ error: "User not found" });
    }
    if (req.user.role !== "ADMIN" && req.user.id !== user.id) {
      return res.status(403).json({ error: "Access denied. You can only enroll passkeys for your own account." });
    }

    const options = await fido2Service.createRegistrationOptions(user, req);
    res.json(options);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * POST /api/v1/auth/fido2/register-verify
 * Verifies WebAuthn registration response and registers credential
 */
router.post("/register-verify", requireAuth, async (req, res) => {
  try {
    const { userId, response, friendlyName } = req.body || {};
    const targetUserId = (req.user.role === "ADMIN" && userId) ? userId : req.user.id;
    const user = findUser(targetUserId);
    if (!user) {
      return res.status(404).json({ error: "User not found" });
    }
    if (req.user.role !== "ADMIN" && req.user.id !== user.id) {
      return res.status(403).json({ error: "Access denied. You can only register passkeys for your own account." });
    }
    if (!response) {
      return res.status(400).json({ error: "Missing registration response payload" });
    }

    const result = await fido2Service.verifyRegistration(
      user,
      response,
      friendlyName || "FIDO2 Security Key",
      req
    );

    res.json({
      success: true,
      verified: true,
      credential: result.credential,
      recoveryCodes: result.recoveryCodes,
      message: "FIDO2 key successfully registered and 2FA enabled.",
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * POST /api/v1/auth/fido2/auth-options
 * Generates WebAuthn authentication options for 2FA challenge or discoverable passkey sign-in
 */
router.post("/auth-options", async (req, res) => {
  try {
    const clientIp = req.ip || req.headers["x-forwarded-for"] || "127.0.0.1";
    const { userId, username, discoverable } = req.body || {};
    const targetIdentifier = username || userId || "passkey_options";

    const throttleCheck = rateLimiter.check(clientIp, targetIdentifier);
    if (throttleCheck.throttled) {
      return res.status(429).json({
        error: throttleCheck.message,
        retryAfterMs: throttleCheck.delayMs,
      });
    }

    if (discoverable) {
      const options = await fido2Service.createDiscoverableAuthenticationOptions(req);
      return res.json(options);
    }

    let user = findUser(userId || username);
    if (!user && req.headers["x-user-id"]) {
      user = findUser(req.headers["x-user-id"]);
    }
    if (!user && dbStore.users.length === 1) {
      user = dbStore.users[0];
    }

    const realCreds = (user?.fido2Credentials || []).filter(
      (c) => c.id && !c.id.startsWith("sim_fido2_")
    );

    if (!user || realCreds.length === 0) {
      const options = await fido2Service.createDiscoverableAuthenticationOptions(req);
      return res.json(options);
    }

    user.fido2Enabled = true;

    const options = await fido2Service.createAuthenticationOptions(user, req);
    res.json(options);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * POST /api/v1/auth/fido2/auth-verify
 * Verifies WebAuthn authentication response (user-specific or discoverable passkey)
 */
router.post("/auth-verify", async (req, res) => {
  const clientIp = req.ip || req.headers["x-forwarded-for"] || "127.0.0.1";
  const { userId, username, challengeId, response } = req.body || {};
  const targetIdentifier = username || userId || "passkey_verify";

  try {
    const throttleCheck = rateLimiter.check(clientIp, targetIdentifier);
    if (throttleCheck.throttled) {
      return res.status(429).json({
        error: throttleCheck.message,
        retryAfterMs: throttleCheck.delayMs,
      });
    }

    if (!response) {
      return res.status(400).json({ error: "Missing authentication response payload" });
    }

    let user;
    if (challengeId) {
      const result = await fido2Service.verifyDiscoverableAuthentication(
        challengeId,
        response,
        req
      );
      user = result.user;
    } else {
      user = findUser(userId || username);
      if (!user) {
        rateLimiter.recordFailure(clientIp, targetIdentifier);
        return res.status(404).json({ error: "User not found" });
      }

      // Check if it's a simulated token verification (requires explicit opt-in and non-production mode)
      if (response.id?.startsWith("sim_fido2_")) {
        if (process.env.NODE_ENV === "production" || process.env.ENABLE_AUTH_SIMULATION !== "true") {
          return res.status(403).json({
            error: "Simulated WebAuthn credentials are disabled. Real hardware Passkey or TOTP verification is required.",
          });
        }
        const match = (user.fido2Credentials || []).find((c) => c.id === response.id);
        if (!match) {
          rateLimiter.recordFailure(clientIp, targetIdentifier);
          return res.status(400).json({ error: "Invalid simulated FIDO2 key" });
        }
        match.counter += 1;
        match.lastUsedAt = new Date().toISOString();
        dbStore.schedulePersistToEncryptedDisk(500);
      } else {
        await fido2Service.verifyAuthentication(user, response, req);
      }
    }

    rateLimiter.recordSuccess(clientIp, targetIdentifier);

    const { passwordHash: _, recoveryCodes: __, totpSecret: ___, ...safeUser } = user;
    const token = issueSessionToken(user);

    res.json({
      success: true,
      verified: true,
      user: safeUser,
      token,
      message: "FIDO2 2FA verification successful",
    });
  } catch (err) {
    rateLimiter.recordFailure(clientIp, targetIdentifier);
    res.status(400).json({ error: err.message });
  }
});

/**
 * POST /api/v1/auth/fido2/verify-recovery-code
 * Fallback: verifies single-use recovery code with progressive rate limiting
 */
router.post("/verify-recovery-code", async (req, res) => {
  try {
    const { userId, username, code } = req.body;
    const clientIp = req.ip || req.headers["x-forwarded-for"] || "127.0.0.1";
    const targetIdentifier = username || userId || "anonymous";

    const throttleCheck = rateLimiter.check(clientIp, targetIdentifier);
    if (throttleCheck.throttled) {
      return res.status(429).json({
        error: throttleCheck.message,
        retryAfterMs: throttleCheck.delayMs,
      });
    }

    const user = findUser(userId || username);
    if (!user) {
      rateLimiter.recordFailure(clientIp, targetIdentifier);
      return res.status(404).json({ error: "User not found" });
    }
    if (!code) {
      return res.status(400).json({ error: "Recovery code is required" });
    }

    const result = fido2Service.verifyRecoveryCode(user, code);
    if (!result.success) {
      rateLimiter.recordFailure(clientIp, targetIdentifier);
      return res.status(400).json({ error: result.error || "Invalid recovery code" });
    }

    rateLimiter.recordSuccess(clientIp, targetIdentifier);

    const { passwordHash: _, recoveryCodes: __, totpSecret: ___, ...safeUser } = user;
    const token = issueSessionToken(user);

    res.json({
      success: true,
      verified: true,
      user: safeUser,
      token,
      remainingCodes: result.remainingCodes,
      message: "Recovery code accepted. 1 single-use code consumed.",
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/v1/auth/fido2/simulate-enroll
 * Fast virtual enrollment for testing without hardware (prohibited when installed)
 */
router.post("/simulate-enroll", requireAuth, (req, res) => {
  try {
    const isProd = process.env.NODE_ENV === "production";
    const isSimulationAllowed = process.env.ENABLE_AUTH_SIMULATION === "true";
    if (isProd || !isSimulationAllowed) {
      return res.status(403).json({
        error: "Virtual testing bypass is disabled. Real hardware Passkey (Touch ID, Face ID, YubiKey) or 6-digit TOTP code is required.",
      });
    }

    const { userId, friendlyName } = req.body;
    const targetUserId = userId || req.user.id;
    // Users can only enroll for themselves unless caller is admin
    if (req.user.role !== "ADMIN" && req.user.id !== targetUserId) {
      return res.status(403).json({ error: "Unauthorized enrollment attempt." });
    }

    const user = findUser(targetUserId);
    if (!user) {
      return res.status(404).json({ error: "User not found" });
    }

    const result = fido2Service.simulateEnroll(
      user,
      friendlyName || "Passkey Virtual Token"
    );

    res.json({
      success: true,
      verified: true,
      credential: result.credential,
      recoveryCodes: result.recoveryCodes,
      message: "Virtual FIDO2 passkey enrolled successfully.",
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/v1/auth/fido2/simulate-auth
 * Fast virtual authentication challenge for sandbox testing (requires explicit opt-in outside production)
 */
router.post("/simulate-auth", (req, res) => {
  try {
    const isProd = process.env.NODE_ENV === "production";
    const isSimulationAllowed = process.env.ENABLE_AUTH_SIMULATION === "true";
    if (isProd || !isSimulationAllowed) {
      return res.status(403).json({
        error: "Virtual testing bypass is disabled. Real hardware Passkey (Touch ID, Face ID, YubiKey) or 6-digit TOTP code is required.",
      });
    }

    const { userId, credentialId } = req.body;
    const user = findUser(userId);
    if (!user) {
      return res.status(404).json({ error: "User not found" });
    }

    const result = fido2Service.simulateAuthenticate(user, credentialId);
    if (!result.success) {
      return res.status(400).json({ error: result.error || "Simulation failed" });
    }

    const { passwordHash: _, recoveryCodes: __, totpSecret: ___, ...safeUser } = user;
    const token = issueSessionToken(user);

    res.json({
      success: true,
      verified: true,
      user: safeUser,
      token,
      message: "FIDO2 virtual cryptographic signature verified.",
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/v1/auth/fido2/recovery-codes/regenerate
 * Generates a new fresh set of 8 emergency recovery codes
 */
router.post("/recovery-codes/regenerate", requireAuth, (req, res) => {
  try {
    const { userId } = req.body;
    const targetUserId = userId || req.user.id;

    if (req.user.role !== "ADMIN" && req.user.id !== targetUserId) {
      return res.status(403).json({ error: "Access denied. You can only regenerate your own recovery codes." });
    }

    const user = findUser(targetUserId);
    if (!user) {
      return res.status(404).json({ error: "User not found" });
    }

    const newCodes = fido2Service.generateNewRecoveryCodes(user);
    res.json({
      success: true,
      recoveryCodes: newCodes,
      message: "8 new recovery codes generated. Previous codes have been invalidated.",
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * DELETE /api/v1/auth/fido2/credentials/:credentialId
 * Removes an enrolled key or 'all' keys
 */
router.delete("/credentials/:credentialId", requireAuth, (req, res) => {
  try {
    const requestedUserId = req.query.userId || req.body?.userId;
    const targetUserId = (req.user.role === "ADMIN" && requestedUserId) ? requestedUserId : req.user.id;
    const user = findUser(targetUserId);
    if (!user) {
      return res.status(404).json({ error: "User not found" });
    }

    const { credentialId } = req.params;
    if (credentialId === "all") {
      fido2Service.removeAllCredentials(user);
      return res.json({
        success: true,
        fido2Enabled: false,
        remainingCount: 0,
        credentials: [],
        message: "All FIDO2 keys removed successfully.",
      });
    }

    const ok = fido2Service.removeCredential(user, credentialId);
    if (!ok) {
      return res.status(404).json({ error: "Credential not found or already deleted" });
    }

    res.json({
      success: true,
      fido2Enabled: Boolean(user.fido2Enabled),
      remainingCount: (user.fido2Credentials || []).length,
      credentials: user.fido2Credentials || [],
      message: "FIDO2 security key removed successfully.",
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/v1/auth/fido2/delete-credential
 * POST fallback alternative for deleting a key
 */
router.post("/delete-credential", requireAuth, (req, res) => {
  try {
    const { userId, credentialId } = req.body || {};
    const targetUserId = (req.user.role === "ADMIN" && userId) ? userId : req.user.id;
    const user = findUser(targetUserId);
    if (!user) {
      return res.status(404).json({ error: "User not found" });
    }

    if (!credentialId || credentialId === "all") {
      fido2Service.removeAllCredentials(user);
      return res.json({
        success: true,
        fido2Enabled: false,
        remainingCount: 0,
        credentials: [],
        message: "All FIDO2 keys removed successfully.",
      });
    }

    const ok = fido2Service.removeCredential(user, credentialId);
    if (!ok) {
      return res.status(404).json({ error: "Credential not found or already deleted" });
    }

    res.json({
      success: true,
      fido2Enabled: Boolean(user.fido2Enabled),
      remainingCount: (user.fido2Credentials || []).length,
      credentials: user.fido2Credentials || [],
      message: "FIDO2 security key removed successfully.",
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/v1/auth/fido2/toggle-enforcement
 * Toggles or reinforces FIDO2 requirement for all users or a specific user (Admin only)
 */
router.post("/toggle-enforcement", requireAdmin, (req, res) => {
  try {
    const { userId, enforced, allUsers } = req.body || {};
    const willEnforce = enforced !== undefined ? Boolean(enforced) : true;

    if (allUsers || !userId) {
      dbStore.fido2Policy = {
        allUsersRequired: willEnforce,
        enforced: willEnforce,
        updatedAt: new Date().toISOString(),
      };
      dbStore.users.forEach((u) => {
        u.fido2Enforced = willEnforce;
      });
      dbStore.persistToEncryptedDisk();
      return res.json({
        success: true,
        allUsersRequired: willEnforce,
        fido2Enforced: willEnforce,
        message: willEnforce
          ? "FIDO2 est désormais strictement obligatoire pour TOUS les utilisateurs."
          : "Politique FIDO2 assouplie.",
      });
    }

    const user = findUser(userId);
    if (!user) {
      return res.status(404).json({ error: "User not found" });
    }

    user.fido2Enforced = willEnforce;
    dbStore.persistToEncryptedDisk();

    res.json({
      success: true,
      fido2Enforced: user.fido2Enforced,
      allUsersRequired: dbStore.fido2Policy?.allUsersRequired ?? false,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * ============================================================================
 * 2ND FACTOR (TOTP) 6-DIGIT CODE AUTHENTICATION
 * ============================================================================
 */

/**
 * POST /api/v1/auth/fido2/totp/setup
 * Generates a new 6-digit TOTP secret and QR code URI for authenticator apps
 */
router.post("/totp/setup", requireAuth, (req, res) => {
  try {
    const { userId } = req.body;
    const targetUserId = (req.user.role === "ADMIN" && userId) ? userId : req.user.id;
    const user = findUser(targetUserId);
    if (!user) {
      return res.status(404).json({ error: "User not found" });
    }

    const secret = generateTotpSecret(20);
    const otpAuthUri = generateOtpAuthUri(user.email || user.name, "Pantryo", secret);

    res.json({
      success: true,
      secret,
      otpAuthUri,
      message: "Scan the secret or QR code into your authenticator app.",
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/v1/auth/fido2/totp/confirm
 * Confirms and activates TOTP 6-digit 2FA by verifying the first 6-digit code
 */
router.post("/totp/confirm", requireAuth, (req, res) => {
  try {
    const { userId, secret, code } = req.body;
    const targetUserId = (req.user.role === "ADMIN" && userId) ? userId : req.user.id;
    const user = findUser(targetUserId);
    if (!user) {
      return res.status(404).json({ error: "User not found" });
    }
    if (!secret || !code) {
      return res.status(400).json({ error: "Secret and 6-digit verification code are required" });
    }

    const isValid = verifyTotpCode(secret, code);
    if (!isValid) {
      return res.status(400).json({
        error: "Code 6 chiffres invalide ou expiré. Veuillez vérifier l'heure de votre appareil.",
      });
    }

    // Save secret to user and enable TOTP
    dbStore.setTotpSecret(user.id, secret);

    // If user didn't have recovery codes, generate them now
    let recoveryCodes = null;
    if (!user.recoveryCodes || user.recoveryCodes.length === 0) {
      recoveryCodes = fido2Service.generateNewRecoveryCodes(user);
    }

    const { passwordHash: _, recoveryCodes: __, totpSecret: ___, ...safeUser } = user;
    safeUser.totpEnabled = true;
    safeUser.isCompliant = true;

    res.json({
      success: true,
      verified: true,
      user: safeUser,
      recoveryCodes,
      message: "2ème facteur à 6 chiffres configuré avec succès !",
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/v1/auth/fido2/totp/verify
 * Verifies a 6-digit 2FA code during login with progressive rate limiting
 */
router.post("/totp/verify", async (req, res) => {
  try {
    const { userId, username, code, pending2FAToken } = req.body;
    const clientIp = req.ip || req.headers["x-forwarded-for"] || "127.0.0.1";
    const targetIdentifier = username || userId || "anonymous";

    const throttleCheck = rateLimiter.check(clientIp, targetIdentifier);
    if (throttleCheck.throttled) {
      return res.status(429).json({
        error: throttleCheck.message,
        retryAfterMs: throttleCheck.delayMs,
      });
    }

    const user = findUser(userId || username);
    if (!user) {
      rateLimiter.recordFailure(clientIp, targetIdentifier);
      return res.status(404).json({ error: "User not found" });
    }

    // Bind TOTP 2FA to prior password authentication (pending2FAToken) or an already-authenticated session (CWE-287)
    const activeSessionUser = getAuthenticatedUserFromRequest(req);
    const pendingPayload = verifyPending2FAToken(
      pending2FAToken || req.headers["x-pending-2fa-token"]
    );
    const hasValidFirstFactor =
      Boolean(pendingPayload && pendingPayload.userId === user.id) ||
      Boolean(activeSessionUser);

    if (!hasValidFirstFactor) {
      rateLimiter.recordFailure(clientIp, targetIdentifier);
      return res.status(401).json({
        error: "Password verification is required before completing 6-digit 2FA. Please sign in with your password again.",
      });
    }

    if (!user.totpSecret) {
      return res.status(400).json({ error: "Le 2ème facteur à 6 chiffres n'est pas activé sur ce compte" });
    }

    const isValid = verifyTotpCode(user.totpSecret, code);
    if (!isValid) {
      rateLimiter.recordFailure(clientIp, targetIdentifier);
      return res.status(400).json({
        error: "Code à 6 chiffres incorrect ou expiré. Vérifiez votre application d'authentification.",
      });
    }

    rateLimiter.recordSuccess(clientIp, targetIdentifier);

    const { passwordHash: _, recoveryCodes: __, totpSecret: ___, ...safeUser } = user;
    safeUser.totpEnabled = true;
    const token = issueSessionToken(user);

    res.json({
      success: true,
      verified: true,
      user: safeUser,
      token,
      message: "Authentification à 2 facteurs (6 chiffres) validée avec succès.",
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
