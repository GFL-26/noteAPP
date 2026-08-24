/**
 * 记一笔 App - 应用逻辑层
 * 负责：数据绑定、页面渲染、用户交互、设置管理
 */

// ============================================================
// 统一日志输出模块 Logger（增强型控制台输出）
// 作用：
//   1. 为所有 console 输出统一添加 [时间戳] [标签] 前缀
//   2. 支持分级（log/warn/error/debug），方便过滤
//   3. 环形缓冲最近200条日志，便于调试时追溯
//   4. 生产环境可通过 Logger.silent = true 一键静默
// ============================================================
(function (global) {
  'use strict';
  var MAX_LOGS = 200;
  var buffer = [];
  var tags = {};

  function pad(n) { return n < 10 ? '0' + n : '' + n; }
  function timestamp() {
    var d = new Date();
    return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()) + '.' +
      String(d.getMilliseconds()).padStart(3, '0');
  }
  function pushBuffer(level, tag, args) {
    try {
      buffer.push({ t: timestamp(), l: level, tag: tag, m: Array.prototype.slice.call(args) });
      if (buffer.length > MAX_LOGS) buffer.shift();
    } catch (e) { /* ignore */ }
  }

  /**
   * 创建一个带标签的子 logger（每个模块使用自己的标签）
   * @param {string} tag 标签名，如 'App' / 'Voice' / 'LLM'
   */
  function create(tag) {
    if (tags[tag]) return tags[tag];
    var prefix = '[' + tag + ']';
    var t = {
      tag: tag,
      silent: false,
      log: function () {
        if (t.silent) return;
        pushBuffer('log', tag, arguments);
        console.log.apply(console, ['[' + timestamp() + '] ' + prefix].concat(Array.prototype.slice.call(arguments)));
      },
      warn: function () {
        if (t.silent) return;
        pushBuffer('warn', tag, arguments);
        console.warn.apply(console, ['[' + timestamp() + '] ' + prefix].concat(Array.prototype.slice.call(arguments)));
      },
      error: function () {
        if (t.silent) return;
        pushBuffer('error', tag, arguments);
        console.error.apply(console, ['[' + timestamp() + '] ' + prefix].concat(Array.prototype.slice.call(arguments)));
      },
      debug: function () {
        if (t.silent) return;
        pushBuffer('debug', tag, arguments);
        console.debug.apply(console, ['[' + timestamp() + '] ' + prefix].concat(Array.prototype.slice.call(arguments)));
      }
    };
    tags[tag] = t;
    return t;
  }

  global.Logger = {
    create: create,
    /** 获取最近N条日志（默认全部缓冲） */
    getLogs: function (n) {
      return n ? buffer.slice(-n) : buffer.slice();
    },
    /** 清空缓冲 */
    clear: function () { buffer = []; },
    /** 以易读格式 dump 到控制台 */
    dump: function () {
      console.groupCollapsed('%c[Logger] 最近日志（' + buffer.length + '条）',
        'color:#4f6ef7;font-weight:600');
      buffer.forEach(function (e) {
        var style = e.l === 'error' ? 'color:#ff3b30' : (e.l === 'warn' ? 'color:#ff9500' : 'color:#86868b');
        console.log('%c[' + e.t + '][' + e.l.toUpperCase() + '][' + e.tag + ']',
          style, e.m.map(function (x) { return typeof x === 'object' ? JSON.stringify(x) : x; }).join(' '));
      });
      console.groupEnd();
    },
    silent: false
  };
})(window);
// 预置常用模块 logger
var _logApp = window.Logger.create('App');
var _logVoice = window.Logger.create('Voice');
var _logLLM = window.Logger.create('LLM');
var _logDB = window.Logger.create('DB');
var _logUI = window.Logger.create('UI');

// ==================== 全局状态 ====================
let currentExpenseCatId = null;      // 首页当前选中的分类ID
let currentType = 'expense';         // 首页当前类型 expense|income
let currentRecordDate = new Date();  // 记录页当前查看日期
let currentStatsMonth = new Date();  // 统计页当前查看月份
let appManualDate = new Date(); // app.js 独立使用，避免与 app.html 的 manualSelectedDate 冲突

// ==================== 初始化 ====================

/**
 * App 初始化入口
 * 1. 初始化 SQLite 数据库（建表、插入预设数据）
 * 2. 应用用户保存的设置（主题、深色模式等）
 * 3. 渲染所有页面
 * 4. 绑定交互事件
 *
 * 关键修复：即使数据库初始化失败，也要执行 applySettings 和 bindEvents，
 * 确保 API 配置能从 localStorage 兜底读取并填充到输入框，
 * 以及 blur 事件能正常绑定（用户输入的配置能保存到 localStorage）。
 */
async function initApp() {
  var dbOk = false;
  try {
    await window.Database.init();
    dbOk = true;
    _logDB.log('数据库初始化完成');
  } catch (err) {
    _logDB.error('数据库初始化失败，将使用 localStorage 兜底模式:', err.message || err);
  }

  // 无论数据库是否成功，都要执行以下操作：
  // - applySettings: 从数据库或 localStorage 读取配置填充输入框
  // - bindEvents: 绑定 blur 事件，确保用户输入的配置能保存
  try {
    await applySettings();
  } catch (e) {
    _logApp.error('applySettings 失败:', e.message || e);
  }

  // 渲染页面仅在数据库可用时执行（依赖数据库查询）
  if (dbOk) {
    try {
      renderHome();
      renderRecords();
      renderStats();
    } catch (e) {
      _logUI.error('页面渲染失败:', e.message || e);
    }
  }

  try {
    bindEvents();
  } catch (e) {
    _logApp.error('bindEvents 失败:', e.message || e);
  }

  _logApp.log('初始化完成（数据库:', dbOk ? '正常' : '不可用，已降级', '）');
  // 页面加载时注册语音UI清理钩子（修复悬浮窗残留bug）
  registerVoiceUICleanupHooks();
}

// ==================== 首页 (pageHome) ====================

/** 渲染首页所有动态内容 */
function renderHome() {
  renderBalanceCard();
  renderCategoryGrid();
}

/** 渲染余额卡片：当前余额、本月支出、本月收入 */
function renderBalanceCard() {
  const currentMonth = window.Database.getCurrentMonth();
  const range = window.Database.getMonthRange(currentMonth);
  const summary = window.Database.getSummary(range.startDate, range.endDate);
  const netBalance = summary.totalIncome - summary.totalExpense;
  const sign = netBalance < 0 ? '-' : '';

  document.querySelector('.balance-label').textContent = '本月结余';
  document.querySelector('.balance-amount').innerHTML =
    `${sign}<span class="currency">¥</span>${formatMoney(Math.abs(netBalance))}`;

  document.querySelector('.balance-meta').innerHTML = `
    <span>📉 本月支出 ¥${formatMoney(summary.totalExpense)}</span>
    <span>📈 本月收入 ¥${formatMoney(summary.totalIncome)}</span>
  `;
}

/** 渲染分类网格：从数据库读取分类，按类型过滤 */
function renderCategoryGrid() {
  const categories = window.Database.getCategories(currentType);
  const grid = document.getElementById('categoryGrid');

  if (categories.length === 0) {
    grid.innerHTML = '<div style="text-align:center;color:var(--text-tertiary);padding:20px">暂无分类</div>';
    currentExpenseCatId = null;
    return;
  }

  grid.innerHTML = categories.map((cat, idx) => `
    <div class="category-item ${idx === 0 ? 'active' : ''}"
         data-id="${cat.id}" data-type="${cat.type}">
      <div class="icon" style="background:${cat.color}20;color:${cat.color}">${cat.icon}</div>
      <span>${cat.name}</span>
    </div>
  `).join('');

  grid.querySelectorAll('.category-item').forEach(el => {
    el.addEventListener('click', () => {
      grid.querySelectorAll('.category-item').forEach(c => c.classList.remove('active'));
      el.classList.add('active');
      currentExpenseCatId = parseInt(el.dataset.id);
    });
  });

  currentExpenseCatId = categories[0].id;
}

