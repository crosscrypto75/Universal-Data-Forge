import { huggingFaceAdapter } from './hugging-face.mjs';
import { zenodoAdapter } from './zenodo.mjs';
import { githubAdapter } from './github.mjs';
import { mediaAdapter } from './media.mjs';
import { descriptors } from '../collection/types.mjs';
import { GBIF_TAXA } from './gbif.mjs';
import { binomial, resolveQuery } from './taxonomy.mjs';

async function searchGbif(client, query, options, chosenKey) {
  // The original demo is only used when the API receives no search text.
  if (!query.trim() && chosenKey === undefined) {
    return { taxa: GBIF_TAXA, records: await client.search({ ...options, taxa: GBIF_TAXA }) };
  }
  async function collect(name, key, kingdom) {
    let canonical = name;
    const records = await client.search({
      ...options,
      taxa: [name],
      requireExact: true,
      expectedKey: key,
      expectedKingdom: kingdom,
      onMatch: (match) => {
        canonical = match.canonicalName;
      },
    });
    return { taxa: [canonical], records };
  }
  const scientific = binomial(query);
  if (chosenKey !== undefined) {
    if (!scientific || !Number.isSafeInteger(chosenKey) || chosenKey < 1)
      throw new RangeError('unknownTaxon');
    return collect(scientific, chosenKey);
  }
  if (scientific) {
    try {
      return await collect(scientific);
    } catch (error) {
      if (error.message !== 'unknownTaxon') throw error;
    }
  }
  const choices = await resolveQuery(query, (path) => client.speciesRequest(path));
  if (!choices.length) throw new RangeError('unknownTaxon');
  if (choices.length > 1 || choices[0].score !== 0) return { choices };
  const { name, key, kingdom } = choices[0];
  return collect(name, key, kingdom);
}

export function registryFor(gbif, local, fetchImpl) {
  return new Map([
    [
      'Local',
      local
        ? {
            client: local,
            types: descriptors.map((d) => d.id),
            operations: ['import', 'search', 'download'],
          }
        : null,
    ],
    [
      'GBIF',
      {
        types: ['image'],
        operations: ['search', 'preview', 'download'],
        client: gbif,
        search: (...args) => searchGbif(gbif, ...args),
      },
    ],
    ['iNaturalist', null],
    ['GitHub', githubAdapter(fetchImpl)],
    ['Hugging Face', huggingFaceAdapter(fetchImpl)],
    ['Zenodo', zenodoAdapter(fetchImpl)],
    ['Wikimedia Commons', mediaAdapter('Wikimedia Commons', fetchImpl)],
    ['Openverse', mediaAdapter('Openverse', fetchImpl)],
  ]);
}
