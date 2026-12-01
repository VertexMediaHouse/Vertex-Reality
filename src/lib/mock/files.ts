// Stand-in for Supabase Storage: file bodies live in IndexedDB (localStorage is too small for PDFs).
const DB = 'vertex-reality-crm-files'

const openDb = (name: string) =>
  new Promise<IDBDatabase>((resolve, reject) => {
    const r = indexedDB.open(name, 1)
    r.onupgradeneeded = () => r.result.createObjectStore('files')
    r.onsuccess = () => resolve(r.result)
    r.onerror = () => reject(r.error)
  })

// Carries snapshots over from the database's earlier name. The old one is deleted only once every
// file has been committed to the new one, so a failed move loses nothing and is retried on next load.
async function moveOldDb() {
  const old = (await indexedDB.databases?.() ?? []).find(d => d.name !== DB && d.name?.endsWith('-crm-files'))?.name
  if (!old) return
  const from = await openDb(old)
  const to = await openDb(DB)
  try {
    const src = from.transaction('files').objectStore('files')
    const read = <T,>(r: IDBRequest<T>) => new Promise<T>((ok, no) => { r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error) })
    const [keys, files] = await Promise.all([read(src.getAllKeys()), read(src.getAll())])
    const tx = to.transaction('files', 'readwrite')
    keys.forEach((k, i) => tx.objectStore('files').put(files[i], k))
    await new Promise<void>((ok, no) => { tx.oncomplete = () => ok(); tx.onerror = tx.onabort = () => no(tx.error) })
    indexedDB.deleteDatabase(old)
  } finally {
    from.close()
    to.close()
  }
}

let moved: Promise<void> | undefined
const open = () => (moved ??= moveOldDb().catch(e => console.error('Moving old backups failed:', e))).then(() => openDb(DB))

const run = async <T,>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest) => {
  const store = (await open()).transaction('files', mode).objectStore('files')
  return new Promise<T>((resolve, reject) => {
    const r = fn(store)
    r.onsuccess = () => resolve(r.result as T)
    r.onerror = () => reject(r.error)
  })
}

export const putFile = (key: string, file: Blob) => run<IDBValidKey>('readwrite', s => s.put(file, key))
export const listFiles = (prefix: string) =>
  run<IDBValidKey[]>('readonly', s => s.getAllKeys()).then(ks => ks.map(String).filter(k => k.startsWith(prefix)))
export const getFile = (key: string) => run<Blob | undefined>('readonly', s => s.get(key))
export const deleteFile = (key: string) => run<undefined>('readwrite', s => s.delete(key))
