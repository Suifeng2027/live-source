import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { onRequestPost } from "../functions/api/member/bind-request.js";
import { onRequestGet as onMemberCheckGet } from "../functions/api/member/check.js";
import {
  approveBindRequest,
  rejectBindRequest
} from "../functions/api/admin/bind-requests/[id].js";
import {
  prepareApproveSuccessLog,
  prepareRejectSuccessLog
} from "../functions/_lib/log.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const adminIdPath = join(__dirname, "..", "functions", "api", "admin", "bind-requests", "[id].js");
const bindSubmitPath = join(__dirname, "..", "functions", "api", "member", "bind-request.js");

const NOW = Math.floor(Date.now() / 1000);
const ACTIVE_START = NOW - 3600;
const ACTIVE_END = NOW + 3600;
const FUTURE_START = NOW + 30 * 24 * 3600;
const FUTURE_END = NOW + 60 * 24 * 3600;
const EXPIRED_END = NOW - 1;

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
    return this.db.raw.prepare(this.sql).all(...this.params);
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

function seedMember(db, id, overrides = {}) {
  const row = {
    id,
    device_id: null,
    vip: 1,
    start_time: ACTIVE_START,
    end_time: ACTIVE_END,
    phone: "13800138000",
    ...overrides
  };
  db.exec(`
    INSERT INTO members (id, device_id, vip, start_time, end_time, created_at, updated_at, phone)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `, [
    row.id, row.device_id, row.vip, row.start_time, row.end_time,
    NOW, NOW, row.phone
  ]);
  return row;
}

function seedRequest(db, overrides = {}) {
  const id = overrides.id || 1;
  const row = {
    id,
    member_id: 1,
    phone: "13800138000",
    device_id: "dev-1",
    status: "pending",
    start_time: null,
    end_time: null,
    approval_operation_id: null,
    created_at: NOW,
    expires_at: NOW + 72 * 3600,
    processed_at: null,
    processed_by: null,
    ...overrides
  };
  db.exec(`
    INSERT INTO bind_requests (
      id, member_id, phone, device_id, status, start_time, end_time,
      approval_operation_id, created_at, expires_at, processed_at, processed_by
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `, [
    row.id, row.member_id, row.phone, row.device_id, row.status,
    row.start_time, row.end_time, row.approval_operation_id,
    row.created_at, row.expires_at, row.processed_at, row.processed_by
  ]);
  return row;
}

async function submit(db, phone = "13800138000", deviceId = "dev-1") {
  const request = {
    json: async () => ({ phone, deviceId }),
    headers: { get: () => null }
  };
  const context = { env: { MEMBERS_DB: db }, request };
  const response = await onRequestPost(context);
  return { status: response.status, body: await response.json() };
}

async function checkMember(db, deviceId) {
  const request = {
    url: `http://localhost/api/member/check?deviceId=${encodeURIComponent(deviceId)}`
  };
  const context = { env: { MEMBERS_DB: db }, request };
  const response = await onMemberCheckGet(context);
  return { status: response.status, body: await response.json() };
}

function requestRow(db, id = 1) {
  return db.one("SELECT * FROM bind_requests WHERE id = ?", [id]);
}

function logCount(db, where = "") {
  return db.one(`SELECT COUNT(*) AS cnt FROM op_logs ${where}`, []).cnt;
}

function seedSuccessLog(db, token, requestId, action = "approve_bind_request", bindId = requestId) {
  db.exec(`
    INSERT INTO op_logs (
      created_at, admin, action, target, detail, result, ip,
      bind_request_id, approval_operation_id
    ) VALUES (?, 'admin', ?, '***', 'seed', 'success', null, ?, ?)
  `, [NOW, action, bindId, token]);
}

test("1. active 会员申请成功并保存服务端时间快照", async () => {
  const db = createDb();
  seedMember(db, 1);
  const result = await submit(db);
  assert.equal(result.status, 200);
  assert.equal(result.body.code, 0);
  assert.equal(result.body.status, "pending");
  const row = requestRow(db);
  assert.equal(row.member_id, 1);
  assert.equal(row.start_time, ACTIVE_START);
  assert.equal(row.end_time, ACTIVE_END);
});

