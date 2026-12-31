// PATCH /api/admin/bind-requests/:id  处理设备绑定申请
//   action: "approve" → 原子绑定会员设备并把申请置为 approved
//   action: "reject"  → 只把申请置为 rejected，绝不修改 members
//
// 原子性说明（C3-2B R2）：
// 1. 会员更新、申请状态更新、成功日志 INSERT 必须在同一个 D1 db.batch() 中；
// 2. 业务 UPDATE 全部带状态/会员/时间/设备条件；
// 3. 成功日志使用 CASE 断言：只有业务状态和确定性 token 均正确时才得到非 NULL action，
//    否则向 NOT NULL 的 op_logs.action 插入 NULL，使整个 batch 回滚；
// 4. 不依赖 batch 外 meta.changes 检查，也不执行 batch 外补偿 DML；
// 5. 幂等识别是只读操作，必须先于 pending 状态判断后的 409。

import { jsonResponse, errorResponse, methodNotAllowed } from "../../../_lib/response.js";
import { checkAdminAuth } from "../../../_lib/auth.js";
import {
  writeOpLog,
  getClientIp,
  prepareApproveSuccessLog,
  prepareRejectSuccessLog
} from "../../../_lib/log.js";

const MAX_DEVICE_ID_LEN = 128;

// 管理员为未建档申请填写会员起止时间时，只接受「Unix 秒」整数。
// 上界取 2100-01-01T00:00:00Z：超出即判定为毫秒或非法时间，避免写入荒谬有效期。
const MAX_TIMESTAMP_SECONDS = 4102444800;

const REQUEST_COLUMNS =
  "id, member_id, phone, device_id, status, start_time, end_time, " +
  "approval_operation_id, created_at, expires_at, processed_at, processed_by";
const MEMBER_COLUMNS = "id, phone, device_id, vip, start_time, end_time";

function isConstraintError(err) {
  const msg = String(err && err.message ? err.message : err);
  return /(?:UNIQUE|NOT NULL|CHECK|FOREIGN KEY|constraint failed)/i.test(msg);
}

function isUniqueConstraintError(err) {
  const msg = String(err && err.message ? err.message : err);
  return /UNIQUE constraint failed/i.test(msg);
}

function maskPhone(phone) {
  const v = typeof phone === "string" ? phone : "";
  if (v.length < 7) return "***";
  return v.slice(0, 3) + "****" + v.slice(-4);
}

function maskDeviceId(deviceId) {
  const v = typeof deviceId === "string" ? deviceId : "";
  if (v.length <= 8) return "***";
  return v.slice(0, 4) + "***" + v.slice(-4);
}

async function readRequest(db, id) {
  return db
    .prepare(`SELECT ${REQUEST_COLUMNS} FROM bind_requests WHERE id = ? LIMIT 1`)
    .bind(id)
    .first();
}

async function readMember(db, id) {
  return db
    .prepare(`SELECT ${MEMBER_COLUMNS} FROM members WHERE id = ? LIMIT 1`)
    .bind(id)
    .first();
}

// 严格解析 Unix 秒：只接受 JSON 数字形式的整数。
// 字符串、浮点数、NaN/Infinity、毫秒时间戳（13 位）、0 与负数一律判定为非法。
// 返回值：null = 未提供；-1 = 提供了但非法；正数 = 合法 Unix 秒。
function parseUnixSeconds(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number") return -1;
  if (!Number.isFinite(value) || !Number.isInteger(value)) return -1;
  if (value <= 0 || value > MAX_TIMESTAMP_SECONDS) return -1;
  return value;
}

// 未建档申请审批失败的只读归因：审批过程中可能被并发建档或设备被抢占。
async function diagnoseUnregisteredApproveFailure(db, request) {
  const byPhone = await db
    .prepare("SELECT id, device_id FROM members WHERE phone = ? LIMIT 1")
    .bind(request.phone)
    .first();
  if (byPhone) {
    if (byPhone.device_id != null && byPhone.device_id !== "") return "device_taken";
    return "phone_exists";
  }

  const byDevice = await db
    .prepare("SELECT id FROM members WHERE device_id = ? AND device_id IS NOT NULL LIMIT 1")
    .bind(request.device_id)
    .first();
  if (byDevice) return "device_taken";

  return "bind_conflict";
}

