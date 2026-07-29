/**
 * SQLite 数据库管理模块
 * 使用 sql.js (SQLite WebAssembly) 实现本地数据存储
 * 
 * 数据表结构:
 * - categories: 分类表 (支出/收入分类)
 * - transactions: 账单表 (收支明细)
 * - budgets: 预算表 (月度预算)
 * - app_settings: 设置表 (键值对存储)
 */

// SQL.js 全局变量
let SQL = null;
let db = null;
const DB_STORAGE_KEY = 'noteapp_sqlite_db';

/**
 * 初始化 SQL.js 并加载数据库
 * @returns {Promise<Database>} 数据库实例
 */
async function initDatabase() {
    return new Promise((resolve, reject) => {
        // 从CDN加载 sql.js
        const script = document.createElement('script');
        script.src = 'https://cdnjs.cloudflare.com/ajax/libs/sql.js/1.10.3/sql-wasm.js';
        script.onload = async () => {
            try {
                SQL = await initSqlJs({
                    locateFile: file => `https://cdnjs.cloudflare.com/ajax/libs/sql.js/1.10.3/${file}`
                });
                
                // 尝试从 localStorage 恢复数据库
                const savedDb = localStorage.getItem(DB_STORAGE_KEY);
                if (savedDb) {
                    const uint8 = new Uint8Array(JSON.parse(savedDb));
                    db = new SQL.Database(uint8);
                } else {
                    db = new SQL.Database();
                }
                
                // 初始化表结构
                await createTables();
                
                // 检查是否首次启动
                const firstLaunch = getSetting('first_launch');
                if (firstLaunch === '1' || firstLaunch === null) {
                    await initDefaultData();
                    setSetting('first_launch', '0');
                }
                
                saveDatabase();
                resolve(db);
            } catch (err) {
                reject(err);
            }
        };
        script.onerror = () => reject(new Error('SQL.js 加载失败'));
        document.head.appendChild(script);
    });
}

/**
 * 保存数据库到 localStorage
 */
function saveDatabase() {
    if (db) {
        const data = db.export();
        localStorage.setItem(DB_STORAGE_KEY, JSON.stringify(Array.from(data)));
    }
}

/**
 * 创建数据表结构
 */
function createTables() {
    // 分类表
    db.run(`
        CREATE TABLE IF NOT EXISTS categories (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL UNIQUE,
            icon TEXT NOT NULL,
            color TEXT NOT NULL,
            type TEXT NOT NULL CHECK(type IN ('expense','income')),
            is_default INTEGER DEFAULT 1,
            sort_order INTEGER DEFAULT 0
        )
    `);
    
    // 账单表
    db.run(`
        CREATE TABLE IF NOT EXISTS transactions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            amount REAL NOT NULL,
            type TEXT NOT NULL CHECK(type IN ('expense','income')),
            category_id INTEGER NOT NULL,
            note TEXT,
            record_date TEXT NOT NULL,
            record_time TEXT NOT NULL DEFAULT (strftime('%H:%M', 'now')),
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (category_id) REFERENCES categories(id) ON DELETE RESTRICT
        )
    `);
    
    // 预算表
    db.run(`
        CREATE TABLE IF NOT EXISTS budgets (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            category_id INTEGER,
            amount REAL NOT NULL,
            month TEXT NOT NULL,
            type TEXT DEFAULT 'expense' CHECK(type IN ('expense','income')),
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (category_id) REFERENCES categories(id) ON DELETE CASCADE
        )
    `);
    
    // 设置表
    db.run(`
        CREATE TABLE IF NOT EXISTS app_settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        )
    `);
    
    // 创建索引以加速查询
    db.run('CREATE INDEX IF NOT EXISTS idx_transactions_date ON transactions(record_date)');
    db.run('CREATE INDEX IF NOT EXISTS idx_transactions_type ON transactions(type)');
}

/**
 * 初始化默认数据（分类和设置）
 */
