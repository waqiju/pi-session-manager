# Extension 字典（extensions/garden.ts）

pi 扩展形态：会话生命周期内自动把**当前 session** 转成四级 markdown（默认只导 l1/l3，`PI_GARDEN_LEVELS` 配置）。
渲染核心在 `src/`（与 CLI 同源），扩展只做事件接线，因此输出、增量语义与 CLI 完全一致。

## 安装

| 方式 | 命令 | 适用 |
|------|------|------|
| 本地路径 | `pi install /path/to/pi-session-manager` | 开发期；不拷贝，改完 `/reload` 即生效 |
| git package | `pi install https://github.com/waqiju/pi-session-manager` | 稳定后分发 |
| 临时试用 | `pi -e /path/to/pi-session-manager` | 单次运行 |

> **git package 不自动更新**：pi 把 git 包 clone 到 `~/.pi/agent/git/<host>/<org>/<repo>` 后不再同步。
> 推送新修复后必须 `pi update https://github.com/waqiju/pi-session-manager`（或裸 `pi update` 更新全部）
> 刷新 clone 并重启 pi，否则一直跑旧代码。（2026-09-15 实例：Ctrl+N 修复已推送但“无效”，
> 查得 clone 落后 4 个提交。）

## 可选个人快捷键（Ctrl+G）

默认安装不接管 Pi 主输入框的按键。若希望 Ctrl+G 直接打开 `/garden`，可安装
仓库中的 [个人扩展示例](../../../examples/personal-shortcuts/garden-shortcut.ts)，并合并
[按键配置示例](../../../examples/personal-shortcuts/keybindings.json)：

1. 将 `examples/personal-shortcuts/garden-shortcut.ts` 复制到
   `~/.pi/agent/extensions/garden-shortcut.ts`（自定义 agent directory 时使用对应目录）。
2. 将示例 JSON 的两个字段合并到 `~/.pi/agent/keybindings.json`；文件不存在可直接复制，
   已有文件不要覆盖其他配置。
3. 在 Pi 中 `/reload`，用 `/hotkeys` 检查绑定。

主输入框 Ctrl+G 打开 garden；Ctrl+E 打开外部编辑器；End 仍移到行末。
`app.editor.external` 必须从 Ctrl+G 迁走，否则 Pi 的保留快捷键会阻止扩展注册；
`tui.editor.cursorLineEnd: ["end"]` 替换默认 `["end", "ctrl+e"]`，释放 Ctrl+E，
不是新增 End。外部编辑器仍由 `externalEditor` / `$VISUAL` / `$EDITOR` / 平台默认选择。

扩展通过 `sendUserMessage("/garden", { expandPromptTemplates: true })` 分发命令，
不修改输入框草稿，也不向模型提交普通消息；garden 命令未加载时不执行。
选择器内部 Ctrl+G 仍是反向同步，Esc 取消后回到原输入框。
该示例不在包的自动加载列表中，包更新不会覆盖已复制的个人配置。

## 触发点

| pi 事件 | 作用 |
|---------|------|
| `session_start` | 补漏：crash / kill -9 后恢复时追上 |
| `agent_settled` | live 转换（防抖，见 `PI_GARDEN_LIVE_INTERVAL_S`） |
| `session_compact` | compaction 章节边界 |
| `session_shutdown` | 终态保证；quit / new / resume / fork / reload 均触发 |
| `session_info_changed` | 会话 metadata 变更（如 `/name` 改名）；改名会更新文件名 slug，旧文件由增量清理删除 |

所有触发共享 `processFile` 的增量判断（mtime + `GARDEN_VERSION`），重复触发近零成本。
ephemeral session（无 session 文件）静默跳过；非常规路径布局（不在 `.../sessions/<sub>/` 下）静默跳过。

## 命令

