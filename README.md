# computer-use-plugin

让 AI agent 直接操作你的 Windows 电脑：**截图、移动/点击鼠标、键盘输入、读写剪贴板、窗口管理**。

一个核心（`mcp/control.ps1`，纯 Win32 API），同时服务所有 agent：

| 使用方 | 集成方式 |
| --- | --- |
| **Kimi Code CLI / Kimi 桌面端** | 官方插件格式（`kimi.plugin.json` 声明 MCP server），`/plugins install` 即装即用 |
| **pi** | 自动安装扩展（`registerTool` 注册全部 16 个工具） |
| **任何支持 MCP 的 agent**（Claude Desktop、Cursor、其他） | 直接配置 stdio MCP server |

## 功能

### 感知（结构化优先，按性价比排序）
- `get_ui_tree` — **首选**：UI Automation 控件树（id/parent/**path 树索引，仅对当前结构有效**/name/type/rect/clickable），**默认自动剔除装饰节点**（无名称+不可点击+非容器），支持 `filter`、`summary`（高层紧凑结构）、`scope`、`max_walk`；返回 `stats`（walked/clickable/named）供判断；hash 差分（显式传上次 hash 可跳过未变化树）
- `get_ui_element` — 按定位器（path / automation_id / name+type）重新定位元素，返回最新坐标
- `click_element` — **点击首选**：定位 → 刷新坐标 → 点击一步完成（支持 path/automation_id/name+type 定位器）
- `get_screen_elements` — **融合感知**：UIA 树 + OCR 一次调用合并（空 Name 用 OCR 补全，未覆盖的 OCR 行单独返回 `ocr_only`）
- `ocr_screen` — Windows 内置 OCR：屏幕/区域文字 + 坐标（零依赖，支持中文）
- `screenshot` — 全屏/区域截屏（PNG），供多模态查看，仅在前两者不可用时使用
- `screen_info` — 多显示器虚拟屏幕布局、光标位置、前台窗口

**感知模式选择**：标准应用（资源管理器、设置、IDE、浏览器）优先 `get_ui_tree` → 纯文字场景用 `ocr_screen` → 混合界面用 `get_screen_elements` → 游戏/自绘 UI/需要视觉判断时才截屏给多模态模型。
**定位器优先级**：`path` > `automation_id` > `name+type`（点击用 `click_element`）。
**坐标说明**：进程已声明 DPI-aware，所有坐标（rect、鼠标、截图区域）统一为**物理像素**，混合 DPI 多显示器下不会偏移。

### 操作
- `mouse_move` / `mouse_click` / `mouse_down` / `mouse_up` / `mouse_scroll` / `mouse_drag` — 完整鼠标控制
- `key_type` — Unicode 安全键入（中文、emoji 均可）
- `key_press` — 组合键（`ctrl+c`、`alt+tab`…）
- `clipboard_read` / `clipboard_write` — 剪贴板读写
- `window_list` / `window_activate` — 窗口枚举与激活

## 架构

```
computer-use-plugin/
├── kimi.plugin.json           # Kimi Code 插件 manifest（声明 MCP server + skill）
├── skills/computer-use/       # Kimi 侧使用指南（sessionStart 自动加载）
├── mcp/
│   ├── server.mjs             # MCP stdio server（JSON-RPC 2.0）
│   ├── cli.mjs                # 单次调用 CLI（pi 扩展的入口）
│   ├── core.mjs               # 工具定义（MCP / pi 共享）
│   └── win/control.ps1        # Windows 控制核心
│                              #   PowerShell + Add-Type 内存编译 C#（SendInput 等 Win32 API）
│                              #   常驻行协议进程，零外部依赖、无签名/安装问题
├── pi/computer-use.extension.ts  # pi 扩展模板（install.mjs 注入路径后安装）
└── install.mjs                # 一键安装：pi 扩展 + 验证 + Kimi 指引
```

**为什么不用编译好的 exe？** 这台机器（以及很多企业环境）启用了 Smart App Control / WDAC，会阻止未签名的可执行文件。`control.ps1` 用 `Add-Type` 在内存中编译 C#，不落盘任何可执行文件，任何 Windows 10/11 开箱即用。MCP server 以常驻方式驱动它，编译只发生一次。

## 安装

要求：Windows 10/11，Node.js ≥ 18（仅 MCP server 需要）。

### pi

```bash
node install.mjs        # 安装到 ~/.pi/agent/extensions/
# 然后在 pi 内 /reload 或重启
```

### Kimi Code CLI / Kimi 桌面端

在 Kimi TUI 中：

