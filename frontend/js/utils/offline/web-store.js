const DB_NAME = 'varavu-offline';
const MAX_OFFLINE_MS = 7 * 24 * 60 * 60_000;
const IDLE_MS = 15 * 60_000;
const CACHE_LIMIT = 500;
const MAX_STATE_BYTES = 16 * 1024 * 1024;
const MAX_SNAPSHOT_BYTES = 512 * 1024;
const encode = value => new TextEncoder().encode(value);
const decode = value => new TextDecoder().decode(value);
const random = length => crypto.getRandomValues(new Uint8Array(length));
const associatedData = (...parts) => encode(JSON.stringify([1, ...parts]));

let database;
function open() {
  if (!database) {
    database = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, 3);
      request.onupgradeneeded = ({ oldVersion }) => {
        const db = request.result;
        if (oldVersion < 1) {
          db.createObjectStore('vaults');
          const reads = db.createObjectStore('reads');
          reads.createIndex('ownerSaved', ['owner', 'savedAt']);
        }
        if (oldVersion < 2) db.createObjectStore('state');
        if (oldVersion < 3) db.createObjectStore('downloads');
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          db.close();
          database = null;
        };
        resolve(db);
      };
      request.onerror = () => reject(request.error);
    }).catch(error => {
      database = null;
      throw error;
    });
  }
  return database;
}

async function transaction(storeName, mode, run) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    let request;
    tx.oncomplete = () => resolve(request?.result);
    tx.onabort = () => reject(tx.error || new Error('Offline storage transaction interrupted.'));
    request = run(tx.objectStore(storeName));
  });
}

async function keyFromPassphrase(passphrase, salt) {
  const base = await crypto.subtle.importKey('raw', encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({
    name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 600_000,
  }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

async function encrypt(key, bytes, additionalData) {
  const iv = random(12);
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, key, bytes);
  return { iv, data };
}

function decrypt(key, { iv, data }, additionalData) {
  return crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData }, key, data);
}

const hex = bytes => Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
const unbase64 = value => Uint8Array.from(atob(value), ch => ch.charCodeAt(0));
const rsa = { name: 'RSA-OAEP', hash: 'SHA-256' };
const downloadAad = (owner, id, slot, capturedAt) => associatedData(owner, 'download-v1', id, slot, capturedAt);
const slots = ['ledger', 'views', 'views-partial'];

async function fingerprint(publicKey) {
  return hex(await crypto.subtle.digest('SHA-256', publicKey));
}

async function leaseExpiry(lease, owner, id, pinnedKey) {
  if (!lease || lease.owner !== owner || lease.vaultId !== id || lease.publicKey !== pinnedKey ||
      !Number.isSafeInteger(lease.issuedAt) || lease.expiresAt !== lease.issuedAt + MAX_OFFLINE_MS ||
      Date.now() < lease.issuedAt - 60_000 || Date.now() >= lease.expiresAt) return 0;
  try {
    const key = await crypto.subtle.importKey('raw', unbase64(pinnedKey), 'Ed25519', false, ['verify']);
    const message = encode(JSON.stringify(['varavu-offline-lease-v1', owner, id, lease.issuedAt, lease.expiresAt]));
    return await crypto.subtle.verify('Ed25519', key, unbase64(lease.signature), message) ? lease.expiresAt : 0;
  } catch { return 0; }
}

async function envelopeDigest(aad, payload) {
  const pieces = [aad, payload.iv, new Uint8Array(payload.wrappedKey), new Uint8Array(payload.data)];
  const frame = new Uint8Array(4 * pieces.length);
  const lengths = new DataView(frame.buffer);
  pieces.forEach((part, index) => lengths.setUint32(index * 4, part.length));
  const total = new Uint8Array(frame.length + pieces.reduce((sum, part) => sum + part.length, 0));
  total.set(frame);
  let offset = frame.length;
  for (const part of pieces) { total.set(part, offset); offset += part.length; }
  return hex(await crypto.subtle.digest('SHA-256', total));
}

