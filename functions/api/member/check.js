export async function onRequestGet(context) {
    const url = new URL(context.request.url);
    const deviceId = (url.searchParams.get("deviceId") || "").trim();

    // 服务器时间，Unix 秒
    const serverTime = Math.floor(Date.now() / 1000);

    // 缺少设备 ID
    if (!deviceId) {
        return jsonResponse({
            code: 400,
            msg: "deviceId required",
            status: "invalid_device",
            serverTime: serverTime
        }, 400);
    }

    // 设备 ID 格式非法（超长或含控制字符）：明确拒绝。
    // 目的：任何异常取值（尤其是空串 / 纯空白）都不得进入 SQL 等值匹配，
    // 否则会命中库内历史异常记录（如 device_id = ''）。
    if (!isValidDeviceId(deviceId)) {
        return jsonResponse({
            code: 400,
            msg: "invalid_deviceId",
            status: "invalid_device",
            serverTime: serverTime
        }, 400);
    }

    try {
        const db = context.env.MEMBERS_DB;

        // D1 Binding 未配置
        if (!db) {
            return jsonResponse({
                code: 500,
                msg: "MEMBERS_DB not configured",
                serverTime: serverTime
            }, 500);
        }

        const row = await db
            .prepare(`
                SELECT
                    device_id,
                    vip,
                    start_time,
                    end_time
                FROM members
                WHERE device_id = ?
                LIMIT 1
            `)
            .bind(deviceId)
            .first();

        // 未找到设备
        // status = "unbound" 严格表示"当前设备未绑定任何会员"，
        // 不指向任何具体手机号会员（匿名接口不得泄露会员身份）
        if (!row) {
            return jsonResponse({
                code: 0,
                vip: false,
                status: "unbound",
                startTime: 0,
                endTime: 0,
                serverTime: serverTime
            });
        }

        const startTime = Number(row.start_time) || 0;
        const endTime = Number(row.end_time) || 0;

        const vipFlag = Number(row.vip) === 1;

        // 必须同时满足：
        // 1. vip = 1
        // 2. 当前服务器时间 >= startTime
        // 3. 当前服务器时间 <= endTime
        const vip =
            vipFlag &&
            startTime > 0 &&
            endTime > 0 &&
            serverTime >= startTime &&
            serverTime <= endTime;

        return jsonResponse({
            code: 0,
            vip: vip,
            status: computeStatus(vipFlag, startTime, endTime, serverTime),
            startTime: startTime,
            endTime: endTime,
            serverTime: serverTime
        });

    } catch (error) {
        console.error("[Member] check error:", error);

        return jsonResponse({
            code: 500,
            msg: "member check failed",
            serverTime: serverTime
        }, 500);
    }
}


// 设备 ID 合法性：仅排除明确异常取值，不限制字符集。
// Android ID 形态随系统/厂商变化，历史绑定数据也可能是其他标识串，
// 因此这里只拦截"超长"和"含控制字符"，不做白名单式格式校验（避免误伤存量绑定）。
function isValidDeviceId(deviceId) {
    if (typeof deviceId !== "string" || deviceId === "") return false;
    if (deviceId.length > 128) return false;
    if (/[\u0000-\u001F\u007F]/.test(deviceId)) return false;
    return true;
}

// 会员状态：必须与 admin/members.js、admin/members/[id].js 的判定顺序逐条一致。
// 设备视角下不返回 unbound（命中行即代表该设备已绑定），
// 也不返回 expiring（"剩余 ≤30 天"属于后台列表细分，设备侧有效即 active）。
// vip 字段语义完全不变，本函数只新增 status，不参与 vip 计算。
function computeStatus(vipFlag, startTime, endTime, serverTime) {
    if (!vipFlag) return "disabled";
    if (startTime <= 0 || endTime <= 0) return "disabled";
    if (serverTime < startTime) return "not_started";
    if (serverTime > endTime) return "expired";
    return "active";
}


function jsonResponse(data, status = 200) {
    return new Response(
        JSON.stringify(data),
        {
            status: status,
            headers: {
                "Content-Type": "application/json; charset=utf-8",
                "Cache-Control": "no-store, no-cache, must-revalidate"
            }
        }
    );
}
