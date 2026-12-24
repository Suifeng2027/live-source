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
