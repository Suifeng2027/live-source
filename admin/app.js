/* ==========================================================================
   MYTV会员管理后台 - 前端交互逻辑
   对接 /api/admin/* 真实接口，认证由 Cloudflare Access 在边缘完成
   ========================================================================== */

(function () {
  'use strict';

  // ========== 工具函数 ==========
  const $ = (id) => document.getElementById(id);
  const nowSec = () => Math.floor(Date.now() / 1000);
  const DAY = 86400;
  // 服务端时间基准：任一次会员列表响应顶层带回的 serverTime，会员状态与剩余天数一律以它为准
  let serverTimeBase = 0;

  function pad(n) { return n < 10 ? '0' + n : '' + n; }
  function fmtDate(sec) {
    // 输入必须是 Unix 秒；0、负数、NaN、非数字、超出 Date 可表示范围一律返回占位符
    const n = Number(sec);
    if (!sec || !Number.isFinite(n) || n <= 0 || n > 8640000000000) return '—';
    // 固定按北京时间（Asia/Shanghai）展示，不依赖访问者电脑的本地时区；只做一次秒 → 毫秒
    const parts = new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23'
    }).formatToParts(new Date(n * 1000));
    const get = (type) => {
      const part = parts.find(p => p.type === type);
      return part ? part.value : '';
    };
    // 个别环境在 hour12:false 下会把午夜输出成 24 点，这里统一回落为 00
    const hour = get('hour') === '24' ? '00' : get('hour');
    return get('year') + '-' + get('month') + '-' + get('day') + ' ' + hour + ':' + get('minute');
  }
  function daysLeft(m) {
    if (!m.end_time || m.end_time <= 0) return -999;
    // 与服务端状态判定同源：优先使用列表响应带回的 serverTime
    return Math.ceil((m.end_time - serverTimeOf()) / DAY);
  }
  const STATUS_LABELS = {
    active: '有效',
    expiring: '即将到期',
    expired: '已过期',
    disabled: '已停用',
    not_started: '未开始'
  };
  // 绑定状态与会员状态完全独立：未绑定不代表停用，也不改变会员自身的有效期状态
  const BOUND_LABEL = { bound: '已绑定', unbound: '未绑定' };

  // 状态判定统一使用服务端时间（列表响应顶层 serverTime），避免管理员本机时间造成误判
  function serverTimeOf() {
    return Number.isFinite(serverTimeBase) && serverTimeBase > 0 ? serverTimeBase : nowSec();
  }

  // 会员状态：判定顺序与后端 computeStatus 保持一致，但**不受绑定状态影响**
  // 后端 status="unbound" 只表示"未绑定设备"，会员自身的 vip / 起止时间状态必须独立推导
  function memberStatusOf(m) {
    if (!m) return '';
    if (m.status !== 'unbound' && typeof m.status === 'string' && STATUS_LABELS[m.status]) return m.status;
    const serverTime = serverTimeOf();
    if (Number(m.vip) !== 1) return 'disabled';
    if (!(m.start_time > 0) || !(m.end_time > 0)) return 'disabled';
    if (m.start_time > serverTime) return 'not_started';
    if (m.end_time < serverTime) return 'expired';
    if (Math.ceil((m.end_time - serverTime) / DAY) <= 30) return 'expiring';
    return 'active';
  }

  // 绑定状态：真实会员以后端 bound 为准；本地模拟数据按是否填写设备 ID 判断
  function isBound(m) {
    if (!m) return false;
    if (typeof m.bound === 'boolean') return m.bound;
    return m.device_id != null && String(m.device_id) !== '';
  }
  function boundLabel(m) {
    return isBound(m) ? BOUND_LABEL.bound : BOUND_LABEL.unbound;
  }
  function boundBadgeClass(m) {
    return isBound(m) ? 'bound' : 'unbound';
  }
  function statusLabel(s) {
    return STATUS_LABELS[s] || s;
  }
  function maskDevice(id) {
    if (!id) return '—';
    if (id.length <= 10) return id;
    return id.slice(0, 6) + '…' + id.slice(-4);
  }
  function randHex(len) {
    let s = '';
    const chars = '0123456789abcdef';
    for (let i = 0; i < len; i++) s += chars[Math.floor(Math.random() * 16)];
    return s;
  }
  function randPhone() {
    const prefixes = ['138', '139', '137', '135', '158', '159', '186', '187', '188', '176', '177', '199'];
    let p = prefixes[Math.floor(Math.random() * prefixes.length)];
    for (let i = 0; i < 8; i++) p += Math.floor(Math.random() * 10);
    return p;
  }
  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  const PHONE_RE = /^1[3-9][0-9]{9}$/;

  // ========== API 公共请求封装 ==========
  // 仅提供统一的同源请求能力，本阶段不被任何业务代码调用。
  // 认证由 Cloudflare Access 在边缘完成，前端不携带密钥，也不自行添加任何认证头。
  const API_BASE = '/api/admin';
  const API_TIMEOUT_MS = 10000;

  // 统一错误对象：至少含 status / code / msg / type
  function apiError(type, status, code, msg) {
    const err = new Error(msg || type);
    err.name = 'ApiError';
    err.type = type;
    err.status = status;
    err.code = code;
    err.msg = msg || '';
    return err;
  }

  function isJsonResponse(response) {
    const ct = response.headers.get('Content-Type') || '';
    return ct.toLowerCase().indexOf('application/json') !== -1;
  }

  // 仅在 Content-Type 为 JSON 时才解析，避免把 HTML 当 JSON 处理
  async function readJsonSafely(response) {
    if (!isJsonResponse(response)) return null;
    try {
      return await response.json();
    } catch (_e) {
      return null;
    }
  }

  async function api(method, path, body) {
    const upper = String(method || 'GET').toUpperCase();
    const url = API_BASE + (path || '');
    const headers = { 'Accept': 'application/json' };
    const options = { method: upper, headers: headers, redirect: 'manual' };

    if (body !== undefined && body !== null) {
      headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify(body);
    }

    // 10 秒超时（不改变默认同源凭据策略）
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    let timer = null;
    let timeoutTask = null;
    if (controller) {
      options.signal = controller.signal;
      timeoutTask = new Promise((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(apiError('timeout', 0, 0, '请求超时（' + API_TIMEOUT_MS + 'ms）'));
        }, API_TIMEOUT_MS);
      });
    }

    let response;
    try {
      response = controller
        ? await Promise.race([fetch(url, options), timeoutTask])
        : await fetch(url, options);
    } catch (e) {
      if (e && e.type === 'timeout') throw e;
      // 跨域重定向被浏览器直接拒绝时也落到这里，此时无法确认具体原因
      throw apiError('network_error', 0, 0, '网络异常或响应不可用');
    } finally {
      if (timer) clearTimeout(timer);
    }

    const status = typeof response.status === 'number' ? response.status : 0;

    // redirect: "manual" 下重定向会得到 status=0 的不透明响应，不解析其内容
    if (response.type === 'opaqueredirect' || status === 0 || (status >= 300 && status < 400)) {
      throw apiError('access_redirect', status, status, '请求被重定向，可能需要重新完成 Access 登录');
    }

    if (!response.ok) {
      const payload = await readJsonSafely(response);
      const backendCode = payload && typeof payload.code === 'number' ? payload.code : status;
      const backendMsg = payload && typeof payload.msg === 'string' ? payload.msg : '';
      const type = status === 401 ? 'unauthorized'
        : status === 403 ? 'forbidden'
        : status === 503 ? 'auth_unavailable'
        : 'http_error';
      const fallback = type === 'unauthorized' ? '未通过身份验证'
        : type === 'forbidden' ? '无权限访问'
        : type === 'auth_unavailable' ? '认证服务暂不可用'
        : 'HTTP ' + status;
      throw apiError(type, status, backendCode, backendMsg || fallback);
    }

    if (!isJsonResponse(response)) {
      throw apiError('invalid_content_type', status, status, '响应不是 application/json');
    }
    try {
      return await response.json();
    } catch (_e) {
      throw apiError('invalid_json', status, status, '响应 JSON 解析失败');
    }
  }

  // ========== 模拟会员数据（全部虚构） ==========
  const NOW = nowSec();
  let idSeed = 1000;

  function makeMember(opts) {
    const start = opts.start != null ? opts.start : NOW - Math.floor(Math.random() * 200) * DAY;
    const end = opts.end != null ? opts.end : start + (opts.days || 30) * DAY;
    return {
      id: ++idSeed,
      phone: opts.phone || randPhone(),
      device_id: opts.device_id || randHex(16),
      vip: opts.vip != null ? opts.vip : 1,
      start_time: start,
      end_time: end,
      created_at: start,
      updated_at: NOW,
      last_seen: opts.last_seen != null ? opts.last_seen : NOW - Math.floor(Math.random() * 7) * DAY,
      remark: opts.remark || ''
    };
  }

  let members = [
    makeMember({ days: 365 }),
    makeMember({ days: 180 }),
    makeMember({ days: 90 }),
    makeMember({ days: 30 }),
    makeMember({ days: 15 }),
    makeMember({ days: 7 }),
    makeMember({ days: 3 }),
    makeMember({ days: 1 }),
    makeMember({ days: 365, end: NOW - 5 * DAY }),
    makeMember({ days: 365, end: NOW - 30 * DAY }),
    makeMember({ vip: 0, days: 0 }),
    makeMember({ vip: 0, days: 0 }),
    makeMember({ vip: 0, days: 0 }),
    makeMember({ days: 200 }),
    makeMember({ days: 120 }),
    makeMember({ days: 60 }),
    makeMember({ days: 45 }),
    makeMember({ days: 20 }),
    makeMember({ days: 10 }),
    makeMember({ days: 5 }),
    makeMember({ days: 365 }),
    makeMember({ days: 180 }),
    makeMember({ days: 90 }),
    makeMember({ days: 250 })
  ];

  // 后端操作类型枚举 → 中文展示
  const LOG_ACTION_LABELS = {
    create: '新增会员',
    renew: '续费',
    disable: '停用会员',
    restore: '恢复会员',
    edit_phone: '修改手机号',
    edit_device: '修改设备ID',
    bind_device: '绑定设备',
    unbind_device: '解绑设备',
    approve_bind_request: '确认绑定申请',
    reject_bind_request: '拒绝绑定申请'
  };
  const LOG_RESULT_LABELS = { success: '成功', fail: '失败' };

  // ========== 操作日志（模拟，仪表盘与本地操作仍使用） ==========
  let logs = [
    { time: NOW - 3600 * 2, admin: '管理员', type: '新增会员', target: members[0].phone, result: '成功' },
    { time: NOW - 3600 * 5, admin: '管理员', type: '续费', target: members[1].phone, result: '成功 +180天' },
    { time: NOW - 3600 * 8, admin: '管理员', type: '修改设备ID', target: members[2].phone, result: '成功' },
    { time: NOW - 86400, admin: '管理员', type: '停用会员', target: members[10].phone, result: '成功' },
    { time: NOW - 86400 * 2, admin: '管理员', type: '修改手机号', target: members[3].phone, result: '成功' },
    { time: NOW - 86400 * 3, admin: '管理员', type: '恢复会员', target: members[11].phone, result: '成功' }
  ];

  function addLog(type, target, result) {
    logs.unshift({ time: nowSec(), admin: '管理员', type, target, result });
  }

  // ========== 页面状态 ==========
  const state = {
    view: 'dashboard',
    page: 1,
    pageSize: 10,
    filters: { phone: '', device: '', status: '', expire: '' },
    // 会员列表的服务端分页缓存（真实数据），与模拟数组 members 完全隔离
    memberPage: {
      list: [],
      total: 0,
      page: 1,
      pageSize: 10,
      totalPages: 1,
      loading: false,
      error: null,
      loaded: false
    },
    // 「即将到期」列表的服务端缓存（真实数据），与会员管理主列表完全隔离
    expiringPage: {
      list: [],
      total: 0,
      page: 1,
      pageSize: 100,
      totalPages: 1,
      loading: false,
      error: null,
      loaded: false
    },
    // 「已停用」列表的服务端缓存（真实数据），与会员管理主列表、即将到期列表完全隔离
    disabledPage: {
      list: [],
      total: 0,
      page: 1,
      pageSize: 100,
      totalPages: 1,
      loading: false,
      error: null,
      loaded: false
    },
    // 设备绑定申请列表（真实数据），与会员列表、日志状态完全隔离
    bindReqPage: {
      list: [],
      total: 0,
      page: 1,
      pageSize: 10,
      totalPages: 1,
      loading: false,
      error: null,
      loaded: false
    },
    // 绑定申请筛选条件（独立于会员筛选与日志筛选）
    bindReqFilters: { status: 'pending' },
    // 操作日志列表的服务端分页缓存（真实数据），与模拟数组 logs 完全隔离
    logPage: {
      list: [],
      total: 0,
      page: 1,
      pageSize: 10,
      totalPages: 1,
      loading: false,
      error: null,
      loaded: false
    },
    // 操作日志筛选条件（与会员管理的 state.filters 完全独立）
    logFilters: { type: '' },
    // 仪表盘统计的服务端缓存（真实数据），与会员列表、即将到期、已停用、操作日志状态完全隔离
    dashboard: {
      stats: { total: null, active: null, expiring: null, disabled: null },
      loading: false,
      error: null,
      // 首页「最近操作」的服务端缓存（真实数据），与日志管理页 state.logPage 完全隔离
      recentLogs: {
        list: [],
        loading: false,
        error: null,
        loaded: false
      }
    }
  };

  // 会员列表请求序号：只有最新一次请求的响应允许写入界面状态
  let membersRequestSeq = 0;

  // 「即将到期」请求序号：与主列表相互独立，避免相互覆盖
  let expiringRequestSeq = 0;

  // 「已停用」请求序号：与主列表、即将到期相互独立，避免相互覆盖
  let disabledRequestSeq = 0;

  // 操作日志请求序号：与会员列表相互独立，同样只允许最新请求写入界面
  let logsRequestSeq = 0;

  // 仪表盘统计请求序号：与所有列表请求相互独立
  let dashboardRequestSeq = 0;

  // 首页「最近操作」请求序号：与仪表盘统计、日志管理页请求相互独立
  let recentLogsRequestSeq = 0;

  // 会员写操作成功后标记日志缓存过期：只置 loaded=false，不在此发起任何请求
  // 首页「最近操作」与日志管理页缓存相互独立，由下次进入对应页面时按需重载
  function invalidateLogs() {
    state.dashboard.recentLogs.loaded = false;
    state.logPage.loaded = false;
  }

  // 会员写操作成功后使「即将到期」「已停用」两份列表缓存失效：
  // 只置 loaded=false，不在此发起请求，避免在非当前页面产生额外请求
  function invalidateMemberLists() {
    state.expiringPage.loaded = false;
    state.disabledPage.loaded = false;
  }

  // ========== Toast 提示 ==========
  function toast(msg, type) {
    const el = document.createElement('div');
    el.className = 'toast' + (type === 'error' ? ' error' : type === 'warning' ? ' warning' : '');
    el.textContent = msg;
    $('toastContainer').appendChild(el);
    setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity 0.3s'; }, 2200);
    setTimeout(() => el.remove(), 2600);
  }

  // 业务成功但审计日志写入失败（B1.1 logWarning）：仍按成功处理，只额外提示，不重试、不改判失败
  function notifyLogWarning(res) {
    if (res && res.logWarning === true) {
      toast('操作已成功，但审计日志写入失败', 'warning');
    }
  }

  // ========== 弹窗 ==========
  function openModal(html) {
    $('modalContent').innerHTML = html;
    $('modalOverlay').classList.add('show');
  }
  function closeModal() {
    $('modalOverlay').classList.remove('show');
    $('modalContent').innerHTML = '';
  }

  // ========== 导航切换 ==========
  const VIEW_META = {
    dashboard: { title: '首页概览', subtitle: '统计与最近操作记录均来自线上服务' },
    members: { title: '会员管理', subtitle: '搜索、筛选、续费、停用等操作实时写入线上会员数据' },
    bindRequests: { title: '设备绑定申请', subtitle: '用户端提交的待确认申请；确认后会员正式绑定到申请设备' },
    expiring: { title: '即将到期', subtitle: '有效期剩余 30 天以内的会员' },
    disabled: { title: '已停用会员', subtitle: 'vip=0 的会员记录' },
    logs: { title: '操作日志', subtitle: '所有操作均记录到操作日志' },
    settings: { title: '系统设置', subtitle: '续费默认天数等前端默认参数' }
  };

  function showView(name) {
    state.view = name;
    document.querySelectorAll('.nav-item').forEach(a => {
      a.classList.toggle('active', a.dataset.view === name);
    });
    document.querySelectorAll('.view').forEach(v => {
      v.classList.toggle('active', v.id === 'view-' + name);
    });
    const meta = VIEW_META[name];
    $('pageTitle').textContent = meta.title;
    $('pageSubtitle').textContent = meta.subtitle;
    closeSidebar();
    render();
  }

  function render() {
    switch (state.view) {
      case 'dashboard':
        renderDashboard();
        // 每次进入仪表盘都重新拉取，避免会员操作后仍显示旧统计；请求进行中不重复发起
        if (!state.dashboard.loading) loadDashboardStats();
        // 最近操作只在首次进入（或上次加载失败）时拉取，来回切换导航不重复请求
        if (!state.dashboard.recentLogs.loaded && !state.dashboard.recentLogs.loading) loadRecentLogs();
        break;
      case 'members':
        renderMembers();
        // 首次进入会员管理视图才加载；请求失败后离开再进入会再次尝试加载，但不代表会自动无限重试
        if (!state.memberPage.loaded && !state.memberPage.loading) loadMembers();
        break;
      case 'expiring':
        renderExpiring();
        // 首次进入（或上次加载失败）才请求；续费成功后会主动刷新
        if (!state.expiringPage.loaded && !state.expiringPage.loading) loadExpiringMembers();
        break;
      case 'disabled':
        renderDisabled();
        // 首次进入（或上次加载失败）才请求；恢复成功后会主动刷新
        if (!state.disabledPage.loaded && !state.disabledPage.loading) loadDisabledMembers();
        break;
      case 'logs':
        renderLogs();
        // 首次进入操作日志视图才加载；失败后离开再进入会再次尝试加载
        if (!state.logPage.loaded && !state.logPage.loading) loadLogs();
        break;
      case 'bindRequests':
        renderBindRequests();
        if (!state.bindReqPage.loaded && !state.bindReqPage.loading) loadBindRequests();
        break;
      case 'settings': break;
    }
  }

  // ========== 首页概览（统计数据为真实后端数据） ==========
  // 四项统计口径与后端 status 计算保持一致：
  // - 会员总数：members 表全部记录数（包含有效、即将到期、已过期、未开始、已停用）
  // - 有效会员：status=active（vip=1、起止时间有效、剩余天数 > 30）
  // - 30天内到期：status=expiring（剩余天数 1～30 天）
  // - 已停用：status=disabled（vip!=1，或起止时间无效）
  const DASHBOARD_STAT_DEFS = [
    { key: 'total', elId: 'statTotal', status: '' },
    { key: 'active', elId: 'statActive', status: 'active' },
    { key: 'expiring', elId: 'statExpiring', status: 'expiring' },
    { key: 'disabled', elId: 'statDisabled', status: 'disabled' }
  ];

  const DASHBOARD_LOAD_ERROR_TEXT = {
    members_list_failed: '服务端统计查询失败，请稍后重试',
    auth_unavailable: '认证服务暂不可用',
    unauthorized: '未通过身份验证',
    forbidden: '无权限访问'
  };

  function renderDashboard() {
    renderDashboardStats();
    renderGrowthChart();
    renderRecentLogs();
  }

  function renderDashboardStats() {
    const d = state.dashboard;
    DASHBOARD_STAT_DEFS.forEach(def => {
      const el = $(def.elId);
      if (!el) return;
      const value = d.stats[def.key];
      if (typeof value === 'number' && Number.isFinite(value)) {
        el.textContent = String(value);
        el.title = '';
      } else {
        // 加载中或失败时显示明确占位，绝不以 0 冒充统计结果
        el.textContent = '—';
        el.title = d.error ? ('统计不可用：' + d.error) : '统计加载中';
      }
    });
  }

  // 每项统计独立请求：只读取后端返回的全库 total，不读取任何分页明细
  async function fetchMemberTotal(status) {
    const query = '?page=1&pageSize=1' + (status ? '&status=' + encodeURIComponent(status) : '');
    const res = await api('GET', '/members' + query);
    const data = res && res.data ? res.data : null;
    const total = data ? Number(data.total) : NaN;
    if (!data || typeof data.total !== 'number' || !Number.isFinite(total) || total < 0) {
      throw apiError('invalid_json', 200, 200, '返回数据格式异常');
    }
    return total;
  }

  async function loadDashboardStats() {
    const d = state.dashboard;
    const requestId = ++dashboardRequestSeq;

    d.loading = true;
    d.error = null;
    renderDashboardStats();

    // 四项统计互不影响：单项失败只把该项置为不可用，不污染其他项
    const results = await Promise.all(DASHBOARD_STAT_DEFS.map(def =>
      fetchMemberTotal(def.status).then(
        value => ({ ok: true, value }),
        err => ({ ok: false, err })
      )
    ));
    if (requestId !== dashboardRequestSeq) return; // 旧请求：丢弃响应，不写任何共享状态

    const stats = {};
    let firstError = null;
    DASHBOARD_STAT_DEFS.forEach((def, i) => {
      const r = results[i];
      if (r.ok) {
        stats[def.key] = r.value;
      } else {
        stats[def.key] = null; // 失败不显示 0，也不回退模拟数据
        if (!firstError) firstError = r.err;
      }
    });

    d.stats = stats;
    d.error = null;
    if (firstError) {
      const code = firstError && firstError.msg ? String(firstError.msg) : '';
      d.error = DASHBOARD_LOAD_ERROR_TEXT[code] || code || '网络异常或响应不可用';
      toast('仪表盘统计加载失败：' + d.error, 'error');
    }
    d.loading = false;
    renderDashboardStats();
  }

  // 会员增长趋势：后端当前只提供会员明细分页（pageSize 上限 100），没有按 created_at 的
  // 时间范围筛选或聚合统计，无法在安全请求量下准确计算每日/每月新增。
  // 因此保留卡片外观，明确展示不可用状态，不使用随机数或模拟 members 伪造曲线。
  function renderGrowthChart() {
    const box = $('growthChart');
    if (!box) return;
    const card = box.closest('.card');
    const desc = card ? card.querySelector('.card-desc') : null;
    if (desc) desc.textContent = '最近 12 个月（后端暂未提供聚合统计）';
    box.innerHTML = `<div style="min-height:240px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;color:var(--text-muted);font-size:13px;text-align:center;padding:0 24px;">
      <div>会员增长趋势暂不可用</div>
      <div style="font-size:12px;">后端暂未提供按会员创建时间聚合的统计接口</div>
    </div>`;
  }

  // 首页「最近操作」：只认后端真实日志，页面需要的最新条数与后端排序（id DESC）保持一致
  const RECENT_LOGS_LIMIT = 5;

  const RECENT_LOGS_ERROR_TEXT = {
    logs_query_failed: '操作日志查询失败，请稍后重试',
    auth_unavailable: '认证服务暂不可用',
    unauthorized: '未通过身份验证',
    forbidden: '无权限访问'
  };

  async function loadRecentLogs() {
    const r = state.dashboard.recentLogs;
    const requestId = ++recentLogsRequestSeq;

    r.loading = true;
    r.error = null;
    renderRecentLogs(); // 首次显示「加载中…」

    try {
      // 后端按 id DESC 返回，page=1 即最新记录；pageSize 上限 100，首页只需要 5 条
      const res = await api('GET', '/logs?page=1&pageSize=' + RECENT_LOGS_LIMIT);
      if (requestId !== recentLogsRequestSeq) return; // 旧请求：丢弃响应，不写任何共享状态

      const data = res && res.data ? res.data : null;
      if (!data || !Array.isArray(data.list)) {
        throw apiError('invalid_json', 200, 200, '返回数据格式异常');
      }

      // 不改变后端返回顺序，只截取首页需要的条数
      r.list = data.list.slice(0, RECENT_LOGS_LIMIT);
      r.loaded = true;
      r.loading = false;
      r.error = null;
      renderRecentLogs();
    } catch (err) {
      if (requestId !== recentLogsRequestSeq) return; // 旧请求失败：不覆盖新请求的状态
      r.loading = false;
      r.loaded = false;
      r.list = []; // 失败时清空，绝不回退到模拟 logs 数组
      const code = err && err.msg ? String(err.msg) : '';
      r.error = RECENT_LOGS_ERROR_TEXT[code] || code || '网络异常或响应不可用';
      renderRecentLogs();
    }
  }

  function renderRecentLogs() {
    const box = $('recentLogs');
    if (!box) return;
    const r = state.dashboard.recentLogs;

    // 失败：只显示错误与重试入口，不回退模拟数据
    if (r.error) {
      box.innerHTML = `<div style="color:var(--danger);padding:12px 0;font-size:13px;">操作日志加载失败：${escapeHtml(r.error)}<br><button class="page-btn" id="recentLogsReloadBtn" style="margin-top:8px;">重新加载</button></div>`;
      const reloadBtn = $('recentLogsReloadBtn');
      if (reloadBtn) reloadBtn.addEventListener('click', () => loadRecentLogs());
      return;
    }

    // 首次加载
    if (r.loading && !r.loaded) {
      box.innerHTML = `<div style="color:var(--text-muted);padding:12px 0;font-size:13px;">加载中…</div>`;
      return;
    }

    // 空数据
    if (!r.list.length) {
      box.innerHTML = `<div style="color:var(--text-muted);padding:12px 0;font-size:13px;">暂无操作记录</div>`;
      return;
    }

    // 正常数据：time 为 Unix 秒；action 映射中文；detail 为空显示占位符
    box.innerHTML = r.list.map(l => `
      <div style="display:flex;justify-content:space-between;align-items:center;padding:10px 0;border-bottom:1px solid var(--border);font-size:13px;">
        <div><strong>${escapeHtml(LOG_ACTION_LABELS[l.action] || l.action)}</strong> · ${escapeHtml(l.target)} <span style="color:var(--text-muted);">· ${escapeHtml(l.admin)} · ${escapeHtml(l.detail || '—')}</span></div>
        <div style="color:var(--text-muted);font-size:12px;">${fmtDate(l.time)}</div>
      </div>
    `).join('');
  }

  // ========== 会员筛选 ==========
  // 说明：S2 起会员列表改用服务端分页数据，本函数不再参与列表渲染（S3 接入服务端筛选后统一处理）
  function getFilteredMembers() {
    const f = state.filters;
    return members.filter(m => {
      if (f.phone && !m.phone.includes(f.phone.trim())) return false;
      if (f.device && String(m.device_id == null ? '' : m.device_id).toLowerCase().indexOf(f.device.trim().toLowerCase()) === -1) return false;
      if (f.status && memberStatusOf(m) !== f.status) return false;
      if (f.expire) {
        if (f.expire === 'expired') {
          if (memberStatusOf(m) !== 'expired') return false;
        } else {
          const left = daysLeft(m);
          if (left < 0 || left > parseInt(f.expire, 10)) return false;
        }
      }
      return true;
    });
  }

  // ========== 会员管理 ==========
  // 后端 DTO（camelCase）→ 本项目渲染所需字段（snake_case）
  function normalizeMember(dto) {
    const src = dto || {};
    const num = (v) => {
      const n = Number(v);
      return Number.isFinite(n) ? n : 0;
    };
    return {
      id: num(src.id),
      phone: src.phone == null ? '' : String(src.phone),
      // 未绑定设备时后端返回 deviceId=null，这里保持 null，不再用空串冒充设备 ID
      device_id: src.deviceId == null ? null : String(src.deviceId),
      // 绑定状态独立字段：bound=false 只表示未绑定设备，不代表会员已停用
      bound: src.bound === true,
      vip: num(src.vip),
      start_time: num(src.startTime),
      end_time: num(src.endTime),
      last_seen: num(src.lastSeen),
      created_at: num(src.createdAt),
      updated_at: num(src.updatedAt),
      status: typeof src.status === 'string' ? src.status : '',
      days_left: num(src.daysLeft),
      remark: ''
    };
  }

  // 拉取会员列表（后端分页）。本阶段只服务「会员管理」列表，不影响模拟数据
  async function loadMembers() {
    const p = state.memberPage;
    // 每次调用都取新序号；旧请求返回时序号已过期，只负责退出
    const requestId = ++membersRequestSeq;

    p.loading = true; // 仅最新请求会在结束时清除
    p.error = null;
    renderMembers(); // 首次显示「加载中…」，翻页时保留旧表格并提示加载中

    let query = '?page=' + encodeURIComponent(state.page)
      + '&pageSize=' + encodeURIComponent(state.pageSize);

    // 可选筛选参数：前端 device 映射为后端 deviceId；trim 后为空则不拼入 URL
    const filterParams = {
      phone: state.filters.phone,
      deviceId: state.filters.device,
      status: state.filters.status,
      expire: state.filters.expire
    };
    Object.keys(filterParams).forEach((key) => {
      const raw = filterParams[key];
      const value = raw == null ? '' : String(raw).trim();
      if (value !== '') query += '&' + key + '=' + encodeURIComponent(value);
    });

    try {
      const res = await api('GET', '/members' + query);
      if (requestId !== membersRequestSeq) return; // 旧请求：丢弃响应，不写任何共享状态

      const data = res && res.data ? res.data : null;
      if (!data || !Array.isArray(data.list)) {
        throw apiError('invalid_json', 200, 200, '返回数据格式异常');
      }

      p.list = data.list.map(normalizeMember);
      p.total = Number(data.total) || 0;
      p.totalPages = Number(data.totalPages) > 0 ? Number(data.totalPages) : 1;
      p.page = Number(data.page) > 0 ? Number(data.page) : state.page;
      p.pageSize = Number(data.pageSize) > 0 ? Number(data.pageSize) : state.pageSize;
      // 记录服务端时间基准：会员状态与剩余天数一律以它为准
      serverTimeBase = Number(res.serverTime) > 0 ? Number(res.serverTime) : nowSec();
      p.loaded = true;
      p.loading = false;
      p.error = null;
      state.page = p.page;

      // 页码越界（例如数据减少或空库）：只要超出有效页就回到有效页重取
      if (p.list.length === 0 && p.page > p.totalPages && p.page > 1) {
        if (requestId !== membersRequestSeq) return; // 递归前确认仍是当前请求
        state.page = p.totalPages;
        return loadMembers();
      }

      renderMembers();
    } catch (err) {
      if (requestId !== membersRequestSeq) return; // 旧请求失败：不覆盖新请求的 loading 与错误状态
      p.loading = false;
      p.loaded = false;
      p.list = []; // 失败时清空，绝不让旧数据或模拟数据冒充真实数据
      p.total = 0;
      p.totalPages = 1;
      p.error = (err && (err.msg || err.message)) ? String(err.msg || err.message) : '未知错误';
      // 失败后回到上一次成功确认的页码，避免重试落在失败页
      state.page = p.page;
      renderMembers();
    }
  }

  function actionButtons(m, locked) {
    // 真实会员行：各操作均已接入 API，通过 data-source="real" 显式标记真实来源
    if (locked) {
      const bound = isBound(m);
      // 未绑定 → 首次绑定（bind）；已绑定 → 更换设备（device）+ 解绑（unbind）
      const deviceBtn = bound
        ? `<button class="action-btn" data-act="device" data-id="${m.id}" data-source="real">更换设备</button>`
        : `<button class="action-btn" data-act="bind" data-id="${m.id}" data-source="real">绑定设备</button>`;
      const unbindBtn = bound
        ? `<button class="action-btn danger" data-act="unbind" data-id="${m.id}" data-source="real">解绑</button>`
        : '';
      return `
      <div class="row-actions">
        <button class="action-btn" data-act="view" data-id="${m.id}" data-source="real">详情</button>
        <button class="action-btn" data-act="renew" data-id="${m.id}" data-source="real">续费</button>
        <button class="action-btn" data-act="phone" data-id="${m.id}" data-source="real">改手机号</button>
        ${deviceBtn}
        ${unbindBtn}
        ${memberStatusOf(m) === 'disabled'
          ? `<button class="action-btn" data-act="restore" data-id="${m.id}" data-source="real">恢复</button>`
          : `<button class="action-btn danger" data-act="disable" data-id="${m.id}" data-source="real">停用</button>`}
      </div>`;
    }
    const s = memberStatusOf(m);
    const disableBtn = s !== 'disabled'
      ? `<button class="action-btn danger" data-act="disable" data-id="${m.id}">停用</button>`
      : `<button class="action-btn" data-act="restore" data-id="${m.id}">恢复</button>`;
    return `
      <div class="row-actions">
        <button class="action-btn" data-act="view" data-id="${m.id}">详情</button>
        <button class="action-btn" data-act="renew" data-id="${m.id}">续费</button>
        <button class="action-btn" data-act="phone" data-id="${m.id}">改手机号</button>
        <button class="action-btn" data-act="device" data-id="${m.id}">改设备ID</button>
        ${disableBtn}
      </div>`;
  }

  function memberRow(m, locked) {
    const s = memberStatusOf(m);
    // not_started 无独立 badge 样式，复用 active 外观但保留正确文案
    const badgeClass = s === 'not_started' ? 'active' : s;
    const bound = isBound(m);
    const deviceTitle = bound ? String(m.device_id) : '未绑定';
    return `<tr>
      <td>${m.id}</td>
      <td>${escapeHtml(m.phone)}</td>
      <td title="${escapeHtml(deviceTitle)}">${bound ? escapeHtml(maskDevice(m.device_id)) : '未绑定'}</td>
      <td><span class="badge ${boundBadgeClass(m)}">${boundLabel(m)}</span></td>
      <td><span class="badge ${badgeClass}">${statusLabel(s)}</span></td>
      <td>${fmtDate(m.start_time)}</td>
      <td>${fmtDate(m.end_time)}</td>
      <td>${fmtDate(m.last_seen)}</td>
      <td>${actionButtons(m, locked)}</td>
    </tr>`;
  }

  function renderMembers() {
    const p = state.memberPage;

    // 失败：只显示错误与重试入口，不回退旧数据或模拟数据
    if (p.error) {
      $('memberTable').innerHTML = `<tr><td colspan="9" style="text-align:center;color:var(--danger);padding:40px 0;">加载失败：${escapeHtml(p.error)}<br><button class="page-btn" id="memberReloadBtn" style="margin-top:12px;">重新加载</button></td></tr>`;
      $('pageInfo').textContent = '加载失败';
      renderPageButtons(1);
      const reloadBtn = $('memberReloadBtn');
      if (reloadBtn) reloadBtn.addEventListener('click', () => loadMembers());
      return;
    }

    // 首次加载：整表显示加载中
    if (p.loading && !p.loaded) {
      $('memberTable').innerHTML = `<tr><td colspan="9" style="text-align:center;color:var(--text-muted);padding:40px 0;">加载中…</td></tr>`;
      $('pageInfo').textContent = '加载中…';
      renderPageButtons(1);
      return;
    }

    const list = p.list;
    $('memberTable').innerHTML = list.map(m => memberRow(m, true)).join('')
      || `<tr><td colspan="9" style="text-align:center;color:var(--text-muted);padding:40px 0;">暂无会员数据</td></tr>`;

    $('pageInfo').textContent = `共 ${p.total} 条，第 ${p.page} / ${p.totalPages} 页` + (p.loading ? '（加载中…）' : '');
    renderPageButtons(p.totalPages);
    bindMemberActions();
  }

  function renderPageButtons(totalPages) {
    // 分页控件以服务端确认的页码 mp.page 为准，保证与当前表格数据一致
    const mp = state.memberPage;
    let html = `<button class="page-btn" data-page="${mp.page - 1}" ${mp.page <= 1 ? 'disabled' : ''}>上一页</button>`;
    for (let i = 1; i <= totalPages; i++) {
      if (totalPages > 7 && Math.abs(i - mp.page) > 2 && i !== 1 && i !== totalPages) {
        if (i === 2 || i === totalPages - 1) html += `<span class="page-btn" style="border:none;">…</span>`;
        continue;
      }
      html += `<button class="page-btn ${i === mp.page ? 'active' : ''}" data-page="${i}">${i}</button>`;
    }
    html += `<button class="page-btn" data-page="${mp.page + 1}" ${mp.page >= totalPages ? 'disabled' : ''}>下一页</button>`;
    $('pageButtons').innerHTML = html;
    $('pageButtons').querySelectorAll('.page-btn[data-page]').forEach(btn => {
      btn.addEventListener('click', () => {
        const p = parseInt(btn.dataset.page, 10);
        if (p >= 1 && p <= totalPages) { state.page = p; loadMembers(); }
      });
    });
  }

  function bindMemberActions() {
    $('memberTable').querySelectorAll('[data-act]').forEach(btn => {
      btn.addEventListener('click', () => {
        const id = parseInt(btn.dataset.id, 10);
        const act = btn.dataset.act;
        // data-source="real" 表示该行来自服务端真实列表；模拟会员行没有该属性
        const source = btn.dataset.source;
        if (act === 'view') viewDetail(id, source);
        else if (act === 'renew') renewMember(id, source);
        else if (act === 'phone') editPhone(id, source);
        else if (act === 'device') editDevice(id, source);
        // 首次绑定同样使用 editDevice（后端按当前是否绑定决定日志 action 为 bind_device）
        else if (act === 'bind') editDevice(id, source);
        else if (act === 'unbind') unbindDevice(id, source);
        else if (act === 'disable') disableMember(id, source);
        else if (act === 'restore') restoreMember(id, source);
      });
    });
  }

  // ========== 即将到期（真实数据） ==========
  // 后端契约：GET /api/admin/members?status=expiring 由服务端按 vip/start/end 计算状态；
  // 排序固定 id DESC，本页无分页控件，故一次取 pageSize=100（后端上限）后在本地按剩余天数升序还原原排序
  const EXPIRING_LOAD_ERROR_TEXT = {
    members_list_failed: '服务端查询失败，请稍后重试',
    auth_unavailable: '认证服务暂不可用',
    unauthorized: '未通过身份验证',
    forbidden: '无权限访问'
  };

  async function loadExpiringMembers() {
    const p = state.expiringPage;
    const requestId = ++expiringRequestSeq;
    p.loading = true;
    p.error = null;
    try {
      const res = await api('GET', '/members?status=expiring&page=1&pageSize=' + p.pageSize);
      if (requestId !== expiringRequestSeq) return;
      // 本页也可能作为首个访问的会员视图，同样记录服务端时间基准
      serverTimeBase = Number(res && res.serverTime) > 0 ? Number(res.serverTime) : serverTimeBase;
      const data = (res && res.data) || {};
      p.list = (Array.isArray(data.list) ? data.list : []).map(normalizeMember);
      p.total = Number(data.total) || 0;
      p.totalPages = Math.max(1, Number(data.totalPages) || 1);
      p.loaded = true;
    } catch (err) {
      if (requestId !== expiringRequestSeq) return;
      // 失败不伪装成空数据，也不回退模拟数组
      p.list = [];
      p.total = 0;
      p.totalPages = 1;
      p.loaded = false;
      const code = err && err.msg ? String(err.msg) : '';
      p.error = EXPIRING_LOAD_ERROR_TEXT[code] || code || '网络异常或响应不可用';
      toast('即将到期会员加载失败：' + p.error, 'error');
    } finally {
      if (requestId === expiringRequestSeq) {
        p.loading = false;
        renderExpiring();
      }
    }
  }

  function renderExpiring() {
    const p = state.expiringPage;
    const tbody = $('expiringTable');
    if (!tbody) return;

    if (p.error) {
      tbody.innerHTML = `<tr><td colspan="6" style="text-align:center;color:var(--danger);padding:40px 0;">加载失败：${escapeHtml(p.error)}</td></tr>`;
      return;
    }
    if (p.loading && !p.list.length) {
      tbody.innerHTML = `<tr><td colspan="6" style="text-align:center;color:var(--text-muted);padding:40px 0;">加载中…</td></tr>`;
      return;
    }
    if (!p.list.length) {
      tbody.innerHTML = `<tr><td colspan="6" style="text-align:center;color:var(--text-muted);padding:40px 0;">暂无即将到期会员</td></tr>`;
      return;
    }

    // 保留原有排序：剩余天数升序；同天数按 ID 升序，保证顺序稳定
    const list = p.list.slice().sort((a, b) => (a.days_left - b.days_left) || (a.id - b.id));
    const rows = list.map(m => `<tr>
        <td>${m.id}</td>
        <td>${escapeHtml(m.phone)}</td>
        <td title="${escapeHtml(m.device_id)}">${escapeHtml(maskDevice(m.device_id))}</td>
        <td>${fmtDate(m.end_time)}</td>
        <td><span class="badge expiring">${m.days_left} 天</span></td>
        <td><div class="row-actions">
          <button class="action-btn" data-act="renew" data-id="${m.id}" data-source="real">续费</button>
          <button class="action-btn" data-act="view" data-id="${m.id}" data-source="real">详情</button>
        </div></td>
      </tr>`);

    // 后端 pageSize 上限 100：超出时明确提示，不静默截断
    if (p.total > list.length) {
      rows.push(`<tr><td colspan="6" style="text-align:center;color:var(--text-muted);padding:12px 0;">仅显示前 ${list.length} 条，共 ${p.total} 条</td></tr>`);
    }
    tbody.innerHTML = rows.join('');

    tbody.querySelectorAll('[data-act]').forEach(btn => {
      btn.addEventListener('click', () => {
        const id = parseInt(btn.dataset.id, 10);
        if (btn.dataset.act === 'renew') renewMember(id, 'real');
        else viewDetail(id, 'real');
      });
    });
  }

  // ========== 已停用会员（真实数据） ==========
  // 后端契约：GET /api/admin/members?status=disabled 由服务端按 vip / start_time / end_time 计算状态
  // （vip != 1，或 start_time / end_time <= 0 均判定为 disabled）；排序固定 id DESC，
  // 本页无分页控件，故一次取 pageSize=100（后端上限）后在本地按 ID 升序还原原排序
  const DISABLED_LOAD_ERROR_TEXT = {
    members_list_failed: '服务端查询失败，请稍后重试',
    auth_unavailable: '认证服务暂不可用',
    unauthorized: '未通过身份验证',
    forbidden: '无权限访问'
  };

  async function loadDisabledMembers() {
    const p = state.disabledPage;
    const requestId = ++disabledRequestSeq;
    p.loading = true;
    p.error = null;
    renderDisabled();
    try {
      const res = await api('GET', '/members?status=disabled&page=1&pageSize=' + p.pageSize);
      if (requestId !== disabledRequestSeq) return;
      // 本页也可能作为首个访问的会员视图，同样记录服务端时间基准
      serverTimeBase = Number(res && res.serverTime) > 0 ? Number(res.serverTime) : serverTimeBase;
      const data = (res && res.data) || {};
      if (!Array.isArray(data.list)) {
        throw apiError('invalid_json', 200, 200, '返回数据格式异常');
      }
      p.list = data.list.map(normalizeMember);
      p.total = Number(data.total) || 0;
      p.totalPages = Math.max(1, Number(data.totalPages) || 1);
      p.loaded = true;
    } catch (err) {
      if (requestId !== disabledRequestSeq) return;
      // 失败不伪装成空数据，也不回退模拟数组 members
      p.list = [];
      p.total = 0;
      p.totalPages = 1;
      p.loaded = false;
      const code = err && err.msg ? String(err.msg) : '';
      p.error = DISABLED_LOAD_ERROR_TEXT[code] || code || '网络异常或响应不可用';
      toast('已停用会员加载失败：' + p.error, 'error');
    } finally {
      if (requestId === disabledRequestSeq) {
        p.loading = false;
        renderDisabled();
      }
    }
  }

  function renderDisabled() {
    const p = state.disabledPage;
    const tbody = $('disabledTable');
    if (!tbody) return;

    if (p.error) {
      tbody.innerHTML = `<tr><td colspan="6" style="text-align:center;color:var(--danger);padding:40px 0;">加载失败：${escapeHtml(p.error)}</td></tr>`;
      return;
    }
    if (p.loading && !p.loaded) {
      tbody.innerHTML = `<tr><td colspan="6" style="text-align:center;color:var(--text-muted);padding:40px 0;">加载中…</td></tr>`;
      return;
    }
    if (!p.list.length) {
      tbody.innerHTML = `<tr><td colspan="6" style="text-align:center;color:var(--text-muted);padding:40px 0;">暂无已停用会员</td></tr>`;
      return;
    }

    // 保留原有排序：ID 升序
    const list = p.list.slice().sort((a, b) => a.id - b.id);
    const rows = list.map(m => `<tr>
      <td>${m.id}</td>
      <td>${escapeHtml(m.phone)}</td>
      <td title="${escapeHtml(m.device_id)}">${escapeHtml(maskDevice(m.device_id))}</td>
      <td>${fmtDate(m.updated_at)}</td>
      <td>${escapeHtml(m.remark || '—')}</td>
      <td><div class="row-actions">
        <button class="action-btn" data-act="restore" data-id="${m.id}" data-source="real">恢复</button>
        <button class="action-btn" data-act="view" data-id="${m.id}" data-source="real">详情</button>
      </div></td>
    </tr>`);

    // 后端 pageSize 上限 100：超出时明确提示，不静默截断
    if (p.total > list.length) {
      rows.push(`<tr><td colspan="6" style="text-align:center;color:var(--text-muted);padding:12px 0;">仅显示前 ${list.length} 条，共 ${p.total} 条</td></tr>`);
    }
    tbody.innerHTML = rows.join('');

    tbody.querySelectorAll('[data-act]').forEach(btn => {
      btn.addEventListener('click', () => {
        const id = parseInt(btn.dataset.id, 10);
        if (btn.dataset.act === 'restore') restoreMember(id, 'real');
        else viewDetail(id, 'real');
      });
    });
  }

  // ========== 设备绑定申请（真实 API，支持状态筛选与分页） ==========
  const BIND_REQ_STATUS_LABELS = { pending: '待处理', approved: '已批准', rejected: '已拒绝', expired: '已过期' };
  const BIND_REQ_STATUS_CLASS = { pending: 'pending', approved: 'active', rejected: 'expired', expired: 'expired' };
  const BIND_REQ_ERROR_TEXT = {
    unauthorized: '登录状态已失效，请重新登录',
    auth_unavailable: '后台鉴权不可用，请联系管理员',
    request_not_found: '申请不存在，可能已被删除',
    request_not_pending: '该申请已被处理，请刷新列表',
    request_expired: '申请已过期，无法确认绑定',
    member_not_found: '申请对应的会员不存在',
    phone_mismatch: '申请手机号与会员不一致，无法绑定',
    member_disabled: '会员已停用，无法绑定',
    member_expired: '会员已过期，无法绑定',
    member_not_started: '会员尚未开始，无法绑定',
    member_already_bound: '会员已绑定其他设备，请先解绑',
    device_taken: '该设备已绑定其他会员',
    phone_exists: '该手机号已存在会员档案，请刷新后在会员管理中处理',
    missing_member_time: '该申请的手机号尚未建档，必须填写会员开始与结束时间',
    invalid_member_time: '会员时间不合法：必须是 Unix 秒、结束时间晚于开始时间且未过期',
    bind_conflict: '确认失败，请刷新后重试'
  };
  let bindReqRequestSeq = 0;
  let bindReqActionInFlight = false; // 单飞锁：确认/拒绝期间禁止重复提交

  async function loadBindRequests() {
    const p = state.bindReqPage;
    const requestId = ++bindReqRequestSeq;
    const reqPage = p.page;

    p.loading = true;
    p.error = null;
    renderBindRequests();

    try {
      const status = state.bindReqFilters.status || 'pending';
      const query = '?status=' + encodeURIComponent(status) + '&page=' + reqPage + '&pageSize=10';
      const res = await api('GET', '/bind-requests' + query);
      if (requestId !== bindReqRequestSeq) return; // 旧请求：丢弃响应

      const data = res && res.data ? res.data : null;
      if (!data || !Array.isArray(data.list)) {
        throw apiError('invalid_json', 200, 200, '返回数据格式异常');
      }

      const total = Number(data.total) || 0;
      const totalPages = Number(data.totalPages) > 0 ? Number(data.totalPages) : 1;

      // 越界回落：只以「空列表 + 请求页 > totalPages」判定
      if (data.list.length === 0 && reqPage > totalPages && reqPage > 1) {
        if (requestId !== bindReqRequestSeq) return;
        p.page = totalPages;
        return loadBindRequests();
      }

      p.list = data.list;
      p.total = total;
      p.totalPages = totalPages;
      p.page = Number(data.page) > 0 ? Number(data.page) : reqPage;
      p.pageSize = Number(data.pageSize) > 0 ? Number(data.pageSize) : 10;
      p.loaded = true;
      p.loading = false;
      p.error = null;
      updateBindReqBadge();
      renderBindRequests();
    } catch (err) {
      if (requestId !== bindReqRequestSeq) return;
      p.loading = false;
      p.loaded = false;
      p.list = [];
      p.total = 0;
      p.totalPages = 1;
      p.error = (err && typeof err.msg === 'string' && BIND_REQ_ERROR_TEXT[err.msg]) ? BIND_REQ_ERROR_TEXT[err.msg]
        : (err && (err.msg || err.message)) ? String(err.msg || err.message) : '未知错误';
      renderBindRequests();
    }
  }

  // 待处理数量徽标：只有当前筛选是 pending 时才知道准确值，其它筛选下不猜测
  function updateBindReqBadge() {
    const badge = $('bindReqBadge');
    if (!badge) return;
    const p = state.bindReqPage;
    if (state.bindReqFilters.status !== 'pending' || p.error || !p.loaded) {
      badge.style.display = 'none';
      return;
    }
    const n = Number(p.total) || 0;
    if (n > 0) {
      badge.textContent = String(n > 99 ? '99+' : n);
      badge.style.display = 'inline-block';
    } else {
      badge.style.display = 'none';
    }
  }

  function renderBindRequests() {
    const p = state.bindReqPage;
    const tbody = $('bindReqTable');
    if (!tbody) return;

    if (p.error) {
      tbody.innerHTML = `<tr><td colspan="7" style="text-align:center;color:var(--danger);padding:40px 0;">加载失败：${escapeHtml(p.error)}<br><button class="page-btn" id="bindReqReloadBtn" style="margin-top:12px;">重新加载</button></td></tr>`;
      const btn = $('bindReqReloadBtn');
      if (btn) btn.addEventListener('click', () => loadBindRequests());
      renderBindReqPagination();
      return;
    }

    if (p.loading && !p.loaded) {
      tbody.innerHTML = `<tr><td colspan="7" style="text-align:center;color:var(--text-muted);padding:40px 0;">加载中…</td></tr>`;
      renderBindReqPagination();
      return;
    }

    if (!p.list.length) {
      tbody.innerHTML = `<tr><td colspan="7" style="text-align:center;color:var(--text-muted);padding:40px 0;">暂无绑定申请</td></tr>`;
      renderBindReqPagination();
      return;
    }

    tbody.innerHTML = p.list.map(r => {
      const st = String(r.status || '');
      const canAct = st === 'pending';
      const badge = `<span class="badge ${BIND_REQ_STATUS_CLASS[st] || ''}" style="min-width:70px;text-align:center;display:inline-block;">${escapeHtml(BIND_REQ_STATUS_LABELS[st] || st)}</span>`;
      // memberId 为空 = 该手机号尚未建档，审批时必须由管理员补齐会员起止时间
      const noMember = r.memberId == null;
      const ops = canAct
        ? `<button class="action-btn" data-approve="${r.id}">确认绑定</button>
           <button class="action-btn danger" data-reject="${r.id}">拒绝</button>`
        : '—';
      return `<tr>
        <td>${escapeHtml(r.phone || '—')}${noMember ? '<span class="badge unbound" style="margin-left:6px;">未建档</span>' : ''}</td>
        <td><span title="${escapeHtml(r.deviceId || '')}">${escapeHtml(r.deviceId || '—')}</span>
            <button class="action-btn" data-copy="${escapeHtml(r.deviceId || '')}" style="margin-left:6px;">复制</button></td>
        <td>${fmtDate(r.createdAt)}</td>
        <td>${fmtDate(r.expiresAt)}</td>
        <td>${badge}</td>
        <td>${escapeHtml(r.processedBy || '—')}</td>
        <td>${ops}</td>
      </tr>`;
    }).join('');

    tbody.querySelectorAll('[data-copy]').forEach(btn => {
      btn.addEventListener('click', () => {
        const text = btn.dataset.copy || '';
        if (!text) return;
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).then(() => toast('设备 ID 已复制', 'success'))
            .catch(() => toast('复制失败，请手动选择文本', 'error'));
        } else {
          toast('当前环境不支持一键复制', 'error');
        }
      });
    });

    tbody.querySelectorAll('[data-approve]').forEach(btn => {
      btn.addEventListener('click', () => openBindReqConfirm(btn.dataset.approve, 'approve'));
    });
    tbody.querySelectorAll('[data-reject]').forEach(btn => {
      btn.addEventListener('click', () => openBindReqConfirm(btn.dataset.reject, 'reject'));
    });

    renderBindReqPagination();
  }

  function renderBindReqPagination() {
    const p = state.bindReqPage;
    const info = $('bindReqPageInfo');
    const box = $('bindReqPageButtons');
    if (!info || !box) return;

    if (p.error) { info.textContent = '加载失败'; renderBindReqPageButtons(1); return; }
    if (p.loading && !p.loaded) { info.textContent = '加载中…'; box.innerHTML = ''; return; }
    const totalPages = p.totalPages > 0 ? p.totalPages : 1;
    info.textContent = '共 ' + p.total + ' 条，第 ' + p.page + ' / ' + totalPages + ' 页';
    renderBindReqPageButtons(totalPages);
  }

  function renderBindReqPageButtons(totalPages) {
    const p = state.bindReqPage;
    const box = $('bindReqPageButtons');
    if (!box) return;

    let html = `<button class="page-btn" data-page="${p.page - 1}" ${p.page <= 1 ? 'disabled' : ''}>上一页</button>`;
    for (let i = 1; i <= totalPages; i++) {
      if (totalPages > 7 && Math.abs(i - p.page) > 2 && i !== 1 && i !== totalPages) {
        if (i === 2 || i === totalPages - 1) html += `<span class="page-btn" style="border:none;">…</span>`;
        continue;
      }
      html += `<button class="page-btn ${i === p.page ? 'active' : ''}" data-page="${i}">${i}</button>`;
    }
    html += `<button class="page-btn" data-page="${p.page + 1}" ${p.page >= totalPages ? 'disabled' : ''}>下一页</button>`;
    box.innerHTML = html;

    box.querySelectorAll('button[data-page]').forEach(btn => {
      btn.addEventListener('click', () => {
        const target = Number(btn.dataset.page);
        if (!target || target === p.page || p.loading) return;
        p.page = target;
        loadBindRequests();
      });
    });
  }

  function openBindReqConfirm(id, action) {
    if (bindReqActionInFlight) return;
    const p = state.bindReqPage;
    const row = p.list.find(x => String(x.id) === String(id));
    if (!row) { toast('申请数据已过期，请刷新列表', 'error'); return; }

    const isApprove = action === 'approve';
    // 未建档申请（memberId 为空）：必须由管理员提供会员起止时间，否则后端返回 400
    const needsMemberTime = isApprove && row.memberId == null;
    const title = isApprove ? '确认绑定设备' : '拒绝绑定申请';
    const desc = needsMemberTime
      ? '该手机号尚未建档：确认后系统会自动创建会员档案并绑定到本设备，会员有效期按下面填写的时间写入。未填写时间无法确认。'
      : isApprove
        ? '确认后，该会员将正式绑定到此设备；绑定后原设备（如有）不再生效。'
        : '拒绝后不会修改会员档案，也不会绑定设备；会员可重新提交申请。';
    const btnText = isApprove ? '确认绑定' : '确认拒绝';

    const timeFields = needsMemberTime ? `
        <div class="form-group">
          <label class="form-label">会员开始时间 <span class="req">*</span></label>
          <input class="form-input" id="bindReqStart" type="datetime-local" step="60" />
        </div>
        <div class="form-group">
          <label class="form-label">会员结束时间 <span class="req">*</span></label>
          <input class="form-input" id="bindReqEnd" type="datetime-local" step="60" />
          <div class="form-hint" id="bindReqTzHint"></div>
        </div>
        <div class="form-error" id="bindReqTimeError"></div>` : '';

    openModal(`
      <div class="modal-header">
        <div class="modal-title">${title}</div>
        <button class="modal-close" id="bindReqCancel">✕</button>
      </div>
      <div class="modal-body">
        <div class="confirm-text">手机号：<strong>${escapeHtml(row.phone || '—')}</strong></div>
        <div class="confirm-text" style="word-break:break-all;">设备 ID：<strong>${escapeHtml(row.deviceId || '—')}</strong></div>
        <div class="confirm-text">申请时间：${fmtDate(row.createdAt)}　过期时间：${fmtDate(row.expiresAt)}</div>
        <div class="confirm-text" style="color:var(--text-muted);">${desc}</div>${timeFields}
      </div>
      <div class="modal-footer">
        <button class="btn btn-ghost" id="bindReqCancel2">取消</button>
        <button class="btn ${isApprove ? 'btn-primary' : 'btn-danger'}" id="bindReqSubmit">${btnText}</button>
      </div>
    `);

    // 时区说明：datetime-local 不带时区，按本机时区解释后转换为 Unix 秒提交
    const tzHint = $('bindReqTzHint');
    if (tzHint) {
      let tzName = '';
      try {
        tzName = (Intl.DateTimeFormat().resolvedOptions().timeZone) || '';
      } catch (_e) {
        tzName = '';
      }
      tzHint.textContent = '按本机时区填写（' + (tzName || '本地时间') +
        '），提交时会转换为服务端使用的 Unix 秒；结束时间必须晚于开始时间且未过期。';
    }

    const close = () => closeModal();
    const c1 = $('bindReqCancel'); if (c1) c1.addEventListener('click', close);
    const c2 = $('bindReqCancel2'); if (c2) c2.addEventListener('click', close);
    const submit = $('bindReqSubmit');
    if (submit) {
      submit.addEventListener('click', () => {
        if (!needsMemberTime) {
          submitBindReqAction(row.id, action);
          return;
        }
        const time = readBindReqMemberTime();
        if (!time) return; // 校验失败：不发请求
        submitBindReqAction(row.id, action, time);
      });
    }
  }

  // 读取并校验未建档申请的时间输入；返回 null 表示校验失败（已在弹窗内提示）
  function readBindReqMemberTime() {
    const startEl = $('bindReqStart');
    const endEl = $('bindReqEnd');
    const errEl = $('bindReqTimeError');
    const showError = (msg) => {
      if (errEl) { errEl.textContent = msg; errEl.classList.add('show'); }
    };
    if (errEl) { errEl.textContent = ''; errEl.classList.remove('show'); }

    const startMs = startEl && startEl.value ? Date.parse(startEl.value) : NaN;
    const endMs = endEl && endEl.value ? Date.parse(endEl.value) : NaN;
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
      showError('请填写完整的会员开始时间和结束时间');
      return null;
    }

    const startTime = Math.floor(startMs / 1000);
    const endTime = Math.floor(endMs / 1000);
    if (endTime <= startTime) {
      showError('会员结束时间必须晚于开始时间');
      return null;
    }
    if (endTime <= Math.floor(Date.now() / 1000)) {
      showError('会员结束时间必须晚于当前时间');
      return null;
    }

    return { startTime: startTime, endTime: endTime };
  }

  async function submitBindReqAction(id, action, memberTime) {
    if (bindReqActionInFlight) return;
    bindReqActionInFlight = true;
    const submitBtn = $('bindReqSubmit');
    if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = '提交中…'; }

    const payload = { action: action };
    // 未建档申请：起止时间（Unix 秒）必须与 action 一起提交，缺失会被后端拒绝
    if (memberTime) {
      payload.startTime = memberTime.startTime;
      payload.endTime = memberTime.endTime;
    }

    try {
      const res = await api('PATCH', '/bind-requests/' + encodeURIComponent(id), payload);
      closeModal();
      toast(action === 'approve' ? '已确认绑定' : '已拒绝申请', 'success');
      notifyLogWarning(res);

      // 绑定成功会改变会员设备状态：让会员相关列表失效，下次进入重新拉取
      if (action === 'approve') {
        invalidateMemberLists();
        state.memberPage.loaded = false;
      }
      // 刷新申请列表（保留当前筛选与页码）
      await loadBindRequests();
      await loadRecentLogsSafely();
    } catch (err) {
      // 失败：保留列表状态，只提示错误，不自动重试
      closeModal();
      const bizMsg = err && typeof err.msg === 'string' ? err.msg : '';
      const code = err && err.code != null ? String(err.code) : '';
      // 后端以 { code: 数字, msg: 语义错误码 } 返回，优先按语义 msg 映射中文
      const text = BIND_REQ_ERROR_TEXT[bizMsg] || BIND_REQ_ERROR_TEXT[code] || bizMsg || (err && err.message) || '操作失败，请稍后重试';
      toast(text, 'error');
      // 状态冲突类错误：刷新列表以便看到最新状态
      if (bizMsg === 'request_not_pending' || bizMsg === 'request_expired' || bizMsg === 'member_already_bound' || bizMsg === 'device_taken') {
        await loadBindRequests();
      }
    } finally {
      bindReqActionInFlight = false;
      const btn = $('bindReqSubmit');
      if (btn) btn.disabled = false;
    }
  }

  // 首页「最近操作」若已加载则顺带刷新，避免确认绑定后日志仍是旧快照
  async function loadRecentLogsSafely() {
    if (state.dashboard && state.dashboard.recentLogs && state.dashboard.recentLogs.loaded) {
      state.dashboard.recentLogs.loaded = false;
      try { await loadRecentLogs(); } catch (_e) { /* 首页刷新失败不影响当前操作结果 */ }
    }
  }

  // ========== 操作日志（真实 API，支持类型筛选与分页） ==========
  async function loadLogs() {
    const p = state.logPage;
    // 每次调用都取新序号；旧请求返回时序号已过期，只负责退出
    const requestId = ++logsRequestSeq;
    const reqPage = p.page;

    p.loading = true;
    p.error = null;
    renderLogs(); // 首次显示「加载中…」

    try {
      const query = '?page=' + reqPage + '&pageSize=10'
        + (state.logFilters.type ? '&type=' + encodeURIComponent(state.logFilters.type) : '');
      const res = await api('GET', '/logs' + query);
      if (requestId !== logsRequestSeq) return; // 旧请求：丢弃响应，不写任何共享状态

      const data = res && res.data ? res.data : null;
      if (!data || !Array.isArray(data.list)) {
        throw apiError('invalid_json', 200, 200, '返回数据格式异常');
      }

      const total = Number(data.total) || 0;
      const totalPages = Number(data.totalPages) > 0 ? Number(data.totalPages) : 1;

      // 越界：只能以「返回列表为空 + 请求页码 > totalPages」判定；data.page 只是请求页码回显
      if (data.list.length === 0 && reqPage > totalPages && reqPage > 1) {
        if (requestId !== logsRequestSeq) return; // 回落请求发出前再确认仍是最新请求
        p.page = totalPages;
        return loadLogs();
      }

      p.list = data.list;
      p.total = total;
      p.totalPages = totalPages;
      p.page = Number(data.page) > 0 ? Number(data.page) : reqPage;
      p.pageSize = Number(data.pageSize) > 0 ? Number(data.pageSize) : 10;
      p.loaded = true;
      p.loading = false;
      p.error = null;
      renderLogs();
    } catch (err) {
      if (requestId !== logsRequestSeq) return; // 旧请求失败：不覆盖新请求的 loading 与错误状态
      p.loading = false;
      p.loaded = false;
      p.list = []; // 失败时清空，绝不回退到模拟 logs 数组
      p.total = 0;
      p.totalPages = 1;
      p.error = (err && (err.msg || err.message)) ? String(err.msg || err.message) : '未知错误';
      renderLogs();
    }
  }

  function renderLogs() {
    const p = state.logPage;
    const tbody = $('logsTable');

    // 失败：只显示错误与重试入口，不回退模拟数据
    if (p.error) {
      tbody.innerHTML = `<tr><td colspan="6" style="text-align:center;color:var(--danger);padding:40px 0;">加载失败：${escapeHtml(p.error)}<br><button class="page-btn" id="logReloadBtn" style="margin-top:12px;">重新加载</button></td></tr>`;
      const reloadBtn = $('logReloadBtn');
      if (reloadBtn) reloadBtn.addEventListener('click', () => loadLogs());
      renderLogPagination();
      return;
    }

    // 首次加载：整表显示加载中
    if (p.loading && !p.loaded) {
      tbody.innerHTML = `<tr><td colspan="6" style="text-align:center;color:var(--text-muted);padding:40px 0;">加载中…</td></tr>`;
      renderLogPagination();
      return;
    }

    // 空数据
    if (!p.list.length) {
      tbody.innerHTML = `<tr><td colspan="6" style="text-align:center;color:var(--text-muted);padding:40px 0;">暂无日志</td></tr>`;
      renderLogPagination();
      return;
    }

    // 正常数据：time 为 Unix 秒；action 映射中文；result 只展示 success/fail，detail 不当作操作结果
    tbody.innerHTML = p.list.map(l => `<tr>
      <td>${fmtDate(l.time)}</td>
      <td>${escapeHtml(l.admin)}</td>
      <td><span class="badge active" style="min-width:70px;text-align:center;">${escapeHtml(LOG_ACTION_LABELS[l.action] || l.action)}</span></td>
      <td>${escapeHtml(l.target)}</td>
      <td>${l.detail ? escapeHtml(l.detail) : '—'}</td>
      <td>${escapeHtml(LOG_RESULT_LABELS[l.result] || l.result)}</td>
    </tr>`).join('');
    renderLogPagination();
  }

  // 日志分页信息与按钮（独立于会员页的 pageInfo / pageButtons）
  function renderLogPagination() {
    const p = state.logPage;
    const info = $('logsPageInfo');
    const box = $('logsPageButtons');
    if (!info || !box) return;

    if (p.error) {
      info.textContent = '加载失败';
      renderLogPageButtons(1);
      return;
    }
    if (p.loading && !p.loaded) {
      info.textContent = '加载中…';
      box.innerHTML = '';
      return;
    }
    const totalPages = p.totalPages > 0 ? p.totalPages : 1;
    info.textContent = '共 ' + p.total + ' 条，第 ' + p.page + ' / ' + totalPages + ' 页';
    renderLogPageButtons(totalPages);
  }

  function renderLogPageButtons(totalPages) {
    const p = state.logPage;
    const box = $('logsPageButtons');
    if (!box) return;

    let html = `<button class="page-btn" data-page="${p.page - 1}" ${p.page <= 1 ? 'disabled' : ''}>上一页</button>`;
    for (let i = 1; i <= totalPages; i++) {
      if (totalPages > 7 && Math.abs(i - p.page) > 2 && i !== 1 && i !== totalPages) {
        if (i === 2 || i === totalPages - 1) html += `<span class="page-btn" style="border:none;">…</span>`;
        continue;
      }
      html += `<button class="page-btn ${i === p.page ? 'active' : ''}" data-page="${i}">${i}</button>`;
    }
    html += `<button class="page-btn" data-page="${p.page + 1}" ${p.page >= totalPages ? 'disabled' : ''}>下一页</button>`;
    box.innerHTML = html;
    box.querySelectorAll('.page-btn[data-page]').forEach(btn => {
      btn.addEventListener('click', () => {
        const target = parseInt(btn.dataset.page, 10);
        if (target >= 1 && target <= totalPages) {
          state.logPage.page = target;
          loadLogs();
        }
      });
    });
  }

  // ========== 新增会员 ==========
  // 真实新增错误码 → 中文提示（契约见 functions/api/admin/members.js）
  const ADD_MEMBER_ERROR_TEXT = {
    invalid_phone: '请输入正确的 11 位手机号',
    phone_exists: '该手机号已被其他会员使用',
    device_id_required: '请输入设备 ID',
    device_id_too_long: '设备 ID 不能超过 128 字符',
    device_id_exists: '该设备 ID 已被其他会员使用',
    invalid_days: '会员天数需为 1–3650 的整数',
    member_readback_failed: '新增成功但读取失败，请刷新列表确认',
    member_create_failed: '新增会员失败，请稍后重试',
    auth_unavailable: '认证服务暂不可用',
    unauthorized: '未通过身份验证'
  };
  // 错误码与表单字段的对应关系
  const ADD_MEMBER_FIELD = {
    invalid_phone: 'phone',
    phone_exists: 'phone',
    device_id_required: 'device',
    device_id_too_long: 'device',
    device_id_exists: 'device',
    invalid_days: 'days'
  };
  // 防止重复提交：请求进行中忽略再次点击
  let addInFlight = false;

  function showAddFieldError(field, text) {
    const map = {
      phone: { input: 'fPhone', err: 'ePhone' },
      device: { input: 'fDevice', err: 'eDevice' },
      days: { input: 'fDays', err: 'eDays' }
    };
    const ids = map[field];
    if (!ids) return;
    const errEl = $(ids.err);
    if (!errEl) return;
    errEl.textContent = text;
    errEl.classList.add('show');
    const input = $(ids.input);
    if (input) input.classList.add('error');
  }

  async function submitRealAddMember(payload, btn) {
    if (addInFlight) return;
    addInFlight = true;
    if (btn) { btn.disabled = true; btn.textContent = '提交中…'; }
    try {
      const res = await api('POST', '/members', payload);
      invalidateLogs(); // 新增成功：服务端已写日志，标记两份日志缓存过期
      invalidateMemberLists(); // 新增会改变「即将到期」「已停用」结果集
      closeModal();
      toast('会员新增成功');
      // 业务已成功：日志写入失败只追加提醒，绝不改判为失败、也不重试
      notifyLogWarning(res);
      await loadMembers();
    } catch (err) {
      const code = err && err.msg ? String(err.msg) : '';
      const text = ADD_MEMBER_ERROR_TEXT[code] || (err && err.msg) || '新增会员失败，请稍后重试';
      // 失败时弹窗保留，能定位到字段的错误同时写入对应表单提示
      showAddFieldError(ADD_MEMBER_FIELD[code], text);
      toast(text, 'error');
    } finally {
      addInFlight = false;
      if (btn && document.body.contains(btn)) {
        btn.disabled = false;
        btn.textContent = '确认新增';
      }
    }
  }

  function openAddMember() {
    openModal(`
      <div class="modal-header">
        <div class="modal-title">新增会员</div>
        <button class="modal-close" onclick="__admin.closeModal()">×</button>
      </div>
      <div class="modal-body">
        <div class="form-group">
          <label class="form-label">手机号 <span class="req">*</span></label>
          <input class="form-input" id="fPhone" placeholder="11 位手机号" maxlength="11" />
          <div class="form-error" id="ePhone"></div>
        </div>
        <div class="form-group">
          <label class="form-label">设备 ID</label>
          <input class="form-input" id="fDevice" placeholder="设备唯一标识（可留空）" maxlength="128" />
          <div class="form-hint">可选：留空表示暂不绑定设备，之后可在列表中「绑定设备」；最长 128 字符，不能与现有会员重复</div>
          <div class="form-error" id="eDevice"></div>
        </div>
        <div class="form-group">
          <label class="form-label">会员天数 <span class="req">*</span></label>
          <input class="form-input" id="fDays" type="number" min="1" placeholder="例如 30" />
          <div class="form-error" id="eDays"></div>
        </div>
        <div class="form-group">
          <label class="form-label">备注</label>
          <input class="form-input" id="fRemark" placeholder="可选" />
        </div>
      </div>
      <div class="modal-footer">
        <button class="btn btn-ghost" onclick="__admin.closeModal()">取消</button>
        <button class="btn btn-primary" id="btnConfirmAdd">确认新增</button>
      </div>
    `);
    $('btnConfirmAdd').addEventListener('click', confirmAdd);
  }

  async function confirmAdd() {
    const phone = $('fPhone').value.trim();
    const device = $('fDevice').value.trim();
    const days = Number($('fDays').value.trim());
    let ok = true;

    $('ePhone').classList.remove('show');
    $('eDevice').classList.remove('show');
    $('eDays').classList.remove('show');
    $('fPhone').classList.remove('error');
    $('fDevice').classList.remove('error');
    $('fDays').classList.remove('error');

    if (!PHONE_RE.test(phone)) {
      $('ePhone').textContent = '请输入正确的 11 位手机号';
      $('ePhone').classList.add('show');
      $('fPhone').classList.add('error');
      ok = false;
    }
    // 设备 ID 选填：为空表示先创建未绑定会员，不做必填校验，只校验长度上限
    if (device && device.length > 128) {
      $('eDevice').textContent = '设备 ID 不能超过 128 字符';
      $('eDevice').classList.add('show');
      $('fDevice').classList.add('error');
      ok = false;
    }
    if (!Number.isSafeInteger(days) || days < 1 || days > 3650) {
      $('eDays').textContent = '会员天数需为 1–3650 的整数';
      $('eDays').classList.add('show');
      $('fDays').classList.add('error');
      ok = false;
    }
    if (!ok) return;

    // 真实新增：调用 POST API，不写本地模拟数组，也不在前端补写日志（服务端已记录）
    // 设备 ID 留空时必须**省略 deviceId 字段**，绝不发送空字符串
    const payload = { phone: phone, days: days };
    if (device) payload.deviceId = device;
    await submitRealAddMember(payload, $('btnConfirmAdd'));
  }

  // ========== 查看详情 ==========
  // 真实会员 DTO 查找：主列表、「即将到期」、「已停用」列表均为后端真实 DTO，共用同一查找入口
  function findRealMember(id) {
    return state.memberPage.list.find(x => x.id === id) ||
      state.expiringPage.list.find(x => x.id === id) ||
      state.disabledPage.list.find(x => x.id === id) || null;
  }

  function viewDetail(id, source) {
    // 真实会员只从服务端列表 DTO 取数；模拟会员只从本地 members 取数，两者互不回退
    const isReal = source === 'real';
    const m = isReal
      ? findRealMember(id)
      : members.find(x => x.id === id);
    if (!m) {
      toast(isReal ? '该会员不在当前列表中，请刷新后重试' : '会员不存在', 'error');
      return;
    }
    const s = memberStatusOf(m);
    const bound = isBound(m);
    const deviceText = bound ? String(m.device_id) : '未绑定（尚未绑定设备）';
    openModal(`
      <div class="modal-header">
        <div class="modal-title">会员详情</div>
        <button class="modal-close" onclick="__admin.closeModal()">×</button>
      </div>
      <div class="modal-body">
        <div class="detail-list">
          <div class="k">内部 ID</div><div class="v">${m.id}</div>
          <div class="k">手机号</div><div class="v">${escapeHtml(m.phone)}</div>
          <div class="k">设备 ID</div><div class="v">${escapeHtml(deviceText)}</div>
          <div class="k">绑定状态</div><div class="v"><span class="badge ${boundBadgeClass(m)}">${boundLabel(m)}</span></div>
          <div class="k">会员状态</div><div class="v"><span class="badge ${s === 'not_started' ? 'active' : s}">${statusLabel(s)}</span></div>
          <div class="k">开始时间</div><div class="v">${fmtDate(m.start_time)}</div>
          <div class="k">到期时间</div><div class="v">${fmtDate(m.end_time)}</div>
          <div class="k">剩余天数</div><div class="v">${daysLeft(m) >= 0 ? daysLeft(m) + ' 天' : '已过期'}</div>
          <div class="k">最近访问</div><div class="v">${fmtDate(m.last_seen)}</div>
          <div class="k">创建时间</div><div class="v">${fmtDate(m.created_at)}</div>
          <div class="k">备注</div><div class="v">${escapeHtml(m.remark || '—')}</div>
        </div>
      </div>
      <div class="modal-footer">
        <button class="btn btn-ghost" onclick="__admin.closeModal()">关闭</button>
      </div>
    `);
  }

  // ========== 续费 ==========
  // 真实会员续费错误码 → 中文提示（契约见 functions/api/admin/members/[id].js）
  const RENEW_ERROR_TEXT = {
    invalid_days: '续费天数不合法（需为 1～3650 的整数）',
    invalid_action: '不支持的续费请求',
    member_not_found: '会员不存在或已被删除',
    member_state_changed: '会员状态已被其他操作改变，请刷新后重试',
    member_fetch_failed: '读取会员信息失败，请稍后重试',
    member_update_failed: '续费失败，请稍后重试',
    auth_unavailable: '认证服务暂不可用',
    forbidden: '无权限访问',
    unauthorized: '未通过身份验证'
  };
  // 防止重复提交：请求进行中忽略再次点击
  let renewInFlight = false;

  async function submitRealRenew(id, days, btn) {
    if (renewInFlight) return;
    renewInFlight = true;
    if (btn) { btn.disabled = true; btn.textContent = '提交中…'; }
    try {
      const res = await api('PATCH', '/members/' + id, { action: 'renew', days: days });
      invalidateLogs(); // 续费成功：服务端已写日志，标记两份日志缓存过期
      invalidateMemberLists(); // 会员到期时间已变化，两份派生列表需重新拉取
      closeModal();
      toast('续费成功，增加 ' + days + ' 天');
      notifyLogWarning(res); // 业务已成功，日志失败只追加提醒
      // 成功后刷新真实列表，保留当前页码与筛选条件
      await loadMembers();
      // 从「即将到期」页发起时同步刷新该页
      if (state.view === 'expiring') loadExpiringMembers();
    } catch (err) {
      const code = err && err.msg ? String(err.msg) : '';
      toast(RENEW_ERROR_TEXT[code] || (err && err.msg) || '续费失败，请稍后重试', 'error');
    } finally {
      renewInFlight = false;
      if (btn && document.body.contains(btn)) {
        btn.disabled = false;
        btn.textContent = '确认续费';
      }
    }
  }

  function renewMember(id, source) {
    // 真实会员只从服务端列表 DTO 取数；模拟会员只从本地 members 取数，两者互不回退
    const isReal = source === 'real';
    const m = isReal
      ? findRealMember(id)
      : members.find(x => x.id === id);
    if (!m) {
      toast(isReal ? '该会员不在当前列表中，请刷新后重试' : '会员不存在', 'error');
      return;
    }
    const defaultDays = $('defaultDays') ? $('defaultDays').value : '30';
    openModal(`
      <div class="modal-header">
        <div class="modal-title">续费会员</div>
        <button class="modal-close" onclick="__admin.closeModal()">×</button>
      </div>
      <div class="modal-body">
        <div class="confirm-text">会员：<strong>${escapeHtml(m.phone)}</strong>（ID: ${m.id}）</div>
        <div class="confirm-text" style="margin-bottom:16px;">当前到期：<strong>${fmtDate(m.end_time)}</strong></div>
        <div class="form-label">选择续费天数</div>
        <div class="days-grid" id="daysGrid">
          <div class="day-chip" data-days="30">30 天<span class="d">月卡</span></div>
          <div class="day-chip" data-days="90">90 天<span class="d">季卡</span></div>
          <div class="day-chip" data-days="180">180 天<span class="d">半年卡</span></div>
          <div class="day-chip" data-days="365">365 天<span class="d">年卡</span></div>
          <div class="day-chip" data-days="custom">自定义<span class="d">输入天数</span></div>
        </div>
        <div class="form-group" id="customDaysGroup" style="display:none;">
          <input class="form-input" id="fCustomDays" type="number" min="1" placeholder="请输入自定义天数" />
        </div>
      </div>
      <div class="modal-footer">
        <button class="btn btn-ghost" onclick="__admin.closeModal()">取消</button>
        <button class="btn btn-primary" id="btnConfirmRenew">确认续费</button>
      </div>
    `);
    let selectedDays = parseInt(defaultDays, 10) || 30;
    const grid = $('daysGrid');
    grid.querySelectorAll('.day-chip').forEach(c => {
      const d = c.dataset.days;
      if (d === String(selectedDays)) c.classList.add('selected');
      c.addEventListener('click', () => {
        grid.querySelectorAll('.day-chip').forEach(x => x.classList.remove('selected'));
        c.classList.add('selected');
        if (d === 'custom') {
          $('customDaysGroup').style.display = 'block';
        } else {
          $('customDaysGroup').style.display = 'none';
          selectedDays = parseInt(d, 10);
        }
      });
    });
    $('btnConfirmRenew').addEventListener('click', async () => {
      const customChip = grid.querySelector('.day-chip.selected');
      if (customChip && customChip.dataset.days === 'custom') {
        const v = parseInt($('fCustomDays').value, 10);
        if (!v || v <= 0) { toast('请输入有效的自定义天数', 'error'); return; }
        selectedDays = v;
      }
      if (isReal) {
        // 真实会员：只调用 PATCH API，失败时不会修改任何本地数据
        await submitRealRenew(id, selectedDays, $('btnConfirmRenew'));
        return;
      }
      const base = Math.max(m.end_time, nowSec());
      m.end_time = base + selectedDays * DAY;
      if (m.vip === 0) { m.vip = 1; m.start_time = nowSec(); }
      m.updated_at = nowSec();
      addLog('续费', m.phone, '成功 +' + selectedDays + '天');
      closeModal();
      toast('续费成功，增加 ' + selectedDays + ' 天');
      render();
    });
  }

  // ========== 修改手机号 ==========
  // 真实会员改手机号错误码 → 中文提示（契约见 functions/api/admin/members/[id].js）
  const EDIT_PHONE_ERROR_TEXT = {
    invalid_phone: '请输入正确的 11 位手机号',
    phone_exists: '该手机号已被其他会员使用',
    member_not_found: '会员不存在或已被删除',
    member_state_changed: '会员状态已被其他操作改变，请刷新后重试',
    member_fetch_failed: '读取会员信息失败，请稍后重试',
    member_update_failed: '手机号修改失败，请稍后重试',
    auth_unavailable: '认证服务暂不可用',
    forbidden: '无权限访问',
    unauthorized: '未通过身份验证'
  };
  // 防止重复提交：请求进行中忽略再次点击
  let editPhoneInFlight = false;

  async function submitRealEditPhone(id, phone, btn) {
    if (editPhoneInFlight) return;
    editPhoneInFlight = true;
    if (btn) { btn.disabled = true; btn.textContent = '提交中…'; }
    try {
      const res = await api('PATCH', '/members/' + id, { action: 'editPhone', phone: phone });
      invalidateLogs(); // 修改手机号成功：服务端已写日志，标记两份日志缓存过期
      closeModal();
      toast('手机号修改成功');
      notifyLogWarning(res); // 业务已成功，日志失败只追加提醒
      await loadMembers();
    } catch (err) {
      const code = err && err.msg ? String(err.msg) : '';
      const text = EDIT_PHONE_ERROR_TEXT[code] || (err && err.msg) || '手机号修改失败，请稍后重试';
      // 失败时弹窗保留，错误以现有表单提示样式展示
      const errEl = $('eNewPhone');
      if (errEl) {
        errEl.textContent = text;
        errEl.classList.add('show');
        const input = $('fNewPhone');
        if (input) input.classList.add('error');
      }
      toast(text, 'error');
    } finally {
      editPhoneInFlight = false;
      if (btn && document.body.contains(btn)) {
        btn.disabled = false;
        btn.textContent = '确认修改';
      }
    }
  }

  function editPhone(id, source) {
    // 真实会员只从服务端列表 DTO 取数；模拟会员只从本地 members 取数，两者互不回退
    const isReal = source === 'real';
    const m = isReal
      ? state.memberPage.list.find(x => x.id === id)
      : members.find(x => x.id === id);
    if (!m) {
      toast(isReal ? '该会员不在当前列表中，请刷新后重试' : '会员不存在', 'error');
      return;
    }
    openModal(`
      <div class="modal-header">
        <div class="modal-title">修改手机号</div>
        <button class="modal-close" onclick="__admin.closeModal()">×</button>
      </div>
      <div class="modal-body">
        <div class="confirm-text" style="margin-bottom:14px;">当前手机号：<strong>${escapeHtml(m.phone)}</strong></div>
        <div class="form-group">
          <label class="form-label">新手机号 <span class="req">*</span></label>
          <input class="form-input" id="fNewPhone" maxlength="11" value="${escapeHtml(m.phone)}" />
          <div class="form-error" id="eNewPhone"></div>
        </div>
      </div>
      <div class="modal-footer">
        <button class="btn btn-ghost" onclick="__admin.closeModal()">取消</button>
        <button class="btn btn-primary" id="btnConfirmPhone">确认修改</button>
      </div>
    `);
    $('btnConfirmPhone').addEventListener('click', async () => {
      const np = $('fNewPhone').value.trim();
      $('eNewPhone').classList.remove('show');
      $('fNewPhone').classList.remove('error');
      if (!PHONE_RE.test(np)) {
        $('eNewPhone').textContent = '请输入正确的 11 位手机号';
        $('eNewPhone').classList.add('show');
        $('fNewPhone').classList.add('error');
        return;
      }
      if (isReal) {
        // 真实会员：唯一性由后端排除自身后校验，不查本地模拟数组
        await submitRealEditPhone(id, np, $('btnConfirmPhone'));
        return;
      }
      if (members.some(x => x.phone === np && x.id !== id)) {
        $('eNewPhone').textContent = '该手机号已被其他会员使用';
        $('eNewPhone').classList.add('show');
        $('fNewPhone').classList.add('error');
        return;
      }
      const old = m.phone;
      m.phone = np;
      m.updated_at = nowSec();
      addLog('修改手机号', old + ' → ' + np, '成功');
      closeModal();
      toast('手机号修改成功');
      render();
    });
  }

  // ========== 修改设备 ID ==========
  // 真实会员改设备 ID 错误码 → 中文提示（契约见 functions/api/admin/members/[id].js）
  const EDIT_DEVICE_ERROR_TEXT = {
    device_id_required: '请输入设备 ID',
    device_id_too_long: '设备 ID 不能超过 128 字符',
    device_id_exists: '该设备 ID 已被其他会员使用',
    member_not_found: '会员不存在或已被删除',
    member_state_changed: '会员状态已被其他操作改变，请刷新后重试',
    member_fetch_failed: '读取会员信息失败，请稍后重试',
    member_readback_failed: '设备信息已提交但读取失败，请刷新列表确认',
    member_update_failed: '设备绑定或更换失败，请稍后重试',
    auth_unavailable: '认证服务暂不可用',
    forbidden: '无权限访问',
    unauthorized: '未通过身份验证'
  };
  // 防止重复提交：请求进行中忽略再次点击
  let editDeviceInFlight = false;

  // 后端同一个 editDevice action 承担「首次绑定」与「更换设备」两种语义；
  // isBind 只用于文案（调用前的绑定状态），不改变请求参数
  async function submitRealEditDevice(id, deviceId, btn, isBind) {
    if (editDeviceInFlight) return;
    editDeviceInFlight = true;
    if (btn) { btn.disabled = true; btn.textContent = '提交中…'; }
    try {
      const res = await api('PATCH', '/members/' + id, { action: 'editDevice', deviceId: deviceId });
      invalidateLogs(); // 绑定/换绑成功：服务端已写日志，标记两份日志缓存过期
      closeModal();
      toast(isBind ? '设备绑定成功' : '设备更换成功');
      notifyLogWarning(res); // 业务已成功，日志失败只追加提醒
      await loadMembers();
    } catch (err) {
      const code = err && err.msg ? String(err.msg) : '';
      const text = EDIT_DEVICE_ERROR_TEXT[code] || (err && err.msg) || '设备绑定或更换失败，请稍后重试';
      // 失败时弹窗保留，错误以现有表单提示样式展示
      const errEl = $('eNewDevice');
      if (errEl) {
        errEl.textContent = text;
        errEl.classList.add('show');
        const input = $('fNewDevice');
        if (input) input.classList.add('error');
      }
      toast(text, 'error');
    } finally {
      editDeviceInFlight = false;
      if (btn && document.body.contains(btn)) {
        btn.disabled = false;
        btn.textContent = isBind ? '确认绑定' : '确认更换';
      }
    }
  }

  function editDevice(id, source) {
    // 真实会员只从服务端列表 DTO 取数；模拟会员只从本地 members 取数，两者互不回退
    const isReal = source === 'real';
    const m = isReal
      ? state.memberPage.list.find(x => x.id === id)
      : members.find(x => x.id === id);
    if (!m) {
      toast(isReal ? '该会员不在当前列表中，请刷新后重试' : '会员不存在', 'error');
      return;
    }
    const bound = isBound(m);
    const title = bound ? '更换设备' : '绑定设备';
    const confirmText = bound ? '确认更换' : '确认绑定';
    const currentText = bound
      ? `当前设备 ID：<strong>${escapeHtml(maskDevice(m.device_id))}</strong>`
      : '当前未绑定设备：绑定后该设备即可通过会员校验，会员档案与有效期不变。';
    openModal(`
      <div class="modal-header">
        <div class="modal-title">${title}</div>
        <button class="modal-close" onclick="__admin.closeModal()">×</button>
      </div>
      <div class="modal-body">
        <div class="confirm-text" style="margin-bottom:14px;">${currentText}</div>
        <div class="form-group">
          <label class="form-label">${bound ? '新设备 ID' : '设备 ID'} <span class="req">*</span></label>
          <input class="form-input" id="fNewDevice" maxlength="128" value="${bound ? escapeHtml(m.device_id) : ''}" placeholder="请输入用户设备识别码" />
          <div class="form-hint">最长 128 字符，不能与其他会员重复</div>
          <div class="form-error" id="eNewDevice"></div>
        </div>
      </div>
      <div class="modal-footer">
        <button class="btn btn-ghost" onclick="__admin.closeModal()">取消</button>
        <button class="btn btn-primary" id="btnConfirmDevice">${confirmText}</button>
      </div>
    `);
    $('btnConfirmDevice').addEventListener('click', async () => {
      const nd = $('fNewDevice').value.trim();
      $('eNewDevice').classList.remove('show');
      $('fNewDevice').classList.remove('error');
      if (!nd) {
        $('eNewDevice').textContent = '请输入设备 ID';
        $('eNewDevice').classList.add('show');
        $('fNewDevice').classList.add('error');
        return;
      }
      if (nd.length > 128) {
        $('eNewDevice').textContent = '设备 ID 不能超过 128 字符';
        $('eNewDevice').classList.add('show');
        $('fNewDevice').classList.add('error');
        return;
      }
      if (isReal) {
        // 真实会员：唯一性由后端排除自身后校验，不查本地模拟数组
        await submitRealEditDevice(id, nd, $('btnConfirmDevice'), !bound);
        return;
      }
      if (members.some(x => x.device_id.toLowerCase() === nd.toLowerCase() && x.id !== id)) {
        $('eNewDevice').textContent = '该设备 ID 已被其他会员使用';
        $('eNewDevice').classList.add('show');
        $('fNewDevice').classList.add('error');
        return;
      }
      m.device_id = nd;
      m.updated_at = nowSec();
      addLog(bound ? '修改设备ID' : '绑定设备', m.phone, '成功');
      closeModal();
      toast(bound ? '设备更换成功' : '设备绑定成功');
      render();
    });
  }

  // ========== 解绑设备（仅已绑定会员） ==========
  // 后端契约：PATCH /members/:id { action: "unbindDevice" }，只清空 device_id，会员档案与有效期保留
  const UNBIND_ERROR_TEXT = {
    device_not_bound: '该会员当前未绑定设备',
    member_not_found: '会员不存在或已被删除',
    member_state_changed: '会员状态已被其他操作改变，请刷新后重试',
    member_fetch_failed: '读取会员信息失败，请稍后重试',
    member_readback_failed: '解绑已提交但读取失败，请刷新列表确认',
    member_update_failed: '解绑失败，请稍后重试',
    auth_unavailable: '认证服务暂不可用',
    forbidden: '无权限访问',
    unauthorized: '未通过身份验证'
  };
  // 防止重复提交：请求进行中忽略再次点击
  let unbindInFlight = false;

  async function submitRealUnbind(id, btn) {
    if (unbindInFlight) return;
    unbindInFlight = true;
    if (btn) { btn.disabled = true; btn.textContent = '提交中…'; }
    try {
      const res = await api('PATCH', '/members/' + id, { action: 'unbindDevice' });
      invalidateLogs(); // 解绑成功：服务端已写日志，标记两份日志缓存过期
      invalidateMemberLists(); // 解绑后该会员不再出现在「已停用」（已绑定口径）等派生列表
      closeModal();
      toast('设备已解绑，会员档案与有效期保留');
      notifyLogWarning(res); // 业务已成功，日志失败只追加提醒
      await loadMembers();
    } catch (err) {
      const code = err && err.msg ? String(err.msg) : '';
      toast(UNBIND_ERROR_TEXT[code] || (err && err.msg) || '解绑失败，请稍后重试', 'error');
    } finally {
      unbindInFlight = false;
      if (btn && document.body.contains(btn)) {
        btn.disabled = false;
        btn.textContent = '确认解绑';
      }
    }
  }

  function unbindDevice(id, source) {
    // 真实会员只从服务端列表 DTO 取数；模拟会员只从本地 members 取数，两者互不回退
    const isReal = source === 'real';
    const m = isReal
      ? state.memberPage.list.find(x => x.id === id)
      : members.find(x => x.id === id);
    if (!m) {
      toast(isReal ? '该会员不在当前列表中，请刷新后重试' : '会员不存在', 'error');
      return;
    }
    // 未绑定会员不允许发起解绑（前端直接拦截，不产生任何请求）
    if (!isBound(m)) {
      toast('该会员当前未绑定设备', 'error');
      return;
    }
    openModal(`
      <div class="modal-header">
        <div class="modal-title">解绑设备</div>
        <button class="modal-close" onclick="__admin.closeModal()">×</button>
      </div>
      <div class="modal-body">
        <div class="confirm-text">确定要解绑会员 <strong>${escapeHtml(m.phone)}</strong>（ID: ${m.id}）的设备吗？</div>
        <div class="confirm-text">当前设备：<strong>${escapeHtml(maskDevice(m.device_id))}</strong>。解绑后该设备立即失去会员授权，会员档案、手机号与有效期全部保留，可随时重新绑定。</div>
      </div>
      <div class="modal-footer">
        <button class="btn btn-ghost" onclick="__admin.closeModal()">取消</button>
        <button class="btn btn-danger" id="btnConfirmUnbind">确认解绑</button>
      </div>
    `);
    $('btnConfirmUnbind').addEventListener('click', async () => {
      if (isReal) {
        // 真实会员：只调用 PATCH API，失败时不会修改任何本地数据
        await submitRealUnbind(id, $('btnConfirmUnbind'));
        return;
      }
      m.device_id = null;
      m.updated_at = nowSec();
      addLog('解绑设备', m.phone, '成功');
      closeModal();
      toast('设备已解绑，会员档案与有效期保留');
      render();
    });
  }

  // ========== 停用 / 恢复 ==========
  // 真实会员停用错误码 → 中文提示（契约见 functions/api/admin/members/[id].js）
  const DISABLE_ERROR_TEXT = {
    member_not_found: '会员不存在或已被删除',
    invalid_action: '不支持的停用请求',
    member_state_changed: '会员状态已被其他操作改变，请刷新后重试',
    member_fetch_failed: '读取会员信息失败，请稍后重试',
    member_update_failed: '停用失败，请稍后重试',
    auth_unavailable: '认证服务暂不可用',
    forbidden: '无权限访问',
    unauthorized: '未通过身份验证'
  };
  // 防止重复提交：请求进行中忽略再次点击
  let disableInFlight = false;

  async function submitRealDisable(id, btn) {
    if (disableInFlight) return;
    disableInFlight = true;
    if (btn) { btn.disabled = true; btn.textContent = '提交中…'; }
    try {
      const res = await api('PATCH', '/members/' + id, { action: 'disable' });
      invalidateLogs(); // 停用成功：服务端已写日志，标记两份日志缓存过期
      invalidateMemberLists(); // 停用会改变「已停用」结果集，需重新拉取
      // 成功后才关闭弹窗、提示并刷新真实列表（保留当前页码与筛选条件）
      closeModal();
      toast('会员已停用', 'warning');
      notifyLogWarning(res); // 业务已成功，日志失败只追加提醒
      await loadMembers();
    } catch (err) {
      const code = err && err.msg ? String(err.msg) : '';
      toast(DISABLE_ERROR_TEXT[code] || (err && err.msg) || '停用失败，请稍后重试', 'error');
    } finally {
      disableInFlight = false;
      if (btn && document.body.contains(btn)) {
        btn.disabled = false;
        btn.textContent = '确认停用';
      }
    }
  }

  function disableMember(id, source) {
    // 真实会员只从服务端列表 DTO 取数；模拟会员只从本地 members 取数，两者互不回退
    const isReal = source === 'real';
    const m = isReal
      ? state.memberPage.list.find(x => x.id === id)
      : members.find(x => x.id === id);
    if (!m) {
      toast(isReal ? '该会员不在当前列表中，请刷新后重试' : '会员不存在', 'error');
      return;
    }
    openModal(`
      <div class="modal-header">
        <div class="modal-title">停用会员</div>
        <button class="modal-close" onclick="__admin.closeModal()">×</button>
      </div>
      <div class="modal-body">
        <div class="confirm-text">确定要停用会员 <strong>${escapeHtml(m.phone)}</strong>（ID: ${m.id}）吗？</div>
        <div class="confirm-text">停用后该会员将无法访问会员内容，可随时恢复。</div>
      </div>
      <div class="modal-footer">
        <button class="btn btn-ghost" onclick="__admin.closeModal()">取消</button>
        <button class="btn btn-danger" id="btnConfirmDisable">确认停用</button>
      </div>
    `);
    $('btnConfirmDisable').addEventListener('click', async () => {
      if (isReal) {
        // 真实会员：只调用 PATCH API，失败时不会修改任何本地数据
        await submitRealDisable(id, $('btnConfirmDisable'));
        return;
      }
      m.vip = 0;
      m.updated_at = nowSec();
      addLog('停用会员', m.phone, '成功');
      closeModal();
      toast('会员已停用', 'warning');
      render();
    });
  }

  // 真实会员恢复错误码 → 中文提示（契约见 functions/api/admin/members/[id].js）
  const RESTORE_ERROR_TEXT = {
    days_required: '该会员已过期，请填写恢复天数后重试',
    invalid_days: '恢复天数不合法（需为 1～3650 的整数）',
    invalid_state: '该会员未过期，恢复时不能指定天数',
    member_not_found: '会员不存在或已被删除',
    member_state_changed: '会员状态已被其他操作改变，请刷新后重试',
    member_fetch_failed: '读取会员信息失败，请稍后重试',
    member_update_failed: '恢复失败，请稍后重试',
    auth_unavailable: '认证服务暂不可用',
    forbidden: '无权限访问',
    unauthorized: '未通过身份验证'
  };
  // 防止重复提交：请求进行中忽略再次点击
  let restoreInFlight = false;

  async function submitRealRestore(id, days, btn) {
    if (restoreInFlight) return;
    restoreInFlight = true;
    if (btn) { btn.disabled = true; btn.textContent = '提交中…'; }
    try {
      // 未过期不传 days；已过期必须传合法整数天数（不做任何默认值兜底）
      const body = days == null ? { action: 'restore' } : { action: 'restore', days: days };
      const res = await api('PATCH', '/members/' + id, body);
      invalidateLogs(); // 恢复成功：服务端已写日志，标记两份日志缓存过期
      invalidateMemberLists(); // 恢复会改变「已停用」结果集，需重新拉取
      closeModal();
      toast('会员已恢复');
      notifyLogWarning(res); // 业务已成功，日志失败只追加提醒
      await loadMembers();
      // 从「已停用」页发起时同步刷新该页（恢复后该会员应从列表消失）
      if (state.view === 'disabled') await loadDisabledMembers();
    } catch (err) {
      const code = err && err.msg ? String(err.msg) : '';
      toast(RESTORE_ERROR_TEXT[code] || (err && err.msg) || '恢复失败，请稍后重试', 'error');
    } finally {
      restoreInFlight = false;
      if (btn && document.body.contains(btn)) {
        btn.disabled = false;
        btn.textContent = '确认恢复';
      }
    }
  }

  function restoreMember(id, source) {
    if (source === 'real') {
      // 真实会员只从服务端列表 DTO 取数（主列表 / 即将到期 / 已停用）
      const dto = findRealMember(id);
      if (!dto) {
        toast('该会员不在当前列表中，请刷新后重试', 'error');
        return;
      }
      // 是否已过期以服务端时间判断，避免管理员本机时间偏差导致天数分支选错
      const expired = !(dto.end_time > serverTimeOf());
      openModal(`
        <div class="modal-header">
          <div class="modal-title">恢复会员</div>
          <button class="modal-close" onclick="__admin.closeModal()">×</button>
        </div>
        <div class="modal-body">
          <div class="confirm-text">确定要恢复会员 <strong>${escapeHtml(dto.phone)}</strong>（ID: ${dto.id}）吗？</div>
          ${expired
            ? `<div class="confirm-text">该会员已过期，请填写恢复天数（1～3650 天），恢复后从当前时间重新计算有效期。</div>
               <input class="input" id="restoreDays" type="number" min="1" max="3650" placeholder="请输入恢复天数（1-3650）" />`
            : `<div class="confirm-text">该会员尚未过期，恢复后保留原到期时间（${fmtDate(dto.end_time)}）。</div>`}
        </div>
        <div class="modal-footer">
          <button class="btn btn-ghost" onclick="__admin.closeModal()">取消</button>
          <button class="btn btn-primary" id="btnConfirmRestore">确认恢复</button>
        </div>
      `);
      $('btnConfirmRestore').addEventListener('click', async () => {
        let days = null;
        if (expired) {
          const raw = $('restoreDays') ? String($('restoreDays').value).trim() : '';
          if (!/^[0-9]+$/.test(raw)) {
            toast('请输入 1～3650 的整数天数', 'error');
            return;
          }
          days = parseInt(raw, 10);
          if (!(days >= 1 && days <= 3650)) {
            toast('恢复天数需在 1～3650 之间', 'error');
            return;
          }
        }
        await submitRealRestore(id, days, $('btnConfirmRestore'));
      });
      return;
    }
    // 模拟会员：保持原有本地恢复逻辑不变
    const m = members.find(x => x.id === id);
    if (!m) return;
    openModal(`
      <div class="modal-header">
        <div class="modal-title">恢复会员</div>
        <button class="modal-close" onclick="__admin.closeModal()">×</button>
      </div>
      <div class="modal-body">
        <div class="confirm-text">确定要恢复会员 <strong>${escapeHtml(m.phone)}</strong>（ID: ${m.id}）吗？</div>
        <div class="confirm-text">恢复后该会员状态为有效，如已过期将自动续期 30 天。</div>
      </div>
      <div class="modal-footer">
        <button class="btn btn-ghost" onclick="__admin.closeModal()">取消</button>
        <button class="btn btn-primary" id="btnConfirmRestore">确认恢复</button>
      </div>
    `);
    $('btnConfirmRestore').addEventListener('click', () => {
      m.vip = 1;
      const now = nowSec();
      if (m.end_time <= now) {
        m.start_time = now;
        m.end_time = now + 30 * DAY;
      }
      m.updated_at = now;
      addLog('恢复会员', m.phone, '成功');
      closeModal();
      toast('会员已恢复');
      render();
    });
  }

  // ========== 侧边栏（移动端） ==========
  function openSidebar() {
    $('sidebar').classList.add('open');
    $('sidebarMask').classList.add('show');
  }
  function closeSidebar() {
    $('sidebar').classList.remove('open');
    $('sidebarMask').classList.remove('show');
  }

  // ========== 搜索防抖 ==========
  // 手机号与设备号共用一个防抖定时器；searchPending 标记「输入已变更但尚未发起请求」
  const SEARCH_DEBOUNCE_MS = 300;
  let searchTimer = null;
  let searchPending = false;

  // 放弃待执行的搜索（重置、下拉筛选时调用，避免旧条件再次发请求）
  function cancelPendingSearch() {
    if (searchTimer) {
      clearTimeout(searchTimer);
      searchTimer = null;
    }
    searchPending = false;
  }

  // 立即执行尚未发出的搜索：条件变化统一回到第 1 页
  function flushPendingSearch() {
    if (searchTimer) {
      clearTimeout(searchTimer);
      searchTimer = null;
    }
    if (!searchPending) return;
    searchPending = false;
    state.page = 1;
    loadMembers();
  }

  function onSearchInput(e) {
    const value = e.target.value;
    if (e.target.id === 'searchPhone') state.filters.phone = value;
    else state.filters.device = value;

    if (searchTimer) {
      clearTimeout(searchTimer);
      searchTimer = null;
    }
    searchPending = true;

    // 清空输入立即查询，其余等待停止输入 300ms
    if (value === '') {
      flushPendingSearch();
      return;
    }
    searchTimer = setTimeout(() => {
      searchTimer = null;
      flushPendingSearch();
    }, SEARCH_DEBOUNCE_MS);
  }

  function onSearchKeydown(e) {
    // 兼容老浏览器的 keyCode，避免 Enter 触发表单提交或页面刷新
    if (e.key !== 'Enter' && e.keyCode !== 13) return;
    e.preventDefault();
    flushPendingSearch();
  }

  // ========== 事件绑定 ==========
  function bindEvents() {
    // 导航
    document.querySelectorAll('.nav-item').forEach(a => {
      a.addEventListener('click', () => showView(a.dataset.view));
    });
    // 移动端菜单
    $('menuToggle').addEventListener('click', openSidebar);
    $('sidebarMask').addEventListener('click', closeSidebar);
    // 弹窗关闭
    $('modalOverlay').addEventListener('click', (e) => {
      if (e.target.id === 'modalOverlay') closeModal();
    });
    // 新增会员
    $('btnAdd').addEventListener('click', openAddMember);
    // 搜索筛选：文本框输入防抖 300ms，Enter / 清空立即触发，失焦只补发尚未发出的搜索；下拉 change 立即触发
    $('searchPhone').addEventListener('input', onSearchInput);
    $('searchDevice').addEventListener('input', onSearchInput);
    $('searchPhone').addEventListener('change', flushPendingSearch);
    $('searchDevice').addEventListener('change', flushPendingSearch);
    $('searchPhone').addEventListener('keydown', onSearchKeydown);
    $('searchDevice').addEventListener('keydown', onSearchKeydown);
    $('filterStatus').addEventListener('change', (e) => {
      state.filters.status = e.target.value;
      cancelPendingSearch();
      state.page = 1;
      loadMembers();
    });
    $('filterExpire').addEventListener('change', (e) => {
      state.filters.expire = e.target.value;
      cancelPendingSearch();
      state.page = 1;
      loadMembers();
    });
    // 操作日志类型筛选：与会员筛选完全独立，切换类型后回到第 1 页
    $('logTypeFilter').addEventListener('change', (e) => {
      state.logFilters.type = e.target.value;
      state.logPage.page = 1;
      loadLogs();
    });
    // 绑定申请状态筛选：独立状态，切换后回到第 1 页
    $('bindReqStatusFilter').addEventListener('change', (e) => {
      state.bindReqFilters.status = e.target.value;
      state.bindReqPage.page = 1;
      updateBindReqBadge();
      loadBindRequests();
    });
    // 按下重置时先放弃待执行的防抖，避免失焦触发的旧条件请求与重置请求相互覆盖
    $('btnResetFilter').addEventListener('mousedown', cancelPendingSearch);
    $('btnResetFilter').addEventListener('click', () => {
      cancelPendingSearch();
      state.filters = { phone: '', device: '', status: '', expire: '' };
      $('searchPhone').value = '';
      $('searchDevice').value = '';
      $('filterStatus').value = '';
      $('filterExpire').value = '';
      state.page = 1;
      loadMembers();
    });
  }

  // 暴露给内联 onclick 使用
  window.__admin = { closeModal };

  // ========== 启动 ==========
  document.addEventListener('DOMContentLoaded', () => {
    bindEvents();
    render();
  });
})();