// 只读失败原因定位；允许 start_time > now 的未来会员提前绑定。
async function diagnoseApproveFailure(db, request, serverTime) {
  const member = await readMember(db, request.member_id);
  if (!member) return "member_not_found";
  if (member.phone !== request.phone) return "phone_mismatch";
  if (Number(member.vip) !== 1) return "member_disabled";
  if (Number(member.end_time) < serverTime) return "member_expired";
  if (member.device_id != null && member.device_id !== "") return "member_already_bound";
  return "bind_conflict";
}

// 未建档申请的审批批次（B1→B3，顺序不可调整）：
//   B1 建会员**并**绑定 device_id（单条 INSERT，绝不 UPDATE 既有会员行）
//   B2 回填 member_id + 申请置 approved + 写入管理员给定的起止时间
//   B3 成功日志（CASE 断言不满足时插入 NULL 触发约束错误，令整个 batch 回滚）
//
// A7-5.3-6 严格行关联说明（历史缺陷修复）：
//   修复前为「B1 建会员(device_id=NULL) → B2 按 phone+vip+start_time+end_time 条件 UPDATE 绑定」，
//   该条件全部是可重复的业务字段，无法证明绑定的是本次刚插入的那一行：
//   若手机号在提交申请后、审批前被另一流程建档，且其 vip=1、device_id IS NULL、
//   start_time/end_time 恰好等于本次审批参数，则 B1 插入 0 行、B2 仍会命中并绑定该既有会员，
//   B3 随即将申请置 approved，B4 还会写出成功日志 —— 即"零建档但审批通过"的静默误绑。
//   修复方式：把「建会员」与「绑定设备」合并进同一条 INSERT-SELECT。
//   这样批次内**不存在任何对既有 members 行的 UPDATE**，唯一被写入的会员行就是该 INSERT 自己
//   产生的那一行（phone 由 idx_members_phone UNIQUE 唯一确定，device_id 由列级 UNIQUE 兜底），
//   因此"B2 只能绑定 B1 创建的行"退化为结构性事实，不再依赖字段比对。
//   同时保留 device 占用前置守卫，使冲突仍走既有的 device_taken 归因分支。
// 每一步都带前置条件，任一环节被并发打破都会让后续断言失败并整体回滚，
// 因此不存在"建了会员但申请没批"或"绑定成功但日志缺失"的中间态。
function buildUnregisteredApproveStatements(db, opts) {
  return [
    // B1：创建会员并同时绑定设备。
    // 只有申请仍为 pending/未过期/member_id 仍为 NULL、该手机号确实未建档、且该设备未被占用时才插入。
    db.prepare(`
      INSERT INTO members (
        phone, device_id, vip, start_time, end_time, created_at, updated_at, last_seen
      )
      SELECT r.phone, ?, 1, ?, ?, ?, ?, 0
      FROM bind_requests r
      WHERE r.id = ?
        AND r.status = 'pending'
        AND r.expires_at > ?
        AND r.member_id IS NULL
        AND r.phone = ?
        AND r.device_id = ?
        AND NOT EXISTS (
            SELECT 1 FROM members m WHERE m.phone = r.phone
        )
        AND NOT EXISTS (
            SELECT 1 FROM members b
            WHERE b.device_id = ? AND b.device_id IS NOT NULL
        )
    `).bind(
      opts.deviceId,
      opts.memberStart, opts.memberEnd, opts.serverTime, opts.serverTime,
      opts.requestId, opts.serverTime, opts.phone, opts.deviceId,
      opts.deviceId
    ),

    // B2：回填 member_id 并把申请置为 approved；EXISTS 保证会员已按本次参数绑定到该设备。
    db.prepare(`
      UPDATE bind_requests
      SET status = 'approved',
          member_id = (
            SELECT m.id FROM members m
            WHERE m.phone = bind_requests.phone
              AND m.device_id = bind_requests.device_id
              AND m.vip = 1
              AND m.start_time = ?
              AND m.end_time = ?
            LIMIT 1
          ),
          start_time = ?,
          end_time = ?,
          processed_at = ?,
          processed_by = ?,
          approval_operation_id = ?
      WHERE id = ?
        AND status = 'pending'
        AND expires_at > ?
        AND member_id IS NULL
        AND phone = ?
        AND device_id = ?
        AND EXISTS (
            SELECT 1 FROM members m
            WHERE m.phone = bind_requests.phone
              AND m.device_id = bind_requests.device_id
              AND m.vip = 1
              AND m.start_time = ?
              AND m.end_time = ?
        )
    `).bind(
      opts.memberStart, opts.memberEnd,
      opts.memberStart, opts.memberEnd,
      opts.serverTime, opts.admin, opts.approveToken,
      opts.requestId, opts.serverTime, opts.phone, opts.deviceId,
      opts.memberStart, opts.memberEnd
    ),

    // B3：与路径 A 共用同一成功日志断言。
    prepareApproveSuccessLog(db, {
      createdAt: opts.serverTime,
      admin: opts.admin,
      target: opts.target,
      detail: opts.detail,
      ip: opts.ip,
      requestId: opts.requestId,
      deviceId: opts.deviceId
    })
  ];
}