```
/plugins install https://github.com/RoyDevCh/computer-use-plugin
/reload
```

（本地未发布时可用 `/plugins install C:\路径\computer-use-plugin`）

安装后可在对话中直接说："截个屏看看现在屏幕上有啥"，或查看 `/plugins` 里的 Computer Use 插件详情。插件启用时 `skills/computer-use` 的规范会自动注入。

### DeepSeek Harness（DSH）

DSH 侧多一层 `dsh/` bundle：把 MCP server 接进每个 Agent 的工具列表（工具名带 `mcp__computer-use__` 前缀），并给"会改变桌面状态"的调用加上逐应用审批门。

1. 把仓库放到一个固定目录，下文用 `<PLUGIN_DIR>` 指代（例：`C:/Users/me/.dsh/mcp-servers/computer-use-plugin`，Windows 路径用正斜杠）；
2. 编辑 `dsh/cordis.patch.yml`，把两处 `<PLUGIN_DIR>` 换成实际绝对路径（`args` 里的 server 路径与 `cwd`；MCP client 按字面解析，不做环境变量展开）；
3. 安装并确认：

```
plugin_manager action=install_bundle target=<PLUGIN_DIR>/dsh
plugin_manager action=list_plugins    # mcp-computer-use / computer-use-approval / computer-use-skill 均应为 active
```

4. 调 `mcp__computer-use__screen_info` 应返回虚拟屏尺寸与前台窗口；Plugins 页面显示 "Computer Use" 标题与图标。

审批门默认 `mode: per-app`（同一会话对同一应用只问一次），可改 `session` 或 `off`；会话审批策略为 `never` 时由 `onNever` 决定 `skip`（默认，视为已放弃弹窗）还是 `deny`（失败关闭）。卸载：`plugin_manager action=remove_bundle target=@roydevch/dsh-computer-use`。

### 其他 MCP 客户端

```json
{
  "mcpServers": {
    "computer-use": {
      "command": "node",
      "args": ["C:/path/to/computer-use-plugin/mcp/server.mjs"]
    }
  }
}
```

## 本地 VLM 感知（可选，vlm_perceive）

`vlm_perceive` 通过本地视觉语言模型识别界面元素/描述画面，用于 UIA 和 OCR 都覆盖不了的场景（Electron、游戏、自绘 UI）。

### 模型（llama.cpp + Unsloth GGUF）

```bash
# 下载 Qwen2.5-VL-7B（Unsloth 量化 + 官方视觉塔），约 6GB
mkdir -p ~/.computer-use/models
curl -L -o ~/.computer-use/models/Qwen2.5-VL-7B-Instruct-Q4_K_M.gguf \
  "https://hf-mirror.com/unsloth/Qwen2.5-VL-7B-Instruct-GGUF/resolve/main/Qwen2.5-VL-7B-Instruct-Q4_K_M.gguf"
curl -L -o ~/.computer-use/models/mmproj-Qwen2.5-VL-7B-Instruct-f16.gguf \
  "https://hf-mirror.com/ggml-org/Qwen2.5-VL-7B-Instruct-GGUF/resolve/main/mmproj-Qwen2.5-VL-7B-Instruct-f16.gguf"

# 启动服务器（自动探测 llama-server，Vulkan 后端）
powershell -File scripts/start-vlm.ps1        # 默认 127.0.0.1:8080
```

### 配置

```json
// ~/.computer-use/config.json
{
  "vlm": {
    "base_url": "http://127.0.0.1:8080/v1",
    "model": "C:\\Users\\you\\.computer-use\\models\\Qwen2.5-VL-7B-Instruct-Q4_K_M.gguf",
    "timeout_ms": 240000,
    "idle_shutdown_ms": 300000,
    "gpu_layers": 99,
    "ctx_size": 8192
  }
}
```

模型名与 llama-server 返回的 `/v1/models` 一致（通常是 gguf 完整路径）。支持任何 OpenAI 兼容端点（ollama 的 `qwen2.5vl` 也可用）。

### 生命周期（按需启动 / 闲置关闭）

- `vlm_perceive` 调用时自动启动 server（如果没在跑），约 6 秒就绪
- 闲置 `idle_shutdown_ms`（默认 5 分钟）后自动释放显存：
  - 下次任何 vlm 调用会先清理闲置 server 再（按需）重新启动
  - MCP server 常驻模式下有定时器自动清理，无需等下一次调用
- `vlm_server` 工具：`status` / `start` / `stop` 手动管理
- 安全保护：
  - 启动前检查显存余量（< 4GB 拒绝启动，防止 OOM 卡死）
  - 停止后 10 秒内禁止重新启动（等待 Vulkan 驱动释放显存）
  - 连续调用（间隔 < idle）复用 server，无重启开销

