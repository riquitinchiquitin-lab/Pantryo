import "dotenv/config";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import {
  encryptData,
  decryptData,
  computeChecksum,
  computeChecksum512,
  hashPassword,
  verifyPassword,
} from "./cryptoService.js";
import { validatePasswordNist, normalizeUnicode } from "./nistPasswordValidator.js";
import { sqlcipherService, getOrCreateInstallationId } from "./sqlcipherService.js";
import { normalizePublicKeyString } from "./fido2Service.js";

const DATA_DIR = path.join(process.cwd(), "server", "data");
const ENCRYPTED_DB_FILE = path.join(DATA_DIR, "pantryo_database.enc");
const MASTER_KEY_FILE = path.join(DATA_DIR, "db_master_key.meta");

let customActiveKey = null;

export async function generateSecureKey() {
  // Generates 256-bit cryptographically secure key using Web Crypto SubtleCrypto API
  if (globalThis.crypto && globalThis.crypto.subtle) {
    try {
      const cryptoKey = await globalThis.crypto.subtle.generateKey(
        { name: "AES-GCM", length: 256 },
        true,
        ["encrypt", "decrypt"]
      );
      const raw = await globalThis.crypto.subtle.exportKey("raw", cryptoKey);
      return Buffer.from(raw).toString("hex");
    } catch (_) {}
  }
  return crypto.randomBytes(32).toString("hex");
}

export function getActiveServerKey() {
  if (customActiveKey && customActiveKey.length >= 16) {
    return customActiveKey;
  }
  if (process.env.DB_ENCRYPTION_KEY && process.env.DB_ENCRYPTION_KEY.trim().length >= 16) {
    customActiveKey = process.env.DB_ENCRYPTION_KEY.trim();
    return customActiveKey;
  }
  if (fs.existsSync(MASTER_KEY_FILE)) {
    try {
      const savedKey = fs.readFileSync(MASTER_KEY_FILE, "utf8").trim();
      if (savedKey.length >= 16) {
        customActiveKey = savedKey;
        return customActiveKey;
      }
    } catch (e) {
      console.warn("[Pantryo DB] Could not read master key file:", e.message);
    }
  }

  // Generate random 256-bit key on the fly and persist with restrictive 0600 permissions
  try {
    const generated = crypto.randomBytes(32).toString("hex");
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    }
    fs.writeFileSync(MASTER_KEY_FILE, generated, { encoding: "utf8", mode: 0o600 });
    customActiveKey = generated;
    console.log("[Pantryo DB] Generated new cryptographically secure 256-bit master key (mode 0600).");
    return customActiveKey;
  } catch (err) {
    console.error("[Pantryo DB] Failed to persist new master key:", err.message);
    customActiveKey = crypto.randomBytes(32).toString("hex");
    return customActiveKey;
  }
}

export function setActiveServerKey(newKey) {
  if (!newKey || typeof newKey !== "string" || newKey.trim().length < 16) {
    throw new Error("Encryption key must be at least 16 characters (256-bit recommended)");
  }
  customActiveKey = newKey.trim();
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    fs.writeFileSync(MASTER_KEY_FILE, customActiveKey, { encoding: "utf8", mode: 0o600 });
    try { fs.chmodSync(MASTER_KEY_FILE, 0o600); } catch (_) {}
  } catch (e) {
    console.error("[Pantryo DB] Failed to save master key file:", e.message);
  }
  return customActiveKey;
}

/**
 * Syncs updated configuration keys to the .env file on disk if available
 */
export function syncEnvFile(updates = {}) {
  try {
    const envPath = path.join(process.cwd(), ".env");
    let content = "";
    if (fs.existsSync(envPath)) {
      try {
        content = fs.readFileSync(envPath, "utf8");
      } catch (_) {}
    }

    const lines = content ? content.split("\n") : [];
    const updatedKeys = new Set();

    const newLines = lines.map((line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) return line;
      const eqIdx = trimmed.indexOf("=");
      if (eqIdx === -1) return line;
      const key = trimmed.slice(0, eqIdx).trim();
      if (updates[key] !== undefined) {
        updatedKeys.add(key);
        return `${key}="${updates[key]}"`;
      }
      return line;
    });

    for (const [key, val] of Object.entries(updates)) {
      if (!updatedKeys.has(key) && val !== undefined) {
        newLines.push(`${key}="${val}"`);
      }
    }

    fs.writeFileSync(envPath, newLines.join("\n") + "\n", { encoding: "utf8", mode: 0o600 });
  } catch (err) {
    console.warn("[Pantryo DB] Could not sync .env file on disk:", err.message);
  }
}

export const syncEnvVariablesOnDisk = syncEnvFile;

const SERVER_MASTER_KEY = getActiveServerKey();

const SEED_HOUSEHOLD_ID = "hh_pantryo_main";

const DEFAULT_USERS = [
  {
    id: "usr_admin",
    name: (process.env.PANTRYO_ADMIN_NAME || "Admin").trim(),
    email: (process.env.PANTRYO_ADMIN_EMAIL || process.env.PANTRYO_ADMIN_USERNAME || "admin@example.com").toLowerCase().trim(),
    role: "ADMIN",
    passwordHash: hashPassword(process.env.PANTRYO_ADMIN_PASSWORD || process.env.ADMIN_PASSWORD || "YourSecurePassword2026!"),
    avatarUrl: process.env.PANTRYO_ADMIN_AVATAR || "/avatars/chef-cat.svg",
    fido2Enforced: false,
    fido2Enabled: false,
    mustChangePassword: false,
    mustSetupProfile: false,
    isDefaultAdmin: false,
    fido2Credentials: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    totpEnabled: false,
    isCompliant: true,
    requiresEnrollment: false,
    recoveryCodesRemaining: 5,
  },
];

const DEFAULT_LOCATIONS = [
  { id: "loc_fridge", name: "Fridge", type: "FRIDGE", householdId: SEED_HOUSEHOLD_ID },
  { id: "loc_pantry", name: "Pantry", type: "PANTRY", householdId: SEED_HOUSEHOLD_ID },
  { id: "loc_freezer", name: "Freezer", type: "FREEZER", householdId: SEED_HOUSEHOLD_ID },
  { id: "loc_spice_rack", name: "Spice Rack", type: "SPICE_RACK", householdId: SEED_HOUSEHOLD_ID },
];

const DEFAULT_CATEGORIES = [
  {
    id: "cat_produce",
    name: "Produce",
    icon: "Apple",
    color: "#DCFCE7",
    householdId: SEED_HOUSEHOLD_ID,
    imageUrl: "",
    description: "Fresh vegetables, fruits, salad greens & herbs",
  },
  {
    id: "cat_dairy",
    name: "Dairy & Eggs",
    icon: "Milk",
    color: "#E0F2FE",
    householdId: SEED_HOUSEHOLD_ID,
    imageUrl: "",
    description: "Milk, butter, cheeses, yogurt & farm eggs",
  },
  {
    id: "cat_meat",
    name: "Meat & Seafood",
    icon: "Beef",
    color: "#FEE2E2",
    householdId: SEED_HOUSEHOLD_ID,
    imageUrl: "",
    description: "Beef, poultry, pork, salmon & fresh seafood",
  },
  {
    id: "cat_bakery",
    name: "Bakery",
    icon: "Wheat",
    color: "#FEF3C7",
    householdId: SEED_HOUSEHOLD_ID,
    imageUrl: "",
    description: "Artisanal sourdough, baguettes, bread & pastries",
  },
  {
    id: "cat_pantry",
    name: "Pantry Staples",
    icon: "Package",
    color: "#F3E8FF",
    householdId: SEED_HOUSEHOLD_ID,
    imageUrl: "",
    description: "Pasta, grains, legumes, rice, flour & spices",
  },
  {
    id: "cat_frozen",
    name: "Frozen Meals",
    icon: "Snowflake",
    color: "#E0E7FF",
    householdId: SEED_HOUSEHOLD_ID,
    imageUrl: "",
    description: "Frozen pizzas, dumplings, waffles & frozen veggies",
  },
  {
    id: "cat_beverages",
    name: "Beverages",
    icon: "Coffee",
    color: "#CCFBF1",
    householdId: SEED_HOUSEHOLD_ID,
    imageUrl: "",
    description: "Coffee, tea, matcha, natural juices & sparkling drinks",
  },
  {
    id: "cat_snacks",
    name: "Snacks",
    icon: "Cookie",
    color: "#FFEDD5",
    householdId: SEED_HOUSEHOLD_ID,
    imageUrl: "",
    description: "Mixed roasted nuts, crisps, dried fruits & crackers",
  },
  {
    id: "cat_condiments",
    name: "Condiments",
    icon: "Soup",
    color: "#FEF9C3",
    householdId: SEED_HOUSEHOLD_ID,
    imageUrl: "",
    description: "Olive oil, balsamic vinegar, hot sauces & dressings",
  },
  {
    id: "cat_deli",
    name: "Deli & Prepared",
    icon: "Sandwich",
    color: "#FEF3C7",
    householdId: SEED_HOUSEHOLD_ID,
    imageUrl: "",
    description: "Charcuterie, cured meats, prepared salads & dips",
  },
  {
    id: "cat_spices",
    name: "Spices & Seasonings",
    icon: "Flame",
    color: "#FFEDD5",
    householdId: SEED_HOUSEHOLD_ID,
    imageUrl: "",
    description: "Whole spices, ground seasonings, dried herbs, peppers & salts",
  },
];

const getRelativeDate = (offsetDays) => {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  return d.toISOString();
};

const getMonthsAgoDate = (offsetMonths) => {
  const d = new Date();
  d.setMonth(d.getMonth() - offsetMonths);
  return d.toISOString();
};

