import { visionProtocol, visionAbstentionProtocol, visionBlindStatus } from './vision-blind.mjs';
import { protocol as blindProtocol } from './blind-inference.mjs';
import { languageBlindStatus, languageProtocol } from './language-blind.mjs';
import { sha } from './dataset-library.mjs';

export const judges = Object.freeze([
  Object.freeze({ id: 'deterministic', version: 1, available: true }),
  Object.freeze({ id: 'human', version: 1, available: false }),
  Object.freeze({ id: 'model', version: 1, available: false }),
]);

function definition(domain, judge, interpreter = null, id = domain + '/v1') {
  const spec = {
    id, domain, version: 1, judge,
    blindProtocol: interpreter,
    available: interpreter !== null,
  };
  return Object.freeze({ ...spec, sha256: sha(JSON.stringify(spec)) });
}

const image = definition('image-classification', 'deterministic', blindProtocol.id);
const protocols = Object.freeze([
  image,
  definition('image-classification', 'deterministic', visionProtocol.id, 'image-classification-resnet18/v1'),
  definition('image-classification', 'deterministic', visionAbstentionProtocol.id, 'image-classification-resnet18-selective/v1'),
  definition('document-recognition', 'deterministic'),
  definition('code', 'deterministic'),
  definition('text-reasoning', 'human'),
  definition('text-exact-match', 'deterministic', languageProtocol.id),
  definition('audio', 'deterministic'),
  definition('structured-data', 'deterministic'),
  definition('other', 'human'),
]);

export async function benchmarkRegistry() {
  const [vision, text] = await Promise.all([visionBlindStatus(), languageBlindStatus()]);
  return { schemaVersion: 1, judges, protocols: protocols.map((spec) =>
    spec.blindProtocol === languageProtocol.id ? { ...spec, available: !!text } :
      [visionProtocol.id, visionAbstentionProtocol.id].includes(spec.blindProtocol) ? { ...spec, available: !!vision } : spec) };
}
export const benchmarkProtocol = (id) => protocols.find((spec) => spec.id === id && spec.available);
export const protocolForBlindResult = (id) => protocols.find((spec) => spec.blindProtocol === id && spec.available);
