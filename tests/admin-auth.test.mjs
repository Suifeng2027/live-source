// 管理员鉴权（functions/_lib/auth.js checkAdminAuth）自动化测试
//
// 全部用例都在本地完成：
//   - 自签名 RSA 密钥对 + 进程内模拟 Cloudflare JWKS 端点（替换 globalThis.fetch）
//   - 不访问真实 Cloudflare JWKS / 真实 Preview / Production / 真实 Service Token / 真实 D1
//   - 走的是真实的 checkAdminAuth() 完整验签路径，不测独立辅助函数
//
// 命名与 MYTV A7-5.3-11-S1-C 报告中的用例编号一一对应（P0-xx / P1-xx / P2-xx）。

import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

import { checkAdminAuth } from "../functions/_lib/auth.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");

// ============================================================
// 0. 测试环境常量与密钥
// ============================================================

const TEAM = "https://mytv-auth-test.cloudflareaccess.com";
// 第二个 team domain 专用于「JWKS 不可用」用例：缓存键不同，才能真实验证抓取失败分支
const TEAM_JWKS_DOWN = "https://mytv-auth-jwks-down.cloudflareaccess.com";
const AUD = "s1c-test-aud-0000000000000000000000000000000000000000000000000000000000";

const KID = "test-kid-primary";
const CLIENT_ID = "a1b2c3d4e5f60718293a4b5c6d7e8f90.access";
const OTHER_CLIENT_ID = "ffffffffffffffffffffffffffffffff.access";

const NOW = Math.floor(Date.now() / 1000);

const { publicKey: PUBLIC_KEY, privateKey: PRIVATE_KEY } = generateKeyPairSync("rsa", {
  modulusLength: 2048
});
const PUBLIC_JWK = PUBLIC_KEY.export({ format: "jwk" });
PUBLIC_JWK.kid = KID;
PUBLIC_JWK.alg = "RS256";
PUBLIC_JWK.use = "sig";

// 只用于「kid 不在 JWKS 中」用例：签名有效，但公钥从未发布
const { privateKey: UNPUBLISHED_PRIVATE_KEY } = generateKeyPairSync("rsa", { modulusLength: 2048 });

const JWKS_BODY = { keys: [PUBLIC_JWK] };

