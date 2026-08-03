---
name: computer-use
description: 操作本机 Windows 电脑的 computer use 工具集（截图、鼠标、键盘、剪贴板、窗口）
---

# Computer Use

插件通过 MCP server `computer-use` 提供以下工具，可直接完成本机桌面操作：

## 工具列表

| 工具 | 作用 |
| --- | --- |
| `screen_info` | 屏幕布局：虚拟屏边界、主屏尺寸、光标位置、前台窗口 |
| `screenshot` | 截屏（默认全虚拟屏，支持区域裁剪），返回 PNG 路径 |
| `mouse_move` | 移动鼠标（绝对/相对坐标） |
| `mouse_click` | 单击/双击/右键/中键，可先移动到坐标 |
| `mouse_down` / `mouse_up` | 按住/释放按键（拖拽用） |
| `mouse_drag` | 按住左键从 A 拖到 B |
| `mouse_scroll` | 滚轮滚动（dy>0 向上） |
| `key_type` | 键入文本（支持中文等 Unicode） |
| `key_press` | 组合键（如 ctrl+c、alt+tab） |
| `key_down` / `key_up` | 按住/释放按键 |
| `clipboard_read` / `clipboard_write` | 读写剪贴板文本 |
| `window_list` / `window_activate` | 列出可见窗口 / 激活窗口 |

## 使用规范

1. **先 `screen_info` 再操作**：所有坐标基于虚拟屏幕（多显示器），务必先获取边界，避免点到屏幕外。
2. **观察用 `screenshot`**：截屏后返回 PNG 绝对路径，用 read 工具查看图片再决定下一步操作。
3. **输入前确认焦点**：`key_type` / `key_press` 作用于当前前台窗口，必要时先 `window_activate`。
4. **小心破坏性操作**：本工具会真实移动鼠标和键盘输入。涉及删除、提交、支付等不可逆操作前，先向用户确认。
5. **失败处理**：工具返回 `{"ok": false, ...}` 或 error 时，先 `screen_info` 检查状态再重试，不要盲目重复。
6. **长时间任务**：鼠标移动和点击之间有内置延时，操作密集时注意节奏。