function approveData(request) {
  return {
    requestId: request.id,
    memberId: request.member_id,
    phone: request.phone,
    deviceId: request.device_id,
    approvalOperationId: request.approval_operation_id || "approve:" + request.id
  };
}

function rejectData(request) {
  return {
    requestId: request.id,
    memberId: request.member_id,
    phone: request.phone,
    approvalOperationId: request.approval_operation_id || "reject:" + request.id
  };
}

// 终态只读幂等识别。新 token 与历史 legacy token 必须严格区分。
function terminalActionResult(request, action) {
  if (!request || request.status === "pending") return null;

  const approveToken = "approve:" + request.id;
  const rejectToken = "reject:" + request.id;

  if (request.status === "approved" && action === "approve" &&
      request.approval_operation_id === approveToken) {
    return { code: 0, msg: "approved", data: approveData(request) };
  }

  if (request.status === "rejected" && action === "reject" &&
      request.approval_operation_id === rejectToken) {
    return { code: 0, msg: "rejected", data: rejectData(request) };
  }

  // 包括：legacy-approved/rejected、相反操作、token 不匹配、expired 等。
  return { code: 409, msg: "request_not_pending" };
}

// 管理员确认绑定（导出以便隔离测试直接调用业务逻辑，不绕过 HTTP 层鉴权）
export async function approveBindRequest(db, opts) {
  const options = opts && typeof opts === "object" ? opts : {};
  const requestId = Number(options.requestId);
  const admin = typeof options.admin === "string" && options.admin ? options.admin : "unknown";
  const serverTime = typeof options.serverTime === "number" ? options.serverTime : Math.floor(Date.now() / 1000);

  if (!Number.isInteger(requestId) || requestId <= 0) {
    return { code: 400, msg: "invalid_request_id" };
  }

  const request = await readRequest(db, requestId);
  if (!request) return { code: 404, msg: "request_not_found" };

  if (request.status !== "pending") {
    return terminalActionResult(request, "approve");
  }

  // 未建档申请（member_id IS NULL）：会员档案与有效期必须由管理员在本次审批中给出。
  // 校验全部在任何写库动作之前完成，缺失/非法一律 400 且零写入。
  const unregistered = request.member_id == null;
  let memberStart = 0;
  let memberEnd = 0;
  if (unregistered) {
    const start = parseUnixSeconds(options.startTime);
    const end = parseUnixSeconds(options.endTime);
    if (start === null || end === null) {
      return { code: 400, msg: "missing_member_time" };
    }
    // 非法格式（字符串/浮点/毫秒/NaN）、起止顺序颠倒、结束时间已过期，全部拒绝
    if (start === -1 || end === -1) {
      return { code: 400, msg: "invalid_member_time" };
    }
    if (end <= start || end <= serverTime) {
      return { code: 400, msg: "invalid_member_time" };
    }
    memberStart = start;
    memberEnd = end;
  }

  const expiresAt = Number(request.expires_at) || 0;
  if (expiresAt <= serverTime) {
    // 惰性落库：只影响本条申请，不影响其它记录。仍不写成功日志。
    await db
      .prepare(`
        UPDATE bind_requests
        SET status = 'expired', processed_at = ?, processed_by = ?
        WHERE id = ? AND status = 'pending' AND expires_at <= ?
      `)
      .bind(serverTime, admin, requestId, serverTime)
      .run();
    return { code: 409, msg: "request_expired" };
  }

  const deviceId = String(request.device_id || "");
  if (!deviceId || deviceId.length > MAX_DEVICE_ID_LEN) {
    return { code: 400, msg: "invalid_device" };
  }

  const target = maskPhone(request.phone);
  const detail =
    "#req" + requestId +
    (unregistered ? " member=unregistered" : " member#" + request.member_id) +
    " device=" + maskDeviceId(deviceId);
  const approveToken = "approve:" + requestId;

  try {
    await db.batch(unregistered
      ? buildUnregisteredApproveStatements(db, {
          requestId: requestId,
          phone: request.phone,
          deviceId: deviceId,
          memberStart: memberStart,
          memberEnd: memberEnd,
          serverTime: serverTime,
          admin: admin,
          approveToken: approveToken,
          target: target,
          detail: detail,
          ip: options.ip != null ? options.ip : null
        })
      : [
          // A1：会员条件绑定。device_id 必须仍为 SQL NULL；允许未来开始但未过期会员。
          db.prepare(`
            UPDATE members
            SET device_id = ?, updated_at = ?
            WHERE id = ?
              AND phone = ?
              AND device_id IS NULL
              AND vip = 1
              AND start_time > 0
              AND end_time >= ?
          `).bind(deviceId, serverTime, request.member_id, request.phone, serverTime),

          // A2：只有 pending 且未过期的申请可以转换；EXISTS 再次验证会员和本设备条件。
          db.prepare(`
            UPDATE bind_requests
            SET status = 'approved',
                processed_at = ?,
                processed_by = ?,
                start_time = (
                  SELECT start_time FROM members WHERE id = bind_requests.member_id
                ),
                end_time = (
                  SELECT end_time FROM members WHERE id = bind_requests.member_id
                ),
                approval_operation_id = ?
            WHERE id = ?
              AND status = 'pending'
              AND expires_at > ?
              AND member_id = ?
              AND phone = ?
              AND EXISTS (
                  SELECT 1
                  FROM members m
                  WHERE m.id = bind_requests.member_id
                    AND m.phone = bind_requests.phone
                    AND m.device_id = ?
                    AND m.vip = 1
                    AND m.start_time > 0
                    AND m.end_time >= ?
              )
          `).bind(
            serverTime, admin, approveToken,
            requestId, serverTime, request.member_id, request.phone,
            deviceId, serverTime
          ),

          // A3：业务状态/token 不匹配时向 NOT NULL action 插入 NULL，batch 整体回滚。
          prepareApproveSuccessLog(db, {
            createdAt: serverTime,
            admin: admin,
            target: target,
            detail: detail,
            ip: options.ip != null ? options.ip : null,
            requestId: requestId,
            deviceId: deviceId
          })
        ]);
  } catch (e) {
    // 并发窗口或业务条件失败：只读识别终态，绝不执行补偿 DML。
    const current = await readRequest(db, requestId);
    const terminal = terminalActionResult(current, "approve");
    if (terminal) return terminal;

    if ((isUniqueConstraintError(e) || isConstraintError(e)) && current && current.status === "pending") {
      const reason = current.member_id == null
        ? await diagnoseUnregisteredApproveFailure(db, current)
        : await diagnoseApproveFailure(db, current, serverTime);
      return { code: 409, msg: reason === "member_already_bound" ? "device_taken" : reason };
    }

    if (isConstraintError(e)) {
      return { code: 409, msg: "request_not_pending" };
    }

    throw e;
  }

  const updated = await readRequest(db, requestId);
  return {
    code: 0,
    msg: "approved",
    data: approveData(updated || request)
  };
}