/** 提交手动记账表单 */
function submitTransaction() {
  _logApp.log('👉 用户点击：提交手动记账');
  const amountInput = document.querySelector('#manualArea input[type="number"]');
  const noteInput = document.querySelector('#manualArea textarea');
  const amount = parseFloat(amountInput.value);

  if (!amount || amount <= 0 || isNaN(amount)) {
    _logApp.warn('金额校验失败：'+amountInput.value);
    showToast('请输入有效金额');
    return;
  }
  if (!currentExpenseCatId) {
    _logApp.warn('未选择分类');
    showToast('请选择分类');
    return;
  }

  const dateStr = formatDateYYYYMMDD(appManualDate);
  const now = new Date();
  const timeStr = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;

  _logApp.log('→ 写入数据库: ¥'+amount+' '+currentType+' catId='+currentExpenseCatId+' date='+dateStr);
  window.Database.addTransaction({
    amount: amount,
    type: currentType,
    category_id: currentExpenseCatId,
    note: noteInput.value.trim() || '',
    record_date: dateStr,
    record_time: timeStr
  });
  _logApp.log('✅ 手动记账已保存');

  // 清空表单
  amountInput.value = '';
  noteInput.value = '';
  appManualDate = new Date();
  document.getElementById('manualDateBtn').textContent = '📅 今天';

  // 刷新所有页面
  renderBalanceCard();
  renderRecords();
  renderStats();

  showToast('✅ 记账成功');
}

// 覆盖内联脚本的 manualConfirm，使其真正保存数据
function manualConfirm() {
  _logApp.log('👉 manualConfirm 被调用 → 转发到 submitTransaction');
  submitTransaction();
}

/**
 * 通用日期选择器（自定义 UI，兼容 Capacitor WebView）
 *
 * 设计原因：
 *   Android WebView 中 <input type="date"> 的 showPicker() / focus+click
 *   在多个版本上不可用或静默失败，导致点击日期按钮无反应。
 *   这里改用纯 HTML/CSS/JS 实现自定义日期选择器，完全不依赖原生 input。
 *
 * 支持：
 *   - 'date' 模式：年-月-日 选择
 *   - 'month' 模式：年-月 选择
 *
 * @param {Date} currentDate 当前日期
 * @param {Function} onConfirm 选择完成后的回调，参数为 Date
 * @param {string} mode 'date' 或 'month'
 */
function showDatePicker(currentDate, onConfirm, mode) {
  // 移除已存在的选择器（避免重复）
  const existing = document.getElementById('__customDatePickerOverlay');
  if (existing) existing.parentNode.removeChild(existing);

  const isMonthMode = (mode === 'month');
  const today = new Date();
  // 复制一份，避免修改外部传入的 Date 对象
  const selectedDate = new Date(currentDate);
  if (isNaN(selectedDate.getTime())) {
    selectedDate.setTime(today.getTime());
  }
  // 临时显示用的年月（选择月份时不显示日）
  let viewYear = selectedDate.getFullYear();
  let viewMonth = selectedDate.getMonth();

  // ===== 创建遮罩层 =====
  const overlay = document.createElement('div');
  overlay.id = '__customDatePickerOverlay';
  overlay.style.cssText = [
    'position:fixed', 'top:0', 'left:0', 'right:0', 'bottom:0',
    'background:rgba(0,0,0,0.5)', 'z-index:10000',
    'display:flex', 'align-items:flex-end', 'justify-content:center',
    'font-family:-apple-system,"Inter","Noto Sans SC",system-ui,sans-serif'
  ].join(';');

  // ===== 创建选择器面板 =====
  const panel = document.createElement('div');
  panel.style.cssText = [
    'background:#fff', 'width:100%', 'max-width:420px',
    'border-radius:16px 16px 0 0', 'padding:16px 16px 24px',
    'box-shadow:0 -4px 24px rgba(0,0,0,0.15)', 'user-select:none',
    'animation:datePickerSlideUp 0.25s ease-out'
  ].join(';');

  // 添加动画样式（一次性）
  if (!document.getElementById('__datePickerStyle')) {
    const styleEl = document.createElement('style');
    styleEl.id = '__datePickerStyle';
    styleEl.textContent = '@keyframes datePickerSlideUp{from{transform:translateY(100%)}to{transform:translateY(0)}}';
    document.head.appendChild(styleEl);
  }

  // ===== 顶部：标题 + 关闭按钮 =====
  const header = document.createElement('div');
  header.style.cssText = 'display:flex;justify-content:space-between;align-items:center;padding:0 4px 12px;';
  const title = document.createElement('div');
  title.style.cssText = 'font-size:16px;font-weight:600;color:#1d1d1f;';
  title.textContent = isMonthMode ? '选择月份' : '选择日期';
  const closeBtn = document.createElement('button');
  closeBtn.textContent = '✕';
  closeBtn.style.cssText = 'background:none;border:none;font-size:18px;color:#86868b;cursor:pointer;padding:4px 8px;';
  closeBtn.onclick = function() { closePicker(); };
  header.appendChild(title);
  header.appendChild(closeBtn);
  panel.appendChild(header);

  // ===== 月份导航 =====
  const nav = document.createElement('div');
  nav.style.cssText = 'display:flex;align-items:center;justify-content:space-between;margin-bottom:12px;';
  const prevBtn = document.createElement('button');
  prevBtn.innerHTML = '‹';
  prevBtn.style.cssText = 'width:36px;height:36px;border-radius:50%;border:none;background:#f5f5f7;color:#1d1d1f;font-size:22px;cursor:pointer;';
  const navText = document.createElement('div');
  navText.style.cssText = 'font-size:15px;font-weight:600;color:#1d1d1f;cursor:pointer;';
  const nextBtn = document.createElement('button');
  nextBtn.innerHTML = '›';
  nextBtn.style.cssText = 'width:36px;height:36px;border-radius:50%;border:none;background:#f5f5f7;color:#1d1d1f;font-size:22px;cursor:pointer;';
  nav.appendChild(prevBtn);
  nav.appendChild(navText);
  nav.appendChild(nextBtn);
  panel.appendChild(nav);

  // ===== 日期网格容器（month 模式只显示月份网格） =====
  const gridWrap = document.createElement('div');
  gridWrap.style.cssText = 'overflow:hidden;';
  panel.appendChild(gridWrap);

  // ===== 底部按钮 =====
  const btnRow = document.createElement('div');
  btnRow.style.cssText = 'display:flex;gap:8px;margin-top:16px;';
  const todayBtn = document.createElement('button');
  todayBtn.textContent = '今天';
  todayBtn.style.cssText = 'flex:1;padding:10px;border:1.5px solid #e5e5ea;border-radius:10px;background:#fff;color:#1d1d1f;font-size:14px;font-weight:500;cursor:pointer;';
  const confirmBtn = document.createElement('button');
  confirmBtn.textContent = '确定';
  confirmBtn.style.cssText = 'flex:1;padding:10px;border:none;border-radius:10px;background:#4f6ef7;color:#fff;font-size:14px;font-weight:600;cursor:pointer;';
  btnRow.appendChild(todayBtn);
  btnRow.appendChild(confirmBtn);
  panel.appendChild(btnRow);

  overlay.appendChild(panel);
  document.body.appendChild(overlay);

  // ===== 渲染函数 =====
  function renderNav() {
    navText.textContent = viewYear + '年' + (viewMonth + 1) + '月';
  }

  function renderDateGrid() {
    gridWrap.innerHTML = '';
    // 星期表头
    const weekHeader = document.createElement('div');
    weekHeader.style.cssText = 'display:grid;grid-template-columns:repeat(7,1fr);gap:2px;margin-bottom:6px;';
    ['日', '一', '二', '三', '四', '五', '六'].forEach(function(w) {
      const cell = document.createElement('div');
      cell.textContent = w;
      cell.style.cssText = 'text-align:center;font-size:12px;color:#86868b;font-weight:600;padding:4px 0;';
      weekHeader.appendChild(cell);
    });
    gridWrap.appendChild(weekHeader);

    // 计算当月第一天是周几
    const firstDay = new Date(viewYear, viewMonth, 1).getDay();
    const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate();
    // 上月末尾几天（用于填充前置空格）
    const prevDaysInMonth = new Date(viewYear, viewMonth, 0).getDate();

    const grid = document.createElement('div');
    grid.style.cssText = 'display:grid;grid-template-columns:repeat(7,1fr);gap:2px;';

    // 前置日期（上月末尾）
    for (let i = firstDay - 1; i >= 0; i--) {
      const day = prevDaysInMonth - i;
      grid.appendChild(makeDayCell(day, true));
    }
    // 当月日期
    for (let day = 1; day <= daysInMonth; day++) {
      grid.appendChild(makeDayCell(day, false));
    }
    // 后置日期（补齐 42 格 = 6 行）
    const totalCells = firstDay + daysInMonth;
    const remaining = (7 - (totalCells % 7)) % 7;
    for (let day = 1; day <= remaining; day++) {
      grid.appendChild(makeDayCell(day, true));
    }

    gridWrap.appendChild(grid);
  }

  function makeDayCell(day, isOtherMonth) {
    const cell = document.createElement('div');
    cell.textContent = day;
    cell.style.cssText = [
      'text-align:center', 'font-size:14px', 'padding:8px 0',
      'border-radius:8px', 'cursor:pointer', 'transition:background 0.15s'
    ].join(';');
    if (isOtherMonth) {
      cell.style.color = '#aeaeb2';
    } else {
      cell.style.color = '#1d1d1f';
    }
    // 当前选中日期高亮
    const cellDate = new Date(viewYear, viewMonth, day);
    if (!isOtherMonth &&
        cellDate.getFullYear() === selectedDate.getFullYear() &&
        cellDate.getMonth() === selectedDate.getMonth() &&
        cellDate.getDate() === selectedDate.getDate()) {
      cell.style.background = '#4f6ef7';
      cell.style.color = '#fff';
      cell.style.fontWeight = '600';
    }
    // 今天标记
    if (!isOtherMonth &&
        cellDate.getFullYear() === today.getFullYear() &&
        cellDate.getMonth() === today.getMonth() &&
        cellDate.getDate() === today.getDate()) {
      if (cell.style.background !== '#4f6ef7') {
        cell.style.border = '1.5px solid #4f6ef7';
      }
    }
    if (!isOtherMonth) {
      cell.onmouseenter = function() {
        if (cell.style.background !== '#4f6ef7') cell.style.background = '#f5f5f7';
      };
      cell.onmouseleave = function() {
        if (cell.style.background !== 'rgb(79, 110, 247)') cell.style.background = 'transparent';
      };
      cell.onclick = function() {
        selectedDate.setFullYear(viewYear);
        selectedDate.setMonth(viewMonth);
        selectedDate.setDate(day);
        renderDateGrid();
      };
    }
    return cell;
  }

  function renderMonthGrid() {
    gridWrap.innerHTML = '';
    const grid = document.createElement('div');
    grid.style.cssText = 'display:grid;grid-template-columns:repeat(3,1fr);gap:8px;';
    const monthNames = ['1月', '2月', '3月', '4月', '5月', '6月',
                        '7月', '8月', '9月', '10月', '11月', '12月'];
    monthNames.forEach(function(name, idx) {
      const cell = document.createElement('div');
      cell.textContent = name;
      cell.style.cssText = [
        'text-align:center', 'font-size:14px', 'padding:14px 0',
        'border-radius:10px', 'cursor:pointer', 'transition:background 0.15s'
      ].join(';');
      // 当前选中年月高亮
      if (viewYear === selectedDate.getFullYear() && idx === selectedDate.getMonth()) {
        cell.style.background = '#4f6ef7';
        cell.style.color = '#fff';
        cell.style.fontWeight = '600';
      } else {
        cell.style.color = '#1d1d1f';
        cell.onmouseenter = function() { cell.style.background = '#f5f5f7'; };
        cell.onmouseleave = function() { cell.style.background = 'transparent'; };
      }
      cell.onclick = function() {
        selectedDate.setFullYear(viewYear);
        selectedDate.setMonth(idx);
        selectedDate.setDate(1);
        // 月份选择后直接确认关闭
        confirmSelection();
      };
      grid.appendChild(cell);
    });
    gridWrap.appendChild(grid);
  }

  function render() {
    renderNav();
    if (isMonthMode) {
      renderMonthGrid();
    } else {
      renderDateGrid();
    }
  }

  // ===== 导航事件 =====
  prevBtn.onclick = function() {
    if (isMonthMode) {
      viewYear--;
    } else {
      viewMonth--;
      if (viewMonth < 0) { viewMonth = 11; viewYear--; }
    }
    render();
  };
  nextBtn.onclick = function() {
    if (isMonthMode) {
      viewYear++;
    } else {
      viewMonth++;
      if (viewMonth > 11) { viewMonth = 0; viewYear++; }
    }
    render();
  };
  // 月份模式下点击标题可切换年份选择（简化为：点击标题直接前/后切年）
  navText.onclick = function() {
    if (isMonthMode) {
      // 不做复杂切换，仅显示提示
    }
  };

  // ===== 底部按钮事件 =====
  todayBtn.onclick = function() {
    selectedDate.setTime(today.getTime());
    viewYear = today.getFullYear();
    viewMonth = today.getMonth();
    render();
  };
  confirmBtn.onclick = function() {
    confirmSelection();
  };

  function confirmSelection() {
    if (onConfirm) {
      // 月份模式下，日期设为1号
      if (isMonthMode) {
        selectedDate.setDate(1);
      }
      onConfirm(new Date(selectedDate));
    }
    closePicker();
  }

  function closePicker() {
    if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
  }

  // 点击遮罩外部关闭
  overlay.addEventListener('click', function(e) {
    if (e.target === overlay) closePicker();
  });

  // 初始渲染
  render();
}

