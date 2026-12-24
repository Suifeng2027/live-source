// GET   /api/admin/members/:id  会员详情
// PATCH /api/admin/members/:id  修改会员（续费/停用/恢复/改手机号/绑定换绑/解绑）

import { jsonResponse, errorResponse, methodNotAllowed } from "../../../_lib/response.js";
import { checkAdminAuth } from "../../../_lib/auth.js";
import { writeOpLog, getClientIp } from "../../../_lib/log.js";

const DAY = 86400;
const PHONE_RE = /^1[3-9][0-9]{9}$/;
const MAX_DAYS = 3650;
const MAX_DEVICE_ID_LEN = 128;

const MEMBER_COLUMNS =
  "id, phone, device_id, vip, start_time, end_time, last_seen, created_at, updated_at";

// action → op_logs.action 映射（日志沿用既有下划线命名，异常分支也不能写成驼峰）
const LOG_ACTION = {
  renew: "renew",
  disable: "disable",
  restore: "restore",
  editPhone: "edit_phone",
  editDevice: "edit_device",
  unbindDevice: "unbind_device"
};

// 状态计算：必须与 members.js / check.js 判定顺序逐条一致
// 未绑定优先：device_id 为 NULL 表示该会员还没有设备
function computeStatus(deviceId, vip, startTime, endTime, serverTime) {
  if (deviceId == null || deviceId === "") return "unbound";
  if (Number(vip) !== 1) return "disabled";
  if (startTime <= 0 || endTime <= 0) return "disabled";
  if (startTime > serverTime) return "not_started";
  if (endTime < serverTime) return "expired";
  const daysLeft = Math.ceil((endTime - serverTime) / DAY);
  if (daysLeft <= 30) return "expiring";
  return "active";
}

// 未绑定一律 device_id IS NULL，读取侧统一归一为 null（不返回空串）
function normalizeDeviceId(value) {
  if (value == null) return null;
  const deviceId = String(value);
  return deviceId === "" ? null : deviceId;
}

function mapRow(row, serverTime) {
  const startTime = Number(row.start_time) || 0;
  const endTime = Number(row.end_time) || 0;
  const vip = Number(row.vip);
  const deviceId = normalizeDeviceId(row.device_id);
  return {
    id: row.id,
    phone: row.phone,
    deviceId: deviceId,
    bound: deviceId !== null,
    vip,
    startTime,
    endTime,
    lastSeen: Number(row.last_seen) || 0,
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
    status: computeStatus(deviceId, vip, startTime, endTime, serverTime),
    daysLeft: Math.ceil((endTime - serverTime) / DAY)
  };
}

function isUniqueConstraintError(err) {
  const msg = String(err && err.message ? err.message : err);
  return /UNIQUE constraint failed/i.test(msg) ||
    (err && err.cause && /UNIQUE/i.test(String(err.cause.message || "")));
}

// 日志 detail 统一携带会员 ID，满足"日志至少包含会员 ID"的审计要求
function withMemberId(id, text) {
  const prefix = "#" + id;
  return text ? prefix + " " + text : prefix;
}

async function readMember(db, id) {
  return db
    .prepare(`SELECT ${MEMBER_COLUMNS} FROM members WHERE id = ? LIMIT 1`)
    .bind(id)
    .first();
}

// D1 的 UPDATE 结果必须校验影响行数：0 行代表"执行成功但什么都没改"，
// 绝不能当成成功返回
function changedOneRow(result) {
  return !!(result && result.meta && Number(result.meta.changes) === 1);
}

// 日志写入失败时，仅在**业务成功**的响应中附加布尔告警字段（logWarning），
// 不改变 code / msg / data 语义，也不暴露任何数据库错误细节；
// 业务失败响应一律保持完全兼容，不附加该字段
function logWarnExtras(logResult) {
  return logResult && logResult.ok === false ? { logWarning: true } : {};
}

