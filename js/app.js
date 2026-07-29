/**
 * 记一笔 App - 应用逻辑层
 * 负责：数据绑定、页面渲染、用户交互、设置管理
 */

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
 * 5. 阶段五：检测并下载 SenseVoice 语音模型（如未安装则显示进度条）
 */
async function initApp() {
  try {
    await window.Database.init();
    console.log('[App] 数据库初始化完成');

    await applySettings();
    renderHome();
    renderRecords();
    renderStats();
    bindEvents();

    // 阶段四：后台预加载本地 LLM 模型（不阻塞 UI）
    preloadLocalModelInBackground();

    // 阶段五：检测 SenseVoice 模型，未安装则显示下载进度条
    // 不 await，让 UI 先渲染，下载在后台进行
    checkAndDownloadModelOnStartup();

    console.log('[App] 初始化完成');
  } catch (err) {
    console.error('[App] 初始化失败:', err);
  }
}

/**
 * 后台预加载本地 LLM 模型
 * 不阻塞主流程，加载失败不影响正常使用
 */
function preloadLocalModelInBackground() {
  if (!window.LLMService || !window.Database) return;
  try {
    const mode = window.Database.getSetting('ai_mode') || 'local';
    const localReady = window.Database.getSetting('llm_local_ready');
    if (mode === 'local' && localReady !== '1') {
      console.log('[AI] 后台预加载本地模型...');
      window.LLMService.initLocalEngine((text, progress) => {
        console.log('[AI] 模型加载中:', text, Math.round((progress || 0) * 100) + '%');
      }).then(() => {
        console.log('[AI] 本地模型预加载完成');
      }).catch((e) => {
        console.warn('[AI] 本地模型预加载失败:', e.message);
      });
    }
  } catch (e) {
    console.warn('[AI] 预加载检测失败:', e);
  }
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
  const balance = window.Database.getCurrentBalance();

  document.querySelector('.balance-amount').innerHTML =
    `<span class="currency">¥</span>${formatMoney(balance)}`;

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
  const amountInput = document.querySelector('#manualArea input[type="number"]');
  const noteInput = document.querySelector('#manualArea textarea');
  const amount = parseFloat(amountInput.value);

  if (!amount || amount <= 0 || isNaN(amount)) {
    showToast('请输入有效金额');
    return;
  }
  if (!currentExpenseCatId) {
    showToast('请选择分类');
    return;
  }

  const dateStr = formatDateYYYYMMDD(appManualDate);
  const now = new Date();
  const timeStr = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;

  window.Database.addTransaction({
    amount: amount,
    type: currentType,
    category_id: currentExpenseCatId,
    note: noteInput.value.trim() || '',
    record_date: dateStr,
    record_time: timeStr
  });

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
  submitTransaction();
}

/**
 * 通用日期选择器（兼容 Capacitor WebView）
 * 创建隐藏的 <input type="date">，通过 focus+click 触发原生日期选择器
 * @param {Date} currentDate 当前日期
 * @param {Function} onConfirm 选择完成后的回调，参数为 Date
 * @param {string} mode 'date' 或 'month'，选择日期或月份
 */