test("2. 未来开始会员允许提前申请", async () => {
  const db = createDb();
  seedMember(db, 1, { start_time: FUTURE_START, end_time: FUTURE_END });
  const result = await submit(db);
  assert.equal(result.status, 200);
  assert.equal(result.body.status, "pending");
  const row = requestRow(db);
  assert.equal(row.start_time, FUTURE_START);
  assert.equal(row.end_time, FUTURE_END);
});

test("3. vip=0 会员申请拒绝且不写申请", async () => {
  const db = createDb();
  seedMember(db, 1, { vip: 0 });
  const result = await submit(db);
  assert.equal(result.body.status, "unmatched");
  assert.equal(logCount(db), 0);
  assert.equal(db.one("SELECT COUNT(*) AS cnt FROM bind_requests").cnt, 0);
});

test("4. 过期会员申请拒绝", async () => {
  const db = createDb();
  seedMember(db, 1, { end_time: EXPIRED_END });
  const result = await submit(db);
  assert.equal(result.body.status, "unmatched");
  assert.equal(db.one("SELECT COUNT(*) AS cnt FROM bind_requests").cnt, 0);
});

test("5. 已绑定会员申请拒绝", async () => {
  const db = createDb();
  seedMember(db, 1, { device_id: "other-device" });
  const result = await submit(db);
  assert.equal(result.body.status, "unmatched");
  assert.equal(db.one("SELECT COUNT(*) AS cnt FROM bind_requests").cnt, 0);
});

test("6. member/phone 不匹配的审批整批回滚", async () => {
  const db = createDb();
  seedMember(db, 1, { phone: "13800138000" });
  seedRequest(db, { phone: "13900139000" });
  const result = await approveBindRequest(db, { requestId: 1, admin: "admin", serverTime: NOW });
  assert.equal(result.code, 409);
  assert.equal(result.msg, "phone_mismatch");
  assert.equal(requestRow(db).status, "pending");
  assert.equal(db.one("SELECT device_id FROM members WHERE id=1").device_id, null);
  assert.equal(logCount(db), 0);
});

test("7. 空设备 ID 被拒绝", async () => {
  const db = createDb();
  seedMember(db, 1);
  const result = await submit(db, "13800138000", "   ");
  assert.equal(result.status, 400);
  assert.equal(result.body.msg, "invalid_deviceId");
});

test("8. 同 member+device 重复申请幂等", async () => {
  const db = createDb();
  seedMember(db, 1);
  const first = await submit(db, "13800138000", "dev-1");
  const second = await submit(db, "13800138000", "dev-1");
  assert.equal(first.body.requestId, 1);
  assert.equal(second.body.requestId, 1);
  assert.equal(db.one("SELECT COUNT(*) AS cnt FROM bind_requests").cnt, 1);
});

test("9. 同 member 不同 device 并发申请返回冲突且只有一条 pending", async () => {
  const db = createDb();
  seedMember(db, 1);
  await submit(db, "13800138000", "dev-1");
  const second = await submit(db, "13800138000", "dev-2");
  assert.equal(second.status, 409);
  assert.equal(second.body.status, "conflict");
  assert.equal(db.one("SELECT COUNT(*) AS cnt FROM bind_requests WHERE status='pending'").cnt, 1);
});

test("10. 不同 member 同 device 并发申请返回冲突", async () => {
  const db = createDb();
  seedMember(db, 1, { phone: "13800138000" });
  seedMember(db, 2, { phone: "13900139000" });
  // 绕开 60 秒设备冷却，模拟并发窗口中已存在的申请。
  seedRequest(db, { id: 1, member_id: 1, phone: "13800138000", device_id: "shared-device", created_at: NOW - 100 });
  const result = await submit(db, "13900139000", "shared-device");
  assert.equal(result.status, 409);
  assert.equal(result.body.status, "conflict");
  assert.equal(db.one("SELECT COUNT(*) AS cnt FROM bind_requests WHERE status='pending'").cnt, 1);
});

test("11. 正常 approve 写入设备、token、快照和关联成功日志", async () => {
  const db = createDb();
  seedMember(db, 1);
  seedRequest(db, { start_time: ACTIVE_START, end_time: ACTIVE_END });
  const result = await approveBindRequest(db, { requestId: 1, admin: "admin", serverTime: NOW });
  assert.equal(result.code, 0, result.msg);
  const member = db.one("SELECT * FROM members WHERE id=1");
  assert.equal(member.device_id, "dev-1");
  const row = requestRow(db);
  assert.equal(row.status, "approved");
  assert.equal(row.approval_operation_id, "approve:1");
  assert.equal(row.start_time, ACTIVE_START);
  assert.equal(row.end_time, ACTIVE_END);
  const log = db.one("SELECT * FROM op_logs WHERE action='approve_bind_request'");
  assert.equal(log.result, "success");
  assert.equal(log.bind_request_id, 1);
  assert.equal(log.approval_operation_id, "approve:1");
});

