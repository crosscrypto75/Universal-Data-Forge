// GBIF Backbone Taxonomy dataset. Other checklists may use incompatible keys.
const backbone = 'd7dddbf4-2cf0-4f39-9b2a-bb099caae36c';
const speciesPattern = /^[a-z][a-z-]{1,60} [a-z][a-z-]{1,60}$/i;
const fold = (text) =>
  text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/œ/g, 'oe')
    .replace(/[’‘ʼ]/g, "'")
    .replace(/[^a-z'-]+/g, ' ')
    .trim();
const clean = (text) =>
  fold(text).replace(
    /^(?:(?:je veux|je cherche|find|show me|photos?|images?|pictures?|de|of|des|du|les|le|la|the|un|une) )+/,
    '',
  );
const compact = (text) =>
  fold(text)
    .replace(/'s\b/g, 's')
    .replace(/[-']/g, ' ')
    .split(/\s+/)
    .filter((w) => w && !['de', 'du', 'des', 'la', 'le', 'of', 'the', 'd', 'l'].includes(w))
    .join(' ');
const equivalent = (text) =>
  compact(text)
    .replace(/euse(s?)\b/g, 'eux')
    .replace(/([a-z]{3,})s\b/g, '$1')
    .replaceAll(' ', '');

export function binomial(query) {
  const name = clean(query);
  return speciesPattern.test(name) ? name[0].toUpperCase() + name.slice(1) : null;
}

// A synonym is only a pointer. Require a second exact, accepted match to the same target.
export async function exactSpecies(name, request) {
  const lookup = (n) => request('match?name=' + encodeURIComponent(n) + '&strict=true');
  const valid = (r, n) =>
    Number.isSafeInteger(r.usageKey) &&
    r.usageKey > 0 &&
    r.rank === 'SPECIES' &&
    r.kingdom &&
    (!r.matchType || r.matchType === 'EXACT') &&
    r.canonicalName?.toLowerCase() === n.toLowerCase();
  const match = await lookup(name);
  if (!valid(match, name)) return null;
  if (
    match.acceptedUsageKey == null &&
    (!match.status || match.status === 'ACCEPTED') &&
    (match.speciesKey == null || match.speciesKey === match.usageKey)
  )
    return match;
  if (
    !match.status?.endsWith('SYNONYM') ||
    !Number.isSafeInteger(match.acceptedUsageKey) ||
    !speciesPattern.test(match.species ?? '') ||
    (match.speciesKey !== undefined && match.speciesKey !== match.acceptedUsageKey)
  )
    return null;
  const accepted = await lookup(match.species);
  if (
    !valid(accepted, match.species) ||
    accepted.status !== 'ACCEPTED' ||
    accepted.acceptedUsageKey ||
    (accepted.speciesKey != null && accepted.speciesKey !== accepted.usageKey) ||
    accepted.kingdom !== match.kingdom ||
    accepted.usageKey !== match.acceptedUsageKey
  )
    return null;
  return accepted;
}

function oneEdit(a, b) {
  if (a.length < 5 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  if (a.length !== b.length)
    return a.length > b.length ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1);
  return (
    a.slice(i + 1) === b.slice(i + 1) ||
    (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2))
  );
}

function candidates(rows, term) {
  const byKey = new Map(),
    target = equivalent(term);
  for (const row of rows) {
    if (row.rank !== 'SPECIES' || !row.kingdom) continue;
    const synonym = row.taxonomicStatus?.endsWith('SYNONYM');
    if (!synonym && row.taxonomicStatus !== 'ACCEPTED') continue;
    const key = synonym ? row.acceptedKey : row.key;
    const name = synonym ? row.species : row.canonicalName;
    if (
      !Number.isSafeInteger(key) ||
      key <= 0 ||
      !speciesPattern.test(name ?? '') ||
      (row.speciesKey !== undefined && row.speciesKey !== key)
    )
      continue;
    const labels = (row.vernacularNames ?? [])
      .filter((v) => ['eng', 'fra', 'fre', 'en', 'fr'].includes(v.language))
      .flatMap((v) => String(v.vernacularName ?? '').split(/[,;]/))
      .map((s) => s.trim());
    for (const label of [...labels, row.canonicalName]) {
      if (!label) continue;
      const normalized = equivalent(label);
      // A failed strict scientific lookup can only lead to a suggestion.
      const score =
        normalized === target
          ? label === row.canonicalName
            ? 1
            : 0
          : oneEdit(target, normalized)
            ? 1
            : compact(label).split(' ').includes(compact(term))
              ? 2
              : 3;
      if (score >= 3 || score >= (byKey.get(key)?.score ?? 3)) continue;
      byKey.set(key, { key, name, kingdom: row.kingdom, label, score });
    }
  }
  return [...byKey.values()].sort((a, b) => a.score - b.score || a.name.localeCompare(b.name));
}

export async function resolveQuery(query, request) {
  const term = clean(query);
  if (!term || !equivalent(term)) return [];
  const words = compact(term).split(' ');
  // Keep the other words intact so a prefix search stays selective.
  const prefix = (i) =>
    words
      .map((w, index) =>
        index === i && w.length > 3 ? w.slice(0, Math.max(3, Math.floor(w.length * 0.6))) + '*' : w,
      )
      .join(' ');
  const singular = term.replace(/\b([a-z]{3,})s\b/g, '$1');
  const variants = new Set([
    term,
    compact(term),
    singular,
    term.replace(/\b([a-z]{3,})s\b/g, "$1's"),
    prefix(words.length - 1),
    prefix(0),
  ]);
  let best = [];
  for (const variant of variants) {
    if (!variant) continue;
    const params = new URLSearchParams({
      datasetKey: backbone,
      rank: 'SPECIES',
      limit: '100',
      q: variant,
    });
    const page = await request('search?' + params);
    const found = candidates(page.results ?? [], term);
    if (found[0]?.score === 0) return found.filter((r) => r.score === 0);
    if (found.length && (!best.length || found[0].score < best[0].score)) best = found;
    if (best.length && (words.length === 1 || best[0].score === 1)) break;
  }
  return best.slice(0, 12);
}
