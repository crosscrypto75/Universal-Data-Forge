import { classifyLicense } from '../connectors/gbif.mjs';

export function classifyRecordLicense({ source, type, license }) {
  if (source === 'GitHub' && type === 'code')
    return ['MIT', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause', 'Apache-2.0'].includes(license)
      ? 'eligible'
      : 'pending';
  return classifyLicense(license);
}