test("12. 未来会员允许 approve 且绑定设备", async () => {
  const db = createDb();
  seedMember(db, 1, { start_time: FUTURE_START, end_time: FUTURE_END });
  seedRequest(db, { start_time: FUTURE_START, end_time: FUTURE_END });
  const result = await approveBindRequest(db, { requestId: 1, admin: "admin", serverTime: NOW });
  assert.equal(result.code, 0);
  assert.equal(db.one("SELECT device_id FROM members WHERE id=1").device_id, "dev-1");
  assert.equal(requestRow(db).status, "approved");
});

test("13. 未来会员 approve 后 check 仍为 not_started 且 vip=false", async () => {
  const db = createDb();
  seedMember(db, 1, { start_time: FUTURE_START, end_time: FUTURE_END });
  seedRequest(db, { start_time: FUTURE_START, end_time: FUTURE_END });
  await approveBindRequest(db, { requestId: 1, admin: "admin", serverTime: NOW });
  const check = await checkMember(db, "dev-1");
  assert.equal(check.body.status, "not_started");
  assert.equal(check.body.vip, false);
});

test("14. 正常 reject 写入 token 和日志且不修改 members", async () => {
  const db = createDb();
  seedMember(db, 1);
  seedRequest(db);
  const result = await rejectBindRequest(db, { requestId: 1, admin: "admin", serverTime: NOW });
  assert.equal(result.code, 0);
  const row = requestRow(db);
  assert.equal(row.status, "rejected");
  assert.equal(row.approval_operation_id, "reject:1");
  assert.equal(db.one("SELECT device_id FROM members WHERE id=1").device_id, null);
  const log = db.one("SELECT * FROM op_logs WHERE action='reject_bind_request'");
  assert.equal(log.bind_request_id, 1);
  assert.equal(log.approval_operation_id, "reject:1");
});

test("15. 重复 approve 同 token 幂等且不新增日志", async () => {
  const db = createDb();
  seedMember(db, 1);
  seedRequest(db);
  const first = await approveBindRequest(db, { requestId: 1, serverTime: NOW });
  const second = await approveBindRequest(db, { requestId: 1, serverTime: NOW + 1 });
  assert.equal(first.code, 0);
  assert.equal(second.code, 0);
  assert.equal(logCount(db, "WHERE result='success'"), 1);
});

test("16. 重复 reject 同 token 幂等且不新增日志", async () => {
  const db = createDb();
  seedMember(db, 1);
  seedRequest(db);
  await rejectBindRequest(db, { requestId: 1, serverTime: NOW });
  const second = await rejectBindRequest(db, { requestId: 1, serverTime: NOW + 1 });
  assert.equal(second.code, 0);
  assert.equal(logCount(db, "WHERE result='success'"), 1);
});

test("17. legacy-approved 不补日志、不覆盖 token", async () => {
  const db = createDb();
  seedMember(db, 1);
  seedRequest(db, { status: "approved", approval_operation_id: "legacy-approved-1" });
  const result = await approveBindRequest(db, { requestId: 1, serverTime: NOW });
  assert.equal(result.code, 409);
  assert.equal(requestRow(db).approval_operation_id, "legacy-approved-1");
  assert.equal(logCount(db), 0);
});

test("18. legacy-rejected 不补日志、不覆盖 token", async () => {
  const db = createDb();
  seedMember(db, 1);
  seedRequest(db, { status: "rejected", approval_operation_id: "legacy-rejected-1" });
  const result = await rejectBindRequest(db, { requestId: 1, serverTime: NOW });
  assert.equal(result.code, 409);
  assert.equal(requestRow(db).approval_operation_id, "legacy-rejected-1");
  assert.equal(logCount(db), 0);
});

