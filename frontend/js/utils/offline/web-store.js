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
      const request = indexedDB.open(DB_NAME, 2);
      request.onupgradeneeded = ({ oldVersion }) => {
        const db = request.result;
        if (oldVersion < 1) {
          db.createObjectStore('vaults');
          const reads = db.createObjectStore('reads');
          reads.createIndex('ownerSaved', ['owner', 'savedAt']);
        }
        db.createObjectStore('state');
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

  async function activate(owner, epoch, secret, expiresAt) {
    const key = await crypto.subtle.importKey('raw', secret.slice(0, 32), 'AES-GCM', false, ['encrypt', 'decrypt']);
    const index = await crypto.subtle.importKey('raw', secret.slice(32), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    check(owner, epoch);
    active = { owner, key, index, expiresAt };
    touch();
  }

  async function enable(owner, passphrase, verifyOnline) {
    const epoch = ++generation;
    check(owner, epoch);
    if (passphrase.length < 12) throw new Error('Use an offline passphrase of at least 12 characters.');
    const salt = random(16);
    const wrappingKey = await keyFromPassphrase(passphrase, salt);
    const verifiedAt = await verifyOnline();
    check(owner, epoch);
    const secret = random(64);
    try {
      const wrapped = await encrypt(wrappingKey, secret, associatedData(owner, 'vault', verifiedAt));
      check(owner, epoch);
      // add prevents replacing an existing vault from a second tab.
      await transaction('vaults', 'readwrite', store => store.add({ salt, wrapped, verifiedAt }, owner));
      await activate(owner, epoch, secret, verifiedAt + MAX_OFFLINE_MS);
    } finally {
      secret.fill(0);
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
      throw new Error('Could not unlock offline storage. Check your passphrase.');
    }
    try {
      let verifiedAt = record.verifiedAt;
      const onlineTime = await verifyOnline();
      check(owner, epoch);
      if (onlineTime) {
        verifiedAt = onlineTime;
        const wrapped = await encrypt(wrappingKey, secret, associatedData(owner, 'vault', verifiedAt));
        check(owner, epoch);
        await transaction('vaults', 'readwrite', store => store.put({ ...record, verifiedAt, wrapped }, owner));
      }
      if (Date.now() < verifiedAt || Date.now() >= verifiedAt + MAX_OFFLINE_MS) {
        throw new Error('Sign in online to renew offline access.');
      }
      await activate(owner, epoch, secret, verifiedAt + MAX_OFFLINE_MS);
    } finally {
      secret.fill(0);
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

  async function save(owner, request, value) {
    if (!unlocked(owner)) return;
    const session = active;
    const id = await recordKey(session, request);
    const bytes = encode(JSON.stringify(value, (field, data) => {
      if (field === 'receiptUrl' && !/^\/api\/storage\/receipts\/[A-Za-z0-9._/-]+$/.test(data || '')) return null;
      return data;
    }));
    if (bytes.length > MAX_SNAPSHOT_BYTES) throw new Error('This view is too large to save for offline use.');
    const payload = await encrypt(session.key, bytes, associatedData(owner, 'read', id));
    if (session !== active || !unlocked(owner)) return;
    await transaction('reads', 'readwrite', store => {
      store.put({ ...payload, owner, savedAt: Date.now() }, [owner, id]);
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
    });
  }

  async function remove(owner, request) {
    if (!unlocked(owner)) return;
    const session = active;
    const id = await recordKey(session, request);
    if (session !== active || !unlocked(owner)) return;
    await transaction('reads', 'readwrite', store => store.delete([owner, id]));
  }

  async function state(owner, domain, apply) {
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
      const result = apply(value);
      const bytes = encode(JSON.stringify(result.state));
      if (bytes.length > MAX_STATE_BYTES) throw new Error('The offline data limit was reached.');
      const payload = await encrypt(session.key, bytes, aad);
      if (!valid()) throw new Error('Offline storage locked.');
      await transaction('state', 'readwrite', store => store.put(payload, id));
      return result.value;
    };
    return apply ? navigator.locks.request(`varavu-storage:${owner}:${domain}`, access) : access();
  }

  return { hasVault: async owner => !!(await vault(owner)), enable, unlock, lock, unlocked, touch, read, save, remove, state };
}