| 命令 | 作用 |
|------|------|
| `/garden` | 快速 session 选择器（等位 /resume，见下节） |
| `/gardener-output` | 立即转换当前 session，notify 结果 |
| `/gardener-output all` | 全量回填整个 sessions 树（等价 CLI 目录模式）；收尾重建有变化目录的 index.md |
| `/gardener-output index` | 重建当前项目 garden 目录的 index.md（不转换） |
| `/gardener-open [lN]` | SSH 下输出网页预览 URL，非 SSH 下用默认浏览器打开 md；**打开前必定增量转换**（isUpToDate 三项比对，新鲜时近乎零成本），以写路径返回的真实文件名定位——不自算文件名（单 session 组重算序号恒 001，撞 slug 会开错文件；2026-09-24 实例）；默认取存在的最高级别（l3>l2>l1>l0），可指定级别（不在默认导出集时按需只生成该级别）；转换失败则 open 失败，不做只读兜底 |
| `/gardener-open index` | 重建当前项目目录的 index.md 并用默认浏览器打开（打开前总是重建，保证看到最新） |

## /garden 快速选择器

等位内建 /resume（fork 树 / 搜索 / 改名 / 删除 / scope 切换），但**自绘组件 + md 数据源**，
慢盘（drvfs）上比内建快一个数量级。两个设计点：

### 自绘组件（extensions/garden-selector.ts）

不用 pi 的 `SessionSelectorComponent`：其 `buildSessionTree` 对每个 session 调 3 次
`canonicalizePath`（= `realpathSync`），而 `~/.pi/agent/sessions` 是 drvfs symlink 时
单次 ~23ms —— 315 session 首次渲染 ≈22s，且**搜索清空 / 切 scope / 增删后重付**，
每按键渲染还有 ~230ms 的当前行判定开销（pi 0.85.1 实测）。本组件零 `realpathSync`：
fork 树按 jsonl 文件名（basename）配对（`src/session-tree.ts`，文件名含 uuid 全局唯一，
跨路径风格——symlink / Windows 反斜杠遗留——都能配对），当前 session 高亮是字符串比较。
零运行时 pi 依赖（theme / keybindings 由 `ctx.ui.custom` 工厂注入结构化接口），
node --test 可直测（test/garden-selector.test.ts）。

### Fullscreen 翻页（Pi 1.5+）

自绘选择器声明 `capturesViewportInput = true`，让 Pi 将焦点组件的翻页键交给
Garden，而不是先滚动聊天记录。不改成 overlay，也不全局禁用聊天翻页。
搜索列表继续使用注入的 `tui.select.pageUp/pageDown` 绑定；重命名、确认和加载期间
也保留输入所有权，未使用的翻页键不穿透到聊天。关闭后由 `ctx.ui.custom()` 恢复
编辑器焦点，聊天翻页恢复。builtin 回退分支由 Pi 自带选择器管理输入所有权。

此修复依赖 Pi 1.5 的组件输入所有权机制；Pi 1.3 不识别该属性，其 fullscreen
拦截问题不会因此修复。regular 模式行为不变。

### md 数据源（src/session-list.ts）

只读 garden 产物，不再读 jsonl（假设转换常驻、产物最新）：

- 每个 base 取最优级别（l3 > l2 > l1 > l0，与默认导出级别对齐），一次有界读（正文上限 1MB，仅 frontmatter 时 4KB）；
  frontmatter 提供 id / cwd / started / ended / name / messages 计数 / `source`（jsonl 文件名）
  / `parent_session`（fork 链）；正文提供 firstMessage（首个 `## 🙋 User` 小节）与
  allMessagesText（全文搜索语料，`PI_GARDEN_SELECTOR_FULLTEXT=0` 关闭）。
- jsonl 路径由 `<sessionsRoot>/<sub>/<source>` 重建；选中时才 `existsSync` 校验
  （列表期不查，315 次 syscall ≈7s 不值得）；jsonl 已删 → notify（md 归档仍在）。
- 无 `source` 字段的旧版产物跳过——升级后跑一次 `/gardener-output all` 回填即全量出现。
- 同 session 多份产物（改名/重编号残留）去重：新命名风格优先，同风格取 mtime 新者。

### 与内建的功能差异