// 覆盖内联脚本的 pickManualDate，使用独立的 appManualDate 变量
function pickManualDate() {
  _logApp.log('👉 用户点击：选择手动记账日期');
  showDatePicker(appManualDate, function(dt) {
    appManualDate = dt;
    const today = new Date();
    if (dt.toDateString() === today.toDateString()) {
      document.getElementById('manualDateBtn').textContent = '📅 今天';
    } else {
      document.getElementById('manualDateBtn').textContent = `📅 ${dt.getFullYear()}年${dt.getMonth()+1}月${dt.getDate()}日`;
    }
    _logApp.log('  手动日期已选: '+formatDateYYYYMMDD(dt));
  }, 'date');
}

// ==================== 记录页 (pageRecords) ====================

/** 渲染记录页 */
function renderRecords() {
  const dateStr = formatDateYYYYMMDD(currentRecordDate);
  const weekdayNames = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  const weekdayStr = weekdayNames[currentRecordDate.getDay()];

  document.getElementById('recordDateText').textContent =
    `${currentRecordDate.getMonth() + 1}月${currentRecordDate.getDate()}日 ${weekdayStr}`;

  const transactions = window.Database.getTransactionsByDate(dateStr);

  // 当日汇总
  let dayExpense = 0, dayCount = 0;
  transactions.forEach(t => {
    if (t.type === 'expense') { dayExpense += t.amount; dayCount++; }
  });

  document.querySelector('.daily-total').textContent = `📉 今日支出 ¥${formatMoney(dayExpense)}`;
  document.querySelector('.daily-count').textContent = `${dayCount}笔`;

  // 与前一天对比
  const prevDate = new Date(currentRecordDate);
  prevDate.setDate(prevDate.getDate() - 1);
  const prevTrans = window.Database.getTransactionsByDate(formatDateYYYYMMDD(prevDate));
  let prevExpense = 0;
  prevTrans.forEach(t => { if (t.type === 'expense') prevExpense += t.amount; });

  const diff = dayExpense - prevExpense;
  const diffEl = document.getElementById('dailyDiff');
  if (diff > 0.01) {
    diffEl.className = 'daily-diff up';
    diffEl.textContent = `↑ 比昨天 +¥${formatMoney(diff)}`;
  } else if (diff < -0.01) {
    diffEl.className = 'daily-diff down';
    diffEl.textContent = `↓ 比昨天 -¥${formatMoney(Math.abs(diff))}`;
  } else {
    diffEl.className = 'daily-diff flat';
    diffEl.textContent = '— 与昨天持平';
  }

  renderTimeline(transactions);
  renderCatMini(transactions);
  renderWeekChart();
}

/** 渲染时间线（从早到晚） */
function renderTimeline(transactions) {
  const timeline = document.getElementById('recordTimeline');
  const sorted = [...transactions].reverse();

  if (sorted.length === 0) {
    timeline.innerHTML = '<div style="text-align:center;color:var(--text-tertiary);padding:40px 0;font-size:14px">暂无记录</div>';
    return;
  }

  timeline.innerHTML = sorted.map(t => `
    <div class="timeline-line record-compact">
      <div class="timeline-dot" style="background:${t.category_color || '#999'}"></div>
      <span class="record-time2">${t.record_time}</span>
      <span class="record-cat">${t.category_icon || ''} ${t.category_name || '未知'}</span>
      <span class="record-note2">${t.note ? '· ' + t.note : ''}</span>
      <span style="margin-left:auto"></span>
      <span class="record-amt ${t.type}">${t.type === 'expense' ? '-' : '+'}¥${formatMoney(t.amount)}</span>
    </div>
  `).join('');
}

