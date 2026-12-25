-- M1-S-6-B1：设备绑定申请表
--
-- 设计要点：
-- 1. 申请与会员主表分离：pending 只是"待审批事件"，不污染 members 语义。
-- 2. members.device_id 是唯一正式绑定字段；本表任何状态都**不会**改写它。
-- 3. 两条部分唯一索引（仅约束 status='pending'）同时解决：
--    - 同一会员不能有多个待审申请（防两台设备抢占）
--    - 同一设备不能有多个待审申请（防一设备刷多个号码）
-- 4. SQLite 部分索引条件不能引用"当前时间"，因此 expires_at 到期不会自动释放名额；
--    由申请接口在建新申请前，于**同一原子批次**内先把过期的 pending 置为 expired。
-- 5. 历史记录永久保留（approved / rejected / expired 均不删除）。

CREATE TABLE IF NOT EXISTS bind_requests (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    member_id     INTEGER NOT NULL REFERENCES members(id),
    phone         TEXT    NOT NULL,
    device_id     TEXT    NOT NULL,
    status        TEXT    NOT NULL DEFAULT 'pending'
                          CHECK (status IN ('pending', 'approved', 'rejected', 'expired')),
    created_at    INTEGER NOT NULL,
    expires_at    INTEGER NOT NULL,
    processed_at  INTEGER,
    processed_by  TEXT
);

-- 同一会员最多一个待审申请
CREATE UNIQUE INDEX IF NOT EXISTS idx_bind_requests_member_pending
    ON bind_requests(member_id) WHERE status = 'pending';

-- 同一设备最多一个待审申请
CREATE UNIQUE INDEX IF NOT EXISTS idx_bind_requests_device_pending
    ON bind_requests(device_id) WHERE status = 'pending';

-- 后台列表：按状态 + 时间倒序
CREATE INDEX IF NOT EXISTS idx_bind_requests_status_created
    ON bind_requests(status, created_at DESC);

-- 限流计数：按设备统计最近 N 秒的申请次数
CREATE INDEX IF NOT EXISTS idx_bind_requests_device_created
    ON bind_requests(device_id, created_at DESC);

-- 限流计数：按手机号统计最近 N 秒的申请次数
CREATE INDEX IF NOT EXISTS idx_bind_requests_phone_created
    ON bind_requests(phone, created_at DESC);
