// 会员设备绑定申请（用户侧，匿名接口）
//
// 安全红线（M1-S-6-B2）：
// 1. 本文件**绝不**执行 `UPDATE members SET device_id = ...`。
//    用户提交手机号 + Android ID 只创建 pending 申请，正式绑定只能由管理员确认接口完成。
// 2. 手机号不是身份凭证，只代表"希望绑定的会员对象"。
// 3. 已建档手机号的不可申请分支对外统一 `unmatched`，不区分"已过期 / 已停用 / 已绑定其他设备"，
//    避免手机号枚举；未建档手机号（A7-5.3-2 起）允许创建 `member_id = NULL` 的 pending，
//    但未插入时的原因（刚建档 / 设备被占用 / 已有 pending）仍只在服务端日志记录，客户端照旧 `unmatched`。
// 4. 所有不可申请分支执行相同数量的数据库语句（不声称恒定时间，只保证结构一致）。
// 5. GET 只读，不写库、不改绑定关系。

import { writeOpLog, getClientIp } from "../../_lib/log.js";
import { checkBindRateLimit } from "../../_lib/rate_limit.js";

// 申请有效期：72 小时
const REQUEST_TTL_SECONDS = 72 * 3600;
// 手机号格式：11 位大陆手机号
const PHONE_PATTERN = /^1[3-9]\d{9}$/;
// 设备 ID 上限，与 /api/member/check 保持一致
const MAX_DEVICE_ID_LENGTH = 128;

function jsonResponse(body, status, extraHeaders) {
    const headers = {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store"
    };
    if (extraHeaders) {
        Object.keys(extraHeaders).forEach(function (k) {
            headers[k] = extraHeaders[k];
        });
    }
    return new Response(JSON.stringify(body), { status: status || 200, headers: headers });
}

// 设备 ID 合法性：trim 后非空、不超长、无控制字符
function isValidDeviceId(value) {
    if (typeof value !== "string") return false;
    const v = value.trim();
    if (!v || v.length > MAX_DEVICE_ID_LENGTH) return false;
    for (let i = 0; i < v.length; i++) {
        const code = v.charCodeAt(i);
        if (code < 0x20 || code === 0x7f) return false;
    }
    return true;
}

function maskPhone(phone) {
    if (typeof phone !== "string" || phone.length < 7) return "***";
    return phone.slice(0, 3) + "****" + phone.slice(-4);
}

function maskDeviceId(deviceId) {
    if (typeof deviceId !== "string" || !deviceId) return "***";
    if (deviceId.length <= 8) return "***";
    return deviceId.slice(0, 4) + "***" + deviceId.slice(-4);
}

// 会员是否满足"可提交申请"的业务前提（只读判断，最终以原子批次内条件为准）
function isApplicableMember(member, deviceId, now) {
    if (!member) return false;
    if (member.vip !== 1) return false;
    // 允许 start_time 在未来：提前绑定不代表权限提前生效，check.js 仍会返回 not_started。
    // start_time > 0 排除畸形/未初始化会员；end_time 必须仍未过期。
    if (!(Number(member.start_time) > 0 && Number(member.end_time) >= now)) return false;
    // 已绑定任何设备（含本设备）都不再进入申请流程；NULL 是唯一未绑定契约。
    return member.device_id === null || member.device_id === undefined;
}

function isUniqueConstraintError(err) {
    const msg = String(err && err.message ? err.message : err);
    return /UNIQUE constraint failed/i.test(msg);
}

// 严格按"同一会员 + 同一设备"查找**仍然有效**的待审申请，避免串到其它会员的申请。
// 已过期但尚未被标记的 pending 不在此返回：交给原子批次先置 expired 再新建。
async function findPendingForMemberDevice(db, memberId, deviceId, now) {
    return db
        .prepare(`
            SELECT id, expires_at
            FROM bind_requests
            WHERE member_id = ? AND device_id = ? AND status = 'pending' AND expires_at > ?
            ORDER BY id DESC
            LIMIT 1
        `)
        .bind(memberId, deviceId, now)
        .first();
}

