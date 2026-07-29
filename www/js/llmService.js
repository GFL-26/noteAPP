/**
 * llmService.js - 阶段四 LLM服务抽象层
 *
 * 职责：
 * 1. 统一封装本地（WebLLM）和云端（OpenAI兼容API）两种推理方式
 * 2. 提供记账专用 System Prompt，引导 LLM 输出结构化 JSON
 * 3. 失败时直接抛错（不降级到正则提取），由 UI 弹窗提醒用户
 * 4. 通过 window.Database 读取/写入 AI 相关配置
 *
 * 架构：
 *   parseTransaction(text) → 根据 ai_mode 设置路由
 *     ├─ local  → localInference() → WebLLM 本地推理
 *     └─ cloud  → cloudInference() → HTTP API 调用
 *                  ↓
 *              JSON 解析 → 成功返回 / 失败抛错（由 UI 弹窗提醒用户）
 *
 * 设计原则（按用户要求）：
 *   - 不再降级到 fallbackParse（正则提取），本地/云端失败时直接抛错
 *   - fallbackParse 函数保留供其他场景内部使用，但 parseTransaction 不再调用
 *
 * 使用方式：
 *   const result = await window.LLMService.parseTransaction('今天中午吃沙县小吃花了38块');
 *   // result = { amount: 38, type: 'expense', category: '餐饮', note: '沙县小吃午餐', date: '' }
 */