// 失败写操作记录（只针对已认证管理员的业务性拒绝，不记录参数校验类 400）
// 日志结果不上报给客户端：业务失败响应必须保持完全兼容
async function logFailure(db, action, target, id, reason, admin, ip) {
  await writeOpLog(db, {
    action: action,
    target: target,
    detail: withMemberId(id, reason),
    result: "fail",
    admin: admin,
    ip: ip
  });
}

// UPDATE 未影响任何行：区分"会员已不存在"与"并发状态已变化"
async function rejectNoChange(db, id, action, target, admin, ip) {
  const current = await readMember(db, id);
  const code = current ? "member_state_changed" : "member_not_found";
  const status = current ? 409 : 404;
  await logFailure(db, action, target, id, code, admin, ip);
  return errorResponse(status, code, status);
}

// 写成功路径统一出口：先回读库内真值 → 再写成功日志 → 再返回
// 回读失败不返回成功；日志失败不改变业务结果，只附加 logWarning
async function respondUpdated(db, id, serverTime, logPayload, admin, ip) {
  const updated = await readMember(db, id);
  if (!updated) {
    return errorResponse(500, "member_readback_failed", 500);
  }
  const logResult = await writeOpLog(db, {
    action: logPayload.action,
    target: logPayload.target,
    detail: logPayload.detail,
    result: "success",
    admin: admin,
    ip: ip
  });
  return jsonResponse({
    code: 0,
    msg: "updated",
    data: mapRow(updated, serverTime),
    serverTime: serverTime,
    ...logWarnExtras(logResult)
  });
}

function maskDev(id) {
  if (!id) return "";
  if (id.length <= 10) return id;
  return id.slice(0, 6) + "…" + id.slice(-4);
}

// ===================== GET 详情 =====================
async function handleGet(context) {
  const authErr = await checkAdminAuth(context);
  if (authErr) return authErr;

  const serverTime = Math.floor(Date.now() / 1000);
  const db = context.env.MEMBERS_DB;
  if (!db) return errorResponse(500, "MEMBERS_DB not configured", 500);

  const id = parseInt(context.params.id, 10);
  if (isNaN(id) || id <= 0) {
    return errorResponse(400, "invalid_id", 400);
  }

  try {
    const row = await readMember(db, id);

    if (!row) {
      return errorResponse(404, "member_not_found", 404);
    }

    return jsonResponse({ code: 0, data: mapRow(row, serverTime), serverTime });
  } catch (err) {
    console.error("[admin/members/:id] detail error:", err);
    return errorResponse(500, "member_detail_failed", 500);
  }
}