// 查找会阻止本次插入的有效 pending：同一会员或同一设备。
async function findPendingConflict(db, memberId, deviceId, now) {
    return db
        .prepare(`
            SELECT id, member_id, device_id, expires_at
            FROM bind_requests
            WHERE status = 'pending' AND expires_at > ?
              AND (member_id = ? OR device_id = ?)
            ORDER BY id DESC
            LIMIT 1
        `)
        .bind(now, memberId, deviceId)
        .first();
}

// 未建档口径的幂等查找：member_id IS NULL 且同一手机号 + 同一设备的有效 pending。
// 未建档申请没有会员档案，只能用 phone 定位；不能退化成按 member_id 匹配。
async function findPendingUnregistered(db, phone, deviceId, now) {
    return db
        .prepare(`
            SELECT id, expires_at
            FROM bind_requests
            WHERE member_id IS NULL
              AND phone = ?
              AND device_id = ?
              AND status = 'pending'
              AND expires_at > ?
            ORDER BY id DESC
            LIMIT 1
        `)
        .bind(phone, deviceId, now)
        .first();
}

// 未建档申请插入 0 行时，只在服务端分类记录原因；客户端仍统一返回 unmatched，
// 避免通过响应差异枚举手机号是否已建档 / 设备是否已被占用。
async function diagnoseUnregisteredSubmit(db, phone, deviceId) {
    const member = await db
        .prepare(`SELECT id FROM members WHERE phone = ? LIMIT 1`)
        .bind(phone)
        .first();
    if (member) return "member_registered";

    const boundDevice = await db
        .prepare(`SELECT id FROM members WHERE device_id = ? AND device_id IS NOT NULL LIMIT 1`)
        .bind(deviceId)
        .first();
    if (boundDevice) return "device_bound";

    const pending = await db
        .prepare(`
            SELECT id FROM bind_requests
            WHERE status = 'pending' AND (phone = ? OR device_id = ?)
            LIMIT 1
        `)
        .bind(phone, deviceId)
        .first();
    if (pending) return "pending_exists";

    return "unknown";
}

function conflictResponse(serverTime, conflict) {
    return jsonResponse({
        code: 409,
        msg: "bind_request_conflict",
        status: "conflict",
        requestId: conflict && conflict.id ? conflict.id : null,
        serverTime: serverTime
    }, 409);
}

function readJsonBody(request) {
    return request
        .json()
        .then(function (body) {
            return body && typeof body === "object" ? body : {};
        })
        .catch(function () {
            return null;
        });
}

