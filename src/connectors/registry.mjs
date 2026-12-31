import { GBIF_TAXA } from './gbif.mjs';
const synonyms = [
  /boletus edulis|cepes?|porcini|penny bun/,
  /imleria badia|bolet bai|bay bolete/,
  /craterellus tubaeformis|chanterelles? en tube|yellowfoot/,
  /cantharellus cibarius|girolles?|chanterelles?/,
  /lactarius deliciosus|lactaires? delicieux|saffron milk cap/,
  /amanita phalloides|amanites? phalloides?|death cap/,
];
export function resolveQuery(query) {
  const words = query
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z]+/g, ' ')
    .trim();
  const taxa = [];
  let rest = words;
  synonyms.forEach((pattern, index) => {
    rest = rest.replace(new RegExp('\\b(?:' + pattern.source + ')\\b', 'g'), () => {
      taxa.push(GBIF_TAXA[index]);
      return ' ';
    });
  });
  return taxa.length
    ? [...new Set(taxa)]
    : /\b(fungi|mushrooms?|champignons?)\b/.test(words)
      ? GBIF_TAXA
      : scientificName(words);
}
function scientificName(words) {
  const clean = words.replace(
    /^(?:(?:je veux|je cherche|find|show me|photos?|images?|pictures?|de|of|des|du|les|the) )+/,
    '',
  );
  if (!/^[a-z]{2,61} [a-z]{2,61}$/.test(clean)) return [];
  return [clean[0].toUpperCase() + clean.slice(1)];
}
export function registryFor(gbif) {
  return new Map([
    ['GBIF', { client: gbif, resolve: resolveQuery }],
    ['iNaturalist', null],
    ['Wikimedia Commons', null],
  ]);
}