// 管理员拒绝申请：只写 bind_requests，绝不修改 members。
export async function rejectBindRequest(db, opts) {
  const options = opts && typeof opts === "object" ? opts : {};
  const requestId = Number(options.requestId);
  const admin = typeof options.admin === "string" && options.admin ? options.admin : "unknown";
  const serverTime = typeof options.serverTime === "number" ? options.serverTime : Math.floor(Date.now() / 1000);

  if (!Number.isInteger(requestId) || requestId <= 0) {
    return { code: 400, msg: "invalid_request_id" };
  }

  const request = await readRequest(db, requestId);
  if (!request) return { code: 404, msg: "request_not_found" };

  if (request.status !== "pending") {
    return terminalActionResult(request, "reject");
  }

  const detail = "#req" + requestId + " member#" + request.member_id;
  const rejectToken = "reject:" + requestId;

  try {
    await db.batch([
      // R1：仅 pending -> rejected，并写入确定性 token。
      db.prepare(`
        UPDATE bind_requests
        SET status = 'rejected',
            processed_at = ?,
            processed_by = ?,
            approval_operation_id = ?
        WHERE id = ? AND status = 'pending'
      `).bind(serverTime, admin, rejectToken, requestId),

      // R2：只有 rejected 状态和 reject token 匹配时才能写成功日志。
      prepareRejectSuccessLog(db, {
        createdAt: serverTime,
        admin: admin,
        target: maskPhone(request.phone),
        detail: detail,
        ip: options.ip != null ? options.ip : null,
        requestId: requestId
      })
    ]);
  } catch (e) {
    const current = await readRequest(db, requestId);
    const terminal = terminalActionResult(current, "reject");
    if (terminal) return terminal;
    if (isConstraintError(e)) {
      return { code: 409, msg: "request_not_pending" };
    }
    throw e;
  }

  const updated = await readRequest(db, requestId);
  return {
    code: 0,
    msg: "rejected",
    data: rejectData(updated || request)
  };
}