保留：fork 树（threaded）、搜索（fuzzy token / `"phrase"` 精确 / `re:` 正则，语法同内建）、
Tab scope（current/all 都缓存，二次切换零开销）、Ctrl+R 改名（`SessionManager.appendSessionInfo`
同路径 + 立即重转 md 同步新名）、Ctrl+D 删除（trash 优先回退 unlink 删 jsonl；按 frontmatter
session_id 清全部 md 产物；内存移除，**不做内建那样的全量重载**）。
新增：Ctrl+N 新建子会话（`ctx.newSession({ parentSession })`；内建选择器已无此键——pi 0.85.1
把 ctrl+n 默认绑定挪给了 `app.session.toggleNamedFilter`）、Ctrl+Y 复制子树到剪贴板
（粘贴给其他 AI 作 context，格式为目标 AI 优化：自解释头部说清 fork 语义与级别规则；
树行内联 `[n] 名称 — msgs · size · 日期`，无名节点回退首条消息摘要；同编号绝对路径清单
——不用 `~`，部分读文件工具不展开。每个 session 取实际存在的最高级别 md；>99 硬拒；
平台剪贴板使用 Pi 公开 `copyToClipboard` API（动态加载、异步），本地走原生能力，
SSH/MOSH 下发送 OSC 52 到客户端终端，无客户端助手。选择器复制期间防重复触发，
异常给 toast；dispose 后不再更新 UI。远程成功提示仅为“已发送复制请求”，不能验证终端
是否支持/允许 OSC 52（tmux 也需允许传递）。Base64 >100,000 字符预先拒绝，避免 Pi
只写远程原生剪贴板却被误判为客户端成功；不截断内容。复制的绝对路径仍在运行 pi 的机器。
`buildSubtreeCopyText` 可直测）、
**Ctrl+T Transplant（移栽）**：仅 Current。在树或搜索结果选中源会话，按 Ctrl+T
进入独立的父级搜索，隐藏源及其后代。空搜索首项 Root 解除父级；Enter 直接移动，
展开新父链并定位原会话；Esc 恢复先前的查询、折叠和选择。不会切换会话或复制消息。
`src/transplant.ts` 写入前核对目标祖先的磁盘 header，并检查 index.md 的缩进和标记；
旧索引缺少新会话时允许操作。请先处理未同步的手工编辑（非结构性文本不会保留）。
仅 Pi 空闲时写入；避免其他进程同时写同一会话，文件变更检测不等同于跨进程锁。
复用 `rewriteSessionParent` 后刷新源已有的各级导出和项目索引，不重写后代。

**Ctrl+G 反向同步**：把人工编辑过的 index.md（调缩进换父 / 行尾 `to-delete` / `to-archive`）
应用回 sessions——先一一对账（数量 + id），确认条汇总 N 换父 · M 删除 · K 归档后执行；
归档挪 jsonl 到 `1_archived/`（header 加 archivedTreePath/archivedAt，pi 容忍额外字段）。
语义与安全前提见 [reverse-sync](../concepts/reverse-sync.md)。
自有字母快捷键匹配走 `isCtrlLetter`（garden-selector.ts）：直接认物理键，legacy 控制字符 /
Kitty CSI-u / modifyOtherKeys 三编码全覆盖（pi-tui 会协商 Kitty flags=7，终端编码不保证
是 legacy）；**不借** `kb.matches` 的 action 名——上游改绑默认键已坑过一次，且 pi 的
KeybindingsManager 不认扩展自定义 action（用户 keybindings.json 无法补绑）。
裁剪：sort 三模式循环、named-only 过滤、path 显示开关（threaded + 搜索已覆盖）。
回退：`PI_GARDEN_SELECTOR=builtin` 可切回官方组件（对比/排查用，drvfs 上会卡）。

### 会话树折叠

空搜索时支持目录树式导航，复用 Pi 的 `app.tree.foldOrUp` / `app.tree.unfoldOrDown`
动作（默认 Ctrl+Left/Right，也支持 Pi 配置的替代键；不同于内建消息树的分支段跳转）：

