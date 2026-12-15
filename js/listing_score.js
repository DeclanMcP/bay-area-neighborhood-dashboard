// Listing-level scoring: a specific home is more than its tract.
//
// Two layers, blended 50/50 (Declan's call, 2026-11-08):
//   Area (50%): the score of the listing's OWN tract under the active
//     ranking profile - the neighbourhood engine acting as a prior.
//     A listing whose tract is outside the profile's gates, or whose
//     address could not be tract-matched, has no area score: the home
//     score is then the listing layer alone, and the row is badged.
//   Listing (50%): what can be measured about this specific home -
//     value for money vs the tract's Zillow typical value, fit to the
//     profile (type, beds, size, lot), the assigned schools'
//     GreatSchools ratings, and natural disaster risk (parcel First
//     Street Flood/Fire Factor where known, plus the tract hazard
//     composite below). Inside the layer the weights are value 20 /
//     fit 30 / schools 20 / hazard 30; a component that cannot be
//     measured (land has no ZHVI comparison, a house with no
//     assigned-school data) drops out and the rest re-spread, the same
//     rule the tract engine uses. Freshness is shown but not scored
//     (Declan, 2026-12-15): a stale listing can mean negotiating
//     leverage, and a price cut is already captured by the lower
//     price in the value component, so rewarding either double-counts
//     cheapness and favours fixer-uppers.
//     One hard limit (Declan, 2026-12-15, superseding 2026-11-29):
//     no assigned GreatSchools rating (elementary, middle or high)
//     may be below 5/10. A house with a known rating below 5 is
//     excluded from the ranking, however good its score. A house
//     whose assigned ratings have not been checked yet is unverified,
//     not passed: it can rank provisionally, but it has not cleared
//     the limit until all three ratings are on file and at least 5.
//     Everything else still only lowers the score.
//
// What is deliberately NOT scored: interior condition, photos, HOA,
// taxes, exact school attendance boundaries. The data does not carry
// them, so the score does not pretend to.

export function zpidOf(pick) {
  return pick.url?.match(/(\d+)_zpid/)?.[1] ?? null;
}

export function parseLotAcres(lot) {
  if (!lot) return null;
  const m = String(lot).replace(/,/g, "").match(/([\d.]+)\s*-?\s*acres?/i);
  if (m) return parseFloat(m[1]);
  const s = String(lot).replace(/,/g, "").match(/([\d.]+)\s*sqft/i);
  if (s) return parseFloat(s[1]) / 43560;
  return null;
}

export function parsePriceCut(note) {
  if (!note) return 0;
  const m = String(note).match(/cut (?:from )?\$([\d,]+)/i);
  return m ? parseInt(m[1].replace(/,/g, ""), 10) : 0;
}

// Piecewise-linear value score from price / tract typical value.
// Softened 2026-12-15: the old anchors gave a perfect 100 to anything
// priced under 80% of tract typical value, which mostly selects for
// condition, permit and lot defects the data cannot see.
const VALUE_ANCHORS = [
  [0.75, 90], [0.85, 80], [0.95, 68], [1.05, 52], [1.15, 36], [1.30, 15], [1.45, 0],
];
function valueScore(pick, tractProps) {
  if (pick.type === "Land") return null; // no ZHVI comparison for a lot
  const typical = tractProps?.home_value;
  if (typeof typical !== "number" || typical <= 0 || typeof pick.price !== "number") return null;
  const ratio = pick.price / typical;
  if (ratio <= VALUE_ANCHORS[0][0]) return VALUE_ANCHORS[0][1];
  for (let i = 1; i < VALUE_ANCHORS.length; i++) {
    const [x1, y1] = VALUE_ANCHORS[i];
    const [x0, y0] = VALUE_ANCHORS[i - 1];
    if (ratio <= x1) return y0 + ((ratio - x0) / (x1 - x0)) * (y1 - y0);
  }
  return 0;
}