function initDefaultData() {
    // 预设支出分类
    const expenseCategories = [
        ['餐饮', '🍜', '#ff9500', 'expense', 0],
        ['交通', '🚗', '#34c759', 'expense', 1],
        ['购物', '🛍️', '#ff3b30', 'expense', 2],
        ['娱乐', '🎮', '#af52de', 'expense', 3],
        ['居住', '🏠', '#4f6ef7', 'expense', 4],
        ['医疗', '💊', '#ff2d55', 'expense', 5],
        ['教育', '📚', '#5856d6', 'expense', 6],
        ['社交', '🍻', '#ff6482', 'expense', 7],
        ['通讯', '📱', '#007aff', 'expense', 8],
        ['其他', '📌', '#8e8e93', 'expense', 9]
    ];
    
    // 预设收入分类
    const incomeCategories = [
        ['工资', '💰', '#34c759', 'income', 10],
        ['奖金', '🎁', '#ff9500', 'income', 11],
        ['理财', '📈', '#4f6ef7', 'income', 12],
        ['其他收入', '📌', '#8e8e93', 'income', 13]
    ];
    
    // 插入分类
    const insertCategory = db.prepare(`
        INSERT OR IGNORE INTO categories (name, icon, color, type, sort_order)
        VALUES (?, ?, ?, ?, ?)
    `);
    
    expenseCategories.forEach(cat => insertCategory.run(cat));
    incomeCategories.forEach(cat => insertCategory.run(cat));
    insertCategory.free();
    
    // 默认设置
    const defaultSettings = [
        ['theme_mode', 'system'],
        ['theme_color', 'blue'],
        ['ai_mode', 'local'],
        ['llm_model_name', ''],
        ['llm_api_key', ''],
        ['llm_api_endpoint', 'http://localhost:11434/v1'],
        ['llm_local_ready', '0'],
        ['first_launch', '1']
    ];
    
    const insertSetting = db.prepare(`
        INSERT OR IGNORE INTO app_settings (key, value)
        VALUES (?, ?)
    `);
    
    defaultSettings.forEach(setting => insertSetting.run(setting));
    insertSetting.free();
}

// ==================== 设置表操作 ====================

/**
 * 获取设置值
 * @param {string} key 设置键名
 * @returns {string|null} 设置值
 */
function getSetting(key) {
    const stmt = db.prepare('SELECT value FROM app_settings WHERE key = ?');
    stmt.bind([key]);
    if (stmt.step()) {
        const value = stmt.getAsObject().value;
        stmt.free();
        return value;
    }
    stmt.free();
    return null;
}

/**
 * 设置配置值
 * @param {string} key 设置键名
 * @param {string} value 设置值
 */
function setSetting(key, value) {
    db.run(`INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)`, [key, value]);
    saveDatabase();
}

/**
 * 获取所有设置
 * @returns {Object} 键值对对象
 */
function getAllSettings() {
    const stmt = db.prepare('SELECT * FROM app_settings');
    const settings = {};
    while (stmt.step()) {
        const row = stmt.getAsObject();
        settings[row.key] = row.value;
    }
    stmt.free();
    return settings;
}

// ==================== 分类表操作 ====================

/**
 * 获取所有分类
 * @param {string} [type] 可选，过滤类型 ('expense'|'income')
 * @returns {Array} 分类列表
 */
function getCategories(type) {
    let sql = 'SELECT * FROM categories';
    const params = [];
    if (type) {
        sql += ' WHERE type = ?';
        params.push(type);
    }
    sql += ' ORDER BY sort_order ASC';
    
    const stmt = db.prepare(sql);
    if (params.length) stmt.bind(params);
    
    const categories = [];
    while (stmt.step()) {
        categories.push(stmt.getAsObject());
    }
    stmt.free();
    return categories;
}

/**
 * 根据ID获取分类
 * @param {number} id 分类ID
 * @returns {Object|null} 分类对象
 */
