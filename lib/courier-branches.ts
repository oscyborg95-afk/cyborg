// Trans Express branch directory: which branch holds a parcel (the courier's
// tracking API reports it as `branch_name`) and how to call that branch.
// Source: the courier's published branch network list (84 entries, Nov 2026).

export interface CourierBranch {
  name: string;
  phones: string[];
  email: string;
  /** Position in the directory; spreads branch colours around the hue wheel. */
  index: number;
}

// [name, phones, email]. Phones are as published; formatPhone tidies them.
const DIRECTORY: Array<[string, string, string]> = [
  ["Kandy", "076 095 4721", "kandy@transexpress.com.lk"],
  ["Kegalle", "076 095 4722", "kegalle@transexpress.com.lk"],
  ["Matale", "076 095 4730", "matale@transexpress.com.lk"],
  ["Dambulla", "076 095 4708", "dambulla@transexpress.com.lk"],
  ["Polonnaruwa", "076 095 4742", "polonnaruwa@transexpress.com.lk"],
  ["Hingurakgoda", "077 188 6416", "hingurakgoda@transexpress.com.lk"],
  ["Karawanella", "076 095 4785", "karawanella@transexpress.com.lk"],
  ["Homagama", "076 095 4716 / 076 296 5303", "homagama@transexpress.com.lk"],
  ["Kaduwela", "076 095 4719", "kaduwela@transexpress.com.lk"],
  ["Thalawathugoda", "076 820 3062 / 076 683 7763", "thalawathugoda@transexpress.com.lk"],
  ["Rajagiriya", "076 095 4868", "rajagiriya@transexpress.com.lk"],
  ["Avisawella", "076 095 4703 / 076 820 1933", "avissawella@transexpress.com.lk"],
  ["Gampola", "076 181 9748 / 076 095 4713", "gampola@transexpress.com.lk"],
  ["Digana", "076 317 4590", "digana@transexpress.com.lk"],
  ["Pilimathalawa", "076 181 4235 / 076 639 3365", "pilimatalawa@transexpress.com.lk"],
  ["Hatton", "076 095 4715", "hatton@transexpress.com.lk"],
  ["Horana", "760954717", "horana@transexpress.com.lk"],
  ["Padukka", "074 346 5355", "padukka@transexpress.com.lk"],
  ["Mathugama", "741005776", "mathugama@transexpress.com.lk"],
  ["Colombo Metro", "076 095 4947 / 074 173 3736", "colombometro@transexpress.com.lk"],
  ["Maradana", "760954794", "maradana@transexpress.com.lk"],
  ["Bandarawela", "076 095 4706", "bandarawela@transexpress.com.lk"],
  ["Nuwara Eliya", "076 095 4740", "nuwaraeliya@transexpress.com.lk"],
  ["Welimada", "076 496 9443", "welimada@transexpress.com.lk"],
  ["Rikillagaskada", "076 366 0744", "rikillagasskada@transexpress.com.lk"],
  ["Ratnapura", "076 095 4735", "ratnapura@transexpress.com.lk"],
  ["Balangoda", "076 095 4705", "balangoda@transexpress.com.lk"],
  ["Negombo", "760954739", "negombo@transexpress.com.lk"],
  ["Wennappuwa", "760954745", "wennappuwa@transexpress.com.lk"],
  ["Ja-Ela", "761193533", "ja-ela@transexpress.com.lk"],
  ["Galle", "760954711", "galle@transexpress.com.lk"],
  ["Matara", "760954731", "matara@transexpress.com.lk"],
  ["Hambanthota", "760954714", "hambantota@transexpress.com.lk"],
  ["Tissamaharama", "760954737", "tissamaharama@transexpress.com.lk"],
  ["Beliatta", "743227779", "beliatta@transexpress.com.lk"],
  ["Baddegama", "772778479", "baddagama@transexpress.com.lk"],
  ["Imaduwa", "764477326", "imaduwa@transexpress.com.lk"],
  ["Akuressa", "743321011", "akuressa@transexpress.com.lk"],
  ["Morawaka", "760954734", "morawaka@transexpress.com.lk"],
  ["Embilipitiya", "760954709", "embilipiya@transexpress.com.lk"],
  ["Monaragala", "760954733", "monaragala@transexpress.com.lk"],
  ["Badulla", "760954704", "badulla@transexpress.com.lk"],
  ["Ampara", "760954701", "ampara@transexpress.com.lk"],
  ["Mahiyanganaya", "760954727", "mahiayanganaya@transexpress.com.lk"],
  ["Wellawaya", "770263396", "wellawaya@transexpress.com.lk"],
  ["Kahawatta", "0760954786", "kahawatte@transexpress.com.lk"],
  ["Batticaloa", "076 095 4707", "batticaloa@transexpress.com.lk"],
  ["Kalmunai", "074 284 8929", "kalmunai@transexpress.com.lk"],
  ["Thirukkovil", "074 144 3944", "thirukkovil@transexpress.com.lk"],
  ["Jaffna", "076 095 4718", "jaffna@transexpress.com.lk"],
  ["Kilinochchi", "076 095 4723", "kilinochchi@transexpress.com.lk"],
  ["Mannar", "076 095 4719", "mannar@transexpress.com.lk"],
  ["Trincomalee", "076 095 4738", "trincomalee@transexpress.com.lk"],
  ["Vavuniya", "076 095 4744", "vavuniya@transexpress.com.lk"],
  ["Mullaitivu", "074 018 0255", "mullaitivu@transexpress.com.lk"],
  ["Kodikkamam", "074 363 0660", ""],
  ["Padaviya", "074 110 5535", "padaviya@transexpress.com.lk"],
  ["Kalutara", "760954720", "kalutara@transexpress.com.lk"],
  ["Panadura", "076 095 4741", "panadura@transexpress.com.lk"],
  ["Ambalangoda", "760954700", "ambalangoda@transexpress.com.lk"],
  ["Piliyandala", "760954804", "piliyandala@transexpress.com.lk"],
  ["Rathmalana", "774148815", "rathmalana@transexpress.com.lk"],
  ["Uragasmanhandiya", "773510660", ""],
  ["Kurunegala", "760954726", "kurunegala@transexpress.com.lk"],
  ["Wariyapola", "766724269", "wariyapola@transexpress.com.lk"],
  ["Melsiripura", "768775488", "melsiripura@transexpress.com.lk"],
  ["Maho", "760954728", "maho@transexpress.com.lk"],
  ["Kuliyapitiya", "760954725", "kuliyapitiya@transexpress.com.lk"],
  ["Mirigama", "760954732", "mirigama@transexpress.com.lk"],
  ["Chilaw", "760954710", "chilaw@transexpress.com.lk"],
  ["Gampaha", "760954712", "gampaha@transexpress.com.lk"],
  ["Kadawatha", "0760954724", "kadawatha@transexpress.com.lk"],
  ["Wattala", "741005782", "wattala@transexpress.com.lk"],
  ["Minuwangoda", "775355223", "minuwangoda@transexpress.com.lk"],
  ["Nittambuwa", "771455383", "nittambuwa@transexpress.com.lk"],
  ["Thambuttegama", "760954736", "thambuttegama@transexpress.com.lk"],
  ["Anuradhapura", "760954702", "anuradhapurasouth@transexpress.com.lk"],
  ["Puttalam", "760954743", "puttalam@transexpress.com.lk"],
  ["Kahatagasdigiliya", "773419400", "kahatagasdigiliya@transexpress.com.lk"],
  ["Anamaduwa", "765783841", "anamaduwa@transexpress.com.lk"],
  ["Kurunegala Warehouse", "760954726", ""],
  ["Colombo Warehouse", "760954757", ""],
  ["Ambalangoda Warehouse", "0774980220", ""],
  ["Angunukolapelessa", "077 018 0440", ""],
];

