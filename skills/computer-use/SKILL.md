---
name: computer-use
description: 操作本机 Windows 电脑的 computer use 工具集（UI 树感知、截图、OCR、鼠标、键盘、剪贴板、窗口）
---

# Computer Use

插件通过 MCP server `computer-use` 提供工具，可直接完成本机桌面操作。

## 工具列表

| 工具 | 作用 |
| --- | --- |
| `get_ui_tree` | **结构化感知（首选）**：UIA 可访问性控件树，返回元素列表（name/type/rect/clickable），带 hash 差分 |
| `screenshot` | 截屏（默认全虚拟屏，支持区域），返回 PNG 路径，用 read 工具查看 |
| `ocr_screen` | Windows 内置 OCR：屏幕区域文字 + 坐标 |
| `screen_info` | 屏幕布局：虚拟屏边界、主屏尺寸、光标位置、前台窗口 |
| `mouse_move` / `mouse_click` / `mouse_down` / `mouse_up` / `mouse_drag` / `mouse_scroll` | 鼠标全套控制 |
| `key_type` / `key_press` / `key_down` / `key_up` | 键盘输入（支持中文 Unicode） |
| `clipboard_read` / `clipboard_write` | 剪贴板读写 |
| `window_list` / `window_activate` | 窗口枚举 / 激活 |

## 感知策略（按性价比选择，重要）

1. **优先 `get_ui_tree`**：标准桌面应用（文件管理器、设置、IDE、浏览器）都有可访问性树。
   速度快、token 极少、坐标精确。直接用元素 `rect` 定位点击，用 `name` 判断内容。
   - 传上次的 `hash` 做差分：`changed: false` 时直接复用之前的认知，不重复拉取。
2. **`ocr_screen` 兜底文字**：树拿不到或内容是纯文字时（图片、视频帧、自定义绘制 UI），
   用 OCR 拿文字 + 坐标。
3. **`screenshot` + 多模态**：仅当上述都不可用时（游戏、复杂图表、需要视觉判断的场景），
   截屏并用 read 工具查看。截图后先看区域缩小范围，避免全屏大图。

## 操作规范

1. **先 `screen_info` 再操作**：坐标基于虚拟屏幕（多显示器），先获取边界避免点到屏幕外。
2. **点击前先用元素 rect 定位**：`get_ui_tree` 返回的 rect 是 [left, top, right, bottom]，
   点击坐标取中心 `((left+right)/2, (top+bottom)/2)`。
3. **输入前确认焦点**：`key_type` / `key_press` 作用于前台窗口，必要时先 `window_activate`。
4. **小心破坏性操作**：真实控制鼠标键盘。涉及删除、提交、支付等不可逆操作前先向用户确认。
5. **失败处理**：工具返回 error 或空树时，先 `screen_info` / 换感知方式，不要盲目重试。
6. **长任务节奏**：操作之间留有延时，密集操作注意节奏。