/** 渲染分类迷你条 */
function renderCatMini(transactions) {
  const catMap = {};
  let maxAmount = 0;

  transactions.filter(t => t.type === 'expense').forEach(t => {
    const key = t.category_name;
    if (!catMap[key]) {
      catMap[key] = { name: key, amount: 0, color: t.category_color || '#999' };
    }
    catMap[key].amount += t.amount;
    if (catMap[key].amount > maxAmount) maxAmount = catMap[key].amount;
  });

  const data = Object.values(catMap).sort((a, b) => b.amount - a.amount);
  const list = document.getElementById('catMiniList');

  if (data.length === 0) {
    list.innerHTML = '<div style="text-align:center;color:var(--text-tertiary);padding:10px 0;font-size:13px">暂无支出</div>';
    return;
  }

  list.innerHTML = data.map(d => `
    <div class="cat-mini-item">
      <div class="cat-mini-dot" style="background:${d.color}"></div>
      <span class="cat-mini-name">${d.name}</span>
      <div class="cat-mini-bar-wrap">
        <div class="cat-mini-bar" style="width:${maxAmount > 0 ? (d.amount / maxAmount * 100) : 0}%;background:${d.color}"></div>
      </div>
      <span class="cat-mini-amt">¥${formatMoney(d.amount)}</span>
    </div>
  `).join('');
}

/** 渲染周支出趋势图（以记录页当前日期所在周为准） */
function renderWeekChart() {
  const anchor = currentRecordDate || new Date();
  const today = new Date();
  const dayNames = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  const monday = new Date(anchor);
  monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
  const sunday = new Date(monday);
  sunday.setDate(sunday.getDate() + 6);
  const todayStr = formatDateYYYYMMDD(today);

  const weekData = [];
  const weekDays = [];

  for (let i = 0; i < 7; i++) {
    const d = new Date(monday);
    d.setDate(d.getDate() + i);
    const dateStr = formatDateYYYYMMDD(d);
    const trans = window.Database.getTransactionsByDate(dateStr);
    let expense = 0;
    trans.forEach(t => { if (t.type === 'expense') expense += t.amount; });
    weekData.push(expense);
    weekDays.push(dateStr === todayStr ? '今天' : dayNames[d.getDay()]);
  }

  const titleEl = document.getElementById('weekTrendTitle');
  if (titleEl) {
    const isCurrentWeek = todayStr >= formatDateYYYYMMDD(monday) && todayStr <= formatDateYYYYMMDD(sunday);
    titleEl.textContent = (isCurrentWeek ? '📊 本周支出趋势' : '📊 周支出趋势') +
      ' · ' + formatDateYYYYMMDD(monday) + ' ~ ' + formatDateYYYYMMDD(sunday);
  }

  const cv = document.getElementById('weekChart');
  const container = cv.parentElement;
  const cw = Math.max(container.clientWidth - 24, 0);
  cv.style.maxWidth = '100%';
  cv.width = Math.max(cw * 2, 280); cv.height = 140;
  const w = cv.width, h = cv.height;
  const ctx = cv.getContext('2d');
  const pt = { t: 4, b: 10, l: 24, r: 8 };
  const cw2 = w - pt.l - pt.r, ch2 = h - pt.t - pt.b;
  const mv = Math.max(...weekData, 1);
  const sx = cw2 / (weekData.length - 1);

  document.getElementById('weekLabels').innerHTML = weekDays.map(d => `<span>${d}</span>`).join('');
  ctx.clearRect(0, 0, w, h);

  const gd = ctx.createLinearGradient(0, pt.t, 0, h - pt.b);
  gd.addColorStop(0, 'rgba(79,110,247,0.2)');
  gd.addColorStop(1, 'rgba(79,110,247,0.01)');

  ctx.beginPath();
  weekData.forEach((v, i) => {
    const x = pt.l + i * sx, y = pt.t + ch2 - (v / mv) * ch2;
    i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
  });
  const lx = pt.l + (weekData.length - 1) * sx;
  ctx.lineTo(lx, pt.t + ch2); ctx.lineTo(pt.l, pt.t + ch2); ctx.closePath();
  ctx.fillStyle = gd; ctx.fill();

  ctx.beginPath();
  weekData.forEach((v, i) => {
    const x = pt.l + i * sx, y = pt.t + ch2 - (v / mv) * ch2;
    i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
  });
  ctx.strokeStyle = '#4f6ef7'; ctx.lineWidth = 2; ctx.lineJoin = 'round'; ctx.stroke();

  const tx = pt.l + (weekData.length - 1) * sx;
  const ty = pt.t + ch2 - (weekData[weekData.length - 1] / mv) * ch2;
  ctx.beginPath(); ctx.arc(tx, ty, 4, 0, 2 * Math.PI); ctx.fillStyle = '#4f6ef7'; ctx.fill();
  ctx.beginPath(); ctx.arc(tx, ty, 2, 0, 2 * Math.PI); ctx.fillStyle = 'white'; ctx.fill();

  ctx.fillStyle = '#aeaeb2'; ctx.font = '8px sans-serif'; ctx.textAlign = 'center';
  weekData.forEach((v, i) => {
    const x = pt.l + i * sx;
    if (v > 0) ctx.fillText(`¥${Math.round(v)}`, x, h - 2);
  });
}

// ==================== 统计页 (pageStats) ====================

/** 渲染统计页 */
function renderStats() {
  const monthStr = formatDateYYYYMM(currentStatsMonth);
  const range = window.Database.getMonthRange(monthStr);

  const now = new Date();
  const isCurrentMonth = currentStatsMonth.getMonth() === now.getMonth() &&
    currentStatsMonth.getFullYear() === now.getFullYear();
  document.getElementById('statsDateText').textContent =
    isCurrentMonth ? `本月 · ${currentStatsMonth.getMonth() + 1}月` :
      `${currentStatsMonth.getFullYear()}年${currentStatsMonth.getMonth() + 1}月`;

  const summary = window.Database.getSummary(range.startDate, range.endDate);

  // 上月环比
  const prevMonth = new Date(currentStatsMonth);
  prevMonth.setMonth(prevMonth.getMonth() - 1);
  const prevMonthStr = formatDateYYYYMM(prevMonth);
  const prevRange = window.Database.getMonthRange(prevMonthStr);
  const prevSummary = window.Database.getSummary(prevRange.startDate, prevRange.endDate);

  const expenseChange = prevSummary.totalExpense > 0
    ? ((summary.totalExpense - prevSummary.totalExpense) / prevSummary.totalExpense * 100) : 0;
  const incomeChange = prevSummary.totalIncome > 0
    ? ((summary.totalIncome - prevSummary.totalIncome) / prevSummary.totalIncome * 100) : 0;

  const cards = document.querySelectorAll('.stats-card');
  cards[0].querySelector('.value').textContent = `¥${formatMoney(summary.totalExpense)}`;
  const expenseSub = cards[0].querySelector('.sub');
  expenseSub.textContent = `较上月 ${expenseChange >= 0 ? '↑' : '↓'}${Math.abs(expenseChange).toFixed(1)}%`;
  expenseSub.style.color = expenseChange >= 0 ? 'var(--red)' : 'var(--green)';

  cards[1].querySelector('.value').textContent = `¥${formatMoney(summary.totalIncome)}`;
  const incomeSub = cards[1].querySelector('.sub');
  incomeSub.textContent = `较上月 ${incomeChange >= 0 ? '↑' : '↓'}${Math.abs(incomeChange).toFixed(1)}%`;

  const catSummary = window.Database.getCategorySummaryByMonth(monthStr);
  drawDonutChart(catSummary, summary.totalExpense);
  drawTrendChart(monthStr);
  drawBreakdownChart(catSummary);
}

