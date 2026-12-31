import { protocol as blindProtocol } from './blind-inference.mjs';
import { sha } from './dataset-library.mjs';

export const judges = Object.freeze([
  Object.freeze({ id: 'deterministic', version: 1, available: true }),
  Object.freeze({ id: 'human', version: 1, available: false }),
  Object.freeze({ id: 'model', version: 1, available: false }),
]);

function definition(domain, judge, interpreter = null) {
  const spec = {
    id: domain + '/v1', domain, version: 1, judge,
    blindProtocol: interpreter,
    available: interpreter !== null,
  };
  return Object.freeze({ ...spec, sha256: sha(JSON.stringify(spec)) });
}

const image = definition('image-classification', 'deterministic', blindProtocol.id);
const protocols = Object.freeze([
  image,
  definition('document-recognition', 'deterministic'),
  definition('code', 'deterministic'),
  definition('text-reasoning', 'human'),
  definition('audio', 'deterministic'),
  definition('structured-data', 'deterministic'),
  definition('other', 'human'),
]);

export const benchmarkRegistry = () => ({ schemaVersion: 1, protocols, judges });
export const benchmarkProtocol = (id) => protocols.find((spec) => spec.id === id && spec.available);
export const protocolForBlindResult = (id) => protocols.find((spec) => spec.blindProtocol === id && spec.available);