### 多后端（profiles）

```json
// ~/.computer-use/config.json - switch VLM backends freely
{
  "vlm": {
    "default_profile": "qwen25vl",
    "idle_shutdown_ms": 300000,
    "profiles": {
      "qwen25vl": {
        "backend": "llamacpp",
        "base_url": "http://127.0.0.1:8080/v1",
        "model": "C:\\Users\\you\\.computer-use\\models\\Qwen2.5-VL-7B-Instruct-Q4_K_M.gguf",
        "mmproj": "C:\\Users\\you\\.computer-use\\models\\mmproj-Qwen2.5-VL-7B-Instruct-Q8_0.gguf",
        "gpu_layers": 99,
        "timeout_ms": 240000
      },
      "ollama-gemma": {
        "backend": "ollama",
        "base_url": "http://127.0.0.1:11434/v1",
        "model": "gemma4:12b",
        "timeout_ms": 240000
      }
    }
  }
}
```

- `backend: "llamacpp"`：插件负责启动/停止 llama-server（自动探测安装路径，Vulkan 推理）
- `backend: "ollama"`：复用已运行的 ollama serve（外部管理，插件只检查连通性，不启停）
- 任意 OpenAI 兼容端点均可作为 profile
- 切换：`vlm_perceive {profile: "ollama-gemma"}` 或 `vlm_server {profile: ...}`；不传用 `default_profile`
- 每个 profile 有独立的状态文件（pid/activity），互不干扰
- 旧版扁平配置（`vlm.base_url` / `vlm.model` 顶层）仍兼容，等价于 default profile

### 元素格式统一

`vlm_perceive` 的 elements 模式输出与 `get_ui_tree` **完全同构**，主模型可统一处理：

```json
{"id": 0, "parent": -1, "path": null, "name": "back_button", "type": "button",
 "rect": [30, 100, 50, 120], "enabled": true, "clickable": null, "description": "..."}
```

`rect` 均为物理像素 `[left, top, right, bottom]`。

### 启动速度

冷启动约 **4-5 秒**（llama-server 加载 Q4_K_M 主模型 + mmproj）。mmproj 用 **Q8_0**（853MB，比 f16 省 37% 体积）即可；连续调用（间隔 < idle）复用服务器零开销。

### llama.cpp CUDA 加速（推荐，RTX 50 系列）

winget 版 llama.cpp 只带 Vulkan 后端（推理慢 5-6 倍）。下载 CUDA 版可获 2-3 倍加速：

1. 下载 `llama-bXXXX-bin-win-cuda-13.3-x64.zip`（RTX 50 用 13.3；12.4 对 Blackwell 只走 PTX 兼容层）+ 对应 `cudart-...-13.3-x64.zip`，解压到同一目录
2. 配置 profile 用 `server_path` 指向该目录的 `llama-server.exe`：

```json
"gemma4-cuda": {
  "backend": "llamacpp",
  "server_path": "C:\\path\\to\\llama.cppcuda\\llama-server.exe",
  "base_url": "http://127.0.0.1:8081/v1",
  "model": "...gemma-4-12b-it-Q4_K_M.gguf",
  "mmproj": "...mmproj-F16.gguf",
  "gpu_layers": 99,
  "idle_shutdown_ms": 60000
}
```

3. 若被 Smart App Control 拦截（WinError 4551）：需在 Windows 安全中心关闭智能应用控制（不可逆）

实测（RTX 5080，CUDA 13.3）：Qwen2.5-VL-7B 生成 116.9 t/s；Gemma4 12B 生成 36 t/s、图片理解 ~12s；冷启动 12B 约 9s；闲置 60s 自动停止、stop 立即释放显存。

### VRAM 与模型推荐

| 显存 | 推荐模型（profile） | 量化组合 | 约占用 | 说明 |
| --- | --- | --- | --- | --- |
| 24GB+ | Qwen2.5-VL-7B | Q8_0 主模型 + Q8_0 mmproj | ~11GB | 质量最好，可开大 ctx |
| **16GB** | **Qwen2.5-VL-7B** | **Q4_K_M + Q8_0 mmproj** | **~7GB** | **推荐组合**（本机配置），留足系统余量 |
| 12GB | Qwen2.5-VL-7B | Q4_K_M + Q8_0 mmproj，`gpu_layers` 调低 | ~6GB | 自动降层也够 |
| 8GB | Qwen2.5-VL-3B | Q4_K_M + Q8_0 mmproj | ~3.5GB | 轻量快速 |
| 6GB | Qwen2.5-VL-3B | Q3_K_M | ~2.5GB | 勉强可用 |