function showDatePicker(currentDate, onConfirm, mode) {
  const inp = document.createElement('input');
  inp.type = (mode === 'month') ? 'month' : 'date';
  // 关键修复：去掉 pointer-events:none，改为可见但极小的样式
  // pointer-events:none 会阻止某些 Android WebView 弹出日期选择器
  inp.style.cssText = 'position:fixed;top:0;left:0;opacity:0.01;width:1px;height:1px;border:none;z-index:9999;';
  const y = currentDate.getFullYear(),
        m = String(currentDate.getMonth() + 1).padStart(2, '0'),
        d = String(currentDate.getDate()).padStart(2, '0');
  inp.value = (mode === 'month') ? `${y}-${m}` : `${y}-${m}-${d}`;
  document.body.appendChild(inp);

  // 标记是否已触发，避免重复处理
  let handled = false;

  // 尝试多种方式触发日期选择器（兼容不同 WebView）
  // Android WebView 中 showPicker 可能不可用或抛异常，需多级降级
  try {
    if (typeof inp.showPicker === 'function') {
      inp.showPicker();
    } else {
      throw new Error('showPicker not available');
    }
  } catch (e) {
    // 降级方案 1：focus + click
    try {
      inp.focus();
      inp.click();
    } catch (e2) {
      // 降级方案 2：使用 setTimeout 延迟触发
      setTimeout(function() {
        try { inp.focus(); inp.click(); } catch(e3) {}
      }, 100);
    }
  }

  inp.addEventListener('change', () => {
    if (handled) return;
    handled = true;
    if (inp.value) {
      const dt = new Date(inp.value + (mode === 'month' ? '-01' : 'T00:00:00'));
      if (!isNaN(dt.getTime())) {
        onConfirm(dt);
      }
    }
    if (inp.parentNode) document.body.removeChild(inp);
  });

  // 点击外部关闭时清理（增加延迟避免与 change 冲突）
  inp.addEventListener('blur', () => {
    setTimeout(() => {
      if (!handled && inp.parentNode) {
        document.body.removeChild(inp);
      }
    }, 500);
  });
}

