/**
 * db.js
 * 纯本地离线 IndexedDB 存储层（零外部依赖）
 * 将录音以 ArrayBuffer + 元数据持久化保存，避免部分 iOS WebKit 版本直接存 Blob 的跨会话兼容隐患。
 */
(function (global) {
  'use strict';

  const DB_NAME = 'IOSVoiceLoopReminderDB';
  const DB_VERSION = 1;
  const STORE_RECORDINGS = 'recordings';

  let dbInstancePromise = null;

  function openDB() {
    if (dbInstancePromise) return dbInstancePromise;

    dbInstancePromise = new Promise((resolve, reject) => {
      if (!global.indexedDB) {
        reject(new Error('当前浏览器不支持 IndexedDB 本地数据库'));
        return;
      }

      const request = global.indexedDB.open(DB_NAME, DB_VERSION);

      request.onupgradeneeded = (event) => {
        const db = event.target.result;
        if (!db.objectStoreNames.contains(STORE_RECORDINGS)) {
          const store = db.createObjectStore(STORE_RECORDINGS, { keyPath: 'id' });
          store.createIndex('createdAt', 'createdAt', { unique: false });
        }
      };

      request.onsuccess = (event) => {
        const db = event.target.result;
        db.onversionchange = () => {
          db.close();
          dbInstancePromise = null;
        };
        resolve(db);
      };

      request.onerror = () => {
        dbInstancePromise = null;
        reject(request.error || new Error('打开本地数据库失败'));
      };

      request.onblocked = () => {
        dbInstancePromise = null;
        reject(new Error('本地数据库连接被阻塞，请关闭其他标签页后重试'));
      };
    });

    return dbInstancePromise;
  }

  /**
   * 获取全部录音记录（按创建时间倒序：最新录制排在最前）
   */
  async function getAllRecordings() {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_RECORDINGS, 'readonly');
      const store = tx.objectStore(STORE_RECORDINGS);
      const req = store.getAll();

      req.onsuccess = () => {
        const list = Array.isArray(req.result) ? req.result : [];
        list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
        resolve(list);
      };
      req.onerror = () => reject(req.error || new Error('读取录音列表失败'));
    });
  }

  /**
   * 根据 ID 获取单条录音
   */
  async function getRecording(id) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_RECORDINGS, 'readonly');
      const store = tx.objectStore(STORE_RECORDINGS);
      const req = store.get(id);

      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error || new Error('读取录音数据失败'));
    });
  }

  /**
   * 新增或覆盖保存一条录音记录
   * @param {Object} record - { id, name, createdAt, duration, mimeType, size, audioBuffer }
   */
  async function saveRecording(record) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_RECORDINGS, 'readwrite');
      const store = tx.objectStore(STORE_RECORDINGS);
      store.put(record);

      tx.oncomplete = () => resolve(record);
      tx.onerror = () => reject(tx.error || new Error('保存录音到本地数据库失败'));
      tx.onabort = () => reject(tx.error || new Error('保存录音事务被中断'));
    });
  }

  /**
   * 重命名指定录音
   */
  async function renameRecording(id, newName) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_RECORDINGS, 'readwrite');
      const store = tx.objectStore(STORE_RECORDINGS);
      const getReq = store.get(id);

      getReq.onsuccess = () => {
        const record = getReq.result;
        if (!record) {
          reject(new Error('未找到该录音记录'));
          return;
        }
        record.name = newName;
        store.put(record);
      };
      getReq.onerror = () => reject(getReq.error || new Error('读取待重命名录音失败'));

      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error || new Error('重命名保存失败'));
    });
  }

  /**
   * 删除指定录音
   */
  async function deleteRecording(id) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_RECORDINGS, 'readwrite');
      const store = tx.objectStore(STORE_RECORDINGS);
      store.delete(id);

      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error || new Error('删除录音失败'));
    });
  }

  global.VoiceDB = {
    openDB,
    getAllRecordings,
    getRecording,
    saveRecording,
    renameRecording,
    deleteRecording
  };
})(window);
