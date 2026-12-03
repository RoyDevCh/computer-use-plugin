# Computer Use for DeepSeek Harness

DSH 侧的 Computer Use 插件：把 `<PLUGIN_DIR>`（仓库所在目录，见根 README 的「DeepSeek Harness（DSH）」）里的本机 computer-use MCP server 接进 **每个 Agent 的工具列表**（工具名形如 `mcp__computer-use__get_ui_tree`），并给"会改变桌面状态"的调用加上**逐应用审批门**。

Windows 控制核心是 `mcp/win/control.ps1`（PowerShell + `Add-Type` 内存编译 C#，不落盘可执行文件，因此不受 Smart App Control / WDAC 拦截）。本 bundle 只做两件事：接线，以及审批。

## 装了什么

| 文件 | 作用 |
|---|---|
| `cordis.patch.yml` | 两行：`@deepseek-ai/dsh-mcp-client`（stdio 启动 `mcp/server.mjs`）+ 本包的审批门 |
| `index.js` | Host 半：`tools/pre-execute` 里拦截写操作，按应用向 `ctx.approval` 申请授权 |
| `resolve-app.ps1` | 取前台窗口所属进程名（审批提示里显示 "chrome" 这类名字） |
| `locale/{zh,en}.json` | 插件管理器里显示的标题与描述 |
| `icon.svg` | 插件图标（原始绘制，MIT） |

## 工具（28 个）

**感知**：`get_ui_tree`（首选，UIA 控件树 + 当前树结构索引 `path`，`hash` 差分）、`window_state`（一次拿窗口身份 + 树 + 可选窗口截图）、`get_ui_element`、`get_screen_elements`（UIA+OCR 融合）、`ocr_screen`、`screenshot`（传 `hwnd` 抓单窗口）、`screen_info`

**动作（UIA，不点像素、不抢鼠标）**：`set_value`（ValuePattern 写值）、`perform_action`（invoke / expand / collapse / toggle / select / focus / scroll-*）、`select_text`（TextPattern 选中子串）、`click_element`（定位→刷新→点击）

**输入**：`mouse_move`（含 `relative` 指针锁定模式）、`mouse_click`、`mouse_down`、`mouse_up`、`mouse_scroll`、`mouse_drag`、`key_type`（Unicode 安全）、`key_press`、`key_down`、`key_up`、`paste`（剪贴板原子粘贴）

**系统**：`clipboard_read`、`clipboard_write`、`window_list`、`window_activate`

**视觉兜底**：`vlm_perceive`（本地 llama.cpp / ollama）、`vlm_server`

## 三条关键行为

1. **常驻驱动**：`control.ps1` 本来就是行长协议守护进程，现在只起一次（C# 编译一次），后续调用走同一管道。实测冷启动 ~700 ms，热调用 **<1 ms**（之前每次调用都要重新编译，约 820 ms）。
2. **输入绑定窗口**：`key_type` / `key_press` / `paste` 传 `hwnd` 时，先激活该窗口并**校验前台确实是它**，否则报错不发送——键盘输入绝不落进"人类正好开着的那个窗口"。`screenshot` 传 `hwnd` 走 `PrintWindow(PW_RENDERFULLCONTENT)`，被遮挡的窗口也能抓到（结果里的 `method`/`blank` 说明走了哪条路）。
3. **逐应用审批**：会话第一次操作某个应用时问 "允许 Computer Use 操作 chrome？"，同会话同应用只问一次；`mode: session` 改成每会话一次，`off` 关闭。审批走 DSH 的 `ctx.approval`，因此受会话审批策略约束：策略为 `never` 时无法弹窗，`onNever` 决定 `skip`（默认，视为用户已放弃弹窗）还是 `deny`（失败关闭）。

## 安装与验证

0. 把 `cordis.patch.yml` 里两处 `<PLUGIN_DIR>` 换成仓库的绝对路径（正斜杠、结尾不带斜杠）；
1. 安装 bundle：

```
plugin_manager action=install_bundle target=<PLUGIN_DIR>/dsh
```

2. `plugin_manager action=list_plugins` 里 `mcp-computer-use`、`computer-use-approval`、`computer-use-skill` 都应为 `active`；
3. 调 `mcp__computer-use__screen_info`，返回虚拟屏尺寸与前台窗口；
4. Plugins 页面显示 "Computer Use" 标题与图标。

卸载：`plugin_manager action=remove_bundle target=@roydevch/dsh-computer-use`。

## 测试

```bash
node tests/run-tests.mjs        # 15 项：屏幕/截图/OCR/剪贴板/窗口/UIA/鼠标/键盘
node tests/v2-tests.mjs         # 10 项：守护进程、window_state、set_value、perform_action、select_text、paste、遮挡截图、Esc 中断
node tests/approval-tests.mjs   # 9 项：审批门（per-app / session / never / 拒绝 / 失败关闭）
```

前两个套件跑在自建的 WinForms 夹具（`tests/fixture-window.ps1`）上：**绝不驱动、更不关闭用户自己打开的编辑器**——早期版本会杀掉所有 notepad 进程并把测试文本打进用户的文档，已彻底移除。

## 与 ChatGPT 桌面端 Computer Use 的关系

结构相同：一份 `SKILL.md` + `docs/` 规则驱动一个本地运行时，模型按"观察 → 单动作 → 复验"推进。差异：

| 能力 | ChatGPT CUA | 本插件 |
|---|---|---|
| 观察 | `get_window_state`：UIA 文本 + 逐窗口截图 | `window_state` / `get_ui_tree` + `screenshot {hwnd}` |
| 改值 | `set_value`（ValuePattern） | `set_value` ✅ |
| 控件动作 | `performSecondaryAction` | `perform_action` ✅ |
| 选文本 | `selectText` | `select_text` ✅ |
| 粘贴 | `paste` | `paste` ✅ |
| 遮挡窗口截图 | Windows.Graphics.Capture | `PrintWindow(PW_RENDERFULLCONTENT)`（覆盖多数场景，非最小化窗口） |
| 逐应用授权 | `requestComputerUseApproval` | `ctx.approval` + per-app 缓存 ✅ |
| 急停 | 物理 Esc 中断 | 物理 Esc → `USER_INTERRUPT`（每次输入前检查） |
| 进程模型 | 常驻原生驱动 + 帧协议 | 常驻 PowerShell + 行协议（热调用 <1 ms） |

## 安全

工具真实控制鼠标、键盘和剪贴板。确认策略见 bundle 内技能 `skills/computer-use/SKILL.md`（删除、发送、支付、安装、改权限前必须当场确认）；截图默认落在 `~/.computer-use/screenshots/`，可能含敏感信息。

## License

MIT