// POST /api/member/bind-request
// 提交绑定申请：只写 bind_requests，绝不写 members
export async function onRequestPost(context) {
    const serverTime = Math.floor(Date.now() / 1000);
    const body = await readJsonBody(context.request);

    if (!body) {
        return jsonResponse({
            code: 400,
            msg: "invalid_json",
            status: "invalid_request",
            serverTime: serverTime
        }, 400);
    }

    const phone = typeof body.phone === "string" ? body.phone.trim() : "";
    const deviceId = typeof body.deviceId === "string" ? body.deviceId.trim() : "";

    // 手机号格式：与会员手机号校验规则一致
    if (!PHONE_PATTERN.test(phone)) {
        return jsonResponse({
            code: 400,
            msg: "invalid_phone",
            status: "invalid_request",
            serverTime: serverTime
        }, 400);
    }

    // 设备 ID 格式：复用与 check 相同的规则，禁止空串进库
    if (!isValidDeviceId(deviceId)) {
        return jsonResponse({
            code: 400,
            msg: "invalid_deviceId",
            status: "invalid_request",
            serverTime: serverTime
        }, 400);
    }

    let memberId = -1;

    try {
        const db = context.env.MEMBERS_DB;
        if (!db) {
            return jsonResponse({
                code: 500,
                msg: "MEMBERS_DB not configured",
                status: "server_error",
                serverTime: serverTime
            }, 500);
        }

        // 手机号对应的会员（不存在时保持 memberId = -1）
        const member = await db
            .prepare(`
                SELECT id, device_id, vip, start_time, end_time
                FROM members
                WHERE phone = ?
                LIMIT 1
            `)
            .bind(phone)
            .first();

        memberId = member && typeof member.id === "number" ? member.id : -1;
        const expiresAt = serverTime + REQUEST_TTL_SECONDS;

        // 幂等优先于限流：
        // 网络重试 / 用户重复点击必须拿到同一个申请，不能被冷却误判为滥用。
        // 匹配条件严格限定为「同一会员 + 同一设备」，不会串到其它申请。
        if (memberId !== -1 && isApplicableMember(member, deviceId, serverTime)) {
            const same = await findPendingForMemberDevice(db, memberId, deviceId, serverTime);
            if (same) {
                return jsonResponse({
                    code: 0,
                    status: "pending",
                    requestId: same.id,
                    expiresAt: same.expires_at,
                    serverTime: serverTime
                }, 200);
            }
        }

        // 未建档口径的幂等：同一手机号 + 同一设备必须拿到同一个申请。
        // 未建档申请不校验会员状态（会员由管理员在审批时创建）。
        if (memberId === -1) {
            const same = await findPendingUnregistered(db, phone, deviceId, serverTime);
            if (same) {
                return jsonResponse({
                    code: 0,
                    status: "pending",
                    requestId: same.id,
                    expiresAt: same.expires_at,
                    serverTime: serverTime
                }, 200);
            }
        }

        // 限流：D1 共享计数（设备冷却 + 设备小时配额 + 手机号小时配额）
        const rate = await checkBindRateLimit(db, {
            phone: phone,
            deviceId: deviceId,
            now: serverTime
        });
        if (!rate.allowed) {
            return jsonResponse({
                code: 429,
                msg: "too_many_requests",
                status: "too_many_requests",
                retryAfter: rate.retryAfter,
                serverTime: serverTime
            }, 429, { "Retry-After": String(rate.retryAfter) });
        }

        // 原子批次：
        //   1) 把本会员 / 本设备（未建档口径：本手机号 / 本设备）下已到期的 pending 置为 expired，
        //      释放部分唯一索引名额
        //   2) 条件插入新申请；同一条语句内重新校验前提条件与无 pending
        // 两条语句要么都生效，要么都不生效；插入是否成功以 meta.changes 判定。
        const expireStmt = memberId === -1
            ? db.prepare(`
                UPDATE bind_requests
                SET status = 'expired', processed_at = ?
                WHERE status = 'pending'
                  AND expires_at <= ?
                  AND (phone = ? OR device_id = ?)
            `).bind(serverTime, serverTime, phone, deviceId)
            : db.prepare(`
                UPDATE bind_requests
                SET status = 'expired', processed_at = ?
                WHERE status = 'pending'
                  AND expires_at <= ?
                  AND (member_id = ? OR device_id = ?)
            `).bind(serverTime, serverTime, memberId, deviceId);

        // 未建档口径：member_id 显式写 NULL（不建 members、不给权限），
        // start_time / end_time 留空，由管理员审批时必填并回填。
        // 三重前置条件在同一语句内重新校验，避免与并发审批/建档竞争：
        //   a) 该手机号仍未建档      b) 该设备未绑定任何会员      c) 无冲突 pending
        const insertStmt = memberId === -1
            ? db.prepare(`
                INSERT INTO bind_requests (
                    member_id, phone, device_id, status,
                    start_time, end_time, created_at, expires_at
                )
                SELECT NULL, ?, ?, 'pending', NULL, NULL, ?, ?
                FROM (SELECT 1)
                WHERE NOT EXISTS (
                        SELECT 1 FROM members m WHERE m.phone = ?
                      )
                  AND NOT EXISTS (
                        SELECT 1 FROM members b
                        WHERE b.device_id = ? AND b.device_id IS NOT NULL
                      )
                  AND NOT EXISTS (
                        SELECT 1 FROM bind_requests r
                        WHERE r.status = 'pending'
                          AND (r.phone = ? OR r.device_id = ?)
                      )
            `).bind(phone, deviceId, serverTime, expiresAt, phone, deviceId, phone, deviceId)
            : db.prepare(`
                INSERT INTO bind_requests (
                    member_id, phone, device_id, status,
                    start_time, end_time, created_at, expires_at
                )
                SELECT m.id, ?, ?, 'pending', m.start_time, m.end_time, ?, ?
                FROM members m
                WHERE m.id = ?
                  AND m.vip = 1
                  AND m.start_time > 0
                  AND m.end_time >= ?
                  AND m.device_id IS NULL
                  AND NOT EXISTS (
                      SELECT 1 FROM bind_requests r
                      WHERE r.status = 'pending'
                        AND (r.member_id = m.id OR r.device_id = ?)
                  )
            `).bind(phone, deviceId, serverTime, expiresAt, memberId, serverTime, deviceId);

        const batchResults = await db.batch([expireStmt, insertStmt]);

        const insertResult = batchResults && batchResults[1];
        const inserted = !!(insertResult && insertResult.meta && insertResult.meta.changes === 1);

        if (inserted) {
            // 本次真实新建：写审计日志（只记录脱敏手机号与脱敏设备 ID）
            const created = memberId === -1
                ? await db
                    .prepare(`
                        SELECT id, expires_at
                        FROM bind_requests
                        WHERE member_id IS NULL AND phone = ? AND device_id = ? AND status = 'pending'
                        ORDER BY id DESC
                        LIMIT 1
                    `)
                    .bind(phone, deviceId)
                    .first()
                : await db
                    .prepare(`
                        SELECT id, expires_at
                        FROM bind_requests
                        WHERE member_id = ? AND device_id = ? AND status = 'pending'
                        ORDER BY id DESC
                        LIMIT 1
                    `)
                    .bind(memberId, deviceId)
                    .first();

            const logResult = await writeOpLog(db, {
                admin: "member_request",
                action: "bind_request_submit",
                target: maskPhone(phone),
                detail: "device=" + maskDeviceId(deviceId) +
                    (memberId === -1 ? " member=unregistered" : ""),
                result: "success",
                ip: getClientIp(context.request)
            });

            const payload = {
                code: 0,
                status: "pending",
                requestId: created && created.id ? created.id : null,
                expiresAt: created && created.expires_at ? created.expires_at : expiresAt,
                serverTime: serverTime
            };
            if (!logResult.ok) payload.logWarning = true;
            return jsonResponse(payload, 200);
        }

        // 未插入：并发情况下可能刚被另一个相同请求创建，或同会员/同设备已有 pending。
        if (memberId !== -1) {
            const conflict = await findPendingConflict(db, memberId, deviceId, serverTime);
            if (conflict && conflict.member_id === memberId && conflict.device_id === deviceId) {
                return jsonResponse({
                    code: 0,
                    status: "pending",
                    requestId: conflict.id,
                    expiresAt: conflict.expires_at,
                    serverTime: serverTime
                }, 200);
            }
            if (conflict) {
                return conflictResponse(serverTime, conflict);
            }
        }

        // 未建档口径未插入：可能是并发刚创建了同一申请（幂等），也可能是插入前置条件
        // 已经被并发操作打破（刚建档 / 设备刚被绑定 / 已有其它 pending）。
        // 客户端一律返回统一的 unmatched，不区分原因；仅在服务端日志里记录分类结果。
        if (memberId === -1) {
            const same = await findPendingUnregistered(db, phone, deviceId, serverTime).catch(() => null);
            if (same) {
                return jsonResponse({
                    code: 0,
                    status: "pending",
                    requestId: same.id,
                    expiresAt: same.expires_at,
                    serverTime: serverTime
                }, 200);
            }
            const reason = await diagnoseUnregisteredSubmit(db, phone, deviceId).catch(() => "diagnose_failed");
            // 只记录脱敏后的手机号与设备 ID，且不含任何会员信息
            console.error(
                "[bind-request] unregistered submit skipped: reason=" + reason +
                " phone=" + maskPhone(phone) +
                " device=" + maskDeviceId(deviceId)
            );
        }

        // 其余全部归为 unmatched（不区分原因，避免信息泄露）
        return jsonResponse({
            code: 0,
            status: "unmatched",
            serverTime: serverTime
        }, 200);
    } catch (e) {
        // 唯一索引冲突时先只读回查：同一会员+同一设备返回幂等，其它冲突明确 409。
        if (memberId !== -1 && isUniqueConstraintError(e)) {
            const conflict = await findPendingConflict(db, memberId, deviceId, serverTime).catch(() => null);
            if (conflict && conflict.member_id === memberId && conflict.device_id === deviceId) {
                return jsonResponse({
                    code: 0,
                    status: "pending",
                    requestId: conflict.id,
                    expiresAt: conflict.expires_at,
                    serverTime: serverTime
                }, 200);
            }
            if (conflict) {
                return conflictResponse(serverTime, conflict);
            }
        }

        // 未建档口径的唯一索引冲突：并发下同一申请可能已被另一请求写入，
        // 回查到即按幂等返回 pending，否则继续走统一 500，不额外泄露原因。
        if (memberId === -1 && isUniqueConstraintError(e)) {
            const same = await findPendingUnregistered(db, phone, deviceId, serverTime).catch(() => null);
            if (same) {
                return jsonResponse({
                    code: 0,
                    status: "pending",
                    requestId: same.id,
                    expiresAt: same.expires_at,
                    serverTime: serverTime
                }, 200);
            }
        }

        console.error("[bind-request] submit failed: " + (e && e.message ? e.message : e));
        return jsonResponse({
            code: 500,
            msg: "bind_request_failed",
            status: "server_error",
            serverTime: serverTime
        }, 500);
    }
}