function getCategoryById(id) {
    const stmt = db.prepare('SELECT * FROM categories WHERE id = ?');
    stmt.bind([id]);
    if (stmt.step()) {
        const cat = stmt.getAsObject();
        stmt.free();
        return cat;
    }
    stmt.free();
    return null;
}

/**
 * 添加新分类
 * @param {Object} category { name, icon, color, type }
 * @returns {number} 新分类ID
 */
function addCategory(category) {
    const stmt = db.prepare(`
        INSERT INTO categories (name, icon, color, type, is_default, sort_order)
        VALUES (?, ?, ?, ?, 0, (SELECT COALESCE(MAX(sort_order), -1) + 1 FROM categories WHERE type = ?))
    `);
    stmt.run([category.name, category.icon, category.color, category.type, category.type]);
    stmt.free();
    // 注意：必须在 saveDatabase() 之前获取 last_insert_rowid()，
    // 因为 saveDatabase() 内部调用的 db.export() 会重置数据库连接状态，
    // 导致 last_insert_rowid() 返回 0。
    const newId = db.exec('SELECT last_insert_rowid()')[0].values[0][0];
    saveDatabase();
    return newId;
}

/**
 * 更新分类
 * @param {number} id 分类ID
 * @param {Object} updates 更新字段
 */
function updateCategory(id, updates) {
    const fields = [];
    const values = [];
    
    for (const [key, value] of Object.entries(updates)) {
        if (['name', 'icon', 'color', 'sort_order'].includes(key)) {
            fields.push(`${key} = ?`);
            values.push(value);
        }
    }
    
    if (fields.length > 0) {
        values.push(id);
        db.run(`UPDATE categories SET ${fields.join(', ')} WHERE id = ?`, values);
        saveDatabase();
    }
}

/**
 * 删除分类（仅允许删除非默认分类）
 * @param {number} id 分类ID
 * @returns {boolean} 是否删除成功
 */
function deleteCategory(id) {
    const cat = getCategoryById(id);
    if (!cat) return false;
    if (cat.is_default === 1) return false; // 不允许删除预设分类
    
    db.run('DELETE FROM categories WHERE id = ? AND is_default = 0', [id]);
    saveDatabase();
    return true;
}

// ==================== 账单表操作 ====================

/**
 * 添加账单记录
 * @param {Object} transaction { amount, type, category_id, note, record_date, record_time }
 * @returns {number} 新记录ID
 */
function addTransaction(transaction) {
    const now = new Date();
    const today = transaction.record_date || 
        `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const time = transaction.record_time || 
        `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    
    const stmt = db.prepare(`
        INSERT INTO transactions (amount, type, category_id, note, record_date, record_time)
        VALUES (?, ?, ?, ?, ?, ?)
    `);
    stmt.run([
        transaction.amount,
        transaction.type,
        transaction.category_id,
        transaction.note || '',
        today,
        time
    ]);
    stmt.free();
    // 注意：必须在 saveDatabase() 之前获取 last_insert_rowid()，
    // 因为 saveDatabase() 内部调用的 db.export() 会重置数据库连接状态，
    // 导致 last_insert_rowid() 返回 0。
    const newId = db.exec('SELECT last_insert_rowid()')[0].values[0][0];
    saveDatabase();
    return newId;
}

/**
 * 获取账单记录（支持多种筛选条件）
 * @param {Object} filters 筛选条件
 * @param {string} [filters.startDate] 开始日期 (YYYY-MM-DD)
 * @param {string} [filters.endDate] 结束日期 (YYYY-MM-DD)
 * @param {string} [filters.type] 类型 ('expense'|'income')
 * @param {number} [filters.category_id] 分类ID
 * @returns {Array} 账单列表（包含分类信息）
 */
