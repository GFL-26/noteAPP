/**
 * llmService.js - AI记账服务（纯云端API模式）
 *
 * 职责：
 * 1. 通过云端LLM API解析自然语言记账指令
 * 2. 支持多账目识别（一次语音识别可包含多笔账目）
 * 3. 自动提取日期、金额、分类等结构化信息
 * 4. 日期未识别时默认为今天
 *
 * 架构：
 *   parseTransaction(text) → cloudInference(text) → 解析为结构化数据
 *     - 返回单条记录或记录数组（多账目场景）
 *     - 日期未识别时自动填充为今天
 *
 * 使用方式：
 *   const result = await window.LLMService.parseTransaction('今天中午吃沙县小吃花了38块');
 *   // result = { amount: 38, type: 'expense', category: '餐饮', note: '沙县小吃午餐', date: '2026-07-31' }
 *   // 或多账目：[{ amount: 38, ... }, { amount: 15, ... }]
 */

(function (global) {
  'use strict';

  // ==================== 统一日志模块（复用 app.js 注入的 Logger）====================
  // 使用与 SenseVoiceService 相同的模式：优先使用全局 Logger.createLogger，
  // 不存在则回退到带前缀的 console.*。这样保证输出格式统一、便于排查。
  function _mkLogger() {
    if (global.Logger && typeof global.Logger.createLogger === 'function') {
      var lg = global.Logger.createLogger('LLMService');
      return {
        log: function () { lg.log.apply(lg, arguments); },
        warn: function () { lg.warn.apply(lg, arguments); },
        err: function () { lg.error.apply(lg, arguments); }
      };
    }
    return {
      log: function () { console.log.apply(console, ['[LLMService]'].concat(Array.prototype.slice.call(arguments))); },
      warn: function () { console.warn.apply(console, ['[LLMService]'].concat(Array.prototype.slice.call(arguments))); },
      err: function () { console.error.apply(console, ['[LLMService]'].concat(Array.prototype.slice.call(arguments))); }
    };
  }
  var _l = _mkLogger();
  function _log() { _l.log.apply(_l, arguments); }
  function _warn() { _l.warn.apply(_l, arguments); }
  function _err() { _l.err.apply(_l, arguments); }

  // ==================== 配置 ====================

  /**
   * 运行时配置（从数据库读取）
   */
  var CONFIG = {
    modelName: '',
    apiKey: '',
    apiEndpoint: 'https://api.openai.com/v1',
    glmVisionModel: 'glm-4.6v-flash',
    glmVisionApiKey: '',
    glmVisionApiEndpoint: 'https://open.bigmodel.cn/api/paas/v4/chat/completions'
  };

  /**
   * 记账专用 System Prompt
   * 支持单条和多条账目识别
   * 日期识别：如果用户提到具体日期则提取，否则留空由应用层默认今天
   */
  function buildSystemPrompt() {
    var now = new Date();
    var weekdays = ['日', '一', '二', '三', '四', '五', '六'];
    var todayStr = now.getFullYear() + '-' +
      String(now.getMonth() + 1).padStart(2, '0') + '-' +
      String(now.getDate()).padStart(2, '0');
    var weekdayStr = '星期' + weekdays[now.getDay()];

    return '你是一个智能记账助手。用户会用自然语言描述一笔或多笔消费/收入，你需要从中提取结构化信息。\n\n' +
      '【当前日期】今天是 ' + todayStr + '（' + weekdayStr + '）。所有相对日期（今天、昨天、前天、上周二等）都必须基于这个日期计算。\n\n' +
      '请严格按照以下 JSON 格式输出，不要输出任何其他内容。\n' +
      '【重要规则】\n' +
      '1. 必须至少输出 1 条有效账目，禁止输出空数组 []！\n' +
      '2. 当无法识别出账目时（如用户只说"你好"等无关内容），请输出如下对象表示失败：\n' +
      '   {"error":"无法识别账目信息，请重新描述包含金额/分类的记账语句"}\n' +
      '3. 严禁只输出 []，否则前端会判为解析失败。\n\n' +
      '单条记录格式：\n' +
      '{\n' +
      '  "amount": 数字（必填，单位：元，正数）,\n' +
      '  "type": "expense" 或 "income"（必填）,\n' +
      '  "category": "分类名称（必填，支出：餐饮/交通/购物/娱乐/居住/医疗/教育/社交/通讯/其他；收入：工资/奖金/理财/其他收入）",\n' +
      '  "note": "备注文字（选填，提炼关键信息）",\n' +
      '  "date": "YYYY-MM-DD格式的日期（选填，如用户未提及具体日期则填空字符串）"\n' +
      '}\n\n' +
      '多条记录格式（当用户一段话中包含多笔账目时使用）：\n' +
      '[\n' +
      '  { "amount": 数字, "type": "expense或income", "category": "分类", "note": "备注", "date": "YYYY-MM-DD或空字符串" },\n' +
      '  { "amount": 数字, "type": "expense或income", "category": "分类", "note": "备注", "date": "YYYY-MM-DD或空字符串" }\n' +
      ']\n\n' +
      '日期理解规则：\n' +
      '- "今天""今日" → ' + todayStr + '\n' +
      '- 昨天、前天、上周二等相对日期，按【当前日期】推算成具体日期\n' +
      '- "7月25号" "7月25日" → 当年的7月25日\n' +
      '- 未提及日期 → 设为空字符串\n\n' +
      '示例：\n' +
      '用户说："今天中午吃沙县小吃花了38块"\n' +
      '输出：{"amount":38,"type":"expense","category":"餐饮","note":"沙县小吃午餐","date":"' + todayStr + '"}\n\n' +
      '用户说："7月25号发了工资8000"\n' +
      '输出：{"amount":8000,"type":"income","category":"工资","note":"发工资","date":"' + now.getFullYear() + '-07-25"}\n\n' +
      '用户说："早上买早餐花了8块，地铁3块，中午外卖25块"\n' +
      '输出：[{"amount":8,"type":"expense","category":"餐饮","note":"早餐","date":"' + todayStr + '"},{"amount":3,"type":"expense","category":"交通","note":"地铁","date":"' + todayStr + '"},{"amount":25,"type":"expense","category":"餐饮","note":"外卖午餐","date":"' + todayStr + '"}]\n\n' +
      '请只输出 JSON，不要有任何解释文字或多余内容。';
  }

  /**
   * 从数据库刷新配置
   */
  function refreshConfig() {
    try {
      var db = global.Database;
      if (!db) return;
      CONFIG.modelName = db.getSetting('llm_model_name') || '';
      CONFIG.apiKey = db.getSetting('llm_api_key') || '';
      CONFIG.apiEndpoint = db.getSetting('llm_api_endpoint') || 'https://api.openai.com/v1';
      CONFIG.glmVisionModel = db.getSetting('glm_vision_model') || 'glm-4.6v-flash';
      CONFIG.glmVisionApiKey = db.getSetting('glm_vision_api_key') || '';
      CONFIG.glmVisionApiEndpoint = db.getSetting('glm_vision_api_endpoint') ||
        'https://open.bigmodel.cn/api/paas/v4/chat/completions';
    } catch (e) {
      _warn('刷新配置失败，使用默认值:', e.message || e);
    }
  }

  /**
   * 图片记账专用 System Prompt
   * 用于 GLM-4.6V 识别小票、截图等图片中的收支信息
   */
  function buildImageSystemPrompt() {
    var now = new Date();
    var weekdays = ['日', '一', '二', '三', '四', '五', '六'];
    var todayStr = now.getFullYear() + '-' +
      String(now.getMonth() + 1).padStart(2, '0') + '-' +
      String(now.getDate()).padStart(2, '0');
    var weekdayStr = '星期' + weekdays[now.getDay()];

    return '你是一个智能记账助手，擅长识别图片中的账目信息。请仔细观察用户提供的图片（小票、收据、付款截图、账单截图等），完整提取每一笔消费或收入。\n\n' +
      '【当前日期】今天是 ' + todayStr + '（' + weekdayStr + '）。图片日期未注明时使用当前日期。\n\n' +
      '请严格按照以下 JSON 格式输出，不要输出任何其他内容。\n' +
      '【重要规则】\n' +
      '1. 只根据图片中真实可见的信息记账，不要臆测图片中不存在的金额、分类或备注。\n' +
      '2. 图片中如有多个项目，请输出数组；只有一笔时输出单条对象。\n' +
      '3. 必须至少输出 1 条有效账目，禁止输出空数组 []。\n' +
      '4. 当图片不是账单或无法识别出任何账目时，输出 {"error":"图片中未识别到有效账目信息"}。\n\n' +
      '单条记录格式：\n' +
      '{\n' +
      '  "amount": 数字（必填，单位：元，正数）,\n' +
      '  "type": "expense" 或 "income"（必填）,\n' +
      '  "category": "分类名称（必填，支出：餐饮/交通/购物/娱乐/居住/医疗/教育/社交/通讯/其他；收入：工资/奖金/理财/其他收入）",\n' +
      '  "note": "备注文字（选填，提炼图片中的商品或项目信息）",\n' +
      '  "date": "YYYY-MM-DD格式的日期（选填，图片未注明时填空字符串）"\n' +
      '}\n\n' +
      '多条记录格式：\n' +
      '[\n' +
      '  { "amount": 数字, "type": "expense或income", "category": "分类", "note": "备注", "date": "YYYY-MM-DD或空字符串" }\n' +
      ']\n\n' +
      '请只输出 JSON，不要有任何解释文字或多余内容。';
  }

  // ==================== 云端推理 ====================

  /**
   * 云端推理：调用 OpenAI 兼容 API
   * 支持所有兼容 OpenAI API 的服务（DeepSeek、通义千问、Ollama、gpt-4o 等）
   * @param {string} userText 用户输入的自然语言文本
   * @returns {Promise<string>} API 返回的文本内容
   */
  async function cloudInference(userText) {
    refreshConfig();

    var endpoint = CONFIG.apiEndpoint || 'https://api.openai.com/v1';
    var model = CONFIG.modelName || 'gpt-4o';

    if (!endpoint || !endpoint.trim()) {
      throw new Error('API地址未配置，请在设置中填写API地址');
    }
    if (!model || !model.trim()) {
      throw new Error('模型名称未配置，请在设置中填写模型名称');
    }

    var url = endpoint.trim();
    if (!url.endsWith('/chat/completions')) {
      url = url.replace(/\/$/, '') + '/chat/completions';
    }

    var body = {
      model: model.trim(),
      messages: [
        { role: 'system', content: buildSystemPrompt() },
        { role: 'user', content: userText }
      ],
      temperature: 0.1,
      max_tokens: 500
    };

    var headers = {
      'Content-Type': 'application/json'
    };

    if (CONFIG.apiKey && CONFIG.apiKey.trim()) {
      headers['Authorization'] = 'Bearer ' + CONFIG.apiKey.trim();
    }

    _log('调用云端LLM接口:', url, '模型:', model,
      '请求体长度:', JSON.stringify(body).length + ' bytes');

    var t0 = Date.now();
    var response = await fetch(url, {
      method: 'POST',
      headers: headers,
      body: JSON.stringify(body)
    });
    var dt = Date.now() - t0;

    if (!response.ok) {
      var errText = '';
      try { errText = await response.text(); } catch (e) { /* ignore */ }
      _err('API调用失败 (HTTP ' + response.status + '), 耗时 ' + dt + 'ms, body:',
        errText ? errText.slice(0, 300) : '(空)');
      throw new Error('API调用失败 (HTTP ' + response.status + '): ' + errText);
    }

    var data = await response.json();

    if (!data.choices || !data.choices[0]) {
      _err('API返回无choices字段:', JSON.stringify(data).slice(0, 400));
      throw new Error('API返回格式异常: ' + JSON.stringify(data));
    }

    var content = data.choices[0].message.content;
    _log('LLM响应成功，耗时 ' + dt + 'ms, 文本长度:', content ? content.length : 0,
      '前120字:', content ? content.slice(0, 120) : '(空)');
    return content;
  }

  /**
   * 调用 GLM-4.6V 识别图片，返回模型文本
   * 使用智谱开放平台 OpenAI 兼容接口
   * @param {string} imageInput 图片 data URL 或 http(s) URL
   * @returns {Promise<string>}
   */
  async function cloudImageInference(imageInput) {
    refreshConfig();

    var endpoint = CONFIG.glmVisionApiEndpoint ||
      'https://open.bigmodel.cn/api/paas/v4/chat/completions';
    var model = CONFIG.glmVisionModel || 'glm-4.6v-flash';

    if (!endpoint || !endpoint.trim()) {
      throw new Error('图片识别 API 地址未配置，请在「API Key 配置」中填写');
    }
    if (!model || !model.trim()) {
      throw new Error('图片识别模型名称未配置，请在「API Key 配置」中填写');
    }
    if (!CONFIG.glmVisionApiKey || !CONFIG.glmVisionApiKey.trim()) {
      throw new Error('GLM-4.6V API Key 未配置，请在「API Key 配置」中填写');
    }

    var url = endpoint.trim();
    if (!url.endsWith('/chat/completions')) {
      url = url.replace(/\/$/, '') + '/chat/completions';
    }

    var body = {
      model: model.trim(),
      messages: [
        { role: 'system', content: buildImageSystemPrompt() },
        {
          role: 'user',
          content: [
            { type: 'image_url', image_url: { url: imageInput } },
            { type: 'text', text: '请识别这张图片中的账目并输出 JSON。' }
          ]
        }
      ],
      temperature: 0.1,
      max_tokens: 1500
    };

    var headers = {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + CONFIG.glmVisionApiKey.trim()
    };

    _log('调用GLM-4.6V图片识别:', url, '模型:', model,
      '图片输入长度:', String(imageInput).slice(0, 80) + '...');

    var t0 = Date.now();
    var response = await fetch(url, {
      method: 'POST',
      headers: headers,
      body: JSON.stringify(body)
    });
    var dt = Date.now() - t0;

    if (!response.ok) {
      var errText = '';
      try { errText = await response.text(); } catch (e) { /* ignore */ }
      _err('GLM图片识别失败 (HTTP ' + response.status + '), 耗时 ' + dt + 'ms, body:',
        errText ? errText.slice(0, 300) : '(空)');
      if (response.status === 429) {
        throw new Error('GLM-4.6V 请求过于频繁（HTTP 429），请稍后重试');
      }
      throw new Error('GLM图片识别调用失败 (HTTP ' + response.status + '): ' + errText);
    }

    var data = await response.json();

    if (!data.choices || !data.choices[0]) {
      _err('GLM图片识别返回无choices字段:', JSON.stringify(data).slice(0, 400));
      throw new Error('GLM图片识别返回格式异常: ' + JSON.stringify(data));
    }

    var content = data.choices[0].message.content;
    if (Array.isArray(content)) {
      content = content
        .filter(function (part) { return part && typeof part.text === 'string'; })
        .map(function (part) { return part.text; })
        .join('');
    }
    _log('GLM图片识别成功，耗时 ' + dt + 'ms, 文本长度:', content ? content.length : 0,
      '前120字:', content ? content.slice(0, 120) : '(空)');
    return content;
  }

  // ==================== 日期处理 ====================

  /**
   * 获取今天的日期字符串 YYYY-MM-DD
   * @returns {string}
   */
  function getTodayStr() {
    var now = new Date();
    return now.getFullYear() + '-' +
      String(now.getMonth() + 1).padStart(2, '0') + '-' +
      String(now.getDate()).padStart(2, '0');
  }

  var WEEKDAY_MAP = {
    '一': 0, '二': 1, '三': 2, '四': 3, '五': 4, '六': 5, '日': 6, '天': 6
  };

  function formatDate(d) {
    return d.getFullYear() + '-' +
      String(d.getMonth() + 1).padStart(2, '0') + '-' +
      String(d.getDate()).padStart(2, '0');
  }

  function addDays(base, days) {
    var d = new Date(base);
    d.setDate(d.getDate() + days);
    return d;
  }

  function getMondayStart(base) {
    var d = new Date(base);
    var offset = (d.getDay() + 6) % 7;
    d.setDate(d.getDate() - offset);
    return d;
  }

  function resolveWeekdayExpression(expr) {
    var now = new Date();
    var m = expr.match(/(?:上个星期|上星期|上周|上个礼拜|上礼拜|上个周)\s*(?:星期|礼拜)?\s*([一二三四五六日天])/);
    if (m) return formatDate(addDays(getMondayStart(now), -7 + WEEKDAY_MAP[m[1]]));

    m = expr.match(/(?:这个星期|这星期|本周|这周|这个礼拜|这礼拜)\s*(?:星期|礼拜)?\s*([一二三四五六日天])/);
    if (m) return formatDate(addDays(getMondayStart(now), WEEKDAY_MAP[m[1]]));

    m = expr.match(/(?:下个星期|下星期|下周|下个礼拜|下礼拜|下个周)\s*(?:星期|礼拜)?\s*([一二三四五六日天])/);
    if (m) return formatDate(addDays(getMondayStart(now), 7 + WEEKDAY_MAP[m[1]]));

    return '';
  }

  function resolveRelativeDates(text) {
    var now = new Date();
    var out = String(text || '');
    out = out.replace(/(今天|今日)/g, formatDate(now));
    out = out.replace(/(明天|明日)/g, formatDate(addDays(now, 1)));
    out = out.replace(/(昨天|昨日)/g, formatDate(addDays(now, -1)));
    out = out.replace(/(大前天)/g, formatDate(addDays(now, -3)));
    out = out.replace(/(前天)/g, formatDate(addDays(now, -2)));
    out = out.replace(/(大后天)/g, formatDate(addDays(now, 3)));
    out = out.replace(/(后天)/g, formatDate(addDays(now, 2)));
    out = out.replace(/(?:上个星期|上星期|上周|上个礼拜|上礼拜|上个周)\s*(?:星期|礼拜)?\s*([一二三四五六日天])/g,
      function (_, w) { return formatDate(addDays(getMondayStart(now), -7 + WEEKDAY_MAP[w])); });
    out = out.replace(/(?:这个星期|这星期|本周|这周|这个礼拜|这礼拜)\s*(?:星期|礼拜)?\s*([一二三四五六日天])/g,
      function (_, w) { return formatDate(addDays(getMondayStart(now), WEEKDAY_MAP[w])); });
    out = out.replace(/(?:下个星期|下星期|下周|下个礼拜|下礼拜|下个周)\s*(?:星期|礼拜)?\s*([一二三四五六日天])/g,
      function (_, w) { return formatDate(addDays(getMondayStart(now), 7 + WEEKDAY_MAP[w])); });
    return out;
  }

  /**
   * 规范化日期字符串为 YYYY-MM-DD 格式
   * @param {string} dateStr 原始日期字符串
   * @returns {string} 规范化后的日期
   */
  function normalizeDate(dateStr) {
    if (!dateStr || !dateStr.trim()) return '';

    dateStr = dateStr.trim();

    var weekdayDate = resolveWeekdayExpression(dateStr);
    if (weekdayDate) return weekdayDate;

    // 处理中文相对日期词
    var now = new Date();
    if (dateStr === '今天' || dateStr === '今日' || dateStr === '今天') {
      return getTodayStr();
    }
    if (dateStr === '昨天' || dateStr === '昨日') {
      var y = new Date(now);
      y.setDate(y.getDate() - 1);
      return y.getFullYear() + '-' +
        String(y.getMonth() + 1).padStart(2, '0') + '-' +
        String(y.getDate()).padStart(2, '0');
    }
    if (dateStr === '前天') {
      var bt = new Date(now);
      bt.setDate(bt.getDate() - 2);
      return bt.getFullYear() + '-' +
        String(bt.getMonth() + 1).padStart(2, '0') + '-' +
        String(bt.getDate()).padStart(2, '0');
    }
    if (dateStr === '明天' || dateStr === '明日') {
      var tm = new Date(now);
      tm.setDate(tm.getDate() + 1);
      return tm.getFullYear() + '-' +
        String(tm.getMonth() + 1).padStart(2, '0') + '-' +
        String(tm.getDate()).padStart(2, '0');
    }

    // 已经是 YYYY-MM-DD 格式
    if (/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
      return dateStr;
    }

    var year = now.getFullYear();

    // 匹配 "M月D日" / "M月D号"
    var m = dateStr.match(/(\d{1,2})月/);
    var d = dateStr.match(/(\d{1,2})[日号]/);
    if (m && d) {
      return year + '-' +
        String(parseInt(m[1])).padStart(2, '0') + '-' +
        String(parseInt(d[1])).padStart(2, '0');
    }

    // 匹配 YYYY/MM/DD 或 YYYY-MM-DD（含非标准格式如 2026-7-30）
    var ymd = dateStr.match(/(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/);
    if (ymd) {
      return ymd[1] + '-' +
        String(parseInt(ymd[2])).padStart(2, '0') + '-' +
        String(parseInt(ymd[3])).padStart(2, '0');
    }

    // 匹配 MM/DD 或 MM-DD
    var md = dateStr.match(/^(\d{1,2})[\/\-](\d{1,2})$/);
    if (md) {
      return year + '-' +
        String(parseInt(md[1])).padStart(2, '0') + '-' +
        String(parseInt(md[2])).padStart(2, '0');
    }

    // 无法识别的格式，返回空字符串（触发上层默认今天）
    return '';
  }

  // ==================== 结果解析 ====================

  /**
   * 从原始 LLM 输出中健壮地提取 JSON 文本
   * 支持以下常见脏格式：
   *   1. ```json ... ``` 或 ``` ... ``` 代码块
   *   2. 文字前缀 + JSON（"好的，这是结果: {..."）
   *   3. 文字后缀 + JSON（"{...}，希望帮到你"）
   *   4. 仅输出数组 [{...}, {...}]
   *   5. 多 code fence 场景（取第一个包含 { 或 [ 的 fence）
   * @param {string} raw LLM 原始输出
   * @returns {string} 候选 JSON 字符串
   */
  function extractJSONFromText(raw) {
    if (!raw || typeof raw !== 'string') return '';
    var str = raw;

    // ---- 第一步: 尝试剥离 ```json / ``` ----
    // 形如 ````json  ...  ``` ` 的 fence （含可能存在的 ~~~ 变体）
    var fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
    var fences = [];
    var fm;
    while ((fm = fenceRegex.exec(str)) !== null) {
      if (fm[1] && (fm[1].indexOf('{') !== -1 || fm[1].indexOf('[') !== -1)) {
        fences.push(fm[1].trim());
      }
    }
    if (fences.length > 0) {
      // 有 JSON fence 时取第一个匹配，最常见
      _log('检测到 Markdown 代码块 (' + fences.length + ' 个)，使用第一个');
      str = fences[0];
    } else {
      // 无 fence 时回退到原字符串 trim
      str = str.trim();
    }

    // ---- 第二步: 从非 JSON 上下文中截取首个 {..} 或 [..] 结构 ----
    function grabFirstBlock(src, open, close) {
      var s = src.indexOf(open);
      if (s === -1) return null;
      // 简化的括号计数法
      var depth = 0;
      var inStr = false;
      var esc = false;
      for (var i = s; i < src.length; i++) {
        var c = src.charAt(i);
        if (inStr) {
          if (esc) esc = false;
          else if (c === '\\') esc = true;
          else if (c === '"') inStr = false;
          continue;
        }
        if (c === '"') inStr = true;
        else if (c === open) depth++;
        else if (c === close) {
          depth--;
          if (depth === 0) return src.substring(s, i + 1);
        }
      }
      return null;
    }

    // 优先尝试数组（多账目场景使用数组），其次尝试对象
    var candidate = grabFirstBlock(str, '[', ']');
    if (candidate && candidate.length > 2) {
      return candidate.trim();
    }
    candidate = grabFirstBlock(str, '{', '}');
    if (candidate) {
      return candidate.trim();
    }

    // 都没找到就直接返回原内容，交给 JSON.parse 抛错
    return str;
  }

  /**
   * 清理 LLM 输出中的 Markdown 代码块标记
   * @deprecated 已被 extractJSONFromText 取代（保留以防外部调用依赖）
   */
  function cleanJsonOutput(raw) {
    return extractJSONFromText(raw);
  }

  /**
   * 解析单条记录
   * @param {Object} parsed 解析后的 JSON 对象
   * @returns {Object} 规范化后的记账数据
   */
  function normalizeType(type) {
    var s = String(type || '').trim().toLowerCase();
    if (s.indexOf('income') !== -1 || s.indexOf('收入') !== -1 || s === '收') return 'income';
    if (s.indexOf('expense') !== -1 || s.indexOf('支出') !== -1 || s.indexOf('花费') !== -1 || s === '支') return 'expense';
    return '';
  }

  function parseSingleRecord(parsed) {
    if (!parsed || typeof parsed !== 'object') {
      throw new Error('记录不是有效对象');
    }
    // ---- AI 主动返回错误对象时 ----
    if (parsed.error && !parsed.amount) {
      throw new Error('AI返回:' + parsed.error);
    }

    // ---- 字段校验: amount/type/category 三必选 ----
    var missing = [];
    if (typeof parsed.amount !== 'number') missing.push('amount(非数字)');
    else if (parsed.amount <= 0) missing.push('amount(<=0)');
    if (!parsed.type) missing.push('type');
    if (!parsed.category) missing.push('category');
    if (missing.length > 0) {
      throw new Error('缺少必要字段: ' + missing.join(', ') +
        '。实际: ' + JSON.stringify(parsed).slice(0, 150));
    }
    var recordType = normalizeType(parsed.type);
    if (!recordType) {
      throw new Error('type格式不正确（应为 expense/income 或 支出/收入）: ' +
        JSON.stringify(parsed.type).slice(0, 50));
    }

    // 日期处理：如果AI未识别到日期，直接默认为今天
    var recordDate = getTodayStr();
    if (parsed.date && typeof parsed.date === 'string' && parsed.date.trim()) {
      var normalized = normalizeDate(parsed.date);
      if (normalized) {
        recordDate = normalized;
      }
    }

    return {
      amount: Number(parsed.amount.toFixed(2)),
      type: recordType,
      category: parsed.category,
      note: parsed.note || '',
      date: recordDate
    };
  }

  /**
   * 解析 LLM 输出结果
   * 支持单条记录和多条记录数组
   * @param {string} rawResult LLM 原始输出
   * @returns {Object|Array} 结构化记账数据（单条或数组）
   */
  function parseLLMResult(rawResult) {
    var raw = (typeof rawResult === 'string') ? rawResult : (rawResult && rawResult.toString ? rawResult.toString() : '');

    // 先把候选 JSON 提取出来（带代码块清理、脏上下文截取）
    var jsonStr = extractJSONFromText(raw);

    var parsed;
    try {
      parsed = JSON.parse(jsonStr);
    } catch (firstErr) {
      // ---- 二次兜底：尝试简单字符清理 + 重新 parse ----
      _warn('首次 JSON.parse 失败(' + firstErr.message + ')，尝试清洗后再解析');
      try {
        var fixed = jsonStr
          .replace(/,\s*([\]}])/g, '$1')   // 移除 trailing comma
          .replace(/[\u201C\u201D]/g, '"')  // 中文引号替换
          .replace(/[\u2018\u2019]/g, "'");
        parsed = JSON.parse(fixed);
      } catch (secondErr) {
        _err('JSON 解析彻底失败:');
        _err('  原始输出[:400]:', raw.slice(0, 400));
        _err('  提取的候选JSON[:400]:', jsonStr.slice(0, 400));
        throw new Error('AI输出无法解析为JSON，请检查模型是否正确支持JSON输出');
      }
    }

    // ============================================================
    // 空数组 [] 场景 = 本次截图中的 bug:
    //  - 旧代码会走到 "所有记录解析失败"，然后错误地让用户去检查 API 配置
    //  - 现在我们给出明确的错误，区分"API配置问题"和"AI语义无法提取账目"
    // ============================================================
    if (Array.isArray(parsed) && parsed.length === 0) {
      _warn('LLM 返回空数组 []，表示 AI 无法从当前语句中提取到任何有效账目');
      _warn('  原始输入上下文:', raw.slice(0, 400));
      throw new Error('未能识别出有效的账目信息，请重新描述（需要包含金额和消费/收入类型）');
    }

    // ---- 数组格式（多账目）----
    if (Array.isArray(parsed)) {
      var results = [];
      var failedItems = [];
      for (var i = 0; i < parsed.length; i++) {
        try {
          results.push(parseSingleRecord(parsed[i]));
        } catch (e) {
          failedItems.push({
            idx: i + 1,
            reason: e.message,
            rawItem: JSON.stringify(parsed[i]).slice(0, 200)
          });
        }
      }
      // 输出每条失败项的诊断（便于排查 AI 返回了脏数据的情况）
      if (failedItems.length > 0) {
        _warn(failedItems.length + ' 条记录解析失败:');
        for (var k = 0; k < failedItems.length; k++) {
          _warn('  第' + failedItems[k].idx + '条:',
            '原因=', failedItems[k].reason,
            '原始=', failedItems[k].rawItem);
        }
      }
      if (results.length === 0) {
        throw new Error('未能识别出有效的账目信息，请重试或使用手动模式');
      }
      return results;
    }

    // ---- 单条记录格式 ----
    return parseSingleRecord(parsed);
  }

  // ==================== 统一入口 ====================

  /**
   * 解析自然语言记账指令
   * @param {string} text 用户输入的自然语言文本
   * @returns {Promise<Object|Array>} 结构化记账数据（单条对象或对象数组）
   * @throws {Error} 当API调用失败时抛出明确错误
   */
  async function parseTransaction(text) {
    if (!text || !text.trim()) {
      throw new Error('未识别到语音内容');
    }

    refreshConfig();

    // 检查是否配置了API
    if (!CONFIG.apiEndpoint || !CONFIG.apiEndpoint.trim()) {
      throw new Error('API地址未配置，请在「设置」中填写API地址');
    }
    if (!CONFIG.modelName || !CONFIG.modelName.trim()) {
      throw new Error('模型名称未配置，请在「设置」中填写模型名称');
    }

    _log('→ [LLM阶段] 开始AI解析，输入文字: "'+text+'"');
    _log('  使用模型: '+CONFIG.modelName+', API: '+CONFIG.apiEndpoint);

    try {
      var preparedText = resolveRelativeDates(text);
      _log('  预处理后文字: "'+preparedText+'"');
      _log('→ [LLM阶段] 调用云端API中...');
      var rawResult = await cloudInference(preparedText);
      _log('← [LLM阶段] LLM返回原始内容(前300字): "'+(rawResult||'').slice(0,300)+'"');

      _log('→ [LLM阶段] 解析JSON结果中...');
      var result = parseLLMResult(rawResult);

      // 处理结果：单条或多条
      if (Array.isArray(result)) {
        _log('✅ [LLM阶段] 多账目解析成功，共' + result.length + '条');
        for (var i=0; i<result.length; i++) {
          _log('  第'+(i+1)+'条: ¥'+result[i].amount+' '+result[i].type+' '+result[i].category+' date='+result[i].date);
        }
      } else {
        _log('✅ [LLM阶段] 单账目解析成功: ¥'+result.amount+' '+result.type+' '+result.category+' date='+result.date);
      }

      return result;

    } catch (error) {
      _err('❌ [LLM阶段] AI解析失败:', error.message || error);
      // ============================================================
      // 错误分类，避免误导用户：
      //  1. HTTP / API调用问题 → 仍建议检查网络/API配置
      //  2. 空数组/空账目/脏JSON/字段缺失 → 是语义理解问题，不建议检查API
      // ============================================================
      var msg = error.message || '';
      var isApiIssue = (
        msg.indexOf('HTTP ') !== -1 ||
        msg.indexOf('API地址未配置') !== -1 ||
        msg.indexOf('模型名称未配置') !== -1 ||
        msg.indexOf('API调用失败') !== -1 ||
        msg.indexOf('API返回格式异常') !== -1
      );
      if (isApiIssue) {
        throw new Error('AI解析失败：' + error.message +
          '。请检查API配置（地址、Key、模型名）或网络连接。');
      }
      // 语义理解类问题 → 直接抛出原始错误，不要追加"请检查API"
      throw new Error(error.message || 'AI解析失败，请重新尝试');
    }
  }

  /**
   * 解析图片中的账目信息
   * @param {string} imageInput 图片 data URL 或 http(s) URL
   * @returns {Promise<Object|Array>} 结构化记账数据
   */
  var lastImageUsedOfflineOCR = false;

  function isGLMConfigured() {
    return !!(CONFIG.glmVisionApiKey && CONFIG.glmVisionApiKey.trim() &&
      CONFIG.glmVisionModel && CONFIG.glmVisionModel.trim() &&
      CONFIG.glmVisionApiEndpoint && CONFIG.glmVisionApiEndpoint.trim());
  }

  async function tryOfflineOCR(imageInput, reason) {
    _warn('GLM-4.6V ' + reason + '，尝试离线OCR降级...');
    var ocrText = '';
    try {
      if (!global.OfflineOCRService || !global.OfflineOCRService.isAvailable()) {
        throw new Error('离线OCR服务不可用，请在Android原生应用中运行');
      }
      ocrText = await global.OfflineOCRService.recognizeImage(imageInput);
    } catch (ocrError) {
      _err('离线OCR调用失败:', ocrError.message || ocrError);
      throw new Error('GLM-4.6V ' + reason + '，且离线OCR降级失败：' +
        (ocrError.message || ocrError));
    }
    if (!ocrText || !ocrText.trim()) {
      throw new Error('GLM-4.6V ' + reason + '，且离线OCR未识别到文字');
    }
    _log('→ 离线OCR降级识别文字(前300字): "' + ocrText.slice(0, 300) + '"');
    try {
      var textParsed = await parseTransaction(ocrText);
      lastImageUsedOfflineOCR = true;
      _log('✅ 离线OCR + AI文本解析成功，共' +
        (Array.isArray(textParsed) ? textParsed.length : 1) + '条');
      return textParsed;
    } catch (aiError) {
      throw new Error('离线OCR已识别文字，但AI解析失败：' +
        (aiError.message || aiError));
    }
  }

  async function parseImage(imageInput) {
    lastImageUsedOfflineOCR = false;
    var input = String(imageInput || '').trim();
    if (!input) {
      throw new Error('未选择图片，请重新上传');
    }
    if (!/^(data:image\/|https?:\/\/)/i.test(input)) {
      throw new Error('图片格式无效，请选择 jpg/png/webp 等图片');
    }

    refreshConfig();

    if (!isGLMConfigured()) {
      _warn('GLM-4.6V 未配置，直接使用离线OCR降级');
      return await tryOfflineOCR(input, '未配置');
    }

    _log('→ [GLM图片阶段] 开始识别图片账目，模型: ' + CONFIG.glmVisionModel);

    try {
      var rawResult = await cloudImageInference(input);
      _log('← [GLM图片阶段] 模型返回原始内容(前300字): "' + (rawResult || '').slice(0, 300) + '"');

      var result = parseLLMResult(rawResult);
      if (Array.isArray(result)) {
        _log('✅ [GLM图片阶段] 识别成功，共' + result.length + '条');
      } else {
        _log('✅ [GLM图片阶段] 识别成功: ¥' + result.amount + ' ' + result.type + ' ' + result.category);
      }
      return result;
    } catch (error) {
      _err('❌ [GLM图片阶段] 图片识别失败:', error.message || error);
      var msg = error.message || '';
      return await tryOfflineOCR(input, '调用失败(' + (msg || '未知错误') + ')');
    }
  }

  // ==================== 导出 API ====================

  // ============================================================
  // 【设置页用】测试 LLM 模型连通性
  // 发送最小请求验证 API 地址/Key/模型名 三者是否正确，不做记账解析
  // ============================================================
  async function testLLMConnection() {
    try {
      _log('[测试] 开始测试 LLM 模型连接');
      refreshConfig();
      if (!CONFIG.apiEndpoint || !CONFIG.apiEndpoint.trim()) {
        return { ok: false, message: '未配置 API 地址，请在设置中填写。' };
      }
      if (!CONFIG.modelName || !CONFIG.modelName.trim()) {
        return { ok: false, message: '未配置模型名称，请在设置中填写。' };
      }
      // 只发一个非常短的 ping 请求（max_tokens=5），不消耗 token
      var endpoint = CONFIG.apiEndpoint.trim();
      if (!endpoint.endsWith('/chat/completions')) {
        endpoint = endpoint.replace(/\/$/, '') + '/chat/completions';
      }
      var body = {
        model: CONFIG.modelName.trim(),
        messages: [
          { role: 'system', content: 'You are a ping responder.' },
          { role: 'user', content: 'Reply with exactly "pong". No extra text.' }
        ],
        temperature: 0,
        max_tokens: 8
      };
      var headers = { 'Content-Type': 'application/json' };
      if (CONFIG.apiKey && CONFIG.apiKey.trim()) {
        headers['Authorization'] = 'Bearer ' + CONFIG.apiKey.trim();
      }

      var t0 = Date.now();
      var resp = await fetch(endpoint, {
        method: 'POST',
        headers: headers,
        body: JSON.stringify(body)
      });
      var dt = Date.now() - t0;

      if (!resp.ok) {
        var errText = '';
        try { errText = (await resp.text()).slice(0, 200); } catch (e) {}
        _err('[测试] LLM HTTP ' + resp.status + ': ' + errText);
        return {
          ok: false,
          message: '❌ HTTP ' + resp.status + '：' + (errText || '空响应') +
            '（耗时 ' + dt + 'ms，检查地址/Key/模型）'
        };
      }

      var data = await resp.json();
      var content = '';
      try { content = data.choices[0].message.content || ''; } catch (e) {}
      _log('[测试] LLM 响应成功，耗时 ' + dt + 'ms，模型回文:', JSON.stringify(content).slice(0, 80));
      return {
        ok: true,
        message: '✅ LLM 连接成功！模型回复: "' + (content || '(空)') + '"（耗时 ' + dt + 'ms）。'
      };
    } catch (e) {
      _err('[测试] LLM 连接失败:', e.message || e);
      return {
        ok: false,
        message: '❌ 连接失败：' + (e.message || e) + '（检查API地址/网络/Key）'
      };
    }
  }

  /**
   * 【API Key 配置页用】测试 GLM-4.6V 图片识别连接
   */
  async function testGLMVisionConnection() {
    try {
      _log('[测试] 开始测试 GLM-4.6V 图片识别连接');
      refreshConfig();
      if (!CONFIG.glmVisionApiKey || !CONFIG.glmVisionApiKey.trim()) {
        return { ok: false, message: '未配置 GLM-4.6V API Key，请在下方填写。' };
      }
      if (!CONFIG.glmVisionModel || !CONFIG.glmVisionModel.trim()) {
        return { ok: false, message: '未配置图片识别模型名称，请在下方填写。' };
      }
      var endpoint = CONFIG.glmVisionApiEndpoint ||
        'https://open.bigmodel.cn/api/paas/v4/chat/completions';
      if (!endpoint || !endpoint.trim()) {
        return { ok: false, message: '未配置图片识别 API 地址，请在下方填写。' };
      }
      if (!endpoint.trim().endsWith('/chat/completions')) {
        endpoint = endpoint.trim().replace(/\/$/, '') + '/chat/completions';
      }

      var body = {
        model: (CONFIG.glmVisionModel || 'glm-4.6v-flash').trim(),
        messages: [
          { role: 'system', content: 'You are a ping responder.' },
          { role: 'user', content: 'Reply with exactly "pong". No extra text.' }
        ],
        temperature: 0,
        max_tokens: 8
      };
      var headers = {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + CONFIG.glmVisionApiKey.trim()
      };

      var t0 = Date.now();
      var resp = await fetch(endpoint.trim(), {
        method: 'POST',
        headers: headers,
        body: JSON.stringify(body)
      });
      var dt = Date.now() - t0;

      if (!resp.ok) {
        var errText = '';
        try { errText = (await resp.text()).slice(0, 200); } catch (e) { /* ignore */ }
        _err('[测试] GLM HTTP ' + resp.status + ': ' + errText);
        return {
          ok: false,
          message: '❌ HTTP ' + resp.status + '：' + (errText || '空响应') +
            '（耗时 ' + dt + 'ms，检查 Key/模型/地址）'
        };
      }

      var data = await resp.json();
      var content = '';
      try { content = data.choices[0].message.content || ''; } catch (e) { /* ignore */ }
      _log('[测试] GLM 响应成功，耗时 ' + dt + 'ms，模型回文:', JSON.stringify(content).slice(0, 80));
      return {
        ok: true,
        message: '✅ GLM-4.6V 连接成功！模型回复: "' + (content || '(空)') + '"（耗时 ' + dt + 'ms）。'
      };
    } catch (e) {
      _err('[测试] GLM 连接失败:', e.message || e);
      return {
        ok: false,
        message: '❌ 连接失败：' + (e.message || e) + '（检查 Key/地址/网络）'
      };
    }
  }

  global.LLMService = {
    parseTransaction: parseTransaction,
    parseImage: parseImage,
    refreshConfig: refreshConfig,
    testLLMConnection: testLLMConnection,
    testGLMVisionConnection: testGLMVisionConnection,

    /**
     * 获取当前配置（供UI展示）
     * @returns {Object}
     */
    getConfig: function () {
      refreshConfig();
      return {
        modelName: CONFIG.modelName,
        apiEndpoint: CONFIG.apiEndpoint,
        hasApiKey: !!(CONFIG.apiKey && CONFIG.apiKey.trim())
      };
    },

    /**
     * 获取图片识别配置状态（供UI展示）
     */
    getGLMConfig: function () {
      refreshConfig();
      return {
        modelName: CONFIG.glmVisionModel,
        apiEndpoint: CONFIG.glmVisionApiEndpoint,
        hasApiKey: !!(CONFIG.glmVisionApiKey && CONFIG.glmVisionApiKey.trim())
      };
    },

    /**
     * 最近一次图片识别是否使用了离线OCR降级
     * @returns {boolean}
     */
    wasLastImageFallback: function () {
      return lastImageUsedOfflineOCR;
    },

    /**
     * 检查API是否已配置
     * @returns {boolean}
     */
    isConfigured: function () {
      refreshConfig();
      return !!(CONFIG.apiEndpoint && CONFIG.apiEndpoint.trim() &&
        CONFIG.modelName && CONFIG.modelName.trim());
    },

    /**
     * 获取今天的日期字符串（供外部使用）
     * @returns {string}
     */
    getTodayStr: getTodayStr
  };

  _log('LLMService 已注册（纯云端API模式）');

})(window);