3B 模型下载（同样来自 Unsloth + ggml-org）：

```bash
curl -L -o ~/.computer-use/models/Qwen2.5-VL-3B-Instruct-Q4_K_M.gguf \
  "https://hf-mirror.com/unsloth/Qwen2.5-VL-3B-Instruct-GGUF/resolve/main/Qwen2.5-VL-3B-Instruct-Q4_K_M.gguf"
curl -L -o ~/.computer-use/models/mmproj-Qwen2.5-VL-3B-Instruct-Q8_0.gguf \
  "https://hf-mirror.com/ggml-org/Qwen2.5-VL-3B-Instruct-GGUF/resolve/main/mmproj-Qwen2.5-VL-3B-Instruct-Q8_0.gguf"
```

**显存不足时的自动处理**（插件内置）：

- 空闲显存 < 4GB → 拒绝启动，错误信息给出降级建议（关应用 / 降 gpu_layers / 换小模型）
- 空闲显存 4-6GB 且 `gpu_layers` 较高 → **自动减半 GPU 层数**（部分层跑 CPU），不拒绝

### 使用

- `vlm_perceive {hwnd}` — 只看某个窗口（窗口隐藏时会提示先 `window_activate`）
- `vlm_perceive {mode: "elements"}`（默认）— 返回结构化元素列表（名称/类型/屏幕坐标）
- `vlm_perceive {mode: "describe"}` — 返回文字描述
- `vlm_perceive {x, y, width, height, prompt: "..."}` — 自定义区域和提示词

## 使用示例（Kimi / pi 对话）

- "获取当前窗口的 UI 树，找到保存按钮并点击"（get_ui_tree → mouse_click）
- "读取这个窗口里所有文字"（ocr_screen）
- "截取整个屏幕并保存，然后描述你看到了什么"（screenshot → read）
- "把鼠标移到坐标 (800, 450) 并双击"
- "在记事本里输入 '你好，世界'，然后按 ctrl+s 保存"
- "列出所有打开的窗口，找到 Chrome 并激活它"
- "把剪贴板内容读出来，替换其中 xxx 再写回去"

## 缓存与差分

`get_ui_tree` 每次返回一个内容哈希：**显式传**上次的 `hash` 参数时，树未变化则返回 `{"changed": false, "elements": []}`（省 token）；不传 hash 时总是返回完整树。

## 安全警告

- 本插件**真实控制你的鼠标、键盘和剪贴板**，任何获得 agent 控制权的恶意提示词都可能操作你的电脑。
- 截图可能包含敏感信息（密码、聊天记录等），截图默认保存在 `~/.computer-use/screenshots/`。
- 建议在可信会话中使用，并提醒 agent：涉及删除、提交、支付等不可逆操作前必须征得用户确认。

## License

MIT

## 新增能力（v0.2）

### mouse_move relative（指针锁定 / 游戏视角）

普通桌面移动用 `SetCursorPos`（绝对坐标）；**指针锁定场景（游戏、第一人称视角）用 `relative: true`**：

```json
{ "dx": 260, "dy": -70, "relative": true, "duration_ms": 400 }
```

相对模式通过 `SendInput` 发送原始输入增量（而非 SetCursorPos），这是指针锁定应用监听 look delta 的唯一输入路径：此前鼠标移动无法转动游戏视角，现在可以。增量按 `duration_ms` 分步发送保证平滑；SendInput 失败自动重试一次。

> 注意：Windows 可能按控制面板"指针速度"缩放相对增量，游戏视角灵敏度会相应变化，属正常现象。

### 鼠标工具可选 `hwnd`（先激活窗口再操作）

`mouse_click` / `mouse_down` / `mouse_up` / `mouse_scroll` / `mouse_drag` 支持可选 `hwnd` 参数：传入窗口句柄时，插件先激活该窗口再执行操作，避免"点击落在叠放窗口上"的问题：

```json
{ "x": 100, "y": 200, "hwnd": 198522 }
```

`click_element` 传入 `hwnd` 时同样会先激活窗口。

### get_ui_element 返回 path

`get_ui_element` 现在返回当前 UIA 树中的结构索引 `path`，可直接传给紧接着的 `click_element`。界面节点变化后要重新获取 UI 树并定位：

```json
{ "found": true, "path": "0.0.0", "name": "Text editor", "type": "Document", "rect": [...] }
```

同时修复了"仅传 `type` 无法搜索元素"的 bug（此前 type 必须搭配 name/automation_id 才会触发搜索）。