const TYPE_SCORES = {
  young_family: { House: 100, Townhouse: 70, Condo: 45, Land: 30 },
  first_time: { House: 100, Townhouse: 85, Condo: 70, Land: 15 },
  retirees: { House: 100, Townhouse: 80, Condo: 75, Land: 10 },
  investor: { House: 90, Townhouse: 100, Condo: 100, Land: 40 },
};
function bedScore(beds, profileKey) {
  if (typeof beds !== "number") return 40; // unknown (land, undisclosed)
  if (profileKey === "retirees") return beds >= 5 ? 60 : beds === 4 ? 80 : beds === 3 ? 100 : beds === 2 ? 90 : 60;
  if (profileKey === "investor") return beds >= 4 ? 100 : beds === 3 ? 90 : beds === 2 ? 70 : 50;
  return beds >= 4 ? 100 : beds === 3 ? 85 : beds === 2 ? 50 : 25; // young family / first-time
}
// Smooth diminishing-return curves (Declan, 2026-12-15), replacing the
// old fixed bands whose cliff edges scored a 1,099 sqft house 40 and a
// 1,100 sqft house 55. Piecewise-linear between anchors: every extra
// 100 sqft of house and every extra 500 sqft of lot helps a little,
// less once the house or lot is already large enough.
function interp(anchors, x) {
  if (x <= anchors[0][0]) return anchors[0][1];
  for (let i = 1; i < anchors.length; i++) {
    const [x1, y1] = anchors[i];
    const [x0, y0] = anchors[i - 1];
    if (x <= x1) return y0 + ((x - x0) / (x1 - x0)) * (y1 - y0);
  }
  return anchors[anchors.length - 1][1];
}
const SIZE_ANCHORS = [ // house sqft -> score
  [600, 10], [800, 25], [1000, 40], [1200, 55], [1400, 68],
  [1600, 78], [1800, 86], [2000, 92], [2400, 97], [3000, 100],
];
function sizeScore(sqft) {
  if (typeof sqft !== "number") return 50;
  return interp(SIZE_ANCHORS, sqft);
}
const LOT_ANCHORS = [ // lot sqft -> score
  [1500, 10], [2500, 25], [3500, 40], [4500, 52], [5500, 63],
  [6500, 72], [8000, 82], [10000, 90], [13000, 96], [17424, 100],
];
function lotScore(acres) {
  if (typeof acres !== "number") return 45;
  return interp(LOT_ANCHORS, acres * 43560);
}
function fitScore(pick, profileKey) {
  const type = TYPE_SCORES[profileKey]?.[pick.type] ?? 50;
  const beds = bedScore(pick.beds, profileKey);
  const size = sizeScore(pick.sqft);
  if (profileKey === "young_family") {
    return 0.25 * type + 0.25 * beds + 0.20 * size + 0.30 * lotScore(parseLotAcres(pick.lot));
  }
  if (profileKey === "first_time") return 0.40 * type + 0.30 * beds + 0.30 * size;
  if (profileKey === "retirees") return 0.50 * type + 0.30 * beds + 0.20 * size;
  return 0.60 * type + 0.40 * beds; // investor
}

const FRESH_ANCHORS = [
  [0, 100], [2, 100], [5, 90], [10, 80], [20, 65], [35, 50], [60, 35], [100, 22], [150, 12],
];
function freshScore(pick) {
  let base = 50; // days unknown
  if (typeof pick.days === "number") {
    const d = pick.days;
    if (d >= FRESH_ANCHORS[FRESH_ANCHORS.length - 1][0]) {
      base = FRESH_ANCHORS[FRESH_ANCHORS.length - 1][1];
    } else {
      for (let i = 1; i < FRESH_ANCHORS.length; i++) {
        const [x1, y1] = FRESH_ANCHORS[i];
        const [x0, y0] = FRESH_ANCHORS[i - 1];
        if (d <= x1) { base = y0 + ((d - x0) / (x1 - x0)) * (y1 - y0); break; }
      }
    }
  }
  const cut = parsePriceCut(pick.note);
  if (cut > 0 && typeof pick.price === "number") {
    const share = cut / (pick.price + cut);
    base += share >= 0.05 ? 12 : share >= 0.02 ? 8 : 5;
  }
  return Math.min(100, base);
}

// Assigned-school composite (GreatSchools 1-10), elementary weighted
// most for a young family. Re-spreads over the ratings that are known;
// returns null when no assigned rating is on file.
// Hard GreatSchools floor: every assigned rating must be at least 5.
export function schoolGate(pick) {
  const s = pick.schools ?? {};
  const ratings = { elem: s.elem, middle: s.middle, high: s.high };
  const known = Object.values(ratings).filter((v) => typeof v === "number");
  const min = known.length ? Math.min(...known) : null;
  const status = min !== null && min < 5 ? "fail"
    : known.length === 3 ? "pass" : "unverified";
  return { status, min, ratings };
}

export function assignedSchoolScore(pick) {
  const s = pick.schools;
  if (!s) return null;
  const parts = [
    { w: 0.5, v: s.elem },
    { w: 0.3, v: s.middle },
    { w: 0.2, v: s.high },
  ].filter((p) => typeof p.v === "number");
  if (!parts.length) return null;
  const wsum = parts.reduce((a, p) => a + p.w, 0);
  return (parts.reduce((a, p) => a + p.w * p.v, 0) / wsum) * 10; // 0-100
}

