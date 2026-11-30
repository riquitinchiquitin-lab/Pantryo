import crypto from "crypto";
import { dbStore } from "./dbStore.js";

const MAX_LEARNED_PRODUCTS = 2000;
const MAX_IMAGE_HASHES_PER_PRODUCT = 6;
const MAX_RECEIPT_CACHE_ENTRIES = 100;

// In-memory receipt parse cache (keyed by sha256 of normalized receipt text or image)
const receiptCache = new Map();

function normalizeText(value) {
  if (!value || typeof value !== "string") return "";
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeBarcode(code) {
  if (!code) return "";
  const digits = String(code).trim().replace(/[^0-9]/g, "");
  return digits.length >= 4 ? digits : "";
}

function hashPayload(input) {
  if (!input || typeof input !== "string") return "";
  const cleaned = input.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, "").trim();
  if (!cleaned) return "";
  return crypto.createHash("sha256").update(cleaned).digest("hex");
}

function ensureLearnedArray() {
  if (!Array.isArray(dbStore.learnedProducts)) {
    dbStore.learnedProducts = [];
  }
  return dbStore.learnedProducts;
}

function formatEntryForLanguage(entry, language = "FR") {
  const isFr = String(language || "FR").toUpperCase().startsWith("FR");
  return {
    name: isFr ? entry.nameFr || entry.name : entry.nameEn || entry.name,
    nameFr: entry.nameFr || entry.name,
    nameEn: entry.nameEn || entry.name,
    brand: entry.brand || undefined,
    category: entry.category || "Pantry Staples",
    categoryEn: entry.categoryEn || entry.category || "Pantry Staples",
    quantity: entry.quantity || 1,
    unit: entry.unit || "pcs",
    recommendedLocation: entry.recommendedLocation || "Pantry",
    estimatedShelfLifeDays: entry.estimatedShelfLifeDays || entry.unopenedShelfLifeDays || 14,
    unopenedShelfLifeDays: entry.unopenedShelfLifeDays || entry.estimatedShelfLifeDays || 14,
    openedShelfLifeDays: entry.openedShelfLifeDays || undefined,
    monthsFrozenShelfLife: entry.monthsFrozenShelfLife || 6,
    packagingFormat: entry.packagingFormat || undefined,
    gradeOrigin: entry.gradeOrigin || undefined,
    storageTip: entry.storageTip || undefined,
    storageReason:
      entry.storageReason ||
      (isFr
        ? "Reconnu instantanément depuis votre base locale apprise par Gemini."
        : "Instantly recognized from your local Gemini-trained database."),
    freezerTip: entry.freezerTip || undefined,
    dietaryBadges: Array.isArray(entry.dietaryBadges) ? entry.dietaryBadges : [],
    nutrition: entry.nutrition || undefined,
    barcode: entry.barcode || undefined,
    pluCode: entry.pluCode || undefined,
    confidence: 0.98,
    fromLocalLearnedDb: true,
    learnedSource: entry.source,
  };
}

function pruneLearnedProducts(list) {
  if (list.length <= MAX_LEARNED_PRODUCTS) return;
  // Evict least-used / oldest entries beyond MAX_LEARNED_PRODUCTS
  list.sort((a, b) => {
    const scoreA = (a.hitCount || 1) * 1000000 + new Date(a.lastMatchedAt || a.learnedAt || 0).getTime() / 1000000;
    const scoreB = (b.hitCount || 1) * 1000000 + new Date(b.lastMatchedAt || b.learnedAt || 0).getTime() / 1000000;
    return scoreB - scoreA;
  });
  list.length = MAX_LEARNED_PRODUCTS;
}

