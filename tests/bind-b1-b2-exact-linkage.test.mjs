// A7-5.3-6：B1/B2 精确关联与并发安全专项反例测试
//
// 目的：用确定性反例证明（或证伪）——未建档路径 B 中，B1 插入 0 行时，
// B2 是否会绑定「其他流程创建」的既有会员。
//
// 场景：
//   X1  已存在完全同参会员（phone/vip/device NULL/start/end 全一致），B1 插入 0 行 →
//       B2 绝不允许绑定该既有会员
//   X1b X1 的失败签名逐项断言（会员数、device_id、申请状态、成功日志）
//   X2  正常路径：B1 创建唯一会员，B2/B3/B4 均指向同一行
//   X2b 幂等收敛：同手机号会员已绑定同一设备 → 不得创建重复会员
//   X3  双批准并发（重试/双击）：只允许一个会员、一条成功日志
//   X3b 审批前另一流程插入同手机号但时间不同的会员 → 必须 phone_exists 且零写入
//   X4a B1 前置失败 → 三表零变化
//   X4b 设备被占用 → 整体回滚，不残留会员
//   X4c 成功日志唯一索引冲突 → 业务整体回滚（证明 B4 是原子性最后闸门）
//   X4d 失败时不得写任何 batch 外补偿日志，也不得返回成功
//   X5  路径 A 回归：时间取自会员自身、device 绑定、成功日志
//
// 运行（WSL Ubuntu-24.04，Node v24.22.2，零外部依赖）：
//   node --test tests/bind-b1-b2-exact-linkage.test.mjs
//
// 边界声明：本地 node:sqlite 只能证明本地 SQL 逻辑与 batch 回滚语义，
// 不代表 Cloudflare D1 真实行为已验证。

import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";

import { approveBindRequest } from "../functions/api/admin/bind-requests/[id].js";

const NOW = Math.floor(Date.now() / 1000);
const PHONE = "13700137000";
const DEVICE = "dev-qa-1";
// 管理员在审批弹窗里填写的起止时间（Unix 秒）
const IN_START = NOW - 120;
const IN_END = NOW + 30 * 24 * 3600;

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
    return this.db.raw.prepare(this.sql).get(...this.params) || null;
  }

  all() {
    // 与 D1 真实契约一致：D1PreparedStatement.all() 返回 { success, results, meta }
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
    this.batchCalls = 0;
  }

  prepare(sql) {
    return new Statement(this, sql);
  }

  async batch(statements) {
    this.batchCalls += 1;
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
}

function seedMember(db, overrides = {}) {
  const row = {
    device_id: null,
    vip: 1,
    start_time: IN_START,
    end_time: IN_END,
    phone: PHONE,
    ...overrides
  };
  db.exec(
    `INSERT INTO members (device_id, vip, start_time, end_time, created_at, updated_at, phone, last_seen)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0)`,
    [row.device_id, row.vip, row.start_time, row.end_time, NOW - 5000, NOW - 5000, row.phone]
  );
  return db.one("SELECT * FROM members WHERE phone = ?", [row.phone]);
}

