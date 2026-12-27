-- AI 助手使用记录：只记元数据（时间、主机、配置、模型、字数、打码处数、结果），不存提问和回复正文。
CREATE TABLE IF NOT EXISTS ai_audit (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  provider_id TEXT,
  provider_name TEXT NOT NULL,
  model TEXT NOT NULL,
  host TEXT NOT NULL DEFAULT '',
  request_chars INTEGER NOT NULL,
  redacted INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  reply_chars INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS ai_audit_account_created ON ai_audit(account_id, created_at);
