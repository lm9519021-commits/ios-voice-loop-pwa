/**
 * db.js
 * 纯本地离线 IndexedDB 存储层（零外部依赖）
 * 每条录音都是一个独立的循环提醒任务，独立持久化保存：
 * - id, name, createdAt, duration, mimeType, size, audioBuffer
 * - intervalSeconds（该条专属循环间隔秒数）
 * - orderMode（该条专属循环顺序：'play-first' | 'wait-first'）
 * - enabled（该条开关状态：boolean）
 */
(function (global) {
  'use strict';

  const DB_NAME = 'IOSVoiceLoopReminderDB';
  const DB_VERSION = 1;
  const STORE_RECORDINGS = 'recordings';

  let dbInstancePromise = null;

  function normalizeRecord(rec) {
    if (!rec) return rec;
    return Object.assign({}, rec, {
      note: typeof rec.note === 'string' ? rec.note : '',
      intervalSeconds:
        typeof rec.intervalSeconds === 'number' && rec.intervalSeconds >= 1
          ? Math.round(rec.intervalSeconds)
          : 60,
      orderMode: rec.orderMode === 'wait-first' ? 'wait-first' : 'play-first',
      enabled: Boolean(rec.enabled)
    });
  }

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
   * 获取全部录音提醒记录（按创建时间倒序，自动兼容旧版数据补齐独立配置字段）
   */
  async function getAllRecordings() {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_RECORDINGS, 'readonly');
      const store = tx.objectStore(STORE_RECORDINGS);
      const req = store.getAll();

      req.onsuccess = () => {
        const list = (Array.isArray(req.result) ? req.result : []).map(normalizeRecord);
        list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
        resolve(list);
      };
      req.onerror = () => reject(req.error || new Error('读取录音列表失败'));
    });
  }

  /**
   * 根据 ID 获取单条录音提醒
   */
  async function getRecording(id) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_RECORDINGS, 'readonly');
      const store = tx.objectStore(STORE_RECORDINGS);
      const req = store.get(id);

      req.onsuccess = () => resolve(req.result ? normalizeRecord(req.result) : null);
      req.onerror = () => reject(req.error || new Error('读取录音数据失败'));
    });
  }

  /**
   * 新增或保存一条录音提醒记录
   */
  async function saveRecording(record) {
    const db = await openDB();
    const normalized = normalizeRecord(record);
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_RECORDINGS, 'readwrite');
      const store = tx.objectStore(STORE_RECORDINGS);
      store.put(normalized);

      tx.oncomplete = () => resolve(normalized);
      tx.onerror = () => reject(tx.error || new Error('保存录音到本地数据库失败'));
      tx.onabort = () => reject(tx.error || new Error('保存录音事务被中断'));
    });
  }

  /**
   * 局部更新指定录音的元数据（名称、独立间隔、独立循环顺序、开关状态等）
   */
  async function updateRecordingFields(id, patch) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_RECORDINGS, 'readwrite');
      const store = tx.objectStore(STORE_RECORDINGS);
      const getReq = store.get(id);
      let updated = null;

      getReq.onsuccess = () => {
        const record = getReq.result;
        if (!record) {
          reject(new Error('未找到该录音记录'));
          return;
        }
        updated = normalizeRecord(Object.assign({}, record, patch));
        store.put(updated);
      };
      getReq.onerror = () => reject(getReq.error || new Error('读取录音失败'));

      tx.oncomplete = () => resolve(updated);
      tx.onerror = () => reject(tx.error || new Error('更新录音设置失败'));
    });
  }

  /**
   * 批量更新多条录音的开关状态（例如一键全关）
   */
  async function setAllEnabled(enabledBool) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_RECORDINGS, 'readwrite');
      const store = tx.objectStore(STORE_RECORDINGS);
      const getAllReq = store.getAll();

      getAllReq.onsuccess = () => {
        const list = Array.isArray(getAllReq.result) ? getAllReq.result : [];
        for (const rec of list) {
          if (Boolean(rec.enabled) !== Boolean(enabledBool)) {
            rec.enabled = Boolean(enabledBool);
            store.put(normalizeRecord(rec));
          }
        }
      };
      getAllReq.onerror = () => reject(getAllReq.error || new Error('批量读取失败'));

      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error || new Error('批量更新开关失败'));
    });
  }

  /**
   * 重命名指定录音（兼容快捷接口）
   */
  async function renameRecording(id, newName) {
    return updateRecordingFields(id, { name: newName });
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
    updateRecordingFields,
    setAllEnabled,
    renameRecording,
    deleteRecording
  };
})(window);