(function (global) {
  'use strict';

  // ==================== 配置 ====================

  /**
   * 当前运行时配置（从数据库读取后填充）
   */
  const CONFIG = {
    mode: 'local',
    modelName: '',
    apiKey: '',
    apiEndpoint: 'http://localhost:11434/v1',
    cloudModel: ''
  };

  /**
   * 记账专用 System Prompt
   * 引导 LLM 从自然语言中提取结构化记账信息
   */
  const SYSTEM_PROMPT = '你是一个智能记账助手。用户会用自然语言描述一笔消费或收入，你需要从中提取结构化信息。\n\n' +
    '请严格按照以下 JSON 格式输出，不要输出任何其他内容：\n' +
    '{\n' +
    '  "amount": 数字（必填，单位：元）,\n' +
    '  "type": "expense" 或 "income"（必填）,\n' +
    '  "category": "分类名称（必填，支出：餐饮/交通/购物/娱乐/居住/医疗/教育/社交/通讯/其他；收入：工资/奖金/理财/其他收入）",\n' +
    '  "note": "备注文字（选填，提炼关键信息）",\n' +
    '  "date": "YYYY-MM-DD（选填，如用户未提及则留空）"\n' +
    '}\n\n' +
    '示例：\n' +
    '用户说："今天中午吃沙县小吃花了38块"\n' +
    '输出：{"amount":38,"type":"expense","category":"餐饮","note":"沙县小吃午餐","date":""}\n\n' +
    '用户说："7月25号发了工资8000"\n' +
    '输出：{"amount":8000,"type":"income","category":"工资","note":"发工资","date":"2026-07-25"}\n\n' +
    '请只输出 JSON，不要有其他文字。';

  // ==================== 状态 ====================

  /** WebLLM 引擎单例 */
  let localEngine = null;
  /** 模型加载中标志 */
  let isLocalEngineLoading = false;
  /** 本地引擎就绪标志 */
  let localEngineReady = false;
  /** WebLLM 模块加载中标志 */
  let webLLMLoading = false;
  /** WebLLM 模块引用 */
  let webLLMModule = null;
  /** WebLLM 不可用标志（避免重复尝试加载） */
  let webLLMUnavailable = false;
  /** WebLLM 不可用时的错误信息 */
  let webLLMErrorMsg = '';

  // ==================== 工具函数 ====================

  function log() {
    console.log.apply(console, ['[LLMService]'].concat(Array.prototype.slice.call(arguments)));
  }

  function warn() {
    console.warn.apply(console, ['[LLMService]'].concat(Array.prototype.slice.call(arguments)));
  }

  function err() {
    console.error.apply(console, ['[LLMService]'].concat(Array.prototype.slice.call(arguments)));
  }

  /**
   * 从数据库刷新配置
   */
  function refreshConfig() {
    try {
      const db = global.Database;
      if (!db) return;
      CONFIG.mode = db.getSetting('ai_mode') || 'local';
      CONFIG.modelName = db.getSetting('llm_model_name') || '';
      CONFIG.apiKey = db.getSetting('llm_api_key') || '';
      CONFIG.apiEndpoint = db.getSetting('llm_api_endpoint') || 'http://localhost:11434/v1';
      CONFIG.cloudModel = CONFIG.modelName || 'qwen2.5:0.5b';
    } catch (e) {
      warn('刷新配置失败，使用默认值:', e);
    }
  }

  // ==================== WebLLM 动态加载 ====================

  /**
   * 动态加载 WebLLM 模块（通过 script 标签方式加载，避免 ESM 兼容性问题）
   * 使用 UMD 风格的全局变量方式加载
   * @returns {Promise<Object>} WebLLM 模块对象
   */
  async function loadWebLLMModule() {
    if (webLLMUnavailable) {
      throw new Error('WebLLM 不可用: ' + webLLMErrorMsg);
    }
    if (webLLMModule) return webLLMModule;
    if (webLLMLoading) {
      return new Promise(function (resolve, reject) {
        var check = setInterval(function () {
          if (webLLMModule) {
            clearInterval(check);
            resolve(webLLMModule);
          }
          if (webLLMUnavailable) {
            clearInterval(check);
            reject(new Error(webLLMErrorMsg));
          }
        }, 100);
        setTimeout(function () {
          clearInterval(check);
          reject(new Error('WebLLM 加载超时'));
        }, 30000);
      });
    }

    webLLMLoading = true;
    try {
      log('开始加载 WebLLM 模块...');

      // 方案一：尝试通过 esm.sh bundle 模式加载（推荐）
      try {
        const mod = await loadViaEsmBundle();
        webLLMModule = mod;
        log('WebLLM ESM 模块加载成功');
        return webLLMModule;
      } catch (e1) {
        log('ESM bundle 方式失败，尝试 script 标签方式:', e1.message);
      }

      // 方案二：通过 script 标签加载 UMD 版本
      try {
        const mod2 = await loadViaScriptTag();
        webLLMModule = mod2;
        log('WebLLM script 标签加载成功');
        return webLLMModule;
      } catch (e2) {
        log('Script 标签方式也失败:', e2.message);
      }

      // 两种方式都失败
      webLLMUnavailable = true;
      webLLMErrorMsg = '浏览器不支持 WebLLM 加载';
      throw new Error(webLLMErrorMsg);

    } catch (e) {
      webLLMLoading = false;
      if (!webLLMUnavailable) {
        webLLMUnavailable = true;
        webLLMErrorMsg = e.message || '未知错误';
      }
      err('WebLLM 模块加载失败:', e);
      throw e;
    }
  }

  /**
   * 通过国内镜像加载 WebLLM ESM bundle
   * bundle 模式会将所有依赖打包，避免 createRequire 等兼容性问题
   * 优先使用 jsDelivr 国内加速节点，备用 esm.sh
   */
  async function loadViaEsmBundle() {
    // 国内镜像列表（按优先级排列）
    var esmMirrors = [
      'https://fastly.jsdelivr.net/npm/@mlc-ai/web-llm@0.2.84/bundle.mjs',
      'https://cdn.jsdelivr.net/npm/@mlc-ai/web-llm@0.2.84/bundle.mjs',
      'https://esm.run/@mlc-ai/web-llm@0.2.84',
      'https://esm.sh/@mlc-ai/web-llm@0.2.84/bundle'
    ];

    var lastError = null;
    for (var i = 0; i < esmMirrors.length; i++) {
      try {
        log('尝试加载 WebLLM ESM:', esmMirrors[i]);
        var mod = await import(esmMirrors[i]);
        if (typeof mod.CreateMLCEngine === 'function') {
          log('WebLLM ESM 加载成功:', esmMirrors[i]);
          return mod;
        }
        // 有些导出名不同，尝试 ChatModule
        if (typeof mod.ChatModule === 'function') {
          mod.CreateMLCEngine = mod.ChatModule;
          return mod;
        }
        lastError = new Error('ESM 中未找到 CreateMLCEngine: ' + esmMirrors[i]);
      } catch (e) {
        log('镜像加载失败:', esmMirrors[i], e.message);
        lastError = e;
      }
    }
    throw lastError || new Error('所有 ESM 镜像均加载失败');
  }

  /**
   * 通过 script 标签加载 UMD 版本（备选方案）
   */
  function loadViaScriptTag() {
    return new Promise(function (resolve, reject) {
      // 检查是否已存在
      if (document.getElementById('webllm-umd-script')) {
        var existing = document.getElementById('webllm-umd-script');
        existing.addEventListener('load', function () {
          if (window.webllm) resolve(window.webllm);
          else reject(new Error('WebLLM UMD 全局变量未找到'));
        });
        existing.addEventListener('error', function () {
          reject(new Error('WebLLM UMD 加载失败'));
        });
        return;
      }

      var script = document.createElement('script');
      script.id = 'webllm-umd-script';
      // 国内镜像列表，按优先级尝试
      var umdMirrors = [
        'https://fastly.jsdelivr.net/npm/@mlc-ai/web-llm@0.2.84/dist/web-llm.min.js',
        'https://cdn.jsdelivr.net/npm/@mlc-ai/web-llm@0.2.84/dist/web-llm.min.js',
        'https://unpkg.com/@mlc-ai/web-llm@0.2.84/dist/web-llm.min.js'
      ];
      script.src = umdMirrors[0]; // 先尝试第一个
      script.onload = function () {
        if (window.webllm) {
          resolve(window.webllm);
        } else if (window.ChatModule || window.CreateMLCEngine) {
          // 可能暴露了其他全局名
          var mod = {};
          if (window.CreateMLCEngine) mod.CreateMLCEngine = window.CreateMLCEngine;
          if (window.ChatModule) mod.ChatModule = window.ChatModule;
          resolve(mod);
        } else {
          reject(new Error('WebLLM UMD 全局变量未找到'));
        }
      };
      script.onerror = function () {
        reject(new Error('WebLLM UMD 脚本加载失败'));
      };
      document.head.appendChild(script);

      // 超时保护
      setTimeout(function () {
        reject(new Error('WebLLM UMD 加载超时'));
      }, 30000);
    });
  }

  // ==================== 本地引擎管理 ====================

  /**
   * 初始化本地 WebLLM 引擎
   * 首次调用会下载模型文件并初始化推理引擎
   * 后续调用直接返回已就绪的引擎
   * @param {Function} progressCallback 进度回调 (text, progress) => void
   * @returns {Promise<Object>} WebLLM 引擎实例
   */
  async function initLocalEngine(progressCallback) {
    if (localEngineReady && localEngine) {
      return localEngine;
    }

    if (isLocalEngineLoading) {
      return new Promise(function (resolve, reject) {
        var check = setInterval(function () {
          if (localEngineReady) {
            clearInterval(check);
            resolve(localEngine);
          }
        }, 200);
        setTimeout(function () {
          clearInterval(check);
          reject(new Error('本地引擎初始化超时'));
        }, 120000);
      });
    }

    isLocalEngineLoading = true;

    try {
      const webLLM = await loadWebLLMModule();

      if (!navigator.gpu) {
        warn('当前浏览器不支持 WebGPU，WebLLM 性能可能受限');
      }

      // ===== 国内镜像配置 =====
      // WebLLM 默认从 huggingface.co 下载模型，国内访问困难
      // 改为使用 hf-mirror.com（HuggingFace 国内镜像）
      var HF_MIRROR = 'https://hf-mirror.com';

      // 候选模型列表，按优先级尝试
      const modelCandidates = [];
      if (CONFIG.modelName) modelCandidates.push(CONFIG.modelName);
      modelCandidates.push('Qwen2.5-0.5B-Instruct-q4f16_1-MLC');
      modelCandidates.push('Phi-3-mini-4k-instruct-q4f16_1-MLC');

      let lastError = null;
      for (let i = 0; i < modelCandidates.length; i++) {
        const model = modelCandidates[i];
        if (!model) continue;

        log('尝试加载模型:', model);
        progressCallback && progressCallback('正在加载模型...', 0);

        try {
          // 构造引擎配置，使用国内镜像下载模型
          var engineConfig = {
            temperature: 0.1,
            top_p: 0.9,
            progressCallback: function (progress) {
              if (progressCallback) {
                progressCallback(progress.text || '加载中...', progress.progress || 0);
              }
            }
          };

          // 尝试设置模型库 URL 前缀为国内镜像
          // WebLLM 支持 modelLibURLPrefix 参数来覆盖默认的模型下载地址
          if (webLLM.modelLibURLPrefix !== undefined) {
            webLLM.modelLibURLPrefix = HF_MIRROR + '/mlcai/';
          }

          // 尝试修改 prebuiltAppConfig 中的模型 URL
          if (webLLM.prebuiltAppConfig) {
            var cfg = webLLM.prebuiltAppConfig;
            // 修改模型库 URL 前缀
            if (cfg.modelLibURLPrefix) {
              cfg.modelLibURLPrefix = HF_MIRROR + cfg.modelLibURLPrefix.replace(/^https?:\/\/[^/]+/, '');
            }
            // 修改每个模型的下载地址
            if (cfg.model_list) {
              for (var j = 0; j < cfg.model_list.length; j++) {
                var item = cfg.model_list[j];
                // 替换 model_url 中的 huggingface.co 为 hf-mirror.com
                if (item.model_url) {
                  item.model_url = item.model_url.replace(/https?:\/\/huggingface\.co/g, HF_MIRROR);
                }
                // 替换 model_lib_url
                if (item.model_lib_url) {
                  item.model_lib_url = item.model_lib_url.replace(/https?:\/\/huggingface\.co/g, HF_MIRROR);
                }
                // 替换 vram_required_MB
                if (item.low_resource_required) {
                  // 保留原有配置
                }
              }
            }
          }

          localEngine = await webLLM.CreateMLCEngine(model, engineConfig);

          CONFIG.modelName = model;
          log('模型加载成功:', model);
          break;
        } catch (reloadErr) {
          log('模型加载失败:', model, reloadErr.message);
          lastError = reloadErr;
          localEngine = null;
          if (i === modelCandidates.length - 1) throw reloadErr;
        }
      }

      if (!localEngine) {
        throw lastError || '所有模型均加载失败';
      }

      localEngineReady = true;
      isLocalEngineLoading = false;

      try {
        global.Database && global.Database.setSetting('llm_local_ready', '1');
      } catch (e) { /* ignore */ }

      log('本地模型初始化完成');
      return localEngine;

    } catch (error) {
      isLocalEngineLoading = false;
      localEngine = null;
      localEngineReady = false;
      err('本地模型加载失败:', error);

      try {
        global.Database && global.Database.setSetting('llm_local_ready', '0');
      } catch (e) { /* ignore */ }

      throw error;
    }
  }

  /**
   * 本地推理：使用 WebLLM 引擎解析文本
   * @param {string} userText 用户输入的自然语言文本
   * @returns {Promise<string>} LLM 原始输出文本
   */
  async function localInference(userText) {
    if (!localEngineReady) {
      await initLocalEngine();
    }

    const messages = [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: userText }
    ];

    const response = await localEngine.chat.completions.create({
      messages: messages,
      temperature: 0.1,
      max_tokens: 300
    });

    return response.choices[0].message.content;
  }

  // ==================== 云端推理 ====================

  /**
   * 云端推理：调用 OpenAI 兼容 API
   * 支持 Ollama、OpenAI、DeepSeek、通义千问等
   * @param {string} userText 用户输入的自然语言文本
   * @returns {Promise<string>} API 返回的文本内容
   */
  async function cloudInference(userText) {
    const endpoint = CONFIG.apiEndpoint || 'http://localhost:11434/v1';
    const model = CONFIG.cloudModel || 'qwen2.5:0.5b';

    let url = endpoint;
    if (!url.endsWith('/chat/completions')) {
      url = url.replace(/\/$/, '') + '/chat/completions';
    }

    const body = {
      model: model,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: userText }
      ],
      temperature: 0.1,
      max_tokens: 300
    };

    const headers = {
      'Content-Type': 'application/json'
    };

    if (CONFIG.apiKey && CONFIG.apiKey.trim()) {
      headers['Authorization'] = 'Bearer ' + CONFIG.apiKey.trim();
    }

    const response = await fetch(url, {
      method: 'POST',
      headers: headers,
      body: JSON.stringify(body)
    });

    if (!response.ok) {
      const errText = await response.text();
      throw new Error('API 调用失败 (' + response.status + '): ' + errText);
    }

    const data = await response.json();

    if (!data.choices || !data.choices[0]) {
      throw new Error('API 返回格式异常: ' + JSON.stringify(data));
    }

    return data.choices[0].message.content;
  }

  // ==================== 统一入口 ====================

  /**
   * 解析自然语言记账指令
   * 根据当前 AI 模式选择本地或云端推理
   *
   * 设计原则（按用户要求）：
   *   - 要么用本地模型（WebLLM），要么用云端模型推理（OpenAI 兼容 API）
   *   - 如果都失败，直接抛错，由 UI 弹窗提醒用户
   *   - 不再降级到正则提取（fallbackParse），避免解析结果不准确
   *
   * @param {string} text 用户输入的自然语言文本
   * @returns {Promise<Object>} 结构化记账数据 { amount, type, category, note, date }
   * @throws {Error} 当本地/云端推理均失败时抛出明确错误
   */
  async function parseTransaction(text) {
    if (!text || !text.trim()) {
      throw new Error('未识别到语音内容');
    }

    refreshConfig();
    const mode = CONFIG.mode;

    // 本地模式：使用 WebLLM 推理，失败则抛错
    if (mode === 'local') {
      if (webLLMUnavailable) {
        const errMsg = '本地模型不可用：' + (webLLMErrorMsg || '未知原因')
          + '。请在设置中切换到「云端模式」并配置 API。';
        err(errMsg);
        throw new Error(errMsg);
      }

      try {
        const rawResult = await localInference(text);
        return parseLLMResult(rawResult, text);
      } catch (error) {
        err('本地 LLM 推理失败:', error.message);
        throw new Error('本地模型推理失败：' + error.message
          + '。请在设置中切换到「云端模式」或检查本地模型。');
      }
    }

    // 云端模式：调用 OpenAI 兼容 API，失败则抛错
    try {
      const rawResult = await cloudInference(text);
      return parseLLMResult(rawResult, text);
    } catch (error) {
      err('云端 LLM 推理失败:', error.message);
      throw new Error('云端模型推理失败：' + error.message
        + '。请检查 API Key、API 地址、模型名称配置或网络连接。');
    }
  }

  /**
   * 解析 LLM 输出结果为结构化数据
   * 设计原则：不再降级到正则提取，LLM 输出格式错误时直接抛错
   * @param {string} rawResult LLM 原始输出
   * @param {string} originalText 用户原始输入（仅用于错误信息）
   * @returns {Object} 结构化记账数据
   * @throws {Error} 当 LLM 输出无法解析或缺少必要字段时抛错
   */
  function parseLLMResult(rawResult, originalText) {
    try {
      const jsonStr = cleanJsonOutput(rawResult);
      const parsed = JSON.parse(jsonStr);

      if (typeof parsed.amount === 'number' && parsed.type && parsed.category) {
        if (parsed.date && typeof parsed.date === 'string') {
          parsed.date = normalizeDate(parsed.date);
        } else {
          parsed.date = '';
        }
        parsed.amount = Number(parsed.amount.toFixed(2));
        return parsed;
      }

      // LLM 输出缺少必要字段，直接抛错（不再降级到规则解析）
      const missing = [];
      if (typeof parsed.amount !== 'number') missing.push('amount');
      if (!parsed.type) missing.push('type');
      if (!parsed.category) missing.push('category');
      throw new Error('LLM 输出缺少必要字段：' + missing.join(', '));
    } catch (parseError) {
      err('LLM 输出解析失败:', parseError.message);
      err('原始输出:', rawResult);
      throw new Error('LLM 输出格式错误：' + parseError.message);
    }
  }

  /**
   * 清理 LLM 输出中的 Markdown 代码块标记
   */
  function cleanJsonOutput(raw) {
    let str = raw.trim();
    str = str.replace(/```json\s*/gi, '');
    str = str.replace(/```\s*/g, '');
    str = str.trim();

    if (!str.startsWith('{')) {
      const firstBrace = str.indexOf('{');
      const lastBrace = str.lastIndexOf('}');
      if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
        str = str.substring(firstBrace, lastBrace + 1);
      }
    }

    return str;
  }

  /**
   * 规范化日期字符串为 YYYY-MM-DD 格式
   */
  function normalizeDate(dateStr) {
    if (!dateStr) return '';

    if (/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
      return dateStr;
    }

    const now = new Date();
    const year = now.getFullYear();

    let m = dateStr.match(/(\d{1,2})月/);
    let d = dateStr.match(/(\d{1,2})[日号]/);
    if (m && d) {
      return year + '-' +
        String(parseInt(m[1])).padStart(2, '0') + '-' +
        String(parseInt(d[1])).padStart(2, '0');
    }

    let ymd = dateStr.match(/(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/);
    if (ymd) {
      return ymd[1] + '-' +
        String(parseInt(ymd[2])).padStart(2, '0') + '-' +
        String(parseInt(ymd[3])).padStart(2, '0');
    }

    return dateStr;
  }

  // ==================== 降级方案：正则提取 ====================

  /**
   * 当 LLM 不可用时，使用正则表达式从文本中提取记账信息
   * @param {string} text 用户原始输入文本
   * @returns {Object} 结构化记账数据
   */
  function fallbackParse(text) {
    const result = {
      amount: 0,
      type: 'expense',
      category: '其他',
      note: text || '',
      date: ''
    };

    if (!text) return result;

    // === 第一步：提取日期 ===
    const dateMatch = text.match(/(\d{1,2})月(\d{1,2})[日号]/);
    if (dateMatch) {
      const now = new Date();
      result.date = now.getFullYear() + '-' +
        String(parseInt(dateMatch[1])).padStart(2, '0') + '-' +
        String(parseInt(dateMatch[2])).padStart(2, '0');
    }

    // === 第二步：判断类型 ===
    const incomeKeywords = ['收入', '赚', '工资', '奖金', '发了', '到账', '报销', '理财', '利息', '分红', '提现', '稿费'];
    for (const kw of incomeKeywords) {
      if (text.includes(kw)) {
        result.type = 'income';
        break;
      }
    }

    // === 第三步：智能提取金额 ===
    // 清理文本中的日期部分，避免把月份当成金额
    const textNoDate = text.replace(/\d{1,2}月\d{1,2}[日号]/g, '');

    // 策略1：带货币单位的金额（最可靠）
    // 优先匹配 "XX元"、"XX块"、"XX钱" 等
    let amountMatch = textNoDate.match(/(\d+(?:\.\d{1,2})?)\s*[元块钱]/);
    if (amountMatch) {
      result.amount = parseFloat(amountMatch[1]);
    }

    // 策略2：金额在关键词后面
    if (!result.amount) {
      // 收入类关键词后跟的金额
      const incomePatterns = [
        /(?:工资|奖金|收入|发了|到账|报销|理财|利息|分红|稿费)[^0-9]{0,10}(\d+(?:\.\d{1,2})?)/,
        /(?:花了|花了?|消费|支出|花费)[^0-9]{0,5}(\d+(?:\.\d{1,2})?)/
      ];
      for (const pat of incomePatterns) {
        const m = text.match(pat);
        if (m && parseFloat(m[1]) > 0) {
          result.amount = parseFloat(m[1]);
          break;
        }
      }
    }

    // 策略3：找最大的数字（排除明显不是金额的）
    if (!result.amount) {
      const allNums = textNoDate.match(/\d+(?:\.\d{1,2})?/g);
      if (allNums) {
        let best = 0;
        for (const numStr of allNums) {
          const num = parseFloat(numStr);
          // 排除小于 1 的数字（通常不是金额）
          if (num >= 1 && num > best) {
            best = num;
          }
        }
        result.amount = best;
      }
    }

    // === 第四步：分类匹配 ===
    // 注意：顺序很重要！更具体的分类应放在前面
    const categoryMap = [
      { pattern: /吃|饭|餐|面|粉|菜|肉|水|果|奶|茶|咖啡|小吃|外卖|饮料|早餐|午餐|晚餐/, category: '餐饮' },
      { pattern: /医|药|院|体检|牙|健康|挂号|看病|药品|诊所|就诊|门诊/, category: '医疗' },
      { pattern: /车|地铁|公交|打车|滴滴|出租车|火车|飞机|高铁|加油|停车/, category: '交通' },
      { pattern: /购|淘宝|京东|拼多多|天猫|衣服|鞋|包|手机|超市|商店|网购|商场|买[^药医]|置办/, category: '购物' },
      { pattern: /玩|游戏|电影|KTV|酒吧|演唱会|旅游|景点|娱乐|视频|音乐/, category: '娱乐' },
      { pattern: /房|租|电|水|煤气|物业|装修|家电|家具|房贷|水电/, category: '居住' },
      { pattern: /学|书|课|培训|考试|班|教育|学费|报名费|课程/, category: '教育' },
      { pattern: /聚|请客|喝酒|生日|红包|社交|朋友|聚餐|礼物/, category: '社交' },
      { pattern: /话费|流量|宽带|手机|通讯|充值|运营商|网费/, category: '通讯' }
    ];

    for (const item of categoryMap) {
      if (item.pattern.test(text)) {
        result.category = item.category;
        break;
      }
    }

    // 收入时的分类
    if (result.type === 'income') {
      const incomeCategoryMap = [
        { pattern: /工资|月薪|薪资/, category: '工资' },
        { pattern: /奖金|奖励|绩效/, category: '奖金' },
        { pattern: /理财|利息|分红|投资|股票|基金/, category: '理财' },
        { pattern: /稿费|兼职|外快|额外/, category: '其他收入' }
      ];
      for (const item of incomeCategoryMap) {
        if (item.pattern.test(text)) {
          result.category = item.category;
          break;
        }
      }
    }

    // === 第五步：生成备注 ===
    // 去除金额、日期、标点符号，提取关键信息
    result.note = text
      .replace(/\d+(?:\.\d{1,2})?\s*[元块钱]?/g, '')
      .replace(/\d{1,2}月\d{1,2}[日号]/g, '')
      .replace(/[，。！？、,.!?]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim() || text;

    return result;
  }

  // ==================== 导出 API ====================

  global.LLMService = {
    initLocalEngine: initLocalEngine,
    parseTransaction: parseTransaction,
    refreshConfig: refreshConfig,

    getConfig: function () {
      refreshConfig();
      return Object.assign({}, CONFIG);
    },

    isLocalReady: function () {
      return localEngineReady;
    },

    /**
     * 检查 WebLLM 是否可用
     * @returns {boolean}
     */
    isLocalAvailable: function () {
      return !webLLMUnavailable;
    },

    /**
     * 获取 WebLLM 不可用的错误信息
     * @returns {string}
     */
    getLocalError: function () {
      return webLLMErrorMsg;
    },

    /**
     * 重置 WebLLM 状态（用于重试加载）
     */
    resetLocal: function () {
      webLLMUnavailable = false;
      webLLMErrorMsg = '';
      webLLMLoading = false;
      webLLMModule = null;
      localEngine = null;
      localEngineReady = false;
      isLocalEngineLoading = false;
      log('已重置本地引擎状态');
    },

    dispose: function () {
      localEngine = null;
      localEngineReady = false;
      isLocalEngineLoading = false;
      webLLMModule = null;
      webLLMUnavailable = false;
      webLLMErrorMsg = '';
      log('已释放本地引擎资源');
    }
  };

  log('LLMService 已注册');

})(window);