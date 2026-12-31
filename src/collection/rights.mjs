import { classifyLicense } from '../connectors/gbif.mjs';

export function classifyRecordLicense({ source, type, license }) {
  if (source === 'GitHub' && type === 'code')
    return ['MIT', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause', 'Apache-2.0'].includes(license)
      ? 'eligible'
      : 'pending';
  if (source === 'Hugging Face' && ['mit', 'apache-2.0', 'bsd-2-clause', 'bsd-3-clause', 'isc'].includes(license))
    return 'eligible';
  if (source === 'Zenodo' && ['mit', 'mit-license', 'apache-2.0', 'bsd-2-clause', 'bsd-3-clause', 'isc'].includes(license))
    return 'eligible';
  return classifyLicense(license);
}
