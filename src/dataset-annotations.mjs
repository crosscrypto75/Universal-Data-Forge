import { check } from './dataset-library.mjs';

export const annotationFields = {
  image: ['class', 'identification'],
  text: ['category', 'metadata'],
  code: ['language', 'task'],
};

function string(value, max) {
  check(typeof value === 'string' && value.length <= max && !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value),
    'Invalid annotation text');
  return value.trim();
}

export function annotationService(library) {
  async function annotate(input) {
    const folder = await library.canonical(input.folder);
    const { id, version } = input;
    check(Number.isInteger(version) && version >= 0, 'Invalid annotation revision');
    const author = string(input.author, 120);
    check(author, 'Annotator is required');
    const group = string(input.group ?? '', 120).normalize('NFC');
    const { fields = {}, labels = [], status = 'draft' } = input;
    check(fields && typeof fields === 'object' && !Array.isArray(fields) &&
      Array.isArray(labels) && labels.length <= 32 &&
      ['draft', 'verified', 'rejected'].includes(status), 'Invalid annotation');
    return library.update(async (state) => {
      const item = (await library.members(state, folder)).find((row) => row.id === id);
      check(item && library.describe(item).status === 'available', 'Unknown acquired file');
      const type = library.describe(item).type;
      const supported = Object.hasOwn(annotationFields, type);
      const allowed = supported ? annotationFields[type] : [];
      check(Object.keys(fields).every((key) => allowed.includes(key)), 'Unsupported annotation field');
      check(supported || (labels.length === 0 && status === 'draft'), 'Only grouping is available for this type');
      const clean = Object.fromEntries(Object.entries(fields).map(([key, value]) =>
        [key, string(value, key === 'metadata' ? 1000 : 160)]));
      const normalizedLabels = [...new Set(labels.map((value) => string(value, 120)).filter(Boolean))];
      if (status === 'verified')
        check(Object.values(clean).some(Boolean) || normalizedLabels.length > 0, 'Verify a non-empty annotation');
      const history = state.annotations[id] ??= [...library.revisions(state, item)];
      check(history.length === version, 'Annotation changed. Reload before editing');
      const entry = {
        version: version + 1, type, fields: clean, labels: normalizedLabels,
        status, group, author, date: new Date().toISOString(),
      };
      history.push(entry);
      return entry;
    });
  }
  async function history(folder, id) {
    folder = await library.canonical(folder);
    const state = await library.state();
    const item = (await library.members(state, folder)).find((row) => row.id === id);
    check(item, 'Unknown dataset file');
    const type = library.describe(item).type;
    return { fields: Object.hasOwn(annotationFields, type) ? annotationFields[type] : [],
      revisions: library.revisions(state, item) };
  }
  return { annotate, history };
}
