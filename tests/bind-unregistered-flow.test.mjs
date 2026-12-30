// A7-5.3-2 + A7-5.3-3：未建档手机号绑定申请（路径 B）行为测试
//
// 覆盖范围：
//   P01–P15  POST /api/member/bind-request 未建档分支（含路径 A 回归）
//   A01–A24  PATCH /api/admin/bind-requests/:id 审批自动建档（原子性 + 零写入）
//   U01–U10  后台 UI 源码级断言（未建档时间输入 / 提交载荷 / 错误码映射）
//
// 运行方式（本机未安装 Node，本次**未执行**，详见实施报告 BLOCKED 记录）：
//   node --test tests/bind-unregistered-flow.test.mjs
//
// 说明：U 组为源码级断言，不需要浏览器；真实浏览器交互与真实 D1 batch 原子性
// 必须在具备 node + wrangler 的环境或线上 Preview 环境另行验证。

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { onRequestPost, onRequestGet } from "../functions/api/member/bind-request.js";
import {
  approveBindRequest,
  rejectBindRequest
} from "../functions/api/admin/bind-requests/[id].js";
import { listBindRequests } from "../functions/api/admin/bind-requests.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

const NOW = Math.floor(Date.now() / 1000);
const ACTIVE_START = NOW - 3600;
const ACTIVE_END = NOW + 30 * 24 * 3600;
const FUTURE_START = NOW + 7 * 24 * 3600;
const FUTURE_END = NOW + 37 * 24 * 3600;
// 早于冷却窗口（60 秒）但仍在 1 小时统计窗口内，用于"已存在申请"的种子数据
const SEED_CREATED_AT = NOW - 3600;

const NEW_PHONE = "13900139000";
const NEW_PHONE_2 = "13900139001";
const BOUND_PHONE = "13800138000";
const NEW_DEVICE = "dev-new-1";
const NEW_DEVICE_2 = "dev-new-2";

const SCHEMA = `
PRAGMA foreign_keys = ON;

CREATE TABLE members (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id TEXT UNIQUE,
  vip INTEGER NOT NULL DEFAULT 0,
  start_time INTEGER NOT NULL DEFAULT 0,
  end_time INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  phone TEXT,
  last_seen INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE bind_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id INTEGER NULL REFERENCES members(id),
  phone TEXT NOT NULL,
  device_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected', 'expired')),
  start_time INTEGER,
  end_time INTEGER,
  approval_operation_id TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  processed_at INTEGER,
  processed_by TEXT
);

CREATE TABLE op_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at INTEGER NOT NULL,
  admin TEXT NOT NULL DEFAULT 'admin',
  action TEXT NOT NULL,
  target TEXT,
  detail TEXT,
  result TEXT NOT NULL,
  ip TEXT,
  bind_request_id INTEGER,
  approval_operation_id TEXT
);

CREATE UNIQUE INDEX idx_members_phone ON members(phone);
CREATE UNIQUE INDEX idx_bind_requests_device_pending
  ON bind_requests(device_id) WHERE status = 'pending';
CREATE UNIQUE INDEX idx_bind_requests_member_pending
  ON bind_requests(member_id) WHERE status = 'pending';
CREATE UNIQUE INDEX idx_bind_requests_phone_pending
  ON bind_requests(phone) WHERE status = 'pending';
CREATE UNIQUE INDEX idx_bind_requests_approval_operation
  ON bind_requests(approval_operation_id)
  WHERE approval_operation_id IS NOT NULL;
CREATE UNIQUE INDEX idx_op_logs_bind_request_success
  ON op_logs(bind_request_id, action)
  WHERE result = 'success' AND bind_request_id IS NOT NULL
    AND action IN ('approve_bind_request', 'reject_bind_request');
CREATE UNIQUE INDEX idx_op_logs_operation_success
  ON op_logs(approval_operation_id)
  WHERE result = 'success' AND approval_operation_id IS NOT NULL;
`;

class Statement {
  constructor(db, sql) {
    this.db = db;
    this.sql = sql;
    this.params = [];
  }