/** 绘制支出分类环形图 */
function drawDonutChart(catSummary, totalExpense) {
  const cv = document.getElementById('donutCanvas');
  const ctx = cv.getContext('2d');
  const w = cv.width / 2;
  ctx.clearRect(0, 0, cv.width, cv.height);

  if (catSummary.length === 0 || totalExpense <= 0) {
    ctx.beginPath(); ctx.arc(w, w, 86, 0, 2 * Math.PI);
    ctx.strokeStyle = '#e5e5ea'; ctx.lineWidth = 22; ctx.stroke();
    document.querySelector('.donut-center .total').textContent = '¥0';
    document.getElementById('donutLegend').innerHTML =
      '<div style="color:var(--text-tertiary);text-align:center;font-size:13px">暂无支出数据</div>';
    document.getElementById('breakdownList').innerHTML = '';
    return;
  }

  const r = 86, lw = 22; let sa = -Math.PI / 2;
  catSummary.forEach(d => {
    const sl = (d.total / totalExpense) * 2 * Math.PI;
    ctx.beginPath(); ctx.arc(w, w, r, sa, sa + sl);
    ctx.strokeStyle = d.color; ctx.lineWidth = lw; ctx.lineCap = 'round'; ctx.stroke();
    sa += sl;
  });

  document.querySelector('.donut-center .total').textContent = `¥${formatMoney(totalExpense)}`;
  document.getElementById('donutLegend').innerHTML = catSummary.slice(0, 5).map(d => `
    <div class="legend-item"><div class="legend-dot" style="background:${d.color}"></div>
    <span>${d.category_name}</span><span class="amt">¥${formatMoney(d.total)}</span></div>
  `).join('');
}

/** 绘制月度趋势折线图 */
function drawTrendChart(monthStr) {
  const cv = document.getElementById('trendCanvas');
  const ctx = cv.getContext('2d');
  const w = cv.width, h = cv.height;
  const pt = { t: 8, b: 18, l: 26, r: 6 };

  const [year, month] = monthStr.split('-');
  const lastDay = new Date(parseInt(year), parseInt(month), 0).getDate();
  const dailyData = [];
  for (let day = 1; day <= lastDay; day++) {
    const dateStr = `${monthStr}-${String(day).padStart(2, '0')}`;
    const trans = window.Database.getTransactionsByDate(dateStr);
    let expense = 0;
    trans.forEach(t => { if (t.type === 'expense') expense += t.amount; });
    dailyData.push(expense);
  }

  ctx.clearRect(0, 0, w, h);
  if (dailyData.every(v => v === 0)) {
    ctx.fillStyle = '#aeaeb2'; ctx.font = '14px sans-serif'; ctx.textAlign = 'center';
    ctx.fillText('暂无数据', w / 2, h / 2); return;
  }

  const cw = w - pt.l - pt.r, ch = h - pt.t - pt.b;
  const mv = Math.max(...dailyData, 1);
  const sx = cw / (dailyData.length - 1);

  const gd = ctx.createLinearGradient(0, pt.t, 0, h - pt.b);
  gd.addColorStop(0, 'rgba(79,110,247,0.25)'); gd.addColorStop(1, 'rgba(79,110,247,0.01)');

  ctx.beginPath();
  dailyData.forEach((v, i) => {
    const x = pt.l + i * sx, y = pt.t + ch - (v / mv) * ch;
    i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
  });
  const lx = pt.l + (dailyData.length - 1) * sx;
  ctx.lineTo(lx, pt.t + ch); ctx.lineTo(pt.l, pt.t + ch); ctx.closePath();
  ctx.fillStyle = gd; ctx.fill();

  ctx.beginPath();
  dailyData.forEach((v, i) => {
    const x = pt.l + i * sx, y = pt.t + ch - (v / mv) * ch;
    i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
  });
  ctx.strokeStyle = '#4f6ef7'; ctx.lineWidth = 2.5; ctx.lineJoin = 'round'; ctx.stroke();

  [0, Math.floor(dailyData.length / 4), Math.floor(dailyData.length / 2),
    Math.floor(dailyData.length * 3 / 4), dailyData.length - 1].forEach(i => {
      const x = pt.l + i * sx, y = pt.t + ch - (dailyData[i] / mv) * ch;
      ctx.beginPath(); ctx.arc(x, y, 3, 0, 2 * Math.PI); ctx.fillStyle = '#4f6ef7'; ctx.fill();
      ctx.beginPath(); ctx.arc(x, y, 1.8, 0, 2 * Math.PI); ctx.fillStyle = 'white'; ctx.fill();
    });

  ctx.fillStyle = '#aeaeb2'; ctx.font = '9px sans-serif'; ctx.textAlign = 'center';
  for (let i = 0; i < dailyData.length; i += 5) {
    ctx.fillText(`${i + 1}日`, pt.l + i * sx, h - 4);
  }
}

/** 绘制分类排行条形图 */
function drawBreakdownChart(catSummary) {
  const list = document.getElementById('breakdownList');
  if (catSummary.length === 0) {
    list.innerHTML = '<div style="text-align:center;color:var(--text-tertiary);padding:20px;font-size:13px">暂无支出数据</div>';
    return;
  }
  const sorted = [...catSummary].sort((a, b) => b.total - a.total);
  const maxTotal = sorted[0].total;
  const totalExpense = sorted.reduce((s, d) => s + d.total, 0);
  list.innerHTML = sorted.map(d => `
    <div class="breakdown-item">
      <span class="breakdown-name">${d.category_name}</span>
      <div class="breakdown-bar-wrap">
        <div class="breakdown-bar" style="width:${(d.total / maxTotal) * 100}%;background:${d.color}"></div>
      </div>
      <span class="breakdown-pct">${Math.round(d.total / totalExpense * 100)}%</span>
    </div>
  `).join('');
}

// ==================== 设置页 ====================