- Ctrl+Left：折叠当前已展开的子树；叶子或已折叠节点则跳到父节点，根节点不动。
- Ctrl+Right：展开当前折叠节点；已展开则进入首个子节点，叶子不动。
- 仅折叠时在名称后显示灰色 `◂ (+N)`，表示隐藏的后代会话总数；已展开分支不显示箭头。
  同级名称首字保持对齐，标记不占名称前的缩进位置。
- 折叠快捷键默认不占底部提示空间，仅在 Ctrl+H 展开的完整帮助中显示。
- 默认全部展开；本次打开内保留嵌套折叠状态，切 scope、搜索、改名和重载不会重置；
  关闭后不持久化。标识使用 jsonl basename，兼容目录别名。
- 搜索始终覆盖全部会话，结果平铺且不执行折叠；退出搜索只展开选中结果的祖先路径，
  其余折叠状态保留。上下移动/翻页只访问可见行。
- 首次加载完成选中当前会话并滚动可见；不存在则第一条。后续刷新不重复定位；
  加载期间已发生交互时，也不抢回选择。
- 输入、粘贴、退格等修改非空查询后选第一条匹配；仅移动输入光标不改变选择。
- 搜索时 Esc 清空并回树定位当前结果，再按 Esc 关闭（遵循注入的取消绑定）。
  一次性清空同样回树定位；无匹配时回退搜索前选择，不存在则第一条。
  逐字退格中间仍重新搜索，最后清空只定位当时结果；想保留目标请直接 Esc。
- Ctrl+Y 仍复制完整子树（含隐藏后代）；Ctrl+D 仍只删除所选会话。
- `src/session-tree.ts` 的 `visibleSessionTree` 仅用于选择器；完整展开函数、index.md、
  Markdown 导出与父子关系不变，不需重新导出。

### 隐藏帮助（Ctrl+H）

列表态按 Ctrl+H 在底部展开全部选择器操作说明（包括 Alt+M 与 Ctrl+H），再按收起。
默认不显示这两个隐藏快捷键；帮助按终端宽度换行，展开时减少会话列表行数。
重命名/确认/合并忙碌态不接管帮助键。传统终端若 Backspace 发送 `0x08`，与 Ctrl+H
无法区分，会触发帮助；发送 DEL (`0x7f`) 的 Backspace 不受影响。

### 隐藏的当前目录合并（Alt+M）

仅自绘选择器的 Current scope 支持；默认不显示快捷键提示或菜单项，Ctrl+H 展开后可见。
Alt+M 的 M 表示 Merge；支持 ESC+m、Kitty CSI-u、modifyOtherKeys 编码。
Mac 终端需将 Option 配置为 Alt/Meta。旧 Ctrl+L 不再绑定。
按键后以 `ctx.cwd` 为锚点，检查标准 sessions/garden 分组中属于当前目录的路径候选，
不提供全局冲突列表，也不对其他项目执行操作。不引入 Project ID 或映射配置。

- Windows 剥离 `X:/`，WSL 剥离 `/mnt/<盘符>/`，Mac 剥离 `/Users/<用户>/`
  或 `/Volumes/<卷名>/`；统一分隔符但保留大小写。其余路径不猜测。
- 编码目录名只作预筛选；从 JSONL header 或 Markdown frontmatter 读取原 cwd 验证，
  避免 `a-b` 与 `a/b` 编码碰撞。当前目录尚未建立也可创建别名。
- 保留实体目录优先级 WSL > Windows > Mac。同优先级多个首选目录时保守拒绝，
  不增加二级选择器。已指向同一保留目录的组无需操作。
- 确认页展示当前目录、候选及保留者；Enter 执行、Esc 取消。只允许当前 Pi 空闲时执行。
  **其他 Pi/机器必须停止写入，文件同步完成后暂停同步**；无法自动锁住远端进程。