  bind(...params) {
    this.params = params;
    return this;
  }

  first() {
    const row = this.db.raw.prepare(this.sql).get(...this.params);
    return row || null;
  }

  all() {
    // 与 D1 真实契约对齐：D1PreparedStatement.all() 返回 { success, results, meta }，
    // 而不是裸数组（listBindRequests 读取的是 listResult.results）。
    return {
      success: true,
      results: this.db.raw.prepare(this.sql).all(...this.params),
      meta: { changes: 0 }
    };
  }

  run() {
    const info = this.db.raw.prepare(this.sql).run(...this.params);
    return { meta: { changes: info.changes, last_row_id: info.lastInsertRowid } };
  }
}

class D1Mock {
  constructor() {
    this.raw = new DatabaseSync(":memory:");
    this.raw.exec(SCHEMA);
  }

  prepare(sql) {
    return new Statement(this, sql);
  }

  async batch(statements) {
    this.raw.exec("BEGIN IMMEDIATE");
    try {
      const results = [];
      for (const statement of statements) {
        const info = this.raw.prepare(statement.sql).run(...statement.params);
        results.push({ meta: { changes: info.changes, last_row_id: info.lastInsertRowid } });
      }
      this.raw.exec("COMMIT");
      return results;
    } catch (error) {
      this.raw.exec("ROLLBACK");
      throw error;
    }
  }

  exec(sql, params = []) {
    return this.raw.prepare(sql).run(...params);
  }

  one(sql, params = []) {
    return this.raw.prepare(sql).get(...params) || null;
  }

  all(sql, params = []) {
    return this.raw.prepare(sql).all(...params);
  }
}

function createDb() {
  return new D1Mock();
}

function seedBoundMember(db, overrides = {}) {
  const row = {
    device_id: "dev-bound-1",
    vip: 1,
    start_time: ACTIVE_START,
    end_time: ACTIVE_END,
    phone: BOUND_PHONE,
    ...overrides
  };
  db.exec(
    `INSERT INTO members (device_id, vip, start_time, end_time, created_at, updated_at, phone, last_seen)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0)`,
    [row.device_id, row.vip, row.start_time, row.end_time, NOW, NOW, row.phone]
  );
  return db.one("SELECT * FROM members WHERE phone = ?", [row.phone]);
}

