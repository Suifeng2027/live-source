// PATCH /api/admin/bind-requests/:id  处理设备绑定申请
//   action: "approve" → 原子绑定会员设备并把申请置为 approved
//   action: "reject"  → 只把申请置为 rejected，绝不修改 members
//
// 原子性说明（本阶段核心要求）：
// 1. 不使用"先 SELECT 判定、再分开 UPDATE"的写法；
// 2. 会员绑定与申请状态更新放在**同一个 D1 batch** 中，两条语句都带条件；
// 3. 两条语句都校验 meta.changes；
// 4. 唯一约束冲突（设备已被占用）会让整个 batch 抛错并由 D1 回滚，天然不产生半成品；
// 5. 出现"一条生效、另一条 0 行"时执行**定向补偿**，把已生效的一方还原；
// 6. 只有业务真正成功后才写成功日志，失败分支只写失败日志且不影响原错误响应。

import { jsonResponse, errorResponse, methodNotAllowed } from "../../../_lib/response.js";
import { checkAdminAuth } from "../../../_lib/auth.js";
import { writeOpLog, getClientIp } from "../../../_lib/log.js";

const MAX_DEVICE_ID_LEN = 128;

const REQUEST_COLUMNS = "id, member_id, phone, device_id, status, created_at, expires_at, processed_at, processed_by";
const MEMBER_COLUMNS = "id, phone, device_id, vip, start_time, end_time";

