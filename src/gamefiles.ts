// The game files the game page plays from, kept in the browser's own storage (IndexedDB) after they are read out of the
// player's disc image once. They never leave the computer.

const DB = "nsf-engine-game";
const STORE = "files";

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error ?? new Error("storage refused the files"));
  });
}

/** The stored files' names (upper case), or an empty list. */
export async function storedNames(): Promise<string[]> {
  try {
    const db = await open();
    const req = db.transaction(STORE).objectStore(STORE).getAllKeys();
    return await new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result.map(String));
      req.onerror = () => reject(req.error);
    });
  } catch {
    return [];
  }
}

/** One stored file's bytes, or null. */
export async function readStored(name: string): Promise<Uint8Array | null> {
  const db = await open();
  const req = db.transaction(STORE).objectStore(STORE).get(name.toUpperCase());
  const blob = await new Promise<Blob | undefined>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result as Blob | undefined);
    req.onerror = () => reject(req.error);
  });
  return blob ? new Uint8Array(await blob.arrayBuffer()) : null;
}

/** Stores one file (replacing an older copy). */
export async function store(name: string, data: Uint8Array): Promise<void> {
  const db = await open();
  const tx = db.transaction(STORE, "readwrite");
  tx.objectStore(STORE).put(new Blob([data.slice()]), name.toUpperCase());
  await done(tx);
}

/** Removes every stored file. */
export async function forget(): Promise<void> {
  const db = await open();
  const tx = db.transaction(STORE, "readwrite");
  tx.objectStore(STORE).clear();
  await done(tx);
}

/** Asks the browser not to clear the files when space runs low (some browsers ask the player, most decide alone). */
export async function keepStored(): Promise<void> {
  try {
    await navigator.storage?.persist?.();
  } catch {
    // not offered: the files stay until the browser needs the space
  }
}
