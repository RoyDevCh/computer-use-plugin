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

## 感知策略（决策树，严格按此顺序）

```
第 1 步  get_ui_tree ── 标准桌面应用（资源管理器/设置/IDE/浏览器/记事本）
          │  ├─ stats.clickable > 0 或 named 多 → 直接基于元素操作 ✓
          │  └─ stats 异常（clickable=0、named≈0、count 很小、walked 很少）
          │        → 说明 UIA 薄弱，进第 2 步
第 2 步  get_screen_elements ── 混合界面（控件 + 自绘文字）
          │  ├─ 元素+文字够用 → 基于结果操作 ✓
          │  └─ 拿不到可交互控件（全是 Pane/Custom）→ 进第 3 步
第 3 步  ocr_screen ── 纯文字场景（日志/文档/聊天记录/视频帧）
          │  └─ 需要理解布局/图标/视觉状态 → 进第 4 步
第 4 步  vlm_perceive ── Electron 应用、游戏、图表、自绘 UI、任何视觉判断
第 5 步  screenshot + 多模态 ── 最终兑底（VLM 不可用时）
```

**必须用 `vlm_perceive` 的信号**（命中任一即可，不用犹豫）：

- `get_ui_tree` 的 `stats.clickable == 0` 或 `count` 明显小于界面上可见控件数
- 窗口标题/进程是 Electron 应用（网易云、VS Code、FlClash、Discord 等）
- 内容是游戏画面、视频帧、图表、图像、照片
- OCR 结果零散且无法理解布局

**不要用 VLM 的场景**：标准控件树可用时（VLM 慢且贵：单次推理 30-40 秒 + 占用 7GB 显存）。

**VLM 失败时的降级顺序**：

1. 看错误信息中的 Fallback 提示（已分类：启动失败/显存不足/模型缺失/超时/不可达）
2. 可快速自救：`vlm_server status` → 必要时 `vlm_server start` → 重试一次
3. 仍失败 → 降级 `get_screen_elements`（混合界面）或 `ocr_screen`（纯文字）
4. 最终兑底：`screenshot` + 用多模态能力读图
5. 显存不足时：提示用户关应用，或换更小模型 profile（README 有显存推荐表）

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
