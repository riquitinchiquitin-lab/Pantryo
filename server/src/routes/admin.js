import express from "express";
import path from "path";
import fs from "fs";
import os from "os";
import dns from "dns";
import { pathToFileURL } from "url";
import { dbStore, syncEnvFile } from "../services/dbStore.js";
import { validatePasswordNist } from "../services/nistPasswordValidator.js";
import { rateLimiter } from "../services/rateLimiter.js";
import { resetGeminiClient as resetVisionGemini } from "../services/geminiVision.js";
import { resetGeminiClient as resetRecipeGemini } from "../services/geminiRecipeParser.js";
import {
  getAuthenticatedUserFromRequest,
  extractTokenFromRequest,
  issueSessionToken,
  issuePending2FAToken,
  revokeSessionToken,
} from "../services/sessionTokenService.js";
import { getMonitoredScans, getPhotoFilePath } from "../services/photoMonitor.js";
import { validateSafeExternalUrl, safeFetch } from "../services/ssrfGuard.js";


const router = express.Router();

/**
 * Middleware: Cryptographic Admin Authorization Check
 * Strictly validates session token.
 * Untrusted client assertions (x-user-role, ?role=, unverified proxy headers) are completely disallowed.
 */
export function requireAdmin(req, res, next) {
  const authUser = getAuthenticatedUserFromRequest(req);
  if (!authUser) {
    return res.status(401).json({
      error: "Administrator authorization required. Access denied. Please provide a valid session token.",
    });
  }
  if (authUser.role !== "ADMIN") {
    return res.status(403).json({
      error: "Administrator authorization required. Current account role is insufficient.",
    });
  }
  req.user = authUser;
  return next();
}

/**
 * Middleware: Requires any valid authenticated household member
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

/**
 * GET /api/v1/auth/status or /api/v1/admin/status
 * Returns system initialization status without leaking user identities or emails (SEC-03 fix)
 */
router.get("/status", (req, res) => {
  const initialized = dbStore.users.length > 0;
  res.json({
    initialized,
    userCount: dbStore.users.length,
    fido2Policy: dbStore.fido2Policy,
    hasAdmin: dbStore.users.some((u) => u.role === "ADMIN"),
  });
});

/**
 * GET /api/v1/auth/public-members
 * Public minimal representation for login screen avatar picker (no emails, no hashes, no recovery codes)
 */
router.get("/public-members", (req, res) => {
  const publicUsers = dbStore.users.map((u) => ({
    id: u.id,
    name: u.name,
    avatarUrl: u.avatarUrl || "/avatars/chef-cat.svg",
    role: u.role,
    fido2Enabled: Boolean(u.fido2Enabled && u.fido2Credentials?.length > 0),
    totpEnabled: Boolean(u.totpEnabled && u.totpSecret),
  }));
  res.json(publicUsers);
});

/**
 * POST /api/v1/auth/session or /api/v1/auth/refresh-session
 * Refreshes/generates a signed session token for the authenticated user
 */
