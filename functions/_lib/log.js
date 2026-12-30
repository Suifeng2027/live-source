// 操作日志写入
// 所有写操作完成后调用 writeOpLog 记录审计日志
//
// 返回值语义（B1.1 起不再静默吞掉失败）：
//   { ok: true }                     写入成功
//   { ok: false, reason: "..." }     写入失败，由调用方决定如何上报
//
// 约束：
// 1. 本函数**从不抛异常**：主业务已经成功时，绝不能因为日志失败把业务误报为失败。
// 2. 失败时不递归写日志、不重试、不重复提交会员写操作。
// 3. 服务端只记录可定位问题的最小信息（action / 错误名 / 错误消息），
//    不记录手机号、设备 ID、JWT 等敏感内容；数据库错误细节也**不会**进入接口响应。

// 获取客户端真实 IP
export function getClientIp(request) {
  const cfIp = request.headers.get("CF-Connecting-IP");
  if (cfIp) return cfIp;
  const xff = request.headers.get("X-Forwarded-For");
  if (xff) return xff.split(",")[0].trim();
  return null;
}

// 写入操作日志
// 参数: db, { admin, action, target, detail, result, ip }
export async function writeOpLog(db, opts = {}) {
  const source = opts && typeof opts === "object" ? opts : {};
  const action = source.action || "";

  // 没有 action 视为调用方错误，明确返回失败而不是静默跳过
  if (!action) {
    console.error("[op_log] write skipped: missing_action");
    return { ok: false, reason: "missing_action" };
  }

  try {
    const now = Math.floor(Date.now() / 1000);
    const admin = typeof source.admin === "string" && source.admin.trim() ? source.admin.trim() : "unknown";
    const target = source.target != null ? source.target : null;
    const detail = source.detail != null ? source.detail : null;
    const result = source.result || "success";
    const ip = source.ip != null ? source.ip : null;

    await db
      .prepare(`
        INSERT INTO op_logs (created_at, admin, action, target, detail, result, ip)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .bind(now, admin, action, target, detail, result, ip)
      .run();

    return { ok: true };
  } catch (e) {
    // 仅服务端留痕：action + 错误名 + 错误消息，不含手机号/设备 ID/凭证
    console.error(
      "[op_log] write failed: action=" + action +
      " error=" + (e && e.name ? e.name : "Error") +
      " message=" + (e && e.message ? e.message : "")
    );
    return { ok: false, reason: "log_write_failed" };
  }
}

// 构造 approve 成功日志 statement（不执行），供 D1 db.batch() 与业务更新同事务提交。
// 只有 A1/A2 已使申请成为 approved、token 与 requestId 匹配、会员设备绑定匹配时，
// CASE 才返回 NOT NULL 的 action；否则向 op_logs.action 插入 NULL 触发约束错误，
// 使整个 D1 batch 回滚。
export function prepareApproveSuccessLog(db, opts = {}) {
  const source = opts && typeof opts === "object" ? opts : {};
  const now = Number.isFinite(source.createdAt) ? source.createdAt : Math.floor(Date.now() / 1000);
  const admin = typeof source.admin === "string" && source.admin.trim() ? source.admin.trim() : "unknown";
  const requestId = Number(source.requestId);
  const deviceId = typeof source.deviceId === "string" ? source.deviceId : "";
  const target = source.target != null ? source.target : null;
  const detail = source.detail != null ? source.detail : null;
  const ip = source.ip != null ? source.ip : null;
  const token = "approve:" + requestId;

  return db
    .prepare(`
      INSERT INTO op_logs (
        created_at, admin, action, target, detail, result, ip,
        bind_request_id, approval_operation_id
      )
      SELECT
        ?, ?,
        CASE WHEN EXISTS (
          SELECT 1
          FROM bind_requests r
          JOIN members m ON m.id = r.member_id
          WHERE r.id = ?
            AND r.status = 'approved'
            AND r.approval_operation_id = ?
            AND r.device_id = ?
            AND m.device_id = ?
            AND m.phone = r.phone
            AND m.vip = 1
            AND m.start_time > 0
            AND m.end_time >= ?
        ) THEN 'approve_bind_request' ELSE NULL END,
        ?, ?, 'success', ?, ?, ?
      FROM (SELECT 1)
    `)
    .bind(
      now, admin,
      requestId, token, deviceId, deviceId, now,
      target, detail, ip,
      requestId, token
    );
}

// 构造 reject 成功日志 statement（不执行），供 D1 db.batch() 与拒绝更新同事务提交。
export function prepareRejectSuccessLog(db, opts = {}) {
  const source = opts && typeof opts === "object" ? opts : {};
  const now = Number.isFinite(source.createdAt) ? source.createdAt : Math.floor(Date.now() / 1000);
  const admin = typeof source.admin === "string" && source.admin.trim() ? source.admin.trim() : "unknown";
  const requestId = Number(source.requestId);
  const target = source.target != null ? source.target : null;
  const detail = source.detail != null ? source.detail : null;
  const ip = source.ip != null ? source.ip : null;
  const token = "reject:" + requestId;

  return db
    .prepare(`
      INSERT INTO op_logs (
        created_at, admin, action, target, detail, result, ip,
        bind_request_id, approval_operation_id
      )
      SELECT
        ?, ?,
        CASE WHEN EXISTS (
          SELECT 1
          FROM bind_requests
          WHERE id = ?
            AND status = 'rejected'
            AND approval_operation_id = ?
        ) THEN 'reject_bind_request' ELSE NULL END,
        ?, ?, 'success', ?, ?, ?
      FROM (SELECT 1)
    `)
    .bind(
      now, admin,
      requestId, token,
      target, detail, ip,
      requestId, token
    );
}