const DEFAULT_ITEMS = [
  {
    id: "item_001",
    name: "Oat Milk (Barista Blend)",
    quantity: 1,
    unit: "carton",
    householdId: SEED_HOUSEHOLD_ID,
    locationId: "loc_fridge",
    categoryId: "cat_dairy",
    addedById: "usr_admin",
    status: "ACTIVE",
    expirationDate: getRelativeDate(2),
    frozenAt: null,
    monthsFrozenShelfLife: 3,
    defrostedAt: null,
    imageUrl: "",
    notes: "Opened Sunday, keep cold on top shelf",
    createdAt: getRelativeDate(-3),
    updatedAt: getRelativeDate(-1),
  },
  {
    id: "item_002",
    name: "Organic Strawberries",
    quantity: 1,
    unit: "pack (400g)",
    householdId: SEED_HOUSEHOLD_ID,
    locationId: "loc_fridge",
    categoryId: "cat_produce",
    addedById: "usr_admin",
    status: "ACTIVE",
    expirationDate: getRelativeDate(1),
    frozenAt: null,
    monthsFrozenShelfLife: 8,
    defrostedAt: null,
    imageUrl: "",
    notes: "Wash before eating",
    createdAt: getRelativeDate(-4),
    updatedAt: getRelativeDate(-1),
  },
  {
    id: "item_003",
    name: "Grass-Fed Ground Beef 85/15",
    quantity: 2,
    unit: "lbs",
    householdId: SEED_HOUSEHOLD_ID,
    locationId: "loc_freezer",
    categoryId: "cat_meat",
    addedById: "usr_admin",
    status: "ACTIVE",
    expirationDate: getRelativeDate(120),
    frozenAt: getMonthsAgoDate(2.5),
    monthsFrozenShelfLife: 6,
    defrostedAt: null,
    imageUrl: "",
    notes: "Vacuum sealed portion packs",
    createdAt: getMonthsAgoDate(2.5),
    updatedAt: getMonthsAgoDate(2.5),
  },
  {
    id: "item_004",
    name: "Wild Salmon Fillets",
    quantity: 4,
    unit: "portions",
    householdId: SEED_HOUSEHOLD_ID,
    locationId: "loc_freezer",
    categoryId: "cat_meat",
    addedById: "usr_admin",
    status: "ACTIVE",
    expirationDate: getRelativeDate(90),
    frozenAt: getMonthsAgoDate(4.2),
    monthsFrozenShelfLife: 5,
    defrostedAt: null,
    imageUrl: "",
    notes: "Individually wrapped",
    createdAt: getMonthsAgoDate(4.2),
    updatedAt: getMonthsAgoDate(4.2),
  },
  {
    id: "item_005",
    name: "Greek Yogurt Plain 2%",
    quantity: 2,
    unit: "tubs (750g)",
    householdId: SEED_HOUSEHOLD_ID,
    locationId: "loc_fridge",
    categoryId: "cat_dairy",
    addedById: "usr_admin",
    status: "ACTIVE",
    expirationDate: getRelativeDate(14),
    frozenAt: null,
    monthsFrozenShelfLife: 2,
    defrostedAt: null,
    imageUrl: "",
    notes: "Breakfast & cooking sauces",
    createdAt: getRelativeDate(-2),
    updatedAt: getRelativeDate(-2),
  },
  {
    id: "item_006",
    name: "Baby Spinach Greens",
    quantity: 1,
    unit: "clamshell (312g)",
    householdId: SEED_HOUSEHOLD_ID,
    locationId: "loc_fridge",
    categoryId: "cat_produce",
    addedById: "usr_admin",
    status: "ACTIVE",
    expirationDate: getRelativeDate(3),
    frozenAt: null,
    monthsFrozenShelfLife: 6,
    defrostedAt: null,
    imageUrl: "",
    notes: "For salads and breakfast eggs",
    createdAt: getRelativeDate(-1),
    updatedAt: getRelativeDate(-1),
  },
  {
    id: "item_007",
    name: "Extra Virgin Olive Oil",
    quantity: 1,
    unit: "bottle (1L)",
    householdId: SEED_HOUSEHOLD_ID,
    locationId: "loc_pantry",
    categoryId: "cat_condiments",
    addedById: "usr_admin",
    status: "ACTIVE",
    expirationDate: getRelativeDate(240),
    frozenAt: null,
    monthsFrozenShelfLife: 12,
    defrostedAt: null,
    imageUrl: "",
    notes: "Cold pressed, single origin",
    createdAt: getRelativeDate(-10),
    updatedAt: getRelativeDate(-10),
  },
  {
    id: "item_008",
    name: "Artisanal Sourdough Batard",
    quantity: 1,
    unit: "loaf",
    householdId: SEED_HOUSEHOLD_ID,
    locationId: "loc_pantry",
    categoryId: "cat_bakery",
    addedById: "usr_admin",
    status: "ACTIVE",
    expirationDate: getRelativeDate(4),
    frozenAt: null,
    monthsFrozenShelfLife: 3,
    defrostedAt: null,
    imageUrl: "",
    notes: "Local bakery loaf",
    createdAt: getRelativeDate(-1),
    updatedAt: getRelativeDate(-1),
  },
  {
    id: "item_spice_001",
    name: "Smoked Paprika (Pimentón de la Vera)",
    quantity: 1,
    unit: "jar (75g)",
    householdId: SEED_HOUSEHOLD_ID,
    locationId: "loc_spice_rack",
    categoryId: "cat_spices",
    addedById: "usr_admin",
    status: "ACTIVE",
    expirationDate: getRelativeDate(540),
    frozenAt: null,
    monthsFrozenShelfLife: null,
    defrostedAt: null,
    imageUrl: "",
    notes: "Sweet & smoky Spanish paprika for rubs & stews",
    createdAt: getRelativeDate(-20),
    updatedAt: getRelativeDate(-5),
  },
  {
    id: "item_spice_002",
    name: "Organic Whole Black Peppercorns",
    quantity: 1,
    unit: "grinder (100g)",
    householdId: SEED_HOUSEHOLD_ID,
    locationId: "loc_spice_rack",
    categoryId: "cat_spices",
    addedById: "usr_admin",
    status: "ACTIVE",
    expirationDate: getRelativeDate(720),
    frozenAt: null,
    monthsFrozenShelfLife: null,
    defrostedAt: null,
    imageUrl: "",
    notes: "Tellicherry grade, refillable ceramic grinder",
    createdAt: getRelativeDate(-30),
    updatedAt: getRelativeDate(-10),
  },
  {
    id: "item_spice_003",
    name: "Ground Cumin (Cumin moulu)",
    quantity: 1,
    unit: "jar (50g)",
    householdId: SEED_HOUSEHOLD_ID,
    locationId: "loc_spice_rack",
    categoryId: "cat_spices",
    addedById: "usr_admin",
    status: "ACTIVE",
    expirationDate: getRelativeDate(480),
    frozenAt: null,
    monthsFrozenShelfLife: null,
    defrostedAt: null,
    imageUrl: "",
    notes: "Fragrant warm spice for chilis, curries & tacos",
    createdAt: getRelativeDate(-15),
    updatedAt: getRelativeDate(-3),
  },
  {
    id: "item_spice_004",
    name: "Herbes de Provence (Dried Thyme & Rosemary)",
    quantity: 1,
    unit: "jar (45g)",
    householdId: SEED_HOUSEHOLD_ID,
    locationId: "loc_spice_rack",
    categoryId: "cat_spices",
    addedById: "usr_admin",
    status: "ACTIVE",
    expirationDate: getRelativeDate(600),
    frozenAt: null,
    monthsFrozenShelfLife: null,
    defrostedAt: null,
    imageUrl: "",
    notes: "Aromatic blend of thyme, savory, basil & rosemary",
    createdAt: getRelativeDate(-12),
    updatedAt: getRelativeDate(-2),
  },
  {
    id: "item_spice_005",
    name: "Montreal Steak Spice Seasoning",
    quantity: 1,
    unit: "jar (160g)",
    householdId: SEED_HOUSEHOLD_ID,
    locationId: "loc_spice_rack",
    categoryId: "cat_spices",
    addedById: "usr_admin",
    status: "ACTIVE",
    expirationDate: getRelativeDate(650),
    frozenAt: null,
    monthsFrozenShelfLife: null,
    defrostedAt: null,
    imageUrl: "",
    notes: "Coarse sea salt, black pepper, garlic, onion & dill seeds",
    createdAt: getRelativeDate(-18),
    updatedAt: getRelativeDate(-4),
  },
];

const DEFAULT_PLANNED_MEALS = [
  {
    id: "meal_001",
    householdId: SEED_HOUSEHOLD_ID,
    title: "Crispy Garlic Butter Steak Bites & Golden Potatoes",
    date: new Date().toISOString().split("T")[0],
    mealType: "DINNER",
    recipeName: "Crispy Garlic Butter Steak Bites",
    recipeUrl: "https://www.youtube.com/watch?v=17XjG6x5g2I",
    imageUrl: "",
    servings: 2,
    prepTimeMinutes: 25,
    notes: "Uses ground beef from freezer and pantry herbs",
    isCooked: false,
    ingredients: [
      { name: "Grass-Fed Ground Beef 85/15", quantity: 1, unit: "lbs", inStock: true },
      { name: "Baby Potatoes", quantity: 1, unit: "lb", inStock: false },
      { name: "Fresh Garlic Cloves", quantity: 4, unit: "cloves", inStock: true },
      { name: "Unsalted Butter", quantity: 3, unit: "tbsp", inStock: true },
    ],
    createdAt: getRelativeDate(-1),
    updatedAt: getRelativeDate(-1),
  },
];

