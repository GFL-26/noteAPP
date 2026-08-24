/**
 * SenseVoiceService.js - 百度短语音识别（唯一语音后端）
 *
 * ===== 运行方式 =====
 * Android APK：
 *   BaiduSpeechPlugin 原生负责录音（16kHz 单声道 PCM -> WAV）、
 *   获取 access_token、发送识别请求，完全绕开 WebView CORS 限制。
 *
 * 浏览器调试：
 *   使用 MediaRecorder 录音，并通过 fetch 调用百度 API。
 *   浏览器存在 CORS 限制，仅用于开发调试，正式功能以 Android 原生通道为准。
 *
 * ===== 用户配置 =====
 *   - baidu_api_key（百度 API Key）
 *   - baidu_secret_key（百度 Secret Key）
 */

(function (global) {
  'use strict';

  // ============================================================
  // 使用统一 Logger（如果全局Logger可用则使用，否则降级）
  // ============================================================
  var _log, _warn, _err, _debug;
  if (global.Logger && global.Logger.create) {
    var L = global.Logger.create('SenseVoice');
    _log = function () { L.log.apply(L, arguments); };
    _warn = function () { L.warn.apply(L, arguments); };
    _err = function () { L.error.apply(L, arguments); };
    _debug = function () { L.debug.apply(L, arguments); };
  } else {
    _log = function () { console.log.apply(console, ['[SenseVoice]'].concat(Array.prototype.slice.call(arguments))); };
    _warn = function () { console.warn.apply(console, ['[SenseVoice]'].concat(Array.prototype.slice.call(arguments))); };
    _err = function () { console.error.apply(console, ['[SenseVoice]'].concat(Array.prototype.slice.call(arguments))); };
    _debug = _log;
  }

  // ============================================================
  // 百度API安全限制：
  //  - 短语音识别官方限制: 时长≤60s，请求体≤10MB
  //  - 3310 content len too long 触发条件: 音频数据过大或编码后的JSON body过大
  //  - 保守策略: 录音上限15秒（记账场景足够），同时限制 WAV < 5MB 才发送
  // ============================================================
  var CONFIG = {
    lang: 'zh-CN',
    // 【关键修复】录音超时从 30s 缩短到 15s
    // 记账场景单次说话一般不超过10秒，缩短可以显著降低触发3310 content len too long的概率
    timeoutMs: 15000,
    // WAV 音频安全大小上限（字节），超过则提示用户缩短录音
    // 15s * 16kHz * 16bit * 1ch = 480,000 bytes PCM = ~480KB，加WAV头约480KB
    // 留 5MB 作为安全上限（百度实际可接受远大于此）
    maxWavBytes: 5 * 1024 * 1024
  };

  var BACKEND = {
    NONE: 'none',
    BAIDU_CLOUD: 'baidu_cloud_api'
  };

  var currentBackend = BACKEND.NONE;
  var isEngineReady = false;

  var baiduIsRecording = false;
  var nativeRecorderActive = false;
  var browserMediaRecorder = null;
  var browserStream = null; // 【修复#2】保存 MediaStream 引用（在 cancel/finally 时统一停止track，解决“切换页面仍然监听麦克风”）
  var browserAudioChunks = [];
  // 关键修复: stopBaiduRecording 中使用的 Promise 控制变量
  // 增加"正在停止"标志防止重入调用导致的 resolve/reject 冲突和状态不一致
  var baiduStopping = false;
  var baiduPendingResolve = null;
  var baiduPendingReject = null;
  var baiduPartialCallback = null;
  var baiduTimer = null;
  var currentMimeType = 'audio/webm';
  // 录音开始时间戳（用于计算实际录音时长，辅助排查3310）
  var baiduRecordStartTime = 0;

  var baiduAccessToken = null;
  var baiduTokenExpireTime = 0;

  /**
   * 检测是否在原生平台上且百度语音插件可用
   * 【关键修复】使用 Capacitor 平台检测API，避免在浏览器环境下误判
   * Capacitor Web runtime也会暴露 global.Capacitor 对象，必须通过 isNativePlatform() 区分
   * @returns {boolean} 原生插件是否可用
   */
  function isNativePluginAvailable() {
    try {
      // 先检测是否在原生平台（iOS/Android）上运行
      // Capacitor.isNativePlatform() 返回 true 表示在原生APP中
      // Capacitor.Platform.OS === 'web' 表示在浏览器中
      var isNative = false;
      if (global.Capacitor) {
        if (typeof global.Capacitor.isNativePlatform === 'function') {
          isNative = global.Capacitor.isNativePlatform();
        } else if (global.Capacitor.Platform) {
          // 旧版本兼容
          isNative = (global.Capacitor.Platform.OS === 'android' || global.Capacitor.Platform.OS === 'ios');
        }
      }
      // 必须同时满足：在原生平台上 + 插件存在
      return isNative && !!(global.Capacitor && global.Capacitor.Plugins && global.Capacitor.Plugins.BaiduSpeechPlugin);
    } catch (e) {
      return false;
    }
  }

  function getNativePlugin() {
    if (!isNativePluginAvailable()) return null;
    return global.Capacitor.Plugins.BaiduSpeechPlugin;
  }

  function getBaiduConfig() {
    try {
      if (global.Database) {
        return {
          apiKey: global.Database.getSetting('baidu_api_key') || '',
          secretKey: global.Database.getSetting('baidu_secret_key') || ''
        };
      }
    } catch (e) { /* ignore */ }
    return { apiKey: '', secretKey: '' };
  }

  function isBaiduAvailable() {
    var config = getBaiduConfig();
    return !!config.apiKey && !!config.secretKey;
  }

  function inferBaiduFormat(mimeType) {
    if (!mimeType) return 'wav';
    if (mimeType.indexOf('wav') >= 0) return 'wav';
    if (mimeType.indexOf('mp4') >= 0 || mimeType.indexOf('m4a') >= 0) return 'm4a';
    if (mimeType.indexOf('pcm') >= 0) return 'pcm';
    if (mimeType.indexOf('amr') >= 0) return 'amr';
    return 'wav';
  }

  // ============== Token 管理 ==============

  async function getTokenViaNativePlugin(apiKey, secretKey) {
    var plugin = getNativePlugin();
    if (!plugin) throw new Error('原生插件不可用');

    _log('使用原生插件获取百度 Token...');
    var result = await plugin.getToken({ apiKey: apiKey, secretKey: secretKey });
    if (result && result.success && result.token) {
      baiduAccessToken = result.token;
      baiduTokenExpireTime = result.expiresAt || (Date.now() + 2592000000);
      _log('原生插件获取 Token 成功，有效期至:', new Date(baiduTokenExpireTime).toLocaleString());
      return baiduAccessToken;
    }
    throw new Error('原生插件返回 Token 格式错误');
  }

  /**
   * 通过 fetch 获取百度 Token
   * 【注意】百度API不支持CORS，浏览器环境无法直接调用
   * 此函数仅在原生环境（Android/iOS）中可用
   * @param {string} apiKey - 百度 API Key
   * @param {string} secretKey - 百度 Secret Key
   * @returns {Promise<string>} 百度 access_token
   */
  async function getTokenViaFetch(apiKey, secretKey) {
    // 【关键修复】在浏览器环境下直接抛出错误，不发起无意义的fetch请求
    if (!isNativePluginAvailable()) {
      _err('浏览器环境检测：百度API不支持CORS，无法在浏览器中直接调用');
      throw new Error('百度API不支持浏览器跨域请求。语音识别功能需在Android原生APP（Capacitor打包）中运行。');
    }

    var tokenUrl = 'https://aip.baidubce.com/oauth/2.0/token?grant_type=client_credentials' +
      '&client_id=' + encodeURIComponent(apiKey) +
      '&client_secret=' + encodeURIComponent(secretKey);

    _log('使用 fetch 获取百度 Token（原生通道）...');
    try {
      var response = await fetch(tokenUrl, { method: 'GET' });
    } catch (fetchErr) {
      // CORS 或网络错误
      var errMsg = fetchErr.message || '';
      if (errMsg.indexOf('Failed to fetch') >= 0 || errMsg.indexOf('NetworkError') >= 0 || errMsg.indexOf('CORS') >= 0) {
        _err('fetch获取Token被CORS阻止：百度API不支持浏览器跨域，请在Android原生APP中运行');
        throw new Error('百度API被浏览器CORS策略阻止。语音识别功能需在Android原生APP（Capacitor打包）中运行。');
      }
      throw fetchErr;
    }
    if (!response.ok) {
      throw new Error('百度 Token 获取失败: HTTP ' + response.status);
    }
    var data = await response.json();
    if (data.error) {
      throw new Error('百度认证失败: ' + (data.error_description || data.error));
    }

    baiduAccessToken = data.access_token;
    baiduTokenExpireTime = Date.now() + ((data.expires_in - 3600) * 1000);
    _log('fetch 获取 Token 成功，有效期至:', new Date(baiduTokenExpireTime).toLocaleString());
    return baiduAccessToken;
  }

  async function getBaiduAccessToken() {
    var now = Date.now();
    if (baiduAccessToken && now < baiduTokenExpireTime) {
      return baiduAccessToken;
    }

    var config = getBaiduConfig();
    if (!config.apiKey || !config.secretKey) {
      throw new Error('百度 API 未配置，请在设置中填写 API Key 和 Secret Key');
    }

    if (isNativePluginAvailable()) {
      try {
        return await getTokenViaNativePlugin(config.apiKey, config.secretKey);
      } catch (e) {
        _warn('原生插件获取 Token 失败，降级到 fetch:', e.message);
      }
    }

    return await getTokenViaFetch(config.apiKey, config.secretKey);
  }

  // ============== 初始化 ==============

  async function initBaiduCloud(onStatus) {
    var config = getBaiduConfig();
    if (!config.apiKey || !config.secretKey) {
      _warn('百度 API Key/Secret 未配置');
      return false;
    }

    try {
      onStatus && onStatus('loading', '正在验证百度 API 配置...');
      await getBaiduAccessToken();
      currentBackend = BACKEND.BAIDU_CLOUD;
      var nativeInfo = isNativePluginAvailable() ? '原生通道' : '浏览器通道';
      _log('百度语音识别初始化完成（' + nativeInfo + '），录音上限:', CONFIG.timeoutMs + 'ms');
      return true;
    } catch (e) {
      _warn('百度语音识别初始化失败:', e.message);
      onStatus && onStatus('error', '百度 API 连接失败: ' + e.message);
      return false;
    }
  }

  async function init(onStatus) {
    onStatus && onStatus('loading', '正在初始化百度语音识别...');
    currentBackend = BACKEND.NONE;
    isEngineReady = false;

    var ok = await initBaiduCloud(onStatus);
    if (ok) {
      isEngineReady = true;
      onStatus && onStatus('ready', '百度语音识别服务已就绪');
      return true;
    }

    isEngineReady = false;
    onStatus && onStatus('error', '百度语音识别未配置或连接失败，请在设置中检查 API Key 和 Secret Key');
    return false;
  }

  // ============== 原生录音（Android 主路径） ==============

  function startNativeRecording(onPartial) {
    var plugin = getNativePlugin();
    if (!plugin) {
      return Promise.reject(new Error('原生录音插件不可用'));
    }

    baiduPartialCallback = onPartial || null;
    nativeRecorderActive = true;

    return plugin.startRecording({}).then(function () {
      nativeRecorderActive = true;
      baiduIsRecording = true;
      baiduStopping = false;  // 重置停止标志
      baiduRecordStartTime = Date.now();  // 记录开始时间（排查3310）
      _log('原生录音启动，超时阈值:', CONFIG.timeoutMs + 'ms');
      if (baiduPartialCallback) {
        baiduPartialCallback('🎤 录音中...');
      }
      baiduTimer = setTimeout(function () {
        if (baiduIsRecording) {
          var dur = ((Date.now() - baiduRecordStartTime) / 1000).toFixed(1);
          _log('录音达到上限时长（' + dur + 's），自动停止');
          stopBaiduRecording();
        }
      }, CONFIG.timeoutMs);
    }).catch(function (e) {
      nativeRecorderActive = false;
      baiduIsRecording = false;
      baiduStopping = false;
      if (baiduPartialCallback) {
        try { baiduPartialCallback('❌ 麦克风启动失败'); } catch (ignored) {}
      }
      throw new Error('无法启动录音：' + (e && e.message ? e.message : '请检查麦克风权限'));
    });
  }

  // ============== 浏览器录音（调试降级） ==============

  function startBrowserRecording(onPartial) {
    baiduPartialCallback = onPartial || null;
    browserAudioChunks = [];

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      return Promise.reject(new Error('当前环境不支持录音（navigator.mediaDevices 不可用）'));
    }

    return navigator.mediaDevices.getUserMedia({ audio: true }).then(function (stream) {
      browserStream = stream; // 【修复#2】保存引用，供cancel/stop路径停止tracks
      var options = {};
      var mimeTypes = ['audio/wav', 'audio/x-wav', 'audio/wav;codecs=1', 'audio/mp4', 'audio/m4a'];
      var selectedMime = null;
      for (var i = 0; i < mimeTypes.length; i++) {
        if (window.MediaRecorder && MediaRecorder.isTypeSupported(mimeTypes[i])) {
          selectedMime = mimeTypes[i];
          options.mimeType = selectedMime;
          break;
        }
      }

      currentMimeType = selectedMime || 'audio/webm';
      try {
        browserMediaRecorder = new MediaRecorder(stream, options);
      } catch (e) {
        browserMediaRecorder = new MediaRecorder(stream);
        currentMimeType = browserMediaRecorder.mimeType || 'audio/webm';
      }

      browserMediaRecorder.ondataavailable = function (e) {
        if (e.data && e.data.size > 0) {
          browserAudioChunks.push(e.data);
        }
      };

      browserMediaRecorder.onstop = function () {
        var audioBlob = new Blob(browserAudioChunks, { type: currentMimeType });
        stopBrowserStreamTracks(); // 【修复#2】MediaRecorder停止后立刻停止所有音频track，避免后台残留麦克风
        sendToBaiduAPI(audioBlob);
      };

      browserMediaRecorder.start();
      baiduIsRecording = true;
      baiduStopping = false;
      baiduRecordStartTime = Date.now();
      _log('浏览器录音启动，MIME类型:', currentMimeType, '，超时阈值:', CONFIG.timeoutMs + 'ms');
      baiduTimer = setTimeout(function () {
        if (baiduIsRecording) {
          var dur = ((Date.now() - baiduRecordStartTime) / 1000).toFixed(1);
          _log('录音达到上限时长（' + dur + 's），自动停止');
          stopBaiduRecording();
        }
      }, CONFIG.timeoutMs);

      if (baiduPartialCallback) {
        baiduPartialCallback('🎤 录音中...');
      }
    }).catch(function (e) {
      baiduIsRecording = false;
      baiduStopping = false;
      stopBrowserStreamTracks(); // 失败也确保释放麦克风
      if (baiduPartialCallback) {
        try { baiduPartialCallback('❌ 麦克风权限失败'); } catch (ignored) {}
      }
      throw new Error('无法获取麦克风权限：' + (e.message || e.name || '未知错误'));
    });
  }

  // 【修复#2】通用函数：同步停止所有 browserStream 的 tracks
  function stopBrowserStreamTracks() {
    if (browserStream) {
      try {
        var tracks = browserStream.getTracks ? browserStream.getTracks() : [];
        for (var i = 0; i < tracks.length; i++) {
          try { tracks[i].stop(); } catch (e) {}
        }
      } catch (e) {}
    }
    // 也尝试从 MediaRecorder 上取 stream（兼容性）
    try {
      if (browserMediaRecorder && browserMediaRecorder.stream) {
        var tracks2 = browserMediaRecorder.stream.getTracks ? browserMediaRecorder.stream.getTracks() : [];
        for (var j = 0; j < tracks2.length; j++) {
          try { tracks2[j].stop(); } catch (e) {}
        }
      }
    } catch (e) {}
    browserStream = null;
  }

  // ============== 停止 / 识别 ==============

  /**
   * 停止录音并发起语音识别
   *
   * 【修复点】：
   *  1. 使用 baiduStopping 防重入标志：避免重复调用导致 Promise 冲突
   *     （问题 #3 停止录音逻辑的核心问题）
   *  2. 在录音结束后立即输出录音时长和音频大小：排查 3310 content len too long
   *  3. 发送前对 WAV 字节大小做校验：超过 CONFIG.maxWavBytes 直接报错
   *  4. 避免 finally 块过早清空 baiduPendingResolve，导致 cancel 无法正确 resolve
   */
  function stopBaiduRecording() {
    return new Promise(function (resolve, reject) {
      // ============================================================
      // 【关键修复 #3】停止录音逻辑重入保护
      // 如果正在停止中（上一次stop还在执行），直接通过pending回调复用，
      // 或者返回空字符串（避免创建多个并行Promise导致状态错乱）
      // ============================================================
      if (baiduStopping) {
        _warn('stopBaiduRecording: 停止中，忽略重复调用');
        resolve('');
        return;
      }
      baiduStopping = true;

      baiduPendingResolve = resolve;
      baiduPendingReject = reject;
      baiduIsRecording = false;
      if (baiduTimer) {
        clearTimeout(baiduTimer);
        baiduTimer = null;
      }

      // 计算录音时长（秒），用于日志分析
      var durationSec = 0;
      if (baiduRecordStartTime > 0) {
        durationSec = (Date.now() - baiduRecordStartTime) / 1000;
      }

      if (nativeRecorderActive) {
        nativeRecorderActive = false;
        var plugin = getNativePlugin();
        if (!plugin) {
          baiduStopping = false;
          baiduPendingResolve = null;
          baiduPendingReject = null;
          reject(new Error('原生录音插件不可用'));
          return;
        }

        plugin.stopRecording({}).then(async function (result) {
          // 检查录音数据有效性
          if (!result || !result.success || !result.audioBase64) {
            throw new Error('未获取到录音数据');
          }
          var wavLen = result.audioLength || 0;
          _log('原生录音结束，时长:', durationSec.toFixed(2) + 's', 'WAV大小:',
            (wavLen / 1024).toFixed(2) + 'KB', 'base64长度:',
            result.audioBase64.length + ' chars');

          // ============================================================
          // 【关键修复 #3 3310】录音数据过大时提前拒绝，避免百度返回 content len too long
          // CONFIG.maxWavBytes 默认为 5MB，超过则提示用户录音过长
          // ============================================================
          if (wavLen > CONFIG.maxWavBytes) {
            throw new Error('录音过长（' + (wavLen / 1024 / 1024).toFixed(2) +
              'MB），请缩短至' + (CONFIG.maxWavBytes / 1024 / 1024).toFixed(0) +
              'MB以内（约15秒）后重试');
          }
          if (durationSec < 0.3) {
            _warn('录音时长过短（' + durationSec.toFixed(2) + 's），可能无有效语音内容');
          }

          if (baiduPartialCallback) {
            baiduPartialCallback('🤖 正在识别...');
          }
          _log('→ [百度ASR阶段] 发送WAV到百度API，audioBytes='+wavLen+' format='+(result.format||'wav'));
          var text = await sendBaiduAudio(
            result.audioBase64,
            result.format || 'wav',
            wavLen
          );
          // 关键节点：百度ASR返回的最终识别文字
          _log('✅ [百度ASR阶段] 识别完成，返回文字: "'+(text||'')+'" (长度='+(text?text.length:0)+')');
          resolve(text);
        }).catch(function (e) {
          var msg = '百度语音识别失败：' + (e && e.message ? e.message : '未知错误');
          _err(msg);
          reject(new Error(msg));
        }).finally(function () {
          baiduStopping = false;
          // 注意：只有在未被 cancel 消费过的情况下才清空引用
          if (baiduPendingResolve === resolve) {
            baiduPendingResolve = null;
            baiduPendingReject = null;
          }
        });
        return;
      }

      // 浏览器录音分支
      if (browserMediaRecorder && browserMediaRecorder.state !== 'inactive') {
        try {
          _log('浏览器录音结束，时长:', durationSec.toFixed(2) + 's');
          browserMediaRecorder.stop();
          baiduStopping = false;
        } catch (e) {
          baiduStopping = false;
          resolve('');
        }
        return;
      }

      // 没有任何录音在进行
      baiduStopping = false;
      resolve('');
    });
  }

  /**
   * 取消录音（无结果返回）
   * 【修复】：
   *  - 如果此时正在 stop（baiduStopping=true），也需要resolve掉正在等待的Promise，
   *    否则上层UI（stopVoice的await）会永久挂起不返回，导致悬浮窗清理失败
   *  - 【修复 #2】调用时立即同步执行 stopBrowserStreamTracks()，
   *    确保浏览器端麦克风track被释放，避免后台仍在录音。
   */
  function cancelBaiduRecording() {
    _log('cancelBaiduRecording 调用，baiduStopping=', baiduStopping,
      'baiduIsRecording=', baiduIsRecording,
      'nativeRecorderActive=', nativeRecorderActive,
      'browserStream?', !!browserStream);
    baiduIsRecording = false;
    baiduStopping = false;  // 重置停止标志，允许后续重新录音
    if (baiduTimer) {
      clearTimeout(baiduTimer);
      baiduTimer = null;
    }

    // 【修复 #2】释放浏览器麦克风（同步执行，不依赖异步回调）
    stopBrowserStreamTracks();

    if (nativeRecorderActive) {
      nativeRecorderActive = false;
      var plugin = getNativePlugin();
      if (plugin) {
        plugin.cancelRecording({}).catch(function () { /* ignore */ });
      }
    }

    if (browserMediaRecorder) {
      try {
        browserMediaRecorder.onstop = null;
        browserMediaRecorder.onerror = null;
        if (browserMediaRecorder.state !== 'inactive') {
          browserMediaRecorder.stop();
        }
      } catch (e) { /* ignore */ }
      browserMediaRecorder = null; // 【修复#2】断开引用，防止内存/资源泄漏
    }

    browserAudioChunks = [];
    baiduPartialCallback = null;

    // ============================================================
    // 【关键修复 #3/#4】无论是否在停止中，只要有 pending 就 resolve 空串
    // 之前版本只在 baiduPendingResolve 存在时 resolve 一次，但如果 stopBaiduRecording
    // 刚完成 promise executor、还没进 finally 时调用 cancel，导致上层 await 挂起
    // ============================================================
    if (baiduPendingResolve) {
      try {
        baiduPendingResolve('');
      } catch (e) { /* ignore: Promise already resolved */ }
      baiduPendingResolve = null;
      baiduPendingReject = null;
    }
  }

  // ============================================================
  // 【设置页用】测试百度ASR连接：1)刷新配置 2)获取token 3)成功/失败回调
  // 不发起真实录音，仅验证 appId/secretKey/网络 可用
  // ============================================================
  function testBaiduConnection() {
    return new Promise(async function (resolve) {
      try {
        _log('[测试] 开始测试百度ASR连接');
        if (!isBaiduAvailable()) {
          resolve({ ok: false, message: '未配置百度 API Key / Secret Key，请先在设置中填写。' });
          return;
        }

        // 【关键检查】浏览器环境下百度API被CORS阻止，无法直接fetch
        if (!isNativePluginAvailable()) {
          _log('[测试] 浏览器环境，百度API不支持CORS，无法直接测试');
          resolve({
            ok: false,
            message: '❌ 当前为浏览器环境，百度API不允许浏览器跨域请求。测试功能需在Android原生APP中运行（Capacitor打包）。请构建APK后测试。'
          });
          return;
        }

        var t0 = Date.now();
        var token = await getBaiduAccessToken();
        var dt = Date.now() - t0;
        if (!token) {
          resolve({ ok: false, message: '获取 access_token 失败，请检查 API Key / Secret Key。' });
          return;
        }
        _log('[测试] 百度ASR连接成功，token长度=' + token.length + '，耗时=' + dt + 'ms');
        resolve({
          ok: true,
          message: '✅ 百度 ASR 连接成功！token 已获取（耗时 ' + dt + 'ms）。'
        });
      } catch (e) {
        _err('[测试] 百度ASR连接失败:', e.message || e);
        var msg = e.message || e;
        // 识别CORS错误，给出更友好的提示
        if (msg.indexOf('Failed to fetch') >= 0 || msg.indexOf('NetworkError') >= 0 || msg.indexOf('CORS') >= 0) {
          msg = '浏览器CORS阻止，请在Android APP中测试（当前走fetch通道，百度API不支持CORS）';
        }
        resolve({ ok: false, message: '❌ 连接失败：' + msg });
      }
    });
  }

  // ============== 百度 API 请求 ==============

  async function blobToBase64(blob) {
    var arrayBuffer = await blob.arrayBuffer();
    var uint8 = new Uint8Array(arrayBuffer);
    var binaryString = '';
    var chunkSize = 8192;
    for (var i = 0; i < uint8.length; i += chunkSize) {
      binaryString += String.fromCharCode.apply(null, uint8.slice(i, i + chunkSize));
    }
    return btoa(binaryString);
  }

  async function recognizeViaNativePlugin(base64Audio, audioFormat, token, audioBytes) {
    var plugin = getNativePlugin();
    if (!plugin) throw new Error('原生插件不可用');

    _log('→ [原生通道] 发送识别请求到 BaiduSpeechPlugin.recognize, size=' +
      (audioBytes ? (audioBytes / 1024).toFixed(2) + 'KB' : 'unknown') +
      ', format='+audioFormat);
    var result = await plugin.recognize({
      audioBase64: base64Audio,
      token: token,
      format: audioFormat,
      rate: 16000,
      channel: 1,
      cuid: 'noteapp_android'
    });

    if (result && result.success) {
      _log('✅ [原生通道] 百度返回文字: "'+(result.text||'')+'"');
      return result.text;
    }
    throw new Error('原生插件识别返回格式错误: '+JSON.stringify(result).slice(0,200));
  }

  async function recognizeViaFetch(base64Audio, audioFormat, token, audioBytes) {
    var apiUrl = 'https://vop.baidu.com/server_api';
    var body = {
      format: audioFormat,
      rate: 16000,
      channel: 1,
      cuid: 'noteapp_' + Date.now(),
      token: token,
      speech: base64Audio,
      len: audioBytes
    };

    _log('→ [fetch通道] 发送识别请求...',
      'format=', audioFormat, 'len=', audioBytes,
      'json_body_size=', JSON.stringify(body).length + ' bytes');
    var response = await fetch(apiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    if (!response.ok) {
      _err('百度HTTP错误: '+response.status);
      throw new Error('百度识别请求失败: HTTP ' + response.status);
    }

    var result = await response.json();
    if (result.err_no !== 0) {
      // err_no=3310 是内容过长，输出诊断日志
      if (result.err_no === 3310) {
        _err('【3310诊断】err_msg=', result.err_msg,
          'audioBytes=', audioBytes,
          'base64Len=', base64Audio.length,
          'jsonLength=', JSON.stringify(body).length);
      }
      _err('百度识别错误: err_no='+result.err_no+' err_msg='+result.err_msg);
      throw new Error('百度识别错误 ' + result.err_no + '：' + (result.err_msg || '未知错误'));
    }

    var recognizedText = (result.result && result.result.length > 0) ? result.result[0] : '';
    _log('✅ [fetch通道] 百度返回文字: "'+recognizedText+'"');
    return recognizedText;
  }

  async function sendBaiduAudio(base64Audio, audioFormat, audioBytes) {
    var token = await getBaiduAccessToken();
    if (isNativePluginAvailable()) {
      return await recognizeViaNativePlugin(base64Audio, audioFormat, token, audioBytes);
    }
    return await recognizeViaFetch(base64Audio, audioFormat, token, audioBytes);
  }

  async function sendToBaiduAPI(audioBlob) {
    if (baiduTimer) {
      clearTimeout(baiduTimer);
      baiduTimer = null;
    }
    baiduIsRecording = false;

    try {
      // 浏览器路径也要检查大小，避免3310
      if (audioBlob && audioBlob.size > CONFIG.maxWavBytes) {
        throw new Error('录音过长（' + (audioBlob.size / 1024 / 1024).toFixed(2) + 'MB），请缩短录音后重试');
      }

      if (baiduPartialCallback) {
        baiduPartialCallback('🤖 正在识别...');
      }
      var base64Audio = await blobToBase64(audioBlob);
      var audioBytes = audioBlob.size;
      var audioFormat = inferBaiduFormat(currentMimeType);
      _log('浏览器录音文件大小:', (audioBytes / 1024).toFixed(2) + 'KB，格式:', audioFormat);
      var recognizedText = await sendBaiduAudio(base64Audio, audioFormat, audioBytes);
      if (baiduPendingResolve) {
        baiduPendingResolve(recognizedText);
        baiduPendingResolve = null;
        baiduPendingReject = null;
      }
      baiduStopping = false;
    } catch (e) {
      _err('百度语音识别失败:', e.message || e);
      baiduStopping = false;
      if (baiduPendingReject) {
        baiduPendingReject(new Error('百度语音识别失败：' + e.message));
        baiduPendingResolve = null;
        baiduPendingReject = null;
      }
    }
  }

  // ============== 对外 API ==============

  function startRecording(onPartial) {
    if (!isEngineReady && !isBaiduAvailable()) {
      throw new Error('语音引擎未就绪：请先在设置中配置百度 API Key 和 Secret Key');
    }
    if (isNativePluginAvailable()) {
      return startNativeRecording(onPartial);
    }
    return startBrowserRecording(onPartial);
  }

  function stopRecording() {
    return stopBaiduRecording();
  }

  function cancelRecording() {
    cancelBaiduRecording();
  }

  function isReady() {
    return isEngineReady;
  }

  function isConfigured() {
    return isBaiduAvailable();
  }

  function getBackendName() {
    return currentBackend;
  }

  function isWebSpeechSupported() {
    return false;
  }

  function getDebugInfo() {
    return {
      nativePlugin: isNativePluginAvailable(),
      engineReady: isEngineReady,
      backend: currentBackend,
      tokenCached: !!baiduAccessToken
    };
  }

  global.SenseVoiceService = {
    init: init,
    isReady: isReady,
    isConfigured: isConfigured,
    startRecording: startRecording,
    stopRecording: stopRecording,
    cancelRecording: cancelRecording,
    getBackendName: getBackendName,
    isWebSpeechSupported: isWebSpeechSupported,
    isBaiduAvailable: isBaiduAvailable,
    getDebugInfo: getDebugInfo,
    testBaiduConnection: testBaiduConnection,
    BACKEND: BACKEND
  };

  _log('SenseVoiceService 已注册（百度短语音识别）');
  _log('  百度 API 已配置：' + isBaiduAvailable());
  _log('  原生插件可用：' + isNativePluginAvailable());
  _log('  录音上限时长: ' + CONFIG.timeoutMs + 'ms，WAV 安全上限: ' + (CONFIG.maxWavBytes / 1024 / 1024).toFixed(0) + 'MB');

})(window);
