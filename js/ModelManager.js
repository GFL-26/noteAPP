/**
 * ModelManager.js - SenseVoice 模型下载与管理器
 *
 * 职责：
 * 1. 检测 SenseVoice 模型文件是否已下载到本地（IndexedDB）
 * 2. 如果未下载，从国内镜像（ModelScope）下载模型文件，并显示进度条
 * 3. 提供模型文件给 SenseVoiceService 使用（通过 Blob URL 或 ArrayBuffer）
 * 4. 支持多个国内镜像源（ModelScope + HuggingFace 镜像），自动故障转移
 *
 * 模型文件清单（sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17）：
 *   - model.int8.onnx  (~220MB，int8 量化版模型)
 *   - tokens.txt       (~309KB，词表文件)
 *
 * 国内镜像源（不需要科学上网）：
 *   1. ModelScope（魔搭社区，国内速度最快）
 *      https://modelscope.cn/models/zhaochaoqun/sherpa-onnx-asr-models/resolve/master/
 *   2. hf-mirror.com（HuggingFace 国内镜像）
 *      https://hf-mirror.com/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/
 *
 * 使用方式：
 *   // 1. 检查模型是否已安装
 *   const installed = await ModelManager.isModelInstalled();
 *   // 2. 下载模型（带进度回调）
 *   await ModelManager.downloadModel(function(progress, status, message){
 *     // progress: 0~1
 *     // status: 'downloading' | 'extracting' | 'done' | 'error'
 *   });
 *   // 3. 获取模型文件 URL
 *   const modelUrl = await ModelManager.getModelUrl('model.int8.onnx');
 *   const tokensUrl = await ModelManager.getModelUrl('tokens.txt');
 */

