# Pi Web - Development Notes

## 个人版长期依据（日常改动和升级均适用）

- 涉及个人行为、权限或上游同步前，先读[个人定制需求](docs/personal-requirements.md)和[上游差异](docs/upstream-divergences.md)，再读相关模块说明。前者记录应保留的结果，后者记录当前为何不同；不能把旧代码、临时修复或过去一次延期推定为永久需求。证据不明时保留现场，列出具体歧义和取舍。
- 新增或修改定制时同步维护需求、依据和验收场景；纯重构不改需求语义。未获用户明确决定不删除或降低已确认需求。上游等效满足时优先用上游，保留需求并更新满足方式；差异消除后移除对应记录，历史查 Git。

## 个人分支与升级惯例（用户说「升级 Pi Web」时执行）

- 以固定上游稳定版为内容基准，包含其新增、重构与删除。逐项核对四个个人模块，等效即复用，不足才适配。不整批移植个人主干，不从历史版本复活功能。AI 修复只有在目标版仍能证明问题且确有必要时才保留，记录证据和退出条件。保护现有数据、订阅、权限与运行隔离；不可兼得时先确认，不把安全边界当作可丢弃的旧补丁。
- 双向审核：标签→候选的每个差异都要对应需求、明确工程约束或可复现问题；当前主干→候选检查功能、历史数据、配置和操作入口有无意外损失。未采用的上游行为要说明原因，不以测试全绿代替。
- `main` 是唯一日常主干，包含个人定制，跟踪 `origin/main`（`lyx2145181/pi-web`）。`upstream` 仍为 `https://github.com/agegr/pi-web.git`，只读，不推送。不要再把 `main` 当上游镜像，不从旧 `ui-custom`、`daily` 或历史升级分支开始。主工作树用于管理 `main`；生产工作树运行从 `main` 发布的固定提交，允许 detached HEAD，不在生产树施工。用 `git worktree list` 和 systemd 查实际路径，不靠目录版本号猜。
- 先核对工作区、远端、生产提交与构建。`git fetch upstream --tags` 后默认选择最新稳定发布标签，固定提交；明确指定版本时以指定版本为准。查上次合入的上游标签，分别审阅个人差异与上游增量。若线上与主干不一致，先核实待发布变更，不丢失或夹带工作。
- 自 v0.26.1 重建内容基线后，升级优先增量适配，复用未受影响的个人实现和测试，不重复移植。内容以目标标签为准，Git 历史从固定本地 `main` 延续：在独立升级树对固定上游提交执行 `git merge --no-commit --no-ff`，逐项核查自动合并和冲突。需要另建纯上游对照树时，合成结果须与审定的目标内容一致。使用独立依赖、构建和测试环境，不恢复自动发布流程。确认最终树与验收树一致，变化则补验。不得重置主干、改写历史或用伪合并跳过核对。
- 在候选树执行 `npm ci`、类型检查、lint、`npm test`、Pi Buddy 独立安装与测试、正式构建、`E2E_SERVER_MODE=start npm run test:e2e`，核对个人功能与上游新增能力交界。Widget 改动须验证桌面和手机上短长内容同高、滚动、关闭和输入框位置。记录跳过项，检查 Git 差异、冲突标记与独立复核结果。
- 验证通过才固化候选，确认 `main` 未漂移，在主树 `git merge --ff-only <候选提交>`；不改写历史。发布使用该主干提交的已验证产物，不在运行目录覆盖 `.next`。按下方权限与空闲保护切换，工作目录和 `ExecStartPre` 构建检查必须一致，保留其他服务配置。核查实际进程目录、版本、首页、运行状态与会话列表，失败回退旧产物。维护任务已安排不等于切换成功，须查看结果。未获授权时，报告待执行的提交、推送或切换，不自行删除历史分支、工作树或回退版本。

## Personal production runtime and isolated development

The user `pi-web.service` owns port 30141 and runs in production mode (`npm run start:lan`) from existing build artifacts. Inspect `systemctl --user show pi-web.service -p WorkingDirectory` and that checkout's `.next/BUILD_ID` to identify the live checkout and build; a chat's cwd, Git branch or worktree selection does not switch the deployment. Never start a dev server, rebuild or replace dependencies in the live checkout while the service runs. Development and validation require a separate checkout, independent dependencies and `.next`, a private test HOME/agent directory, verified free loopback ports and bounded resource use; the upstream Quick Start and dev troubleshooting below must use that separate checkout and its own port, never the shared 30141. Preserve the original Pi configuration, credentials, sessions and browser environment; version changes do not authorize their migration. Shared-service changes and deployment require an explicit user request and an idle-session guard. Attached independent background processes must be checked before stopping the service: refuse the cutover unless their shutdown is also explicitly approved, and never restart them automatically. Commit and push only when explicitly requested.

## Quick Start

```bash
npm run dev   # port 30141
```

Typecheck: `node_modules/.bin/tsc --noEmit` · Lint: `npm run lint` · Tests: `npm test`

- **Dev server**: one `next dev` per checkout. Port 30141 may already serve Pi Web from another checkout: `lsof -nP -iTCP:30141 -sTCP:LISTEN` gives its pid, `lsof -a -p <pid> -d cwd` its folder. Reuse it only if the folder is yours; otherwise run `node_modules/.bin/next dev -H 127.0.0.1 -p <port>`.
- **Builds**: `npm run build` replaces the production build in `.next/` (not `.next/dev`). Never run it in a checkout whose `npm start` server is running.
- **`Module ... factory is not available`** in one tab is a stale HMR graph: reload the tab. If a fresh page and a direct request fail too, stop that dev process, move `.next/dev` away and start it again.
- **Next.js 16** differs from what you may remember: read an API's guide in `node_modules/next/dist/docs/` before using it.