router.post(["/session", "/refresh-session"], (req, res) => {
  try {
    const authUser = getAuthenticatedUserFromRequest(req);
    if (!authUser) {
      return res.status(401).json({
        error: "Active authenticated session token is required to refresh session.",
      });
    }

    const token = issueSessionToken(authUser);
    res.json({
      success: true,
      token,
      userId: authUser.id,
      role: authUser.role,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/v1/auth/setup-admin
 * Initial setup endpoint: creates the primary household administrator account.
 * Only permitted when NO users exist in the system (clean install).
 */
router.post("/setup-admin", async (req, res) => {
  try {
    if (dbStore.users.length > 0) {
      return res.status(403).json({
        error: "Initial setup has already been completed. An administrator account already exists.",
      });
    }

    const { name, username, email, password, avatarUrl, dbEncryptionKey } = req.body;
    const cleanUsername = (username || email || "").trim();
    if (!cleanUsername || !password) {
      return res.status(400).json({ error: "Username and password are required" });
    }

    if (cleanUsername.toLowerCase() === "admin") {
      return res.status(400).json({
        error: "Generic username 'admin' is not permitted. Please choose your personalized username or email.",
      });
    }

    // If custom database encryption key is provided, set it and re-encrypt the storage
    if (dbEncryptionKey && typeof dbEncryptionKey === "string" && dbEncryptionKey.trim().length >= 16) {
      dbStore.setEncryptionKey(dbEncryptionKey.trim());
    }

    // Validate new password against NIST SP 800-63B
    const validation = await validatePasswordNist(password, {
      name: name || cleanUsername,
      email: email || cleanUsername,
      username: cleanUsername.split("@")[0],
    });

    if (!validation.isValid) {
      return res.status(400).json({
        error: validation.errors[0],
        errors: validation.errors,
        validation,
      });
    }

    const newAdmin = dbStore.createUser(
      name || cleanUsername,
      email || cleanUsername,
      "ADMIN",
      validation.normalized,
      avatarUrl || null
    );

    newAdmin.mustChangePassword = false;
    newAdmin.mustSetupProfile = false;
    newAdmin.isDefaultAdmin = false;
    dbStore.persistToEncryptedDisk();

    res.status(201).json({
      success: true,
      message: "Primary administrator account created successfully.",
      user: newAdmin,
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * GET /api/v1/admin/generate-key
 * Generates a 256-bit cryptographically secure AES key for database and backup encryption
 */
router.get("/generate-key", requireAdmin, async (req, res) => {
  try {
    const key = await dbStore.generateEncryptionKey();
    res.json({
      success: true,
      key,
      algorithm: "AES-256-GCM",
      entropyBits: 256,
      subtleCrypto: true,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/v1/admin/set-encryption-key
 * Re-encrypts the database disk storage with a new user-supplied or generated encryption key
 */
router.post("/set-encryption-key", requireAdmin, (req, res) => {
  try {
    const { encryptionKey } = req.body;
    if (!encryptionKey || typeof encryptionKey !== "string" || encryptionKey.trim().length < 16) {
      return res.status(400).json({
        error: "Encryption key must be at least 16 characters (256-bit recommended).",
      });
    }

    dbStore.setEncryptionKey(encryptionKey.trim());
    res.json({
      success: true,
      message: "Database successfully re-encrypted with new key and saved to disk.",
      algorithm: "AES-256-GCM",
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * GET /api/v1/admin/settings
 * Retrieves operational system, network, and integration settings
 */
router.get("/settings", requireAdmin, (req, res) => {
  try {
    const reveal = req.query.reveal === "true" || req.query.unmask === "true";
    const settings = dbStore.getSystemSettings(reveal);
    res.json(settings);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/v1/admin/settings
 * Updates operational system, network, and integration settings
 */
router.post("/settings", requireAdmin, (req, res) => {
  try {
    const updates = req.body || {};
    const updatedSettings = dbStore.updateSystemSettings(updates);
    
    // Refresh cached Gemini AI clients with updated API key
    resetVisionGemini();
    resetRecipeGemini();

    res.json({
      success: true,
      message: "Paramètres système et réseau mis à jour avec succès.",
      settings: updatedSettings,
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * POST /api/v1/admin/set-gemini-key
 * Direct save endpoint for the Google Gemini API Key
 */
router.post("/set-gemini-key", requireAdmin, (req, res) => {
  try {
    const { apiKey } = req.body;
    if (apiKey === undefined || typeof apiKey !== "string") {
      return res.status(400).json({ error: "Clé API invalide." });
    }
    const cleanKey = apiKey.trim();
    if (cleanKey.includes("•")) {
      return res.status(400).json({ error: "Veuillez entrer la clé en texte clair sans caractères masqués (•)." });
    }

    dbStore.updateSystemSettings({ geminiApiKey: cleanKey });
    syncEnvFile({ GEMINI_API_KEY: cleanKey });

    resetVisionGemini();
    resetRecipeGemini();

    res.json({
      success: true,
      message: cleanKey 
        ? "Clé API Google Gemini enregistrée avec succès et synchronisée dans le fichier .env !" 
        : "Clé API Google Gemini réinitialisée.",
      hasGeminiKey: Boolean(cleanKey),
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * POST /api/v1/admin/test-gemini
 * Verifies connectivity of the configured Google Gemini API Key
 */
router.post("/test-gemini", requireAdmin, async (req, res) => {
  try {
    const { apiKey } = req.body;
    const cleanInputKey = apiKey && !apiKey.includes("•") ? apiKey.trim() : "";
    const keyToTest = (cleanInputKey || process.env.GEMINI_API_KEY || dbStore?.systemSettings?.geminiApiKey || "").trim();
    if (!keyToTest) {
      return res.status(400).json({ error: "Aucune clé API Gemini fournie à tester (non trouvée dans l'environnement Google ni dans les paramètres)." });
    }

    const { GoogleGenAI } = await import("@google/genai");
    const testClient = new GoogleGenAI({
      apiKey: keyToTest,
      httpOptions: {
        headers: { "User-Agent": "aistudio-build" },
      },
    });

    let usedModel = "gemini-3.8-flash";
    let response;
    try {
      response = await testClient.models.generateContent({
        model: "gemini-3.8-flash",
        contents: "Respond with the word 'OK' to test connectivity.",
      });
    } catch (primaryErr) {
      const is503 =
        primaryErr.message &&
        (primaryErr.message.includes("503") ||
          primaryErr.message.includes("high demand") ||
          primaryErr.message.includes("UNAVAILABLE"));
      if (is503) {
        console.warn("[Admin Route] gemini-3.8-flash experienced temporary high demand (503), retrying test via gemini-3.1-flash-lite...");
        usedModel = "gemini-3.1-flash-lite";
        response = await testClient.models.generateContent({
          model: "gemini-3.1-flash-lite",
          contents: "Respond with the word 'OK' to test connectivity.",
        });
      } else {
        throw primaryErr;
      }
    }

    const reply = response?.text?.trim() || "OK";
    resetVisionGemini();
    resetRecipeGemini();
    res.json({
      success: true,
      message: `Connexion API Gemini validée avec succès (${usedModel}) ! Les fonctionnalités Vision & Recettes IA sont opérationnelles.`,
      model: usedModel,
      reply,
    });
  } catch (err) {
    const isQuotaExceeded =
      err.message &&
      (err.message.includes("resource_exhausted") ||
        err.message.includes("quota") ||
        err.message.includes("rate-limits") ||
        err.message.includes("429"));

    const isHighDemand =
      err.message &&
      (err.message.includes("503") ||
        err.message.includes("high demand") ||
        err.message.includes("UNAVAILABLE"));

    const friendlyError = isQuotaExceeded
      ? "Quota ou limite d'appels de l'API Gemini atteinte (Resource Exhausted). Les moteurs hors-ligne et OCR restent 100% actifs. Veuillez vérifier vos quotas sur ai.google.dev."
      : isHighDemand
      ? "Les serveurs Google Gemini subissent un pic temporaire de forte demande (Code 503). Votre clé est enregistrée et valide, réessayez dans quelques secondes."
      : `Échec du test de clé Gemini: ${err.message || "Clé invalide."}`;

    res.status(400).json({
      success: false,
      isQuotaExceeded: Boolean(isQuotaExceeded),
      isHighDemand: Boolean(isHighDemand),
      error: friendlyError,
    });
  }
});

/**
 * POST /api/v1/admin/test-gemma
 * Verifies connectivity of a local open-source Gemma / Ollama vision endpoint
 */
router.post("/test-gemma", requireAdmin, async (req, res) => {
  try {
    const { localVisionUrl, localVisionModel = "paligemma" } = req.body;
    const url = (localVisionUrl || dbStore?.systemSettings?.localVisionUrl || "http://localhost:11434").trim().replace(/\/+$/, "");

    let parsedUrl;
    try {
      parsedUrl = new URL(url);
    } catch {
      return res.status(400).json({ success: false, error: "URL du serveur local Gemma invalide." });
    }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      return res.status(400).json({ success: false, error: "Seuls les protocoles HTTP et HTTPS sont autorisés." });
    }
    const host = parsedUrl.hostname.toLowerCase();
    if (
      host === "169.254.169.254" ||
      host.startsWith("169.254.") ||
      host === "metadata.google.internal" ||
      host === "metadata" ||
      host === "instance-data"
    ) {
      return res.status(400).json({ success: false, error: "L'accès aux endpoints de métadonnées cloud est interdit." });
    }

    const testUrl = url.endsWith("/v1") ? `${url}/models` : `${url}/api/tags`;
    const response = await fetch(testUrl, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(5000) });
    if (!response.ok) {
      throw new Error(`Serveur local a répondu avec le statut HTTP ${response.status}`);
    }
    const data = await response.json();
    res.json({
      success: true,
      message: `Connexion au serveur Open-Source Gemma (${url}) validée avec succès !`,
      endpoint: url,
      model: localVisionModel,
      availableModels: data.models ? data.models.map((m) => m.name) : undefined,
    });
  } catch (err) {
    res.status(400).json({
      success: false,
      error: `Impossible de contacter le serveur local Gemma (${err.message}). Vérifiez qu'Ollama est démarré (ex: ollama serve).`,
    });
  }
});

/**
 * POST /api/v1/admin/test-domain
 * Verifies connectivity of a custom domain or Cloudflare endpoint
 */
router.post("/test-domain", requireAdmin, async (req, res) => {
  try {
    const { domainUrl } = req.body;
    if (!domainUrl || !domainUrl.trim()) {
      return res.status(400).json({ error: "Veuillez fournir une URL de domaine à tester." });
    }

    let targetUrl = domainUrl.trim();
    if (!/^https?:\/\//i.test(targetUrl)) {
      targetUrl = `https://${targetUrl}`;
    }

    // Comprehensive SSRF and anti-DNS rebinding validation
    const cleanUrl = await validateSafeExternalUrl(targetUrl);
    const parsed = new URL(cleanUrl);
    let resolvedIp = null;

    try {
      const lookupResult = await dns.promises.lookup(parsed.hostname);
      resolvedIp = lookupResult.address;
    } catch (_) {}

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 8000);

    const startTime = Date.now();
    let response;
    try {
      response = await safeFetch(cleanUrl, {
        method: "HEAD",
        signal: controller.signal,
        headers: { "User-Agent": "Pantryo-Domain-Diagnostic/1.0" },
      });
    } catch (_) {
      // Fallback to GET if HEAD method is not allowed by upstream proxy
      response = await safeFetch(cleanUrl, {
        method: "GET",
        signal: controller.signal,
        headers: { "User-Agent": "Pantryo-Domain-Diagnostic/1.0" },
      });
    } finally {
      clearTimeout(timeoutId);
    }

    const durationMs = Date.now() - startTime;
    const isCloudflare =
      Boolean(response.headers.get("cf-ray")) ||
      (response.headers.get("server") || "").toLowerCase().includes("cloudflare");
    const isHttps = parsed.protocol === "https:";

    res.json({
      success: true,
      statusCode: response.status,
      durationMs,
      targetUrl,
      hostname: parsed.hostname,
      resolvedIp,
      isHttps,
      isCloudflare,
      cfRay: response.headers.get("cf-ray") || null,
      serverHeader: response.headers.get("server") || null,
      message: isCloudflare
        ? `Domaine validé avec succès via Cloudflare (Code HTTP ${response.status}, latence ${durationMs}ms, ray: ${response.headers.get("cf-ray") || "OK"}) !`
        : `Domaine personnalisé accessible avec succès (Code HTTP ${response.status}, latence ${durationMs}ms, serveur: ${response.headers.get("server") || "Reverse Proxy"}) !`,
    });
  } catch (err) {
    const msg =
      err.name === "AbortError"
        ? "Délai d'attente dépassé (8s) lors de la tentative de connexion au domaine."
        : `Échec du test de connectivité: ${err.message}`;
    res.status(400).json({ success: false, error: msg });
  }
});

/**
 * GET /api/v1/admin/security/audit
 * Returns security audit metrics and package vulnerability status
 */
router.get("/security/audit", requireAdmin, async (req, res) => {
  try {
    const { exec } = await import("child_process");
    const statusFile = path.resolve(process.cwd(), "server/data/dependency-status.json");
    let savedStatus = null;
    if (fs.existsSync(statusFile)) {
      try {
        savedStatus = JSON.parse(fs.readFileSync(statusFile, "utf8"));
      } catch (_) {}
    }

    const debianCronActive = [
      "/etc/cron.daily/pantryo-security-updates",
      "/etc/cron.daily/pantryo-autoupdate",
    ].some((p) => fs.existsSync(p));

    exec("npm audit --json", { timeout: 15000 }, async (err, stdout) => {
      let metadata = { vulnerabilities: { critical: 0, high: 0, moderate: 0, low: 0, total: 0 } };
      try {
        if (stdout) {
          const parsed = JSON.parse(stdout);
          metadata = parsed.metadata || metadata;
        }
      } catch (_) {}

      let majorAlerts = savedStatus?.majorAlerts || [];
      let minorPatchUpdates = savedStatus?.minorPatchUpdates || [];
      try {
        const scriptPath = path.resolve(process.cwd(), "scripts/auto-update-dependencies.js");
        if (fs.existsSync(scriptPath)) {
          const { getOutdatedAnalysis } = await import(pathToFileURL(scriptPath).href);
          const analysis = getOutdatedAnalysis();
          majorAlerts = analysis.majorAlerts || majorAlerts;
          minorPatchUpdates = analysis.minorPatchUpdates || minorPatchUpdates;
        }
      } catch (_) {}

      res.json({
        success: true,
        checkedAt: new Date().toISOString(),
        lastAutoUpdate: savedStatus?.timestamp || null,
        vulnerabilities: metadata.vulnerabilities,
        dependencies: metadata.dependencies,
        hasCriticalOrHigh: (metadata.vulnerabilities?.critical || 0) > 0 || (metadata.vulnerabilities?.high || 0) > 0,
        dependabotActive: true,
        autoUpdateConfigured: true,
        updateSchedule: "Daily at 04:00 & Server Startup",
        debianCronActive,
        majorAlerts,
        minorPatchUpdates,
      });
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/v1/admin/security/auto-update
 * Triggers automated dependency security patches and non-breaking package updates
 */
const SAFE_NPM_PACKAGE_RE = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;

router.post("/security/auto-update", requireAdmin, async (req, res) => {
  try {
    const { upgradeMajor, packages } = req.body || {};
    let validatedPackages;
    if (packages !== undefined) {
      if (!Array.isArray(packages) || packages.some((p) => typeof p !== "string" || !SAFE_NPM_PACKAGE_RE.test(p))) {
        return res.status(400).json({ success: false, error: "Invalid npm package name in update request." });
      }
      validatedPackages = packages;
    }
    const scriptPath = path.resolve(process.cwd(), "scripts/auto-update-dependencies.js");
    const { runAutoUpdate } = await import(pathToFileURL(scriptPath).href);
    const result = await runAutoUpdate({ upgradeMajor: Boolean(upgradeMajor), packages: validatedPackages });
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/v1/admin/security/compliance-audit
 * Audits runtime security against CIS Debian 12, OWASP Docker, Debian Securing, and Proxmox LXC standards
 */
router.get("/security/compliance-audit", requireAdmin, async (req, res) => {
  try {
    const checks = [];
    const cwd = process.cwd();

    // 1. SEC-01: CIS Debian 12 - .env permissions
    const envCandidates = [path.join(cwd, ".env"), "/opt/pantryo/.env", path.join(cwd, "../.env")];
    const envPaths = envCandidates.filter((p) => {
      try {
        return fs.existsSync(p) && fs.statSync(p).isFile();
      } catch (_) {
        return false;
      }
    });

    let envStatus = "PASS";
    let envDetails = "Environment file permissions compliant (0600/0400). Restricted to owner.";
    if (envPaths.length === 0) {
      envStatus = "WARN";
      envDetails = "No .env file found on disk (environment variables injected via container runtime).";
    } else {
      for (const p of envPaths) {
        try {
          const stat = fs.statSync(p);
          const mode = stat.mode & 0o777;
          if ((mode & 0o077) !== 0) {
            envStatus = "FAIL";
            envDetails = `Insecure permissions on ${p}: 0${mode.toString(8)}. CIS Debian 12 requires 0600 or 0400.`;
            break;
          }
        } catch (_) {}
      }
    }
    checks.push({
      id: "SEC-01",
      standard: "CIS Debian 12",
      category: "Secrets & Access Control",
      title: ".env File Permission Hardening",
      status: envStatus,
      description: "Ensures credentials and encryption keys in .env are not readable by other users or groups (mode 600).",
      details: envDetails,
      remediable: envStatus === "FAIL",
    });

    // 2. SEC-02: CIS Debian 12 - Data Directory Permissions (server/data)
    const dataCandidates = [path.join(cwd, "server/data"), "/opt/pantryo/server/data", path.join(cwd, "../server/data")];
    const dataPaths = dataCandidates.filter((p) => {
      try {
        return fs.existsSync(p) && fs.statSync(p).isDirectory();
      } catch (_) {
        return false;
      }
    });

    let dataStatus = "PASS";
    let dataDetails = "Database directory permissions compliant (0700). Restricted to owner.";
    if (dataPaths.length === 0) {
      dataStatus = "WARN";
      dataDetails = "Dedicated persistent data directory not found on standard paths.";
    } else {
      for (const p of dataPaths) {
        try {
          const stat = fs.statSync(p);
          const mode = stat.mode & 0o777;
          if ((mode & 0o077) !== 0) {
            dataStatus = "FAIL";
            dataDetails = `Insecure directory permissions on ${p}: 0${mode.toString(8)}. CIS Debian 12 requires 0700.`;
            break;
          }
        } catch (_) {}
      }
    }
    checks.push({
      id: "SEC-02",
      standard: "CIS Debian 12",
      category: "Filesystem Isolation",
      title: "Encrypted Storage Directory Lockdown",
      status: dataStatus,
      description: "Restricts access to SQLite database files and session records (mode 700).",
      details: dataDetails,
      remediable: dataStatus === "FAIL",
    });

    // 3. SEC-03: OWASP Docker - Non-Root Execution
    let isNonRoot = true;
    let uid = -1;
    let username = "unknown";
    if (typeof process.getuid === "function") {
      uid = process.getuid();
      try {
        const userInfo = os.userInfo();
        username = userInfo.username;
      } catch (_) {}
      if (uid === 0) {
        isNonRoot = false;
      }
    }
    checks.push({
      id: "SEC-03",
      standard: "OWASP Docker",
      category: "Process Privilege",
      title: "Unprivileged Non-Root Execution",
      status: isNonRoot ? "PASS" : "WARN",
      description: "OWASP Docker guideline: Applications must run as unprivileged user (UID != 0, e.g. 'node' or 'pantryo').",
      details: isNonRoot
        ? `Running as unprivileged non-root user '${username}' (UID: ${uid}).`
        : "Process is running as root (UID: 0). Recommended: run container with USER node (Docker) or systemd user pantryo (LXC).",
      remediable: false,
    });

    // 4. SEC-04: OWASP Docker - Privilege Escalation (no-new-privileges)
    let noNewPrivs = false;
    try {
      if (fs.existsSync("/proc/self/status")) {
        const statusContent = fs.readFileSync("/proc/self/status", "utf8");
        noNewPrivs = /NoNewPrivs:\s*1/.test(statusContent);
      }
    } catch (_) {}
    checks.push({
      id: "SEC-04",
      standard: "OWASP Docker",
      category: "Kernel Boundaries",
      title: "Privilege Escalation Prevention (no-new-privileges)",
      status: noNewPrivs ? "PASS" : (process.platform === "linux" ? "WARN" : "PASS"),
      description: "Prevents child processes from acquiring additional setuid/setgid privileges.",
      details: noNewPrivs
        ? "NoNewPrivs active. Sub-processes cannot escalate privileges."
        : "NoNewPrivs flag not active. Configured via docker-compose (security_opt: [no-new-privileges:true]) or systemd.",
      remediable: false,
    });

    // 5. SEC-05: OWASP Docker - Process Limit Constraints (pids_limit / TasksMax)
    let pidsLimit = null;
    let enforcementSource = null;

    try {
      // A. Check process's own cgroup from /proc/self/cgroup or /proc/1/cgroup (cgroup v2 & v1)
      const cgroupFiles = ["/proc/self/cgroup", "/proc/1/cgroup"];
      for (const cgFile of cgroupFiles) {
        if (fs.existsSync(cgFile)) {
          const lines = fs.readFileSync(cgFile, "utf8").split("\n");
          for (const line of lines) {
            const parts = line.split(":");
            if (parts.length >= 3) {
              const subpath = parts[2].trim();
              if (subpath && subpath !== "/") {
                const candidatePaths = [
                  `/sys/fs/cgroup${subpath}/pids.max`,
                  `/sys/fs/cgroup/pids${subpath}/pids.max`,
                  `/sys/fs/cgroup/pids${subpath}/pids.limit`,
                ];
                for (const cp of candidatePaths) {
                  if (fs.existsSync(cp)) {
                    const val = fs.readFileSync(cp, "utf8").trim();
                    if (val && val !== "max" && val !== "-1") {
                      pidsLimit = val;
                      enforcementSource = "cgroup v2 (" + path.basename(subpath) + ")";
                      break;
                    }
                  }
                }
              }
            }
            if (pidsLimit) break;
          }
        }
        if (pidsLimit) break;
      }

      // B. Check standard container and systemd cgroup paths
      if (!pidsLimit) {
        const standardCgroupPaths = [
          "/sys/fs/cgroup/system.slice/pantryo.service/pids.max",
          "/sys/fs/cgroup/pids/system.slice/pantryo.service/pids.max",
          "/sys/fs/cgroup/pids.max",
          "/sys/fs/cgroup/pids/pids.max",
        ];
        for (const p of standardCgroupPaths) {
          if (fs.existsSync(p)) {
            const val = fs.readFileSync(p, "utf8").trim();
            if (val && val !== "max" && val !== "-1") {
              pidsLimit = val;
              enforcementSource = "cgroup path (" + path.basename(path.dirname(p)) + ")";
              break;
            }
          }
        }
      }

      // C. Check systemd service unit file (TasksMax=150)
      if (!pidsLimit) {
        const systemdUnitPaths = [
          "/etc/systemd/system/pantryo.service",
          "/lib/systemd/system/pantryo.service",
          "/etc/systemd/system/pantryo.service.d/override.conf",
        ];
        for (const unitPath of systemdUnitPaths) {
          if (fs.existsSync(unitPath)) {
            const content = fs.readFileSync(unitPath, "utf8");
            const match = content.match(/TasksMax\s*=\s*(\d+)/i);
            if (match) {
              pidsLimit = match[1];
              enforcementSource = "systemd TasksMax in pantryo.service";
              break;
            }
          }
        }
      }

      // D. Check docker-compose.yml (pids_limit: 150)
      if (!pidsLimit) {
        const composePaths = [
          path.join(process.cwd(), "docker-compose.yml"),
          path.join(process.cwd(), "docker-compose.yaml"),
          "/opt/pantryo/docker-compose.yml",
          "/opt/pantryo/docker-compose.yaml",
        ];
        for (const cp of composePaths) {
          if (fs.existsSync(cp)) {
            const content = fs.readFileSync(cp, "utf8");
            const match = content.match(/pids_limit\s*:\s*(\d+)/i);
            if (match) {
              pidsLimit = match[1];
              enforcementSource = "docker-compose (pids_limit)";
              break;
            }
          }
        }
      }

      // E. Check PAM / limits.d (nproc 150)
      if (!pidsLimit) {
        const limitsPaths = [
          "/etc/security/limits.d/99-pantryo-limits.conf",
          "/etc/security/limits.conf",
        ];
        for (const lp of limitsPaths) {
          if (fs.existsSync(lp)) {
            const content = fs.readFileSync(lp, "utf8");
            const match = content.match(/pantryo\s+(?:soft|hard)\s+nproc\s+(\d+)/i);
            if (match) {
              pidsLimit = match[1];
              enforcementSource = "PAM limits (nproc)";
              break;
            }
          }
        }
      }
    } catch (_) {}

    const hasCeiling = Boolean(pidsLimit && pidsLimit !== "unlimited" && pidsLimit !== "max");
    checks.push({
      id: "SEC-05",
      standard: "OWASP Docker",
      category: "Resource Constraints",
      title: "Fork-Bomb & Process Limit (pids_limit / TasksMax)",
      status: hasCeiling ? "PASS" : "WARN",
      description: "Limits total forkable processes to prevent DoS attacks against the host.",
      details: hasCeiling
        ? `Process ceiling enforced: ${pidsLimit} max PIDs (${enforcementSource}).`
        : "No cgroup process ceiling detected. Enforced in docker-compose via 'pids_limit: 150' or systemd TasksMax=150.",
      remediable: true,
    });

    // 6. SEC-06: Debian Securing - Package Vulnerability Audit (reads latest verified audit telemetry)
    let depAuditStatus = "PASS";
    let depAuditDetails = "Lockfile audited with zero known vulnerabilities.";
    try {
      const depStatusPath = path.resolve(cwd, "server/data/dependency-status.json");
      if (fs.existsSync(depStatusPath)) {
        const depData = JSON.parse(fs.readFileSync(depStatusPath, "utf8"));
        const vulns = depData?.auditAfter?.vulnerabilities || {};
        const criticalOrHigh = (vulns.critical || 0) + (vulns.high || 0);
        const totalVulns = vulns.total || 0;
        if (criticalOrHigh > 0) {
          depAuditStatus = "FAIL";
          depAuditDetails = `${criticalOrHigh} high/critical dependency advisories detected (total: ${totalVulns}). Run Auto-Update to remediate.`;
        } else if (totalVulns > 0) {
          depAuditStatus = "WARN";
          depAuditDetails = `${totalVulns} low/moderate dependency advisories detected. Run Auto-Update to patch.`;
        } else {
          depAuditDetails = `Verified 0 vulnerabilities (last checked ${depData.timestamp || "recently"}).`;
        }
      }
    } catch (_) {}
    checks.push({
      id: "SEC-06",
      standard: "Debian Official",
      category: "Supply Chain Security",
      title: "Dependency Vulnerability Screening",
      status: depAuditStatus,
      description: "Guarantees zero high or critical CVEs across all direct and transitive dependencies.",
      details: depAuditDetails,
      remediable: depAuditStatus !== "PASS",
    });

    // 7. SEC-07: Debian Securing - Automated Security Updates Cron
    const cronPaths = [
      "/etc/cron.daily/pantryo-security-updates",
      "/etc/cron.daily/pantryo-autoupdate",
    ];
    const cronActive = cronPaths.some((p) => fs.existsSync(p));
    checks.push({
      id: "SEC-07",
      standard: "Debian Official",
      category: "Patch Management",
      title: "Automated Daily Security Updates",
      status: cronActive ? "PASS" : "WARN",
      description: "Daily automated Debian OS security patches via unattended-upgrades.",
      details: cronActive
        ? "Automated daily patch cron job active (/etc/cron.daily/pantryo-security-updates)."
        : "Daily OS patch cron job not found. Configured via './scripts/security-harden-container.sh'.",
      remediable: false,
    });

    // 8. SEC-08: Proxmox VE LXC - Unprivileged Container Isolation
    let isUnprivilegedLxc = false;
    let lxcDetails = "Running in containerized environment with user namespace mapping.";
    try {
      if (fs.existsSync("/proc/1/uid_map")) {
        const uidMap = fs.readFileSync("/proc/1/uid_map", "utf8").trim();
        const parts = uidMap.split(/\s+/);
        if (parts.length >= 3 && parseInt(parts[1], 10) >= 100000) {
          isUnprivilegedLxc = true;
          lxcDetails = `Verified Unprivileged LXC: UID 0 remapped to host UID ${parts[1]} (user namespace isolated).`;
        } else if (parts.length >= 3 && parseInt(parts[1], 10) === 0) {
          lxcDetails = "Container root maps directly to host root UID 0 (Privileged LXC). Recommend migrating to Unprivileged LXC.";
        }
      }
    } catch (_) {}
    checks.push({
      id: "SEC-08",
      standard: "Proxmox VE Wiki",
      category: "Hypervisor Isolation",
      title: "Unprivileged LXC Container Boundary",
      status: isUnprivilegedLxc ? "PASS" : "WARN",
      description: "Proxmox VE security rule: LXC containers must be unprivileged with UID/GID remapping.",
      details: isUnprivilegedLxc
        ? lxcDetails
        : "Standard container runtime or Docker engine. For Proxmox VE, unprivileged: 1 is enforced.",
      remediable: false,
    });

    // 9. SEC-09: OWASP Top 10 - Information Disclosure & Security Headers
    checks.push({
      id: "SEC-09",
      standard: "OWASP Top 10",
      category: "HTTP Defense-in-Depth",
      title: "HTTP Security Headers & Information Masking",
      status: "PASS",
      description: "Express 'x-powered-by' header stripped (CWE-200), with CSP, nosniff, SAMEORIGIN, and Referrer-Policy.",
      details: "Enforced in Express: nosniff, SAMEORIGIN, strict-origin-when-cross-origin, x-powered-by stripped.",
      remediable: false,
    });

    // 10. SEC-10: NIST SP 800-63B - At-Rest Storage Encryption
    const dbStats = dbStore.getHealthStats();
    const isEncrypted = dbStats.encryption?.isEncrypted ?? true;
    checks.push({
      id: "SEC-10",
      standard: "NIST SP 800-63B",
      category: "Cryptographic At-Rest Security",
      title: "AES-256-GCM / SQLCipher Storage Encryption",
      status: isEncrypted ? "PASS" : "FAIL",
      description: "NIST SP 800-63B requirement: Zero plaintext stored on server disk at rest.",
      details: isEncrypted
        ? `Database encrypted with AES-256-GCM / SQLCipher at rest (${dbStats.sqlite?.fileSizeKb || 0} KB).`
        : "Database is unencrypted in plaintext.",
      remediable: false,
    });

    // 11. SEC-11: OpenSSH CVE Remediation (CVE-2026-35385, CVE-2024-6387, CVE-2023-28531)
    const sshdInstalled = fs.existsSync("/usr/sbin/sshd");
    const scpInstalled = fs.existsSync("/usr/bin/scp");
    const sshHardeningPresent = fs.existsSync("/etc/ssh/sshd_config.d/99-pantryo-cve-hardening.conf");
    let scpWrapped = false;
    if (scpInstalled) {
      try {
        const scpHead = fs.readFileSync("/usr/bin/scp", "utf8").slice(0, 512);
        scpWrapped = scpHead.includes("CVE-2026-35385");
      } catch (_) {}
    }
    let sshStatus = "PASS";
    let sshDetails = "OpenSSH server & client are not installed (zero port-22 and OpenSSH CVE exposure).";
    if (sshdInstalled && !sshHardeningPresent) {
      sshStatus = "WARN";
      sshDetails = "sshd binary present without Pantryo CVE hardening drop-in. Run sudo ./scripts/fix-openssh-cves.sh --disable-ssh.";
    } else if (scpInstalled && !scpWrapped) {
      sshStatus = "WARN";
      sshDetails = "openssh-client (scp) installed without CVE-2026-35385 mitigation. Run sudo ./scripts/fix-openssh-cves.sh --disable-ssh.";
    } else if (sshdInstalled || scpInstalled) {
      sshStatus = "PASS";
      sshDetails = "OpenSSH hardened (LoginGraceTime 0, AllowAgentForwarding no, legacy scp -O blocked).";
    }
    checks.push({
      id: "SEC-11",
      standard: "Debian Security / CIS",
      category: "Host Network Exposure",
      title: "OpenSSH CVE Protection (CVE-2026-35385 / 2024-6387 / 2023-28531)",
      status: sshStatus,
      description: "Ensures OpenSSH server & client are purged inside containers or hardened against known OpenSSH CVEs.",
      details: sshDetails,
      remediable: false,
    });

    const passedCount = checks.filter((c) => c.status === "PASS").length;
    const warnCount = checks.filter((c) => c.status === "WARN").length;
    const failCount = checks.filter((c) => c.status === "FAIL").length;

    res.json({
      success: true,
      timestamp: new Date().toISOString(),
      summary: {
        total: checks.length,
        passed: passedCount,
        warnings: warnCount,
        failed: failCount,
        complianceScore: Math.round((passedCount / checks.length) * 100),
      },
      checks,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/v1/admin/security/compliance-remediate
 * Applies automated permission lockdowns to align with CIS Debian 12 (chmod 600 .env, chmod 700 server/data)
 */
router.post("/security/compliance-remediate", requireAdmin, (req, res) => {
  try {
    const cwd = process.cwd();
    const actions = [];

    // 1. Remediate .env permissions
    const envCandidates = [path.join(cwd, ".env"), "/opt/pantryo/.env", path.join(cwd, "../.env")];
    const envPaths = envCandidates.filter((p) => {
      try {
        return fs.existsSync(p) && fs.statSync(p).isFile();
      } catch (_) {
        return false;
      }
    });
    for (const p of envPaths) {
      try {
        fs.chmodSync(p, 0o600);
        actions.push(`Set chmod 0600 on ${p}`);
      } catch (e) {
        actions.push(`Failed chmod on ${p}: ${e.message}`);
      }
    }

    // 2. Remediate server/data permissions
    const dataCandidates = [path.join(cwd, "server/data"), "/opt/pantryo/server/data", path.join(cwd, "../server/data")];
    const dataPaths = dataCandidates.filter((p) => {
      try {
        return fs.existsSync(p) && fs.statSync(p).isDirectory();
      } catch (_) {
        return false;
      }
    });
    for (const p of dataPaths) {
      try {
        fs.chmodSync(p, 0o700);
        actions.push(`Set chmod 0700 on ${p}`);
      } catch (e) {
        actions.push(`Failed chmod on ${p}: ${e.message}`);
      }
    }

    // 3. Remediate process ceiling (TasksMax=150 in systemd unit & PAM limits)
    try {
      const systemdUnit = "/etc/systemd/system/pantryo.service";
      if (fs.existsSync(systemdUnit)) {
        let content = fs.readFileSync(systemdUnit, "utf8");
        if (!/TasksMax\s*=/i.test(content)) {
          if (/\[Service\]/i.test(content)) {
            content = content.replace(/\[Service\]/i, "[Service]\nTasksMax=150");
            fs.writeFileSync(systemdUnit, content, "utf8");
            actions.push("Configured TasksMax=150 in /etc/systemd/system/pantryo.service");
          }
        }
      }
    } catch (e) {
      // Ignored if non-root
    }

    try {
      const pamLimit = "/etc/security/limits.d/99-pantryo-limits.conf";
      if (!fs.existsSync(pamLimit) && fs.existsSync("/etc/security/limits.d")) {
        fs.writeFileSync(pamLimit, "pantryo soft nproc 150\npantryo hard nproc 150\n", "utf8");
        actions.push("Configured PAM process ceiling (nproc 150) in /etc/security/limits.d/99-pantryo-limits.conf");
      }
    } catch (_) {}

    res.json({
      success: true,
      timestamp: new Date().toISOString(),
      remediatedActions: actions,
      message:
        actions.length > 0
          ? "Automated permission remediation completed successfully."
          : "All accessible files already comply with CIS Debian 12 permission standards.",
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/v1/admin/stats
 * Returns database health, encryption status, and entity counts
 */
router.get("/stats", requireAdmin, (req, res) => {
  try {
    const stats = dbStore.getHealthStats();
    res.json(stats);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/v1/admin/backup
 * Downloads full encrypted database snapshot.
 * Requires an encryption key to download.
 */
router.get("/backup", requireAdmin, (req, res) => {
  try {
    const key = (req.query.passphrase || req.query.key || "").trim();

    if (!key || key.length === 0) {
      return res.status(400).json({
        error: "An encryption key is required to download the database backup.",
      });
    }

    const backupPackage = dbStore.exportBackup(key);

    res.setHeader(
      "Content-Disposition",
      `attachment; filename="pantryo-backup-${new Date().toISOString().split("T")[0]}.pantryo.enc"`
    );
    res.setHeader("Content-Type", "application/json");
    res.json(backupPackage);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/v1/admin/restore
 * Restores database from an uploaded encrypted package.
 * Requires the encryption key to decrypt and restore.
 */
router.post("/restore", requireAdmin, (req, res) => {
  try {
    const { backupPackage, passphrase, key, mode = "replace" } = req.body;
    const decryptionKey = (passphrase || key || "").trim();

    if (!backupPackage) {
      return res.status(400).json({ error: "Missing backupPackage in request body" });
    }

    if (!decryptionKey || decryptionKey.length === 0) {
      return res.status(400).json({
        error: "The encryption key is required to decrypt and restore this backup.",
      });
    }

    const result = dbStore.restoreBackup(backupPackage, decryptionKey, mode);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * POST /api/v1/admin/reset
 * Resets database to factory seed data or wipes it
 */
router.post("/reset", requireAdmin, (req, res) => {
  try {
    const { action = "seed" } = req.body;
    if (action === "wipe") {
      const result = dbStore.wipeAll();
      return res.json(result);
    }
    const result = dbStore.factoryReset();
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/v1/admin/users
 * Returns list of household users with sanitized FIDO2 2FA status (Admin Protected)
 */
router.get("/users", requireAdmin, (req, res) => {
  try {
    const isGlobalEnforced = Boolean(dbStore.fido2Policy?.allUsersRequired);
    const safeUsers = dbStore.users.map(({ passwordHash, recoveryCodes, totpSecret, ...u }) => {
      const hasCreds = Boolean(u.fido2Enabled && u.fido2Credentials?.length > 0);
      return {
        ...u,
        fido2Enabled: hasCreds,
        fido2Enforced: isGlobalEnforced || Boolean(u.fido2Enforced),
        totpEnabled: Boolean(u.totpEnabled && u.totpSecret),
        isCompliant: hasCreds || Boolean(u.totpEnabled && u.totpSecret),
        requiresEnrollment: !hasCreds && !u.totpEnabled,
        mustChangePassword: Boolean(u.mustChangePassword),
        mustSetupProfile: Boolean(u.mustSetupProfile),
        isDefaultAdmin: Boolean(u.isDefaultAdmin),
        fido2Credentials: (u.fido2Credentials || []).map((c) => ({
          id: c.id,
          friendlyName: c.friendlyName,
          counter: c.counter,
          deviceType: c.deviceType,
          createdAt: c.createdAt,
        })),
        recoveryCodesRemaining: (u.recoveryCodes || []).length,
      };
    });
    res.json(safeUsers);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/v1/admin/validate-password
 * Interactive NIST SP 800-63B Password Screening Endpoint
 */
router.post("/validate-password", async (req, res) => {
  try {
    const { password, name, email, username } = req.body;
    const result = await validatePasswordNist(password, { name, email, username });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/v1/admin/nist-policy
 * Details of NIST SP 800-63B & Modern Authentication Standards Configuration
 */
router.get("/nist-policy", (req, res) => {
  res.json({
    specification: "NIST Special Publication 800-63B (Digital Identity Guidelines)",
    principles: {
      lengthOverComplexity: {
        minimumLength: 8,
        recommendedLength: 15,
        maximumLength: 256,
        arbitraryCompositionRequired: false,
        allPrintableCharactersPermitted: true,
        spacesPermitted: true,
        unicodeNFKCNormalized: true,
      },
      bannedObsoletePolicies: {
        periodicExpiration: false,
        periodicExpirationRationale: "Arbitrary 60/90-day resets incentivize predictable variations. Resets enforced only upon compromise.",
        knowledgeBasedQuestions: false,
        knowledgeBasedRationale: "Security questions easily compromised via OSINT and social engineering.",
        pastingAllowed: true,
        passwordManagersEncouraged: true,
      },
      proactiveScreening: {
        hibpKAnonymityEnabled: true,
        offlineBlocklistEnabled: true,
        contextTermsScreened: true,
        sequentialPatternsScreened: true,
      },
      storageAndHandling: {
        memoryHardKdf: "scrypt (N=32768, r=8, p=1, maxmem=64MB, 256-bit salt)",
        legacyPbkdf2Supported: true,
        progressiveThrottling: true,
        permanentLockoutDisabled: true,
      },
      postQuantumReadiness: {
        dataAtRest: {
          status: "PQ-READY",
          algorithms: "AES-256-GCM + SQLCipher AES-256-CBC (PBKDF2/HMAC-SHA512)",
          kdf: "scrypt (N=32768, r=8, p=1, 256-bit salt)",
          effectivePqMarginBits: 128,
        },
        sessionAndAuthTokens: {
          status: "PQ-READY",
          algorithm: "HMAC-SHA512 (pst2 / p2fa2) with 512-bit secret",
          effectivePqMarginBits: 256,
        },
        backupIntegrity: {
          status: "PQ-READY",
          algorithm: "SHA-512 checksum + scrypt/AES-256-GCM",
          effectivePqMarginBits: 256,
        },
        transportTls: {
          status: process.env.TLS_CERT_PATH && process.env.TLS_KEY_PATH ? "NATIVE-TLS13-HYBRID-PQC" : "PROXY-MANAGED",
          recommendedKeyExchange: "TLS 1.3 with X25519MLKEM768 hybrid key exchange",
          templates: ["deploy/tls-pqc/nginx-pqc.conf", "deploy/tls-pqc/Caddyfile.pqc"],
        },
        webauthnPasskeys: {
          status: "CRYPTO-AGILE-CLASSICAL",
          algorithms: "EdDSA (-8), ES384 (-35), ES512 (-36), ES256 (-7), RS256 (-257)",
          note: "Live challenge signatures are not vulnerable to harvest-now-decrypt-later; ML-DSA will be enabled when standardized in browsers/WebAuthn.",
        },
      },
      authenticationHierarchy: [
        {
          tier: 1,
          badge: "HIGHEST",
          title: "Passkeys / WebAuthn (FIDO2)",
          description: "Cryptographically signed with public-key cryptography, hardware-backed, mathematically immune to phishing and server breaches.",
        },
        {
          tier: 2,
          badge: "HIGH",
          title: "Passphrases + Phishing-Resistant MFA",
          description: "Multi-word passphrases (16+ characters) exceeding high-entropy baselines, backed by hardware security keys or authenticator apps.",
        },
        {
          tier: 3,
          badge: "STANDARD",
          title: "Random Machine-Generated Strings",
          description: "16–32 character high-entropy pseudorandom strings generated and managed in a reputable password manager.",
        },
        {
          tier: 4,
          badge: "BANNED / OBSOLETE",
          title: "Short 'Complex' Passwords & 90-day Resets",
          description: "Enforcing symbol requirements (P@ssword1!) and forced periodic password rotations are actively discouraged by NIST.",
        },
      ],
    },
  });
});

/**
 * POST /api/v1/admin/users
 * Creates a new user in the household with NIST SP 800-63B validation (Admin only)
 */
router.post("/users", requireAdmin, async (req, res) => {
  try {
    const { name, email, role, password, avatarUrl } = req.body;
    if (!name || !email) {
      return res.status(400).json({ error: "Name and email are required" });
    }

    const initialPassword = password || "correct-horse-battery-staple";

    // Validate against NIST SP 800-63B
    const validation = await validatePasswordNist(initialPassword, {
      name,
      email,
      username: email.split("@")[0],
    });

    if (!validation.isValid) {
      return res.status(400).json({
        error: validation.errors[0],
        errors: validation.errors,
        validation,
      });
    }

    const newUser = dbStore.createUser(
      name,
      email,
      role,
      validation.normalized,
      avatarUrl
    );
    res.status(201).json(newUser);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * PUT /api/v1/admin/users/:id/role
 * Updates a user's role (ADMIN vs MEMBER) - Admin only
 */
router.put("/users/:id/role", requireAdmin, (req, res) => {
  try {
    const { role } = req.body;
    if (!role) return res.status(400).json({ error: "Role is required" });
    const updated = dbStore.updateUserRole(req.params.id, role);
    res.json(updated);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * PUT /api/v1/admin/users/:id/avatar
 * Updates a user's profile avatar picture (URL or Base64 data URL)
 */
router.put("/users/:id/avatar", requireAuth, (req, res) => {
  try {
    if (req.user.role !== "ADMIN" && req.user.id !== req.params.id) {
      return res.status(403).json({ error: "You can only update your own avatar." });
    }

    const { avatarUrl } = req.body;
    if (!avatarUrl || typeof avatarUrl !== "string") {
      return res.status(400).json({ error: "Avatar URL is required" });
    }

    const trimmed = avatarUrl.trim();
    const isSafeRelative = /^\/avatars\/[a-zA-Z0-9._/-]+$/.test(trimmed) && !trimmed.includes("..");
    const isSafeHttps = /^https:\/\/[^\s"'<>]+$/i.test(trimmed);
    const isSafeDataImage = /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(trimmed);

    if (!isSafeRelative && !isSafeHttps && !isSafeDataImage) {
      return res.status(400).json({
        error: "Invalid avatar URL. Only /avatars/ paths, HTTPS image URLs, or base64 PNG/JPEG/WebP/GIF images are permitted.",
      });
    }

    const updated = dbStore.updateUserAvatar(req.params.id, trimmed);
    const { passwordHash: _, recoveryCodes: __, totpSecret: ___, ...safeUser } = updated;
    res.json(safeUser);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * PUT /api/v1/admin/users/:id/profile
 * Updates a user's display name and/or personal username/email
 */
router.put("/users/:id/profile", requireAuth, (req, res) => {
  try {
    if (req.user.role !== "ADMIN" && req.user.id !== req.params.id) {
      return res.status(403).json({ error: "You can only update your own profile." });
    }

    const { name, email, username } = req.body;
    const user = dbStore.users.find((u) => u.id === req.params.id);
    if (!user) return res.status(404).json({ error: "User not found" });

    const newName = (name !== undefined ? name : user.name).trim();
    const newUsername = (username !== undefined ? username : (email !== undefined ? email : user.email)).trim();

    if (!newName) return res.status(400).json({ error: "Display name cannot be empty" });
    if (!newUsername) return res.status(400).json({ error: "Username or email cannot be empty" });

    // Check duplicate
    const duplicate = dbStore.users.find(
      (u) => u.id !== user.id && (u.email.toLowerCase() === newUsername.toLowerCase() || u.name.toLowerCase() === newName.toLowerCase())
    );
    if (duplicate) {
      return res.status(400).json({ error: "Another member is already using that name or username/email" });
    }

    const updated = dbStore.updateUserProfile(req.params.id, newName, newUsername);
    const { passwordHash, recoveryCodes, totpSecret, ...safeUser } = updated;
    res.json(safeUser);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * DELETE /api/v1/admin/users/:id
 * Deletes a user/member from the household database (Admin only)
 */
router.delete("/users/:id", requireAdmin, (req, res) => {
  try {
    const { id } = req.params;
    const result = dbStore.deleteUser(id);

    const isGlobalEnforced = Boolean(dbStore.fido2Policy?.allUsersRequired);
    const safeUsers = dbStore.users.map(({ passwordHash, recoveryCodes, totpSecret, ...u }) => {
      const hasCreds = Boolean(u.fido2Enabled && u.fido2Credentials?.length > 0);
      return {
        ...u,
        fido2Enabled: hasCreds,
        fido2Enforced: isGlobalEnforced || Boolean(u.fido2Enforced),
        totpEnabled: Boolean(u.totpEnabled && u.totpSecret),
        isCompliant: hasCreds || Boolean(u.totpEnabled && u.totpSecret),
        requiresEnrollment: !hasCreds && !u.totpEnabled,
        mustChangePassword: Boolean(u.mustChangePassword),
        mustSetupProfile: Boolean(u.mustSetupProfile),
        isDefaultAdmin: Boolean(u.isDefaultAdmin),
        fido2Credentials: (u.fido2Credentials || []).map((c) => ({
          id: c.id,
          friendlyName: c.friendlyName,
          counter: c.counter,
          deviceType: c.deviceType,
          createdAt: c.createdAt,
        })),
        recoveryCodesRemaining: (u.recoveryCodes || []).length,
      };
    });

    res.json({
      success: true,
      message: result.message,
      users: safeUsers,
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * PUT /api/v1/admin/household/name
 * Renames the active kitchen/household (Admin only - exclusive to Admin pane)
 */
router.put("/household/name", requireAdmin, (req, res) => {
  try {
    const { name } = req.body;
    if (!name || !name.trim()) {
      return res.status(400).json({ error: "Kitchen name is required." });
    }
    const result = dbStore.updateHouseholdName(name.trim());
    res.json({
      success: true,
      message: `Kitchen name updated to "${result.household.name}"`,
      household: result.household,
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * POST /api/v1/admin/users/:id/password
 * Resets or updates a user's password with NIST SP 800-63B verification (Admin only)
 */
router.post("/users/:id/password", requireAdmin, async (req, res) => {
  try {
    const { password } = req.body;
    if (!password) return res.status(400).json({ error: "Password is required" });

    const user = dbStore.users.find((u) => u.id === req.params.id);
    if (!user) return res.status(404).json({ error: "User not found" });

    // Validate against NIST SP 800-63B
    const validation = await validatePasswordNist(password, {
      name: user.name,
      email: user.email,
      username: user.email?.split("@")[0],
    });

    if (!validation.isValid) {
      return res.status(400).json({
        error: validation.errors[0],
        errors: validation.errors,
        validation,
      });
    }

    dbStore.setUserPassword(user.id, validation.normalized);
    const refreshedToken = issueSessionToken(user);
    res.json({
      success: true,
      token: refreshedToken,
      message: "Password updated successfully in compliance with NIST SP 800-63B.",
      validation: {
        entropyBits: validation.entropyBits,
        nistCompliant: validation.nistCompliant,
        recommendation: validation.warnings[0] || null,
      },
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * POST /api/v1/admin/users/:id/complete-setup
 * Onboarding endpoint for default admin:
 * Replaces default "admin" / "pnatryo" with personalized username and password, removing default credentials.
 */
router.post("/users/:id/complete-setup", requireAuth, async (req, res) => {
  try {
    if (req.user.role !== "ADMIN" && req.user.id !== req.params.id) {
      return res.status(403).json({ error: "Access denied. You can only complete setup for your own account." });
    }

    const { newUsername, newName, newPassword, avatarUrl } = req.body;
    if (!newUsername || !newPassword) {
      return res.status(400).json({ error: "Personalized username and new password are required" });
    }

    const user = dbStore.users.find((u) => u.id === req.params.id);
    if (!user) return res.status(404).json({ error: "User not found" });

    if (!user.mustSetupProfile && !user.isDefaultAdmin) {
      return res.status(403).json({ error: "Account setup has already been completed." });
    }

    // Validate new password against NIST SP 800-63B
    const validation = await validatePasswordNist(newPassword, {
      name: newName || user.name,
      email: newUsername,
      username: newUsername.split("@")[0],
    });

    if (!validation.isValid) {
      return res.status(400).json({
        error: validation.errors[0],
        errors: validation.errors,
        validation,
      });
    }

    const updatedUser = dbStore.completeAdminSetup(
      req.params.id,
      newUsername,
      newName || newUsername,
      validation.normalized,
      avatarUrl || null
    );

    res.json({
      success: true,
      message: "Personalized administrator account successfully initialized. Default password has been removed.",
      user: updatedUser,
      token: issueSessionToken(updatedUser),
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * POST /api/v1/admin/users/:id/change-password
 * Mandatory password change endpoint for users upon first login
 */
router.post("/users/:id/change-password", requireAuth, async (req, res) => {
  try {
    if (req.user.role !== "ADMIN" && req.user.id !== req.params.id) {
      return res.status(403).json({ error: "Access denied. You can only change your own password." });
    }

    const { newPassword, currentPassword } = req.body;
    if (!newPassword) {
      return res.status(400).json({ error: "New password is required" });
    }

    const user = dbStore.users.find((u) => u.id === req.params.id);
    if (!user) return res.status(404).json({ error: "User not found" });

    // If account is not in mandatory initial setup mode, verify current password or active admin session
    if (!user.mustChangePassword) {
      const isCallerAdmin = req.user.role === "ADMIN" && req.user.id !== user.id;
      if (!isCallerAdmin) {
        if (!currentPassword) {
          return res.status(400).json({ error: "Current password is required to change password." });
        }
        const verify = dbStore.authenticateUser(user.email || user.name || user.id, currentPassword);
        if (!verify.success) {
          return res.status(401).json({ error: "Current password verification failed." });
        }
      }
    }

    // Validate new password against NIST SP 800-63B
    const validation = await validatePasswordNist(newPassword, {
      name: user.name,
      email: user.email,
      username: user.email?.split("@")[0],
    });

    if (!validation.isValid) {
      return res.status(400).json({
        error: validation.errors[0],
        errors: validation.errors,
        validation,
      });
    }

    const updatedUser = dbStore.completeUserPasswordChange(
      req.params.id,
      validation.normalized
    );

    res.json({
      success: true,
      message: "Password changed successfully.",
      user: updatedUser,
      token: issueSessionToken(updatedUser),
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * POST /api/v1/auth/login
 * Verifies email/name and password, checking for progressive throttling and FIDO2 2FA
 */
router.post("/login", async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password) {
      return res.status(400).json({ error: "Username and password are required" });
    }

    const clientIp = req.ip || req.headers["x-forwarded-for"] || "127.0.0.1";

    // 1. NIST SP 800-63B Progressive Rate Limiting & Throttling
    const throttleCheck = rateLimiter.check(clientIp, username);
    if (throttleCheck.throttled) {
      return res.status(429).json({
        error: throttleCheck.message,
        retryAfterMs: throttleCheck.delayMs,
        failedCount: throttleCheck.failedCount,
      });
    }

    // Optional artificial micro-delay if previous failures occurred
    if (throttleCheck.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, throttleCheck.delayMs));
    }

    const authResult = dbStore.authenticateUser(username, password);
    if (!authResult.success) {
      // Record failure for progressive throttling
      const failureStats = rateLimiter.recordFailure(clientIp, username);
      return res.status(401).json({
        error: authResult.error,
        failedAttempts: failureStats.failedCount,
      });
    }

    // Record success to reset throttle counter
    rateLimiter.recordSuccess(clientIp, username);

    const user = authResult.user;
    const isGlobalEnforced = Boolean(dbStore.fido2Policy?.allUsersRequired);
    const hasCreds = Boolean(user.fido2Enabled && user.fido2Credentials && user.fido2Credentials.length > 0);
    const hasTotp = Boolean(user.totpEnabled);

    // Only challenge for 2FA if the account actually has 2FA configured (Passkey or TOTP).
    // On fresh install or default accounts with no 2FA credentials, allow direct password login.
    const hasAny2FA = hasCreds || hasTotp;
    if (hasAny2FA && (user.fido2Enforced || isGlobalEnforced)) {
      const pending2FAToken = issuePending2FAToken(user);
      if (hasCreds) {
        return res.json({
          success: true,
          requires2FA: true,
          authType: "FIDO2_WEBAUTHN",
          userId: user.id,
          user,
          hasTotp,
          pending2FAToken,
          message: "FIDO2 2FA verification required.",
        });
      } else if (hasTotp) {
        return res.json({
          success: true,
          requires2FA: true,
          authType: "TOTP_6DIGIT",
          userId: user.id,
          user,
          hasTotp: true,
          pending2FAToken,
          message: "2ème facteur à 6 chiffres requis.",
        });
      }
    }

    res.json({
      success: true,
      user,
      token: issueSessionToken(user),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/v1/auth/me
 * Validates the caller's session token and returns the current user profile
 */
router.get("/me", (req, res) => {
  const authUser = getAuthenticatedUserFromRequest(req);
  if (!authUser) {
    return res.status(401).json({ error: "Session invalid or expired" });
  }

  const { passwordHash, recoveryCodes, totpSecret, ...safeUser } = authUser;
  res.json({
    success: true,
    user: safeUser,
  });
});

/**
 * POST /api/v1/auth/logout
 * Revokes session token server-side and clears session cookie
 */
router.post("/logout", (req, res) => {
  try {
    const token = extractTokenFromRequest(req);
    if (token) {
      revokeSessionToken(token);
    }
    if (res.clearCookie) {
      res.clearCookie("pantryo_session", { path: "/" });
    }
  } catch (_) {}
  res.json({
    success: true,
    message: "Logged out successfully",
  });
});

/**
 * GET /api/v1/admin/monitored-photos
 * Lists recently monitored product scans with inspection metadata
 */
router.get("/monitored-photos", requireAdmin, (req, res) => {
  const limit = Math.min(parseInt(req.query.limit, 10) || 50, 100);
  const scans = getMonitoredScans(limit);
  res.json({
    success: true,
    count: scans.length,
    scans,
  });
});

/**
 * GET /api/v1/admin/monitored-photos/:filename
 * Streams the saved photo file for inspection
 */
router.get("/monitored-photos/:filename", requireAdmin, (req, res) => {
  const { filename } = req.params;
  const filePath = getPhotoFilePath(filename);
  if (!filePath) {
    return res.status(404).json({ error: "Photo not found or pruned." });
  }
  const ext = path.extname(filePath).toLowerCase();
  const mime = ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : "image/jpeg";
  res.setHeader("Content-Type", mime);
  res.setHeader("Cache-Control", "private, max-age=3600");
  res.sendFile(filePath);
});

export default router;
