/**
 * SenseVoiceService.js - 语音识别服务（多重降级策略）
 *
 * 支持的语音识别后端（按优先级自动降级）：
 *   1. Web Speech API (SpeechRecognition / webkitSpeechRecognition)
 *      - Chrome/Edge 桌面浏览器原生支持
 *      - 实时识别，无需下载模型，响应快
 *   2. Capacitor 原生插件 (Android SpeechRecognizer)
 *      - 在 Android APK / Capacitor WebView 中使用
 *      - 调用 Android 系统语音识别服务，无需模型
 *      - 识别准确率高，依赖系统预装的语音服务（如百度、讯飞、Google）
 *   3. 降级：手动输入提示
 *      - 如果以上都不可用，提示用户切换到手动模式
 *
 * API 接口（保持兼容）：
 *   init(onStatus)       - 初始化引擎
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

  // 后端名称
  var BACKEND = {
    NONE: 'none',
    WEB_SPEECH: 'web_speech_api',
    CAPACITOR_NATIVE: 'capacitor_native',
    MANUAL_FALLBACK: 'manual_fallback'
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
    // 原来每次 capFinalText = data.text 会覆盖之前的段落，导致只保留最后一段
    if (plugin.addListener) {
      plugin.addListener('partialResult', function (data) {
        log('Capacitor partialResult:', data);
        if (data && data.text) {
          // partial 结果只用于实时显示，不修改 capFinalText
          // Java 端的 onPartialResults 已经返回了"已确认文本 + 当前段落"的组合
          if (capPartialCallback) {
            try { capPartialCallback(data.text); } catch (e) {}
          }
        }
      });
      plugin.addListener('finalResult', function (data) {
        log('Capacitor finalResult:', data);
        if (data && data.text) {
          // Java 端 resolveFinalResult 返回的是 finalTextBuilder 的累计全文
          // 直接使用，而非覆盖（因为 Java 端已做多段累加）
          capFinalText = data.text;
          if (capPartialCallback) {
            try { capPartialCallback(data.text); } catch (e) {}
          }
        }
      });
      plugin.addListener('recognitionError', function (data) {
        err('Capacitor recognitionError:', data);
        // 非致命错误（如 no-speech）不立即 reject，等待 stop 时返回当前文本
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
   * @param {Function} onStatus (status, payload)
   *   status: 'loading' | 'ready' | 'error'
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
      // 如果是 Android 环境但插件未注册，我们仍然尝试一次（可能是插件 JS 端加载延迟）
      if (isCapacitorNativeSupported()) {
        var ok2 = await initCapacitorNative(onStatus);
        if (ok2) {
          isEngineReady = true;
          onStatus && onStatus('ready', '语音引擎已就绪（系统语音识别）');
          return true;
        }
      } else {
        warn('检测到 Android 环境，但原生插件未加载，继续尝试降级');
      }
    }

    // --- 策略 3：手动降级模式 ---
    // 不返回 false，而是返回一个「伪就绪」状态，让 UI 可以正常响应，但实际录音会提示用户
    warn('所有自动识别后端均不可用，启用手动降级模式');
    currentBackend = BACKEND.MANUAL_FALLBACK;
    isEngineReady = true;  // 标记为 ready，避免前端阻塞
    onStatus && onStatus('ready', '当前设备不支持自动语音识别，可手动输入或使用「手动」模式');
    return true;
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
      case BACKEND.MANUAL_FALLBACK:
      default:
        // 手动降级模式：直接抛出明确错误，前端 UI 应提示用户
        throw new Error('当前设备不支持语音识别，请使用「手动」模式记账，或在系统中安装语音识别服务（如百度语音、讯飞语音等）');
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
      case BACKEND.MANUAL_FALLBACK:
      default:
        return Promise.resolve('');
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
      case BACKEND.MANUAL_FALLBACK:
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

  log('SenseVoiceService 已注册（支持多重降级：Web Speech → Capacitor Native → 手动模式）');
  log('  当前平台检测: webSpeech=' + isWebSpeechSupported()
    + ', capacitor=' + isCapacitorAndroid()
    + ', plugin=' + isCapacitorNativeSupported());

})(window);