const DEFAULT_RECIPES = [
  {
    id: "rec_sample_yt_01",
    title: "Crispy Garlic Butter Steak Bites & Golden Potatoes",
    titleFr: "Bouchées de steak au beurre d'ail et pommes de terre dorées",
    ricardoUrlEn: "https://www.youtube.com/watch?v=17XjG6x5g2I",
    ricardoUrlFr: "https://www.youtube.com/watch?v=17XjG6x5g2I",
    youtubeUrl: "https://www.youtube.com/watch?v=17XjG6x5g2I",
    youtubeVideoId: "17XjG6x5g2I",
    imageUrl: "",
    time: "25 mins",
    prepTime: "10 mins",
    cookTime: "15 mins",
    servings: "4 servings",
    difficulty: "Easy",
    difficultyFr: "Facile",
    calories: "510 kcal",
    source: "YouTube",
    isRicardoOfficial: false,
    isCustom: true,
    descriptionEn: "Tender beef seared to caramelized perfection with foaming garlic herb butter and crispy potatoes.",
    descriptionFr: "Bœuf fondant saisi à point avec un beurre d'ail persillé moussant et des pommes de terre croustillantes.",
    tags: ["YouTube Recipe", "High-Protein", "20-Min Meal", "Skillet Favorite"],
    ingredients: [
      { name: "Grass-Fed Ground Beef 85/15", nameFr: "Cubes de bœuf frais", amount: "1.5 lbs (700g)", category: "Meat & Seafood", locationType: "FREEZER" },
      { name: "Unsalted Butter", nameFr: "Beurre doux", amount: "3 tbsp", category: "Dairy & Eggs", locationType: "FRIDGE" },
      { name: "Fresh Garlic Cloves", nameFr: "Gousses d'ail", amount: "4 cloves minced", category: "Produce", locationType: "PANTRY" },
      { name: "Baby Potatoes", nameFr: "Pommes de terre grelots", amount: "1 lb halved", category: "Produce", locationType: "PANTRY" },
      { name: "Fresh Rosemary & Parsley", nameFr: "Romarin et persil frais", amount: "2 tbsp", category: "Produce", locationType: "FRIDGE" },
    ],
    instructionsEn: [
      "Sear beef cubes in a hot cast-iron skillet with a splash of olive oil for 3-4 minutes until nicely browned. Transfer to a plate.",
      "Add halved baby potatoes to the skillet with a splash of water and butter. Cover and steam-fry for 10 minutes until golden and tender.",
      "Toss beef back into the skillet, add garlic, butter, and chopped herbs. Baste for 2 minutes until aromatic.",
      "Garnish with freshly cracked black pepper and sea salt; serve immediately.",
    ],
    instructionsFr: [
      "Saisir les cubes de bœuf dans une poêle en fonte chaude 3 à 4 minutes jusqu'à belle coloration. Réserver.",
      "Ajouter les pommes de terre grelots avec un peu d'eau et de beurre. Couvrir et cuire 10 minutes.",
      "Remettre la viande dans la poêle avec l'ail, le beurre et les herbes. Arroser 2 minutes.",
      "Garnir de poivre et de fleur de sel, servir sans attendre.",
    ],
    suggestedPantryNeeds: ["Baby Potatoes", "Fresh Rosemary"],
    createdAt: new Date(Date.now() - 86400000).toISOString(),
  },
  {
    id: "vintage_five_roses_peanut_butter_cookies",
    title: "Biscuits au beurre d'arachides (Five Roses 1968)",
    titleFr: "Biscuits au beurre d'arachides (Five Roses 1968)",
    titleEn: "Peanut Butter Cookies (Five Roses Vintage 1968)",
    ricardoUrlEn: "",
    ricardoUrlFr: "",
    imageUrl: "https://images.unsplash.com/photo-1590080875515-8a3a8dc5735e?auto=format&fit=crop&w=800&q=80",
    documentScanUrl: "/assets/aistudio/Image_October_25__2026_-_9_14PM_5f820016",
    time: "25 mins",
    prepTime: "15 mins",
    cookTime: "10-12 mins",
    servings: "48 biscuits (4 douzaines)",
    difficulty: "Easy",
    difficultyFr: "Facile",
    calories: "115 kcal",
    source: "Photo Import",
    authorName: "Livre Five Roses (Page 69)",
    authorBadge: "Vintage 1968",
    isRicardoOfficial: false,
    isCustom: true,
    descriptionEn: "The authentic 1968 Five Roses cookbook recipe: golden, chewy peanut butter cookies with the signature fork-crisscross pattern.",
    descriptionFr: "La recette originale du livre Five Roses de 1968 (page 69) : biscuits dorés et tendres au beurre d'arachides avec le quadrillage classique à la fourchette.",
    tags: ["Livre Five Roses", "Vintage", "Biscuits", "Beurre d'arachides", "Photo Import"],
    ingredients: [
      { name: "Butter or Margarine", nameFr: "Beurre ou margarine", amount: "1/2 cup", category: "Dairy & Eggs", locationType: "FRIDGE" },
      { name: "Packed Brown Sugar", nameFr: "Cassonade tassée", amount: "1/2 cup", category: "Pantry", locationType: "PANTRY" },
      { name: "Granulated Sugar", nameFr: "Sucre blanc", amount: "1/2 cup", category: "Pantry", locationType: "PANTRY" },
      { name: "Beaten Egg", nameFr: "Œuf battu", amount: "1", category: "Dairy & Eggs", locationType: "FRIDGE" },
      { name: "Peanut Butter", nameFr: "Beurre d'arachides", amount: "1/2 cup", category: "Pantry", locationType: "PANTRY" },
      { name: "Salt", nameFr: "Sel", amount: "1/2 tsp", category: "Pantry", locationType: "SPICE_RACK" },
      { name: "Baking Soda", nameFr: "Soda à pâte (bicarbonate)", amount: "1/2 tsp", category: "Pantry", locationType: "PANTRY" },
      { name: "Five Roses All-Purpose Flour", nameFr: "Farine Five Roses", amount: "1 cup", category: "Pantry", locationType: "PANTRY" },
      { name: "Vanilla Extract", nameFr: "Extrait de vanille", amount: "1/2 tsp", category: "Pantry", locationType: "PANTRY" },
    ],
    instructionsEn: [
      "Cream butter with brown sugar and white sugar until light and fluffy.",
      "Add beaten egg and peanut butter; mix thoroughly.",
      "Sift dry ingredients together; incorporate into creamed mixture. Stir in vanilla.",
      "Shape into 1-inch balls; place on ungreased baking sheet. Crisscross with fork tines dipped in flour.",
      "Bake at 350°F (180°C) for 10-12 minutes until lightly golden. Yields 4 1/2 to 5 dozen.",
    ],
    instructionsFr: [
      "Défaire le beurre en crème avec la cassonade et le sucre blanc jusqu'à consistance mousseuse.",
      "Ajouter l'œuf battu et le beurre d'arachides; bien mélanger.",
      "Tamiser ensemble les ingrédients secs (farine Five Roses, soda à pâte et sel); incorporer au premier mélange. Ajouter la vanille.",
      "Façonner en petites boules de 1 pouce et déposer sur une tôle à biscuits non graissée.",
      "Écraser délicatement avec les dents d'une fourchette trempée dans la farine pour former des croisillons.",
      "Cuire au four préchauffé à 350°F (180°C) de 10 à 12 minutes. Donne 4½ à 5 douzaines.",
    ],
    createdAt: new Date().toISOString(),
  },
  {
    id: "vintage_five_roses_butter_balls",
    title: "Boules au beurre (Five Roses 1968)",
    titleFr: "Boules au beurre (Five Roses 1968)",
    titleEn: "Butter Balls with Jam (Five Roses 1968)",
    ricardoUrlEn: "",
    ricardoUrlFr: "",
    imageUrl: "https://images.unsplash.com/photo-1558961363-fa8fdf82db35?auto=format&fit=crop&w=800&q=80",
    documentScanUrl: "/assets/aistudio/Image_October_25__2026_-_9_14PM_5f820016",
    time: "35 mins",
    prepTime: "15 mins",
    cookTime: "20-25 mins",
    servings: "36 biscuits (3 douzaines)",
    difficulty: "Easy",
    difficultyFr: "Facile",
    calories: "130 kcal",
    source: "Photo Import",
    authorName: "Livre Five Roses (Page 69)",
    authorBadge: "Vintage 1968",
    isRicardoOfficial: false,
    isCustom: true,
    descriptionEn: "Melt-in-your-mouth shortbread butter balls rolled in crushed nuts, baked at 325°F and crowned with a jewel of fruit jelly or jam.",
    descriptionFr: "Délicieuses boules sablées fondantes au beurre roulées dans des noix concassées et garnies au centre d'une pointe de gelée ou confiture fruitée.",
    tags: ["Livre Five Roses", "Vintage", "Sablés", "Confiture", "Photo Import"],
    ingredients: [
      { name: "Five Roses All-Purpose Flour", nameFr: "Farine Five Roses", amount: "2 1/2 cups", category: "Pantry", locationType: "PANTRY" },
      { name: "Salt", nameFr: "Sel", amount: "3/4 tsp", category: "Pantry", locationType: "SPICE_RACK" },
      { name: "Butter", nameFr: "Beurre ramolli", amount: "1 cup", category: "Dairy & Eggs", locationType: "FRIDGE" },
      { name: "Granulated Sugar", nameFr: "Sucre blanc", amount: "1/2 cup", category: "Pantry", locationType: "PANTRY" },
      { name: "Egg Yolks", nameFr: "Jaunes d'œufs", amount: "2", category: "Dairy & Eggs", locationType: "FRIDGE" },
      { name: "Egg Whites", nameFr: "Blancs d'œufs battus à la fourchette", amount: "2", category: "Dairy & Eggs", locationType: "FRIDGE" },
      { name: "Chopped Walnuts", nameFr: "Noix concassées", amount: "1 cup", category: "Pantry", locationType: "PANTRY" },
      { name: "Fruit Jelly or Jam", nameFr: "Gelée ou confiture", amount: "2 tbsp", category: "Pantry", locationType: "PANTRY" },
    ],
    instructionsEn: [
      "Sift flour and salt together into a bowl.",
      "Cream butter until smooth; add sugar gradually while beating.",
      "Blend in egg yolks, then knead in sifted flour mixture until soft dough forms.",
      "Roll into 1-inch balls. Dip in beaten egg whites, then roll generously in chopped nuts.",
      "Place on ungreased baking sheet; make slight thumb indentation in each center.",
      "Bake at 325°F (165°C) for 20-25 minutes. Fill centers with fruit jelly once cooled. Yields 3-4 dozen.",
    ],
    instructionsFr: [
      "Tamiser ensemble la farine Five Roses et le sel.",
      "Travailler le beurre en crème; ajouter le sucre peu à peu en battant bien.",
      "Incorporer les 2 jaunes d'œufs, puis ajouter la farine tamisée et bien pétrir la pâte.",
      "Façonner en boules de 1 pouce; tremper dans les blancs d'œufs battus, puis rouler généreusement dans les noix concassées.",
      "Déposer sur une plaque non graissée. Faire une petite dépression au centre de chaque boule avec le pouce.",
      "Cuire à four modéré à 325°F (165°C) de 20 à 25 minutes. Remplir le centre de gelée après refroidissement. Donne 3 à 4 douzaines.",
    ],
    createdAt: new Date().toISOString(),
  },
  {
    id: "vintage_five_roses_orange_crisps",
    title: "Croquants à l'orange (Five Roses 1968)",
    titleFr: "Croquants à l'orange (Five Roses 1968)",
    titleEn: "Orange Crisp Cookies (Five Roses 1968)",
    ricardoUrlEn: "",
    ricardoUrlFr: "",
    imageUrl: "https://images.unsplash.com/photo-1509440159596-0249088772ff?auto=format&fit=crop&w=800&q=80",
    documentScanUrl: "/assets/aistudio/Image_October_25__2026_-_9_14PM_5f820016",
    time: "25 mins",
    prepTime: "12 mins",
    cookTime: "12-15 mins",
    servings: "36 biscuits (3 douzaines)",
    difficulty: "Easy",
    difficultyFr: "Facile",
    calories: "95 kcal",
    source: "Photo Import",
    authorName: "Livre Five Roses (Page 69)",
    authorBadge: "Vintage 1968",
    isRicardoOfficial: false,
    isCustom: true,
    descriptionEn: "Thin, crispy vintage tea cookies scented with fresh orange and lemon zest, packed with crunchy chopped nuts.",
    descriptionFr: "Biscuits fins et croustillants parfumés aux zestes frais d'orange et de citron avec des noix concassées croquantes.",
    tags: ["Livre Five Roses", "Vintage", "Agrumes", "Photo Import"],
    ingredients: [
      { name: "Granulated Sugar", nameFr: "Sucre blanc", amount: "1/2 cup", category: "Pantry", locationType: "PANTRY" },
      { name: "Butter", nameFr: "Beurre ramolli", amount: "1/2 cup", category: "Dairy & Eggs", locationType: "FRIDGE" },
      { name: "Five Roses All-Purpose Flour", nameFr: "Farine Five Roses", amount: "1 cup", category: "Pantry", locationType: "PANTRY" },
      { name: "Egg", nameFr: "Œuf", amount: "1", category: "Dairy & Eggs", locationType: "FRIDGE" },
      { name: "Orange Zest", nameFr: "Zeste râpé d'une orange", amount: "1", category: "Produce", locationType: "FRIDGE" },
      { name: "Lemon Zest", nameFr: "Zeste râpé d'un citron", amount: "1", category: "Produce", locationType: "FRIDGE" },
      { name: "Chopped Walnuts", nameFr: "Noix concassées", amount: "1 cup", category: "Pantry", locationType: "PANTRY" },
    ],
    instructionsEn: [
      "Cream butter and sugar until smooth and fluffy.",
      "Add egg and freshly grated orange and lemon zest, mixing well.",
      "Incorporate flour and chopped nuts to form a soft drop dough.",
      "Drop by rounded teaspoonfuls onto a lightly buttered cookie sheet.",
      "Bake at 350°F (180°C) for 12 to 15 minutes until edges are crisp and golden. Yields 3 dozen.",
    ],
    instructionsFr: [
      "Travailler le beurre et le sucre en crème jusqu'à texture onctueuse.",
      "Ajouter l'œuf ainsi que les zestes râpés d'orange et de citron, puis bien mélanger.",
      "Incorporer la farine et les noix concassées.",
      "Déposer par cuillerées à thé sur une plaque beurrée.",
      "Cuire au four à 350°F (180°C) de 12 à 15 minutes jusqu'à ce que les bords soient bien dorés. Donne 3 douzaines.",
    ],
    createdAt: new Date().toISOString(),
  },
  {
    id: "vintage_shawn_perry_chaudron",
    title: "Biscuits préparés au chaudron (Shawn Perry)",
    titleFr: "Biscuits préparés au chaudron (Shawn Perry)",
    titleEn: "Stovetop Saucepan Cookies (Shawn Perry)",
    ricardoUrlEn: "",
    ricardoUrlFr: "",
    imageUrl: "https://images.unsplash.com/photo-1499636136210-6f4ee915583e?auto=format&fit=crop&w=800&q=80",
    documentScanUrl: "/assets/aistudio/Image_October_25__2026_-_9_14PM_43aefc72",
    time: "15 mins",
    prepTime: "10 mins",
    cookTime: "1 min d'ébullition",
    servings: "24 biscuits",
    difficulty: "Easy",
    difficultyFr: "Facile",
    calories: "155 kcal",
    source: "Photo Import",
    authorName: "Shawn Perry (Page 55)",
    authorBadge: "Cuisine au chaudron",
    isRicardoOfficial: false,
    isCustom: true,
    descriptionEn: "Shawn Perry's legendary stovetop no-bake cookie recipe: margarine, cocoa, milk, rolled oats, walnuts, and coconut boiled for 1 minute.",
    descriptionFr: "La célèbre recette de biscuits au chaudron de Shawn Perry (page 55) : un régal sans cuisson au four à base de cacao, lait, farine d'avoine, noix et noix de coco bouillis 1 minute.",
    tags: ["Shawn Perry", "Sans cuisson", "Chaudron", "Avoine & Chocolat", "Photo Import"],
    ingredients: [
      { name: "Margarine or Butter", nameFr: "Margarine (ou beurre)", amount: "1/2 cup", category: "Dairy & Eggs", locationType: "FRIDGE" },
      { name: "White Sugar", nameFr: "Sucre blanc", amount: "2 cups", category: "Pantry", locationType: "PANTRY" },
      { name: "Cocoa Powder", nameFr: "Cacao en poudre", amount: "6 tbsp", category: "Pantry", locationType: "PANTRY" },
      { name: "Milk", nameFr: "Lait", amount: "1/2 cup", category: "Dairy & Eggs", locationType: "FRIDGE" },
      { name: "Oat Flour or Rolled Oats", nameFr: "Farine d'avoine (ou flocons d'avoine)", amount: "3 cups", category: "Pantry", locationType: "PANTRY" },
      { name: "Chopped Walnuts", nameFr: "Noix hachées", amount: "1 cup", category: "Pantry", locationType: "PANTRY" },
      { name: "Shredded Coconut", nameFr: "Noix de coco râpée", amount: "1 cup", category: "Pantry", locationType: "PANTRY" },
    ],
    instructionsEn: [
      "Melt margarine in a large saucepan (chaudron) over medium heat.",
      "Add sugar, cocoa powder, and milk. Bring to a rolling boil and boil vigorously for exactly 1 minute, stirring constantly.",
      "Remove saucepan from heat immediately.",
      "Stir in oat flour/rolled oats, chopped walnuts, and shredded coconut. Mix thoroughly.",
      "Quickly drop by heaping spoonfuls onto wax paper. Let cool and firm up.",
    ],
    instructionsFr: [
      "Faire fondre la margarine dans un grand chaudron à feu moyen.",
      "Ajouter le sucre, le cacao et le lait. Amener à ébullition et laisser bouillir à gros bouillons pendant 1 minute en brassant constamment.",
      "Retirer immédiatement le chaudron du feu.",
      "Incorporer la farine d'avoine (ou flocons), les noix et la noix de coco. Bien mélanger pour enrober le tout.",
      "Déposer rapidement par cuillerées sur du papier ciré ou parchemin.",
      "Laisser refroidir et figer complètement avant de servir.",
    ],
    recipeNotes: [
      "Note de Shawn Perry : On peut remplacer le cacao par 1/4 tasse de beurre d'arachides.",
    ],
    createdAt: new Date().toISOString(),
  },
  {
    id: "vintage_kevin_lavoie_oatmeal_cookies",
    title: "Biscuits à l'avoine (Kevin Lavoie)",
    titleFr: "Biscuits à l'avoine (Kevin Lavoie)",
    titleEn: "Oatmeal Cookies (Kevin Lavoie)",
    ricardoUrlEn: "",
    ricardoUrlFr: "",
    imageUrl: "https://images.unsplash.com/photo-1597528662465-55ece5734101?auto=format&fit=crop&w=800&q=80",
    documentScanUrl: "/assets/aistudio/Image_October_25__2026_-_9_14PM_cf873a1c",
    time: "25 mins",
    prepTime: "15 mins",
    cookTime: "10-12 mins",
    servings: "24 biscuits (2 douzaines)",
    difficulty: "Easy",
    difficultyFr: "Facile",
    calories: "140 kcal",
    source: "Photo Import",
    authorName: "Kevin Lavoie",
    authorBadge: "Recette familiale avec note manuscrite",
    isRicardoOfficial: false,
    isCustom: true,
    hasHandwrittenNotes: true,
    handwrittenNotesSummary: "Note manuscrite originale au bas de la page : « Très bon faire souvent »",
    descriptionEn: "Kevin Lavoie's vintage typewritten oatmeal cookies featuring the original cursive note: 'Très bon faire souvent' (Very good, make often!).",
    descriptionFr: "La recette dactylographiée originale de Kevin Lavoie portant l'émouvante annotation manuscrite d'époque : « Très bon faire souvent ». De savoureux biscuits moelleux à l'avoine et cassonade.",
    tags: ["Kevin Lavoie", "Note manuscrite", "Avoine & Cassonade", "Vintage", "Photo Import"],
    ingredients: [
      { name: "Egg", nameFr: "Œuf", amount: "1", category: "Dairy & Eggs", locationType: "FRIDGE" },
      { name: "Butter or Margarine", nameFr: "Beurre ou margarine", amount: "1 cup", category: "Dairy & Eggs", locationType: "FRIDGE" },
      { name: "Brown Sugar", nameFr: "Cassonade", amount: "1 cup", category: "Pantry", locationType: "PANTRY" },
      { name: "Granulated Sugar", nameFr: "Sucre blanc", amount: "1/2 cup", category: "Pantry", locationType: "PANTRY" },
      { name: "Baking Soda", nameFr: "Bicarbonate de soude (soda à pâte)", amount: "1 tsp", category: "Pantry", locationType: "PANTRY" },
      { name: "Pure Vanilla Extract", nameFr: "Extrait de vanille pure", amount: "1 tsp", category: "Pantry", locationType: "PANTRY" },
      { name: "All-Purpose Flour", nameFr: "Farine tout usage", amount: "1 1/2 cups", category: "Pantry", locationType: "PANTRY" },
      { name: "Rolled Oats", nameFr: "Flocons d'avoine", amount: "1 1/2 cups", category: "Pantry", locationType: "PANTRY" },
    ],
    instructionsEn: [
      "In a mixing bowl, cream butter with brown sugar and granulated sugar until light.",
      "Add egg and vanilla extract; beat well until smooth.",
      "In a separate bowl, whisk flour and baking soda; fold into wet mixture.",
      "Add rolled oats and stir until thoroughly combined into cohesive dough.",
      "Drop by rounded tablespoonfuls onto ungreased cookie sheet.",
      "Bake at 350°F (180°C) for 10-12 minutes until golden on edges.",
      "Note at bottom of original page: 'Très bon faire souvent' (Very good, make often!).",
    ],
    instructionsFr: [
      "Dans un bol, défaire le beurre en crème avec la cassonade et le sucre.",
      "Ajouter l'œuf et la vanille, puis bien battre jusqu'à consistance lisse.",
      "Mélanger la farine et le bicarbonate de soude; incorporer au premier mélange.",
      "Ajouter les flocons d'avoine et bien mélanger la pâte.",
      "Déposer par cuillerées sur une plaque à biscuits non graissée.",
      "Cuire au four préchauffé à 350°F (180°C) pendant 10 à 12 minutes.",
      "Laisser tiédir avant de déguster. (Note manuscrite : « Très bon faire souvent »)",
    ],
    recipeNotes: [
      "Annotation manuscrite à l'encre au bas de la page : « Très bon faire souvent »",
    ],
    createdAt: new Date().toISOString(),
  },
];