// 模拟 Access 的 JWKS 端点；不产生任何外部网络请求
const originalFetch = globalThis.fetch;
let fetchCallCount = 0;
globalThis.fetch = async function (url) {
  fetchCallCount++;
  const target = String(url);
  if (target === TEAM + "/cdn-cgi/access/certs") {
    return new Response(JSON.stringify(JWKS_BODY), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  }
  if (target === TEAM_JWKS_DOWN + "/cdn-cgi/access/certs") {
    return new Response("upstream down", { status: 500 });
  }
  throw new Error("unexpected fetch in test: " + target);
};
test.after(function () {
  globalThis.fetch = originalFetch;
});

// ============================================================
// 1. 工具函数
// ============================================================

function b64url(input) {
  return Buffer.from(input).toString("base64url");
}

/** 构造 JWT；payload 原样序列化，头部可覆盖 alg/kid */
function makeJwt(payload, options) {
  const opts = options || {};
  const header = { alg: opts.alg || "RS256", kid: opts.kid === undefined ? KID : opts.kid, typ: "JWT" };
  const head = b64url(JSON.stringify(header));
  const body = b64url(JSON.stringify(payload));
  const signingInput = head + "." + body;
  if (opts.alg === "none") return signingInput + "." + b64url("x");
  if (opts.alg && opts.alg !== "RS256") return signingInput + "." + b64url("not-an-rs256-signature");
  const key = opts.privateKey || PRIVATE_KEY;
  return signingInput + "." + b64url(cryptoSign("RSA-SHA256", Buffer.from(signingInput), key));
}

/** 交互式管理员身份（Access identity-based JWT） */
function userPayload(overrides) {
  return Object.assign(
    {
      aud: [AUD],
      email: "owner@example.com",
      exp: NOW + 3600,
      iat: NOW - 30,
      nbf: NOW - 30,
      iss: TEAM,
      type: "app",
      sub: "6f0d2c1e-1111-4c1e-9a6b-000000000001",
      country: "CN"
    },
    overrides || {}
  );
}

/** Service Token 身份（Access service-token JWT，官方 payload 无 email） */
function serviceTokenPayload(overrides) {
  return Object.assign(
    {
      type: "app",
      aud: [AUD],
      exp: NOW + 3600,
      iss: TEAM,
      common_name: CLIENT_ID,
      iat: NOW - 30,
      sub: ""
    },
    overrides || {}
  );
}

function baseEnv(overrides) {
  return Object.assign(
    {
      ACCESS_TEAM_DOMAIN: TEAM,
      ACCESS_AUD: AUD,
      ACCESS_SERVICE_TOKEN_IDS: CLIENT_ID
    },
    overrides || {}
  );
}

/**
 * 构造 Pages Functions 的 context。
 * data 与返回的 context 共享同一引用，便于断言审计身份。
 */
function makeContext(options) {
  const opts = options || {};
  const headers = new Headers();
  if (opts.token !== null && opts.token !== undefined) {
    headers.set("Cf-Access-Jwt-Assertion", opts.token);
  }
  const extra = opts.headers || {};
  Object.keys(extra).forEach(function (name) {
    headers.set(name, extra[name]);
  });
  const context = {
    request: new Request(opts.url || "https://example.com/api/admin/bind-requests", {
      method: opts.method || "GET",
      headers: headers
    }),
    env: opts.env === undefined ? baseEnv() : opts.env,
    data: opts.data === undefined ? {} : opts.data
  };
  return context;
}

/** 调用真实 checkAdminAuth，同时捕获 console.error 中的拒绝原因 */
async function callAuth(context) {
  const reasons = [];
  const originalError = console.error;
  console.error = function (message) {
    reasons.push(String(message));
  };
  try {
    const res = await checkAdminAuth(context);
    return { res: res, reasons: reasons };
  } finally {
    console.error = originalError;
  }
}

function reasonOf(reasons) {
  for (let i = reasons.length - 1; i >= 0; i--) {
    const m = /^\[admin\/auth\] (?:rejected|unavailable): (.+)$/.exec(reasons[i]);
    if (m) return m[1];
  }
  return "";
}

/** 断言 401 且拒绝原因精确匹配（原因只出现在服务端日志，响应体不泄露） */
async function expectUnauthorized(context, expectedReason) {
  const out = await callAuth(context);
  assert.ok(out.res instanceof Response, "应当返回 Response");
  assert.equal(out.res.status, 401);
  const body = await out.res.json();
  assert.equal(body.code, 401);
  assert.equal(body.msg, "unauthorized");
  assert.equal(reasonOf(out.reasons), expectedReason);
  return context;
}

/** 断言 503（认证配置或 JWKS 不可用） */
async function expectUnavailable(context, expectedReason) {
  const out = await callAuth(context);
  assert.equal(out.res.status, 503);
  const body = await out.res.json();
  assert.equal(body.code, 503);
  assert.equal(body.msg, "auth_unavailable");
  assert.equal(reasonOf(out.reasons), expectedReason);
}

/** 断言通过：checkAdminAuth 返回 null，且审计身份精确等于期望值 */
async function expectPass(context, expectedAdmin) {
  const out = await callAuth(context);
  assert.equal(out.res, null, "通过时首个返回值为 null");
  assert.equal(context.data.admin, expectedAdmin);
  return context;
}

// ============================================================
// 2. P0：核心身份判定
// ============================================================

test("P0-01 合法交互式管理员 JWT（含 email）通过，审计身份为 email", async function () {
  const context = makeContext({ token: makeJwt(userPayload()) });
  await expectPass(context, "owner@example.com");
});

test("P0-02 合法 Service Token JWT（type=app 且 Client ID 在白名单）通过", async function () {
  const context = makeContext({ token: makeJwt(serviceTokenPayload()) });
  await expectPass(context, "service-token:" + CLIENT_ID);
});

test("P0-03 白名单缺失时 Service Token 被拒绝（默认拒绝）", async function () {
  const env = baseEnv({ ACCESS_SERVICE_TOKEN_IDS: undefined });
  const context = makeContext({ token: makeJwt(serviceTokenPayload()), env: env });
  await expectUnauthorized(context, "service_token_not_allowed");
});

test("P0-03b 白名单为空字符串时 Service Token 被拒绝", async function () {
  const env = baseEnv({ ACCESS_SERVICE_TOKEN_IDS: "" });
  const context = makeContext({ token: makeJwt(serviceTokenPayload()), env: env });
  await expectUnauthorized(context, "service_token_not_allowed");
});

test("P0-04 Client ID 不在白名单时被拒绝", async function () {
  const env = baseEnv({ ACCESS_SERVICE_TOKEN_IDS: OTHER_CLIENT_ID });
  const context = makeContext({ token: makeJwt(serviceTokenPayload()), env: env });
  await expectUnauthorized(context, "service_token_not_allowed");
});

test("P0-05 仅部分匹配（前缀/后缀/子串）一律拒绝，不做模糊匹配", async function () {
  // 白名单是 Client ID 的前缀
  await expectUnauthorized(
    makeContext({
      token: makeJwt(serviceTokenPayload()),
      env: baseEnv({ ACCESS_SERVICE_TOKEN_IDS: "a1b2c3d4e5f60718293a4b5c6d7e8f90" })
    }),
    "service_token_not_allowed"
  );
  // 白名单是 Client ID 的超集
  await expectUnauthorized(
    makeContext({
      token: makeJwt(serviceTokenPayload()),
      env: baseEnv({ ACCESS_SERVICE_TOKEN_IDS: CLIENT_ID + "-extra" })
    }),
    "service_token_not_allowed"
  );
  // 白名单包含目标串作为子串
  await expectUnauthorized(
    makeContext({
      token: makeJwt(serviceTokenPayload()),
      env: baseEnv({ ACCESS_SERVICE_TOKEN_IDS: "prefix-" + CLIENT_ID })
    }),
    "service_token_not_allowed"
  );
});

test("P0-06 Service Token 身份缺少 common_name 时被拒绝", async function () {
  const payload = serviceTokenPayload();
  delete payload.common_name;
  // 无 common_name 会落到交互式分支，但没有 email → 依旧 401
  await expectUnauthorized(makeContext({ token: makeJwt(payload) }), "invalid_email");
});

test("P0-07 payload.type 为 org 时拒绝（即使 common_name 在白名单）", async function () {
  const context = makeContext({ token: makeJwt(serviceTokenPayload({ type: "org" })) });
  await expectUnauthorized(context, "service_token_type_invalid");
});

test("P0-08 缺少 Cf-Access-Jwt-Assertion 时拒绝", async function () {
  await expectUnauthorized(makeContext({ token: null }), "missing_token");
});

test("P0-09 仅提供 Cf-Access-Authenticated-User-Email 明文头、无 JWT 时拒绝", async function () {
  const context = makeContext({
    token: null,
    headers: { "Cf-Access-Authenticated-User-Email": "attacker@example.com" }
  });
  await expectUnauthorized(context, "missing_token");
});

test("P0-10 Service Token 伪造 email 字段不能绕过 type 与白名单检查", async function () {
  // 白名单不包含该 Client ID：即便伪造了合法 email，也必须拒绝
  const forged = serviceTokenPayload({ email: "evil@example.com" });
  const env = baseEnv({ ACCESS_SERVICE_TOKEN_IDS: OTHER_CLIENT_ID });
  await expectUnauthorized(makeContext({ token: makeJwt(forged), env: env }), "service_token_not_allowed");

  // 伪造 email 且 type=org：仍然被 type 检查拦下
  const forgedOrg = serviceTokenPayload({ email: "evil@example.com", type: "org" });
  await expectUnauthorized(makeContext({ token: makeJwt(forgedOrg) }), "service_token_type_invalid");
});

// ============================================================
// 3. P1：验签与 Claims 校验（两类身份共用）
// ============================================================

test("P1-11 签名被篡改时拒绝", async function () {
  const token = makeJwt(serviceTokenPayload());
  const parts = token.split(".");
  // 改动 payload 但保留原签名
  const tampered = parts[0] + "." + b64url(JSON.stringify(serviceTokenPayload({ exp: NOW + 7200 }))) + "." + parts[2];
  await expectUnauthorized(makeContext({ token: tampered }), "signature_verify_failed");
});

test("P1-11b 冒用未发布密钥签名时拒绝", async function () {
  const token = makeJwt(userPayload(), { privateKey: UNPUBLISHED_PRIVATE_KEY });
  await expectUnauthorized(makeContext({ token: token }), "signature_verify_failed");
});

test("P1-12 错误 ISS 时拒绝", async function () {
  const token = makeJwt(serviceTokenPayload({ iss: "https://other-team.cloudflareaccess.com" }));
  await expectUnauthorized(makeContext({ token: token }), "invalid_issuer");
});

test("P1-13 错误 AUD 时拒绝", async function () {
  const token = makeJwt(serviceTokenPayload({ aud: ["another-application-aud"] }));
  await expectUnauthorized(makeContext({ token: token }), "invalid_audience");
});

test("P1-13b aud 为字符串且匹配时通过（保留原有字符串形态支持）", async function () {
  const context = makeContext({ token: makeJwt(serviceTokenPayload({ aud: AUD })) });
  await expectPass(context, "service-token:" + CLIENT_ID);
});

test("P1-14 JWT 过期时拒绝", async function () {
  const token = makeJwt(serviceTokenPayload({ exp: NOW - 10 }));
  await expectUnauthorized(makeContext({ token: token }), "invalid_exp");
});

test("P1-14b exp 非法类型时拒绝", async function () {
  const token = makeJwt(serviceTokenPayload({ exp: String(NOW + 3600) }));
  await expectUnauthorized(makeContext({ token: token }), "invalid_exp");
});

test("P1-15 nbf 超前超出容差时拒绝", async function () {
  const token = makeJwt(serviceTokenPayload({ nbf: NOW + 600 }));
  await expectUnauthorized(makeContext({ token: token }), "invalid_nbf");
});

test("P1-15b nbf 在 60 秒容差内时通过", async function () {
  const context = makeContext({ token: makeJwt(serviceTokenPayload({ nbf: NOW + 30 })) });
  await expectPass(context, "service-token:" + CLIENT_ID);
});

test("P1-16 alg=none 时拒绝", async function () {
  const token = makeJwt(serviceTokenPayload(), { alg: "none" });
  await expectUnauthorized(makeContext({ token: token }), "unsupported_alg");
});

test("P1-17 alg=HS256 时拒绝", async function () {
  const token = makeJwt(serviceTokenPayload(), { alg: "HS256" });
  await expectUnauthorized(makeContext({ token: token }), "unsupported_alg");
});

test("P1-18 kid 缺失时拒绝", async function () {
  const token = makeJwt(serviceTokenPayload(), { kid: "" });
  await expectUnauthorized(makeContext({ token: token }), "missing_kid");
});

test("P1-19 kid 不存在于 JWKS 时拒绝", async function () {
  const token = makeJwt(serviceTokenPayload(), { kid: "not-published-kid" });
  await expectUnauthorized(makeContext({ token: token }), "unknown_kid");
});

test("P1-20 JWKS 获取失败时返回原有 503 配置错误响应", async function () {
  const env = baseEnv({ ACCESS_TEAM_DOMAIN: TEAM_JWKS_DOWN });
  const context = makeContext({ token: makeJwt(serviceTokenPayload()), env: env });
  await expectUnavailable(context, "jwks_fetch_failed");
});

test("P1-20b ACCESS_AUD 缺失时返回原有 503 配置错误响应", async function () {
  const env = baseEnv({ ACCESS_AUD: undefined });
  await expectUnavailable(makeContext({ token: makeJwt(serviceTokenPayload()), env: env }), "invalid_aud");
});

test("P1-20c ACCESS_TEAM_DOMAIN 非法时返回原有 503 配置错误响应", async function () {
  const env = baseEnv({ ACCESS_TEAM_DOMAIN: "http://evil.example.com" });
  await expectUnavailable(makeContext({ token: makeJwt(serviceTokenPayload()), env: env }), "invalid_team_domain");
});

test("P1-21 非法 ACCESS_SERVICE_TOKEN_IDS 配置安全拒绝且不意外放行", async function () {
  // 纯空白 / 纯逗号 → 解析为空白名单 → 全部拒绝
  await expectUnauthorized(
    makeContext({ token: makeJwt(serviceTokenPayload()), env: baseEnv({ ACCESS_SERVICE_TOKEN_IDS: "   " }) }),
    "service_token_not_allowed"
  );
  await expectUnauthorized(
    makeContext({ token: makeJwt(serviceTokenPayload()), env: baseEnv({ ACCESS_SERVICE_TOKEN_IDS: ",,," }) }),
    "service_token_not_allowed"
  );
  // 含内部空白的项被丢弃，绝不参与匹配
  await expectUnauthorized(
    makeContext({
      token: makeJwt(serviceTokenPayload({ common_name: "a1b2 c3d4" })),
      env: baseEnv({ ACCESS_SERVICE_TOKEN_IDS: "a1b2 c3d4" })
    }),
    "service_token_not_allowed"
  );
  // 非字符串类型（数组）同样退化为空白名单
  await expectUnauthorized(
    makeContext({ token: makeJwt(serviceTokenPayload()), env: baseEnv({ ACCESS_SERVICE_TOKEN_IDS: [CLIENT_ID] }) }),
    "service_token_not_allowed"
  );
  // 非法配置不得影响交互式用户通路
  await expectPass(
    makeContext({ token: makeJwt(userPayload()), env: baseEnv({ ACCESS_SERVICE_TOKEN_IDS: ",,," }) }),
    "owner@example.com"
  );
});

test("P1-21b 白名单项首尾空白被 trim 后仍可精确匹配", async function () {
  const env = baseEnv({ ACCESS_SERVICE_TOKEN_IDS: "  " + OTHER_CLIENT_ID + " , " + CLIENT_ID + "  " });
  const context = makeContext({ token: makeJwt(serviceTokenPayload()), env: env });
  await expectPass(context, "service-token:" + CLIENT_ID);
});

// ============================================================
// 4. P2：审计身份、身份头信任、路由守卫
// ============================================================

test("P2-22 Service Token 通过后审计身份为 service-token:<完整 ClientID>", async function () {
  const context = makeContext({ token: makeJwt(serviceTokenPayload()) });
  await expectPass(context, "service-token:" + CLIENT_ID);
  assert.equal(context.data.admin, "service-token:" + CLIENT_ID);
  // 必须是完整 Client ID，不得截断、不得大小写归一
  assert.ok(context.data.admin.endsWith(CLIENT_ID));
  assert.ok(!context.data.admin.includes("@"), "服务令牌身份不得伪装成邮箱");
  assert.notEqual(context.data.admin, "service-token:" + CLIENT_ID.slice(0, 16));
});

test("P2-23 交互式管理员通过后审计身份仍为原 email（行为未改变）", async function () {
  const context = makeContext({ token: makeJwt(userPayload({ email: "admin@mytv.example" })) });
  await expectPass(context, "admin@mytv.example");
  assert.equal(context.data.admin, "admin@mytv.example");
});

test("P2-23b email 缺失或非法格式时拒绝（交互式通路未被削弱）", async function () {
  await expectUnauthorized(makeContext({ token: makeJwt(userPayload({ email: undefined })) }), "invalid_email");
  await expectUnauthorized(makeContext({ token: makeJwt(userPayload({ email: "not-an-email" })) }), "invalid_email");
  await expectUnauthorized(makeContext({ token: makeJwt(userPayload({ email: "   " })) }), "invalid_email");
});

test("P2-24 始终不读取 Cf-Access-Authenticated-User-Email 作为认证依据", async function () {
  // 行为断言：带合法 JWT 时该头不能覆盖审计身份
  const context = makeContext({
    token: makeJwt(userPayload()),
    headers: { "Cf-Access-Authenticated-User-Email": "spoofed@example.com" }
  });
  await expectPass(context, "owner@example.com");

  // 行为断言：JWT 无效时该头不能救活请求
  await expectUnauthorized(
    makeContext({
      token: null,
      headers: { "Cf-Access-Authenticated-User-Email": "spoofed@example.com" }
    }),
    "missing_token"
  );

  // 静态断言：auth.js 只读取 Cf-Access-Jwt-Assertion 一个身份头
  const source = readFileSync(join(ROOT, "functions", "_lib", "auth.js"), "utf8");
  const headerReads = source.match(/headers\.get\(/g) || [];
  assert.equal(headerReads.length, 1, "auth.js 只允许存在一处 headers.get");
  assert.ok(source.includes('headers.get("Cf-Access-Jwt-Assertion")'));
  assert.ok(!source.includes("Cf-Access-Authenticated-User-Email\"") ||
    source.includes("不接受 Bearer / Cookie / Cf-Access-Authenticated-User-Email"),
    "不得把 Cf-Access-Authenticated-User-Email 作为取值来源");
});

test("P2-25 五类管理 API 路由仍统一执行 checkAdminAuth（缺 JWT 一律 401）", async function () {
  const routes = [
    ["functions/api/admin/members.js", ["onRequestGet", "onRequestPost", "onRequest"]],
    ["functions/api/admin/members/[id].js", ["onRequestGet", "onRequestPatch", "onRequest"]],
    ["functions/api/admin/bind-requests.js", ["onRequestGet", "onRequest"]],
    ["functions/api/admin/bind-requests/[id].js", ["onRequestPatch", "onRequest"]],
    ["functions/api/admin/logs.js", ["onRequestGet", "onRequest"]]
  ];

  for (const entry of routes) {
    const relativePath = entry[0];
    const handlerNames = entry[1];
    const absolutePath = join(ROOT, relativePath);

    // 静态断言：必须导入并使用 checkAdminAuth
    const source = readFileSync(absolutePath, "utf8");
    assert.ok(/_lib\/auth\.js/.test(source), relativePath + " 必须从 _lib/auth.js 导入鉴权");
    assert.ok(source.includes("checkAdminAuth(context)"), relativePath + " 必须调用 checkAdminAuth(context)");

    // 行为断言：逐个 handler 在无 JWT 时都必须 401（且不能先去碰数据库）
    const mod = await import(pathToFileURL(absolutePath).href);
    for (const handlerName of handlerNames) {
      assert.equal(typeof mod[handlerName], "function", relativePath + " 缺少导出 " + handlerName);
      const context = makeContext({
        token: null,
        method: handlerName === "onRequestPost" ? "POST" : handlerName === "onRequestPatch" ? "PATCH" : "GET",
        url: "https://example.com/api/admin/x"
      });
      // env 里故意不提供 MEMBERS_DB：若鉴权不是第一道关卡，会先拿到 500 而不是 401
      const originalError = console.error;
      console.error = function () {};
      let res;
      try {
        res = await mod[handlerName](context);
      } finally {
        console.error = originalError;
      }
      assert.equal(res.status, 401, relativePath + " -> " + handlerName + " 未先执行鉴权");
      const body = await res.json();
      assert.equal(body.msg, "unauthorized");
    }
  }
});
