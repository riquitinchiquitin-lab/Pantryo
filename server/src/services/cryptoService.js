import crypto from "crypto";

// Modern Memory-Hard KDF Parameters (NIST SP 800-63B & OWASP recommendations)
const SCRYPT_N = 32768; // CPU/memory cost parameter (2^15)
const SCRYPT_R = 8;     // Block size
const SCRYPT_P = 1;     // Parallelization parameter
const SCRYPT_KEYLEN = 64;
const SCRYPT_MAXMEM = 64 * 1024 * 1024; // 64 MB memory limit

const PBKDF2_HIGH_ITERATIONS = 600000; // NIST SP 800-63B standard for PBKDF2-HMAC-SHA256
const PBKDF2_LEGACY_ITERATIONS = 100000;
const PBKDF2_KEYLEN = 32; // 256 bits for AES-256
const PBKDF2_DIGEST = "sha256";
const ALGORITHM = "aes-256-gcm";

/**
 * Derives a 256-bit key from a passphrase and salt using legacy PBKDF2-HMAC-SHA256 with Unicode NFKC normalization
 */
export function deriveKey(passphrase, salt) {
  const normalized = typeof passphrase === "string" ? passphrase.normalize("NFKC") : passphrase;
  return crypto.pbkdf2Sync(normalized, salt, PBKDF2_LEGACY_ITERATIONS, PBKDF2_KEYLEN, PBKDF2_DIGEST);
}

/**
 * Derives a 256-bit key from a passphrase and salt using memory-hard scrypt with Unicode NFKC normalization.
 * Provides strong offline resistance and 256-bit symmetric key material (~128-bit post-quantum security margin).
 */
export function deriveKeyScrypt(passphrase, salt, params = {}) {
  const normalized = typeof passphrase === "string" ? passphrase.normalize("NFKC") : passphrase;
  const N = Number.isInteger(params.N) && params.N >= 16384 && params.N <= 131072 ? params.N : SCRYPT_N;
  const r = Number.isInteger(params.r) && params.r >= 1 && params.r <= 16 ? params.r : SCRYPT_R;
  const p = Number.isInteger(params.p) && params.p >= 1 && params.p <= 4 ? params.p : SCRYPT_P;
  return crypto.scryptSync(normalized, salt, PBKDF2_KEYLEN, {
    N,
    r,
    p,
    maxmem: SCRYPT_MAXMEM,
  });
}

/**
 * Computes SHA-256 checksum of a string or buffer (legacy compatible)
 */
export function computeChecksum(data) {
  const content = typeof data === "string" ? data : JSON.stringify(data);
  return crypto.createHash("sha256").update(content).digest("hex");
}

/**
 * Computes SHA-512 checksum of a string or buffer (256-bit post-quantum collision/preimage margin)
 */
export function computeChecksum512(data) {
  const content = typeof data === "string" ? data : JSON.stringify(data);
  return crypto.createHash("sha512").update(content).digest("hex");
}

/**
 * Hashes a password using modern memory-hard scrypt KDF (or Argon2 equivalent)
 * with a fresh 256-bit cryptographic salt and Unicode NFKC normalization.
 * Meets NIST SP 800-63B memory-hard KDF requirements to defeat GPU/ASIC cracking rigs.
 */
export function hashPassword(password) {
  const normalized = (password || "").normalize("NFKC");
  const salt = crypto.randomBytes(32).toString("hex");
  const hash = crypto
    .scryptSync(normalized, salt, SCRYPT_KEYLEN, {
      N: SCRYPT_N,
      r: SCRYPT_R,
      p: SCRYPT_P,
      maxmem: SCRYPT_MAXMEM,
    })
    .toString("hex");
  return `scrypt:${salt}:${hash}`;
}

/**
 * Alternative high-iteration PBKDF2 hasher (>= 600,000 iterations as recommended in NIST SP 800-63B)
 */