/** 应用保存的设置到UI */
async function applySettings() {
  const settings = window.Database.getAllSettings();

  // 深色模式（重置后 settings.theme_mode 为空，默认使用 light）
  const isDark = settings.theme_mode === 'dark' ||
    (settings.theme_mode === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  // 关键修复：无论是否有设置值，都要显式设置 UI 状态
  document.body.classList.toggle('dark', isDark);
  var darkToggle = document.getElementById('darkModeToggle');
  if (darkToggle) darkToggle.classList.toggle('on', isDark);

  // 主题配色（重置后默认 blue）
  const themeColor = settings.theme_color || 'blue';
  applyThemeColor(themeColor);
  const colorMap = { 'blue': 0, 'green': 1, 'purple': 2 };
  document.querySelectorAll('.theme-option').forEach((el, idx) => {
    el.classList.toggle('active', idx === (colorMap[themeColor] || 0));
  });

  // API 配置填充：从数据库或 localStorage 兜底读取
  // 关键：这些值可能来自 localStorage（当数据库不可用时），确保配置不丢失
  var modelNameEl = document.getElementById('modelName');
  if (modelNameEl) modelNameEl.value = settings.llm_model_name || '';
  var apiKeyEl = document.getElementById('apiKeyInput');
  if (apiKeyEl) apiKeyEl.value = settings.llm_api_key || '';
  var apiUrlEl = document.getElementById('apiUrlInput');
  if (apiUrlEl) apiUrlEl.value = settings.llm_api_endpoint || 'https://api.openai.com/v1';

  // 百度语音API配置
  var baiduApiKey = document.getElementById('baiduApiKey');
  if (baiduApiKey) baiduApiKey.value = settings.baidu_api_key || '';
  var baiduSecretKey = document.getElementById('baiduSecretKey');
  if (baiduSecretKey) baiduSecretKey.value = settings.baidu_secret_key || '';

  // GLM-4.6V 图片识别配置
  var glmVisionModel = document.getElementById('glmVisionModel');
  if (glmVisionModel) glmVisionModel.value = settings.glm_vision_model || 'glm-4.6v-flash';
  var glmVisionApiKey = document.getElementById('glmVisionApiKey');
  if (glmVisionApiKey) glmVisionApiKey.value = settings.glm_vision_api_key || '';
  var glmVisionApiEndpoint = document.getElementById('glmVisionApiEndpoint');
  if (glmVisionApiEndpoint) {
    glmVisionApiEndpoint.value = settings.glm_vision_api_endpoint ||
      'https://open.bigmodel.cn/api/paas/v4/chat/completions';
  }

  _logApp.log('[Settings] 配置已加载:',
    'model=', settings.llm_model_name ? '已填' : '空',
    'apiKey=', settings.llm_api_key ? '已填' : '空',
    'baiduKey=', settings.baidu_api_key ? '已填' : '空',
    'baiduSecret=', settings.baidu_secret_key ? '已填' : '空',
    'glmVisionKey=', settings.glm_vision_api_key ? '已填' : '空'
  );
}

/** 应用主题配色到 CSS 变量 */
function applyThemeColor(color) {
  const root = document.documentElement;
  const colors = {
    blue: { primary: '#4f6ef7', primaryLight: '#eef0ff', primaryDark: '#3b56d9' },
    green: { primary: '#34c759', primaryLight: '#e8f8ed', primaryDark: '#248a3d' },
    purple: { primary: '#af52de', primaryLight: '#f0e6f8', primaryDark: '#8a3ab5' }
  };
  const c = colors[color] || colors.blue;
  root.style.setProperty('--primary', c.primary);
  root.style.setProperty('--primary-light', c.primaryLight);
  root.style.setProperty('--primary-dark', c.primaryDark);
}

/**
 * 检查AI记账所需的API是否至少有一种可用
 * 可选方案：
 *  1. AI模型（名称+Key） + 百度语音识别（Key+Secret）用于语音记账
 *  2. GLM-4.6V 图片识别 Key/模型/地址用于图片记账
 * @returns {{ready:boolean, missing:string[]}} 检查结果
 */
function checkAIReady() {
  var missing = [];

  // 1. 检查AI模型API配置（语音记账）
  var llmApiKey = '';
  var llmModel = '';
  try {
    llmApiKey = window.Database.getSetting('llm_api_key') || '';
    llmModel = window.Database.getSetting('llm_model_name') || '';
  } catch (e) { /* 数据库未就绪 */ }

  // 2. 检查百度语音识别配置（语音记账）
  var baiduKey = '';
  var baiduSecret = '';
  try {
    baiduKey = window.Database.getSetting('baidu_api_key') || '';
    baiduSecret = window.Database.getSetting('baidu_secret_key') || '';
  } catch (e) { /* 数据库未就绪 */ }

  // 3. 检查 GLM-4.6V 图片识别配置（图片记账）
  var glmVisionKey = '';
  var glmVisionModel = '';
  var glmVisionEndpoint = '';
  try {
    glmVisionKey = window.Database.getSetting('glm_vision_api_key') || '';
    glmVisionModel = window.Database.getSetting('glm_vision_model') || '';
    glmVisionEndpoint = window.Database.getSetting('glm_vision_api_endpoint') || '';
  } catch (e) { /* 数据库未就绪 */ }

  var voiceReady = !!(llmModel && llmApiKey && baiduKey && baiduSecret);
  var imageReady = !!(glmVisionKey && glmVisionModel && glmVisionEndpoint);

  if (!voiceReady && !imageReady) {
    missing.push('AI 语音记账配置（模型名称/Key + 百度语音 Key/Secret）');
    missing.push('或 GLM-4.6V 图片识别 Key');
  }

  return { ready: missing.length === 0, missing: missing };
}

/**
 * 尝试切换到AI模式，如果API未配置则弹窗提醒并返回false
 * @returns {boolean} 是否成功进入AI模式
 */
function tryEnterAIMode() {
  var check = checkAIReady();
  _logLLM.log('tryEnterAIMode called, ready:', check.ready, 'missing:', JSON.stringify(check.missing));
  if (!check.ready) {
    // 弹窗提醒用户缺少哪些配置
    var msg = '⚠️ 无法进入AI记账模式\n\n';
    msg += '以下配置尚未完成：\n';
    for (var i = 0; i < check.missing.length; i++) {
      msg += '  • ' + check.missing[i] + '\n';
    }
    msg += '\n请到「设置」-「API Key 配置」中完成对应配置后重试。';
    alert(msg);
    return false;
  }
  return true;
}

/** 记录页日期导航 */
function shiftRecordDate(delta) {
  _logApp.log('👉 用户点击：记录页日期 '+(delta<0?'上一天':'下一天'));
  currentRecordDate.setDate(currentRecordDate.getDate() + delta);
  renderRecords();
}

/** 记录页：点击日期文本弹出日期选择器 */
function pickRecordDate() {
  _logApp.log('👉 用户点击：选择记录页日期');
  showDatePicker(currentRecordDate, function(dt) {
    currentRecordDate = dt;
    renderRecords();
  }, 'date');
}

/** 统计页月份导航 */
function shiftStatsDate(delta) {
  _logApp.log('👉 用户点击：统计页月份 '+(delta<0?'上一月':'下一月'));
  currentStatsMonth.setMonth(currentStatsMonth.getMonth() + delta);
  renderStats();
}

/** 统计页：点击月份文本弹出月份选择器 */
function pickStatsDate() {
  _logApp.log('👉 用户点击：选择统计页月份');
  showDatePicker(currentStatsMonth, function(dt) {
    currentStatsMonth = dt;
    renderStats();
  }, 'month');
}

/** 深色模式切换 */
function toggleDarkMode() {
  const isDark = document.getElementById('darkModeToggle').classList.toggle('on');
  _logApp.log('👉 用户点击：切换深色模式 → '+ (isDark?'dark':'light'));
  document.body.classList.toggle('dark');
  window.Database.setSetting('theme_mode', isDark ? 'dark' : 'light');
}

/** 主题配色选择 */
function selectTheme(el, color) {
  _logApp.log('👉 用户点击：切换主题配色 → '+color);
  document.querySelectorAll('.theme-option').forEach(x => x.classList.remove('active'));
  el.classList.add('active');
  applyThemeColor(color);
  window.Database.setSetting('theme_color', color);
}

// ==================== 事件绑定 ====================

function bindEvents() {
  // 记账类型切换（支出/收入）
  document.querySelectorAll('#manualTypeScroll .h-chip').forEach(chip => {
    chip.addEventListener('click', () => {
      document.querySelectorAll('#manualTypeScroll .h-chip').forEach(c => c.classList.remove('active'));
      chip.classList.add('active');
      currentType = chip.dataset.type;
      renderCategoryGrid();
    });
  });

  // AI API 配置输入监听
  // 关键修复：Android WebView 中 'change' 事件不可靠（需失焦+值变化才触发），
  // 改用 'blur'（失焦即保存）双保险，确保用户输入的 API 配置一定能保存。
  // setSetting 内部会同时写入数据库和 localStorage（兜底），即使数据库
  // 初始化失败，配置也不会丢失。
  function bindBlurSave(elId, settingKey) {
    var el = document.getElementById(elId);
    if (!el) return;
    el.addEventListener('blur', function(e) {
      try {
        window.Database.setSetting(settingKey, e.target.value);
        _logApp.log('[Settings] blur 保存:', settingKey, '=', e.target.value ? '已填' : '空');
      } catch (err) {
        _logApp.error('[Settings] blur 保存失败:', settingKey, err.message || err);
      }
    });
  }
  bindBlurSave('modelName', 'llm_model_name');
  bindBlurSave('apiKeyInput', 'llm_api_key');
  bindBlurSave('apiUrlInput', 'llm_api_endpoint');
  bindBlurSave('baiduApiKey', 'baidu_api_key');
  bindBlurSave('baiduSecretKey', 'baidu_secret_key');
  bindBlurSave('glmVisionModel', 'glm_vision_model');
  bindBlurSave('glmVisionApiKey', 'glm_vision_api_key');
  bindBlurSave('glmVisionApiEndpoint', 'glm_vision_api_endpoint');
}

/**
 * 保存所有设置页面的输入框值到数据库
 * 在设置面板关闭时调用，作为 blur 事件的兜底保障，
 * 确保即使用户直接关闭面板（未触发 blur），配置也不会丢失。
 */
function saveAllSettingsInputs() {
  try {
    var modelName = document.getElementById('modelName');
    var apiKey = document.getElementById('apiKeyInput');
    var apiUrl = document.getElementById('apiUrlInput');
    var baiduKey = document.getElementById('baiduApiKey');
    var baiduSecret = document.getElementById('baiduSecretKey');
    var glmVisionModel = document.getElementById('glmVisionModel');
    var glmVisionApiKey = document.getElementById('glmVisionApiKey');
    var glmVisionApiEndpoint = document.getElementById('glmVisionApiEndpoint');

    if (modelName) window.Database.setSetting('llm_model_name', modelName.value);
    if (apiKey) window.Database.setSetting('llm_api_key', apiKey.value);
    if (apiUrl) window.Database.setSetting('llm_api_endpoint', apiUrl.value);
    if (baiduKey) window.Database.setSetting('baidu_api_key', baiduKey.value);
    if (baiduSecret) window.Database.setSetting('baidu_secret_key', baiduSecret.value);
    if (glmVisionModel) window.Database.setSetting('glm_vision_model', glmVisionModel.value);
    if (glmVisionApiKey) window.Database.setSetting('glm_vision_api_key', glmVisionApiKey.value);
    if (glmVisionApiEndpoint) window.Database.setSetting('glm_vision_api_endpoint', glmVisionApiEndpoint.value);

    _logApp.log('[Settings] 所有配置已保存到数据库');
  } catch (err) {
    _logApp.error('[Settings] 保存配置失败:', err.message || err);
  }
}

/**
 * ============================================================
 * 语音UI清理核心（修复悬浮窗退出页面后不消失的bug）
 * 关键问题：当用户在录音中/识别中退出AI页面（切换模式/滑动页面/打开设置），
 *          voicePulse、voicePartial、voiceLoadingOverlay 三个悬浮层不会自动消失，
 *          导致"悬浮窗悬在屏幕上方"的严重视觉bug。
 * 修复方案：提供统一的 cleanupVoiceUI() 函数，并在以下入口钩子中调用：
 *   1. 切换手动/AI模式（离开AI模式必须清理）
 *   2. 首页水平滑动，离开 pageHome（page index !== 0）
 *   3. 打开设置面板（settings-overlay）
 *   4. 显式 cancelRecording() 以丢弃任何进行中的录音任务
 * ============================================================
 */
function cleanupVoiceUI() {
  try {
    // 1. 隐藏所有语音悬浮层
    var pulse = document.getElementById('voicePulse');
    if (pulse) pulse.classList.remove('show');
    var partial = document.getElementById('voicePartial');
    if (partial) partial.classList.remove('show');
    var loading = document.getElementById('voiceLoadingOverlay');
    if (loading) loading.classList.remove('show');

    // 2. 重置语音按钮UI状态
    var btn = document.getElementById('wxVoiceBtn');
    if (btn) {
      btn.classList.remove('pressed', 'cancelling');
    }
    var label = document.getElementById('voiceLabel');
    if (label) label.textContent = '按住 说话';
    var hint = document.getElementById('voiceHint');
    if (hint) { hint.classList.remove('hidden-during-recording'); hint.textContent = '按下录音，松开 AI 识别'; }

    // 3. 取消任何进行中的录音（避免后台还在录音/识别）
    if (window.SenseVoiceService && typeof window.SenseVoiceService.cancelRecording === 'function') {
      window.SenseVoiceService.cancelRecording();
    }

    // 4. 重置app.html中的录音状态变量（如果存在的话）
    if (typeof window !== 'undefined') {
      try {
        // 这些内联变量定义在app.html的script块内（顶层let/const不在window），
        // 尝试通过自定义事件通知app.html清理状态
        var evt = new CustomEvent('voice-cleanup-requested');
        document.dispatchEvent(evt);
      } catch (e) { /* ignore */ }
    }

    _logVoice.log('cleanupVoiceUI 执行完毕，悬浮窗已清理');
  } catch (e) {
    _logVoice.error('cleanupVoiceUI 异常:', e.message || e);
  }
}

/**
 * 注册语音UI清理钩子：在页面滚动、设置打开时自动清理悬浮窗
 */
function registerVoiceUICleanupHooks() {
  // 钩子1: 页面水平滚动 -> 如果离开首页（index!==0），清理语音UI
  var pageRenderTimer = null;
  var wrapper = document.getElementById('pagesWrapper');
  if (wrapper) {
    wrapper.addEventListener('scroll', function () {
      try {
        var idx = Math.round(wrapper.scrollLeft / wrapper.offsetWidth);
        if (idx !== 0) {
          // 离开首页（AI/手动页面），清理悬浮窗
          cleanupVoiceUI();
        }
        // 切到记录页/统计页时重新渲染，保证新账目和日期切换后即时刷新
        if (pageRenderTimer) clearTimeout(pageRenderTimer);
        pageRenderTimer = setTimeout(function () {
          if (idx === 1) renderRecords();
          else if (idx === 2) renderStats();
        }, 120);
      } catch (e) { /* ignore */ }
    }, { passive: true });
  }

  // 钩子2: 设置面板打开时清理
  var settingsOverlay = document.getElementById('settingsOverlay');
  if (settingsOverlay) {
    // MutationObserver 监听 open class 变化
    try {
      var observer = new MutationObserver(function (mutations) {
        mutations.forEach(function (m) {
          if (m.target.classList && m.target.classList.contains('open')) {
            cleanupVoiceUI();
          }
        });
      });
      observer.observe(settingsOverlay, { attributes: true, attributeFilter: ['class'] });
      _logApp.log('设置面板清理钩子已注册');
    } catch (e) {
      // MutationObserver 不可用时降级为轮询（极端情况）
      _logApp.warn('MutationObserver 不可用，跳过设置面板清理钩子');
    }
  }

  // 钩子3: 监听voice-cleanup-requested事件（供app.js内部触发app.html状态清理）
  document.addEventListener('voice-cleanup-requested', function () {
    // 由 app.html 中的脚本监听，重置其内部的 voicePressed / voiceCancelling
  });

  _logApp.log('语音UI清理钩子已注册完成');
}

/**
 * 切换手动/AI记账模式时清空输入框内容
 * 【关键修复】当从AI模式切回手动模式时，必须调用cleanupVoiceUI()
 *             确保录音中的悬浮窗不会残留到手动模式屏幕上
 * @param {boolean} toAI 是否切换到AI模式
 */
function clearAccountingForm(toAI) {
  if (toAI) {
    // 切换到AI模式：清空手动记账输入
    const manualAmount = document.querySelector('#manualArea input[type="number"]');
    const manualNote = document.querySelector('#manualArea textarea');
    if (manualAmount) manualAmount.value = '';
    if (manualNote) manualNote.value = '';
    appManualDate = new Date();
    const dateBtn = document.getElementById('manualDateBtn');
    if (dateBtn) dateBtn.textContent = '📅 今天';
  } else {
    // ============================================================
    // 【关键修复】切换到手动模式时，调用cleanupVoiceUI清理悬浮窗
    // 否则用户在录音中切换模式，悬浮窗会残留
    // ============================================================
    cleanupVoiceUI();

    // 切换到手动模式：清空AI识别结果
    const aiResult = document.getElementById('aiResult');
    if (aiResult) aiResult.style.display = 'none';
    const aiActions = document.getElementById('aiActions');
    if (aiActions) aiActions.style.display = 'none';
    const voiceBtn = document.getElementById('wxVoiceBtn');
    if (voiceBtn) voiceBtn.style.display = 'flex';
    const imageBtn = document.getElementById('aiImageBtn');
    if (imageBtn) imageBtn.style.display = 'flex';
    const imagePreviewWrap = document.getElementById('aiImagePreviewWrap');
    if (imagePreviewWrap) imagePreviewWrap.style.display = 'none';
    const imageInput = document.getElementById('aiImageInput');
    if (imageInput) imageInput.value = '';
    const voiceHint = document.getElementById('voiceHint');
    if (voiceHint) voiceHint.textContent = '按下录音，松开 AI 识别';
    const voiceLabel = document.getElementById('voiceLabel');
    if (voiceLabel) voiceLabel.textContent = '按住 说话';
  }
}

// ==================== 工具函数 ====================

function formatMoney(amount) {
  return Number(amount).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function formatDateYYYYMMDD(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function formatDateYYYYMM(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

function showToast(message) {
  const toast = document.createElement('div');
  toast.style.cssText = 'position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);background:rgba(0,0,0,0.8);color:white;padding:12px 24px;border-radius:8px;font-size:14px;z-index:999;pointer-events:none;';
  toast.textContent = message;
  document.body.appendChild(toast);
  setTimeout(() => { if (toast.parentNode) toast.parentNode.removeChild(toast); }, 2000);
}

// ==================== 启动 ====================
// 兼容在 </body> 末尾加载的场景：如果 DOM 已加载完成则直接执行，否则等待事件
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initApp);
} else {
  initApp();
}

// ==================== 暴露到 window（供 index.html 内联脚本调用） ====================
window.renderHome = renderHome;
window.renderRecords = renderRecords;
window.renderStats = renderStats;
window.toggleDarkMode = toggleDarkMode;
window.selectTheme = selectTheme;
window.shiftRecordDate = shiftRecordDate;
window.shiftStatsDate = shiftStatsDate;
window.showToast = showToast;
// 日期选择器函数也需要暴露到 window，供 app.html 的 onclick 调用
// Android WebView 中部分版本不会自动将顶层 function 挂载到 window
window.pickManualDate = pickManualDate;
window.pickRecordDate = pickRecordDate;
window.pickStatsDate = pickStatsDate;

// ==================== AI 日期选择器 ====================
//
// 从 app.html 内联脚本迁移而来，使用 showDatePicker（带 try-catch 降级）
// 原来的内联版本直接调用 inp.showPicker()，在 Android WebView 中可能
// 抛异常或静默失败（无降级），导致点击日期按钮无反应。

/** AI 结果卡片中选中的日期（使用 var 避免与 app.html 内联脚本块中的同名变量冲突） */
var aiSelectedDate = new Date();

/**
 * 弹出日期选择器，选择 AI 记账结果的日期
 * 使用 showDatePicker 统一组件，兼容 Android WebView
 */
function pickAIDate() {
  _logApp.log('👉 用户点击：选择AI记账日期');
  showDatePicker(aiSelectedDate, function(dt) {
    aiSelectedDate = dt;
    const picker = document.getElementById('aiDatePicker');
    if (picker) {
      picker.textContent = '📅 ' + dt.getFullYear() + '年' + (dt.getMonth() + 1) + '月' + dt.getDate() + '日';
    }
  }, 'date');
}
window.pickAIDate = pickAIDate;
window.aiSelectedDate = aiSelectedDate;

/** 供 app.html 内联脚本中的 selectAIType 调用兼容 */
window.selectAIType = function(el) {
  document.querySelectorAll('.ai-type-chip').forEach(c => c.classList.remove('active', 'expense', 'income'));
  el.classList.add('active', el.dataset.type);
};

/**
 * 根据分类名称查找 category_id
 * 支持精确匹配和包含匹配
 * @param {string} catName 分类名称
 * @param {string} type 类型 ('expense'|'income')
 * @returns {number|null} 分类 ID
 */
function getCategoryIdByName(catName, type) {
  const categories = window.Database.getCategories(type);
  // 精确匹配
  for (const cat of categories) {
    if (cat.name === catName) return cat.id;
  }
  // 包含匹配
  for (const cat of categories) {
    if (cat.name.includes(catName) || catName.includes(cat.name)) return cat.id;
  }
  return categories.length > 0 ? categories[0].id : null;
}
window.getCategoryIdByName = getCategoryIdByName;

// ==================== 数据管理功能 ====================

/** 将字节数组转为 base64（分块处理，避免大文件超出调用栈） */
function bytesToBase64(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + chunkSize, bytes.length)));
  }
  return btoa(binary);
}