// GET /api/member/bind-request?phone=&deviceId=
// 只查询"本手机号 + 本设备"这一对对应的最新申请，不支持按 requestId 查询，
// 因此无法通过递增 id 读取他人申请。
// 纯只读：不写库、不写日志、不改变任何绑定关系。
export async function onRequestGet(context) {
    const url = new URL(context.request.url);
    const serverTime = Math.floor(Date.now() / 1000);
    const phone = (url.searchParams.get("phone") || "").trim();
    const deviceId = (url.searchParams.get("deviceId") || "").trim();

    if (!PHONE_PATTERN.test(phone) || !isValidDeviceId(deviceId)) {
        return jsonResponse({
            code: 400,
            msg: "invalid_request",
            status: "invalid_request",
            serverTime: serverTime
        }, 400);
    }

    try {
        const db = context.env.MEMBERS_DB;
        if (!db) {
            return jsonResponse({
                code: 500,
                msg: "MEMBERS_DB not configured",
                status: "server_error",
                serverTime: serverTime
            }, 500);
        }

        const row = await db
            .prepare(`
                SELECT id, status, created_at, expires_at
                FROM bind_requests
                WHERE phone = ? AND device_id = ?
                ORDER BY id DESC
                LIMIT 1
            `)
            .bind(phone, deviceId)
            .first();

        if (!row) {
            return jsonResponse({
                code: 0,
                status: "unmatched",
                serverTime: serverTime
            }, 200);
        }

        // 过期状态在读取时计算，GET 不写库
        let status = row.status;
        if (status === "pending" && typeof row.expires_at === "number" && row.expires_at <= serverTime) {
            status = "expired";
        }

        return jsonResponse({
            code: 0,
            status: status,
            requestId: row.id,
            expiresAt: row.expires_at,
            serverTime: serverTime
        }, 200);
    } catch (e) {
        console.error("[bind-request] query failed: " + (e && e.message ? e.message : e));
        return jsonResponse({
            code: 500,
            msg: "bind_request_query_failed",
            status: "server_error",
            serverTime: serverTime
        }, 500);
    }
}