// Tract disaster safety, 0-100 (higher = safer). Combines the FEMA
// NRI Bay Area risk percentiles already in the GeoJSON (earthquake,
// wildfire, flood, landslide, tsunami) with the California Geological
// Survey liquefaction-zone share of the tract. Unevaluated seismic
// hazard land counts as half-risk rather than safe: absence from the
// liquefaction map is not evidence of safety where CGS has not
// evaluated. The worst component dominates (40% of the risk), so one
// severe hazard cannot be averaged away. Tsunami is null inland,
// where it is treated as no tsunami risk. This is tract exposure,
// not foundation health: no dataset here knows a house's foundation
// type, bolting or settlement, which stay inspection items.
export function tractDisasterSafety(props) {
  if (!props) return null;
  const liq = typeof props.liquefaction_share === "number"
    ? Math.min(100, props.liquefaction_share * 100 +
        (typeof props.shz_unevaluated_share === "number" ? props.shz_unevaluated_share * 50 : 0))
    : null;
  const parts = [
    { w: 0.25, v: liq },
    { w: 0.20, v: props.risk_eq },
    { w: 0.20, v: props.risk_flood },
    { w: 0.15, v: props.risk_fire },
    { w: 0.10, v: props.risk_landslide },
    { w: 0.10, v: typeof props.risk_tsunami === "number" ? props.risk_tsunami : 0 },
  ].filter((p) => typeof p.v === "number" && Number.isFinite(p.v));
  if (!parts.length) return null;
  const wsum = parts.reduce((a, p) => a + p.w, 0);
  const mean = parts.reduce((a, p) => a + p.w * p.v, 0) / wsum;
  const worst = Math.max(...parts.map((p) => p.v));
  return Math.max(0, Math.min(100, 100 - (0.6 * mean + 0.4 * worst)));
}

// Natural disaster risk for one listing. Parcel First Street
// Flood/Fire Factor (1-10, worst dominates) counts half where known;
// the tract composite counts the other half, and stands alone when no
// parcel factor is on file, so a house with missing parcel data no
// longer gains by having its hazard weight re-spread to value/fit.
export function hazardScore(pick, tractProps = null) {
  const parcel = [];
  if (typeof pick.flood === "number") parcel.push((11 - pick.flood) * 10);
  if (typeof pick.fire === "number") parcel.push((11 - pick.fire) * 10);
  const parcelScore = parcel.length ? Math.min(...parcel) : null;
  const tractScore = tractDisasterSafety(tractProps);
  if (parcelScore !== null && tractScore !== null) return 0.5 * parcelScore + 0.5 * tractScore;
  return parcelScore ?? tractScore;
}

// Score one listing. tractEntry: the ranked entry for the listing's own
// tract under the active profile, or null. tractProps: the tract's
// GeoJSON properties (for the ZHVI typical value), or null.
// schoolsWeight: the active profile's weight for the schools dimension
// (27 for young_family). When a pick carries assigned-school ratings,
// the tract's schools dimension is swapped for the listing's own
// assigned schools, so a house is judged by the schools its kids
// would actually attend, not the tract average (the 2026-11-26 2nd Ave
// correction). The tract score is a weighted sum, so the swap is exact:
// remove w*schools, add w*assigned, same denominator. The assigned
// schools also enter the listing layer as their own component, so
// school ratings carry more weight than tract proficiency did.
export function scoreListing(pick, tractEntry, tractProps, profileKey = "young_family", schoolsWeight = null) {
  const value = valueScore(pick, tractProps);
  const fit = fitScore(pick, profileKey);
  const fresh = freshScore(pick);
  const assigned = assignedSchoolScore(pick);
  // Unknown assigned schools must not gain by re-spreading their weight
  // to value/fit/hazard. Until the assigned ratings are checked, the
  // tract schools component stands in as a labelled proxy.
  const schoolsProxy = assigned === null && typeof tractEntry?.comps?.schools === "number";
  const schools = assigned ?? (schoolsProxy ? tractEntry.comps.schools : null);
  const hazard = hazardScore(pick, tractProps);
  const comps = [
    { id: "value", w: 0.20, v: value },
    { id: "fit", w: 0.30, v: fit },
    { id: "schools", w: 0.20, v: schools },
    { id: "hazard", w: 0.30, v: hazard },
  ].filter((c) => c.v !== null && Number.isFinite(c.v));
  const wsum = comps.reduce((s, c) => s + c.w, 0);
  const layer = comps.reduce((s, c) => s + c.w * c.v, 0) / wsum;
  // Effective layer weights after re-spreading (for the breakdown UI).
  const layerWeights = Object.fromEntries(comps.map((c) => [c.id, c.w / wsum]));
  let area = tractEntry ? tractEntry.score : null;
  let areaAdjusted = false;
  if (area !== null && assigned !== null && typeof schoolsWeight === "number" && schoolsWeight > 0
      && typeof tractEntry.comps?.schools === "number" && typeof tractEntry.scoredWeight === "number"
      && tractEntry.scoredWeight > 0) {
    const w = schoolsWeight;
    const sw = tractEntry.scoredWeight;
    area = (area * sw - w * tractEntry.comps.schools + w * assigned) / sw;
    area = Math.max(0, Math.min(100, area));
    areaAdjusted = true;
  }
  const home = area !== null ? 0.5 * area + 0.5 * layer : layer;
  return {
    home, area, layer, layerWeights,
    areaAdjusted,
    assignedSchools: assigned,
    schoolGate: schoolGate(pick),
    schoolsComponent: schools,
    schoolsProxy,
    hazard,
    value: comps.find((c) => c.id === "value")?.v ?? null,
    fit, fresh,
    priceRatio: tractProps && typeof tractProps.home_value === "number" && tractProps.home_value > 0
      ? pick.price / tractProps.home_value : null,
    cut: parsePriceCut(pick.note),
    acres: parseLotAcres(pick.lot),
  };
}