/**
 * 导出数据到文件（触发浏览器下载）
 * 支持 JSON 和 CSV 两种格式
 * @param {string} format 'json' 或 'csv'
 */
function exportDataToFile(format) {
  _logApp.log('👉 用户点击：导出数据，格式='+format);
  try {
    var content = '';
    var filename = '';
    var mimeType = '';

    if (format === 'csv') {
      content = window.Database.exportTransactionsCSV();
      filename = '记账数据_' + formatDateYYYYMMDD(new Date()) + '.csv';
      mimeType = 'text/csv;charset=utf-8';
    } else {
      content = window.Database.exportAllData();
      filename = '记账数据备份_' + formatDateYYYYMMDD(new Date()) + '.json';
      mimeType = 'application/json;charset=utf-8';
    }

    if (!content) {
      _logApp.warn('导出内容为空');
      showToast('暂无数据可导出');
      return;
    }

    _logApp.log('  导出文件: '+filename+', 大小='+content.length+' 字符');
    // 关键修复：Capacitor Android WebView 不支持 <a download> 的 blob: URL
    // 改用 data: URI（base64 编码），原生端 DownloadListener 可解析并保存文件
    // 原来用 URL.createObjectURL(blob) 在 Android 上无法触发文件保存
    // 转为 base64（分块转换，兼容较长的备份文件）
    var bytes;
    if (typeof TextEncoder !== 'undefined') {
      bytes = new TextEncoder().encode(content);
    } else {
      var byteString = unescape(encodeURIComponent(content));
      bytes = new Uint8Array(byteString.length);
      for (var i = 0; i < byteString.length; i++) {
        bytes[i] = byteString.charCodeAt(i);
      }
    }
    var base64 = bytesToBase64(bytes);
    var dataUri = 'data:' + mimeType + ';base64,' + base64;

    // 创建下载链接（data: URI 可被 DownloadListener 拦截）
    var a = document.createElement('a');
    a.href = dataUri;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);

    _logApp.log('✅ 导出完成');
    showToast('✅ 导出成功，文件已保存到下载目录');
  } catch (err) {
    _logApp.error('导出失败:', err.message || err);
    showToast('❌ 导出失败：' + err.message);
  }
}

