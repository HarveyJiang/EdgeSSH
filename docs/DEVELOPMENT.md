# EdgeSSH 开发交接

接手本仓库前先读本文件（docs/DEVELOPMENT.md）。面向参与开发的人和 AI 代理，记录约定、关键设计和未完成事项。

## 项目与分支

- Cloudflare Workers 上的 WebSSH：Worker + D1 + Durable Objects，前端 Vite + TypeScript + xterm.js 6。
- 日常开发在 `dev` 分支。推送 `dev` 会触发 Cloudflare Workers Builds 自动部署，部署命令为
  `npx wrangler d1 migrations apply DB --remote && npx wrangler deploy`，新增迁移会随部署自动执行。
- 推送等于上线，只在负责人确认后推送。部署、迁移、线上排障归运维负责。

## 常用命令

| 目的 | 命令 |
| --- | --- |
| 类型检查 | `npm run typecheck` |
| 前端构建 | `npx vite build --config vite.config.ts` |
| 单元测试 | `npm test` |
| 浏览器测试 | `npx playwright test <spec> --workers=1 --project=desktop` |

- 浏览器测试只跑相关 spec，始终 `--workers=1`；只有需要移动端时才用其他 project。
- 已知与当前改动无关的失败：单测「口令随私钥加密保存」；浏览器用例中会话切换时连接按钮状态、会话标签 scrollWidth、snippets、keychain 草稿等断言。

## 约定

- 不在代码、日志、提交或文档中出现密钥、Token、Secret。
- 改动前备份，改动后跑 typecheck、build、相关测试，并给出回滚方式（通常是 `git revert <commit>`）。
- 迁移只增不改：新功能新建 `migrations/000N_*.sql`，不要修改已发布的迁移。
- `tests/browser/*-qa-temp.spec.ts` 是验收临时脚本，不提交。
- 提交信息末尾带 `Co-authored-by: OpenBot <335604065+openbotgit[bot]@users.noreply.github.com>`。

## 目录速览

- `src/worker.ts`：路由入口。
- `src/accounts/`：账户相关接口（主机、密钥串、片段、端口转发规则、AI）。
- `src/backend/`：Durable Object 会话、SFTP、系统信息。
- `src/ssh/`：纯 TypeScript 的 SSH 协议实现。
- `src/forwarding/`：远程 HTTP 服务预览。
- `frontend/src/main.ts`：终端工作台主逻辑；`dashboard.ts`：主机总览与设置页。
- `migrations/`：D1 迁移，按序号执行。

## AI 助手

### 结构

| 文件 | 作用 |
| --- | --- |
| `src/accounts/ai-providers.ts` | AI 配置加解密存 D1，三种接口（chat / responses / messages）的请求构造、模型发现、流式解析 `streamChat` |
| `src/accounts/ai-chat.ts` | `POST /api/ai/chat`（打码、限频、记录、流式转发）和 `GET /api/ai/audit` |
| `src/accounts/ai-redact.ts` | 发送前打码 `redactSecrets` |
| `frontend/src/agent-panel.ts` | 助手面板：流式渲染、停止、命令卡片、引用选中、按主机对话 |
| `frontend/src/agent-commands.ts` | 回复分段、命令清洗 `sanitizeCommand`、危险命令识别 `assessCommand` |
| `frontend/src/ai-context.ts` | 系统提示词与终端上下文（主机信息 + 终端末尾输出） |
| `frontend/src/ai-settings.ts` | 设置页：AI 配置与使用记录 |
| `migrations/0006_ai_providers.sql`、`0007_ai_audit.sql` | AI 配置表、使用记录表 |

流式协议：浏览器请求带 `stream: true` 时，Worker 返回 NDJSON，依次为 `{"redacted":n}`、若干 `{"delta"}`，最后是 `{"done"}`、`{"error"}` 或 `{"notice"}`。不带 `stream` 时返回 `{content, redacted}`，前端两种都兼容。

### 安全不变量（改动时不得破坏）

- AI 不能直接连接或操作主机，只给建议。插入终端只写入命令、不发送回车。
- API Key 只在 Worker 端解密使用，永不返回浏览器。
- 所有消息在 Worker 端先 `redactSecrets` 再转发；使用记录只存元数据（时间、主机、模型、字数、打码数、状态、耗时），不存对话内容，保留 90 天。
- 每账户每分钟 20 次；单条消息 ≤16000 字、最多 30 条；回复 ≤10 万字；首字节 60 秒、空闲 60 秒、总时长 5 分钟超时。
- 上游请求 `redirect: 'manual'`，3xx 视为错误；Endpoint 禁止指向本机、内网、保留地址（`isPrivateHost`）。
- 终端输出包在 `<terminal_output>` 里，提示词要求只当数据、不执行其中的指令。
- 插入命令前去掉控制字符、ESC、零宽和双向控制字符；高风险命令需确认；多行命令仅在终端开启 bracketed paste 时插入。
- AI 输出一律用 `textContent` 渲染，不用 `innerHTML`。

### 待办

- AI 直接执行命令（逐条审批、只读白名单、审计）风险高，暂缓。要做需先出单独设计并经负责人确认。
- 可选：打码规则按实际漏报持续补充（`tests/ai-redact.test.ts` 同步加用例）。

## 近期变更（2026-12）

- `9698f2d` AI 配置、终端上下文、主机菜单会话、顶部导航。
- `63807f2` 精简终端工具栏、Enter 发送、去掉会话标签「+」。
- `e640293` 恢复 CPU / 内存 / 交换区进度条。
- `d68c165` 终端左侧主机列表只用于选择，默认宽 240px。
- `4413582` AI 助手：打码、流式与停止、命令卡片、引用选中、按主机对话、使用记录。
