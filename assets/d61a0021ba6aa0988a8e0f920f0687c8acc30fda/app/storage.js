import { localBookFileKey } from "./audiobooks.js";

// Clear a failed or closed connection so a later retry can reopen it.
function databaseOpener(name, upgrade) {
  let connection;
  return function open() {
    if (!connection) {
      connection = new Promise((resolve, reject) => {
        const request = indexedDB.open(name, 1);
        request.onupgradeneeded = () => upgrade(request.result, request.transaction);
        request.onsuccess = () => {
          const db = request.result;
          db.onversionchange = () => { db.close(); connection = null; };
          db.onclose = () => { connection = null; };
          resolve(db);
        };
        request.onerror = () => reject(request.error);
      }).catch((error) => {
        connection = null;
        throw error;
      });
    }
    return connection;
  };
}

const scanArchiveDb = databaseOpener("sehen-scan-archive", (db) => {
  const documents = db.createObjectStore("documents", { keyPath: "id" });
  documents.createIndex("recent", ["createdAt", "id", "title", "pageCount"]);
  db.createObjectStore("audio");
});

const openLocalBookDatabase = databaseOpener("sehen-audiobooks-v1", (db) => {
  const files = db.createObjectStore("files", { keyPath: "key" });
  files.createIndex("bookId", "bookId", { unique: false });
});

async function scanArchiveTransaction(mode, run) {
  const db = await scanArchiveDb();
  const tx = db.transaction(["documents", "audio"], mode);
  let request;
  try {
    request = run(tx.objectStore("documents"), tx.objectStore("audio"));
  } catch (error) {
    tx.abort();
    throw error;
  }
  await transactionFinished(tx);
  return request?.result;
}

const databaseRequest = (request) =>
  new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
const transactionFinished = (transaction) =>
  new Promise((resolve, reject) => {
    transaction.oncomplete = resolve;
    // A request error bubbles before the transaction has its error. Wait for the final outcome.
    transaction.onabort = () =>
      reject(transaction.error || new Error("Speichern wurde abgebrochen."));
  });
async function localBookFile(book, path) {
  const database = await openLocalBookDatabase(),
    transaction = database.transaction("files", "readonly");
  return databaseRequest(
    transaction.objectStore("files").get(localBookFileKey(book, path)),
  );
}
async function localBookKeys(book) {
  const database = await openLocalBookDatabase(),
    transaction = database.transaction("files", "readonly");
  return databaseRequest(transaction.objectStore("files").index("bookId").getAllKeys(IDBKeyRange.only(book.id)));
}
async function storeLocalBookFile(book, path, blob, receipt) {
  const database = await openLocalBookDatabase(),
    transaction = database.transaction("files", "readwrite");
  transaction.objectStore("files").put({
    key: localBookFileKey(book, path),
    bookId: book.id,
    path,
    size: blob.size,
    blob,
    eTag: receipt,
    storedAt: new Date().toISOString(),
  });
  await transactionFinished(transaction);
}
async function deleteLocalBookFiles(book) {
  const database = await openLocalBookDatabase(),
    transaction = database.transaction("files", "readwrite"),
    store = transaction.objectStore("files"),
    keys = store.index("bookId").getAllKeys(IDBKeyRange.only(book.id));
  // Schedule all deletes inside the active IDB callback, including on Safari.
  keys.onsuccess = () => keys.result.forEach((key) => store.delete(key));
  await transactionFinished(transaction);
}

export {
  scanArchiveDb, openLocalBookDatabase, transactionFinished, scanArchiveTransaction,
  localBookFile, localBookKeys, storeLocalBookFile, deleteLocalBookFiles
};
