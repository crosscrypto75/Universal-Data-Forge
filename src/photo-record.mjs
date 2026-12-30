export function normalizePhotoRecord(record) {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) {
    throw new TypeError('record must be an object');
  }

  const { photoId, sourceUrl, license } = record;
  if (typeof photoId !== 'string' || typeof sourceUrl !== 'string' || typeof license !== 'string') {
    throw new TypeError('photoId, sourceUrl, and license must be strings');
  }

  const normalizedPhotoId = photoId.trim();
  const trimmedUrl = sourceUrl.trim();
  const normalizedLicense = license.trim();

  if (!normalizedPhotoId || !normalizedLicense) {
    throw new TypeError('photoId and license must not be blank');
  }
  if (/\s/.test(trimmedUrl)) {
    throw new TypeError('sourceUrl must not contain whitespace');
  }

  let url;
  try {
    url = new URL(trimmedUrl);
  } catch {
    throw new TypeError('sourceUrl must be an absolute HTTPS URL');
  }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) {
    throw new TypeError('sourceUrl must be an HTTPS URL with a hostname and no credentials');
  }

  return {
    photoId: normalizedPhotoId,
    sourceUrl: url.href,
    license: normalizedLicense,
  };
}