export const learnedCatalogService = {
  /**
   * Teaches the local encrypted database everything Gemini extracted
   * (product names, brands, barcodes/PLUs, shelf life, storage tips, nutrition, image hashes).
   */
  learnFromItems(items, context = {}) {
    if (!Array.isArray(items) || items.length === 0) return 0;

    const list = ensureLearnedArray();
    const imgHash = context.imageBase64 ? hashPayload(context.imageBase64) : "";
    const contextBarcode = normalizeBarcode(context.barcode);
    const source = context.source || "gemini_scan";
    const now = new Date().toISOString();

    let learnedCount = 0;

    for (const raw of items) {
      if (!raw || typeof raw !== "object") continue;

      const name = String(raw.name || raw.nameFr || raw.nameEn || "").trim();
      if (!name || name.length < 2) continue;

      const nameFr = String(raw.nameFr || raw.name || "").trim();
      const nameEn = String(raw.nameEn || raw.name || "").trim();
      const brand = raw.brand ? String(raw.brand).trim() : "";
      const barcode = normalizeBarcode(raw.barcode || raw.upc || contextBarcode);
      const pluCode = normalizeBarcode(raw.pluCode);
      const normName = normalizeText(name);
      const normBrand = normalizeText(brand);

      const candidateAliases = Array.from(
        new Set(
          [
            normName,
            normalizeText(nameFr),
            normalizeText(nameEn),
            normBrand && normName ? normalizeText(`${brand} ${name}`) : "",
            raw.rawText ? normalizeText(raw.rawText) : "",
          ].filter((s) => s && s.length >= 2)
        )
      );

      // Find existing learned product by barcode, PLU, or normalized name+brand
      let existing = null;
      if (barcode) {
        existing = list.find((p) => p.barcode && p.barcode === barcode);
      }
      if (!existing && pluCode) {
        existing = list.find((p) => p.pluCode && p.pluCode === pluCode);
      }
      if (!existing) {
        existing = list.find(
          (p) =>
            normalizeText(p.name) === normName &&
            (!normBrand || !p.brand || normalizeText(p.brand) === normBrand)
        );
      }

      if (existing) {
        // Merge richest metadata into existing entry
        if (nameFr && (!existing.nameFr || nameFr.length > existing.nameFr.length)) existing.nameFr = nameFr;
        if (nameEn && (!existing.nameEn || nameEn.length > existing.nameEn.length)) existing.nameEn = nameEn;
        if (brand && !existing.brand) existing.brand = brand;
        if (barcode && !existing.barcode) existing.barcode = barcode;
        if (pluCode && !existing.pluCode) existing.pluCode = pluCode;
        if (raw.category) existing.category = raw.category;
        if (raw.categoryEn) existing.categoryEn = raw.categoryEn;
        if (raw.recommendedLocation) existing.recommendedLocation = raw.recommendedLocation;
        if (raw.estimatedShelfLifeDays) existing.estimatedShelfLifeDays = Number(raw.estimatedShelfLifeDays) || existing.estimatedShelfLifeDays;
        if (raw.unopenedShelfLifeDays) existing.unopenedShelfLifeDays = Number(raw.unopenedShelfLifeDays) || existing.unopenedShelfLifeDays;
        if (raw.openedShelfLifeDays) existing.openedShelfLifeDays = Number(raw.openedShelfLifeDays) || existing.openedShelfLifeDays;
        if (raw.monthsFrozenShelfLife) existing.monthsFrozenShelfLife = Number(raw.monthsFrozenShelfLife) || existing.monthsFrozenShelfLife;
        if (raw.packagingFormat && !existing.packagingFormat) existing.packagingFormat = raw.packagingFormat;
        if (raw.gradeOrigin && !existing.gradeOrigin) existing.gradeOrigin = raw.gradeOrigin;
        if (raw.storageTip && !existing.storageTip) existing.storageTip = raw.storageTip;
        if (raw.storageReason && !existing.storageReason) existing.storageReason = raw.storageReason;
        if (raw.freezerTip && !existing.freezerTip) existing.freezerTip = raw.freezerTip;
        if (raw.nutrition && !existing.nutrition) existing.nutrition = raw.nutrition;
        if (Array.isArray(raw.dietaryBadges) && raw.dietaryBadges.length > 0) {
          existing.dietaryBadges = Array.from(new Set([...(existing.dietaryBadges || []), ...raw.dietaryBadges]));
        }

        existing.aliases = Array.from(new Set([...(existing.aliases || []), ...candidateAliases])).slice(0, 12);

        if (imgHash && items.length === 1) {
          const hashes = Array.isArray(existing.imageHashes) ? existing.imageHashes : [];
          if (!hashes.includes(imgHash)) {
            hashes.unshift(imgHash);
            existing.imageHashes = hashes.slice(0, MAX_IMAGE_HASHES_PER_PRODUCT);
          }
        }

        existing.hitCount = (existing.hitCount || 1) + 1;
        existing.lastMatchedAt = now;
        learnedCount++;
      } else {
        const entry = {
          id: `lp_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`,
          name,
          nameFr: nameFr || name,
          nameEn: nameEn || name,
          brand: brand || null,
          category: raw.category || raw.categoryEn || "Pantry Staples",
          categoryEn: raw.categoryEn || raw.category || "Pantry Staples",
          quantity: Number(raw.quantity) || 1,
          unit: raw.unit || "pcs",
          recommendedLocation: raw.recommendedLocation || "Pantry",
          estimatedShelfLifeDays: Number(raw.estimatedShelfLifeDays || raw.shelfLifeDays || raw.unopenedShelfLifeDays) || 14,
          unopenedShelfLifeDays: Number(raw.unopenedShelfLifeDays || raw.estimatedShelfLifeDays || raw.shelfLifeDays) || 14,
          openedShelfLifeDays: raw.openedShelfLifeDays ? Number(raw.openedShelfLifeDays) : null,
          monthsFrozenShelfLife: Number(raw.monthsFrozenShelfLife) || 6,
          packagingFormat: raw.packagingFormat || null,
          gradeOrigin: raw.gradeOrigin || null,
          storageTip: raw.storageTip || null,
          storageReason: raw.storageReason || null,
          freezerTip: raw.freezerTip || null,
          dietaryBadges: Array.isArray(raw.dietaryBadges) ? raw.dietaryBadges : [],
          nutrition: raw.nutrition || null,
          barcode: barcode || null,
          pluCode: pluCode || null,
          aliases: candidateAliases,
          imageHashes: imgHash && items.length === 1 ? [imgHash] : [],
          source,
          hitCount: 1,
          learnedAt: now,
          lastMatchedAt: now,
        };
        list.push(entry);
        learnedCount++;
      }
    }

    if (learnedCount > 0) {
      pruneLearnedProducts(list);
      dbStore.schedulePersistToEncryptedDisk(500);
      console.info(
        `[Pantryo Learned DB] 🧠 Taught local DB ${learnedCount} product(s) from ${source} (total learned: ${list.length}).`
      );
    }

    return learnedCount;
  },

  /**
   * Instant O(1)-like lookup by exact photo SHA-256 hash
   */
  lookupByImageHash(imageBase64, language = "FR") {
    const imgHash = hashPayload(imageBase64);
    if (!imgHash) return null;

    const list = ensureLearnedArray();
    const match = list.find((p) => Array.isArray(p.imageHashes) && p.imageHashes.includes(imgHash));
    if (!match) return null;

    match.hitCount = (match.hitCount || 1) + 1;
    match.lastMatchedAt = new Date().toISOString();
    dbStore.schedulePersistToEncryptedDisk(1000);

    return formatEntryForLanguage(match, language);
  },

  /**
   * Instant lookup by barcode / UPC / EAN / PLU
   */
  lookupByBarcode(rawCode, language = "FR") {
    const cleanCode = normalizeBarcode(rawCode);
    if (!cleanCode) return null;

    const list = ensureLearnedArray();
    const match = list.find((p) => p.barcode === cleanCode || p.pluCode === cleanCode);
    if (!match) return null;

    match.hitCount = (match.hitCount || 1) + 1;
    match.lastMatchedAt = new Date().toISOString();
    dbStore.schedulePersistToEncryptedDisk(1000);

    const isFr = String(language || "FR").toUpperCase().startsWith("FR");
    return {
      success: true,
      source: "LOCAL_LEARNED_DB",
      sourceLabel: isFr
        ? "🧠 Base locale Pantryo (Apprise par Gemini)"
        : "🧠 Pantryo Local Learned DB (Gemini-trained)",
      barcode: cleanCode,
      item: formatEntryForLanguage(match, language),
    };
  },

  /**
   * Match raw OCR text against previously learned products (fast offline fallback)
   */
  matchOcrText(ocrText, language = "FR") {
    const normOcr = normalizeText(ocrText);
    if (!normOcr || normOcr.length < 3) return null;

    const list = ensureLearnedArray();
    let bestMatch = null;
    let bestScore = 0;

    for (const entry of list) {
      const aliases = entry.aliases || [normalizeText(entry.name)];
      for (const alias of aliases) {
        if (!alias || alias.length < 4) continue;
        if (normOcr.includes(alias)) {
          const score = alias.length + (entry.brand && normOcr.includes(normalizeText(entry.brand)) ? 10 : 0);
          if (score > bestScore) {
            bestScore = score;
            bestMatch = entry;
          }
        }
      }
    }

    if (!bestMatch || bestScore < 5) return null;

    bestMatch.hitCount = (bestMatch.hitCount || 1) + 1;
    bestMatch.lastMatchedAt = new Date().toISOString();
    dbStore.schedulePersistToEncryptedDisk(1000);

    return formatEntryForLanguage(bestMatch, language);
  },

  /**
   * Live search across learned products for /api/v1/inventory/search-db
   */
  searchLearned(query, language = "FR", limit = 10) {
    const normQuery = normalizeText(query);
    if (!normQuery) return [];

    const list = ensureLearnedArray();
    const matches = [];

    for (const entry of list) {
      const haystacks = [
        normalizeText(entry.name),
        normalizeText(entry.nameFr),
        normalizeText(entry.nameEn),
        normalizeText(entry.brand),
        ...(entry.aliases || []),
        entry.barcode || "",
        entry.pluCode || "",
      ].filter(Boolean);

      const isHit = haystacks.some((h) => h.includes(normQuery));
      if (isHit) {
        matches.push({
          ...formatEntryForLanguage(entry, language),
          source: "LOCAL_LEARNED_DB",
          hitCount: entry.hitCount || 1,
        });
      }
    }

    matches.sort((a, b) => (b.hitCount || 1) - (a.hitCount || 1));
    return matches.slice(0, limit);
  },

  /**
   * Cache and lookup parsed receipt responses by content hash (instant repeat parsing)
   */
  lookupReceiptCache(payload) {
    const key = hashPayload(payload);
    if (!key) return null;
    return receiptCache.get(key) || null;
  },

  saveReceiptCache(payload, result) {
    const key = hashPayload(payload);
    if (!key || !result) return;
    if (receiptCache.size >= MAX_RECEIPT_CACHE_ENTRIES) {
      const oldestKey = receiptCache.keys().next().value;
      if (oldestKey) receiptCache.delete(oldestKey);
    }
    receiptCache.set(key, result);
  },

  /**
   * Summary stats for diagnostics / Admin Console
   */
  getStats() {
    const list = ensureLearnedArray();
    return {
      totalLearnedProducts: list.length,
      withBarcodes: list.filter((p) => Boolean(p.barcode)).length,
      withImageHashes: list.filter((p) => Array.isArray(p.imageHashes) && p.imageHashes.length > 0).length,
      totalCacheHits: list.reduce((sum, p) => sum + Math.max(0, (p.hitCount || 1) - 1), 0),
      cachedReceipts: receiptCache.size,
    };
  },
};