// The tracking API and the published list don't always spell a branch the
// same way. Keys and values are normalised (see branchKey).
const ALIASES: Record<string, string> = {
  kurunagala: "kurunegala",
  kurunagalawerehouse: "kurunegalawarehouse",
  kurunegalawerehouse: "kurunegalawarehouse",
  colombowerehouse: "colombowarehouse",
  ambalangodawerehouse: "ambalangodawarehouse",
  waththala: "wattala",
  hambantota: "hambanthota",
  avissawella: "avisawella",
  awissavella: "avisawella",
  ruwanwella: "karawanella",
  karawanalla: "karawanella",
  ratmalana: "rathmalana",
  matugama: "mathugama",
  pilimatalawa: "pilimathalawa",
  thambuthegama: "thambuttegama",
  thambuththegama: "thambuttegama",
  tambuttegama: "thambuttegama",
  embilipiya: "embilipitiya",
  moneragala: "monaragala",
  agunukolapelessa: "angunukolapelessa",
  uragasmanhadiya: "uragasmanhandiya",
  kodikamam: "kodikkamam",
  rikillagasskada: "rikillagaskada",
  baddagama: "baddegama",
  mahiayanganaya: "mahiyanganaya",
  kahawatte: "kahawatta",
};

function branchKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

const BY_KEY = new Map<string, CourierBranch>(
  DIRECTORY.map(([name, phones, email], index) => [
    branchKey(name),
    { name, phones: phones.split("/").map(formatPhone).filter(Boolean), email, index },
  ])
);

/** "760954717" / "0760954717" / "076 095 4717" → "076 095 4717". */
export function formatPhone(raw: string): string {
  let digits = raw.replace(/\D/g, "");
  if (digits.startsWith("94") && digits.length === 11) digits = `0${digits.slice(2)}`;
  if (digits.length === 9) digits = `0${digits}`;
  if (digits.length !== 10) return raw.trim();
  return `${digits.slice(0, 3)} ${digits.slice(3, 6)} ${digits.slice(6)}`;
}

/** tel: link for a formatted local number, in international form. */
export function phoneHref(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  return `tel:+94${digits.startsWith("0") ? digits.slice(1) : digits}`;
}

/** Look up a branch by whatever spelling the courier used. */
export function findCourierBranch(name: string | null | undefined): CourierBranch | null {
  if (!name) return null;
  const key = branchKey(name);
  if (!key) return null;
  return BY_KEY.get(key) ?? BY_KEY.get(ALIASES[key] ?? "") ?? null;
}

/** Display name: the directory's spelling when known, else the courier's text tidied. */
export function branchDisplayName(name: string): string {
  const known = findCourierBranch(name);
  if (known) return known.name;
  const trimmed = name.trim();
  // The API sometimes shouts ("MATARA"); title-case anything all-caps.
  return trimmed === trimmed.toUpperCase()
    ? trimmed.toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase())
    : trimmed;
}

/**
 * A stable hue per branch so the same branch always wears the same colour.
 * Directory branches step around the wheel by the golden angle, which keeps
 * neighbours in the list far apart; unknown names fall back to a hash.
 */
export function branchHue(name: string): number {
  const known = findCourierBranch(name);
  if (known) return Math.round((known.index * 137.508) % 360);
  const key = branchKey(name);
  let hash = 7;
  for (const ch of key) hash = (hash * 31 + ch.charCodeAt(0)) % 3600;
  return hash % 360;
}