function changedOneRow(result) {
  return !!(result && result.meta && Number(result.meta.changes) === 1);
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

function logWarnExtras(logResult) {
  return logResult && logResult.ok === false ? { logWarning: true } : {};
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

// 失败原因定位（只读，用于给出可操作的错误码）
async function diagnoseApproveFailure(db, request, serverTime) {
  const member = await readMember(db, request.member_id);
  if (!member) return "member_not_found";
  if (member.phone !== request.phone) return "phone_mismatch";
  if (Number(member.vip) !== 1) return "member_disabled";
  if (Number(member.start_time) > serverTime) return "member_not_started";
  if (Number(member.end_time) < serverTime) return "member_expired";
  if (member.device_id != null && member.device_id !== "") return "member_already_bound";
  return "bind_conflict";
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
  if (request.status !== "pending") return { code: 409, msg: "request_not_pending" };

  const expiresAt = Number(request.expires_at) || 0;
  if (expiresAt <= serverTime) {
    // 惰性落库：只影响本条申请，不影响其它记录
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

  let batchResults;
  try {
    batchResults = await db.batch([
      // ① 会员条件绑定：必须是该申请的会员、手机号一致、未绑定、有效期内
      db.prepare(`
        UPDATE members
        SET device_id = ?, updated_at = ?
        WHERE id = (SELECT member_id FROM bind_requests WHERE id = ?)
          AND phone = (SELECT phone FROM bind_requests WHERE id = ?)
          AND device_id IS NULL
          AND vip = 1
          AND start_time <= ?
          AND end_time >= ?
      `).bind(deviceId, serverTime, requestId, requestId, serverTime, serverTime),
      // ② 申请条件更新：仍是 pending 且未过期
      db.prepare(`
        UPDATE bind_requests
        SET status = 'approved', processed_at = ?, processed_by = ?
        WHERE id = ? AND status = 'pending' AND expires_at > ?
      `).bind(serverTime, admin, requestId, serverTime)
    ]);
  } catch (e) {
    // 唯一约束（设备已被其他会员占用）会让整个 batch 回滚，不会产生半成品
    if (isUniqueConstraintError(e)) {
      return { code: 409, msg: "device_taken" };
    }
    throw e;
  }

  const memberOk = changedOneRow(batchResults && batchResults[0]);
  const requestOk = changedOneRow(batchResults && batchResults[1]);

  if (memberOk && requestOk) {
    const member = await readMember(db, request.member_id);
    return {
      code: 0,
      msg: "approved",
      data: {
        requestId: requestId,
        memberId: request.member_id,
        deviceId: deviceId,
        phone: request.phone,
        memberStatusDeviceId: member ? member.device_id : null
      }
    };
  }

  // 补偿：只有一方生效时，把已生效的一方还原
  if (requestOk && !memberOk) {
    await db
      .prepare(`
        UPDATE bind_requests
        SET status = 'pending', processed_at = NULL, processed_by = NULL
        WHERE id = ? AND status = 'approved' AND processed_by = ?
      `)
      .bind(requestId, admin)
      .run();
  } else if (memberOk && !requestOk) {
    await db
      .prepare(`
        UPDATE members
        SET device_id = NULL, updated_at = ?
        WHERE id = ? AND device_id = ?
      `)
      .bind(serverTime, request.member_id, deviceId)
      .run();
  }

  const reason = await diagnoseApproveFailure(db, request, serverTime);
  return { code: 409, msg: reason };
}

// 管理员拒绝申请：只写 bind_requests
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
  if (request.status !== "pending") return { code: 409, msg: "request_not_pending" };

  const result = await db
    .prepare(`
      UPDATE bind_requests
      SET status = 'rejected', processed_at = ?, processed_by = ?
      WHERE id = ? AND status = 'pending'
    `)
    .bind(serverTime, admin, requestId)
    .run();

  if (!changedOneRow(result)) {
    return { code: 409, msg: "request_not_pending" };
  }

  return {
    code: 0,
    msg: "rejected",
    data: { requestId: requestId, memberId: request.member_id, phone: request.phone }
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

  const admin = context.data && typeof context.data.admin === "string" ? context.data.admin : "unknown";
  const ip = getClientIp(context.request);

  try {
    if (action === "approve") {
      const result = await approveBindRequest(db, { requestId: requestId, admin: admin, serverTime: serverTime });
      if (result.code !== 0) {
        // 失败日志不改变原错误响应
        await writeOpLog(db, {
          admin: admin,
          action: "approve_bind_request",
          target: null,
          detail: "#req" + requestId + " result=" + result.msg,
          result: "failed",
          ip: ip
        });
        return jsonResponse({ code: result.code, msg: result.msg, serverTime: serverTime }, result.code === 404 ? 404 : result.code === 400 ? 400 : 409);
      }

      const logResult = await writeOpLog(db, {
        admin: admin,
        action: "approve_bind_request",
        target: maskPhone(result.data.phone),
        detail: "#req" + requestId + " member#" + result.data.memberId + " device=" + maskDeviceId(result.data.deviceId),
        result: "success",
        ip: ip
      });

      return jsonResponse({
        code: 0,
        msg: "approved",
        data: {
          requestId: requestId,
          memberId: result.data.memberId,
          phone: result.data.phone,
          deviceId: result.data.deviceId
        },
        serverTime: serverTime,
        ...logWarnExtras(logResult)
      }, 200);
    }

    if (action === "reject") {
      const result = await rejectBindRequest(db, { requestId: requestId, admin: admin, serverTime: serverTime });
      if (result.code !== 0) {
        await writeOpLog(db, {
          admin: admin,
          action: "reject_bind_request",
          target: null,
          detail: "#req" + requestId + " result=" + result.msg,
          result: "failed",
          ip: ip
        });
        return jsonResponse({ code: result.code, msg: result.msg, serverTime: serverTime }, result.code === 404 ? 404 : result.code === 400 ? 400 : 409);
      }

      const logResult = await writeOpLog(db, {
        admin: admin,
        action: "reject_bind_request",
        target: maskPhone(result.data.phone),
        detail: "#req" + requestId + " member#" + result.data.memberId,
        result: "success",
        ip: ip
      });

      return jsonResponse({
        code: 0,
        msg: "rejected",
        data: { requestId: requestId, memberId: result.data.memberId, phone: result.data.phone },
        serverTime: serverTime,
        ...logWarnExtras(logResult)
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
  return methodNotAllowed();
}