export function hashPasswordPbkdf2(password, iterations = PBKDF2_HIGH_ITERATIONS) {
  const normalized = (password || "").normalize("NFKC");
  const salt = crypto.randomBytes(32).toString("hex");
  const hash = crypto
    .pbkdf2Sync(normalized, salt, iterations, 64, "sha512")
    .toString("hex");
  return `pbkdf2-sha512:${salt}:${iterations}:${hash}`;
}

/**
 * Verifies a password against a stored hash with Unicode NFKC normalization.
 * Supports:
 * - Modern memory-hard scrypt (`scrypt:salt:hash`)
 * - High-iteration PBKDF2-SHA512 (`pbkdf2-sha512:salt:iterations:hash`)
 * - High-iteration PBKDF2-SHA256 (`pbkdf2:salt:iterations:hash`)
 * - Legacy PBKDF2 (`salt:hash`)
 * Utilizes constant-time timingSafeEqual comparison to prevent side-channel timing attacks.
 */
export function verifyPassword(password, storedHash) {
  if (!storedHash || typeof storedHash !== "string" || !password) return false;
  const normalized = password.normalize("NFKC");

  try {
    if (storedHash.startsWith("scrypt:")) {
      const parts = storedHash.split(":");
      if (parts.length !== 3) return false;
      const [, salt, originalHash] = parts;
      const computedHash = crypto
        .scryptSync(normalized, salt, SCRYPT_KEYLEN, {
          N: SCRYPT_N,
          r: SCRYPT_R,
          p: SCRYPT_P,
          maxmem: SCRYPT_MAXMEM,
        })
        .toString("hex");
      return crypto.timingSafeEqual(
        Buffer.from(computedHash, "hex"),
        Buffer.from(originalHash, "hex")
      );
    }

    if (storedHash.startsWith("pbkdf2-sha512:")) {
      const parts = storedHash.split(":");
      if (parts.length !== 4) return false;
      const [, salt, iterStr, originalHash] = parts;
      const iters = parseInt(iterStr, 10) || PBKDF2_HIGH_ITERATIONS;
      const computedHash = crypto
        .pbkdf2Sync(normalized, salt, iters, 64, "sha512")
        .toString("hex");
      return crypto.timingSafeEqual(
        Buffer.from(computedHash, "hex"),
        Buffer.from(originalHash, "hex")
      );
    }

    if (storedHash.startsWith("pbkdf2:")) {
      const parts = storedHash.split(":");
      if (parts.length !== 4) return false;
      const [, salt, iterStr, originalHash] = parts;
      const iters = parseInt(iterStr, 10) || PBKDF2_HIGH_ITERATIONS;
      const computedHash = crypto
        .pbkdf2Sync(normalized, salt, iters, 64, PBKDF2_DIGEST)
        .toString("hex");
      return crypto.timingSafeEqual(
        Buffer.from(computedHash, "hex"),
        Buffer.from(originalHash, "hex")
      );
    }

    // Legacy format: salt:hash (100,000 iterations)
    const [salt, originalHash] = storedHash.split(":");
    if (!salt || !originalHash) return false;
    const computedHash = crypto
      .pbkdf2Sync(normalized, salt, PBKDF2_LEGACY_ITERATIONS, 64, PBKDF2_DIGEST)
      .toString("hex");
    return crypto.timingSafeEqual(
      Buffer.from(computedHash, "hex"),
      Buffer.from(originalHash, "hex")
    );
  } catch (err) {
    console.error("Password verification error:", err);
    return false;
  }
}

/**
 * Derives a 256-bit AES key from high-entropy key material using HKDF-SHA512 (<0.1ms, non-blocking).
 * Intended for random 256-bit server master keys (NOT human passphrases — use scrypt for passphrases).
 */
export function deriveKeyHkdf(keyMaterial, salt) {
  return Buffer.from(
    crypto.hkdfSync("sha512", Buffer.from(keyMaterial, "utf8"), salt, Buffer.from("pantryo-aes256gcm-v2"), PBKDF2_KEYLEN)
  );
}