function seedRequest(db, overrides = {}) {
  const row = {
    member_id: null,
    phone: NEW_PHONE,
    device_id: NEW_DEVICE,
    status: "pending",
    start_time: null,
    end_time: null,
    approval_operation_id: null,
    created_at: SEED_CREATED_AT,
    expires_at: NOW + 72 * 3600,
    processed_at: null,
    processed_by: null,
    ...overrides
  };
  db.exec(
    `INSERT INTO bind_requests (
       member_id, phone, device_id, status, start_time, end_time,
       approval_operation_id, created_at, expires_at, processed_at, processed_by
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      row.member_id, row.phone, row.device_id, row.status,
      row.start_time, row.end_time, row.approval_operation_id,
      row.created_at, row.expires_at, row.processed_at, row.processed_by
    ]
  );
  return db.one("SELECT * FROM bind_requests ORDER BY id DESC LIMIT 1");
}

async function submit(db, phone = NEW_PHONE, deviceId = NEW_DEVICE) {
  const request = {
    json: async () => ({ phone, deviceId }),
    headers: { get: () => null }
  };
  const context = { env: { MEMBERS_DB: db }, request };
  const response = await onRequestPost(context);
  return { status: response.status, body: await response.json() };
}

async function queryRequest(db, phone = NEW_PHONE, deviceId = NEW_DEVICE) {
  const request = {
    url: "http://localhost/api/member/bind-request?phone=" +
      encodeURIComponent(phone) + "&deviceId=" + encodeURIComponent(deviceId),
    headers: { get: () => null }
  };
  const context = { env: { MEMBERS_DB: db }, request };
  const response = await onRequestGet(context);
  return { status: response.status, body: await response.json() };
}

function countMembers(db) {
  return db.one("SELECT COUNT(*) AS c FROM members").c;
}

function countLogs(db, action) {
  const row = action
    ? db.one("SELECT COUNT(*) AS c FROM op_logs WHERE action = ?", [action])
    : db.one("SELECT COUNT(*) AS c FROM op_logs");
  return row.c;
}

function readRequestRow(db, id) {
  return db.one("SELECT * FROM bind_requests WHERE id = ?", [id]);
}

// ============================================================================
// P 组：POST /api/member/bind-request 未建档分支
// ============================================================================

test("P01 未建档手机号可以创建 pending，member_id 为 NULL 且不写 members", async () => {
  const db = createDb();
  const res = await submit(db);

  assert.equal(res.status, 200);
  assert.equal(res.body.status, "pending");
  assert.ok(res.body.requestId > 0);

  const row = readRequestRow(db, res.body.requestId);
  assert.equal(row.member_id, null);
  assert.equal(row.phone, NEW_PHONE);
  assert.equal(row.device_id, NEW_DEVICE);
  assert.equal(row.status, "pending");
  assert.equal(row.start_time, null);
  assert.equal(row.end_time, null);
  assert.equal(countMembers(db), 0);
});

test("P02 未建档重复提交幂等返回同一 requestId，不新增申请", async () => {
  const db = createDb();
  const first = await submit(db);
  const second = await submit(db);

  assert.equal(second.status, 200);
  assert.equal(second.body.status, "pending");
  assert.equal(second.body.requestId, first.body.requestId);
  assert.equal(db.one("SELECT COUNT(*) AS c FROM bind_requests").c, 1);
});

test("P03 未建档提交不给任何权限：members 表保持 0 行", async () => {
  const db = createDb();
  await submit(db, NEW_PHONE, NEW_DEVICE);
  await submit(db, NEW_PHONE_2, NEW_DEVICE_2);

  assert.equal(countMembers(db), 0);
  assert.equal(db.one("SELECT COUNT(*) AS c FROM bind_requests WHERE member_id IS NULL").c, 2);
});

test("P04 设备已绑定会员时未建档提交返回统一 unmatched", async () => {
  const db = createDb();
  seedBoundMember(db, { device_id: NEW_DEVICE });

  const res = await submit(db, NEW_PHONE, NEW_DEVICE);
  assert.equal(res.status, 200);
  assert.equal(res.body.status, "unmatched");
  assert.equal(db.one("SELECT COUNT(*) AS c FROM bind_requests").c, 0);
  assert.equal(countMembers(db), 1);
});

test("P05 设备已有其它手机号的 pending 时返回统一 unmatched 且不落库", async () => {
  const db = createDb();
  seedRequest(db, { phone: NEW_PHONE_2, device_id: NEW_DEVICE });

  const res = await submit(db, NEW_PHONE, NEW_DEVICE);
  assert.equal(res.status, 200);
  assert.equal(res.body.status, "unmatched");
  assert.equal(db.one("SELECT COUNT(*) AS c FROM bind_requests").c, 1);
  assert.equal(db.one("SELECT COUNT(*) AS c FROM bind_requests WHERE phone = ?", [NEW_PHONE]).c, 0);
});

test("P06 同手机号的过期 pending 先置 expired 再新建", async () => {
  const db = createDb();
  const old = seedRequest(db, { expires_at: NOW - 1 });

  const res = await submit(db);
  assert.equal(res.status, 200);
  assert.equal(res.body.status, "pending");
  assert.notEqual(res.body.requestId, old.id);

  assert.equal(readRequestRow(db, old.id).status, "expired");
  assert.equal(readRequestRow(db, res.body.requestId).status, "pending");
});

test("P07 未建档提交后 GET 查询返回 pending", async () => {
  const db = createDb();
  const created = await submit(db);
  const res = await queryRequest(db);

  assert.equal(res.status, 200);
  assert.equal(res.body.status, "pending");
  assert.equal(res.body.requestId, created.body.requestId);
});

test("P08 路径 A 回归：有可用会员时仍按会员建档并写入会员时间", async () => {
  const db = createDb();
  seedBoundMember(db, { device_id: null, phone: BOUND_PHONE });

  const res = await submit(db, BOUND_PHONE, NEW_DEVICE);
  assert.equal(res.status, 200);
  assert.equal(res.body.status, "pending");

  const row = readRequestRow(db, res.body.requestId);
  assert.ok(row.member_id > 0);
  assert.equal(Number(row.start_time), ACTIVE_START);
  assert.equal(Number(row.end_time), ACTIVE_END);
});

test("P09 路径 A 回归：已绑定设备的会员提交返回 unmatched", async () => {
  const db = createDb();
  seedBoundMember(db, { device_id: "dev-other-bound" });

  const res = await submit(db, BOUND_PHONE, NEW_DEVICE);
  assert.equal(res.status, 200);
  assert.equal(res.body.status, "unmatched");
  assert.equal(db.one("SELECT COUNT(*) AS c FROM bind_requests").c, 0);
});

test("P10 未建档提交写审计日志：脱敏手机号 + member=unregistered", async () => {
  const db = createDb();
  await submit(db);

  const log = db.one("SELECT * FROM op_logs WHERE action = 'bind_request_submit'");
  assert.ok(log);
  assert.equal(log.admin, "member_request");
  assert.equal(log.result, "success");
  assert.equal(log.target, "139****9000");
  assert.match(log.detail, /member=unregistered/);
  // 设备 ID 必须脱敏：只保留前 4 位与后 4 位，中间用 *** 代替
  assert.match(log.detail, /device=dev-\*\*\*ew-1/);
  assert.equal(log.target.includes(NEW_PHONE), false);
});

test("P11 手机号格式非法返回 400 invalid_phone 且零写入", async () => {
  const db = createDb();
  const res = await submit(db, "1390013900", NEW_DEVICE);

  assert.equal(res.status, 400);
  assert.equal(res.body.msg, "invalid_phone");
  assert.equal(db.one("SELECT COUNT(*) AS c FROM bind_requests").c, 0);
});

test("P12 设备 ID 非法返回 400 invalid_deviceId 且零写入", async () => {
  const db = createDb();
  const res = await submit(db, NEW_PHONE, "  ");

  assert.equal(res.status, 400);
  assert.equal(res.body.msg, "invalid_deviceId");
  assert.equal(db.one("SELECT COUNT(*) AS c FROM bind_requests").c, 0);
});

test("P13 设备被其它手机号 pending 占用时不泄露原因（仍 unmatched）", async () => {
  const db = createDb();
  seedRequest(db, { phone: NEW_PHONE_2, device_id: NEW_DEVICE });

  const res = await submit(db, NEW_PHONE, NEW_DEVICE);
  assert.equal(res.body.status, "unmatched");
  // 统一响应结构：不含 requestId / reason 等可用于区分的字段
  assert.equal(res.body.requestId, undefined);
  assert.equal(res.body.reason, undefined);
});

test("P14 已建档但会员已过期时走路径 A 的 unmatched，不创建未建档 pending", async () => {
  const db = createDb();
  seedBoundMember(db, {
    device_id: null,
    phone: BOUND_PHONE,
    end_time: NOW - 10,
    start_time: NOW - 1000
  });

  const res = await submit(db, BOUND_PHONE, NEW_DEVICE);
  assert.equal(res.status, 200);
  assert.equal(res.body.status, "unmatched");
  assert.equal(db.one("SELECT COUNT(*) AS c FROM bind_requests").c, 0);
});

test("P15 未建档 pending 在后台列表接口中 memberId 为 null（UI 判定依据）", async () => {
  const db = createDb();
  await submit(db);

  const result = await listBindRequests(db, { status: "pending", page: 1, pageSize: 10, serverTime: NOW });
  assert.equal(result.code, 0);
  assert.equal(result.data.total, 1);
  assert.equal(result.data.list[0].memberId, null);
  assert.equal(result.data.list[0].phone, NEW_PHONE);
});

// ============================================================================
// A 组：审批自动建档
// ============================================================================

const OK_TIME = { startTime: NOW - 60, endTime: NOW + 30 * 24 * 3600 };

function approve(db, requestId, extra = {}) {
  return approveBindRequest(db, {
    requestId,
    admin: "admin-a",
    serverTime: NOW,
    ip: null,
    ...extra
  });
}

test("A01 未建档申请提供起止时间后审批成功", async () => {
  const db = createDb();
  const req = seedRequest(db);

  const res = await approve(db, req.id, OK_TIME);
  assert.equal(res.code, 0);
  assert.equal(res.msg, "approved");
  assert.ok(res.data.memberId > 0);
});

test("A02 审批后自动创建会员档案，字段与管理员输入一致", async () => {
  const db = createDb();
  const req = seedRequest(db);

  const res = await approve(db, req.id, OK_TIME);
  const member = db.one("SELECT * FROM members WHERE id = ?", [res.data.memberId]);

  assert.ok(member);
  assert.equal(member.phone, NEW_PHONE);
  assert.equal(member.device_id, NEW_DEVICE);
  assert.equal(Number(member.vip), 1);
  assert.equal(Number(member.start_time), OK_TIME.startTime);
  assert.equal(Number(member.end_time), OK_TIME.endTime);
  assert.equal(Number(member.last_seen), 0);
  assert.equal(Number(member.created_at), NOW);
  assert.equal(Number(member.updated_at), NOW);
});

test("A03 审批后申请回填 member_id、置 approved 并写入起止时间与 token", async () => {
  const db = createDb();
  const req = seedRequest(db);

  const res = await approve(db, req.id, OK_TIME);
  const row = readRequestRow(db, req.id);

  assert.equal(row.status, "approved");
  assert.equal(Number(row.member_id), res.data.memberId);
  assert.equal(Number(row.start_time), OK_TIME.startTime);
  assert.equal(Number(row.end_time), OK_TIME.endTime);
  assert.equal(row.approval_operation_id, "approve:" + req.id);
  assert.equal(row.processed_by, "admin-a");
  assert.equal(Number(row.processed_at), NOW);
});

test("A04 审批成功日志与业务同批次写入", async () => {
  const db = createDb();
  const req = seedRequest(db);

  const res = await approve(db, req.id, OK_TIME);
  const log = db.one("SELECT * FROM op_logs WHERE action = 'approve_bind_request'");

  assert.ok(log);
  assert.equal(log.result, "success");
  assert.equal(Number(log.bind_request_id), req.id);
  assert.equal(log.approval_operation_id, "approve:" + req.id);
  assert.match(log.detail, /member=unregistered/);
  assert.equal(Number(log.bind_request_id), req.id);
  assert.ok(res.data.memberId > 0);
});

test("A05 缺失起止时间返回 400 missing_member_time 且零写入", async () => {
  const db = createDb();
  const req = seedRequest(db);

  const res = await approve(db, req.id);
  assert.equal(res.code, 400);
  assert.equal(res.msg, "missing_member_time");
  assert.equal(countMembers(db), 0);
  assert.equal(readRequestRow(db, req.id).status, "pending");
  assert.equal(countLogs(db), 0);
});

test("A06 只给开始时间同样拒绝且零写入", async () => {
  const db = createDb();
  const req = seedRequest(db);

  const res = await approve(db, req.id, { startTime: OK_TIME.startTime });
  assert.equal(res.code, 400);
  assert.equal(res.msg, "missing_member_time");
  assert.equal(countMembers(db), 0);
  assert.equal(countLogs(db), 0);
});

test("A07 字符串时间戳被拒绝（invalid_member_time）", async () => {
  const db = createDb();
  const req = seedRequest(db);

  const res = await approve(db, req.id, { startTime: String(NOW), endTime: String(NOW + 3600) });
  assert.equal(res.code, 400);
  assert.equal(res.msg, "invalid_member_time");
  assert.equal(countMembers(db), 0);
});

test("A08 浮点时间戳被拒绝", async () => {
  const db = createDb();
  const req = seedRequest(db);

  const res = await approve(db, req.id, { startTime: NOW + 0.5, endTime: NOW + 3600 });
  assert.equal(res.code, 400);
  assert.equal(res.msg, "invalid_member_time");
  assert.equal(countMembers(db), 0);
});

test("A09 毫秒时间戳被拒绝", async () => {
  const db = createDb();
  const req = seedRequest(db);

  const res = await approve(db, req.id, { startTime: NOW * 1000, endTime: (NOW + 3600) * 1000 });
  assert.equal(res.code, 400);
  assert.equal(res.msg, "invalid_member_time");
  assert.equal(countMembers(db), 0);
});

test("A10 结束时间早于开始时间被拒绝", async () => {
  const db = createDb();
  const req = seedRequest(db);

  const res = await approve(db, req.id, { startTime: NOW + 7200, endTime: NOW + 3600 });
  assert.equal(res.code, 400);
  assert.equal(res.msg, "invalid_member_time");
  assert.equal(countMembers(db), 0);
});

test("A11 结束时间已过期被拒绝", async () => {
  const db = createDb();
  const req = seedRequest(db);

  const res = await approve(db, req.id, { startTime: NOW - 7200, endTime: NOW - 1 });
  assert.equal(res.code, 400);
  assert.equal(res.msg, "invalid_member_time");
  assert.equal(countMembers(db), 0);
});

test("A12 0 与负数时间被拒绝", async () => {
  const db = createDb();
  const req = seedRequest(db);

  const zero = await approve(db, req.id, { startTime: 0, endTime: OK_TIME.endTime });
  assert.equal(zero.code, 400);
  assert.equal(zero.msg, "invalid_member_time");

  const negative = await approve(db, req.id, { startTime: -100, endTime: OK_TIME.endTime });
  assert.equal(negative.code, 400);
  assert.equal(negative.msg, "invalid_member_time");
  assert.equal(countMembers(db), 0);
});

test("A13 未来开始时间允许提前绑定", async () => {
  const db = createDb();
  const req = seedRequest(db);

  const res = await approve(db, req.id, { startTime: FUTURE_START, endTime: FUTURE_END });
  assert.equal(res.code, 0);

  const member = db.one("SELECT * FROM members WHERE id = ?", [res.data.memberId]);
  assert.equal(Number(member.start_time), FUTURE_START);
  assert.equal(member.device_id, NEW_DEVICE);
});

test("A14 手机号在审批前已被并发建档时整体回滚并返回 phone_exists", async () => {
  const db = createDb();
  const existing = seedBoundMember(db, { device_id: null, phone: NEW_PHONE });
  const req = seedRequest(db);

  const res = await approve(db, req.id, OK_TIME);
  assert.equal(res.code, 409);
  assert.equal(res.msg, "phone_exists");
  assert.equal(countMembers(db), 1);
  assert.equal(readRequestRow(db, req.id).status, "pending");
  assert.equal(countLogs(db, "approve_bind_request"), 0);

  const member = db.one("SELECT * FROM members WHERE id = ?", [existing.id]);
  assert.equal(member.device_id, null);
});

test("A15 申请已过期返回 409 request_expired 且不建会员", async () => {
  const db = createDb();
  const req = seedRequest(db, { expires_at: NOW - 1 });

  const res = await approve(db, req.id, OK_TIME);
  assert.equal(res.code, 409);
  assert.equal(res.msg, "request_expired");
  assert.equal(countMembers(db), 0);
  assert.equal(countLogs(db, "approve_bind_request"), 0);
});

test("A16 已 approved 的未建档申请重复审批是幂等的，不重复建档与写日志", async () => {
  const db = createDb();
  const req = seedRequest(db);

  const first = await approve(db, req.id, OK_TIME);
  const second = await approve(db, req.id, OK_TIME);

  assert.equal(second.code, 0);
  assert.equal(second.data.memberId, first.data.memberId);
  assert.equal(countMembers(db), 1);
  assert.equal(countLogs(db, "approve_bind_request"), 1);
});

test("A17 路径 A 回归：已建档申请不传时间也能审批成功", async () => {
  const db = createDb();
  const member = seedBoundMember(db, { device_id: null, phone: BOUND_PHONE });
  const req = seedRequest(db, { member_id: member.id, phone: BOUND_PHONE, device_id: NEW_DEVICE });

  const res = await approve(db, req.id);
  assert.equal(res.code, 0);
  assert.equal(res.data.memberId, member.id);

  const row = readRequestRow(db, req.id);
  assert.equal(row.status, "approved");
  assert.equal(Number(row.start_time), ACTIVE_START);
  assert.equal(Number(row.end_time), ACTIVE_END);
  assert.equal(countMembers(db), 1);
});

test("A18 路径 A 忽略外部传入的起止时间（仍使用会员自身时间）", async () => {
  const db = createDb();
  const member = seedBoundMember(db, { device_id: null, phone: BOUND_PHONE });
  const req = seedRequest(db, { member_id: member.id, phone: BOUND_PHONE, device_id: NEW_DEVICE });

  const res = await approve(db, req.id, { startTime: NOW - 5, endTime: NOW + 5 });
  assert.equal(res.code, 0);

  const row = readRequestRow(db, req.id);
  assert.equal(Number(row.start_time), ACTIVE_START);
  assert.equal(Number(row.end_time), ACTIVE_END);
  const after = db.one("SELECT * FROM members WHERE id = ?", [member.id]);
  assert.equal(Number(after.start_time), ACTIVE_START);
});

test("A19 设备已被其它会员占用时整体回滚并返回 device_taken", async () => {
  const db = createDb();
  seedBoundMember(db, { device_id: NEW_DEVICE, phone: BOUND_PHONE });
  const req = seedRequest(db, { phone: NEW_PHONE, device_id: NEW_DEVICE });

  const res = await approve(db, req.id, OK_TIME);
  assert.equal(res.code, 409);
  assert.equal(res.msg, "device_taken");
  assert.equal(countMembers(db), 1);
  assert.equal(db.one("SELECT COUNT(*) AS c FROM members WHERE phone = ?", [NEW_PHONE]).c, 0);
  assert.equal(readRequestRow(db, req.id).status, "pending");
  assert.equal(countLogs(db, "approve_bind_request"), 0);
});

test("A20 审批失败不产生半成品：会员/申请/日志三者均无变化", async () => {
  const db = createDb();
  const req = seedRequest(db);
  const before = {
    members: countMembers(db),
    logs: countLogs(db),
    status: readRequestRow(db, req.id).status,
    memberId: readRequestRow(db, req.id).member_id
  };

  const res = await approve(db, req.id, { startTime: NOW + 7200, endTime: NOW + 3600 });
  assert.equal(res.code, 400);

  assert.equal(countMembers(db), before.members);
  assert.equal(countLogs(db), before.logs);
  assert.equal(readRequestRow(db, req.id).status, before.status);
  assert.equal(readRequestRow(db, req.id).member_id, before.memberId);
});

test("A21 拒绝未建档申请：不建会员、不绑定设备、写拒绝日志", async () => {
  const db = createDb();
  const req = seedRequest(db);

  const res = await rejectBindRequest(db, { requestId: req.id, admin: "admin-a", serverTime: NOW, ip: null });
  assert.equal(res.code, 0);
  assert.equal(res.msg, "rejected");
  assert.equal(readRequestRow(db, req.id).status, "rejected");
  assert.equal(readRequestRow(db, req.id).member_id, null);
  assert.equal(countMembers(db), 0);
  assert.equal(countLogs(db, "reject_bind_request"), 1);
});

test("A22 审批成功后 GET 查询与列表接口状态一致", async () => {
  const db = createDb();
  const req = seedRequest(db);
  await approve(db, req.id, OK_TIME);

  const detail = await queryRequest(db);
  assert.equal(detail.body.status, "approved");

  const list = await listBindRequests(db, { status: "approved", page: 1, pageSize: 10, serverTime: NOW });
  assert.equal(list.data.total, 1);
  assert.ok(Number(list.data.list[0].memberId) > 0);
});

test("A23 审批后申请不再满足未建档判定（member_id 已回填）", async () => {
  const db = createDb();
  const req = seedRequest(db);
  const res = await approve(db, req.id, OK_TIME);

  const row = readRequestRow(db, req.id);
  assert.notEqual(row.member_id, null);
  assert.equal(Number(row.member_id), res.data.memberId);
});

test("A24 申请中的设备 ID 非法时返回 400 invalid_device 且零写入", async () => {
  const db = createDb();
  const req = seedRequest(db, { device_id: "" });

  const res = await approve(db, req.id, OK_TIME);
  assert.equal(res.code, 400);
  assert.equal(res.msg, "invalid_device");
  assert.equal(countMembers(db), 0);
  assert.equal(countLogs(db), 0);
  assert.equal(readRequestRow(db, req.id).status, "pending");
});

// ============================================================================
// U 组：后台 UI 源码级断言（无法在本机运行浏览器，只做静态回归保护）
// ============================================================================

const ADMIN_APP = readFileSync(join(__dirname, "..", "admin", "app.js"), "utf8");
const ADMIN_HTML = readFileSync(join(__dirname, "..", "admin", "index.html"), "utf8");

test("U01 未建档申请在列表中显示「未建档」标记", () => {
  assert.match(ADMIN_APP, /r\.memberId == null/);
  assert.match(ADMIN_APP, /未建档/);
});

test("U02 未建档审批弹窗渲染开始/结束时间输入", () => {
  assert.match(ADMIN_APP, /id="bindReqStart"/);
  assert.match(ADMIN_APP, /id="bindReqEnd"/);
  assert.match(ADMIN_APP, /type="datetime-local"/);
});

test("U03 时间输入仅在「未建档 + 确认绑定」时出现", () => {
  assert.match(ADMIN_APP, /const needsMemberTime = isApprove && row\.memberId == null;/);
  assert.match(ADMIN_APP, /const timeFields = needsMemberTime \?/);
});

test("U04 提交载荷携带 startTime/endTime（整数秒）", () => {
  assert.match(ADMIN_APP, /payload\.startTime = memberTime\.startTime;/);
  assert.match(ADMIN_APP, /payload\.endTime = memberTime\.endTime;/);
  assert.match(ADMIN_APP, /Math\.floor\(startMs \/ 1000\)/);
  assert.match(ADMIN_APP, /Math\.floor\(endMs \/ 1000\)/);
});

test("U05 取消按钮只关闭弹窗，不发请求", () => {
  assert.match(ADMIN_APP, /const c1 = \$\('bindReqCancel'\); if \(c1\) c1\.addEventListener\('click', close\);/);
  assert.match(ADMIN_APP, /const c2 = \$\('bindReqCancel2'\); if \(c2\) c2\.addEventListener\('click', close\);/);
});

test("U06 未建档相关错误码均已映射中文提示", () => {
  assert.match(ADMIN_APP, /missing_member_time:/);
  assert.match(ADMIN_APP, /invalid_member_time:/);
  assert.match(ADMIN_APP, /phone_exists:/);
});

test("U07 时间校验失败时不发请求（提前 return）", () => {
  assert.match(ADMIN_APP, /if \(!time\) return; \/\/ 校验失败：不发请求/);
});

test("U08 弹窗包含时区说明", () => {
  assert.match(ADMIN_APP, /Intl\.DateTimeFormat\(\)\.resolvedOptions\(\)\.timeZone/);
  assert.match(ADMIN_APP, /Unix 秒/);
});

test("U09 列表接口返回 memberId，UI 才有判定依据", () => {
  const api = readFileSync(join(__dirname, "..", "functions", "api", "admin", "bind-requests.js"), "utf8");
  assert.match(api, /memberId: row\.member_id/);
});

test("U10 绑申请表表头列数未变（未建档标记不新增列）", () => {
  assert.match(ADMIN_HTML, /<th>手机号<\/th><th>设备 ID<\/th><th>申请时间<\/th><th>过期时间<\/th><th>状态<\/th><th>处理人<\/th><th>操作<\/th>/);
  assert.equal((ADMIN_APP.match(/colspan="7"/g) || []).length > 0, true);
});
