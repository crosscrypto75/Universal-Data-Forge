import { createHash } from 'node:crypto';
import { classifyRecordLicense } from './rights.mjs';

export function createManifest(records = []) { return { schemaVersion: 1, createdAt: new Date().toISOString(), records: records.map(r => ({ ...r })) }; }
export function sha256(bytes) { return createHash('sha256').update(bytes).digest('hex'); }
export function acquisitionSnapshot(record) {
  return Object.fromEntries(['source', 'type', 'repository', 'filename', 'size', 'task', 'architectures', 'compatibility', 'updated', 'revision', 'expectedSha256', 'expectedMd5', 'blobSha', 'authors', 'doi', 'version', 'publicationDate', 'licenseUrl', 'title', 'provider', 'attribution', 'creatorUrl', 'license', 'creator', 'mediaUrl', 'sourceUrl', 'occurrenceId', 'datasetUrl', 'scientificName', 'taxonKey', 'identification'].filter(key => record[key] !== undefined).map(key => [key, record[key]]));
}

/** Eligible records are the only records passed to downloadRecord. */
export async function collect(connector, { limit = 50, downloadRecord, recoverRecord, persistManifest, previousManifest, onRecordComplete, shouldStop } = {}) {
  if (!Number.isInteger(limit) || limit < 0 || limit > 50) throw new RangeError('limit must be from 0 to 50');
  const previousRecords = previousManifest?.records ?? [];
  const previous = new Map(previousRecords.map(record => [record.photoId, record]));
  const freshRecords = (await connector.search({ limit })).slice(0, limit);
  const freshById = new Map(freshRecords.map(record => [record.photoId, record]));
  const freshRightsByUrl = new Map();
  for (const record of freshRecords) {
    if (!record.mediaUrl) continue;
    const current = freshRightsByUrl.get(record.mediaUrl);
    if (!current) freshRightsByUrl.set(record.mediaUrl, record);
    else if (current.license !== record.license) freshRightsByUrl.set(record.mediaUrl, { ...current, license: 'PENDING: conflicting media license claims', eligibility: 'pending', licenseClaims: [...new Set([...(current.licenseClaims ?? [current.license]), record.license])] });
  }
  const records = previousRecords.slice(0, limit).map(record => freshById.get(record.photoId) ?? record);
  const currentIds = new Set(records.map(record => record.photoId));
  const newSlots = Math.max(0, limit - records.length);
  records.push(...freshRecords.filter(record => !currentIds.has(record.photoId)).slice(0, newSlots));
  const selected = new Map(previous);
  function refreshRights(record, fallback) {
    const directAssessment = connector.getMediaLicenseAssessment?.(record.mediaUrl);
    const currentRights = directAssessment?.eligibility === 'pending' ? directAssessment : fallback;
    if (currentRights) {
      record.license = currentRights.license;
      if (currentRights.licenseClaims) record.licenseClaims = currentRights.licenseClaims;
    }
    record.eligibility = currentRights?.eligibility === 'pending' ? 'pending' : classifyRecordLicense(record);
  }
  for (const record of records) {
    const saved = previous.get(record.photoId);
    refreshRights(record, freshRightsByUrl.get(record.mediaUrl));
    if (saved?.download) {
      record.download = saved.download;
      record.acquisition = saved.acquisition ?? acquisitionSnapshot(saved);
      if (saved.downloadError) record.downloadError = saved.downloadError;
    }
    selected.set(record.photoId, record);
  }
  if (persistManifest) await persistManifest(createManifest([...selected.values()]));
  const processed = new Map(previous);
  for (const record of records) {
    // Stop only between records. Preserve prior entries for untouched selections.
    if (shouldStop?.()) {
      const partial = createManifest([...processed.values()]);
      if (persistManifest) await persistManifest(partial);
      return partial;
    }
    processed.set(record.photoId, record);
    const saved = previous.get(record.photoId);
    if (saved?.download && !saved.downloadError && !recoverRecord) {
      refreshRights(record);
      onRecordComplete?.(record);
      continue;
    }
    if (saved?.download && !saved.downloadError && recoverRecord) {
      try {
        const verified = await recoverRecord(record);
        if (verified) { record.download = verified; refreshRights(record); onRecordComplete?.(record); continue; }
        record.downloadError = 'saved download could not be verified; attempting recovery';
      } catch (error) { record.downloadError = error instanceof Error ? error.message : 'saved download verification failed'; }
    }
    if (!saved?.download && recoverRecord) {
      try {
        const recovered = await recoverRecord(record);
        if (recovered) {
          record.download = recovered;
          record.acquisition = recovered.acquisition ?? acquisitionSnapshot(record);
        }
      } catch (error) { record.recoveryError = error instanceof Error ? error.message : 'local recovery failed'; }
    }
    refreshRights(record);
    if (record.eligibility === 'eligible' && downloadRecord) {
      try { record.download = await downloadRecord(record); delete record.downloadError; record.acquisition = record.download?.acquisition ?? acquisitionSnapshot(record); }
      catch (error) {
        if (saved?.download) record.download = saved.download;
        if (saved?.acquisition || saved?.download) record.acquisition = saved.acquisition ?? acquisitionSnapshot(saved);
        record.downloadError = error instanceof Error ? error.message : 'download failed';
      }
    }
    refreshRights(record);
    onRecordComplete?.(record);
  }
  const merged = new Map(previous);
  for (const record of records) merged.set(record.photoId, record);
  const manifest = createManifest([...merged.values()]);
  if (persistManifest) await persistManifest(manifest);
  return manifest;
}