/**
 * Encrypts an object or string using AES-256-GCM with a passphrase (via memory-hard scrypt + 256-bit salt),
 * a high-entropy server key (via hkdf-sha512 when options.kdf === "hkdf-sha512"), or a binary key Buffer.
 */
export function encryptData(data, passphraseOrKey, options = {}) {
  const plaintext = typeof data === "string" ? data : JSON.stringify(data);
  const iv = crypto.randomBytes(12); // 96-bit standard for GCM
  let key;
  let saltHex = null;
  let kdf = null;
  let kdfParams = null;

  if (typeof passphraseOrKey === "string") {
    const salt = crypto.randomBytes(32); // 256-bit salt
    saltHex = salt.toString("hex");
    if (options.kdf === "hkdf-sha512") {
      kdf = "hkdf-sha512";
      key = deriveKeyHkdf(passphraseOrKey, salt);
    } else {
      kdf = "scrypt";
      kdfParams = { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P };
      key = deriveKeyScrypt(passphraseOrKey, salt, kdfParams);
    }
  } else if (Buffer.isBuffer(passphraseOrKey)) {
    key = passphraseOrKey;
  } else {
    throw new Error("Invalid encryption key or passphrase");
  }

  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  let encrypted = cipher.update(plaintext, "utf8", "hex");
  encrypted += cipher.final("hex");
  const authTag = cipher.getAuthTag().toString("hex");

  return {
    algorithm: ALGORITHM,
    encrypted: true,
    ...(kdf ? { kdf } : {}),
    ...(kdfParams ? { kdfParams } : {}),
    salt: saltHex,
    iv: iv.toString("hex"),
    authTag,
    ciphertext: encrypted,
  };
}

/**
 * Decrypts an AES-256-GCM encrypted payload (supports hkdf-sha512, scrypt, pbkdf2-sha512, and legacy PBKDF2 payloads)
 */
export function decryptData(encryptedPayload, passphraseOrKey) {
  const { iv, authTag, ciphertext, salt, kdf, kdfParams } = encryptedPayload;
  if (!iv || !authTag || !ciphertext) {
    throw new Error("Invalid encrypted payload structure");
  }

  let key;
  if (typeof passphraseOrKey === "string") {
    if (!salt) {
      throw new Error("Missing salt for passphrase-based decryption");
    }
    const saltBuf = Buffer.from(salt, "hex");
    if (kdf === "hkdf-sha512") {
      key = deriveKeyHkdf(passphraseOrKey, saltBuf);
    } else if (kdf === "scrypt") {
      key = deriveKeyScrypt(passphraseOrKey, saltBuf, kdfParams || {});
    } else if (kdf === "pbkdf2-sha512") {
      const normalized = passphraseOrKey.normalize("NFKC");
      const iters = kdfParams?.iterations || PBKDF2_HIGH_ITERATIONS;
      key = crypto.pbkdf2Sync(normalized, saltBuf, iters, PBKDF2_KEYLEN, "sha512");
    } else {
      // Legacy payload without kdf field (PBKDF2-HMAC-SHA256, 100k iterations)
      key = deriveKey(passphraseOrKey, saltBuf);
    }
  } else if (Buffer.isBuffer(passphraseOrKey)) {
    key = passphraseOrKey;
  } else {
    throw new Error("Invalid decryption key or passphrase");
  }

  const decipher = crypto.createDecipheriv(
    ALGORITHM,
    key,
    Buffer.from(iv, "hex")
  );
  decipher.setAuthTag(Buffer.from(authTag, "hex"));

  let decrypted = decipher.update(ciphertext, "hex", "utf8");
  decrypted += decipher.final("utf8");

  try {
    return JSON.parse(decrypted);
  } catch {
    return decrypted;
  }
}
