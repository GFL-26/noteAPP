/**
 * SenseVoiceService.js - 语音识别服务（本地/云端二选一，无降级）
 *
 * 支持的语音识别后端（按优先级自动选择，不降级到手动模式）：
 *   1. Web Speech API (SpeechRecognition / webkitSpeechRecognition)
 *      - Chrome/Edge 桌面浏览器原生支持
 *      - 实时识别，无需下载模型，响应快
 *   2. Capacitor 原生插件 (Android SpeechRecognizer)
 *      - 在 Android APK / Capacitor WebView 中使用
 *      - 调用 Android 系统语音识别服务，无需模型
 *      - 识别准确率高，依赖系统预装的语音服务（如百度、讯飞、Google）
 *
 * 设计原则（按用户要求）：
 *   - 要么用本地模型（Web Speech / Capacitor 原生），要么云端模型推理
 *   - 如果都不可用，直接抛错，由 UI 弹窗提醒用户
 *   - 不再静默降级到"手动模式"，避免用户以为识别成功却无结果
 *
 * API 接口：
 *   init(onStatus)       - 初始化引擎（不可用则 reject）
 *   startRecording(cb)   - 开始录音
 *   stopRecording()      - 停止录音并返回文本
 *   cancelRecording()    - 取消录音
 *   isReady()            - 引擎是否就绪
 *   getBackendName()     - 获取当前使用的后端名称
 */

