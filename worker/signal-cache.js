// In-memory cache for Baileys' Signal keys (makeCacheableSignalKeyStore), so an
// active chat's sessions are not downloaded from Postgres again and again.
//
// Not @cacheable/node-cache: with maxKeys set, that library throws once it is
// full, even when overwriting a key it already holds. Baileys writes the cache
// before the database, so a full cache would lose key updates and break
// decryption. This one drops the least recently used key instead, which only
// costs a database read later. It also has no timer, so a cache left behind by
// a reconnect can be garbage collected.
class SignalKeyCache {
  constructor({ ttlMs, maxKeys, now = Date.now }) {
    this.ttlMs = ttlMs;
    this.maxKeys = maxKeys;
    this.now = now;
    this.entries = new Map(); // oldest use first
  }

  get(key) {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    if (entry.expiresAt <= this.now()) return undefined;
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key, value) {
    this.entries.delete(key);
    this.entries.set(key, { value, expiresAt: this.now() + this.ttlMs });
    while (this.entries.size > this.maxKeys) {
      this.entries.delete(this.entries.keys().next().value);
    }
    return true;
  }

  del(key) {
    return this.entries.delete(key) ? 1 : 0;
  }

  flushAll() {
    this.entries.clear();
  }
}

module.exports = { SignalKeyCache };
