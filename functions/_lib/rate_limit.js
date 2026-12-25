// 绑定申请限流（D1 共享计数）
//
// 设计约束（M1-S-6-B2）：
// 1. **不使用** 单 Worker 内存 Map：多实例下无法共享，等于假限流。
// 2. 计数来源是 bind_requests 表（D1 天然共享），因此限流对所有实例一致。
// 3. 已知局限（已写入实施报告，属生产部署前置条件）：
//    只有"成功落库的申请"会被计数；`unmatched` 类请求不落库（避免写放大与信息泄露），
//    因此手机号维度的**枚举尝试**无法在本层限流，需要 Cloudflare Rate Limiting 规则
//    或 Turnstile 等平台能力补位。本模块对外暴露可替换接口，便于后续接入独立计数表。

export const BIND_RATE_LIMITS = {
  // 同一设备两次提交的最小间隔（秒）
  deviceCooldownSec: 60,
  // 同一手机号每小时最多提交次数
  perPhonePerHour: 5,
  // 同一设备每小时最多提交次数
  perDevicePerHour: 5,
  // 统计窗口（秒）
  windowSec: 3600
};

export const RATE_LIMIT_IMPLEMENTATION = "d1:bind_requests";

// 检查提交频率
// 返回 { allowed, retryAfter, reason, scope }
// 只读查询，不写库；调用方在真正写入前调用。
export async function checkBindRateLimit(db, opts) {
  const source = opts && typeof opts === "object" ? opts : {};
  const phone = source.phone || "";
  const deviceId = source.deviceId || "";
  const now = typeof source.now === "number" ? source.now : Math.floor(Date.now() / 1000);
  const windowStart = now - BIND_RATE_LIMITS.windowSec;

  // 设备维度：冷却 + 小时配额
  const deviceRow = await db
    .prepare(`
      SELECT COUNT(*) AS cnt, MAX(created_at) AS last_at
      FROM bind_requests
      WHERE device_id = ? AND created_at >= ?
    `)
    .bind(deviceId, windowStart)
    .first();

  const deviceCnt = deviceRow && typeof deviceRow.cnt === "number" ? deviceRow.cnt : 0;
  const lastAt = deviceRow && typeof deviceRow.last_at === "number" ? deviceRow.last_at : null;

  if (lastAt !== null && now - lastAt < BIND_RATE_LIMITS.deviceCooldownSec) {
    return {
      allowed: false,
      scope: "device_cooldown",
      retryAfter: BIND_RATE_LIMITS.deviceCooldownSec - (now - lastAt),
      reason: "device_cooldown"
    };
  }

  if (deviceCnt >= BIND_RATE_LIMITS.perDevicePerHour) {
    return {
      allowed: false,
      scope: "device_quota",
      retryAfter: BIND_RATE_LIMITS.windowSec,
      reason: "device_quota_exceeded"
    };
  }

  // 手机号维度：小时配额
  const phoneRow = await db
    .prepare(`
      SELECT COUNT(*) AS cnt
      FROM bind_requests
      WHERE phone = ? AND created_at >= ?
    `)
    .bind(phone, windowStart)
    .first();

  const phoneCnt = phoneRow && typeof phoneRow.cnt === "number" ? phoneRow.cnt : 0;
  if (phoneCnt >= BIND_RATE_LIMITS.perPhonePerHour) {
    return {
      allowed: false,
      scope: "phone_quota",
      retryAfter: BIND_RATE_LIMITS.windowSec,
      reason: "phone_quota_exceeded"
    };
  }

  return { allowed: true, scope: null, retryAfter: 0, reason: null };
}