const isNoiseItemName = (name) => {
  if (!name || typeof name !== "string") return true;
  const trimmed = name.trim();
  const letters = trimmed.replace(/[^a-zA-ZÀ-ÿ]/g, "");
  if (letters.length < 3) return true;
  if (/^(?:- - a|-  s a|Le  4  4 3|a ig  ès a|A es re ae EE  a 7200|d  BE AN Al a ee El  4 æ|ice y Fg  2x 8|REE LP|À 4 A 4 - ne té|oad poor|LM Na|War  - L A|aE pt)$/i.test(trimmed)) {
    return true;
  }
  const words = trimmed.split(/[\s-]+/).filter(Boolean);
  if (words.length >= 3) {
    const tinyWords = words.filter((w) => w.length <= 2);
    if (tinyWords.length / words.length > 0.55) {
      return true;
    }
  }
  return false;
};

class EncryptedDatabaseStore {
  constructor() {
    const defaultKitchenName = (process.env.KITCHEN_NAME || process.env.PANTRYO_KITCHEN_NAME || "Your Kitchen").trim();
    this.household = {
      id: SEED_HOUSEHOLD_ID,
      name: defaultKitchenName,
      inviteCode: "PANTRY-KITCHEN",
    };
    this.users = [...DEFAULT_USERS];
    this.locations = [...DEFAULT_LOCATIONS];
    this.categories = [...DEFAULT_CATEGORIES];
    this.items = [];
    this.plannedMeals = [];
    this.customRecipes = [];
    this.groceryItems = [];
    this.savedLists = [];
    this.lastBackupAt = null;
    this.lastRestoreAt = null;
    this.fido2Policy = {
      allUsersRequired: false,
      enforced: false,
      updatedAt: new Date().toISOString(),
    };
    this.systemSettings = null;
    this.learnedProducts = [];
    this.dataVersion = Date.now();

    this.init();
  }

