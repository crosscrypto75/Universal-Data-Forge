import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign, verify } from 'node:crypto';
import { link, lstat, mkdir, open, readFile, readdir, rename, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { canonical, digest } from './schema.mjs';
import { check } from '../dataset-library.mjs';

const format = 'ufd-provenance-ledger/v1';
const empty = '0'.repeat(64);
const maxBytes = 32 * 1024 ** 2;
// One application process owns a data root. Its ledger handles share the same writer.
const stores = new Map();
const execute = promisify(execFile);
const restrictWindows = Buffer.from([
  '$ErrorActionPreference = "Stop"',
  '$path = $env:UFD_VAULT_ACL_TARGET',
  '$owner = [Security.Principal.WindowsIdentity]::GetCurrent().User',
  '$acl = [Security.AccessControl.DirectorySecurity]::new()',
  '$acl.SetOwner($owner)',
  '$acl.SetAccessRuleProtection($true, $false)',
  '$rule = [Security.AccessControl.FileSystemAccessRule]::new($owner, "FullControl", "ContainerInherit,ObjectInherit", "None", "Allow")',
  '$acl.AddAccessRule($rule)',
  'Set-Acl -LiteralPath $path -AclObject $acl',
].join('\n'), 'utf16le').toString('base64');
const entryName = (sequence) => String(sequence).padStart(12, '0') + '.json';
const json = (value) => canonical(value) + '\n';

async function optional(fn) {
  try { return await fn(); } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

async function directory(path, secret = false) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  check(info.isDirectory() && !info.isSymbolicLink(), 'Invalid provenance directory');
  if (secret && process.getuid)
    check(info.uid === process.getuid() && !(info.mode & 0o077), 'Provenance trust directory must be private');
}

async function read(path, secret = false) {
  const info = await optional(() => lstat(path));
  if (!info) return;
  check(info.isFile() && !info.isSymbolicLink() && info.size <= maxBytes, 'Invalid provenance record');
  if (secret && process.getuid)
    check(info.uid === process.getuid() && !(info.mode & 0o077), 'Provenance key and anchor must be private');
  const raw = await readFile(path, 'utf8');
  let value;
  try { value = JSON.parse(raw); } catch { check(false, 'Invalid provenance JSON'); }
  check(json(value) === raw, 'Non-canonical provenance record');
  return value;
}

async function write(path, value, exclusive = false) {
  const content = json(value);
  check(Buffer.byteLength(content) <= maxBytes, 'Provenance record exceeds the storage limit');
  const temporary = path + '.' + randomUUID() + '.tmp';
  try {
    const file = await open(temporary, 'wx', 0o600);
    try {
      await file.writeFile(content);
      await file.sync();
    } finally { await file.close(); }
    if (!exclusive) await rename(temporary, path);
    else {
      try { await link(temporary, path); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
  } finally { await unlink(temporary).catch(() => {}); }
}

function publicBytes(key) {
  return key.export({ type: 'spki', format: 'der' }).toString('base64');
}

function payload(envelope) {
  return { format: envelope.format, keyId: envelope.keyId, body: envelope.body };
}

function envelope(body, key, keyId) {
  const header = { format, keyId, body };
  const signature = sign(null, Buffer.from(canonical(header)), key).toString('base64');
  return { ...header, signature };
}

/** The verifier obtains the public key through a trusted channel, independently of the envelope. */
export function verifyEnvelope(value, trustedPublicKey) {
  try {
    const bytes = Buffer.from(trustedPublicKey, 'base64');
    const key = createPublicKey({ key: bytes, type: 'spki', format: 'der' });
    const signature = Buffer.from(value.signature, 'base64');
    return key.asymmetricKeyType === 'ed25519' && publicBytes(key) === trustedPublicKey &&
      Object.keys(value).length === 4 && value.format === format && value.keyId === digest(trustedPublicKey) &&
      signature.length === 64 && signature.toString('base64') === value.signature &&
      verify(null, Buffer.from(canonical(payload(value))), key, signature);
  } catch { return false; }
}

export function provenanceLedger(dataDir, trustDir = process.env.UFD_PROVENANCE_TRUST_DIR) {
  const root = join(resolve(dataDir), '.ufd-provenance');
  const scope = digest(resolve(dataDir)).slice(0, 32);
  const trust = join(trustDir ? resolve(trustDir) : dirname(resolve(dataDir)), '.ufd-trust-' + scope);
  const vaultPath = join(trust, 'vault.json');
  const pending = join(root, 'entry.pending');
  const storeId = process.platform === 'win32' ? vaultPath.toLowerCase() : vaultPath;
  if (!stores.has(storeId)) stores.set(storeId, { queue: Promise.resolve() });
  const store = stores.get(storeId);
  function prepareTrust() {
    return store.protectedTrust ??= (async () => {
      await directory(trust, true);
      if (process.platform === 'win32' && !await optional(() => lstat(vaultPath))) {
        const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
        try {
          await execute(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', restrictWindows],
            { env: { ...process.env, UFD_VAULT_ACL_TARGET: trust }, windowsHide: true, timeout: 30_000 });
        } catch (error) {
          check(false, error.killed ? 'Windows provenance trust setup timed out' :
            'Could not protect the Windows provenance trust directory');
        }
      }
    })();
  }
  function serialize(fn) {
    const result = store.queue.then(fn);
    store.queue = result.catch(() => {});
    return result;
  }

  async function authenticate(full) {
    await directory(root);
    await prepareTrust();
    let vault = await read(vaultPath, true);
    if (!vault) {
      check(!(await readdir(root)).some((name) => /^\d+\.json$/.test(name) || name === 'entry.pending'),
        'The provenance ledger lost its trusted key or anchor');
      const { privateKey, publicKey } = generateKeyPairSync('ed25519');
      vault = { schemaVersion: 1, privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
        publicKey: publicBytes(publicKey), anchor: { sequence: 0, hash: empty, ledgerId: randomUUID() } };
      // Install only if absent so a concurrent initializer cannot replace a key.
      await write(vaultPath, vault, true);
      vault = await read(vaultPath, true);
      check(vault, 'The provenance key disappeared during initialization');
    }
    const key = createPrivateKey(vault.privateKey);
    check(vault.schemaVersion === 1 && key.asymmetricKeyType === 'ed25519' &&
      publicBytes(createPublicKey(key)) === vault.publicKey, 'Invalid provenance signing key');
    const { sequence, hash, ledgerId } = vault.anchor;
    check(Number.isSafeInteger(sequence) && sequence >= 0 && /^[a-f0-9]{64}$/.test(hash) &&
      /^[a-f0-9-]{36}$/.test(ledgerId), 'Invalid provenance anchor');
    if (sequence) {
      const path = join(root, entryName(sequence));
      const tip = await read(path);
      if (tip) check(digest(tip) === hash, 'The latest provenance entry differs from the trusted head');
      else {
        const incomplete = await read(pending);
        check(incomplete && digest(incomplete) === hash && verifyEnvelope(incomplete, vault.publicKey),
          'The anchored provenance entry is missing');
        await rename(pending, path);
      }
    }
    if (!full && store.cached?.anchor.hash === hash && store.cached.anchor.ledgerId === ledgerId &&
        store.cached.anchor.sequence === sequence && store.cached.publicKey === vault.publicKey) return { ...store.cached, vault, key };
    const stored = (await readdir(root)).filter((name) => /^\d+\.json$/.test(name)).sort();
    check(stored.length === sequence, 'The provenance history was truncated or extended without approval');
    const entries = [];
    const fingerprints = [];
    const known = store.cached?.anchor.ledgerId === ledgerId && store.cached.publicKey === vault.publicKey
      ? store.cached.fingerprints : [];
    let previous = empty;
    // Bounded parallel reads still check the current bytes of every committed entry.
    for (let offset = 0; offset < stored.length; offset += 16) {
      const batch = stored.slice(offset, offset + 16);
      const values = await Promise.all(batch.map((name) => read(join(root, name))));
      for (const [index, entry] of values.entries()) {
        const i = offset + index;
        check(batch[index] === entryName(i + 1), 'A provenance history entry is missing or substituted');
        const observed = entry ? digest(entry) : null;
        check(entry && (observed === known[i] || verifyEnvelope(entry, vault.publicKey)) &&
          entry.body?.ledgerId === ledgerId && entry.body.sequence === i + 1 && entry.body.previous === previous,
        'Provenance history authentication failed');
        fingerprints.push(observed);
        previous = observed;
        entries.push(entry);
      }
    }
    check(previous === hash, 'Provenance history differs from the trusted head');
    store.cached = { entries, fingerprints, anchor: vault.anchor, publicKey: vault.publicKey };
    return { ...store.cached, vault, key };
  }

  function snapshot({ full = true } = {}) {
    return serialize(async () => {
      const { entries, anchor, publicKey } = await authenticate(full);
      return structuredClone({ entries, anchor, publicKey });
    });
  }

  function append(kind, value, { interim = false } = {}) {
    return serialize(async () => {
      // Interim progress has no authorization effect. Receipts and terminal statements read the whole ledger.
      const progress = interim && kind === 'training-state' && ['running', 'cancelling'].includes(value.status);
      const { entries, fingerprints, anchor, vault, key, publicKey } = await authenticate(!progress);
      const sequence = anchor.sequence + 1;
      const entry = envelope({ ledgerId: anchor.ledgerId, sequence, previous: anchor.hash,
        time: new Date().toISOString(), kind, value }, key, digest(publicKey));
      const next = { ...anchor, sequence, hash: digest(entry) };
      await write(pending, entry);
      await write(vaultPath, { ...vault, anchor: next });
      await rename(pending, join(root, entryName(sequence)));
      store.cached = { entries: [...entries, entry], fingerprints: [...fingerprints, next.hash], anchor: next, publicKey };
      return structuredClone(entry);
    });
  }

  function signedManifest(value) {
    return serialize(async () => {
      const { key, publicKey, anchor } = await authenticate(true);
      return { publicKey, manifest: envelope({ kind: 'model-provenance', anchor, value }, key, digest(publicKey)) };
    });
  }

  return { snapshot, append, signedManifest, current: () => store.cached };
}