/**
 * 导入数据（通过文件选择）
 */
function importDataFromFile() {
  _logApp.log('👉 用户点击：导入数据（打开文件选择器）');
  var input = document.createElement('input');
  input.type = 'file';
  input.accept = '.json,application/json,text/json';
  input.style.display = 'none';

  input.onchange = function(e) {
    var file = e.target.files[0];
    if (!file) return;
    _logApp.log('  已选文件: '+file.name+' 大小='+file.size);

    var reader = new FileReader();
    reader.onload = function(evt) {
      try {
        _logApp.log('  文件读取完成，调用 Database.importData...');
        var result = window.Database.importData(evt.target.result);
        _logApp.log('  导入结果: success='+result.success+' msg='+result.message);
        if (result.success) {
          showToast('✅ ' + result.message);
          renderHome();
          renderRecords();
          renderStats();
        } else {
          showToast('❌ ' + result.message);
        }
      } catch (err) {
        _logApp.error('  导入异常:', err.message||err);
        showToast('❌ 导入失败：' + err.message);
      }
    };
    reader.readAsText(file);
    document.body.removeChild(input);
  };

  document.body.appendChild(input);
  input.click();
}

/**
 * 清除所有账单数据（二次确认）
 */
function clearAllDataConfirm() {
  _logApp.log('👉 用户点击：清空所有账单数据');
  if (!confirm('确定要清除所有账单数据吗？\n此操作不可恢复！')) return;
  if (!confirm('再次确认：这将删除所有账单记录和预算，确定继续？')) return;

  var success = window.Database.clearAllTransactions();
  if (success) {
    _logApp.log('✅ 所有账单已清空');
    showToast('✅ 已清除所有账单');
    renderHome();
    renderRecords();
    renderStats();
  } else {
    _logApp.error('清空账单失败');
    showToast('❌ 清除失败');
  }
}

/**
 * 重置所有数据（恢复出厂设置）
 */
function resetAllDataConfirm() {
  _logApp.log('👉 用户点击：恢复出厂设置');
  if (!confirm('确定要重置所有数据吗？\n这将删除所有账单、预算和自定义分类！')) return;
  if (!confirm('⚠️ 此操作不可恢复！\n确定要恢复到初始状态吗？')) return;

  var success = window.Database.resetAllData();
  if (success) {
    _logApp.log('✅ 已恢复出厂设置，1.5秒后刷新页面');
    showToast('✅ 已重置，即将刷新...');
    setTimeout(function() {
      location.reload();
    }, 1500);
  } else {
    _logApp.error('重置失败');
    showToast('❌ 重置失败');
  }
}

// 暴露到 window 供 HTML 内联事件调用
window.exportDataToFile = exportDataToFile;
window.importDataFromFile = importDataFromFile;
window.clearAllDataConfirm = clearAllDataConfirm;
window.resetAllDataConfirm = resetAllDataConfirm;
window.clearAccountingForm = clearAccountingForm;
window.checkAIReady = checkAIReady;
window.tryEnterAIMode = tryEnterAIMode;
window.saveAllSettingsInputs = saveAllSettingsInputs;
window.applySettings = applySettings;
// 【关键修复】暴露语音UI清理函数，供app.html内联脚本在多处调用
window.cleanupVoiceUI = cleanupVoiceUI;