// 覆盖内联脚本的 pickManualDate，使用独立的 appManualDate 变量
function pickManualDate() {
  showDatePicker(appManualDate, function(dt) {
    appManualDate = dt;
    const today = new Date();
    if (dt.toDateString() === today.toDateString()) {
      document.getElementById('manualDateBtn').textContent = '📅 今天';
    } else {
      document.getElementById('manualDateBtn').textContent = `📅 ${dt.getFullYear()}年${dt.getMonth()+1}月${dt.getDate()}日`;
    }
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

  document.querySelector('.daily-total').textContent = `¥${formatMoney(dayExpense)}`;
  document.querySelector('.daily-count').textContent = `${transactions.length}笔`;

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

/** 渲染本周趋势图（Canvas，基于真实数据） */
function renderWeekChart() {
  const today = new Date();
  const weekData = [];
  const weekDays = [];

  for (let i = 6; i >= 0; i--) {
    const d = new Date(today);
    d.setDate(d.getDate() - i);
    const dateStr = formatDateYYYYMMDD(d);
    const trans = window.Database.getTransactionsByDate(dateStr);
    let expense = 0;
    trans.forEach(t => { if (t.type === 'expense') expense += t.amount; });
    weekData.push(expense);
    const dayNames = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
    weekDays.push(i === 0 ? '今天' : dayNames[d.getDay()]);
  }

  const cv = document.getElementById('weekChart');
  const container = cv.parentElement;
  const cw = Math.max(container.clientWidth - 24, 280);
  cv.width = cw * 2; cv.height = 140;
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

  // 深色模式
  const isDark = settings.theme_mode === 'dark' ||
    (settings.theme_mode === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  if (isDark) {
    document.body.classList.add('dark');
    document.getElementById('darkModeToggle').classList.add('on');
  }

  // 主题配色
  const themeColor = settings.theme_color || 'blue';
  applyThemeColor(themeColor);
  const colorMap = { 'blue': 0, 'green': 1, 'purple': 2 };
  document.querySelectorAll('.theme-option').forEach((el, idx) => {
    el.classList.toggle('active', idx === (colorMap[themeColor] || 0));
  });

  // AI 模式
  const aiMode = settings.ai_mode || 'local';
  if (aiMode === 'cloud') {
    document.getElementById('aiModeToggle').classList.add('on');
  }
  updateAIModeUI(aiMode === 'cloud');

  // API 配置
  document.getElementById('modelName').value = settings.llm_model_name || '';
  document.getElementById('apiKeyInput').value = settings.llm_api_key || '';
  document.getElementById('apiUrlInput').value = settings.llm_api_endpoint || 'http://localhost:11434/v1';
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

/** 更新AI模式UI状态 */
function updateAIModeUI(isCloud) {
  const modelInput = document.getElementById('modelName');
  const apiKey = document.getElementById('apiKeyInput');
  const apiUrl = document.getElementById('apiUrlInput');
  const desc = document.getElementById('aiModeDesc');

  if (isCloud) {
    desc.textContent = '当前使用云端模型';
    modelInput.disabled = false; apiKey.disabled = false; apiUrl.disabled = false;
  } else {
    desc.textContent = '当前使用本地模型（Ollama）';
    modelInput.disabled = true; apiKey.disabled = true; apiUrl.disabled = true;
  }
}

// ==================== 覆盖内联脚本函数 ====================

/** 记录页日期导航 */
function shiftRecordDate(delta) {
  currentRecordDate.setDate(currentRecordDate.getDate() + delta);
  renderRecords();
}

/** 记录页：点击日期文本弹出日期选择器 */
function pickRecordDate() {
  showDatePicker(currentRecordDate, function(dt) {
    currentRecordDate = dt;
    renderRecords();
  }, 'date');
}

/** 统计页月份导航 */
function shiftStatsDate(delta) {
  currentStatsMonth.setMonth(currentStatsMonth.getMonth() + delta);
  renderStats();
}

/** 统计页：点击月份文本弹出月份选择器 */
function pickStatsDate() {
  showDatePicker(currentStatsMonth, function(dt) {
    currentStatsMonth = dt;
    renderStats();
  }, 'month');
}

/** 深色模式切换 */
function toggleDarkMode() {
  const isDark = document.getElementById('darkModeToggle').classList.toggle('on');
  document.body.classList.toggle('dark');
  window.Database.setSetting('theme_mode', isDark ? 'dark' : 'light');
}

/** 主题配色选择 */
function selectTheme(el, color) {
  document.querySelectorAll('.theme-option').forEach(x => x.classList.remove('active'));
  el.classList.add('active');
  applyThemeColor(color);
  window.Database.setSetting('theme_color', color);
}

/** AI 模式切换（本地/云端） - 阶段四增强版 */
async function toggleAIMode() {
  const isCloud = document.getElementById('aiModeToggle').classList.toggle('on');
  const mode = isCloud ? 'cloud' : 'local';

  // 保存设置到数据库
  window.Database.setSetting('ai_mode', mode);
  updateAIModeUI(isCloud);

  // 同步到 LLM 服务
  if (window.LLMService) {
    window.LLMService.refreshConfig();
  }

  // 切换到本地模式时，触发模型预加载
  if (!isCloud && window.LLMService) {
    const desc = document.getElementById('aiModeDesc');
    try {
      await window.LLMService.initLocalEngine((text, progress) => {
        if (desc) desc.textContent = text + ' ' + Math.round((progress || 0) * 100) + '%';
      });
      if (desc) desc.textContent = '✅ 本地模型已就绪';
    } catch (e) {
      if (desc) desc.textContent = '⚠️ 本地模型加载失败（将使用降级方案）';
      console.warn('本地模型加载失败:', e);
    }
  }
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

  // API 配置输入监听
  document.getElementById('modelName').addEventListener('change', (e) => {
    window.Database.setSetting('llm_model_name', e.target.value);
  });
  document.getElementById('apiKeyInput').addEventListener('change', (e) => {
    window.Database.setSetting('llm_api_key', e.target.value);
  });
  document.getElementById('apiUrlInput').addEventListener('change', (e) => {
    window.Database.setSetting('llm_api_endpoint', e.target.value);
  });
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
window.toggleAIMode = toggleAIMode;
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

/** AI 结果卡片中选中的日期 */
let aiSelectedDate = new Date();

/**
 * 弹出日期选择器，选择 AI 记账结果的日期
 * 使用 showDatePicker 统一组件，兼容 Android WebView
 */
function pickAIDate() {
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

// ==================== 阶段五：SenseVoice 模型下载管理 ====================
//
// 在应用启动时检测 SenseVoice 语音识别模型是否已下载到本地（IndexedDB）。
// 如果未下载，显示下载进度条遮罩，从国内镜像（ModelScope/hf-mirror.com）下载模型文件。
// 下载完成后自动隐藏遮罩，进入应用主界面。
//
// 模型文件清单（sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17）：
//   - model.int8.onnx  (~220MB，int8 量化版模型)
//   - tokens.txt       (~309KB，词表文件)
//
// 国内镜像源（不需要科学上网）：
//   1. ModelScope 魔搭社区（推荐）
//   2. HuggingFace 国内镜像（hf-mirror.com）

/** 模型下载是否已被用户跳过（避免反复弹出） */
let modelDownloadSkipped = false;

/**
 * 启动时检查并下载模型
 * - Web Speech API 模式：直接跳过（无需模型）
 * - SenseVoice 模式：检查模型是否已安装，未安装则下载
 */
async function checkAndDownloadModelOnStartup() {
  // Web Speech API 模式：无需下载模型，直接进入应用
  if (window.ModelManager && window.ModelManager.getEngineMode &&
      window.ModelManager.getEngineMode() === 'web_speech') {
    console.log('[App] Web Speech API 模式，跳过模型下载');
    hideModelDownloadOverlay();
    return;
  }

  // 检查 ModelManager 是否加载
  if (!window.ModelManager) {
    console.warn('[App] ModelManager 未加载，跳过模型下载检测');
    return;
  }

  // 检查遮罩元素是否存在
  const overlay = document.getElementById('modelDownloadOverlay');
  if (!overlay) {
    console.warn('[App] 未找到模型下载遮罩元素，跳过');
    return;
  }

  try {
    console.log('[App] 检查 SenseVoice 模型安装状态...');
    const installed = await window.ModelManager.isModelInstalled();

    if (installed) {
      console.log('[App] 模型已就绪，无需下载');
      hideModelDownloadOverlay();
      return;
    }

    console.log('[App] 检测到模型未安装，开始下载...');
    showModelDownloadOverlay();
    await startModelDownload();
  } catch (err) {
    console.error('[App] 模型下载检测失败:', err);
    hideModelDownloadOverlay();
  }
}

/**
 * 显示模型下载遮罩
 */
function showModelDownloadOverlay() {
  const overlay = document.getElementById('modelDownloadOverlay');
  if (overlay) overlay.classList.add('show');

  // 重置 UI 状态
  const fill = document.getElementById('modelProgressFill');
  const percent = document.getElementById('modelProgressPercent');
  const size = document.getElementById('modelProgressSize');
  const status = document.getElementById('modelStatusText');
  const fileInfo = document.getElementById('modelFileInfo');
  const retryBtn = document.getElementById('modelRetryBtn');

  if (fill) fill.style.width = '0%';
  if (percent) percent.textContent = '0%';
  if (size) size.textContent = '0 MB';
  if (status) status.textContent = '正在检查模型...';
  if (fileInfo) fileInfo.textContent = '';
  if (retryBtn) retryBtn.classList.remove('show');
}

/**
 * 隐藏模型下载遮罩
 */
function hideModelDownloadOverlay() {
  const overlay = document.getElementById('modelDownloadOverlay');
  if (overlay) overlay.classList.remove('show');
}

/**
 * 格式化文件大小显示
 * @param {number} bytes 字节数
 * @returns {string} 格式化后的字符串
 */
function formatModelSize(bytes) {
  if (!bytes || bytes <= 0) return '0 MB';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  if (bytes < 1024 * 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + ' MB';
  return (bytes / 1024 / 1024 / 1024).toFixed(2) + ' GB';
}

/**
 * 开始下载模型（带进度回调）
 * 此函数由遮罩中的「重试下载」按钮或启动检测逻辑调用
 */
async function startModelDownload() {
  if (!window.ModelManager) {
    alert('模型管理器未加载，无法下载');
    return;
  }

  // 隐藏重试按钮（下载进行中不显示）
  const retryBtn = document.getElementById('modelRetryBtn');
  if (retryBtn) retryBtn.classList.remove('show');

  // 更新状态文本
  const status = document.getElementById('modelStatusText');
  if (status) status.textContent = '开始下载...';

  try {
    const success = await window.ModelManager.downloadModel(function(info) {
      updateModelDownloadUI(info);
    });

    if (success) {
      // 下载完成，隐藏遮罩
      const statusEl = document.getElementById('modelStatusText');
      if (statusEl) statusEl.textContent = '✅ 模型下载完成';
      setTimeout(() => {
        hideModelDownloadOverlay();
      }, 800);
    } else {
      // 下载失败，显示重试按钮
      const statusEl = document.getElementById('modelStatusText');
      if (statusEl) statusEl.textContent = '❌ 下载失败，请检查网络后重试';
      if (retryBtn) retryBtn.classList.add('show');
    }
  } catch (err) {
    console.error('[App] 模型下载异常:', err);
    const statusEl = document.getElementById('modelStatusText');
    if (statusEl) statusEl.textContent = '❌ 下载失败：' + (err.message || '未知错误');
    if (retryBtn) retryBtn.classList.add('show');
  }
}

/**
 * 根据下载进度信息更新 UI
 * @param {Object} info 下载进度信息
 */
function updateModelDownloadUI(info) {
  const fill = document.getElementById('modelProgressFill');
  const percent = document.getElementById('modelProgressPercent');
  const size = document.getElementById('modelProgressSize');
  const status = document.getElementById('modelStatusText');
  const fileInfo = document.getElementById('modelFileInfo');

  const overallPercent = info.overallPercent || 0;
  const percentText = Math.round(overallPercent * 100) + '%';

  // 更新进度条
  if (fill) fill.style.width = (overallPercent * 100) + '%';
  if (percent) percent.textContent = percentText;

  // 更新已下载大小
  if (size) {
    const received = info.received || 0;
    const total = info.total || 0;
    if (total > 0) {
      size.textContent = formatModelSize(received) + ' / ' + formatModelSize(total);
    } else {
      size.textContent = formatModelSize(received);
    }
  }

  // 更新状态文本
  if (status) {
    switch (info.status) {
      case 'downloading':
        status.textContent = info.message || '正在下载...';
        break;
      case 'saving':
        status.textContent = info.message || '正在保存到本地...';
        break;
      case 'skipping':
        status.textContent = info.message || '跳过已下载的文件';
        break;
      case 'done':
        status.textContent = '✅ 模型下载完成';
        break;
      case 'error':
        status.textContent = '❌ ' + (info.message || '下载失败');
        break;
      default:
        if (info.message) status.textContent = info.message;
    }
  }

  // 更新文件信息
  if (fileInfo && info.file) {
    fileInfo.textContent = '当前文件: ' + info.file + ' (' + (info.fileIndex + 1) + '/' + info.fileTotal + ')';
  }

  // 下载速度（如果有的话）
  if (status && info.speed && info.status === 'downloading') {
    status.textContent = (info.message || '正在下载...') + ' · ' + info.speed.toFixed(2) + ' MB/s';
  }
}

/**
 * 跳过模型下载（用户选择先用手动记账）
 * 此函数由遮罩中的「暂不下载」按钮调用
 */
function skipModelDownload() {
  modelDownloadSkipped = true;
  hideModelDownloadOverlay();
  console.log('[App] 用户已跳过模型下载，可使用手动记账功能');
  // 显示提示（如果 showToast 可用）
  if (typeof window.showToast === 'function') {
    window.showToast('已跳过模型下载，可使用手动记账');
  }
}

// 暴露到 window 供 HTML 内联事件调用
window.startModelDownload = startModelDownload;
window.skipModelDownload = skipModelDownload;
window.checkAndDownloadModelOnStartup = checkAndDownloadModelOnStartup;