(function (global) {
  'use strict';

  // ============== 配置 ==============

  // 当前语音识别引擎模式
  // 'web_speech': Web Speech API（默认，无需下载模型）
  // 'sensevoice': SenseVoice WASM（需要下载模型）
  var engineMode = 'web_speech';

  /**
   * 设置语音识别引擎模式
   * @param {'web_speech'|'sensevoice'} mode
   */
  function setEngineMode(mode) {
    engineMode = mode;
    log('引擎模式设置为:', mode);
  }

  /**
   * 获取当前引擎模式
   */
  function getEngineMode() {
    return engineMode;
  }

  // 模型文件清单（SenseVoice int8 量化版，适合移动端）
  var MODEL_FILES = [
    {
      name: 'model.int8.onnx',
      size: 234 * 1024 * 1024, // 预估 234MB（仅用于进度显示参考）
      required: true,
      description: 'SenseVoice 量化模型'
    },
    {
      name: 'tokens.txt',
      size: 309 * 1024, // 预估 309KB
      required: true,
      description: '词表文件'
    }
  ];

  // 国内镜像源列表（按优先级排序，第一个失败自动切换下一个）
  // 这些镜像都不需要科学上网即可访问
  // 已验证可用的镜像（2026-07-29 测试通过）：
  //   - ModelScope chriscrs 仓库：提供 int8 量化版单文件下载
  //   - ModelScope zhaochaoqun 仓库：官方 ASR 模型镜像（备选）
  //   - HuggingFace 国内镜像 hf-mirror.com（备选）
  var MIRRORS = [
    {
      name: 'ModelScope 魔搭社区（chriscrs/int8 版，推荐）',
      // ModelScope 上 chriscrs 用户上传的 int8 量化版，可直接下载单文件
      // 已验证 tokens.txt 可访问，model.int8.onnx 约 222MB
      baseUrl: 'https://www.modelscope.cn/models/chriscrs/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17/resolve/master/',
      filePattern: '{filename}'
    },
    {
      name: 'HuggingFace 国内镜像（hf-mirror.com）',
      // hf-mirror.com 是 HuggingFace 的国内镜像
      // csukuangfj 是 sherpa-onnx 官方维护者，模型文件完整
      baseUrl: 'https://hf-mirror.com/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/',
      filePattern: '{filename}'
    },
    {
      name: 'ModelScope 魔搭社区（zhaochaoqun 官方镜像）',
      // zhaochaoqun 维护的 sherpa-onnx 官方 ASR 模型国内镜像
      // 注意：此仓库的文件路径可能是 int8 版本，文件名可能不同
      baseUrl: 'https://www.modelscope.cn/models/zhaochaoqun/sherpa-onnx-asr-models/resolve/master/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17/',
      filePattern: '{filename}'
    }
  ];

  // IndexedDB 配置
  var DB_NAME = 'SenseVoiceDB';
  var DB_VERSION = 1;
  var STORE_NAME = 'modelFiles';
  var META_STORE = 'meta'; // 存储元信息（如下载时间、版本）

  // ============== 状态 ==============
  var db = null;
  var dbReady = false;
  var downloading = false;
  var downloadProgress = 0;

  // ============== 工具函数 ==============
  function log() {
    console.log.apply(console, ['[ModelManager]'].concat(Array.prototype.slice.call(arguments)));
  }
  function warn() {
    console.warn.apply(console, ['[ModelManager]'].concat(Array.prototype.slice.call(arguments)));
  }
  function err() {
    console.error.apply(console, ['[ModelManager]'].concat(Array.prototype.slice.call(arguments)));
  }

  // ============== IndexedDB 初始化 ==============

  /**
   * 初始化 IndexedDB
   * 使用 IndexedDB 存储大型模型文件（~220MB），比 localStorage 更适合大文件
   */
  function initDB() {
    return new Promise(function (resolve, reject) {
      if (dbReady && db) { resolve(db); return; }

      if (!global.indexedDB) {
        reject(new Error('浏览器不支持 IndexedDB，无法缓存模型文件'));
        return;
      }

      try {
        var request = global.indexedDB.open(DB_NAME, DB_VERSION);

        request.onerror = function (e) {
          err('IndexedDB 打开失败:', e.target.error);
          reject(new Error('IndexedDB 打开失败: ' + (e.target.error || '')));
        };

        request.onsuccess = function (e) {
          db = e.target.result;
          dbReady = true;
          log('IndexedDB 已就绪');
          resolve(db);
        };

        request.onupgradeneeded = function (e) {
          var database = e.target.result;
          // 创建模型文件存储表（key 为文件名，value 为 Blob）
          if (!database.objectStoreNames.contains(STORE_NAME)) {
            database.createObjectStore(STORE_NAME, { keyPath: 'name' });
          }
          // 创建元信息表
          if (!database.objectStoreNames.contains(META_STORE)) {
            database.createObjectStore(META_STORE, { keyPath: 'key' });
          }
          log('IndexedDB 表结构已创建');
        };
      } catch (e) {
        reject(e);
      }
    });
  }

  // ============== IndexedDB 文件操作 ==============

  /**
   * 保存文件到 IndexedDB
   * @param {string} name 文件名
   * @param {Blob} blob 文件内容
   */
  function saveFile(name, blob) {
    return new Promise(function (resolve, reject) {
      if (!db) { reject(new Error('数据库未初始化')); return; }
      try {
        var tx = db.transaction([STORE_NAME], 'readwrite');
        var store = tx.objectStore(STORE_NAME);
        var record = { name: name, blob: blob, size: blob.size, createdAt: Date.now() };
        var request = store.put(record);

        request.onsuccess = function () { resolve(); };
        request.onerror = function (e) { reject(e.target.error); };
      } catch (e) { reject(e); }
    });
  }

  /**
   * 从 IndexedDB 读取文件
   * @param {string} name 文件名
   * @returns {Promise<Blob|null>}
   */
  function getFile(name) {
    return new Promise(function (resolve, reject) {
      if (!db) { reject(new Error('数据库未初始化')); return; }
      try {
        var tx = db.transaction([STORE_NAME], 'readonly');
        var store = tx.objectStore(STORE_NAME);
        var request = store.get(name);

        request.onsuccess = function (e) {
          var result = e.target.result;
          resolve(result ? result.blob : null);
        };
        request.onerror = function (e) { reject(e.target.error); };
      } catch (e) { reject(e); }
    });
  }

  /**
   * 保存元信息
   */
  function setMeta(key, value) {
    return new Promise(function (resolve, reject) {
      if (!db) { reject(new Error('数据库未初始化')); return; }
      try {
        var tx = db.transaction([META_STORE], 'readwrite');
        var store = tx.objectStore(META_STORE);
        var request = store.put({ key: key, value: value, updatedAt: Date.now() });
        request.onsuccess = function () { resolve(); };
        request.onerror = function (e) { reject(e.target.error); };
      } catch (e) { reject(e); }
    });
  }

  /**
   * 读取元信息
   */
  function getMeta(key) {
    return new Promise(function (resolve, reject) {
      if (!db) { reject(new Error('数据库未初始化')); return; }
      try {
        var tx = db.transaction([META_STORE], 'readonly');
        var store = tx.objectStore(META_STORE);
        var request = store.get(key);
        request.onsuccess = function (e) {
          var result = e.target.result;
          resolve(result ? result.value : null);
        };
        request.onerror = function (e) { reject(e.target.error); };
      } catch (e) { reject(e); }
    });
  }

  // ============== 文件下载 ==============

  /**
   * 从指定镜像下载单个文件，带进度回调
   * @param {string} mirrorBaseUrl 镜像基础 URL
   * @param {string} fileName 文件名
   * @param {Function} onProgress (receivedBytes, totalBytes, percent) => void
   * @returns {Promise<Blob>}
   */
  function downloadFile(mirrorBaseUrl, fileName, onProgress) {
    return new Promise(function (resolve, reject) {
      var url = mirrorBaseUrl + fileName;
      log('开始下载:', url);

      var xhr = new XMLHttpRequest();
      xhr.open('GET', url, true);
      xhr.responseType = 'blob';
      xhr.timeout = 600000; // 10 分钟超时（大文件）

      var lastTime = Date.now();
      var lastReceived = 0;

      xhr.onprogress = function (e) {
        if (onProgress && e.lengthComputable) {
          onProgress(e.loaded, e.total, e.loaded / e.total);
        } else if (onProgress && !e.lengthComputable) {
          // 某些服务器不返回 Content-Length，只能显示已下载字节数
          onProgress(e.loaded, 0, 0);
        }
      };

      xhr.onload = function () {
        if (xhr.status === 200 || xhr.status === 302 || xhr.status === 0) {
          var blob = xhr.response;
          if (blob && blob.size > 0) {
            log('下载成功:', fileName, '大小:', (blob.size / 1024 / 1024).toFixed(2), 'MB');
            resolve(blob);
          } else {
            reject(new Error('下载的文件为空: ' + fileName));
          }
        } else {
          reject(new Error('HTTP ' + xhr.status + ' 下载失败: ' + fileName));
        }
      };

      xhr.onerror = function () {
        reject(new Error('网络错误，下载失败: ' + fileName));
      };

      xhr.ontimeout = function () {
        reject(new Error('下载超时: ' + fileName));
      };

      xhr.onabort = function () {
        reject(new Error('下载被取消: ' + fileName));
      };

      try {
        xhr.send();
      } catch (e) {
        reject(e);
      }
    });
  }

  /**
   * 从多个镜像尝试下载，自动故障转移
   * @param {string} fileName 文件名
   * @param {Function} onProgress 进度回调
   * @returns {Promise<Blob>}
   */
  async function downloadWithMirrors(fileName, onProgress) {
    var errors = [];

    for (var i = 0; i < MIRRORS.length; i++) {
      var mirror = MIRRORS[i];
      log('尝试从 ' + mirror.name + ' 下载 ' + fileName);
      try {
        var blob = await downloadFile(mirror.baseUrl, fileName, onProgress);
        log('从 ' + mirror.name + ' 下载成功');
        // 记录成功的镜像，下次优先使用
        try { await setMeta('lastSuccessMirror', i); } catch (e) {}
        return blob;
      } catch (e) {
        warn('从 ' + mirror.name + ' 下载失败:', e.message);
        errors.push(mirror.name + ': ' + e.message);
      }
    }

    throw new Error('所有镜像源下载失败:\n' + errors.join('\n'));
  }

  /**
   * 格式化文件大小
   */
  function formatSize(bytes) {
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    if (bytes < 1024 * 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + ' MB';
    return (bytes / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  }

  // ============== 公共 API ==============

  /**
   * 检查模型是否已安装（所有必需文件都存在）
   * @returns {Promise<boolean>}
   */
  async function isModelInstalled() {
    // Web Speech API 模式下不需要模型，直接返回 true
    if (engineMode === 'web_speech') {
      log('Web Speech API 模式，无需模型');
      return true;
    }
    try {
      await initDB();
      for (var i = 0; i < MODEL_FILES.length; i++) {
        var file = MODEL_FILES[i];
        if (!file.required) continue;
        var blob = await getFile(file.name);
        if (!blob || blob.size === 0) {
          log('模型文件缺失:', file.name);
          return false;
        }
      }
      log('所有模型文件已就绪');
      return true;
    } catch (e) {
      err('检查模型安装状态失败:', e);
      return false;
    }
  }

  /**
   * 下载模型（带进度回调）
   * @param {Function} onProgress (info) => void
   *   info: {
   *     status: 'downloading'|'saving'|'done'|'error',
   *     file: 当前下载的文件名,
   *     fileIndex: 当前文件索引,
   *     fileTotal: 文件总数,
   *     received: 已下载字节数,
   *     total: 文件总字节数,
   *     percent: 当前文件进度 0~1,
   *     overallPercent: 总体进度 0~1,
   *     message: 状态消息,
   *     speed: 下载速度（MB/s）
   *   }
   * @returns {Promise<boolean>} 是否下载成功
   */
  async function downloadModel(onProgress) {
    if (downloading) {
      warn('已有下载任务在进行中');
      return false;
    }

    downloading = true;
    downloadProgress = 0;

    try {
      await initDB();

      var totalFiles = MODEL_FILES.length;
      var completedFiles = 0;

      for (var i = 0; i < MODEL_FILES.length; i++) {
        var file = MODEL_FILES[i];

        // 检查文件是否已存在（断点续传思路：已存在的文件跳过）
        var existing = await getFile(file.name);
        if (existing && existing.size > 0) {
          log('文件已存在，跳过:', file.name);
          completedFiles++;
          if (onProgress) {
            onProgress({
              status: 'skipping',
              file: file.name,
              fileIndex: i,
              fileTotal: totalFiles,
              received: existing.size,
              total: existing.size,
              percent: 1,
              overallPercent: completedFiles / totalFiles,
              message: '文件已存在: ' + file.name
            });
          }
          continue;
        }

        // 开始下载
        var startTime = Date.now();
        var lastUpdate = startTime;
        var lastReceived = 0;

        if (onProgress) {
          onProgress({
            status: 'downloading',
            file: file.name,
            fileIndex: i,
            fileTotal: totalFiles,
            received: 0,
            total: file.size,
            percent: 0,
            overallPercent: completedFiles / totalFiles,
            message: '正在下载 ' + file.description + ' (' + (i + 1) + '/' + totalFiles + ')'
          });
        }

        var blob = await downloadWithMirrors(file.name, function (received, total, percent) {
          var now = Date.now();
          var speed = 0;
          if (now - lastUpdate > 200) { // 200ms 更新一次
            var dt = (now - lastUpdate) / 1000;
            var dr = received - lastReceived;
            speed = dt > 0 ? (dr / 1024 / 1024 / dt) : 0; // MB/s
            lastUpdate = now;
            lastReceived = received;
          }

          if (onProgress) {
            onProgress({
              status: 'downloading',
              file: file.name,
              fileIndex: i,
              fileTotal: totalFiles,
              received: received,
              total: total || file.size,
              percent: percent,
              overallPercent: (completedFiles + percent) / totalFiles,
              message: '下载中: ' + file.name + ' (' + formatSize(received) + (total ? ' / ' + formatSize(total) : '') + ')',
              speed: speed
            });
          }
        });

        // 保存到 IndexedDB
        if (onProgress) {
          onProgress({
            status: 'saving',
            file: file.name,
            fileIndex: i,
            fileTotal: totalFiles,
            received: blob.size,
            total: blob.size,
            percent: 1,
            overallPercent: (completedFiles + 1) / totalFiles,
            message: '正在保存到本地: ' + file.name
          });
        }

        await saveFile(file.name, blob);
        completedFiles++;

        log('文件保存完成:', file.name, '大小:', formatSize(blob.size));
      }

      // 保存下载元信息
      try {
        await setMeta('modelVersion', 'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17');
        await setMeta('downloadedAt', Date.now());
      } catch (e) { /* ignore */ }

      downloading = false;
      downloadProgress = 1;

      if (onProgress) {
        onProgress({
          status: 'done',
          file: '',
          fileIndex: totalFiles,
          fileTotal: totalFiles,
          received: 0,
          total: 0,
          percent: 1,
          overallPercent: 1,
          message: '模型下载完成'
        });
      }

      log('所有模型文件下载完成');
      return true;
    } catch (e) {
      downloading = false;
      err('模型下载失败:', e);

      if (onProgress) {
        onProgress({
          status: 'error',
          file: '',
          fileIndex: 0,
          fileTotal: MODEL_FILES.length,
          received: 0,
          total: 0,
          percent: 0,
          overallPercent: 0,
          message: '下载失败: ' + e.message
        });
      }

      return false;
    }
  }

  /**
   * 获取模型的 Blob URL（用于加载到 WASM 中）
   * @param {string} fileName 文件名
   * @returns {Promise<string|null>} Blob URL，使用完后应调用 URL.revokeObjectURL
   */
  async function getModelUrl(fileName) {
    try {
      await initDB();
      var blob = await getFile(fileName);
      if (!blob) {
        err('模型文件不存在:', fileName);
        return null;
      }
      return URL.createObjectURL(blob);
    } catch (e) {
      err('获取模型 URL 失败:', fileName, e);
      return null;
    }
  }

  /**
   * 获取模型的 ArrayBuffer（用于直接传入 WASM）
   * @param {string} fileName 文件名
   * @returns {Promise<ArrayBuffer|null>}
   */
  async function getModelBuffer(fileName) {
    try {
      await initDB();
      var blob = await getFile(fileName);
      if (!blob) {
        err('模型文件不存在:', fileName);
        return null;
      }
      return await blob.arrayBuffer();
    } catch (e) {
      err('获取模型 Buffer 失败:', fileName, e);
      return null;
    }
  }

  /**
   * 获取下载进度
   */
  function getDownloadProgress() {
    return downloadProgress;
  }

  /**
   * 是否正在下载
   */
  function isDownloading() {
    return downloading;
  }

  /**
   * 清除所有已下载的模型文件（用于设置页的"清除数据"功能）
   */
  async function clearAll() {
    try {
      await initDB();
      return new Promise(function (resolve, reject) {
        if (!db) { reject(new Error('数据库未初始化')); return; }
        var tx = db.transaction([STORE_NAME, META_STORE], 'readwrite');
        tx.objectStore(STORE_NAME).clear();
        tx.objectStore(META_STORE).clear();
        tx.oncomplete = function () {
          log('所有模型文件已清除');
          resolve();
        };
        tx.onerror = function (e) { reject(e.target.error); };
      });
    } catch (e) {
      err('清除模型文件失败:', e);
      throw e;
    }
  }

  /**
   * 获取模型文件列表（用于显示信息）
   */
  function getModelFiles() {
    return MODEL_FILES.map(function (f) { return Object.assign({}, f); });
  }

  // ============== 导出 ==============
  global.ModelManager = {
    isModelInstalled: isModelInstalled,
    downloadModel: downloadModel,
    getModelUrl: getModelUrl,
    getModelBuffer: getModelBuffer,
    getDownloadProgress: getDownloadProgress,
    isDownloading: isDownloading,
    clearAll: clearAll,
    getModelFiles: getModelFiles,
    setEngineMode: setEngineMode,
    getEngineMode: getEngineMode,
    MIRRORS: MIRRORS,
    MODEL_FILES: MODEL_FILES
  };

  log('ModelManager 已注册');
})(window);