function getTransactions(filters = {}) {
    let sql = `
        SELECT t.*, c.name as category_name, c.icon as category_icon, c.color as category_color
        FROM transactions t
        JOIN categories c ON t.category_id = c.id
        WHERE 1=1
    `;
    const params = [];
    
    if (filters.startDate) {
        sql += ' AND t.record_date >= ?';
        params.push(filters.startDate);
    }
    if (filters.endDate) {
        sql += ' AND t.record_date <= ?';
        params.push(filters.endDate);
    }
    if (filters.type) {
        sql += ' AND t.type = ?';
        params.push(filters.type);
    }
    if (filters.category_id) {
        sql += ' AND t.category_id = ?';
        params.push(filters.category_id);
    }
    
    sql += ' ORDER BY t.record_date DESC, t.record_time DESC';
    
    const stmt = db.prepare(sql);
    if (params.length) stmt.bind(params);
    
    const transactions = [];
    while (stmt.step()) {
        transactions.push(stmt.getAsObject());
    }
    stmt.free();
    return transactions;
}

/**
 * 根据ID获取单条账单
 * @param {number} id 账单ID
 * @returns {Object|null} 账单详情
 */
function getTransactionById(id) {
    const stmt = db.prepare(`
        SELECT t.*, c.name as category_name, c.icon as category_icon, c.color as category_color
        FROM transactions t
        JOIN categories c ON t.category_id = c.id
        WHERE t.id = ?
    `);
    stmt.bind([id]);
    if (stmt.step()) {
        const trans = stmt.getAsObject();
        stmt.free();
        return trans;
    }
    stmt.free();
    return null;
}

/**
 * 更新账单记录
 * @param {number} id 账单ID
 * @param {Object} updates 更新字段
 */
function updateTransaction(id, updates) {
    const fields = [];
    const values = [];
    
    const allowedFields = ['amount', 'type', 'category_id', 'note', 'record_date', 'record_time'];
    for (const [key, value] of Object.entries(updates)) {
        if (allowedFields.includes(key)) {
            fields.push(`${key} = ?`);
            values.push(value);
        }
    }
    
    if (fields.length > 0) {
        values.push(id);
        db.run(`UPDATE transactions SET ${fields.join(', ')} WHERE id = ?`, values);
        saveDatabase();
    }
}

/**
 * 删除账单记录
 * @param {number} id 账单ID
 */
function deleteTransaction(id) {
    db.run('DELETE FROM transactions WHERE id = ?', [id]);
    saveDatabase();
}

/**
 * 获取指定时间段的收支汇总
 * @param {string} startDate 开始日期 (YYYY-MM-DD)
 * @param {string} endDate 结束日期 (YYYY-MM-DD)
 * @returns {Object} { totalExpense, totalIncome, balance }
 */
function getSummary(startDate, endDate) {
    const expenseStmt = db.prepare(`
        SELECT COALESCE(SUM(amount), 0) as total
        FROM transactions
        WHERE type = 'expense' AND record_date >= ? AND record_date <= ?
    `);
    expenseStmt.bind([startDate, endDate]);
    const totalExpense = expenseStmt.step() ? expenseStmt.getAsObject().total : 0;
    expenseStmt.free();
    
    const incomeStmt = db.prepare(`
        SELECT COALESCE(SUM(amount), 0) as total
        FROM transactions
        WHERE type = 'income' AND record_date >= ? AND record_date <= ?
    `);
    incomeStmt.bind([startDate, endDate]);
    const totalIncome = incomeStmt.step() ? incomeStmt.getAsObject().total : 0;
    incomeStmt.free();
    
    return {
        totalExpense,
        totalIncome,
        balance: totalIncome - totalExpense
    };
}

/**
 * 获取当前余额（所有时间）
 * @returns {number} 当前余额
 */
function getCurrentBalance() {
    const stmt = db.prepare(`
        SELECT 
            COALESCE(SUM(CASE WHEN type = 'income' THEN amount ELSE 0 END), 0) -
            COALESCE(SUM(CASE WHEN type = 'expense' THEN amount ELSE 0 END), 0) as balance
        FROM transactions
    `);
    const balance = stmt.step() ? stmt.getAsObject().balance : 0;
    stmt.free();
    return balance;
}

