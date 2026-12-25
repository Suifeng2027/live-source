// GET /api/admin/bind-requests  设备绑定申请列表（管理员）
//
// 只读接口：不修改任何申请状态，不做惰性过期落库。
// 已过期但仍是 pending 的记录，在响应里以 status="expired" 呈现（storedStatus 保留库内真实值）。

import { jsonResponse, errorResponse, methodNotAllowed } from "../../_lib/response.js";
import { checkAdminAuth } from "../../_lib/auth.js";

const DEFAULT_PAGE_SIZE = 10;
const MAX_PAGE_SIZE = 50;
const ALLOWED_STATUS = ["pending", "approved", "rejected", "expired"];

function toInt(value, fallback) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// 展示状态：pending 且已过期 → expired（仅展示层，不写库）
function displayStatus(status, expiresAt, serverTime) {
  if (status === "pending" && typeof expiresAt === "number" && expiresAt <= serverTime) {
    return "expired";
  }
  return status;
}

function mapRow(row, serverTime) {
  const expiresAt = Number(row.expires_at) || 0;
  const stored = String(row.status || "");
  return {
    id: row.id,
    memberId: row.member_id,
    phone: row.phone,
    deviceId: row.device_id,
    status: displayStatus(stored, expiresAt, serverTime),
    storedStatus: stored,
    createdAt: Number(row.created_at) || 0,
    expiresAt: expiresAt,
    processedAt: row.processed_at == null ? null : Number(row.processed_at),
    processedBy: row.processed_by == null ? null : row.processed_by
  };
}

// 列表查询（导出以便隔离测试直接验证查询逻辑，不绕过 HTTP 层鉴权）
export async function listBindRequests(db, opts) {
  const options = opts && typeof opts === "object" ? opts : {};
  const serverTime = typeof options.serverTime === "number" ? options.serverTime : Math.floor(Date.now() / 1000);
  const status = typeof options.status === "string" && options.status ? options.status : "pending";
  const page = Number.isInteger(options.page) && options.page > 0 ? options.page : 1;
  const pageSize = Math.min(Number.isInteger(options.pageSize) && options.pageSize > 0 ? options.pageSize : DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE);

  if (status !== "all" && ALLOWED_STATUS.indexOf(status) === -1) {
    return { code: 400, msg: "invalid_status" };
  }

  const statusClause = status === "all" ? "" : "WHERE status = ?";
  const countSql = "SELECT COUNT(*) AS total FROM bind_requests " + statusClause;
  const listSql =
    "SELECT id, member_id, phone, device_id, status, created_at, expires_at, processed_at, processed_by " +
    "FROM bind_requests " + statusClause + " " +
    "ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?";

  const offset = (page - 1) * pageSize;
  const countStmt = status === "all" ? db.prepare(countSql) : db.prepare(countSql).bind(status);
  const listStmt = status === "all"
    ? db.prepare(listSql).bind(pageSize, offset)
    : db.prepare(listSql).bind(status, pageSize, offset);

  const countRow = await countStmt.first();
  const total = countRow && typeof countRow.total === "number" ? countRow.total : 0;
  const listResult = await listStmt.all();
  const rows = (listResult && listResult.results) || [];

  return {
    code: 0,
    data: {
      list: rows.map(function (row) { return mapRow(row, serverTime); }),
      total: total,
      page: page,
      pageSize: pageSize,
      totalPages: total === 0 ? 1 : Math.ceil(total / pageSize)
    }
  };
}

export async function onRequestGet(context) {
  const serverTime = Math.floor(Date.now() / 1000);

  const authError = await checkAdminAuth(context);
  if (authError) return authError;

  const db = context.env.MEMBERS_DB;
  if (!db) {
    return errorResponse(500, "MEMBERS_DB not configured", 500);
  }

  const url = new URL(context.request.url);
  const rawStatus = (url.searchParams.get("status") || "").trim();
  // 默认只看待处理
  const status = rawStatus === "" ? "pending" : rawStatus;
  const page = toInt(url.searchParams.get("page"), 1);
  const pageSize = toInt(url.searchParams.get("pageSize"), DEFAULT_PAGE_SIZE);

  try {
    const result = await listBindRequests(db, {
      status: status,
      page: page,
      pageSize: pageSize,
      serverTime: serverTime
    });
    if (result.code !== 0) {
      return jsonResponse({ code: result.code, msg: result.msg, serverTime: serverTime }, 400);
    }
    return jsonResponse({
      code: 0,
      data: result.data,
      serverTime: serverTime
    }, 200);
  } catch (e) {
    console.error("[admin/bind-requests] list failed: " + (e && e.message ? e.message : e));
    return jsonResponse({
      code: 500,
      msg: "bind_request_list_failed",
      serverTime: serverTime
    }, 500);
  }
}

export async function onRequest(context) {
  if (context.request.method === "GET") return onRequestGet(context);
  return methodNotAllowed();
}