- 同时处理 sessions/garden；同名同内容去重。sessions 同名不同内容仍拒绝整组；
  garden 同名不同内容（包括 `index.md`）按文件修改时间 mtime 保留较新版本并输出 warning，
  时间相同时按 WSL > Windows > Mac 优先级保留。未选中的版本仍保留在原目录备份中。
  garden 的 mtime 纳入确认快照，确认后修改时间变化也要求重新检测。
  唯一目录例外是 `.mono/`：不复制、不比较其中元数据，整组提交成功后删除备份中的旧
  `.mono/`，由 Mono 在新目录自动重建；提交失败回滚时保留原元数据。
  其他嵌套目录（包括隐藏目录）、所有文件级软链接（包括 `.mono` 链接）、
  指向分组根外的目录链接仍不支持。
- 先复制校验与探测目录软链接权限，再复核确认时的快照，最后同步提交重命名/链接。
  来源目录保留在各根目录 `.path-merge-<uuid>/`，通知输出备份路径；失败尝试回滚，
  暂存/备份不自动删除。Windows 无创建 symlink 权限则报错，不回退 junction。
- 原目录入口保持可访问，当前进程后续按原文件路径继续写入。历史 cwd/parentSession
  不改写，不保证内建 `/resume` 的跨平台父路径识别。合并后刷新 Current 并失效 All 缓存；
  All 按 session UUID 去重，当前会话删除保护兼容目录别名。
- `index.md` 不在本操作中重建（可能有待反向同步的人工作业）；确认无待处理编辑后可运行
  `/gardener-output index` 重建。跨平台链接仍需同步工具支持，功能不替代数据同步。

实现：`src/path-merge.ts`；测试：`test/path-merge.test.ts` 与选择器/扩展集成测试。

### 实测（本机 drvfs，315 session）

| 指标 | 内建组件 + 内建 loader | garden 自绘组件 |
|------|----------------------|----------------|
| 首次可用 | ~22s+（canonicalizePath 风暴） | 0.4-0.5s（current）/ 1.4s（all） |
| 搜索按键 | 每次渲染 ~230ms（isCurrent canonicalize）；清空搜索重付 22s | <50ms |
| 切 scope（已加载） | 重付 22s | <5ms（缓存） |

验证：`node scripts/probe-selector.mjs`（headless，真实数据 + 按键驱动 + 性能预算断言）。

## 配置（环境变量）

| 变量 | 默认 | 说明 |
|------|------|------|
| `PI_GARDEN` | `1` | `0` = 完全停用扩展（不注册任何事件/命令） |
| `PI_GARDEN_LEVELS` | `l1,l3` | 导出级别（逗号分隔，子集 `l0/l1/l2/l3`，大小写不敏感；全部非法回退默认）。l0 与源 jsonl 冗余、l2 语料与 l3 重叠，默认不导；旧配置产出的其他级别文件按归档语义保留，不会自动清理 |
| `PI_GARDEN_LIVE_INTERVAL_S` | `5` | live 触发最小间隔（秒，可小数）；`0` = 关闭 live 触发 |
| `PI_GARDEN_OPEN_MODE` | `auto` | auto：检测 SSH_CONNECTION/SSH_CLIENT 后输出网页预览 URL，否则本地打开；web/local 强制覆盖（tmux 环境继承可能导致自动检测不准） |
| `PI_GARDEN_PREVIEW_PORT` | `13322` | 网页预览固定端口（1–65535）；客户端需 SSH -L 转发同一端口，冲突明确报错，不自动换端口 |
| `PI_GARDEN_OPEN_CMD` | 平台默认 | 仅本地打开模式生效。 自定义打开命令；空格切分，含 `{file}` 替换否则追加为末参。平台默认：WSL `wslpath -w` + `cmd.exe /c start`，Linux `xdg-open`，macOS `open` |
| `PI_GARDEN_SELECTOR_FULLTEXT` | `1` | `/garden` 选择器用 garden md 正文作全文搜索语料；`0` = 关闭（退回只搜 id/name/cwd） |
| `PI_GARDEN_SELECTOR` | 自绘组件 | `builtin` = 退回 pi 官方 SessionSelectorComponent（对比/排查用；drvfs 上会卡） |

## SSH 网页预览