/**
 * 按分类汇总支出（用于统计页）
 * @param {string} month 月份 (YYYY-MM)
 * @returns {Array} [{ category_id, category_name, total, percentage }]
 */
function getCategorySummaryByMonth(month) {
    const startDate = `${month}-01`;
    const [year, m] = month.split('-');
    const lastDay = new Date(year, parseInt(m), 0).getDate();
    const endDate = `${month}-${String(lastDay).padStart(2, '0')}`;
    
    const stmt = db.prepare(`
        SELECT c.id as category_id, c.name as category_name, c.icon, c.color,
               SUM(t.amount) as total
        FROM transactions t
        JOIN categories c ON t.category_id = c.id
        WHERE t.type = 'expense' AND t.record_date >= ? AND t.record_date <= ?
        GROUP BY t.category_id
        ORDER BY total DESC
    `);
    stmt.bind([startDate, endDate]);
    
    const results = [];
    let grandTotal = 0;
    const tempResults = [];
    
    while (stmt.step()) {
        const row = stmt.getAsObject();
        tempResults.push(row);
        grandTotal += row.total;
    }
    stmt.free();
    
    tempResults.forEach(row => {
        results.push({
            ...row,
            percentage: grandTotal > 0 ? Math.round((row.total / grandTotal) * 100) : 0
        });
    });
    
    return results;
}

/**
 * 获取本月账单记录（用于时间线显示）
 * @param {string} date 日期 (YYYY-MM-DD)
 * @returns {Array} 当天账单列表
 */
function getTransactionsByDate(date) {
    return getTransactions({ startDate: date, endDate: date });
}

/**
 * 获取本月所有账单
 * @param {string} month 月份 (YYYY-MM)
 * @returns {Array} 本月账单列表
 */
function getTransactionsByMonth(month) {
    const startDate = `${month}-01`;
    const [year, m] = month.split('-');
    const lastDay = new Date(year, parseInt(m), 0).getDate();
    const endDate = `${month}-${String(lastDay).padStart(2, '0')}`;
    return getTransactions({ startDate, endDate });
}

// ==================== 预算表操作 ====================

/**
 * 添加预算
 * @param {Object} budget { category_id, amount, month, type }
 * @returns {number} 新预算ID
 */
function addBudget(budget) {
    const stmt = db.prepare(`
        INSERT INTO budgets (category_id, amount, month, type)
        VALUES (?, ?, ?, ?)
    `);
    stmt.run([
        budget.category_id || null,
        budget.amount,
        budget.month,
        budget.type || 'expense'
    ]);
    stmt.free();
    // 注意：必须在 saveDatabase() 之前获取 last_insert_rowid()，
    // 因为 saveDatabase() 内部调用的 db.export() 会重置数据库连接状态，
    // 导致 last_insert_rowid() 返回 0。
    const newId = db.exec('SELECT last_insert_rowid()')[0].values[0][0];
    saveDatabase();
    return newId;
}

/**
 * 获取预算列表
 * @param {string} [month] 月份过滤 (YYYY-MM)
 * @returns {Array} 预算列表
 */
function getBudgets(month) {
    let sql = `
        SELECT b.*, c.name as category_name, c.icon
        FROM budgets b
        LEFT JOIN categories c ON b.category_id = c.id
    `;
    const params = [];
    
    if (month) {
        sql += ' WHERE b.month = ?';
        params.push(month);
    }
    
    sql += ' ORDER BY b.month DESC, b.category_id';
    
    const stmt = db.prepare(sql);
    if (params.length) stmt.bind(params);
    
    const budgets = [];
    while (stmt.step()) {
        budgets.push(stmt.getAsObject());
    }
    stmt.free();
    return budgets;
}

/**
 * 更新预算
 * @param {number} id 预算ID
 * @param {Object} updates 更新字段
 */
