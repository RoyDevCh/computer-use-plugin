---
name: computer-use
description: 操作本机 Windows 电脑的 computer use 工具集（UI 树感知、元素定位、OCR 融合、截图、鼠标、键盘、剪贴板、窗口）
---

# Computer Use

插件通过 MCP server `computer-use` 提供工具，可直接完成本机桌面操作。

## 工具列表

| 工具 | 作用 |
| --- | --- |
| `get_ui_tree` | **首选感知**：UIA 控件树（id/parent/path/name/type/rect/clickable），默认去装饰节点，支持 filter / summary / hash 差分 |
| `get_ui_element` | 按稳定定位器（path / automation_id / name+type）重新定位元素，返回最新坐标 |
| `click_element` | **点击首选**：定位 → 刷新坐标 → 点击，一步完成 |
| `get_screen_elements` | **融合感知**：UIA 树 + OCR 合并（空 name 用 OCR 补全，未覆盖的 OCR 行单独返回） |
| `vlm_perceive` | **视觉兜底**：本地 VLM（llama.cpp + Qwen2.5-VL GGUF）识别元素/描述画面，用于游戏、Electron、自绘 UI |
| `ocr_screen` | Windows 内置 OCR：屏幕/区域文字 + 坐标 |
| `screenshot` | 截屏（默认全虚拟屏，支持区域），返回 PNG 路径，用 read 工具查看 |
| `screen_info` | 屏幕布局：虚拟屏边界、主屏尺寸、光标位置、前台窗口 |
| `mouse_move` / `mouse_click` / `mouse_down` / `mouse_up` / `mouse_drag` / `mouse_scroll` | 鼠标全套控制 |
| `key_type` / `key_press` / `key_down` / `key_up` | 键盘输入（支持中文 Unicode） |
| `clipboard_read` / `clipboard_write` | 剪贴板读写 |
| `window_list` / `window_activate` | 窗口枚举 / 激活 |

## 感知策略（严格按此顺序，重要）

1. **标准桌面应用 → `get_ui_tree`**（资源管理器、设置、IDE、浏览器等）
   - 默认已自动剔除装饰节点（无名称、不可点击、非容器）
   - 树仍大时：`filter: "clickable,named"` 或 `summary: true`（仅高层结构，体积最小）
   - 返回的 `stats`（walked/clickable/named）可判断是否需要缩小范围
2. **需要读大量文字 → `ocr_screen`**（日志、文档、聊天记录、视频帧）
3. **标准控件 + 自绘文字混合 → `get_screen_elements`**（UIA 拿不到 Name 时 OCR 自动补全）
4. **Electron / 游戏 / 纯图像界面 → `vlm_perceive`**（本地视觉模型识别元素和坐标，需要先启动 llama-server，见 README）
   - 传 `hwnd` 只看某个窗口（窗口隐藏/最小化时会提示先 `window_activate`）
   - `mode: "elements"` 返回结构化元素列表（含屏幕坐标，可直接 `mouse_click`）；`mode: "describe"` 返回文字描述
5. **仅当以上都不可用 → `screenshot` + 多模态**（需要视觉判断的复杂场景）
   - 先截小区域（width/height）避免全屏大图

> 已知分层效果：Electron 应用（网易云等）UIA 树常常只有几个 Pane、`clickable: 0`，OCR 只能补文字；`vlm_perceive` 能识别出播放/音量等真实按钮。

## 元素定位（点击的鲁棒方式）

**定位器优先级（严格按此顺序）**：

1. **`path`**（最稳）：`get_ui_tree` 返回的稳定索引路径（如 `"0.2.5.1"`），UI 布局变化后依然有效
2. **`automation_id`**：稳定控件 ID（`get_ui_tree` 加 `include_ids: true` 获取），布局变化但控件 ID 不变时有效
3. **`name` + `type`**：精确名称 + 控件类型，仅在以上两者都不可用时使用（名称可能随内容变化）

**点击方式（按优先级）**：

1. **`click_element`**（推荐）：传定位器一步完成定位 + 刷新坐标 + 点击，不暴露中间步骤
2. 需要自定义点击参数时：`get_ui_element` 拿最新 rect → 取中心点 `((left+right)/2, (top+bottom)/2)` → `mouse_click`

不要在多次操作间复用旧 rect，界面变化后坐标会失效。

## 操作规范

1. **先 `screen_info` 再操作**：坐标基于虚拟屏幕（多显示器），先获取边界避免点到屏幕外。
2. **输入前确认焦点**：`key_type` / `key_press` 作用于前台窗口，必要时先 `window_activate`。
3. **小心破坏性操作**：真实控制鼠标键盘。涉及删除、提交、支付等不可逆操作前先向用户确认。
4. **失败处理**：工具返回 error 或空树时，先 `screen_info` / 换感知方式，不要盲目重试。
5. **长任务节奏**：操作之间留有延时，密集操作注意节奏。