// ===================== PATCH 修改 =====================
async function handlePatch(context) {
  const authErr = await checkAdminAuth(context);
  if (authErr) return authErr;

  const serverTime = Math.floor(Date.now() / 1000);
  const db = context.env.MEMBERS_DB;
  if (!db) return errorResponse(500, "MEMBERS_DB not configured", 500);

  const id = parseInt(context.params.id, 10);
  if (isNaN(id) || id <= 0) {
    return errorResponse(400, "invalid_id", 400);
  }

  let body;
  try {
    body = await context.request.json();
  } catch (e) {
    return errorResponse(400, "invalid_json", 400);
  }

  const action = String(body && body.action ? body.action : "").trim();
  if (!action) {
    return errorResponse(400, "action_required", 400);
  }

  // 先查出会员（用于取手机号写日志、判断当前绑定状态）
  let member;
  try {
    member = await readMember(db, id);
  } catch (err) {
    console.error("[admin/members/:id] fetch error:", err);
    return errorResponse(500, "member_fetch_failed", 500);
  }

  if (!member) {
    return errorResponse(404, "member_not_found", 404);
  }

  const ip = getClientIp(context.request);
  const admin = context.data.admin;
  const vip = Number(member.vip);
  const startTime = Number(member.start_time) || 0;
  const endTime = Number(member.end_time) || 0;
  const currentDeviceId = normalizeDeviceId(member.device_id);

  try {
    switch (action) {
      case "renew": {
        const days = body.days;
        if (typeof days !== "number" || !Number.isSafeInteger(days) || days < 1 || days > MAX_DAYS) {
          return errorResponse(400, "invalid_days", 400);
        }
        // 原子续费：起止时间在 SQL 内基于库内当前值计算，
        // 两个管理员并发续费时不会互相覆盖（旧实现"先读后写"会丢失天数）
        // 业务规则保持不变：end = max(当前库内 end, 服务端时间) + days
        //                 原 vip=0 的会员续费时 start 重置为服务端时间
        const result = await db
          .prepare(`
            UPDATE members
               SET vip = 1,
                   start_time = CASE WHEN vip = 0 THEN ? ELSE start_time END,
                   end_time = MAX(end_time, ?) + ? * 86400,
                   updated_at = ?
             WHERE id = ?
          `)
          .bind(serverTime, serverTime, days, serverTime, id)
          .run();

        if (!changedOneRow(result)) {
          return rejectNoChange(db, id, "renew", member.phone, admin, ip);
        }

        return respondUpdated(db, id, serverTime, {
          action: "renew",
          target: member.phone,
          detail: withMemberId(id, "+" + days + "天")
        }, admin, ip);
      }

      case "disable": {
        const result = await db
          .prepare(`UPDATE members SET vip = 0, updated_at = ? WHERE id = ?`)
          .bind(serverTime, id)
          .run();

        if (!changedOneRow(result)) {
          return rejectNoChange(db, id, "disable", member.phone, admin, ip);
        }

        return respondUpdated(db, id, serverTime, {
          action: "disable",
          target: member.phone,
          detail: withMemberId(id, null)
        }, admin, ip);
      }

      case "restore": {
        // 是否传入 days 必须按属性存在性判断，不能只看 truthy
        const hasDays = body != null && Object.prototype.hasOwnProperty.call(body, "days");
        const expired = endTime <= serverTime;
        let result;

        if (!expired) {
          // 未过期：保留原始起止时间，只恢复状态
          if (hasDays) {
            return errorResponse(400, "invalid_state", 400);
          }
          // 条件化更新：并发的过期/状态变化不会写出错误结果
          result = await db
            .prepare(`UPDATE members SET vip = 1, updated_at = ? WHERE id = ? AND end_time > ?`)
            .bind(serverTime, id, serverTime)
            .run();
        } else {
          // 已过期：必须由管理员填写延长天数
          if (!hasDays) {
            return errorResponse(400, "days_required", 400);
          }
          const days = body.days;
          if (typeof days !== "number" || !Number.isSafeInteger(days) || days < 1 || days > MAX_DAYS) {
            return errorResponse(400, "invalid_days", 400);
          }

          // 已过期恢复：以服务端时间为新起点，避免恢复后仍过期
          result = await db
            .prepare(`
              UPDATE members
                 SET vip = 1, start_time = ?, end_time = ?, updated_at = ?
               WHERE id = ? AND end_time <= ?
            `)
            .bind(serverTime, serverTime + days * DAY, serverTime, id, serverTime)
            .run();
        }

        if (!changedOneRow(result)) {
          return rejectNoChange(db, id, "restore", member.phone, admin, ip);
        }

        return respondUpdated(db, id, serverTime, {
          action: "restore",
          target: member.phone,
          detail: withMemberId(id, null)
        }, admin, ip);
      }

      case "editPhone": {
        const phone = String(body.phone || "").trim();
        if (!PHONE_RE.test(phone)) {
          return errorResponse(400, "invalid_phone", 400);
        }
        // 排除自身查重
        const exist = await db
          .prepare("SELECT id FROM members WHERE phone = ? AND id != ? LIMIT 1")
          .bind(phone, id)
          .first();
        if (exist) {
          await logFailure(db, "edit_phone", member.phone, id, "phone_exists", admin, ip);
          return errorResponse(409, "phone_exists", 409);
        }
        const result = await db
          .prepare(`UPDATE members SET phone = ?, updated_at = ? WHERE id = ?`)
          .bind(phone, serverTime, id)
          .run();

        if (!changedOneRow(result)) {
          return rejectNoChange(db, id, "edit_phone", member.phone, admin, ip);
        }

        return respondUpdated(db, id, serverTime, {
          action: "edit_phone",
          target: member.phone,
          detail: withMemberId(id, member.phone + " → " + phone)
        }, admin, ip);
      }

      case "editDevice": {
        // editDevice 只负责"绑定"和"换绑"；解绑走 unbindDevice
        const deviceId = String(body.deviceId || "").trim();
        if (!deviceId) {
          return errorResponse(400, "device_id_required", 400);
        }
        if (deviceId.length > MAX_DEVICE_ID_LEN) {
          return errorResponse(400, "device_id_too_long", 400);
        }
        // 新值与当前值相同：幂等返回当前库内记录，不写库、不写日志
        if (currentDeviceId !== null && currentDeviceId === deviceId) {
          return jsonResponse({
            code: 0,
            msg: "updated",
            data: mapRow(member, serverTime),
            serverTime: serverTime
          });
        }
        const exist = await db
          .prepare("SELECT id FROM members WHERE device_id = ? AND id != ? LIMIT 1")
          .bind(deviceId, id)
          .first();
        if (exist) {
          await logFailure(db, "edit_device", member.phone, id, "device_id_exists", admin, ip);
          return errorResponse(409, "device_id_exists", 409);
        }
        // 单条 UPDATE 完成绑定/换绑：换绑后旧设备立即不再命中该会员，
        // 无需也不可能出现"先解绑再绑定"的两步中间态
        const result = await db
          .prepare(`UPDATE members SET device_id = ?, updated_at = ? WHERE id = ?`)
          .bind(deviceId, serverTime, id)
          .run();

        if (!changedOneRow(result)) {
          return rejectNoChange(db, id, "edit_device", member.phone, admin, ip);
        }

        const isBind = currentDeviceId === null;
        return respondUpdated(db, id, serverTime, {
          action: isBind ? "bind_device" : "edit_device",
          target: member.phone,
          detail: withMemberId(
            id,
            (isBind ? "—" : maskDev(currentDeviceId)) + " → " + maskDev(deviceId)
          )
        }, admin, ip);
      }

      case "unbindDevice": {
        if (currentDeviceId === null) {
          await logFailure(db, "unbind_device", member.phone, id, "device_not_bound", admin, ip);
          return errorResponse(400, "device_not_bound", 400);
        }
        // 解绑必须写 SQL NULL，禁止写空字符串
        // 条件 device_id IS NOT NULL 保证并发重复解绑不会误改
        const result = await db
          .prepare(`UPDATE members SET device_id = NULL, updated_at = ? WHERE id = ? AND device_id IS NOT NULL`)
          .bind(serverTime, id)
          .run();

        if (!changedOneRow(result)) {
          return rejectNoChange(db, id, "unbind_device", member.phone, admin, ip);
        }

        return respondUpdated(db, id, serverTime, {
          action: "unbind_device",
          target: member.phone,
          detail: withMemberId(id, maskDev(currentDeviceId) + " → —")
        }, admin, ip);
      }

      default:
        return errorResponse(400, "invalid_action", 400);
    }
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      const msg = /phone/i.test(String(err.message || err)) ? "phone_exists" : "device_id_exists";
      await logFailure(db, LOG_ACTION[action] || action, member.phone, id, msg, admin, ip);
      return errorResponse(409, msg, 409);
    }
    console.error("[admin/members/:id] patch error:", err);
    return errorResponse(500, "member_update_failed", 500);
  }
}

export async function onRequestGet(context) {
  return handleGet(context);
}

export async function onRequestPatch(context) {
  return handlePatch(context);
}

export async function onRequest(context) {
  const authErr = await checkAdminAuth(context);
  if (authErr) return authErr;
  return methodNotAllowed("GET, PATCH");
}
