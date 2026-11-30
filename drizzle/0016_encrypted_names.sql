-- 字段级加密：姓名改为密文存储（enc:v1:<iv>:<密文>），
-- 精确比对改用带密钥的盲索引 name_hash（HMAC-SHA256），数据库里不再出现明文姓名。
ALTER TABLE roster ADD COLUMN name_hash TEXT;
ALTER TABLE roster_reports ADD COLUMN name_hash TEXT;
ALTER TABLE roster_report_approvals ADD COLUMN name_hash TEXT;
ALTER TABLE password_resets ADD COLUMN name_hash TEXT;
CREATE INDEX IF NOT EXISTS roster_name_hash ON roster(student, name_hash);
