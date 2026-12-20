let database

async function useStore(mode, operation) {
  database ||= new Promise((resolve, reject) => {
    const request = indexedDB.open('ipatool-account-backup', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('settings')
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  }).catch(error => {
    database = null
    throw error
  })
  const db = await database
  return new Promise((resolve, reject) => {
    const transaction = db.transaction('settings', mode)
    const request = operation(transaction.objectStore('settings'))
    transaction.oncomplete = () => resolve(request.result)
    transaction.onabort = () => reject(transaction.error)
  })
}

export function readBackupSetting(key) {
  return useStore('readonly', store => store.get(key))
}

export function writeBackupSetting(key, value) {
  return useStore('readwrite', store => store.put(value, key))
}
