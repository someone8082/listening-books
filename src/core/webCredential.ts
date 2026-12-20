// 浏览器没有 Android Keystore。不可导出的密钥只保护静态数据，不能抵御同源脚本。
interface Entry { key: CryptoKey; iv: Uint8Array<ArrayBuffer>; sealed: ArrayBuffer }

export async function webCredential(ref: string, value?: string | null): Promise<string | null> {
  const additionalData = new TextEncoder().encode(ref);
  let entry: Entry | undefined;
  if (typeof value === 'string') {
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, key, new TextEncoder().encode(value));
    entry = { key, iv, sealed };
  }
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('qinggu_credentials', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('entries');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
  try {
    const found = await new Promise<Entry | undefined>((resolve, reject) => {
      const tx = db.transaction('entries', value === undefined ? 'readonly' : 'readwrite');
      const store = tx.objectStore('entries');
      const read = value === undefined ? store.get(ref) : undefined;
      if (entry) store.put(entry, ref);
      if (value === null) store.delete(ref);
      tx.oncomplete = () => resolve(read?.result);
      tx.onabort = () => reject(tx.error);
    });
    if (!found) return null;
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: found.iv, additionalData }, found.key, found.sealed);
    return new TextDecoder().decode(plain);
  } finally {
    db.close();
  }
}