  init() {
    try {
      if (!fs.existsSync(DATA_DIR)) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
      }

      const activeKey = getActiveServerKey();

      // 1. Initialize local-first SQLite database with SQLCipher
      try {
        const ok = sqlcipherService.init(activeKey);
        if (!ok) {
          console.info("[Pantryo DB] SQLCipher engine unavailable, using authenticated AES-256-GCM disk storage.");
        }
      } catch (sqlErr) {
        console.warn("[Pantryo DB] Could not init SQLCipher with active key, trying fallback key:", sqlErr.message);
        try {
          sqlcipherService.init("pantryo-master-secret-key-2026-aes256gcm-secure");
        } catch (fbErr) {
          console.info("[Pantryo DB] SQLCipher engine unavailable, using authenticated AES-256-GCM disk storage.");
        }
      }

      // 2. Try loading snapshot from SQLite SQLCipher
      const sqliteSnapshot = sqlcipherService.loadSnapshot();
      if (sqliteSnapshot && Array.isArray(sqliteSnapshot.users) && sqliteSnapshot.users.length > 0) {
        this.household = sqliteSnapshot.household || this.household;
        const fallbackKitchen = (process.env.KITCHEN_NAME || "Your Kitchen").trim();
        if (!this.household?.name || this.household.name.includes("Yan") || this.household.name.includes("Kriz")) {
          this.household = {
            id: SEED_HOUSEHOLD_ID,
            name: fallbackKitchen,
          };
        } else if (process.env.KITCHEN_NAME && process.env.KITCHEN_NAME.trim()) {
          this.household.name = process.env.KITCHEN_NAME.trim();
        }
        this.users = sqliteSnapshot.users;
        this.locations = sqliteSnapshot.locations || this.locations;
        this.categories = sqliteSnapshot.categories || this.categories;
        this.items = (Array.isArray(sqliteSnapshot.items) ? sqliteSnapshot.items : []).filter(
          (item) => item && item.name && !isNoiseItemName(item.name)
        );
        this.plannedMeals = Array.isArray(sqliteSnapshot.plannedMeals) ? sqliteSnapshot.plannedMeals : [];
        this.customRecipes = Array.isArray(sqliteSnapshot.customRecipes) && sqliteSnapshot.customRecipes.length > 0 ? sqliteSnapshot.customRecipes : [...DEFAULT_RECIPES];
        this.groceryItems = Array.isArray(sqliteSnapshot.groceryItems) ? sqliteSnapshot.groceryItems : [];
        this.savedLists = Array.isArray(sqliteSnapshot.savedLists) ? sqliteSnapshot.savedLists : [];
        this.lastBackupAt = sqliteSnapshot.lastBackupAt || null;
        this.lastRestoreAt = sqliteSnapshot.lastRestoreAt || null;
        this.fido2Policy = sqliteSnapshot.fido2Policy || { allUsersRequired: false, enforced: false };
        this.systemSettings = sqliteSnapshot.systemSettings || null;
        this.learnedProducts = Array.isArray(sqliteSnapshot.learnedProducts) ? sqliteSnapshot.learnedProducts : [];
        this.users = (this.users || []).filter((u) => u && u.id);

        const hasAdmin = this.users.some((u) => u.role === "ADMIN" || u.id === "usr_admin");
        if (!hasAdmin || this.users.length === 0) {
          this.seedAdminFromEnvOrInstall();
        }

        // Guarantee that the admin user always has a valid passwordHash initialized
        const adminUser = this.users.find((u) => u.role === "ADMIN" || u.id === "usr_admin");
        if (adminUser) {
          const envPass = (process.env.PANTRYO_ADMIN_PASSWORD || process.env.ADMIN_PASSWORD || "").trim();
          if (envPass && !adminUser.passwordHash) {
            adminUser.passwordHash = hashPassword(envPass);
          } else if (!adminUser.passwordHash) {
            const generatedOneTimePwd = crypto.randomBytes(12).toString("base64url");
            adminUser.passwordHash = hashPassword(generatedOneTimePwd);
            adminUser.mustChangePassword = true;
            console.warn(
              `[Pantryo DB] Generated one-time fallback Admin password (must change on login): ${generatedOneTimePwd}`
            );
          }
        }

        // Ensure clean-install / zero-credentials safety:
        // Never enforce 2FA globally or lock out users if no user has configured credentials yet
        const anyUserHas2FA = this.users.some(
          (u) => Boolean(u.fido2Enabled && u.fido2Credentials?.length > 0) || Boolean(u.totpEnabled && u.totpSecret)
        );
        if (!anyUserHas2FA) {
          this.fido2Policy = {
            allUsersRequired: false,
            enforced: false,
            updatedAt: new Date().toISOString(),
          };
          this.users.forEach((u) => {
            u.fido2Enforced = false;
          });
        }

        this.schedulePersistToEncryptedDisk(2000);
        console.log(
          `[Pantryo DB] Successfully loaded from SQLCipher SQLite database with ${this.items.length} items, ${this.customRecipes.length} recipes, ${this.users.length} users.`
        );
        return;
      }

      // 3. Fallback: Check encrypted JSON database file if existing
      if (fs.existsSync(ENCRYPTED_DB_FILE)) {
        const encryptedFileContent = fs.readFileSync(ENCRYPTED_DB_FILE, "utf8");
        const parsed = JSON.parse(encryptedFileContent);
        let decrypted = null;
        try {
          decrypted = decryptData(parsed, activeKey);
        } catch (decErr) {
          try {
            decrypted = decryptData(parsed, "pantryo-master-secret-key-2026-aes256gcm-secure");
          } catch (e) {
            console.warn("[Pantryo DB] Decrypt error:", decErr.message);
          }
        }

        if (decrypted && Array.isArray(decrypted.users)) {
          this.household = decrypted.household || this.household;
          const fallbackKitchen = (process.env.KITCHEN_NAME || "Your Kitchen").trim();
          if (!this.household?.name || this.household.name.includes("Yan") || this.household.name.includes("Kriz")) {
            this.household = {
              id: SEED_HOUSEHOLD_ID,
              name: fallbackKitchen,
            };
          } else if (process.env.KITCHEN_NAME && process.env.KITCHEN_NAME.trim()) {
            this.household.name = process.env.KITCHEN_NAME.trim();
          }
          this.users = decrypted.users;
          this.locations = decrypted.locations || this.locations;
          this.categories = decrypted.categories || this.categories;
          this.items = (Array.isArray(decrypted.items) ? decrypted.items : []).filter(
            (item) => item && item.name && !isNoiseItemName(item.name)
          );
          this.plannedMeals = Array.isArray(decrypted.plannedMeals) ? decrypted.plannedMeals : [];
          this.customRecipes = Array.isArray(decrypted.customRecipes) ? decrypted.customRecipes : [];
          this.groceryItems = Array.isArray(decrypted.groceryItems) ? decrypted.groceryItems : [];
          this.savedLists = Array.isArray(decrypted.savedLists) ? decrypted.savedLists : [];
          this.lastBackupAt = decrypted.lastBackupAt || null;
          this.lastRestoreAt = decrypted.lastRestoreAt || null;
          this.fido2Policy = decrypted.fido2Policy || {
            allUsersRequired: false,
            enforced: false,
            updatedAt: new Date().toISOString(),
          };
          this.systemSettings = decrypted.systemSettings || null;
          this.learnedProducts = Array.isArray(decrypted.learnedProducts) ? decrypted.learnedProducts : [];

          // Policy enforcement: all users must use FIDO2
          this.users = (this.users || []).filter((u) => u && !u.isDefaultAdmin);
          const hasAdmin = this.users.some((u) => u.role === "ADMIN" || u.id === "usr_admin");
          if (!hasAdmin || this.users.length === 0) {
            this.seedAdminFromEnvOrInstall();
          }
          const anyUserHas2FAJson = this.users.some(
            (u) => Boolean(u.fido2Enabled && u.fido2Credentials?.length > 0) || Boolean(u.totpEnabled && u.totpSecret)
          );
          if (!anyUserHas2FAJson) {
            this.fido2Policy = {
              allUsersRequired: false,
              enforced: false,
              updatedAt: new Date().toISOString(),
            };
            this.users.forEach((u) => {
              u.fido2Enforced = false;
            });
          }

          this.persistToEncryptedDisk();

          console.log(
            `[Pantryo DB] Successfully imported legacy encrypted database into SQLCipher SQLite with ${this.items.length} items, ${this.customRecipes.length} recipes, ${this.users.length} users.`
          );
          return;
        }
      }
    } catch (err) {
      console.warn("[Pantryo DB] Could not load existing encrypted database, starting with clean install:", err.message);
    }

