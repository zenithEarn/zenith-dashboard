/**
 * Real Durable Object namespace harness for local Node.js tests.
 * Instantiates the ACTUAL exported Durable Object class (`ReferralGiftCoordinator`)
 * from worker.js and serializes all `storage.transaction()` calls per DO ID with
 * an actor-style promise queue matching Cloudflare Durable Object single-threaded semantics.
 */
export function createDurableObjectNamespace(DOClass, { env = null, getEnv = null, onOperation = null } = {}) {
  const instances = new Map();
  const stores = new Map();
  let boundEnv = env;

  const resolveEnv = () => {
    if (typeof getEnv === 'function') return getEnv();
    return boundEnv;
  };

  function getOrCreateStorage(idKey) {
    if (stores.has(idKey)) return stores.get(idKey);
    const data = new Map();
    let tail = Promise.resolve();

    const makeTxnApi = () => ({
      async get(key) {
        if (typeof onOperation === 'function') {
          await onOperation({ op: 'get', idKey, key });
        }
        const raw = data.get(key);
        return raw === undefined ? undefined : structuredClone(raw);
      },
      async put(key, value) {
        if (typeof onOperation === 'function') {
          await onOperation({ op: 'put', idKey, key, value });
        }
        data.set(key, structuredClone(value));
      },
      async delete(key) {
        if (typeof onOperation === 'function') {
          await onOperation({ op: 'delete', idKey, key });
        }
        return data.delete(key);
      }
    });

    const storage = {
      _data: data,
      async get(key) {
        if (typeof onOperation === 'function') {
          await onOperation({ op: 'get', idKey, key });
        }
        const raw = data.get(key);
        return raw === undefined ? undefined : structuredClone(raw);
      },
      async put(key, value) {
        if (typeof onOperation === 'function') {
          await onOperation({ op: 'put', idKey, key, value });
        }
        data.set(key, structuredClone(value));
      },
      async delete(key) {
        if (typeof onOperation === 'function') {
          await onOperation({ op: 'delete', idKey, key });
        }
        return data.delete(key);
      },
      transaction(fn) {
        const snapshot = new Map();
        const run = async () => {
          for (const [k, v] of data.entries()) {
            snapshot.set(k, structuredClone(v));
          }
          try {
            return await fn(makeTxnApi());
          } catch (err) {
            data.clear();
            for (const [k, v] of snapshot.entries()) {
              data.set(k, v);
            }
            throw err;
          }
        };
        const p = tail.then(run, run);
        tail = p.catch(() => {});
        return p;
      }
    };

    stores.set(idKey, storage);
    return storage;
  }

  return {
    bindEnv(nextEnv) {
      boundEnv = nextEnv;
      for (const instance of instances.values()) {
        instance.env = nextEnv;
      }
      return this;
    },
    idFromName(name) {
      return {
        name: String(name),
        toString() {
          return String(name);
        }
      };
    },
    get(id) {
      const idKey = typeof id === 'string' ? id : String(id?.name ?? id);
      const currentEnv = resolveEnv();
      if (!instances.has(idKey)) {
        const storage = getOrCreateStorage(idKey);
        const state = { id, storage };
        instances.set(idKey, new DOClass(state, currentEnv));
      } else if (currentEnv && instances.get(idKey).env !== currentEnv) {
        instances.get(idKey).env = currentEnv;
      }
      const instance = instances.get(idKey);
      return {
        fetch(request) {
          return instance.fetch(request);
        }
      };
    },
    _inspect(name) {
      const storage = stores.get(String(name));
      return storage ? Object.fromEntries([...storage._data.entries()].map(([k, v]) => [k, structuredClone(v)])) : null;
    },
    _seedRaw(name, key, value) {
      const storage = getOrCreateStorage(String(name));
      storage._data.set(key, structuredClone(value));
    },
    _deleteRaw(name, key) {
      const storage = getOrCreateStorage(String(name));
      storage._data.delete(key);
    }
  };
}