function updateBudget(id, updates) {
    const fields = [];
    const values = [];
    
    for (const [key, value] of Object.entries(updates)) {
        if (['category_id', 'amount', 'month', 'type'].includes(key)) {
            fields.push(`${key} = ?`);
            values.push(value);
        }
    }
    
    if (fields.length > 0) {
        values.push(id);
        db.run(`UPDATE budgets SET ${fields.join(', ')} WHERE id = ?`, values);
        saveDatabase();
    }
}

/**
 * 删除预算
 * @param {number} id 预算ID
 */
function deleteBudget(id) {
    db.run('DELETE FROM budgets WHERE id = ?', [id]);
    saveDatabase();
}

/**
 * 检查预算超支情况
 * @param {string} month 月份 (YYYY-MM)
 * @returns {Array} 超支预警列表
 */
function checkBudgetWarnings(month) {
    const warnings = [];
    const budgets = getBudgets(month);
    
    budgets.forEach(budget => {
        const startDate = `${month}-01`;
        const [year, m] = month.split('-');
        const lastDay = new Date(year, parseInt(m), 0).getDate();
        const endDate = `${month}-${String(lastDay).padStart(2, '0')}`;
        
        let actualSpend;
        if (budget.category_id) {
            const stmt = db.prepare(`
                SELECT COALESCE(SUM(amount), 0) as total
                FROM transactions
                WHERE type = ? AND category_id = ? AND record_date >= ? AND record_date <= ?
            `);
            stmt.bind([budget.type || 'expense', budget.category_id, startDate, endDate]);
            actualSpend = stmt.step() ? stmt.getAsObject().total : 0;
            stmt.free();
        } else {
            const stmt = db.prepare(`
                SELECT COALESCE(SUM(amount), 0) as total
                FROM transactions
                WHERE type = ? AND record_date >= ? AND record_date <= ?
            `);
            stmt.bind([budget.type || 'expense', startDate, endDate]);
            actualSpend = stmt.step() ? stmt.getAsObject().total : 0;
            stmt.free();
        }
        
        if (actualSpend > budget.amount) {
            warnings.push({
                budget_id: budget.id,
                category_name: budget.category_name || '总预算',
                budget_amount: budget.amount,
                actual_spend: actualSpend,
                overspend: actualSpend - budget.amount,
                percentage: Math.round((actualSpend / budget.amount) * 100)
            });
        }
    });
    
    return warnings;
}

// ==================== 通用工具函数 ====================

/**
 * 获取当前日期的YYYY-MM-DD格式
 * @returns {string} 日期字符串
 */
function getCurrentDate() {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

/**
 * 获取当前月份的YYYY-MM格式
 * @returns {string} 月份字符串
 */
function getCurrentMonth() {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

/**
 * 获取日期的月份范围
 * @param {string} month 月份 (YYYY-MM)
 * @returns {Object} { startDate, endDate }
 */
function getMonthRange(month) {
    const [year, m] = month.split('-');
    const lastDay = new Date(year, parseInt(m), 0).getDate();
    return {
        startDate: `${month}-01`,
        endDate: `${month}-${String(lastDay).padStart(2, '0')}`
    };
}

// ==================== 导出模块 ====================

window.Database = {
    // 初始化
    init: initDatabase,
    
    // 保存
    save: saveDatabase,
    
    // 设置操作
    getSetting,
    setSetting,
    getAllSettings,
    
    // 分类操作
    getCategories,
    getCategoryById,
    addCategory,
    updateCategory,
    deleteCategory,
    
    // 账单操作
    addTransaction,
    getTransactions,
    getTransactionById,
    updateTransaction,
    deleteTransaction,
    getSummary,
    getCurrentBalance,
    getCategorySummaryByMonth,
    getTransactionsByDate,
    getTransactionsByMonth,
    
    // 预算操作
    addBudget,
    getBudgets,
    updateBudget,
    deleteBudget,
    checkBudgetWarnings,
    
    // 工具函数
    getCurrentDate,
    getCurrentMonth,
    getMonthRange
};