    // Clean install initial state
    this.items = [];
    this.plannedMeals = [];
    this.customRecipes = [...DEFAULT_RECIPES];
    this.groceryItems = [];
    this.savedLists = [];
    this.users = [...DEFAULT_USERS];
    if (!this.systemSettings) {
      this.systemSettings = {
        appUrl: process.env.APP_URL || "http://localhost:3000",
        geminiApiKey: process.env.GEMINI_API_KEY || "",
        cloudflareTunnelToken: process.env.CLOUDFLARE_TUNNEL_TOKEN || "",
        expoPublicApiUrl: process.env.EXPO_PUBLIC_API_URL || "",
        databaseUrl: process.env.DATABASE_URL || "",
        port: parseInt(process.env.PORT || "3000", 10),
        updatedAt: new Date().toISOString(),
      };
    }
    this.seedAdminFromEnvOrInstall();
    this.persistToEncryptedDisk();
  }

  seedAdminFromEnvOrInstall() {
    const hasAdmin = this.users && this.users.some((u) => u.role === "ADMIN" || u.id === "usr_admin");
    if (!hasAdmin) {
      const adminUser = {
        id: "usr_admin",
        name: (process.env.PANTRYO_ADMIN_NAME || "Admin").trim(),
        email: (process.env.PANTRYO_ADMIN_EMAIL || process.env.PANTRYO_ADMIN_USERNAME || "admin@example.com").trim().toLowerCase(),
        role: "ADMIN",
        passwordHash: hashPassword(process.env.PANTRYO_ADMIN_PASSWORD || "YourSecurePassword2026!"),
        avatarUrl: "/avatars/chef-cat.svg",
        fido2Enforced: false,
        fido2Enabled: false,
        mustChangePassword: false,
        mustSetupProfile: false,
        isDefaultAdmin: false,
        fido2Credentials: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        totpEnabled: false,
        isCompliant: true,
        requiresEnrollment: false,
        recoveryCodesRemaining: 5,
      };

      this.users = [adminUser, ...(this.users || []).filter((u) => u && u.id !== adminUser.id)];
      this.persistToEncryptedDisk();
      console.log(`[Pantryo DB] Initialized administrator account '${adminUser.name}'.`);
    }
  }

  updateUserProfile(userId, name, email) {
    const user = this.users.find((u) => u.id === userId);
    if (!user) throw new Error("User not found");
    if (name !== undefined && name.trim()) user.name = name.trim();
    if (email !== undefined && email.trim()) user.email = email.trim().toLowerCase();
    user.updatedAt = new Date().toISOString();
    this.persistToEncryptedDisk();
    return user;
  }

  async generateEncryptionKey() {
    return await generateSecureKey();
  }

  getActiveKey() {
    return getActiveServerKey();
  }

  setEncryptionKey(newKey) {
    if (!newKey || typeof newKey !== "string" || newKey.trim().length < 16) {
      throw new Error("Encryption key must be at least 16 characters (256-bit recommended)");
    }
    const cleanKey = newKey.trim();

    // 1. Rekey local-first SQLite database with SQLCipher (page-level re-encryption)
    try {
      sqlcipherService.rekey(cleanKey);
    } catch (rekeyErr) {
      console.warn("[Pantryo DB] SQLite rekey warning, re-initializing:", rekeyErr.message);
      try {
        sqlcipherService.init(cleanKey);
      } catch (initErr) {
        console.error("[Pantryo DB] SQLite re-init failed:", initErr.message);
      }
    }

    // 2. Set master active server key
    setActiveServerKey(cleanKey);

    // 3. Persist current snapshot to encrypted storage
    return this.persistToEncryptedDisk(cleanKey);
  }

  persistToEncryptedDisk(customKey = null) {
    try {
      if (!fs.existsSync(DATA_DIR)) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
      }

      this.dataVersion = Date.now();

      const snapshot = {
        schemaVersion: "1.0",
        app: "Pantryo",
        databaseEngine: "SQLite 3 with SQLCipher",
        installationId: sqlcipherService.installationId,
        updatedAt: new Date().toISOString(),
        household: this.household,
        users: this.users,
        locations: this.locations,
        categories: this.categories,
        items: this.items,
        plannedMeals: this.plannedMeals,
        customRecipes: this.customRecipes,
        groceryItems: this.groceryItems,
        savedLists: this.savedLists,
        lastBackupAt: this.lastBackupAt,
        lastRestoreAt: this.lastRestoreAt,
        fido2Policy: this.fido2Policy || { allUsersRequired: false, enforced: false },
        systemSettings: this.systemSettings || null,
        learnedProducts: Array.isArray(this.learnedProducts) ? this.learnedProducts : [],
      };

      let anySaved = false;

      // 1. Save to local-first SQLite SQLCipher tables
      try {
        if (sqlcipherService.isInitialized) {
          const sqlOk = sqlcipherService.saveSnapshot(snapshot);
          if (sqlOk) anySaved = true;
        }
      } catch (sqlErr) {
        console.warn("[Pantryo DB] SQLCipher snapshot write warning:", sqlErr.message);
      }

      // 2. Save encrypted AES-256-GCM file snapshot (HKDF-SHA512 for high-entropy server key: <1ms, non-blocking)
      try {
        const keyToUse = customKey || getActiveServerKey();
        const encrypted = encryptData(snapshot, keyToUse, { kdf: "hkdf-sha512" });
        fs.writeFileSync(ENCRYPTED_DB_FILE, JSON.stringify(encrypted), "utf8");
        anySaved = true;
      } catch (fileErr) {
        console.warn("[Pantryo DB] Encrypted disk write warning:", fileErr.message);
      }

      return anySaved;
    } catch (err) {
      console.error("[Pantryo DB] Error persisting encrypted database to disk:", err);
      return false;
    }
  }

  /**
   * Coalesces rapid mutations and persists to disk asynchronously right after
   * the current request cycle so API responses return immediately.
   */
  schedulePersistToEncryptedDisk(delayMs = 25) {
    if (this._persistTimer) {
      clearTimeout(this._persistTimer);
    }
    this._persistTimer = setTimeout(() => {
      this._persistTimer = null;
      this.persistToEncryptedDisk();
    }, delayMs);
    if (typeof this._persistTimer.unref === "function") {
      this._persistTimer.unref();
    }
  }

  /**
   * Retrieves operational system and network configuration settings
   */
  getSystemSettings(includeSensitiveKeys = false) {
    const rawKey = this.getActiveKey();
    const maskedKey = rawKey && rawKey.length >= 8
      ? `${rawKey.substring(0, 4)}••••••••••••••••${rawKey.substring(rawKey.length - 4)}`
      : "";

    const configuredMode = this.systemSettings?.hostingMode || (
      (this.systemSettings?.cloudflareTunnelToken || process.env.CLOUDFLARE_TUNNEL_TOKEN) ? "cloudflare" :
      (this.systemSettings?.appUrl && this.systemSettings.appUrl.includes(".ts.net")) ? "tailscale" :
      (process.env.PANTRYO_HOSTING_MODE === "tailscale_funnel" || process.env.PANTRYO_HOSTING_MODE === "tailscale") ? "tailscale" :
      (this.systemSettings?.appUrl && !this.systemSettings.appUrl.includes("localhost") && !this.systemSettings.appUrl.includes("127.0.0.1") && !this.systemSettings.appUrl.includes(".local")) ? "tailscale" : "local_lan"
    );

    const configuredCustomDomain = this.systemSettings?.customDomain || (
      this.systemSettings?.appUrl ? this.systemSettings.appUrl.replace(/^https?:\/\//i, '').replace(/:\d+$/, '').replace(/\/.*$/, '') : ""
    );

    return {
      kitchenName: this.household?.name || process.env.KITCHEN_NAME || "Your Kitchen",
      appUrl: this.systemSettings?.appUrl || process.env.APP_URL || "http://localhost:3000",
      geminiApiKey: includeSensitiveKeys
        ? (process.env.GEMINI_API_KEY || this.systemSettings?.geminiApiKey || "")
        : (process.env.GEMINI_API_KEY || this.systemSettings?.geminiApiKey ? "••••••••••••••••" : ""),
      hasGeminiKey: Boolean(process.env.GEMINI_API_KEY || this.systemSettings?.geminiApiKey),
      isGoogleManagedKey: Boolean(process.env.GEMINI_API_KEY),
      hostingMode: configuredMode,
      customDomain: configuredCustomDomain,
      reverseProxyType: this.systemSettings?.reverseProxyType || "caddy",
      cloudflareTunnelToken: includeSensitiveKeys
        ? (this.systemSettings?.cloudflareTunnelToken || process.env.CLOUDFLARE_TUNNEL_TOKEN || "")
        : (this.systemSettings?.cloudflareTunnelToken || process.env.CLOUDFLARE_TUNNEL_TOKEN ? "••••••••••••••••" : ""),
      hasTunnelToken: Boolean(this.systemSettings?.cloudflareTunnelToken || process.env.CLOUDFLARE_TUNNEL_TOKEN),
      expoPublicApiUrl: this.systemSettings?.expoPublicApiUrl || process.env.EXPO_PUBLIC_API_URL || "",
      localVisionUrl: this.systemSettings?.localVisionUrl || process.env.LOCAL_GEMMA_URL || "",
      localVisionModel: this.systemSettings?.localVisionModel || "paligemma",
      aiVisionProvider: this.systemSettings?.aiVisionProvider || (this.systemSettings?.localVisionUrl ? "local_gemma" : "gemini"),
      databaseUrl: this.systemSettings?.databaseUrl || process.env.DATABASE_URL || "",
      port: parseInt(this.systemSettings?.port || process.env.PORT || "3000", 10),
      dbEncryptionKey: includeSensitiveKeys ? rawKey : maskedKey,
      hasCustomKey: Boolean(rawKey && rawKey.length >= 16),
      nodeEnv: process.env.NODE_ENV || "production",
      updatedAt: this.systemSettings?.updatedAt || null,
    };
  }

  /**
   * Updates system and network configuration settings, persists to encrypted DB, and syncs .env
   */
  updateSystemSettings(updates = {}) {
    if (!this.systemSettings) {
      this.systemSettings = {};
    }

    const envSyncObj = {};

    if (updates.kitchenName !== undefined && updates.kitchenName.trim()) {
      const val = updates.kitchenName.trim();
      this.updateHouseholdName(val);
      this.systemSettings.kitchenName = val;
      process.env.KITCHEN_NAME = val;
      process.env.VITE_KITCHEN_NAME = val;
      envSyncObj.KITCHEN_NAME = val;
      envSyncObj.VITE_KITCHEN_NAME = val;
    }

    if (updates.appUrl !== undefined) {
      const val = updates.appUrl.trim();
      this.systemSettings.appUrl = val;
      process.env.APP_URL = val;
      envSyncObj.APP_URL = val;
    }

    if (updates.geminiApiKey !== undefined) {
      const val = updates.geminiApiKey.trim();
      // Never overwrite the active key with masked bullets (e.g. ••••••••)
      if (!val.includes("•")) {
        this.systemSettings.geminiApiKey = val;
        process.env.GEMINI_API_KEY = val;
        envSyncObj.GEMINI_API_KEY = val;
      }
    }

    if (updates.hostingMode !== undefined) {
      this.systemSettings.hostingMode = updates.hostingMode;
      envSyncObj.PANTRYO_HOSTING_MODE = updates.hostingMode;
    }

    if (updates.customDomain !== undefined) {
      const val = updates.customDomain.trim();
      this.systemSettings.customDomain = val;
      envSyncObj.PANTRYO_CUSTOM_DOMAIN = val;
    }

    if (updates.reverseProxyType !== undefined) {
      this.systemSettings.reverseProxyType = updates.reverseProxyType;
    }

    if (updates.cloudflareTunnelToken !== undefined) {
      const val = updates.cloudflareTunnelToken.trim();
      if (!val.includes("•")) {
        this.systemSettings.cloudflareTunnelToken = val;
        process.env.CLOUDFLARE_TUNNEL_TOKEN = val;
        envSyncObj.CLOUDFLARE_TUNNEL_TOKEN = val;
      }
    }

    if (updates.expoPublicApiUrl !== undefined) {
      const val = updates.expoPublicApiUrl.trim();
      this.systemSettings.expoPublicApiUrl = val;
      process.env.EXPO_PUBLIC_API_URL = val;
      envSyncObj.EXPO_PUBLIC_API_URL = val;
    }

    if (updates.localVisionUrl !== undefined) {
      const val = updates.localVisionUrl.trim();
      this.systemSettings.localVisionUrl = val;
      process.env.LOCAL_GEMMA_URL = val;
      envSyncObj.LOCAL_GEMMA_URL = val;
    }

    if (updates.localVisionModel !== undefined) {
      const val = updates.localVisionModel.trim();
      this.systemSettings.localVisionModel = val;
    }

    if (updates.aiVisionProvider !== undefined) {
      this.systemSettings.aiVisionProvider = updates.aiVisionProvider;
    }

    if (updates.databaseUrl !== undefined) {
      const val = updates.databaseUrl.trim();
      this.systemSettings.databaseUrl = val;
      process.env.DATABASE_URL = val;
      envSyncObj.DATABASE_URL = val;
    }

    if (updates.port !== undefined && Number(updates.port) > 0) {
      const p = parseInt(updates.port, 10);
      this.systemSettings.port = p;
      process.env.PORT = String(p);
      envSyncObj.PORT = String(p);
    }

    if (updates.dbEncryptionKey !== undefined && updates.dbEncryptionKey.trim().length >= 16) {
      const newKey = updates.dbEncryptionKey.trim();
      if (!newKey.includes("•") && newKey !== this.getActiveKey()) {
        this.setEncryptionKey(newKey);
        envSyncObj.DB_ENCRYPTION_KEY = newKey;
      }
    }

    this.systemSettings.updatedAt = new Date().toISOString();
    this.persistToEncryptedDisk();

    // Sync changes to .env file on disk
    syncEnvFile(envSyncObj);

    return this.getSystemSettings();
  }

  /**
   * Generates a complete database backup package
   * Can be unencrypted JSON or AES-256-GCM encrypted with a custom passphrase
   */
  exportBackup(passphrase = null) {
    const rawData = {
      schemaVersion: "1.0",
      app: "Pantryo",
      exportedAt: new Date().toISOString(),
      household: this.household,
      users: this.users.map((u) => {
        const cleanCredentials = (u.fido2Credentials || []).map((c) => ({
          ...c,
          id: typeof c.id === "string" ? c.id.trim() : c.id,
          publicKey: normalizePublicKeyString(c.publicKey),
          counter: typeof c.counter === "number" ? c.counter : 0,
          deviceType: c.deviceType || "security-key",
          transports: Array.isArray(c.transports) ? c.transports : ["internal", "usb", "nfc"],
          friendlyName: c.friendlyName || "FIDO2 Security Key",
          createdAt: c.createdAt || new Date().toISOString(),
        }));
        return {
          ...u,
          fido2Credentials: cleanCredentials,
          fido2Enabled: cleanCredentials.length > 0 ? true : Boolean(u.fido2Enabled),
          fido2Enforced: Boolean(u.fido2Enforced),
        };
      }),
      locations: this.locations,
      categories: this.categories,
      items: this.items,
      plannedMeals: this.plannedMeals,
      customRecipes: this.customRecipes,
      groceryItems: this.groceryItems,
      savedLists: this.savedLists,
      fido2Policy: this.fido2Policy || { allUsersRequired: false, enforced: false },
      systemSettings: this.systemSettings || null,
      learnedProducts: Array.isArray(this.learnedProducts) ? this.learnedProducts : [],
    };

    const checksum = computeChecksum512(rawData);
    const recordCounts = {
      items: this.items.length,
      plannedMeals: this.plannedMeals.length,
      customRecipes: this.customRecipes.length,
      groceryItems: this.groceryItems.length,
      savedLists: this.savedLists.length,
      users: this.users.length,
    };

    this.lastBackupAt = new Date().toISOString();
    this.persistToEncryptedDisk();

    if (passphrase && passphrase.trim().length > 0) {
      const encrypted = encryptData(rawData, passphrase.trim());
      return {
        metadata: {
          app: "Pantryo",
          schemaVersion: "1.0",
          exportedAt: rawData.exportedAt,
          isEncrypted: true,
          algorithm: "AES-256-GCM",
          kdf: encrypted.kdf || "scrypt",
          checksumAlgorithm: "sha512",
          checksum,
          recordCounts,
        },
        payload: encrypted,
      };
    }

    return {
      metadata: {
        app: "Pantryo",
        schemaVersion: "1.0",
        exportedAt: rawData.exportedAt,
        isEncrypted: false,
        checksumAlgorithm: "sha512",
        checksum,
        recordCounts,
      },
      payload: rawData,
    };
  }

  /**
   * Previews or executes a backup restore
   */
  restoreBackup(backupPackage, passphrase = null, mode = "replace") {
    if (!backupPackage || typeof backupPackage !== "object") {
      throw new Error("Invalid backup format: root must be an object");
    }

    let restoredData;

    if (backupPackage.metadata?.isEncrypted) {
      if (!passphrase || passphrase.trim().length === 0) {
        throw new Error("This backup is encrypted. An admin passphrase is required to decrypt it.");
      }
      try {
        restoredData = decryptData(backupPackage.payload, passphrase.trim());
      } catch (err) {
        throw new Error("Failed to decrypt backup. Incorrect passphrase or corrupted payload.");
      }
    } else if (backupPackage.payload) {
      restoredData = backupPackage.payload;
    } else {
      restoredData = backupPackage;
    }

    if (!restoredData || typeof restoredData !== "object") {
      throw new Error("Corrupted backup data: unable to parse inner records");
    }

    // Optional Checksum Validation (supports SHA-512 and legacy SHA-256 backups)
    if (backupPackage.metadata?.checksum) {
      const expected = String(backupPackage.metadata.checksum);
      const useSha512 =
        backupPackage.metadata?.checksumAlgorithm === "sha512" || expected.length === 128;
      const computed = useSha512 ? computeChecksum512(restoredData) : computeChecksum(restoredData);
      if (computed !== expected) {
        console.warn("[Pantryo DB] Checksum mismatch during restore (continuing if data valid)");
      }
    }

    // Helper to sanitize and normalize restored user records
    const sanitizeUser = (u) => {
      const cleanCredentials = (u.fido2Credentials || []).map((c) => ({
        ...c,
        id: typeof c.id === "string" ? c.id.trim() : c.id,
        publicKey: normalizePublicKeyString(c.publicKey),
        counter: typeof c.counter === "number" ? c.counter : 0,
        deviceType: c.deviceType || "security-key",
        transports: Array.isArray(c.transports) ? c.transports : ["internal", "usb", "nfc"],
        friendlyName: c.friendlyName || "FIDO2 Security Key",
        createdAt: c.createdAt || new Date().toISOString(),
      }));

      const hasCreds = cleanCredentials.length > 0;
      return {
        ...u,
        fido2Enabled: hasCreds ? true : Boolean(u.fido2Enabled),
        fido2Enforced: Boolean(u.fido2Enforced),
        fido2Credentials: cleanCredentials,
        recoveryCodes: Array.isArray(u.recoveryCodes) ? u.recoveryCodes : [],
      };
    };

    // Apply restore
    if (mode === "replace") {
      if (Array.isArray(restoredData.items)) this.items = restoredData.items;
      if (Array.isArray(restoredData.plannedMeals)) this.plannedMeals = restoredData.plannedMeals;
      if (Array.isArray(restoredData.customRecipes)) this.customRecipes = restoredData.customRecipes;
      if (Array.isArray(restoredData.groceryItems)) this.groceryItems = restoredData.groceryItems;
      if (Array.isArray(restoredData.savedLists)) this.savedLists = restoredData.savedLists;
      if (Array.isArray(restoredData.locations)) this.locations = restoredData.locations;
      if (Array.isArray(restoredData.categories)) this.categories = restoredData.categories;
      if (Array.isArray(restoredData.users)) {
        this.users = restoredData.users.map(sanitizeUser);
      }
      if (restoredData.household) this.household = restoredData.household;
      if (restoredData.fido2Policy) {
        this.fido2Policy = {
          allUsersRequired: Boolean(restoredData.fido2Policy.allUsersRequired),
          enforced: Boolean(restoredData.fido2Policy.enforced),
          updatedAt: restoredData.fido2Policy.updatedAt || new Date().toISOString(),
        };
      }
      if (restoredData.systemSettings) this.systemSettings = restoredData.systemSettings;
      if (Array.isArray(restoredData.learnedProducts)) this.learnedProducts = restoredData.learnedProducts;
    } else {
      // Merge mode
      if (Array.isArray(restoredData.items)) {
        const map = new Map(this.items.map((i) => [i.id, i]));
        restoredData.items.forEach((i) => map.set(i.id, i));
        this.items = Array.from(map.values());
      }
      if (Array.isArray(restoredData.plannedMeals)) {
        const map = new Map(this.plannedMeals.map((m) => [m.id, m]));
        restoredData.plannedMeals.forEach((m) => map.set(m.id, m));
        this.plannedMeals = Array.from(map.values());
      }
      if (Array.isArray(restoredData.customRecipes)) {
        const map = new Map(this.customRecipes.map((r) => [r.id, r]));
        restoredData.customRecipes.forEach((r) => map.set(r.id, r));
        this.customRecipes = Array.from(map.values());
      }
      if (Array.isArray(restoredData.savedLists)) {
        const map = new Map(this.savedLists.map((l) => [l.id, l]));
        restoredData.savedLists.forEach((l) => map.set(l.id, l));
        this.savedLists = Array.from(map.values());
      }
      if (Array.isArray(restoredData.locations)) {
        const locMap = new Map(this.locations.map((loc) => [loc.id, loc]));
        restoredData.locations.forEach((loc) => locMap.set(loc.id, loc));
        this.locations = Array.from(locMap.values());
      }
      if (Array.isArray(restoredData.categories)) {
        const catMap = new Map(this.categories.map((cat) => [cat.id, cat]));
        restoredData.categories.forEach((cat) => catMap.set(cat.id, cat));
        this.categories = Array.from(catMap.values());
      }
      if (Array.isArray(restoredData.users)) {
        const userMap = new Map(this.users.map((u) => [u.id, u]));
        restoredData.users.forEach((u) => {
          const sanitized = sanitizeUser(u);
          const existing = userMap.get(sanitized.id);
          if (existing) {
            const credMap = new Map((existing.fido2Credentials || []).map((c) => [c.id, c]));
            (sanitized.fido2Credentials || []).forEach((c) => credMap.set(c.id, c));
            const mergedCreds = Array.from(credMap.values());
            userMap.set(sanitized.id, {
              ...existing,
              ...sanitized,
              fido2Credentials: mergedCreds,
              fido2Enabled: mergedCreds.length > 0,
            });
          } else {
            userMap.set(sanitized.id, sanitized);
          }
        });
        this.users = Array.from(userMap.values());
      }
      if (restoredData.fido2Policy) {
        this.fido2Policy = {
          allUsersRequired: Boolean(restoredData.fido2Policy.allUsersRequired),
          enforced: Boolean(restoredData.fido2Policy.enforced),
          updatedAt: restoredData.fido2Policy.updatedAt || new Date().toISOString(),
        };
      }
    }

    this.lastRestoreAt = new Date().toISOString();
    this.persistToEncryptedDisk();

    return {
      success: true,
      mode,
      restoredAt: this.lastRestoreAt,
      recordCounts: {
        items: this.items.length,
        plannedMeals: this.plannedMeals.length,
        customRecipes: this.customRecipes.length,
        groceryItems: this.groceryItems.length,
        savedLists: this.savedLists.length,
        users: this.users.length,
      },
    };
  }

  /**
   * Resets database to factory seed data
   */
  factoryReset() {
    this.items = [...DEFAULT_ITEMS];
    this.plannedMeals = [...DEFAULT_PLANNED_MEALS];
    this.customRecipes = [...DEFAULT_RECIPES];
    this.users = [...DEFAULT_USERS];
    this.groceryItems = [];
    this.savedLists = [];
    this.lastBackupAt = null;
    this.lastRestoreAt = new Date().toISOString();
    this.persistToEncryptedDisk();

    return {
      success: true,
      itemsCount: this.items.length,
      resetAt: this.lastRestoreAt,
    };
  }

  /**
   * Wipes all inventory and meals
   */
  wipeAll() {
    this.items = [];
    this.plannedMeals = [];
    this.groceryItems = [];
    this.savedLists = [];
    this.persistToEncryptedDisk();
    return { success: true, itemsCount: 0 };
  }

  /**
   * User Authentication
   */
  authenticateUser(emailOrName, password) {
    const search = (emailOrName || "").trim().toLowerCase();
    const cleanPassword = (password || "").trim();
    if (!search || !cleanPassword) {
      return { success: false, error: "Username and password are required" };
    }

    const envAdminUser = (process.env.PANTRYO_ADMIN_USERNAME || "admin").trim().toLowerCase();
    const envAdminName = (process.env.PANTRYO_ADMIN_NAME || "admin").trim().toLowerCase();

    const isAdminAlias =
      search === "admin" ||
      search === "administrator" ||
      search === "root" ||
      search === envAdminUser ||
      search === envAdminName;

    let user = this.users.find(
      (u) =>
        u.email?.toLowerCase() === search ||
        u.name?.toLowerCase() === search ||
        u.id?.toLowerCase() === search ||
        (isAdminAlias && u.role === "ADMIN")
    );

    if (!user && isAdminAlias) {
      user = this.users.find((u) => u.role === "ADMIN");
    }

    if (!user) {
      return { success: false, error: "User not found" };
    }

    let isValid = false;

    // Check stored password hash
    if (user.passwordHash) {
      isValid = verifyPassword(cleanPassword, user.passwordHash);
    }

    // Check environment password for ADMIN role if configured
    const envAdminPass = (process.env.PANTRYO_ADMIN_PASSWORD || process.env.ADMIN_PASSWORD || "").trim();
    if (!isValid && user.role === "ADMIN" && envAdminPass) {
      const inputHash = crypto.createHash("sha256").update(cleanPassword).digest();
      const envHash = crypto.createHash("sha256").update(envAdminPass).digest();
      if (crypto.timingSafeEqual(inputHash, envHash)) {
        isValid = true;
        user.passwordHash = hashPassword(cleanPassword);
        this.persistToEncryptedDisk();
      }
    }

    if (!isValid) {
      return { success: false, error: "Invalid password" };
    }

    // Proactive cryptographic upgrade: If the stored hash is using legacy PBKDF2,
    // seamlessly re-hash using modern memory-hard scrypt (NIST SP 800-63B recommendation)
    if (user.passwordHash && !user.passwordHash.startsWith("scrypt:")) {
      try {
        user.passwordHash = hashPassword(cleanPassword);
        this.persistToEncryptedDisk();
      } catch (upgradeErr) {
        console.warn("Failed to upgrade legacy password hash:", upgradeErr);
      }
    }

    const { passwordHash, recoveryCodes, totpSecret, ...rawSafeUser } = user;
    const safeUser = {
      ...rawSafeUser,
      fido2Enabled: Boolean(user.fido2Enabled && user.fido2Credentials?.length > 0),
      fido2Enforced: Boolean(user.fido2Enforced),
      totpEnabled: Boolean(user.totpEnabled && user.totpSecret),
      mustChangePassword: Boolean(user.mustChangePassword),
      mustSetupProfile: Boolean(user.mustSetupProfile),
      isDefaultAdmin: Boolean(user.isDefaultAdmin),
      fido2Credentials: (user.fido2Credentials || []).map((c) => ({
        id: c.id,
        friendlyName: c.friendlyName,
        counter: c.counter,
        deviceType: c.deviceType,
        createdAt: c.createdAt,
      })),
      recoveryCodesRemaining: (user.recoveryCodes || []).length,
    };
    return { success: true, user: safeUser };
  }

  setTotpSecret(userId, secret) {
    const user = this.users.find((u) => u.id === userId);
    if (!user) throw new Error("User not found");
    user.totpSecret = secret;
    user.totpEnabled = true;
    this.persistToEncryptedDisk();
    return true;
  }

  disableTotp(userId) {
    const user = this.users.find((u) => u.id === userId);
    if (!user) throw new Error("User not found");
    user.totpSecret = null;
    user.totpEnabled = false;
    this.persistToEncryptedDisk();
    return true;
  }

  createUser(name, email, role = "MEMBER", password = "password123", avatarUrl = null) {
    const newUser = {
      id: `usr_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
      name: name.trim(),
      email: email.trim().toLowerCase(),
      role: role.toUpperCase() === "ADMIN" ? "ADMIN" : "MEMBER",
      passwordHash: hashPassword(password),
      avatarUrl:
        avatarUrl ||
        "/avatars/chef-cat.svg",
      createdAt: new Date().toISOString(),
      fido2Enforced: false,
      fido2Enabled: false,
      mustChangePassword: true,
      mustSetupProfile: false,
      isDefaultAdmin: false,
      fido2Credentials: [],
      recoveryCodes: [],
    };

    this.users.push(newUser);
    this.persistToEncryptedDisk();

    const { passwordHash: _, ...safeUser } = newUser;
    return safeUser;
  }

  completeAdminSetup(userId, newUsername, newName, newPassword, avatarUrl = null) {
    const user = this.users.find((u) => u.id === userId);
    if (!user) throw new Error("User not found");
    if (newUsername) user.email = newUsername.trim().toLowerCase();
    if (newName) user.name = newName.trim();
    if (newPassword) user.passwordHash = hashPassword(newPassword);
    if (avatarUrl) user.avatarUrl = avatarUrl;
    user.mustChangePassword = false;
    user.mustSetupProfile = false;
    user.isDefaultAdmin = false;
    this.persistToEncryptedDisk();

    if (newPassword && user.role === "ADMIN") {
      process.env.PANTRYO_ADMIN_PASSWORD = newPassword;
      syncEnvFile({
        PANTRYO_ADMIN_PASSWORD: newPassword,
        PANTRYO_ADMIN_USERNAME: user.email,
        PANTRYO_ADMIN_NAME: user.name,
      });
    }

    const { passwordHash: _, recoveryCodes: __, ...safeUser } = user;
    return safeUser;
  }

  completeUserPasswordChange(userId, newPassword) {
    const user = this.users.find((u) => u.id === userId);
    if (!user) throw new Error("User not found");
    user.passwordHash = hashPassword(newPassword);
    user.mustChangePassword = false;
    this.persistToEncryptedDisk();

    if (newPassword && user.role === "ADMIN") {
      process.env.PANTRYO_ADMIN_PASSWORD = newPassword;
      syncEnvFile({ PANTRYO_ADMIN_PASSWORD: newPassword });
    }

    const { passwordHash: _, recoveryCodes: __, ...safeUser } = user;
    return safeUser;
  }

  updateUserRole(userId, newRole) {
    const user = this.users.find((u) => u.id === userId);
    if (!user) throw new Error("User not found");
    user.role = newRole.toUpperCase() === "ADMIN" ? "ADMIN" : "MEMBER";
    this.persistToEncryptedDisk();
    const { passwordHash: _, ...safeUser } = user;
    return safeUser;
  }

  updateUserAvatar(userId, newAvatarUrl) {
    const user = this.users.find((u) => u.id === userId);
    if (!user) throw new Error("User not found");
    user.avatarUrl = newAvatarUrl;
    this.persistToEncryptedDisk();
    const { passwordHash: _, ...safeUser } = user;
    return safeUser;
  }

  setUserPassword(userId, newPassword) {
    const user = this.users.find(
      (u) =>
        u.id === userId ||
        (userId === "usr_admin" && u.role === "ADMIN") ||
        (userId === "admin" && u.role === "ADMIN")
    );
    if (!user) throw new Error("User not found");
    user.passwordHash = hashPassword(newPassword);
    this.persistToEncryptedDisk();

    // If admin user, also update process.env and sync .env so restarts never revert the password
    if (user.role === "ADMIN") {
      process.env.PANTRYO_ADMIN_PASSWORD = newPassword;
      syncEnvFile({ PANTRYO_ADMIN_PASSWORD: newPassword });
    }
    return true;
  }

  updateHouseholdName(newName) {
    if (!newName || !newName.trim()) {
      throw new Error("Kitchen name cannot be empty");
    }
    const cleanName = newName.trim();
    this.household.name = cleanName;
    this.persistToEncryptedDisk();
    // Sync KITCHEN_NAME to .env file for persistence across installs/restarts
    syncEnvFile({ KITCHEN_NAME: cleanName });
    return { success: true, household: this.household };
  }

  deleteUser(userId) {
    const userIndex = this.users.findIndex((u) => u.id === userId);
    if (userIndex === -1) {
      throw new Error("User not found");
    }
    const userToDelete = this.users[userIndex];

    if (this.users.length <= 1) {
      throw new Error("Cannot delete the only remaining user in the household");
    }

    if (userToDelete.role === "ADMIN") {
      const adminCount = this.users.filter((u) => u.role === "ADMIN").length;
      if (adminCount <= 1) {
        throw new Error("Cannot delete the only administrator. Promote another member to Admin first.");
      }
    }

    this.users.splice(userIndex, 1);
    this.persistToEncryptedDisk();
    return { success: true, message: `User "${userToDelete.name}" deleted successfully` };
  }

  getHealthStats() {
    let fileSizeKb = 0;
    try {
      if (fs.existsSync(ENCRYPTED_DB_FILE)) {
        const stat = fs.statSync(ENCRYPTED_DB_FILE);
        fileSizeKb = Math.round(stat.size / 1024);
      }
    } catch {
      fileSizeKb = 0;
    }

    const sqliteStats = sqlcipherService.getStats();

    return {
      status: "HEALTHY",
      databaseEngine: "SQLite 3 with SQLCipher",
      sqlite: sqliteStats,
      encryption: {
        algorithm: "SQLCipher (AES-256-CBC, PBKDF2/HMAC-SHA512) & AES-256-GCM",
        cipher: "SQLCipher",
        atRest: true,
        authenticated: true,
        pageLevelEncrypted: true,
        keyDerivation: "PBKDF2-HMAC-SHA512 (SQLCipher page KDF) + scrypt/PBKDF2",
        storageLocation: "server/data/pantryo_sqlcipher.db",
        fileSizeKb: sqliteStats.fileSizeKb || fileSizeKb,
        hasCustomKey: Boolean(customActiveKey || fs.existsSync(MASTER_KEY_FILE) || process.env.DB_ENCRYPTION_KEY),
        installationId: sqliteStats.installationId,
      },
      twoFactor: {
        standard: "FIDO2 / WebAuthn Level 3",
        passkeysSupported: true,
        hardwareKeysSupported: true,
        recoveryCodesSupported: true,
        activeEnrolledUsers: this.users.filter((u) => u.fido2Enabled).length,
      },
      counts: {
        items: this.items.length,
        plannedMeals: this.plannedMeals.length,
        customRecipes: this.customRecipes.length,
        groceryItems: this.groceryItems.length,
        savedLists: this.savedLists.length,
        users: this.users.length,
        locations: this.locations.length,
        categories: this.categories.length,
      },
      household: this.household,
      lastBackupAt: this.lastBackupAt,
      lastRestoreAt: this.lastRestoreAt,
      serverTime: new Date().toISOString(),
    };
  }

  getDataVersion() {
    return this.dataVersion || Date.now();
  }

  recordDataMutation() {
    this.dataVersion = Date.now();
    return this.dataVersion;
  }
}

export const dbStore = new EncryptedDatabaseStore();
export const getDataVersion = () => dbStore.getDataVersion();
export const recordDataMutation = () => dbStore.recordDataMutation();