### 测试

`tests/run-tests.mjs` 插件自测（截图/OCR/鼠标/键盘/剪贴板/窗口/UIA）；`tests/v2-tests.mjs` 0.3 新能力（常驻驱动、window_state、set_value、perform_action、select_text、paste、遮挡截图、Esc 中断）；`tests/approval-tests.mjs` 审批门单测；`tests/game-e2e.mjs` 端到端测试（真实 3D FPS 游戏：点击开始、指针锁定视角、移动、射击、击杀得分、死亡重开）。运行：

```bash
node tests/run-tests.mjs       # 15 项基础能力
node tests/v2-tests.mjs        # 10 项 0.3 能力
node tests/approval-tests.mjs  # 12 项审批门、应用探测和并发覆盖
node tests/mcp-protocol-tests.mjs # MCP JSON-RPC 协议与通知行为
node tests/vlm-lifecycle-tests.mjs # VLM profile 并发启动
node tests/game-e2e.mjs        # 游戏端到端（需游戏页面可达，数分钟）
```

前两个套件跑在自建的 WinForms 夹具（`tests/fixture-window.ps1`）上，**不驱动、不关闭用户自己打开的编辑器**。测试期间会真实移动鼠标键盘，请勿同时使用电脑。

## 0.3：常驻驱动、UIA 动作、遮挡截图、Esc 急停

对着 ChatGPT 桌面端 CUA 的差距逐项补齐，并修掉一个真实事故（测试把字打进了用户开着的 Notepad）。

**常驻驱动（性能）**
`control.ps1` 本来就是行长协议守护进程，但 `core.mjs` 每次调用都新起进程、重新 `Add-Type` 编译约 1000 行 C#。现在 `core.mjs` 维护**一个**驱动进程，请求按 FIFO 复用，空闲 5 分钟自动回收（`COMPUTER_USE_DAEMON_IDLE_MS`），单请求 120 s 超时（`COMPUTER_USE_ACTION_TIMEOUT_MS`）；驱动崩溃/挂起会丢弃进程并让在途请求失败，不会错配响应。实测：冷启动 ~700 ms，热调用 **<1 ms**。

**UIA 动作（能力）**
- `set_value`：ValuePattern 直接写值，返回回读值；无该 pattern 时报出元素支持的 pattern 列表
- `perform_action`：invoke / expand / collapse / toggle / select / focus / scroll-up|down|left|right
- `select_text`：TextPattern `FindText` + `Select`，返回选中内容
- `paste`：写剪贴板 → Ctrl+V → 还原剪贴板（多行文本、回车即提交的编辑器）
- `window_state`：一次调用返回窗口身份 + 控件树（+ 可选窗口截图），等价于 CUA 的 `get_window_state`

控件查找逻辑抽成 `ResolveElement`（path > automation_id > name+type），`get_ui_element` 与新动作共用。

**遮挡窗口截图**
`screenshot` 新增 `hwnd`：`PrintWindow(PW_RENDERFULLCONTENT)` 优先，退化到屏幕拷贝；返回 `method`（printwindow/screen/none）与 `blank`（16×16 采样判断是否全同色）。`get_window_state` 级别的"逐窗口 + 弹层 zIndex"仍未实现——那需要 Windows.Graphics.Capture + D3D11 interop。

**输入绑定窗口（安全修复）**
键盘与粘贴只发给前台窗口。`key_type` / `key_press` / `paste` 现在接受 `hwnd`，先激活并**轮询校验前台确实是它**（`EnsureForeground`/`TryActivate`），不成立就报错**不发送**。此前测试套件因激活失败把 "cu-type-hello-99" 打进了用户打开的 `auth.json` 文档——该文本已撤销，测试夹具也改成自建 WinForms 窗口，不再碰用户应用。

**Esc 急停**
每次输入动作前用 `GetAsyncKeyState` 检查物理 Esc，按下则返回 `USER_INTERRUPT` 错误（带"停止本轮"的指令）；`key_up` 不检查，保证被按住的 Esc 永远能释放。

**逐应用审批（DSH 侧）**
`dsh/index.js`：`tools/pre-execute` 拦截 `mcp__computer-use__*` 的写工具，首次操作某应用时经 `ctx.approval` 询问"允许 Computer Use 操作 xxx？"，按会话+应用记录授权；应用探测只合并并发请求，每次新动作重新识别前台应用；策略为 `never` 时按 `onNever` 处理（默认 `skip`）。12 项单测覆盖 per-app / session / never / 拒绝 / 服务异常失败关闭、前台应用切换与并发探测。