async function validSeal(owner, id, serverKey, aad, payload) {
  try {
    const digest = await envelopeDigest(aad, payload);
    if (payload.seal?.digest !== digest) return false;
    const key = await crypto.subtle.importKey('raw', unbase64(serverKey), 'Ed25519', false, ['verify']);
    return await crypto.subtle.verify('Ed25519', key, unbase64(payload.seal.signature),
      encode(JSON.stringify(['varavu-offline-seal-v1', owner, id, digest])));
  } catch { return false; }
}

async function newDownloadKeys() {
  const keys = await crypto.subtle.generateKey({ ...rsa, modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]) }, true, ['encrypt', 'decrypt']);
  const publicKey = await crypto.subtle.exportKey('spki', keys.publicKey);
  return { id: await fingerprint(publicKey), publicKey, privateKey: new Uint8Array(await crypto.subtle.exportKey('pkcs8', keys.privateKey)) };
}

async function protectDownload(owner, sessionKey, keys, lease) {
  if (!lease || !await leaseExpiry(lease, owner, keys.id, lease.publicKey)) return undefined;
  return {
    id: keys.id, publicKey: keys.publicKey, serverKey: lease.publicKey, lease,
    // The pinned signing key and private decryption key are authenticated by
    // the original vault key. No passphrase, raw private key, or AES key is stored.
    privateEnvelope: await encrypt(sessionKey, encode(JSON.stringify({
      privateKey: Array.from(keys.privateKey), serverKey: lease.publicKey,
    })), associatedData(owner, 'download-key', keys.id)),
  };
}

async function loadDownload(owner, sessionKey, record) {
  const download = record.download;
  if (!download || await fingerprint(download.publicKey) !== download.id) return null;
  const payload = JSON.parse(decode(await decrypt(sessionKey, download.privateEnvelope, associatedData(owner, 'download-key', download.id))));
  const bytes = new Uint8Array(payload.privateKey);
  try {
    return { id: download.id, serverKey: payload.serverKey,
      key: await crypto.subtle.importKey('pkcs8', bytes, rsa, false, ['decrypt']) };
  } finally { bytes.fill(0); payload.privateKey.fill(0); }
}