---

## Principles

- **`demo/` is frozen** since November 2026: it has its own copies of the UI files, no longer synced with the app. Leave it alone unless a task is about the demo itself.
- **`site/` is the home page**: static files, plus a scene in `site/scene/` with its own build. The upstream download links must match the packaging scripts (`site/site.test.mjs`). This fork keeps ordinary CI only; no Pages, desktop, npm or GHCR publication.
- **Product scope**: a light web wrapper around pi, not an IDE or a platform of its own. Before adding a feature, check the out-of-scope list in [CONTRIBUTING.md](CONTRIBUTING.md).
- **Extension compatibility**: extensions written for the pi CLI must behave the same here. Fix display problems in the web client; never add pi-web-only options or fields to the extension API (`ctx.ui.*` options, `extension_ui_request`). Web cards are the one exception ([CONTRIBUTING.md](CONTRIBUTING.md), [ADR 0008](docs/adr/0008-web-plugins.md)). pi's TUI (`node_modules/@earendil-works/pi-tui`) is the reference for what an extension asking for something means.
- **Bug fixes**: fix a bug at its cause, reasoning from first principles and established best practice. Do not patch over the symptom.
- **Performance**: cost follows what changed, not how much there is. Sessions reach thousands of steps, with dozens of projects and runs at once. Before adding work to an event, a poll or a render, ask:
  - Does one more message or row recompute or re-render the old ones?
  - Does one change send the whole list or text again?
  - Does it run while the page is hidden, the panel is closed or nobody listens, without needing to?
  - Is the same file or response read twice?
  - What stops it at 100 times the size: a cap, a page, an expiry?

  Measure before and after, on a production build with long sessions. Where data is small or the action rare, just recompute: a cache or a delta can disagree with its source.
- **UI copy**: avoid unnecessary secondary labels and descriptions. Let the layout do the explaining.

Held by checks rather than prose: old Safari (`app/build-targets.test.mjs`, the lookbehind rule in `eslint.config.mjs`), pinned pi packages (`lib/pi-packages.test.mjs`), status colors (`app/status-color-contrast.test.mjs`), the site's download links (`site/site.test.mjs`), and the source paths these notes name (`lib/agent-docs.test.mjs`).

---

## Topic Notes

Design decisions and traps live in `docs/agents/`, one note per area; the reasons behind the larger ones in `docs/adr/`. Before changing a file, search the notes for its name without folder or extension (for a route, its area, such as `api/files`) and read the sections that name it:

```bash
grep -n "session-reader" docs/agents/*.md | cut -c1-200
```

No section does not mean no rule. When only a note's `Files:` line names the file, read that note's headings; with no hit at all (some lists use globs, and some files are in none), pick the note by topic below and read its headings. Read a whole note when you rework its area. Add new notes to the area's file, not here.

- [sessions.md](docs/agents/sessions.md): AgentSession lifecycle, `!` commands, fork and branching, session file reads and rewrites, SSE reconnect and running state, history caches, the browser's one connection for event streams, the Debug panel.
- [chat-transcript.md](docs/agents/chat-transcript.md): the chat transcript's rendering (messages, tool cards and their SSE events, Markdown, code, math, diagrams, notices, streaming, turn grouping, row performance) and the composer's focus and auto-grow.
- [session-sidebar.md](docs/agents/session-sidebar.md): the session sidebar (project groups, pins, archive, rows, toolbar and layouts), session search, the new-session bar, `#` session mentions, a session or folder that is gone.
- [tools.md](docs/agents/tools.md): tool presets and Chat only, exact system prompts, tool exposure, the codemode / tool-search / mcp built-ins, the read-only MCP policy, the Code mode and PowerShell switches.
- [mcp-runtime.md](docs/agents/mcp-runtime.md): the per-session MCP host and `/mcp` in the composer.
- [mcp-settings.md](docs/agents/mcp-settings.md): Settings › MCP: reads that run nothing, masking, row states and notices, the Code mode choice, trust, every `mcp.json` write and undo.
- [mcp-test-sign-in.md](docs/agents/mcp-test-sign-in.md): Settings › MCP Test and OAuth sign-in / sign-out.
- [mcp-add.md](docs/agents/mcp-add.md): Settings › MCP add pane and the paste importer.
- [models.md](docs/agents/models.md): default model and reasoning level, the first-run providers and the default after a sign-in, provider catalogs and credentials, `enabledModels`, the models.json editor.
- [files-and-access.md](docs/agents/files-and-access.md): the `/api/files` allow-list (the security boundary), worktrees and project grouping, the file tree, new folder / rename / move / delete, in-place text editing (ADR 0009), uploads and chat drops, file previews, web password throttling.
- [settings-ui.md](docs/agents/settings-ui.md): General settings, the Plugins and Skills routes, sidebar group switches, the shared `SettingsUi` blocks. Also before adding a settings section or add pane.
- [side-sessions.md](docs/agents/side-sessions.md): side chats (ADR 0007): the fork copy, the tool allow-list, the hidden boundary message, the shared tab, usage.
- [subagent-resources.md](docs/agents/subagent-resources.md): personal role grants, extension ownership, execution policy and versioned snapshots.
- [subagents.md](docs/agents/subagents.md): the built-in subagent setting, profiles, run status, completion notifications, the subagent tab, the Agents strip.
- [web-plugins.md](docs/agents/web-plugins.md): web cards for extension tools and commands (ADR 0008): registration and claims on the session's event bus, the card's root and module, the sandboxed frame, the fallback, a command card's placement and its right-panel tab.
- [client-platform.md](docs/agents/client-platform.md): global shortcuts, the top bar's panels, motion, the mobile keyboard, viewport and swipe, the sidebar's open state, the terminal, sound and notifications, parts loaded when first opened, the launcher.