function seedPendingRequest(db, overrides = {}) {
  const row = {
    member_id: null,
    phone: PHONE,
    device_id: DEVICE,
    status: "pending",
    start_time: null,
    end_time: null,
    approval_operation_id: null,
    created_at: NOW - 3600,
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

function approve(db, requestId, extra = {}) {
  return approveBindRequest(db, {
    requestId,
    admin: "qa-admin",
    serverTime: NOW,
    ip: null,
    startTime: IN_START,
    endTime: IN_END,
    ...extra
  });
}

const countMembers = (db) => db.one("SELECT COUNT(*) AS c FROM members").c;
const countLogs = (db, action) => (action
  ? db.one("SELECT COUNT(*) AS c FROM op_logs WHERE action = ?", [action]).c
  : db.one("SELECT COUNT(*) AS c FROM op_logs").c);
const readRequest = (db, id) => db.one("SELECT * FROM bind_requests WHERE id = ?", [id]);

// ============================================================================
// X1 / X1b：B1 插入 0 行且既有会员满足 B2 全部匹配条件 → 绝不允许误绑
// ============================================================================

test("X1 B1 插入 0 行时 B2 绝不绑定其他流程创建的既有会员", async () => {
  const db = new D1Mock();

  // 既有会员：phone 相同、device_id IS NULL、vip=1、start_time/end_time 与审批参数完全相同
  const existing = seedMember(db, {
    device_id: null,
    vip: 1,
    start_time: IN_START,
    end_time: IN_END,
    phone: PHONE
  });
  const req = seedPendingRequest(db);

  const res = await approve(db, req.id);

  const after = db.one("SELECT * FROM members WHERE id = ?", [existing.id]);
  const requestAfter = readRequest(db, req.id);

  // 1) 绝不能把既有会员绑到本设备
  assert.equal(after.device_id, null, "既有会员 device_id 必须仍为 NULL（未被误绑）");
  // 2) 既不能审批通过
  assert.notEqual(res.code, 0, "B1 插入 0 行时不允许返回成功");
  assert.equal(res.msg, "phone_exists");
  assert.equal(requestAfter.status, "pending", "申请必须仍为 pending");
  assert.equal(requestAfter.member_id, null, "申请 member_id 必须仍为 NULL");
  // 3) 不能新增会员
  assert.equal(countMembers(db), 1, "会员总数不得变化");
  // 4) 不能写成功日志
  assert.equal(countLogs(db, "approve_bind_request"), 0);
});

test("X1b 误绑失败签名逐项断言（会员数/绑定/状态/日志四要素）", async () => {
  const db = new D1Mock();
  const existing = seedMember(db, { start_time: IN_START, end_time: IN_END, phone: PHONE, device_id: null });
  const req = seedPendingRequest(db);

  const before = {
    members: countMembers(db),
    logs: countLogs(db),
    device: db.one("SELECT device_id FROM members WHERE id = ?", [existing.id]).device_id
  };

  const res = await approve(db, req.id);

  assert.deepEqual(
    {
      members: countMembers(db),
      logs: countLogs(db),
      device: db.one("SELECT device_id FROM members WHERE id = ?", [existing.id]).device_id
    },
    before,
    "会员数、日志数、既有会员绑定状态三者必须完全不变"
  );
  assert.equal(res.code, 409);
  // 返回值不得指向既有会员
  assert.equal(res.data, undefined, "失败时不得返回任何 data（尤其不得返回既有会员 id）");
});

// ============================================================================
// X2 / X2b：B1 成功创建时严格指向该行
// ============================================================================

test("X2 B1 成功时只创建一个会员，B2/B3/B4 均指向该行", async () => {
  const db = new D1Mock();
  const req = seedPendingRequest(db);

  const res = await approve(db, req.id);
  assert.equal(res.code, 0);
  assert.equal(res.msg, "approved");

  const members = db.raw.prepare("SELECT * FROM members").all();
  assert.equal(members.length, 1, "只允许创建一个会员");
  const created = members[0];
  assert.equal(created.phone, PHONE);
  assert.equal(created.device_id, DEVICE);
  assert.equal(Number(created.vip), 1);
  assert.equal(Number(created.start_time), IN_START);
  assert.equal(Number(created.end_time), IN_END);
  assert.equal(Number(created.last_seen), 0);
  assert.equal(res.data.memberId, Number(created.id));

  const requestAfter = readRequest(db, req.id);
  assert.equal(requestAfter.status, "approved");
  assert.equal(Number(requestAfter.member_id), Number(created.id));
  assert.equal(requestAfter.approval_operation_id, "approve:" + req.id);

  const log = db.one("SELECT * FROM op_logs WHERE action = 'approve_bind_request' AND result = 'success'");
  assert.ok(log);
  assert.equal(Number(log.bind_request_id), req.id);
  assert.equal(log.approval_operation_id, "approve:" + req.id);
});

test("X2b 会员已绑定同一设备时幂等收敛，不创建重复会员", async () => {
  const db = new D1Mock();
  // 同手机号会员已存在，且「已绑定到申请设备」——此时设备本来就属于该会员
  const existing = seedMember(db, { device_id: DEVICE, phone: PHONE });
  const req = seedPendingRequest(db);

  const res = await approve(db, req.id);

  assert.equal(countMembers(db), 1, "不得创建重复会员");
  assert.equal(db.one("SELECT device_id FROM members WHERE id = ?", [existing.id]).device_id, DEVICE);
  // 收敛：申请指向既有会员，或明确失败；但绝不能新增会员或改动其它会员
  if (res.code === 0) {
    assert.equal(res.data.memberId, Number(existing.id));
    assert.equal(Number(readRequest(db, req.id).member_id), Number(existing.id));
  } else {
    assert.equal(readRequest(db, req.id).status, "pending");
  }
});

// ============================================================================
// X3 / X3b：并发建档
// ============================================================================

test("X3 同一申请重复审批（双击/重试）只产生一个会员与一条成功日志", async () => {
  const db = new D1Mock();
  const req = seedPendingRequest(db);

  const first = await approve(db, req.id);
  const second = await approve(db, req.id);

  assert.equal(first.code, 0);
  assert.equal(second.code, 0);
  assert.equal(second.data.memberId, first.data.memberId, "两次必须指向同一会员");
  assert.equal(countMembers(db), 1, "不得创建两个会员");
  assert.equal(countLogs(db, "approve_bind_request"), 1, "成功日志只允许一条");
});

test("X3b 审批前另一流程插入同手机号（时间不同）会员 → phone_exists 且零写入", async () => {
  const db = new D1Mock();
  // 另一流程（如会员新增/恢复）写入同手机号会员，但有效期与本次审批参数不同
  const other = seedMember(db, {
    device_id: null,
    vip: 1,
    start_time: NOW - 5000,
    end_time: NOW + 86400,
    phone: PHONE
  });
  const req = seedPendingRequest(db);

  const res = await approve(db, req.id);

  assert.equal(res.code, 409);
  assert.equal(res.msg, "phone_exists");
  assert.equal(countMembers(db), 1);
  assert.equal(db.one("SELECT device_id FROM members WHERE id = ?", [other.id]).device_id, null);
  assert.equal(readRequest(db, req.id).status, "pending");
  assert.equal(countLogs(db, "approve_bind_request"), 0);
  // 另一流程的会员有效期不得被本次审批改写
  const after = db.one("SELECT * FROM members WHERE id = ?", [other.id]);
  assert.equal(Number(after.start_time), NOW - 5000);
  assert.equal(Number(after.end_time), NOW + 86400);
});

// ============================================================================
// X4：中途失败必须整体回滚
// ============================================================================

test("X4a B1 前置条件失败（手机号已建档）→ 三表零变化", async () => {
  const db = new D1Mock();
  seedMember(db, { start_time: NOW - 9000, end_time: NOW + 7200, phone: PHONE });
  const req = seedPendingRequest(db);
  const before = { members: countMembers(db), logs: countLogs(db) };

  const res = await approve(db, req.id);

  assert.equal(res.code, 409);
  assert.equal(countMembers(db), before.members);
  assert.equal(countLogs(db), before.logs);
  assert.equal(readRequest(db, req.id).status, "pending");
});

test("X4b 设备已被其它会员占用 → 整体回滚，不残留任何会员", async () => {
  const db = new D1Mock();
  seedMember(db, { device_id: DEVICE, phone: "13700137001" });
  const req = seedPendingRequest(db, { phone: PHONE, device_id: DEVICE });
  const before = countMembers(db);

  const res = await approve(db, req.id);

  assert.equal(res.code, 409);
  assert.equal(res.msg, "device_taken");
  assert.equal(countMembers(db), before, "不得残留本次插入的会员");
  assert.equal(db.one("SELECT COUNT(*) AS c FROM members WHERE phone = ?", [PHONE]).c, 0);
  assert.equal(readRequest(db, req.id).status, "pending");
  assert.equal(countLogs(db, "approve_bind_request"), 0);
});

test("X4c 成功日志唯一键冲突 → 业务整体回滚（B4 是原子性最后闸门）", async () => {
  const db = new D1Mock();
  const req = seedPendingRequest(db);
  // 预先占用该申请的操作 token，使 B4 的 INSERT 触发唯一索引冲突
  db.exec(
    `INSERT INTO op_logs (created_at, admin, action, target, detail, result, ip, bind_request_id, approval_operation_id)
     VALUES (?, 'x', 'approve_bind_request', NULL, 'pre-occupied token', 'success', NULL, NULL, ?)`,
    [NOW - 10, "approve:" + req.id]
  );
  const before = { members: countMembers(db), logs: countLogs(db) };

  const res = await approve(db, req.id);

  assert.notEqual(res.code, 0, "日志写入失败时绝不能返回成功");
  assert.equal(countMembers(db), before.members, "会员必须被回滚");
  assert.equal(countLogs(db), before.logs, "不得新增日志行");
  assert.equal(readRequest(db, req.id).status, "pending", "申请必须回滚为 pending");
  assert.equal(readRequest(db, req.id).member_id, null);
});

test("X4d 失败路径不写 batch 外补偿日志，也不返回成功", async () => {
  const db = new D1Mock();
  seedMember(db, { start_time: IN_START, end_time: IN_END, phone: PHONE, device_id: null });
  const req = seedPendingRequest(db);

  const res = await approve(db, req.id);

  assert.notEqual(res.code, 0);
  // approveBindRequest 自身不得写任何日志（失败日志由 HTTP 层负责）
  assert.equal(countLogs(db), 0, "业务层失败时不得写任何日志");
  // 只允许一次 batch 调用，不存在第二次补偿写
  assert.equal(db.batchCalls, 1, "失败后不得再发起第二个 batch 做补偿");
});

// ============================================================================
// X5：路径 A 回归
// ============================================================================

test("X5 路径 A 回归：时间取自会员自身、绑定设备、写成功日志", async () => {
  const db = new D1Mock();
  const member = seedMember(db, {
    device_id: null,
    vip: 1,
    start_time: NOW - 3600,
    end_time: NOW + 7 * 24 * 3600,
    phone: PHONE
  });
  const req = seedPendingRequest(db, { member_id: member.id, phone: PHONE, device_id: DEVICE });

  // 路径 A 即便传了外部时间也必须忽略
  const res = await approve(db, req.id, { startTime: NOW - 5, endTime: NOW + 5 });

  assert.equal(res.code, 0);
  assert.equal(res.data.memberId, Number(member.id));
  assert.equal(countMembers(db), 1, "路径 A 不得新建会员");

  const bound = db.one("SELECT * FROM members WHERE id = ?", [member.id]);
  assert.equal(bound.device_id, DEVICE);
  assert.equal(Number(bound.start_time), NOW - 3600, "会员有效期不得被审批参数改写");
  assert.equal(Number(bound.end_time), NOW + 7 * 24 * 3600);

  const requestAfter = readRequest(db, req.id);
  assert.equal(requestAfter.status, "approved");
  assert.equal(Number(requestAfter.start_time), NOW - 3600);
  assert.equal(Number(requestAfter.end_time), NOW + 7 * 24 * 3600);
  assert.equal(countLogs(db, "approve_bind_request"), 1);
});