export function createWebReadStore({ currentOwner, onLock }) {
  let active;
  let generation = 0;
  let idleTimer;
  function lock() {
    const wasUnlocked = active != null;
    generation++;
    active = undefined;
    clearTimeout(idleTimer);
    if (wasUnlocked) onLock?.();
  }

  function unlocked(owner) {
    if (!owner || owner !== currentOwner() || active?.owner !== owner) return false;
    if (Date.now() >= Math.min(active.expiresAt, active.idleUntil)) {
      lock();
      return false;
    }
    return true;
  }

  function touch() {
    clearTimeout(idleTimer);
    active.idleUntil = Date.now() + IDLE_MS;
    idleTimer = setTimeout(lock, Math.max(0, Math.min(active.expiresAt, active.idleUntil) - Date.now()));
  }

  function check(owner, epoch) {
    if (owner !== currentOwner() || epoch !== generation) throw new Error('The active account changed.');
  }

  const vault = owner => transaction('vaults', 'readonly', store => store.get(owner));

  async function activate(owner, epoch, secret, expiresAt, download) {
    const key = await crypto.subtle.importKey('raw', secret.slice(0, 32), 'AES-GCM', false, ['encrypt', 'decrypt']);
    const index = await crypto.subtle.importKey('raw', secret.slice(32), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    check(owner, epoch);
    active = { owner, key, index, expiresAt, download };
    touch();
  }

  const withVault = (owner, task) => navigator.locks.request(`varavu-vault:${owner}`, task);

  // Delete one account atomically, including its encrypted outbox. The
  // caller must first verify account ownership and obtain reset consent.
  async function reset(owner, replacement) {
    if (!owner) throw new Error('No account selected.');
    const db = await open();
    await new Promise((resolve, reject) => {
      const stores = ['reads', 'state', 'downloads'];
      const tx = db.transaction(['vaults', ...stores], 'readwrite');
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error || new Error('Offline reset failed.'));
      if (replacement) tx.objectStore('vaults').put(replacement, owner);
      else tx.objectStore('vaults').delete(owner);
      const range = IDBKeyRange.bound([owner], [owner, []]);
      for (const name of stores) tx.objectStore(name).delete(range);
    });
    invalidate(owner);
  }

  function invalidate(owner) {
    if (active?.owner === owner) lock();
    // Other tabs must drop old keys even when the account ID hasn't changed.
    try { localStorage.setItem('varavu-vault-invalidated', JSON.stringify([owner, crypto.randomUUID()])); }
    catch { /* Storage notifications unavailable. */ }
  }

  async function rewrap(owner, current, next) {
    const record = await vault(owner);
    if (!record) return;
    const aad = associatedData(owner, 'vault', record.verifiedAt);
    const oldKey = await keyFromPassphrase(current, record.salt);
    const secret = new Uint8Array(await decrypt(oldKey, record.wrapped, aad));
    try {
      const salt = random(16);
      const wrapped = await encrypt(await keyFromPassphrase(next, salt), secret, aad);
      await transaction('vaults', 'readwrite', store => store.put({ ...record, salt, wrapped }, owner));
      invalidate(owner);
    } finally { secret.fill(0); }
  }

  async function enable(owner, passphrase, verifyOnline, replace = false) {
    const epoch = ++generation;
    check(owner, epoch);
    if (passphrase.length < 8) throw new Error('Use at least 8 characters.');
    const salt = random(16);
    const wrappingKey = await keyFromPassphrase(passphrase, salt);
    const keys = await newDownloadKeys().catch(() => null);
    const verified = await verifyOnline(keys?.id);
    if (!verified?.verifiedAt) throw new Error('Sign in online to enable offline storage.');
    const verifiedAt = verified.verifiedAt;
    check(owner, epoch);
    const secret = random(64);
    try {
      const wrapped = await encrypt(wrappingKey, secret, associatedData(owner, 'vault', verifiedAt));
      const sessionKey = await crypto.subtle.importKey('raw', secret.slice(0, 32), 'AES-GCM', false, ['encrypt', 'decrypt']);
      const download = keys && await protectDownload(owner, sessionKey, keys, verified.lease);
      const record = { salt, wrapped, verifiedAt, ...(download && { download }) };
      const receiving = download && await loadDownload(owner, sessionKey, record);
      check(owner, epoch);
      // add prevents replacing an existing vault from a second tab.
      if (replace) await reset(owner, record);
      else await transaction('vaults', 'readwrite', store => store.add(record, owner));
      await activate(owner, replace ? generation : epoch, secret, Math.max(verifiedAt + MAX_OFFLINE_MS, download?.lease.expiresAt || 0), receiving);
    } finally {
      secret.fill(0);
      keys?.privateKey.fill(0);
    }
  }

  async function unlock(owner, passphrase, verifyOnline) {
    const epoch = ++generation;
    check(owner, epoch);
    const record = await vault(owner);
    if (!record) throw new Error('Offline storage is unavailable for this account.');
    const wrappingKey = await keyFromPassphrase(passphrase, record.salt);
    let secret;
    try {
      secret = new Uint8Array(await decrypt(wrappingKey, record.wrapped, associatedData(owner, 'vault', record.verifiedAt)));
    } catch {
      throw Object.assign(new Error('Incorrect password for offline sign-in.'), { vaultMismatch: true });
    }
    let keys;
    try {
      const sessionKey = await crypto.subtle.importKey('raw', secret.slice(0, 32), 'AES-GCM', false, ['encrypt', 'decrypt']);
      // Migration is additive. Existing encrypted snapshots/outboxes and their
      // AES/HMAC keys do not change. Older auth images continue legacy unlock.
      let receiving = await loadDownload(owner, sessionKey, record).catch(() => null);
      if (!receiving && navigator.onLine !== false) keys = await newDownloadKeys().catch(() => null);
      const verified = await verifyOnline(receiving?.id || keys?.id);
      check(owner, epoch);
      let verifiedAt = record.verifiedAt;
      let expiry = await leaseExpiry(record.download?.lease, owner, receiving?.id, receiving?.serverKey);
      if (verified?.verifiedAt) {
        verifiedAt = verified.verifiedAt;
        if (keys) {
          const download = await protectDownload(owner, sessionKey, keys, verified.lease);
          if (download) {
            record.download = download;
            receiving = await loadDownload(owner, sessionKey, record);
          }
        } else if (receiving && await leaseExpiry(verified.lease, owner, receiving.id, receiving.serverKey)) {
          record.download.lease = verified.lease;
          record.download.serverKey = receiving.serverKey;
        }
        // A server signing-key rotation is only trusted after a successful
        // passphrase unlock AND authenticated TLS account verification.
        if (receiving && verified.lease?.publicKey !== receiving.serverKey &&
            await leaseExpiry(verified.lease, owner, receiving.id, verified.lease?.publicKey)) {
          const old = JSON.parse(decode(await decrypt(sessionKey, record.download.privateEnvelope,
            associatedData(owner, 'download-key', receiving.id))));
          record.download.serverKey = verified.lease.publicKey;
          record.download.lease = verified.lease;
          record.download.privateEnvelope = await encrypt(sessionKey, encode(JSON.stringify({
            ...old, serverKey: verified.lease.publicKey,
          })), associatedData(owner, 'download-key', receiving.id));
          receiving = await loadDownload(owner, sessionKey, record);
        }
        record.verifiedAt = verifiedAt;
        record.wrapped = await encrypt(wrappingKey, secret, associatedData(owner, 'vault', verifiedAt));
        expiry = await leaseExpiry(record.download?.lease, owner, receiving?.id, receiving?.serverKey);
        check(owner, epoch);
        await transaction('vaults', 'readwrite', store => store.put(record, owner));
      }
      // The old passphrase-authenticated lease remains a compatibility
      // fallback. Unauthenticated timestamps cannot extend the window.
      if (Date.now() >= verifiedAt && Date.now() < verifiedAt + MAX_OFFLINE_MS) expiry = Math.max(expiry, verifiedAt + MAX_OFFLINE_MS);
      if (!expiry) throw new Error('Sign in online to renew offline access.');
      await activate(owner, epoch, secret, expiry, receiving);
    } finally {
      secret.fill(0);
      keys?.privateKey.fill(0);
    }
  }

  async function prepareDownload(owner, verifyOnline) {
    return withVault(owner, async () => {
      const record = await vault(owner);
      const d = record?.download;
      if (!d || owner !== currentOwner() || await fingerprint(d.publicKey) !== d.id) return null;
      const verified = await verifyOnline(d.id);
      if (owner !== currentOwner()) return null;
      if (!verified?.verifiedAt) throw Object.assign(new Error('Could not verify the online session.'), { transient: true });
      const expiresAt = await leaseExpiry(verified.lease, owner, d.id, d.serverKey);
      if (!expiresAt) return null;
      d.lease = verified.lease;
      await transaction('vaults', 'readwrite', store => store.put(record, owner));
      if (unlocked(owner) && active.download?.id === d.id && active.download.serverKey === d.serverKey) {
        active.expiresAt = Math.max(active.expiresAt, expiresAt);
        // Do not reset idle time merely because a network job ran.
        clearTimeout(idleTimer);
        idleTimer = setTimeout(lock, Math.max(0, Math.min(active.expiresAt, active.idleUntil) - Date.now()));
      }
      return { owner, id: d.id, serverKey: d.serverKey, key: await crypto.subtle.importKey('spki', d.publicKey, rsa, false, ['encrypt']) };
    });
  }

  async function stage(handle, slot, value, capturedAt, authorize) {
    const { owner, id, serverKey, key } = handle;
    if (owner !== currentOwner() || !slots.includes(slot)) return;
    const bytes = encode(JSON.stringify(value, stripReceipt));
    if (bytes.length > MAX_STATE_BYTES) throw new Error('The offline download limit was reached.');
    const raw = random(32);
    try {
      const aes = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']);
      const aad = downloadAad(owner, id, slot, capturedAt);
      const payload = await encrypt(aes, bytes, aad);
      const wrappedKey = await crypto.subtle.encrypt({ name: 'RSA-OAEP', label: aad }, key, raw);
      const envelope = { ...payload, wrappedKey };
      const digest = await envelopeDigest(aad, envelope);
      const signed = await authorize(id, digest);
      envelope.seal = signed?.seal;
      if (owner !== currentOwner() || !await validSeal(owner, id, serverKey, aad, envelope)) {
        throw new Error('The server did not authorize this offline download.');
      }
      // Keep the last complete batch and a separate latest partial batch.
      // Writing only ciphertext and replacing a slot atomically means a
      // killed tab never corrupts a previously finished download.
      await transaction('downloads', 'readwrite', store => {
        const old = store.get([owner, slot]);
        old.onsuccess = () => {
          if (owner !== currentOwner() || (old.result?.id === id && old.result.capturedAt > capturedAt)) return;
          store.put({ ...envelope, id, capturedAt }, [owner, slot]);
          if (slot === 'views') {
            const partial = store.get([owner, 'views-partial']);
            partial.onsuccess = () => {
              if (partial.result?.capturedAt <= capturedAt) store.delete([owner, 'views-partial']);
            };
          }
        };
      });
    } finally { raw.fill(0); }
  }

  async function importDownloads(owner, consume) {
    if (!unlocked(owner) || !active.download) return;
    const session = active;
    for (const slot of slots) {
      const saved = await transaction('downloads', 'readonly', store => store.get([owner, slot]));
      if (!saved || saved.id !== session.download.id || !unlocked(owner) || active !== session) continue;
      const aad = downloadAad(owner, saved.id, slot, saved.capturedAt);
      let raw;
      let value;
      try {
        if (!await validSeal(owner, saved.id, session.download.serverKey, aad, saved)) continue;
        raw = new Uint8Array(await crypto.subtle.decrypt({ name: 'RSA-OAEP', label: aad }, session.download.key, saved.wrappedKey));
        const aes = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
        value = JSON.parse(decode(await decrypt(aes, saved, aad)));
      } catch {
        // A corrupted incoming snapshot must not block access to the intact
        // existing encrypted ledger/outbox. It will be replaced on refresh.
        continue;
      } finally { raw?.fill(0); }
      if (!unlocked(owner) || active !== session) return;
      await consume(slot, value, saved.capturedAt);
      if (!unlocked(owner) || active !== session) return;
      await transaction('downloads', 'readwrite', store => {
        const latest = store.get([owner, slot]);
        latest.onsuccess = () => {
          if (latest.result?.id === saved.id && latest.result.seal?.digest === saved.seal?.digest) store.delete([owner, slot]);
        };
      });
    }
  }

  async function recordKey(session, request) {
    const hash = new Uint8Array(await crypto.subtle.sign('HMAC', session.index, encode(request)));
    return Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
  }

  async function read(owner, request) {
    if (!unlocked(owner)) return undefined;
    const session = active;
    const id = await recordKey(session, request);
    const record = await transaction('reads', 'readonly', store => store.get([owner, id]));
    if (!record || session !== active || !unlocked(owner)) return undefined;
    const bytes = await decrypt(session.key, record, associatedData(owner, 'read', id));
    if (session !== active || !unlocked(owner)) return undefined;
    return JSON.parse(decode(bytes));
  }

  function stripReceipt(field, data) {
    if (field === 'receiptUrl' && !/^\/api\/storage\/receipts\/[A-Za-z0-9._/-]+$/.test(data || '')) return null;
    return data;
  }

  async function save(owner, request, value, capturedAt) {
    if (!unlocked(owner)) return;
    const session = active;
    const id = await recordKey(session, request);
    const bytes = encode(JSON.stringify(value, stripReceipt));
    if (bytes.length > MAX_SNAPSHOT_BYTES) throw new Error('This view is too large to save for offline use.');
    const payload = await encrypt(session.key, bytes, associatedData(owner, 'read', id));
    if (session !== active || !unlocked(owner)) return;
    await transaction('reads', 'readwrite', store => {
      const put = () => {
        if (session !== active || !unlocked(owner)) return;
        store.put({ ...payload, owner, savedAt: capturedAt ?? Date.now() }, [owner, id]);
        const index = store.index('ownerSaved');
        const range = IDBKeyRange.bound([owner, 0], [owner, Number.MAX_SAFE_INTEGER]);
        const count = index.count(range);
        count.onsuccess = () => {
          let excess = count.result - CACHE_LIMIT;
          if (excess <= 0) return;
          const oldest = index.openKeyCursor(range);
          oldest.onsuccess = () => {
            if (!oldest.result) return;
            store.delete(oldest.result.primaryKey);
            if (--excess > 0) oldest.result.continue();
          };
        };
      };
      if (capturedAt == null) put();
      else {
        const old = store.get([owner, id]);
        old.onsuccess = () => { if (!(old.result?.savedAt > capturedAt)) put(); };
      }
    });
  }

  async function remove(owner, request, capturedAt) {
    if (!unlocked(owner)) return;
    const session = active;
    const id = await recordKey(session, request);
    if (session !== active || !unlocked(owner)) return;
    await transaction('reads', 'readwrite', store => {
      if (capturedAt == null) return store.delete([owner, id]);
      const old = store.get([owner, id]);
      old.onsuccess = () => { if (!(old.result?.savedAt > capturedAt)) store.delete([owner, id]); };
    });
  }

  async function state(owner, domain, apply, capturedAt) {
    if (!unlocked(owner)) throw new Error('Unlock offline storage first.');
    const session = active;
    const valid = () => session === active && unlocked(owner);
    const id = [owner, domain];
    const aad = associatedData(owner, 'state', domain);
    const access = async () => {
      const envelope = await transaction('state', 'readonly', store => store.get(id));
      const value = envelope ? JSON.parse(decode(await decrypt(session.key, envelope, aad))) : null;
      if (!valid()) throw new Error('Offline storage locked.');
      if (!apply) return value;
      if (capturedAt != null && envelope?.savedAt > capturedAt) return undefined;
      const result = apply(value);
      if (result.skip) return result.value;
      const bytes = encode(JSON.stringify(result.state));
      if (bytes.length > MAX_STATE_BYTES) throw new Error('The offline data limit was reached.');
      const payload = await encrypt(session.key, bytes, aad);
      if (!valid()) throw new Error('Offline storage locked.');
      await transaction('state', 'readwrite', store => store.put({ ...payload, savedAt: capturedAt ?? Date.now() }, id));
      return result.value;
    };
    return apply ? navigator.locks.request(`varavu-storage:${owner}:${domain}`, access) : access();
  }

  return { hasVault: async owner => !!(await vault(owner)),
    reset: owner => withVault(owner, () => reset(owner)),
    rewrap: (owner, current, next) => withVault(owner, () => rewrap(owner, current, next)),
    enable: (owner, ...args) => withVault(owner, () => enable(owner, ...args)),
    unlock: (owner, ...args) => withVault(owner, () => unlock(owner, ...args)),
    lock, unlocked, touch, read, save, remove, state, prepareDownload, stage, importDownloads };
}