export async function onRequestPatch(context) {
  const serverTime = Math.floor(Date.now() / 1000);

  const authError = await checkAdminAuth(context);
  if (authError) return authError;

  const db = context.env.MEMBERS_DB;
  if (!db) {
    return errorResponse(500, "MEMBERS_DB not configured", 500);
  }

  const url = new URL(context.request.url);
  // Pages 路由把 :id 放在 params 中
  const params = context.params || {};
  const rawId = params.id != null ? params.id : url.pathname.split("/").filter(Boolean).pop();
  const requestId = Number.parseInt(rawId, 10);
  if (!Number.isFinite(requestId) || requestId <= 0) {
    return jsonResponse({ code: 400, msg: "invalid_request_id", serverTime: serverTime }, 400);
  }

  let body;
  try {
    body = await context.request.json();
  } catch (_e) {
    return jsonResponse({ code: 400, msg: "invalid_json", serverTime: serverTime }, 400);
  }
  const action = body && typeof body.action === "string" ? body.action : "";

  const admin = context.data && context.data.admin === "string" ? context.data.admin : "unknown";
  const ip = getClientIp(context.request);

  try {
    if (action === "approve") {
      const result = await approveBindRequest(db, {
        requestId: requestId,
        admin: admin,
        serverTime: serverTime,
        ip: ip,
        // 未建档申请必须由管理员提供会员起止时间（Unix 秒），缺失时由业务层返回 400
        startTime: body ? body.startTime : undefined,
        endTime: body ? body.endTime : undefined
      });
      if (result.code !== 0) {
        // 失败日志不改变原错误响应；幂等成功 code=0 不会进入这里，也不会补成功日志。
        await writeOpLog(db, {
          admin: admin,
          action: "approve_bind_request",
          target: null,
          detail: "#req" + requestId + " result=" + result.msg,
          result: "failed",
          ip: ip
        });
        const httpStatus = result.code === 404 ? 404 : result.code === 400 ? 400 : result.code === 500 ? 500 : 409;
        return jsonResponse({ code: result.code, msg: result.msg, serverTime: serverTime }, httpStatus);
      }

      // 成功日志已经在 approveBindRequest 的同一个 D1 batch 中写入。
      return jsonResponse({
        code: 0,
        msg: "approved",
        data: {
          requestId: result.data.requestId,
          memberId: result.data.memberId,
          phone: result.data.phone,
          deviceId: result.data.deviceId,
          approvalOperationId: result.data.approvalOperationId
        },
        serverTime: serverTime
      }, 200);
    }

    if (action === "reject") {
      const result = await rejectBindRequest(db, {
        requestId: requestId,
        admin: admin,
        serverTime: serverTime,
        ip: ip
      });
      if (result.code !== 0) {
        await writeOpLog(db, {
          admin: admin,
          action: "reject_bind_request",
          target: null,
          detail: "#req" + requestId + " result=" + result.msg,
          result: "failed",
          ip: ip
        });
        const httpStatus = result.code === 404 ? 404 : result.code === 400 ? 400 : result.code === 500 ? 500 : 409;
        return jsonResponse({ code: result.code, msg: result.msg, serverTime: serverTime }, httpStatus);
      }

      // 成功日志已经在 rejectBindRequest 的同一个 D1 batch 中写入。
      return jsonResponse({
        code: 0,
        msg: "rejected",
        data: {
          requestId: result.data.requestId,
          memberId: result.data.memberId,
          phone: result.data.phone,
          approvalOperationId: result.data.approvalOperationId
        },
        serverTime: serverTime
      }, 200);
    }

    return jsonResponse({ code: 400, msg: "invalid_action", serverTime: serverTime }, 400);
  } catch (e) {
    console.error("[admin/bind-requests] action failed: " + (e && e.message ? e.message : e));
    return jsonResponse({ code: 500, msg: "bind_request_action_failed", serverTime: serverTime }, 500);
  }
}

export async function onRequest(context) {
  if (context.request.method === "PATCH") return onRequestPatch(context);
  // 与 members.js / logs.js 保持一致：/api/admin/* 的所有入口都先鉴权，再返回 405
  const authError = await checkAdminAuth(context);
  if (authError) return authError;
  return methodNotAllowed();
}
