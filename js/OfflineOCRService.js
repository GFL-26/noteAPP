/**
 * OfflineOCRService.js - Android 离线 OCR 服务（PP-OCRv5-slim）
 *
 * GLM-4.6V 返回 429 访问量过大时，自动降级到本机 OCR：
 *  - 模型与 ONNX Runtime WASM 全部打包在 js/ocr/ 中，安装后离线可用
 *  - 使用 onnxruntime-web 1.18 单线程 SIMD 运行时，兼容不支持
 *    SharedArrayBuffer 的 Android WebView
 *  - OCR 识别出的文字由 LLMService 再交给通用 AI 大模型做记账解析
 */
(function (global) {
  'use strict';

  function _mkLogger() {
    if (global.Logger && typeof global.Logger.createLogger === 'function') {
      var lg = global.Logger.createLogger('OfflineOCR');
      return {
        log: function () { lg.log.apply(lg, arguments); },
        warn: function () { lg.warn.apply(lg, arguments); },
        err: function () { lg.error.apply(lg, arguments); }
      };
    }
    return {
      log: function () { console.log.apply(console, ['[OfflineOCR]'].concat(Array.prototype.slice.call(arguments))); },
      warn: function () { console.warn.apply(console, ['[OfflineOCR]'].concat(Array.prototype.slice.call(arguments))); },
      err: function () { console.error.apply(console, ['[OfflineOCR]'].concat(Array.prototype.slice.call(arguments))); }
    };
  }

  var _l = _mkLogger();

  function resolveAssetUrl(relativePath) {
    try {
      return new URL(relativePath, global.location.href).href;
    } catch (e) {
      return relativePath;
    }
  }

  var MODEL_DET = resolveAssetUrl('js/ocr/ppocrv5_det.onnx');
  var MODEL_REC = resolveAssetUrl('js/ocr/ppocrv5_rec.onnx');
  var DICT_PATH = resolveAssetUrl('js/ocr/ppocrv5_dict.txt');
  var WASM_DIR = resolveAssetUrl('js/ocr/');

  var engine = null;
  var enginePromise = null;

  function hasCore() {
    return !!(global.OcrWeb && global.OcrWeb.OcrEngine) ||
      !!(global.OfflineOCRCore && global.OfflineOCRCore.OcrEngine);
  }

  function getOcrEngineClass() {
    if (global.OfflineOCRCore && global.OfflineOCRCore.OcrEngine) {
      return global.OfflineOCRCore.OcrEngine;
    }
    return global.OcrWeb && global.OcrWeb.OcrEngine;
  }

  function isAvailable() {
    return !!(global.ort && getOcrEngineClass());
  }

  function getEngine() {
    if (engine) return Promise.resolve(engine);
    if (enginePromise) return enginePromise;

    if (!isAvailable()) {
      return Promise.reject(new Error('离线OCR引擎未加载，无法降级识别'));
    }

    var OcrEngine = getOcrEngineClass();
    enginePromise = OcrEngine.create({
      models: {
        detection: MODEL_DET,
        recognition: MODEL_REC
      },
      dictionary: DICT_PATH,
      wasmPaths: WASM_DIR,
      numThreads: 1
    }).then(function (inst) {
      engine = inst;
      enginePromise = null;
      _l.log('离线OCR引擎初始化完成（PP-OCRv5-slim）');
      return engine;
    }).catch(function (err) {
      enginePromise = null;
      _l.err('离线OCR引擎初始化失败:', err && err.message ? err.message : err);
      throw err;
    });

    return enginePromise;
  }

  function dataUrlToCanvas(dataUrl) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.onload = function () {
        try {
          var canvas = document.createElement('canvas');
          canvas.width = img.naturalWidth || img.width;
          canvas.height = img.naturalHeight || img.height;
          var ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0);
          resolve(canvas);
        } catch (e) {
          reject(e);
        }
      };
      img.onerror = function () {
        reject(new Error('图片解码失败'));
      };
      img.src = dataUrl;
    });
  }

  function cleanText(raw) {
    return String(raw || '')
      .split(/\r?\n/)
      .map(function (line) { return line.trim(); })
      .filter(function (line) { return !!line; })
      .join('\n');
  }

  /**
   * 识别图片中的文字
   * @param {string} imageDataUrl 图片 data URL
   * @returns {Promise<string>} 识别出的文字
   */
  async function recognizeImage(imageDataUrl) {
    if (!imageDataUrl || imageDataUrl.indexOf('data:image/') !== 0) {
      throw new Error('离线OCR需要有效的图片data URL');
    }

    _l.log('→ 调用离线OCR识别图片，输入长度:', String(imageDataUrl).slice(0, 60) + '...');
    var t0 = Date.now();
    var canvas = await dataUrlToCanvas(imageDataUrl);
    var ocrEngine = await getEngine();
    var result = await ocrEngine.recognize(canvas, {
      detThreshold: 0.25,
      unclipRatio: 1.8
    });
    var text = cleanText(result && result.fullText);
    _l.log('✅ 离线OCR识别完成，耗时 ' + (Date.now() - t0) + 'ms，文字长度:', text.length,
      '前80字:', text.slice(0, 80));
    return text;
  }

  global.OfflineOCRService = {
    isAvailable: isAvailable,
    recognizeImage: recognizeImage
  };

  _l.log('OfflineOCRService 已注册（PP-OCRv5-slim 离线版）');
})(window);