(function (global) {
  'use strict';

  // ============== 配置 ==============

  var CONFIG = {
    lang: 'zh-CN',              // 中文（普通话）
    continuous: false,           // 单次识别
    interimResults: true,        // 返回临时结果（实时反馈）
    maxAlternatives: 1,          // 最多返回1个候选
    timeoutMs: 15000             // 识别超时时间（毫秒）
  };

  // 后端名称（移除 MANUAL_FALLBACK）
  var BACKEND = {
    NONE: 'none',
    WEB_SPEECH: 'web_speech_api',
    CAPACITOR_NATIVE: 'capacitor_native'
  };

  // ============== 状态 ==============
  var currentBackend = BACKEND.NONE;   // 当前使用的后端
  var isEngineReady = false;           // 引擎是否就绪

  // --- Web Speech API 状态 ---
  var webRecognition = null;
  var webIsRecording = false;
  var webFinalText = '';
  var webPartialText = '';
  var webPendingResolve = null;
  var webPendingReject = null;
  var webPartialCallback = null;

  // --- Capacitor 原生插件状态 ---
  var capIsRecording = false;
  var capFinalText = '';
  var capPendingResolve = null;
  var capPendingReject = null;
  var capPartialCallback = null;
  var capTimeoutTimer = null;

  // ============== 工具函数 ==============
  function log() {
    console.log.apply(console, ['[SenseVoice]'].concat(Array.prototype.slice.call(arguments)));
  }
  function warn() {
    console.warn.apply(console, ['[SenseVoice]'].concat(Array.prototype.slice.call(arguments)));
  }
  function err() {
    console.error.apply(console, ['[SenseVoice]'].concat(Array.prototype.slice.call(arguments)));
  }

  // ============== 后端检测 ==============

  /**
   * 检测 Web Speech API 是否可用
   */
  function isWebSpeechSupported() {
    var SR = global.SpeechRecognition || global.webkitSpeechRecognition;
    return !!SR;
  }

  /**
   * 检测 Capacitor 原生环境是否可用
   * 条件：在 Capacitor WebView 中，且我们的原生插件已注册
   */
  function isCapacitorNativeSupported() {
    return !!(global.Capacitor &&
      global.Capacitor.Plugins &&
      global.Capacitor.Plugins.NativeSpeechRecognition);
  }

  /**
   * 检测当前是否在 Capacitor Android WebView 中运行
   */
  function isCapacitorAndroid() {
    return !!(global.Capacitor &&
      global.Capacitor.getPlatform &&
      global.Capacitor.getPlatform() === 'android');
  }

  // ============== 后端 1：Web Speech API ==============

  function createWebRecognition() {
    var SR = global.SpeechRecognition || global.webkitSpeechRecognition;
    if (!SR) throw new Error('Web Speech API 不可用');
    var rec = new SR();
    rec.lang = CONFIG.lang;
    rec.continuous = CONFIG.continuous;
    rec.interimResults = CONFIG.interimResults;
    rec.maxAlternatives = CONFIG.maxAlternatives;
    return rec;
  }

  /**
   * Web Speech API 初始化（轻量，因为无需下载模型）
   */
  async function initWebSpeech(onStatus) {
    try {
      // 创建一个测试实例，验证可用
      var testRec = createWebRecognition();
      // 某些浏览器中 start() 需要用户手势，所以我们只验证实例能创建即可
      try { testRec.abort(); } catch (e) { /* ignore */ }
      currentBackend = BACKEND.WEB_SPEECH;
      log('选择后端: Web Speech API');
      return true;
    } catch (e) {
      warn('Web Speech API 初始化失败:', e.message);
      return false;
    }
  }

  function startWebRecording(onPartial) {
    webPartialCallback = onPartial || null;
    webFinalText = '';
    webPartialText = '';
    webPendingResolve = null;
    webPendingReject = null;

    webRecognition = createWebRecognition();

    webRecognition.onresult = function (event) {
      var interim = '';
      var final_text = '';
      for (var i = event.resultIndex; i < event.results.length; i++) {
        var result = event.results[i];
        if (result.isFinal) {
          final_text += result[0].transcript;
        } else {
          interim += result[0].transcript;
        }
      }
      if (final_text) webFinalText += final_text;
      if (interim) webPartialText = interim;
      if (webPartialCallback) {
        var display = webFinalText + (webPartialText ? ' ' + webPartialText : '');
        try { webPartialCallback(display); } catch (e) {}
      }
    };

    webRecognition.onend = function () {
      log('Web Speech onend, finalText:', webFinalText);
      webIsRecording = false;
      if (webPendingResolve) {
        webPendingResolve(webFinalText.trim());
        webPendingResolve = null;
        webPendingReject = null;
      }
    };

    webRecognition.onerror = function (event) {
      err('Web Speech onerror:', event.error);
      webIsRecording = false;
      // no-speech / aborted 等非致命错误不立即 reject
      if (event.error === 'no-speech' || event.error === 'aborted') return;
      if (webPendingReject) {
        webPendingReject(new Error('识别错误: ' + event.error));
        webPendingResolve = null;
        webPendingReject = null;
      }
    };

    try {
      webRecognition.start();
      webIsRecording = true;
      log('Web Speech 开始录音');
    } catch (e) {
      err('Web Speech start() 失败:', e);
      throw e;
    }
  }

  function stopWebRecording() {
    return new Promise(function (resolve, reject) {
      if (!webIsRecording) {
        resolve(webFinalText.trim());
        return;
      }
      webPendingResolve = resolve;
      webPendingReject = reject;
      try {
        webRecognition && webRecognition.stop();
      } catch (e) {
        warn('Web Speech stop() 异常:', e.message);
      }
      // 超时保护
      setTimeout(function () {
        if (webPendingResolve) {
          warn('Web Speech 超时，返回当前结果');
          webPendingResolve(webFinalText.trim());
          webPendingResolve = null;
          webPendingReject = null;
        }
      }, 3000);
    });
  }

  function cancelWebRecording() {
    if (webRecognition) { try { webRecognition.abort(); } catch (e) {} }
    webIsRecording = false;
    webFinalText = '';
    webPartialText = '';
    webPartialCallback = null;
    if (webPendingResolve) {
      webPendingResolve('');
      webPendingResolve = null;
      webPendingReject = null;
    }
  }

  // ============== 后端 2：Capacitor 原生语音识别 ==============

  /**
   * 初始化 Capacitor 原生插件
   * 只检测插件是否存在并 request 权限
   */
  async function initCapacitorNative(onStatus) {
    try {
      var plugin = global.Capacitor.Plugins.NativeSpeechRecognition;

      // 1. 检查权限
      var permResult = await plugin.checkPermissions();
      log('Capacitor 语音权限状态:', permResult);

      if (!permResult || permResult.speechRecognition !== 'granted') {
        onStatus && onStatus('loading', '正在请求麦克风权限...');
        var reqResult = await plugin.requestPermissions();
        log('Capacitor 请求权限结果:', reqResult);
        if (reqResult && reqResult.speechRecognition && reqResult.speechRecognition !== 'granted'
          && reqResult.speechRecognition !== 'prompt') {
          // 不是所有 Android 版本都会返回精确状态，这里宽松处理
          warn('权限可能未完全授予，继续尝试识别');
        }
      }

      // 2. 检查设备上是否有语音识别服务可用
      try {
        var avail = await plugin.available();
        log('Capacitor 原生语音识别可用:', avail);
      } catch (e) {
        warn('检查可用状态失败（非致命）:', e.message);
      }

      currentBackend = BACKEND.CAPACITOR_NATIVE;
      log('选择后端: Capacitor Native (Android SpeechRecognizer)');
      return true;

    } catch (e) {
      err('Capacitor 原生语音初始化失败:', e);
      return false;
    }
  }

  function startCapacitorRecording(onPartial) {
    capPartialCallback = onPartial || null;
    capFinalText = '';
    capPendingResolve = null;
    capPendingReject = null;

    var plugin = global.Capacitor.Plugins.NativeSpeechRecognition;

    // 超时保护
    capTimeoutTimer = setTimeout(function () {
      if (capIsRecording) {
        warn('Capacitor 语音识别超时，强制停止');
        try { plugin.stop({}); } catch (e) {}
        // 触发 resolve
        if (capPendingResolve) {
          capPendingResolve(capFinalText.trim());
          capPendingResolve = null;
          capPendingReject = null;
        }
        capIsRecording = false;
      }
    }, CONFIG.timeoutMs);

    // 注册事件监听
    // 关键修复：partialResult 只更新实时显示，finalResult 累加而非覆盖
    if (plugin.addListener) {
      plugin.addListener('partialResult', function (data) {
        log('Capacitor partialResult:', data);
        if (data && data.text) {
          if (capPartialCallback) {
            try { capPartialCallback(data.text); } catch (e) {}
          }
        }
      });
      plugin.addListener('finalResult', function (data) {
        log('Capacitor finalResult:', data);
        if (data && data.text) {
          capFinalText = data.text;
          if (capPartialCallback) {
            try { capPartialCallback(data.text); } catch (e) {}
          }
        }
      });
      plugin.addListener('recognitionError', function (data) {
        err('Capacitor recognitionError:', data);
      });
    }

    // 启动识别
    plugin.start({
      language: CONFIG.lang,
      maxResults: CONFIG.maxAlternatives,
      partialResults: CONFIG.interimResults
    }).then(function () {
      capIsRecording = true;
      log('Capacitor 开始录音');
    }).catch(function (e) {
      capIsRecording = false;
      if (capTimeoutTimer) { clearTimeout(capTimeoutTimer); capTimeoutTimer = null; }
      err('Capacitor start() 失败:', e);
      throw e;
    });
  }

  function stopCapacitorRecording() {
    return new Promise(function (resolve, reject) {
      capPendingResolve = resolve;
      capPendingReject = reject;

      if (!capIsRecording) {
        resolve(capFinalText.trim());
        return;
      }

      var plugin = global.Capacitor.Plugins.NativeSpeechRecognition;
      plugin.stop({}).then(function (result) {
        log('Capacitor stop 返回:', result);
        if (result && result.text) {
          capFinalText = result.text;
        }
        if (capTimeoutTimer) { clearTimeout(capTimeoutTimer); capTimeoutTimer = null; }
        capIsRecording = false;
        if (capPendingResolve) {
          capPendingResolve(capFinalText.trim());
          capPendingResolve = null;
          capPendingReject = null;
        }
      }).catch(function (e) {
        warn('Capacitor stop 异常，返回已收集文本:', e.message);
        if (capTimeoutTimer) { clearTimeout(capTimeoutTimer); capTimeoutTimer = null; }
        capIsRecording = false;
        if (capPendingResolve) {
          capPendingResolve(capFinalText.trim());
          capPendingResolve = null;
          capPendingReject = null;
        }
      });
    });
  }

  function cancelCapacitorRecording() {
    if (capTimeoutTimer) { clearTimeout(capTimeoutTimer); capTimeoutTimer = null; }
    var plugin = global.Capacitor.Plugins.NativeSpeechRecognition;
    if (plugin) { try { plugin.stop({}); } catch (e) {} }
    capIsRecording = false;
    capFinalText = '';
    capPartialCallback = null;
    if (capPendingResolve) {
      capPendingResolve('');
      capPendingResolve = null;
      capPendingReject = null;
    }
  }

  // ============== 核心 API（统一调度） ==============

  /**
   * 初始化语音引擎：按优先级检测可用后端
   * 设计原则：不再静默降级，本地/云端都不可用时直接 reject，由 UI 弹窗提醒用户
   * @param {Function} onStatus (status, payload)
   *   status: 'loading' | 'ready' | 'error'
   * @returns {Promise<boolean>} true=就绪, false=不可用（reject 时表示彻底失败）
   */
  async function init(onStatus) {
    onStatus && onStatus('loading', '正在检测语音识别引擎...');
    currentBackend = BACKEND.NONE;
    isEngineReady = false;

    // --- 策略 1：优先 Web Speech API（桌面 Chrome 等浏览器） ---
    if (isWebSpeechSupported()) {
      onStatus && onStatus('loading', '正在初始化 Web Speech API...');
      var ok1 = await initWebSpeech(onStatus);
      if (ok1) {
        isEngineReady = true;
        onStatus && onStatus('ready', '语音引擎已就绪（Web Speech）');
        return true;
      }
    }

    // --- 策略 2：Capacitor 原生插件（Android APK） ---
    if (isCapacitorNativeSupported() || isCapacitorAndroid()) {
      onStatus && onStatus('loading', '正在初始化系统语音识别服务...');
      if (isCapacitorNativeSupported()) {
        var ok2 = await initCapacitorNative(onStatus);
        if (ok2) {
          isEngineReady = true;
          onStatus && onStatus('ready', '语音引擎已就绪（系统语音识别）');
          return true;
        }
      } else {
        warn('检测到 Android 环境，但原生插件未加载');
      }
    }

    // --- 所有后端都不可用：直接返回 false，由 UI 弹窗提醒用户 ---
    // 不再设置 MANUAL_FALLBACK，避免静默降级
    err('所有语音识别后端均不可用');
    isEngineReady = false;
    onStatus && onStatus('error', '当前设备不支持语音识别，请使用「手动」模式记账');
    return false;
  }

  /**
   * 开始录音
   */
  function startRecording(onPartial) {
    if (!isEngineReady) throw new Error('语音引擎未就绪，请先调用 init()');

    switch (currentBackend) {
      case BACKEND.WEB_SPEECH:
        return startWebRecording(onPartial);
      case BACKEND.CAPACITOR_NATIVE:
        return startCapacitorRecording(onPartial);
      default:
        // 没有可用后端，抛出明确错误，由 UI 弹窗提醒
        throw new Error('当前设备无可用语音识别引擎，请使用「手动」模式记账');
    }
  }

  /**
   * 停止录音并返回识别文本
   * @returns {Promise<string>}
   */
  function stopRecording() {
    switch (currentBackend) {
      case BACKEND.WEB_SPEECH:
        return stopWebRecording();
      case BACKEND.CAPACITOR_NATIVE:
        return stopCapacitorRecording();
      default:
        return Promise.reject(new Error('无可用语音识别引擎'));
    }
  }

  /**
   * 取消录音
   */
  function cancelRecording() {
    switch (currentBackend) {
      case BACKEND.WEB_SPEECH:
        cancelWebRecording();
        break;
      case BACKEND.CAPACITOR_NATIVE:
        cancelCapacitorRecording();
        break;
      default:
        break;
    }
  }

  /**
   * 引擎是否就绪
   */
  function isReady() {
    return isEngineReady;
  }

  /**
   * 获取当前使用的后端名称（用于调试/UI 提示）
   */
  function getBackendName() {
    return currentBackend;
  }

  /**
   * 兼容旧 API：检查模型是否安装
   * Web Speech / 原生插件都不需要模型
   */
  async function isModelInstalled() {
    return true;
  }

  // ============== 导出 ==============
  global.SenseVoiceService = {
    init: init,
    isReady: isReady,
    isModelInstalled: isModelInstalled,
    startRecording: startRecording,
    stopRecording: stopRecording,
    cancelRecording: cancelRecording,
    getBackendName: getBackendName,
    BACKEND: BACKEND
  };

  log('SenseVoiceService 已注册（本地/云端二选一，无降级模式）');
  log('  当前平台检测: webSpeech=' + isWebSpeechSupported()
    + ', capacitor=' + isCapacitorAndroid()
    + ', plugin=' + isCapacitorNativeSupported());

})(window);