test("19. approve/reject 相反操作冲突", async () => {
  const db = createDb();
  seedMember(db, 1);
  seedRequest(db, { status: "approved", approval_operation_id: "approve:1" });
  const rejectAfterApprove = await rejectBindRequest(db, { requestId: 1, serverTime: NOW });
  assert.equal(rejectAfterApprove.code, 409);

  const db2 = createDb();
  seedMember(db2, 1);
  seedRequest(db2, { status: "rejected", approval_operation_id: "reject:1" });
  const approveAfterReject = await approveBindRequest(db2, { requestId: 1, serverTime: NOW });
  assert.equal(approveAfterReject.code, 409);
  assert.equal(logCount(db), 0);
  assert.equal(logCount(db2), 0);
});

test("20. 并发 approve 只有一个业务成功和一条成功日志", async () => {
  const db = createDb();
  seedMember(db, 1);
  seedRequest(db);
  const results = await Promise.all([
    approveBindRequest(db, { requestId: 1, admin: "a", serverTime: NOW }),
    approveBindRequest(db, { requestId: 1, admin: "b", serverTime: NOW })
  ]);
  assert.ok(results.every((r) => r.code === 0));
  assert.equal(requestRow(db).status, "approved");
  assert.equal(db.one("SELECT COUNT(*) AS cnt FROM op_logs WHERE result='success'").cnt, 1);
});

test("21. 会员已绑定导致 approve 条件失败时整批回滚", async () => {
  const db = createDb();
  seedMember(db, 1, { device_id: "other-device" });
  seedRequest(db, { device_id: "new-device" });
  const result = await approveBindRequest(db, { requestId: 1, serverTime: NOW });
  assert.equal(result.code, 409);
  assert.equal(result.msg, "device_taken");
  assert.equal(requestRow(db).status, "pending");
  assert.equal(db.one("SELECT device_id FROM members WHERE id=1").device_id, "other-device");
  assert.equal(logCount(db), 0);
});

test("22. reject token 唯一冲突时 R1 回滚，申请仍 pending", async () => {
  const db = createDb();
  seedMember(db, 1);
  seedRequest(db);
  seedSuccessLog(db, "reject:1", 1, "reject_bind_request");
  const result = await rejectBindRequest(db, { requestId: 1, serverTime: NOW });
  assert.equal(result.code, 409);
  assert.equal(requestRow(db).status, "pending");
  assert.equal(db.one("SELECT COUNT(*) AS cnt FROM op_logs").cnt, 1);
});

test("23. approve 日志 requestId/token 不匹配时断言失败", async () => {
  const db = createDb();
  seedMember(db, 1);
  seedRequest(db, { status: "approved", approval_operation_id: "approve:1" });
  await assert.rejects(() => db.batch([
    prepareApproveSuccessLog(db, {
      createdAt: NOW, admin: "admin", requestId: 999, deviceId: "dev-1",
      target: null, detail: null, ip: null
    })
  ]), /NOT NULL constraint failed/i);
  assert.equal(logCount(db), 0);
});

test("24. 重复 operation token 时 approve batch 整批回滚", async () => {
  const db = createDb();
  seedMember(db, 1);
  seedRequest(db);
  seedSuccessLog(db, "approve:1", 1);
  const result = await approveBindRequest(db, { requestId: 1, serverTime: NOW });
  assert.equal(result.code, 409);
  assert.equal(requestRow(db).status, "pending");
  assert.equal(db.one("SELECT device_id FROM members WHERE id=1").device_id, null);
  assert.equal(db.one("SELECT COUNT(*) AS cnt FROM op_logs").cnt, 1);
});

test("25. 源码不存在 batch 外补偿或业务成功后单独成功日志", () => {
  const adminSource = readFileSync(adminIdPath, "utf8");
  const submitSource = readFileSync(bindSubmitPath, "utf8");
  assert.ok(!/SET status\s*=\s*'pending'[\s\S]*processed_at\s*=\s*NULL/i.test(adminSource));
  assert.ok(!/SET device_id\s*=\s*NULL[\s\S]*WHERE id\s*=/.test(adminSource));
  assert.ok(!/result:\s*"success"/.test(adminSource));
  assert.ok(/prepareApproveSuccessLog/.test(adminSource));
  assert.ok(/prepareRejectSuccessLog/.test(adminSource));
  assert.ok(/device_id\s+IS\s+NULL/i.test(submitSource));
  assert.ok(!/start_time\s*<=\s*\?/.test(submitSource));
});