客户端以 `ssh -L 127.0.0.1:13322:127.0.0.1:13322 <host>` 连接。
远程 `/gardener-open [lN]` 或 `index` 先按原流程生成最新 md，再输出独占一行的
`http://localhost:13322/r<根目录摘要>/...`，由人类点击/复制到客户端浏览器。
不启动远程浏览器，也不验证客户端是否已完成转发。Windows Chrome 访问 WSL localhost
转发需客户端网络配置支持；终端不支持 URL 点击时复制即可。

`src/preview.ts` 使用 Node HTTP + markdown-it，首次命令才监听 `127.0.0.1`。
服务只读已注册 garden 根目录内的 `.md`；不列目录、不提供 jsonl，realpath 校验防路径
越界（garden 根目录本身可以是软链）。无访问令牌，仅用于可信本机 / SSH 转发环境；
任何能连接端口的人都可读取已注册根目录中的 md，不要转发监听到公共网络。
响应包含 `X-Garden-Preview: 1`，错误正文以 `Garden preview:` 开头，便于辨认转发是否
连接了正确服务；缺文件 404、无读取权限 403、渲染异常 500。HTML 原文关闭，嵌入图片不加载，
CSP 禁用脚本与外部资源。相对 md 链接自动沿同一 URL 路径跳转；frontmatter 不显示。
页面 no-store，每次刷新读最新 md；单文件上限 32MiB。

new/resume/fork 保留服务和已有链接；多个 pi 共用服务，首个成功绑定端口的 pi 是宿主，
其他 pi 通过 `/_garden/health` 验证协议 `garden-preview-v2`，再通过 `/_garden/register`
POST 注册真实 garden 根目录和目标 md。注册仅接受 JSON 和自定义协议头，拒绝浏览器
Origin 请求；这是可信本机控制接口，不是认证边界，不应暴露到公共网络。
根目录 ID 使用真实路径 SHA-256 的前 16 位，不依赖进程注册顺序，避免 r0 指向不同目录。

宿主 quit/reload 关闭 socket；借用者 quit/reload 不关闭宿主。任意 pi 下次 open 时
重新尝试绑定端口，宿主不存在则接管；并发竞争以端口绑定为准，失败者验证并复用赢家。
接管后只恢复再次注册过的根目录，同根目录文档原 URL 可重新使用。HTTP server unref，
不阻止宿主进程退出；不产生后台进程。占用者不是兼容服务（含旧版 garden）时明确报错，
不盲目复用，不自动换端口。网页预览不改 session 或 md 内容，
因此不 bump GARDEN_VERSION。

## 行为细节

- **成功路径静默**：自动触发不 notify；失败仅 notify 一次（相同错误去重，防 live 刷屏）。
- **不阻塞主流程**：转换是同步 CPU 工作（最大 session ≈0.5s），但所有事件处理器内失败只告警。
- **与 CLI 无冲突**：同一套增量判断；扩展管当前 session，CLI / `/garden all` 管全量。
- **index.md 重建边界**：live 自动转换（settle/shutdown 等）**不**重建目录索引——避免每次
  settle 全目录 frontmatter 扫描；`/gardener-output all` 收尾会重建有变化的目录；
  `/gardener-open index` 打开前必重建。因此编辑器里直接浏览到的 index.md 可能滞后于最新会话，
  但打开路径永远最新（生成逻辑与格式见 src/index-page.ts 头注）。
- **live 编号避让**：live 转换是单 session 组，`planBaseNames` 永远给当日 001；撞车（同 slug
  兄弟已占用）时递增序号避让，**永不覆盖别的 session 的文件**；序号短暂不准由下次
  `/gardener-output all`（或 CLI）归位——全量路径整组编号，不需要避让。
- **全量路径自净**：`/gardener-output all` 与 CLI 目录模式共用 `convertGroup`（按子目录分组
  编号 + `removeStaleOutputs` 清旧命名；删除前复核文件当前归属，重编号交接不误删）。

## 相关

- 模块全景：wiki/internals/concepts/system-map.md
- 扩展导出函数：wiki/internals/reference/api.md（`extensions/garden.ts` 一节）
- 增量语义：wiki/internals/reference/cli.md
