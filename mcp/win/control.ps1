# computer-use-ctl.ps1
# Windows desktop control core for the computer-use plugin.
#
# Runs as a line-protocol daemon: reads one JSON request per line from stdin
# ({action, args}), performs the desktop operation via Win32 API (compiled
# in-memory with Add-Type), writes one JSON response line to stdout.
# Exits when stdin closes -> also usable for single-shot invocation.
#
# Node side:  spawn powershell -NoProfile -ExecutionPolicy Bypass -File control.ps1
#
# Requires: Windows PowerShell 5.1 (built into Windows 10/11). No install needed.

$ErrorActionPreference = "Stop"
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

# --- referenced assemblies (must load before Add-Type compiles the C# below) ---
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Web.Extensions
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

$csharp = @"
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Windows.Automation;
using System.Windows.Forms;

public static class ComputerUseNative
{
    // Make the process DPI-aware so ALL coordinate APIs (UIA rects, GetWindowRect,
    // SetCursorPos, screenshots) agree on physical pixels - critical on mixed-DPI
    // multi-monitor setups where logical vs physical pixels differ (e.g. 150% scaling).
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();

    static ComputerUseNative()
    {
        try { SetProcessDPIAware(); } catch { }
    }

    // ------------------------------------------------------------ Win32 API
    [StructLayout(LayoutKind.Sequential)]
    public struct POINT { public int X; public int Y; }

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left, Top, Right, Bottom; }

    [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern uint MapVirtualKey(uint uCode, uint uMapType);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint dwFlags);
    [DllImport("user32.dll")] public static extern IntPtr GetDC(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern int ReleaseDC(IntPtr hwnd, IntPtr hdc);
    [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int index);
    [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out int val, int size);
    [DllImport("gdi32.dll")] public static extern int GetDeviceCaps(IntPtr hdc, int index);
    [DllImport("shcore.dll")] public static extern int GetDpiForMonitor(IntPtr hmonitor, int dpiType, out uint dpiX, out uint dpiY);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
    // PW_RENDERFULLCONTENT (0x2) makes PrintWindow render GPU-composited windows
    // (Chrome, Electron, UWP) off-screen, which is what lets us capture a window
    // that another window occludes.
    [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
    // Physical Escape is the user's emergency stop for computer use: checked
    // before every input action, so pressing Esc aborts the next one.
    [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
    [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
    // Alt+Tab's own switch path. Unlike SetForegroundWindow it is not subject to
    // the foreground lock, so a background driver with no recent input of its
    // own can still take the foreground from another process's window.
    [DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr hWnd, bool fAltTab);
    [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, IntPtr dwExtraInfo);
    [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
    public delegate bool EnumProc(IntPtr h, IntPtr l);

    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT { public uint type; public INPUTUNION U; }

    [StructLayout(LayoutKind.Explicit)]
    public struct INPUTUNION
    {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }

    [StructLayout(LayoutKind.Sequential)]
    public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }

    [DllImport("user32.dll")] public static extern uint SendInput(uint n, INPUT[] ins, int size);

    public const uint INPUT_MOUSE = 0;
    public const uint INPUT_KEYBOARD = 1;
    public const uint MOUSEEVENTF_MOVE = 0x0001;
    public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    public const uint MOUSEEVENTF_LEFTUP = 0x0004;
    public const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    public const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    public const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
    public const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
    public const uint MOUSEEVENTF_WHEEL = 0x0800;
    public const uint MOUSEEVENTF_HWHEEL = 0x1000;
    public const uint KEYEVENTF_KEYUP = 0x0002;
    public const uint KEYEVENTF_UNICODE = 0x0004;
    public const int SW_RESTORE = 9;

    // ------------------------------------------------------------- helpers
    static uint MouseEvent(uint flags, int dx, int dy, uint data)
    {
        INPUT i = new INPUT();
        i.type = INPUT_MOUSE;
        i.U.mi.dx = dx; i.U.mi.dy = dy; i.U.mi.mouseData = data;
        i.U.mi.dwFlags = flags; i.U.mi.time = 0; i.U.mi.dwExtraInfo = IntPtr.Zero;
        return SendInput(1, new INPUT[] { i }, Marshal.SizeOf(typeof(INPUT)));
    }

    static void KeyEvent(ushort vk, bool up, bool unicode = false)
    {
        INPUT i = new INPUT();
        i.type = INPUT_KEYBOARD;
        i.U.ki.wVk = unicode ? (ushort)0 : vk;
        // Fill the scancode (MapVirtualKey) - without it, browsers cannot map
        // the key to a physical key and report KeyboardEvent.code = "" (games
        // keyed on e.code like "KeyW" silently never trigger).
        i.U.ki.wScan = unicode ? vk : (ushort)MapVirtualKey(vk, 0);
        i.U.ki.dwFlags = (up ? KEYEVENTF_KEYUP : 0) | (unicode ? KEYEVENTF_UNICODE : 0);
        i.U.ki.time = 0; i.U.ki.dwExtraInfo = IntPtr.Zero;
        SendInput(1, new INPUT[] { i }, Marshal.SizeOf(typeof(INPUT)));
    }

    static void Sleep(int ms) { if (ms > 0) Thread.Sleep(ms); }

    static int GetInt(IDictionary<string, object> d, string key, int def)
    {
        object o;
        if (d != null && d.TryGetValue(key, out o) && o != null)
        {
            try { return Convert.ToInt32(o); } catch { }
        }
        return def;
    }

    static string GetStr(IDictionary<string, object> d, string key, string def)
    {
        object o;
        if (d != null && d.TryGetValue(key, out o) && o != null) return Convert.ToString(o);
        return def;
    }

    static bool GetBool(IDictionary<string, object> d, string key, bool def)
    {
        object o;
        if (d != null && d.TryGetValue(key, out o) && o != null)
        {
            try { return Convert.ToBoolean(o); } catch { }
        }
        return def;
    }

    static List<object> GetList(IDictionary<string, object> d, string key)
    {
        object o;
        if (d != null && d.TryGetValue(key, out o) && o is System.Collections.IList)
        {
            var arr = (System.Collections.IList)o;
            var list = new List<object>();
            foreach (var v in arr) list.Add(v);
            return list;
        }
        return new List<object>();
    }

    static IDictionary<string, object> GetDict(IDictionary<string, object> d, string key)
    {
        object o;
        if (d != null && d.TryGetValue(key, out o) && o is IDictionary<string, object>)
            return (IDictionary<string, object>)o;
        return new Dictionary<string, object>();
    }

    // ------------------------------------------------------------- VK map
    static readonly Dictionary<string, ushort> VK = new Dictionary<string, ushort>(StringComparer.OrdinalIgnoreCase)
    {
        {"ctrl",0x11},{"control",0x11},{"shift",0x10},{"alt",0x12},{"win",0x5B},{"meta",0x5B},{"cmd",0x5B},{"super",0x5B},
        {"enter",0x0D},{"return",0x0D},{"tab",0x09},{"esc",0x1B},{"escape",0x1B},{"backspace",0x08},{"bs",0x08},{"space",0x20},
        {"up",0x26},{"arrowup",0x26},{"down",0x28},{"arrowdown",0x28},{"left",0x25},{"arrowleft",0x25},{"right",0x27},{"arrowright",0x27},{"home",0x24},{"end",0x23},{"pageup",0x21},{"pgup",0x21},{"pagedown",0x22},{"pgdn",0x22},
        {"insert",0x2D},{"delete",0x2E},{"del",0x2E},{"capslock",0x14},{"caps",0x14},
        {"f1",0x70},{"f2",0x71},{"f3",0x72},{"f4",0x73},{"f5",0x74},{"f6",0x75},{"f7",0x76},{"f8",0x77},{"f9",0x78},{"f10",0x79},{"f11",0x7A},{"f12",0x7B},
        {"`",0xC0},{"-",0xBD},{"=",0xBB},{"[",0xDB},{"]",0xDD},{"\\",0xDC},{";",0xBA},{"'",0xDE},{",",0xBC},{".",0xBE},{"/",0xBF}
    };

    static bool TryVk(string key, out ushort vk)
    {
        vk = 0;
        if (string.IsNullOrEmpty(key)) return false;
        if (VK.TryGetValue(key, out vk)) return true;
        if (key.Length == 1)
        {
            char c = key[0];
            if (c >= 'a' && c <= 'z') { vk = (ushort)(0x41 + (c - 'a')); return true; }
            if (c >= 'A' && c <= 'Z') { vk = (ushort)(0x41 + (c - 'A')); return true; }
            if (c >= '0' && c <= '9') { vk = (ushort)(0x30 + (c - '0')); return true; }
        }
        return false;
    }

    static string GetWindowTitle(IntPtr h)
    {
        var sb = new StringBuilder(512);
        GetWindowText(h, sb, sb.Capacity);
        return sb.ToString();
    }

    // ------------------------------------------------------------- actions
    static Dictionary<string, object> ScreenInfo()
    {
        var vs = SystemInformation.VirtualScreen;
        POINT p; GetCursorPos(out p);
        IntPtr fg = GetForegroundWindow();
        return new Dictionary<string, object> {
            {"virtual_screen", new Dictionary<string, object>{{"x",vs.X},{"y",vs.Y},{"width",vs.Width},{"height",vs.Height}}},
            {"primary_screen", new Dictionary<string, object>{{"width",Screen.PrimaryScreen.Bounds.Width},{"height",Screen.PrimaryScreen.Bounds.Height}}},
            {"cursor", new Dictionary<string, object>{{"x",p.X},{"y",p.Y}}},
            {"foreground_window", new Dictionary<string, object>{{"hwnd",fg.ToInt64()},{"title",GetWindowTitle(fg)}}}
        };
    }

    // ------------------------------------------------------- interrupt guard
    public const string INTERRUPT_MESSAGE =
        "USER_INTERRUPT: the user pressed the physical Escape key. Stop all Computer Use actions for this turn, do not retry, and tell the user you stopped.";

    // Called before every input action. Their driver watches Esc continuously;
    // a line-protocol request cannot, so the check happens at action entry -
    // pressing Esc while the model is thinking stops the next action.
    static void CheckInterrupt()
    {
        short state = 0;
        try { state = GetAsyncKeyState(0x1B); } catch { return; }
        if ((state & 0x8000) != 0) throw new Exception(INTERRUPT_MESSAGE);
    }

    // ------------------------------------------------------- element resolution
    static string PatternNames(AutomationElement el)
    {
        var names = new List<string>();
        try
        {
            foreach (var p in el.GetSupportedPatterns())
                names.Add(p.ProgrammaticName.Replace("PatternIdentifiers.Pattern", ""));
        }
        catch { }
        return string.Join(",", names.ToArray());
    }

    // Shared locator resolver. Callers should pass ONE locator; when several are
    // given the resolution order is path > automation_id > name/type.
    // Returns null when the locator matched nothing.
    static AutomationElement ResolveElement(IDictionary<string, object> args, out AutomationElement root, out long rootHwnd)
    {
        long hwnd = GetInt(args, "hwnd", 0);
        IntPtr fg = GetForegroundWindow();
        if (hwnd != 0) root = AutomationElement.FromHandle(new IntPtr(hwnd));
        else if (fg != IntPtr.Zero) root = AutomationElement.FromHandle(fg);
        else root = AutomationElement.RootElement;
        if (root == null) throw new Exception("no accessible root element");

        rootHwnd = 0;
        try { rootHwnd = root.Current.NativeWindowHandle; } catch { }

        string path = GetStr(args, "path", "");
        string automationId = GetStr(args, "automation_id", "");
        string name = GetStr(args, "name", "");
        string type = GetStr(args, "type", "");

        AutomationElement target = null;

        if (path.Length > 0)
        {
            AutomationElement cur = root;
            bool ok = true;
            string[] segs = path.Split('.');
            for (int i = 1; i < segs.Length && ok; i++)
            {
                int idx;
                if (!int.TryParse(segs[i], out idx)) { ok = false; break; }
                try
                {
                    var children = cur.FindAll(TreeScope.Children, Condition.TrueCondition);
                    if (idx < 0 || idx >= children.Count) { ok = false; break; }
                    cur = children[idx];
                }
                catch { ok = false; break; }
            }
            if (ok) target = cur;
        }
        else if (automationId.Length > 0 || name.Length > 0 || type.Length > 0)
        {
            var queue = new Queue<AutomationElement>();
            queue.Enqueue(root);
            int walked = 0;
            while (queue.Count > 0 && walked < 3000)
            {
                walked++;
                var el = queue.Dequeue();
                string elName = "", elAid = "", elType = "";
                try { elName = el.Current.Name ?? ""; elAid = el.Current.AutomationId ?? ""; elType = UiTypeName(el); } catch { }
                bool match = true;
                if (automationId.Length > 0 && elAid != automationId) match = false;
                if (name.Length > 0 && elName != name) match = false;
                if (type.Length > 0 && !string.Equals(elType, type, StringComparison.OrdinalIgnoreCase)) match = false;
                if (match) { target = el; break; }
                try
                {
                    var children = el.FindAll(TreeScope.Children, Condition.TrueCondition);
                    foreach (AutomationElement child in children) queue.Enqueue(child);
                }
                catch { }
            }
        }

        return target;
    }

    static AutomationElement RequireElement(IDictionary<string, object> args, string purpose, out long rootHwnd)
    {
        AutomationElement unusedRoot;
        var el = ResolveElement(args, out unusedRoot, out rootHwnd);
        if (el == null)
            throw new Exception("element not found for " + purpose + " (locator: path / automation_id / name+type - pass ONE; automation_id is the most stable). Re-run get_ui_tree: the element indices may have changed.");
        return el;
    }

    // ------------------------------------------------------- UIA value actions
    static Dictionary<string, object> SetValue(IDictionary<string, object> args)
    {
        CheckInterrupt();
        long rootHwnd;
        var el = RequireElement(args, "set_value", out rootHwnd);
        string value = GetStr(args, "value", "");

        object pattern;
        if (!el.TryGetCurrentPattern(ValuePattern.Pattern, out pattern))
            throw new Exception("element has no ValuePattern (supported: " + PatternNames(el) + "). Fall back to click_element + key_type.");
        var vp = (ValuePattern)pattern;
        bool readOnly = false;
        try { readOnly = vp.Current.IsReadOnly; } catch { }
        if (readOnly)
            throw new Exception("element is read-only (ValuePattern.IsReadOnly). Focus it and use key_type or paste instead.");

        vp.SetValue(value);
        // Read the value back from the control: an echo of the request proves
        // nothing, a readback does. matched=false means the app refused or
        // rewrote the value and the caller must look at what actually landed.
        string readBack = null;
        bool readOk = false;
        try { readBack = vp.Current.Value ?? ""; readOk = true; } catch { }
        var res = new Dictionary<string, object>{
            {"hwnd", rootHwnd},
            {"value", readOk ? (object)readBack : null},
            {"matched", readOk && readBack == value},
            {"element", ElementIdentity(el)}
        };
        if (!readOk) res["note"] = "the value could not be read back from the control; treat this write as unverified";
        return res;
    }

    static Dictionary<string, object> PerformAction(IDictionary<string, object> args)
    {
        CheckInterrupt();
        long rootHwnd;
        var el = RequireElement(args, "perform_action", out rootHwnd);
        string action = (GetStr(args, "action", "") ?? "").Trim().ToLowerInvariant();
        if (action.Length == 0)
            throw new Exception("action is required: invoke|expand|collapse|toggle|select|focus|scroll-up|scroll-down|scroll-left|scroll-right");

        object pattern;
        switch (action)
        {
            case "invoke":
                if (!el.TryGetCurrentPattern(InvokePattern.Pattern, out pattern))
                    throw new Exception("element has no InvokePattern (supported: " + PatternNames(el) + ")");
                ((InvokePattern)pattern).Invoke();
                break;
            case "expand":
            case "collapse":
                if (!el.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out pattern))
                    throw new Exception("element has no ExpandCollapsePattern (supported: " + PatternNames(el) + ")");
                if (action == "expand") ((ExpandCollapsePattern)pattern).Expand();
                else ((ExpandCollapsePattern)pattern).Collapse();
                break;
            case "toggle":
                if (!el.TryGetCurrentPattern(TogglePattern.Pattern, out pattern))
                    throw new Exception("element has no TogglePattern (supported: " + PatternNames(el) + ")");
                ((TogglePattern)pattern).Toggle();
                break;
            case "select":
                if (!el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pattern))
                    throw new Exception("element has no SelectionItemPattern (supported: " + PatternNames(el) + ")");
                ((SelectionItemPattern)pattern).Select();
                break;
            case "focus":
                el.SetFocus();
                break;
            case "scroll-up":
            case "scroll-down":
            case "scroll-left":
            case "scroll-right":
                if (!el.TryGetCurrentPattern(ScrollPattern.Pattern, out pattern))
                    throw new Exception("element has no ScrollPattern (supported: " + PatternNames(el) + ")");
                var sp = (ScrollPattern)pattern;
                if (action == "scroll-up") sp.Scroll(ScrollAmount.NoAmount, ScrollAmount.LargeDecrement);
                else if (action == "scroll-down") sp.Scroll(ScrollAmount.NoAmount, ScrollAmount.LargeIncrement);
                else if (action == "scroll-left") sp.Scroll(ScrollAmount.LargeDecrement, ScrollAmount.NoAmount);
                else sp.Scroll(ScrollAmount.LargeIncrement, ScrollAmount.NoAmount);
                break;
            default:
                throw new Exception("unknown action '" + action + "' (use invoke|expand|collapse|toggle|select|focus|scroll-up|scroll-down|scroll-left|scroll-right)");
        }
        // Give the app a moment to settle, then report the state the action
        // produced, so the caller can verify without a second observation call.
        Sleep(GetInt(args, "settle_ms", 150));
        var state = new Dictionary<string, object>();
        AddStateFields(el, state, null);
        try { state["name"] = el.Current.Name ?? ""; } catch { }
        AddTextField(state);
        try { state["enabled"] = el.Current.IsEnabled; } catch { }
        try { state["focused"] = el.Current.HasKeyboardFocus; } catch { }
        return new Dictionary<string, object>{{"hwnd", rootHwnd},{"action", action},{"state", state}};
    }

    static Dictionary<string, object> SelectText(IDictionary<string, object> args)
    {
        CheckInterrupt();
        long rootHwnd;
        var el = RequireElement(args, "select_text", out rootHwnd);
        string text = GetStr(args, "text", "");
        if (string.IsNullOrEmpty(text)) throw new Exception("text is required");
        bool ignoreCase = GetBool(args, "ignore_case", false);

        object pattern;
        if (!el.TryGetCurrentPattern(TextPattern.Pattern, out pattern))
            throw new Exception("element has no TextPattern (supported: " + PatternNames(el) + "). Fall back to key_press ctrl+a.");

        var tp = (TextPattern)pattern;
        System.Windows.Automation.Text.TextPatternRange range = null;
        try { range = tp.DocumentRange.FindText(text, false, ignoreCase); } catch { }
        if (range == null)
        {
            string doc = "";
            try { doc = tp.DocumentRange.GetText(400); } catch { }
            throw new Exception("text not found in the element. Visible text starts: " + (doc.Length > 160 ? doc.Substring(0, 160) : doc));
        }
        try { range.ScrollIntoView(true); } catch { }
        range.Select();
        string selected = "";
        try { selected = range.GetText(-1); } catch { }
        // Give the caller a second, independent way to check the selection:
        // where it sits in the document, and what the document starts with.
        string docText = "";
        try { docText = tp.DocumentRange.GetText(100000) ?? ""; } catch { }
        int offset = -1;
        try { offset = docText.IndexOf(selected, StringComparison.Ordinal); } catch { }
        return new Dictionary<string, object>{
            {"hwnd", rootHwnd},
            {"selected", selected},
            {"offset", offset},
            {"length", selected.Length},
            {"document_length", docText.Length},
            {"document_capped", docText.Length >= 100000},
            {"document_preview", docText.Length > 400 ? docText.Substring(0, 400) : docText}
        };
    }

    // Paste through the clipboard: one atomic insertion instead of N keystrokes,
    // which is what makes multi-line text land correctly in editors that treat
    // Enter as "submit".
    static Dictionary<string, object> PasteText(IDictionary<string, object> args)
    {
        CheckInterrupt();
        EnsureForeground(args);
        string text = GetStr(args, "text", "") ?? "";
        if (text.Length == 0) throw new Exception("text is required");

        string saved = null;
        bool hadText = false;
        try { saved = Clipboard.GetText(); hadText = !string.IsNullOrEmpty(saved); } catch { }

        Clipboard.SetText(text);
        Sleep(80);
        KeyEvent(0x11, false); Sleep(20);
        KeyEvent(0x56, false); Sleep(20);
        KeyEvent(0x56, true); Sleep(20);
        KeyEvent(0x11, true);
        Sleep(GetInt(args, "settle_ms", 250));

        if (hadText)
        {
            try { Clipboard.SetText(saved); } catch { }
        }
        return new Dictionary<string, object>{{"chars", text.Length},{"clipboard_restored", hadText}};
    }

    // ------------------------------------------------------- window capture
    static bool LooksBlank(Bitmap bmp)
    {
        int stepX = Math.Max(1, bmp.Width / 16);
        int stepY = Math.Max(1, bmp.Height / 16);
        Color first = Color.Empty;
        bool allSame = true;
        int sampled = 0;
        for (int y = 0; y < bmp.Height; y += stepY)
        {
            for (int x = 0; x < bmp.Width; x += stepX)
            {
                Color c = bmp.GetPixel(x, y);
                sampled++;
                if (sampled == 1) first = c;
                else if (c.ToArgb() != first.ToArgb()) allSame = false;
            }
        }
        return sampled == 0 || allSame;
    }

    static Dictionary<string, object> ScreenshotWindow(IDictionary<string, object> args)
    {
        long hwndL = GetInt(args, "hwnd", 0);
        IntPtr h = hwndL != 0 ? new IntPtr(hwndL) : GetForegroundWindow();
        if (h == IntPtr.Zero) throw new Exception("no target window (pass hwnd or focus one)");

        RECT rc;
        if (!GetWindowRect(h, out rc)) throw new Exception("GetWindowRect failed for hwnd=" + hwndL);
        int w = rc.Right - rc.Left;
        int hh = rc.Bottom - rc.Top;
        if (w <= 0 || hh <= 0) throw new Exception("window has no visible rect (minimized?) - call window_activate first");

        string dir = GetStr(args, "dir", Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".computer-use", "screenshots"));
        Directory.CreateDirectory(dir);
        string path = GetStr(args, "path", null);
        if (string.IsNullOrEmpty(path)) path = Path.Combine(dir, DateTime.Now.ToString("yyyyMMdd-HHmmss-fff") + "-win.png");

        // Crop is window-relative (pixels from the window's top-left). Silently
        // ignoring it used to hand back the whole window while reporting the
        // requested size, which is worse than an error.
        int cx = GetInt(args, "x", -1), cy = GetInt(args, "y", -1);
        int cw = GetInt(args, "width", -1), ch = GetInt(args, "height", -1);
        bool wantCrop = cx >= 0 || cy >= 0 || cw > 0 || ch > 0;
        if (wantCrop)
        {
            if (cx < 0 || cy < 0 || cw <= 0 || ch <= 0)
                throw new Exception("crop needs x, y, width and height (x/y >= 0, width/height > 0), all relative to the window's top-left; got x=" + cx + " y=" + cy + " width=" + cw + " height=" + ch);
            if (cx + cw > w || cy + ch > hh)
                throw new Exception("crop " + cw + "x" + ch + "+" + cx + "+" + cy + " exceeds the window size " + w + "x" + hh + " (crop is relative to the window, not the screen)");
        }

        // A DPI-unaware window paints at 96 DPI while its rect is in physical
        // pixels, so PrintWindow output is SMALLER than the window rect (at 150%
        // scaling the content lands in the top-left 2/3 and the rest is black).
        // A crop asked for in physical pixels would then silently hit the wrong
        // area, so capture in the bitmap's own space and convert the crop.
        double scale = WindowBitmapScale(h);
        int bw = Math.Max(1, (int)Math.Round(w * scale));
        int bh = Math.Max(1, (int)Math.Round(hh * scale));

        bool printed = false;
        bool blank = true;
        string method = "printwindow";
        Bitmap bmp = null;
        try
        {
            bmp = new Bitmap(bw, bh);
            using (var g = Graphics.FromImage(bmp))
            {
                IntPtr hdc = g.GetHdc();
                try { printed = PrintWindow(h, hdc, 2); }
                finally { g.ReleaseHdc(hdc); }
            }
            blank = LooksBlank(bmp);
        }
        catch { printed = false; blank = true; }

        if (!printed || blank)
        {
            // A screen copy is always in physical pixels.
            try
            {
                if (bmp != null) { bmp.Dispose(); bmp = null; }
                bmp = new Bitmap(w, hh);
                using (var g2 = Graphics.FromImage(bmp))
                    g2.CopyFromScreen(rc.Left, rc.Top, 0, 0, new Size(w, hh), CopyPixelOperation.SourceCopy);
                method = "screen";
                scale = 1.0;
                blank = LooksBlank(bmp);
            }
            catch { method = "none"; }
        }
        if (bmp == null) bmp = new Bitmap(Math.Max(1, bw), Math.Max(1, bh));

        int outW, outH;
        try
        {
            if (wantCrop)
            {
                int bx = (int)Math.Round(cx * scale), by = (int)Math.Round(cy * scale);
                int bcw = (int)Math.Round(cw * scale), bch = (int)Math.Round(ch * scale);
                if (bx < 0) bx = 0;
                if (by < 0) by = 0;
                if (bcw < 1) bcw = 1;
                if (bch < 1) bch = 1;
                if (bx >= bmp.Width || by >= bmp.Height) throw new Exception("crop falls outside the captured window");
                if (bx + bcw > bmp.Width) bcw = bmp.Width - bx;
                if (by + bch > bmp.Height) bch = bmp.Height - by;
                using (var cropped = bmp.Clone(new Rectangle(bx, by, bcw, bch), bmp.PixelFormat))
                {
                    cropped.Save(path, ImageFormat.Png);
                    blank = LooksBlank(cropped);
                }
                outW = bcw; outH = bch;
            }
            else
            {
                bmp.Save(path, ImageFormat.Png);
                outW = bmp.Width; outH = bmp.Height;
            }
        }
        finally { bmp.Dispose(); }

        var shot = new Dictionary<string, object>{
            {"path", path},{"width", outW},{"height", outH},
            {"window_width", w},{"window_height", hh},
            {"hwnd", hwndL},{"method", method},{"blank", blank},
            {"title", GetWindowTitle(h)},
            {"dpi_scale", Math.Round(scale, 4)}
        };
        if (wantCrop)
            shot["crop"] = new Dictionary<string, object>{{"x", cx},{"y", cy},{"width", cw},{"height", ch},{"relative_to", "window"},{"coordinate_space", "physical-pixels"}};
        return shot;
    }

    static Dictionary<string, object> Screenshot(IDictionary<string, object> args)
    {
        var vs = SystemInformation.VirtualScreen;
        int x = GetInt(args, "x", vs.X);
        int y = GetInt(args, "y", vs.Y);
        int w = GetInt(args, "width", vs.Width);
        int h = GetInt(args, "height", vs.Height);
        if (w <= 0) w = vs.Width;
        if (h <= 0) h = vs.Height;
        if (w > vs.Width) w = vs.Width;
        if (h > vs.Height) h = vs.Height;

        using (var bmp = new Bitmap(w, h))
        {
            using (var g = Graphics.FromImage(bmp))
            {
                g.CopyFromScreen(x, y, 0, 0, new Size(w, h), CopyPixelOperation.SourceCopy);
            }
            string dir = GetStr(args, "dir", Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".computer-use", "screenshots"));
            Directory.CreateDirectory(dir);
            string path = GetStr(args, "path", null);
            if (string.IsNullOrEmpty(path)) path = Path.Combine(dir, DateTime.Now.ToString("yyyyMMdd-HHmmss-fff") + ".png");
            bmp.Save(path, ImageFormat.Png);
            return new Dictionary<string, object>{{"path", path},{"width", w},{"height", h}};
        }
    }

    // Downscale a saved PNG so an inline image block stays affordable for the
    // model. The full-resolution file is never touched: coordinates come from
    // the UIA rect, not from the image, and a caller that needs real pixels can
    // crop a region instead. scale is reported so image pixels can be mapped
    // back to screen pixels when the model does read coordinates off the image.
    static Dictionary<string, object> ImageResize(IDictionary<string, object> args)
    {
        string path = GetStr(args, "path", null);
        if (string.IsNullOrEmpty(path) || !File.Exists(path)) throw new Exception("image not found: " + path);
        int maxW = GetInt(args, "max_width", 0);
        int maxH = GetInt(args, "max_height", 0);
        using (var src = new Bitmap(path))
        {
            double s = 1.0;
            if (maxW > 0 && src.Width > maxW) s = Math.Min(s, (double)maxW / src.Width);
            if (maxH > 0 && src.Height > maxH) s = Math.Min(s, (double)maxH / src.Height);
            int nw = Math.Max(1, (int)Math.Round(src.Width * s));
            int nh = Math.Max(1, (int)Math.Round(src.Height * s));
            string outPath = path;
            if (s < 0.999)
            {
                outPath = GetStr(args, "out_path", null);
                if (string.IsNullOrEmpty(outPath))
                    outPath = Path.Combine(Path.GetTempPath(), "cu-inline-" + DateTime.Now.ToString("yyyyMMdd-HHmmss-fff") + ".png");
                using (var dst = new Bitmap(nw, nh))
                using (var g = Graphics.FromImage(dst))
                {
                    g.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic;
                    g.PixelOffsetMode = System.Drawing.Drawing2D.PixelOffsetMode.HighQuality;
                    g.DrawImage(src, new Rectangle(0, 0, nw, nh));
                    dst.Save(outPath, ImageFormat.Png);
                }
            }
            return new Dictionary<string, object>{
                {"path", outPath}, {"width", nw}, {"height", nh},
                {"scale", Math.Round(s, 4)},
                {"source_width", src.Width}, {"source_height", src.Height}
            };
        }
    }

    static Dictionary<string, object> MouseMove(IDictionary<string, object> args)
    {
        int dx = GetInt(args, "dx", 0);
        int dy = GetInt(args, "dy", 0);
        int dur = Math.Max(0, GetInt(args, "duration_ms", 0));
        if (GetBool(args, "relative", false))
        {
            // SendInput relative moves feed the raw-input pipeline, which is what
            // pointer-locked apps (games, first-person viewports) listen to for
            // look deltas - SetCursorPos does not generate raw input, so camera
            // rotation in pointer-locked games never happened before. Emit the
            // delta in small steps spread over duration_ms for smooth motion.
            int steps = Math.Max(1, dur / 8);
            for (int i = 0; i < steps; i++)
            {
                int sx = (dx * (i + 1)) / steps - (dx * i) / steps;
                int sy = (dy * (i + 1)) / steps - (dy * i) / steps;
                if (sx != 0 || sy != 0)
                {
                    if (MouseEvent(MOUSEEVENTF_MOVE, sx, sy, 0) == 0)
                    {
                        Sleep(10);
                        MouseEvent(MOUSEEVENTF_MOVE, sx, sy, 0); // retry once on failure
                    }
                }
                if (steps > 1) Sleep(dur / steps);
            }
            POINT q; GetCursorPos(out q);
            return new Dictionary<string, object>{{"x", q.X},{"y", q.Y},{"relative", true},{"delta", new Dictionary<string, object>{{"dx", dx},{"dy", dy}}}};
        }
        POINT p; GetCursorPos(out p);
        int x = GetInt(args, "x", int.MinValue);
        int y = GetInt(args, "y", int.MinValue);
        int nx = (x == int.MinValue) ? p.X + dx : x;
        int ny = (y == int.MinValue) ? p.Y + dy : y;
        SetCursorPos(nx, ny);
        if (dur > 0) Sleep(dur);
        return new Dictionary<string, object>{{"x", nx},{"y", ny}};
    }

    static uint ButtonFlag(string button, bool down)
    {
        switch (button.ToLowerInvariant())
        {
            case "right": return down ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP;
            case "middle": return down ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP;
            default: return down ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP;
        }
    }

    static Dictionary<string, object> MouseClick(IDictionary<string, object> args)
    {
        CheckInterrupt();
        string button = GetStr(args, "button", "left").ToLowerInvariant();
        int clicks = Math.Max(1, GetInt(args, "clicks", 1));
        bool hasPos = args.ContainsKey("x") && args.ContainsKey("y");
        if (hasPos)
        {
            SetCursorPos(GetInt(args, "x", 0), GetInt(args, "y", 0));
            Sleep(GetInt(args, "move_delay_ms", 60));
        }
        for (int i = 0; i < clicks; i++)
        {
            MouseEvent(ButtonFlag(button, true), 0, 0, 0);
            Sleep(GetInt(args, "down_ms", 60));
            MouseEvent(ButtonFlag(button, false), 0, 0, 0);
            Sleep(i < clicks - 1 ? GetInt(args, "click_interval_ms", 120) : 30);
        }
        POINT p; GetCursorPos(out p);
        return new Dictionary<string, object>{{"ok", true},{"button", button},{"clicks", clicks},{"x", p.X},{"y", p.Y}};
    }

    static Dictionary<string, object> MouseDownUp(IDictionary<string, object> args, bool down)
    {
        string button = GetStr(args, "button", "left").ToLowerInvariant();
        bool hasPos = args.ContainsKey("x") && args.ContainsKey("y");
        if (hasPos)
        {
            SetCursorPos(GetInt(args, "x", 0), GetInt(args, "y", 0));
            Sleep(40);
        }
        MouseEvent(ButtonFlag(button, down), 0, 0, 0);
        return new Dictionary<string, object>{{"ok", true},{"button", button},{"down", down}};
    }

    static Dictionary<string, object> MouseScroll(IDictionary<string, object> args)
    {
        CheckInterrupt();
        int dx = GetInt(args, "dx", 0);
        int dy = GetInt(args, "dy", 0);
        int amount = GetInt(args, "amount", int.MinValue);
        if (amount != int.MinValue) dy = amount / 120;
        int times = Math.Max(1, GetInt(args, "times", 1));
        // Report where the wheel events will be routed (window under the cursor
        // and the current foreground window) so callers can verify targeting:
        // SendInput wheel events scroll the window under the cursor.
        POINT cp; GetCursorPos(out cp);
        IntPtr under = WindowFromPoint(new POINT2 { X = cp.X, Y = cp.Y });
        IntPtr fg = GetForegroundWindow();
        for (int i = 0; i < times; i++)
        {
            if (dy != 0) MouseEvent(MOUSEEVENTF_WHEEL, 0, 0, (uint)(dy * 120));
            if (dx != 0) MouseEvent(MOUSEEVENTF_HWHEEL, 0, 0, (uint)(dx * 120));
            Sleep(GetInt(args, "interval_ms", 30));
        }
        var res = new Dictionary<string, object>{{"ok", true},{"dx", dx},{"dy", dy},{"times", times}};
        res["cursor"] = new Dictionary<string, object>{{"x", cp.X},{"y", cp.Y}};
        res["window_under_cursor"] = under == IntPtr.Zero ? 0 : under.ToInt64();
        res["foreground"] = fg == IntPtr.Zero ? 0 : fg.ToInt64();
        return res;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct POINT2 { public int X; public int Y; }

    [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT2 p);

    static Dictionary<string, object> MouseDrag(IDictionary<string, object> args)
    {
        CheckInterrupt();
        int x1 = GetInt(args, "from_x", 0), y1 = GetInt(args, "from_y", 0);
        int x2 = GetInt(args, "to_x", 0), y2 = GetInt(args, "to_y", 0);
        int dur = Math.Max(0, GetInt(args, "duration_ms", 300));
        SetCursorPos(x1, y1);
        Sleep(80);
        MouseEvent(MOUSEEVENTF_LEFTDOWN, 0, 0, 0);
        int steps = Math.Max(2, dur / 16);
        for (int i = 1; i <= steps; i++)
        {
            int cx = x1 + (x2 - x1) * i / steps;
            int cy = y1 + (y2 - y1) * i / steps;
            SetCursorPos(cx, cy);
            Sleep(dur / steps);
        }
        Sleep(60);
        MouseEvent(MOUSEEVENTF_LEFTUP, 0, 0, 0);
        return new Dictionary<string, object>{{"ok", true},{"from", new Dictionary<string, object>{{"x",x1},{"y",y1}}},{"to", new Dictionary<string, object>{{"x",x2},{"y",y2}}}};
    }

    static Dictionary<string, object> KeyType(IDictionary<string, object> args)
    {
        CheckInterrupt();
        EnsureForeground(args);
        string text = GetStr(args, "text", "");
        string method = GetStr(args, "method", "auto"); // auto | clipboard | unicode
        // Clipboard paste path: atomic, IME-proof, preserves newlines. Preferred
        // for text with CJK/emoji/newlines or longer runs - per-char KEYEVENTF_UNICODE
        // SendInput events get mangled under an active Chinese IME (dropped or
        // duplicated characters) and 0x0A is ignored by most editors.
        bool wantsClipboard = method == "clipboard" || (method == "auto" && (text.Length > 40 || text.IndexOfAny(new char[] { '\n', '\r' }) >= 0 || HasNonAscii(text)));
        if (wantsClipboard)
        {
            string saved = "";
            try { saved = Clipboard.GetText(); } catch { }
            bool pasted = false;
            try
            {
                Clipboard.SetText(text ?? "");
                Sleep(40);
                KeyEvent(0x11, false); KeyEvent(0x56, false); // ctrl+v
                Sleep(30);
                KeyEvent(0x56, true); KeyEvent(0x11, true);
                Sleep(120);
                pasted = true;
            }
            catch { }
            try { if (!string.IsNullOrEmpty(saved)) Clipboard.SetText(saved); } catch { }
            if (pasted) return new Dictionary<string, object>{{"ok", true},{"chars", text.Length},{"method", "clipboard"}};
            // clipboard unavailable - fall through to the unicode path below
        }
        // Per-character Unicode path (short ASCII-only text): map newlines to
        // VK_RETURN (0x0A alone is ignored by editors), retry dropped events.
        int interval = GetInt(args, "interval_ms", 10);
        foreach (char c in text)
        {
            if (c == '\n') { KeyEvent(0x0D, false); KeyEvent(0x0D, true); if (interval > 0) Sleep(interval); continue; }
            if (c == '\r') continue;
            for (int attempt = 0; attempt < 3; attempt++)
            {
                uint sent = SendInput(2, new INPUT[] { UniInput(c, false), UniInput(c, true) }, Marshal.SizeOf(typeof(INPUT)));
                if (sent == 2) break;
                Sleep(15);
            }
            if (interval > 0) Sleep(interval);
        }
        return new Dictionary<string, object>{{"ok", true},{"chars", text.Length},{"method", "unicode"}};
    }

    static INPUT UniInput(char c, bool up)
    {
        INPUT i = new INPUT();
        i.type = INPUT_KEYBOARD;
        i.U.ki.wVk = 0;
        i.U.ki.wScan = (ushort)c;
        i.U.ki.dwFlags = (up ? KEYEVENTF_KEYUP : 0) | KEYEVENTF_UNICODE;
        i.U.ki.time = 0; i.U.ki.dwExtraInfo = IntPtr.Zero;
        return i;
    }

    static bool HasNonAscii(string s)
    {
        foreach (char c in s) if (c > 127) return true;
        return false;
    }

    static Dictionary<string, object> KeyPress(IDictionary<string, object> args)
    {
        CheckInterrupt();
        EnsureForeground(args);
        var keys = GetList(args, "keys");
        if (keys.Count == 0)
        {
            string single = GetStr(args, "key", "");
            if (single.Length > 0) keys.Add(single);
        }
        var vks = new List<ushort>();
        foreach (var k in keys)
        {
            string s = Convert.ToString(k);
            ushort vk;
            if (!TryVk(s, out vk)) throw new Exception("Unknown key: " + s);
            vks.Add(vk);
        }
        foreach (var vk in vks) { KeyEvent(vk, false); Sleep(25); }
        for (int i = vks.Count - 1; i >= 0; i--) { KeyEvent(vks[i], true); Sleep(25); }
        return new Dictionary<string, object>{{"ok", true},{"keys", string.Join("+", keys)}};
    }

    static Dictionary<string, object> KeyDownUp(IDictionary<string, object> args, bool down)
    {
        // A held-down release is never an action the user wants to abort: if the
        // interrupt check also ran here, a pressed Escape could never be released.
        if (down) CheckInterrupt();
        string key = GetStr(args, "key", "");
        ushort vk;
        if (!TryVk(key, out vk)) throw new Exception("Unknown key: " + key);
        KeyEvent(vk, !down);
        return new Dictionary<string, object>{{"ok", true},{"key", key},{"down", down}};
    }

    static Dictionary<string, object> ClipboardRead()
    {
        string text = "";
        try { text = Clipboard.GetText(); } catch { }
        return new Dictionary<string, object>{{"text", text ?? ""}};
    }

    static Dictionary<string, object> ClipboardWrite(IDictionary<string, object> args)
    {
        CheckInterrupt();
        string text = GetStr(args, "text", "");
        Clipboard.SetText(text ?? "");
        return new Dictionary<string, object>{{"ok", true},{"chars", (text ?? "").Length}};
    }

    static Dictionary<string, object> WindowList(IDictionary<string, object> args)
    {
        // Minimized windows are visible to Win32 but cannot be seen or driven,
        // and they report a bogus off-screen rect, so they are dropped unless
        // asked for. Every row carries class/foreground/z_order so a caller can
        // tell a real app window from a shell surface without guessing.
        bool includeMinimized = GetBool(args, "include_minimized", false);
        bool includeShell = GetBool(args, "include_shell", false);
        IntPtr fg = GetForegroundWindow();
        var vs = SystemInformation.VirtualScreen;
        var windows = new List<object>();
        int seen = 0; // true z position among top-level windows, filtered or not
        EnumWindows(delegate (IntPtr h, IntPtr l)
        {
            if (!IsWindowVisible(h)) return true;
            string title = GetWindowTitle(h);
            if (string.IsNullOrEmpty(title)) return true;
            bool iconic = false;
            try { iconic = IsIconic(h); } catch { }
            RECT r;
            GetWindowRect(h, out r);
            int rw = r.Right - r.Left, rh = r.Bottom - r.Top;
            if (!iconic && (rw <= 0 || rh <= 0)) return true;
            int z = seen++;

            string cls = GetWindowClass(h);
            int ex = 0;
            try { ex = GetWindowLong(h, -20); } catch { }
            // A DWM-cloaked window is invisible to the user (suspended UWP app,
            // Click to Do overlay) yet still reports a full-screen rect and can
            // sit at z-order 0, so it must not show up as a drivable window.
            int cloak = 0;
            try { if (DwmGetWindowAttribute(h, 14, out cloak, 4) != 0) cloak = 0; } catch { cloak = 0; }
            bool cloaked = cloak != 0;
            if (cloaked && !includeShell) return true;
            // WS_EX_TRANSPARENT: clicks pass straight through, so this is an
            // overlay (Windows "Click to Do" and friends), not an app to drive.
            bool overlay = !iconic && (ex & 0x20) != 0 && rw >= vs.Width * 0.95 && rh >= vs.Height * 0.95;
            bool shell = SHELL_CLASSES.Contains(cls);
            if (iconic && !includeMinimized) return true;
            if ((shell || overlay) && !includeShell) return true;

            uint pid;
            GetWindowThreadProcessId(h, out pid);
            // pid alone is not enough to identify an app: one process can own
            // several windows, and a UWP app (class ApplicationFrameWindow) is
            // owned by ApplicationFrameHost, not by the app itself.
            string procName = "";
            try { using (var pr = System.Diagnostics.Process.GetProcessById((int)pid)) { procName = pr.ProcessName; } } catch { }
            windows.Add(new Dictionary<string, object>{
                {"hwnd", h.ToInt64()}, {"title", title}, {"pid", pid}, {"process_name", procName},
                {"rect", new Dictionary<string, object>{{"x",r.Left},{"y",r.Top},{"width",rw},{"height",rh}}},
                {"minimized", iconic},
                {"foreground", fg == h},
                {"z_order", z},
                {"class", cls},
                {"shell", shell},
                {"overlay", overlay},
                {"cloaked", cloaked}
            });
            return windows.Count < 100;
        }, IntPtr.Zero);
        POINT cur; GetCursorPos(out cur);
        // screen + cursor ride along here so ONE call answers "where am I and
        // what can I drive". screen_info still exists for callers that want it,
        // but a small model no longer needs a second tool just for the layout.
        return new Dictionary<string, object>{
            {"windows", windows},
            {"screen", new Dictionary<string, object>{{"x", vs.X},{"y", vs.Y},{"width", vs.Width},{"height", vs.Height}}},
            {"cursor", new Dictionary<string, object>{{"x", cur.X},{"y", cur.Y}}}
        };
    }

    // SetForegroundWindow is subject to the Windows foreground lock: a process
    // that does not own the foreground may be denied. Retry with the
    // AttachThreadInput trick and VERIFY the result, since callers rely on the
    // window actually receiving keyboard input afterwards.
    static bool TryActivate(IntPtr target, int retryMs)
    {
        if (target == IntPtr.Zero) return false;
        ShowWindow(target, SW_RESTORE);
        bool becameForeground = GetForegroundWindow() == target;
        for (int attempt = 0; attempt < 6 && !becameForeground; attempt++)
        {
            uint fgThread = 0, myThread = GetCurrentThreadId();
            IntPtr fg = GetForegroundWindow();
            if (fg != IntPtr.Zero) GetWindowThreadProcessId(fg, out fgThread);
            bool attached = false;
            if (fgThread != 0 && fgThread != myThread) attached = AttachThreadInput(myThread, fgThread, true);
            SetForegroundWindow(target);
            if (attached) AttachThreadInput(myThread, fgThread, false);
            Sleep(retryMs);
            becameForeground = GetForegroundWindow() == target;
        }
        if (!becameForeground)
        {
            // The foreground lock refuses SetForegroundWindow outright for a
            // process that owns no recent input, which is exactly what this
            // driver is: a long-lived background daemon. Without this fallback
            // the plugin could not pre-empt an ordinary window that another
            // process had already brought to the front.
            try { SwitchToThisWindow(target, true); } catch { }
            Sleep(retryMs);
            becameForeground = GetForegroundWindow() == target;
        }
        if (!becameForeground)
        {
            // Tapping Alt releases the foreground lock: Windows hands
            // SetForegroundWindow to a process that has just injected input,
            // which is the one thing this background daemon never does on its
            // own. Alt alone activates no command in the window it goes to.
            try
            {
                keybd_event(0x12, 0, 0, IntPtr.Zero);
                keybd_event(0x12, 0, 2, IntPtr.Zero);
                Sleep(40);
                SetForegroundWindow(target);
                Sleep(retryMs);
                becameForeground = GetForegroundWindow() == target;
            }
            catch { }
        }
        if (!becameForeground)
        {
            // Last resort: UI Automation's own focus call, which does not go
            // through the foreground lock at all.
            try
            {
                var focusEl = AutomationElement.FromHandle(target);
                if (focusEl != null)
                {
                    focusEl.SetFocus();
                    Sleep(retryMs);
                    becameForeground = GetForegroundWindow() == target;
                }
            }
            catch { }
        }
        return becameForeground;
    }

    // Keyboard and clipboard-paste input goes to the FOREGROUND window, so a
    // caller that named a window must have that window focused - otherwise the
    // text lands in whatever the human had in front (this actually happened
    // while testing: text was typed into an unrelated open document). Verify
    // instead of assuming activation worked.
    static void EnsureForeground(IDictionary<string, object> args)
    {
        long hwnd = GetInt(args, "hwnd", 0);
        if (hwnd == 0) return;
        IntPtr target = new IntPtr(hwnd);
        if (GetForegroundWindow() == target) return;
        if (!TryActivate(target, GetInt(args, "retry_ms", 80)))
            throw new Exception(
                "hwnd=" + hwnd + " could not be brought to the foreground, so keyboard input was NOT sent (it would have gone to another window). Call window_activate, check its foreground flag, or close whatever is on top.");
        Sleep(GetInt(args, "delay_ms", 100));
    }

    static Dictionary<string, object> WindowActivate(IDictionary<string, object> args)
    {
        IntPtr target = IntPtr.Zero;
        string title = GetStr(args, "title", "");
        long hwnd = GetInt(args, "hwnd", 0);
        if (hwnd != 0) target = new IntPtr(hwnd);
        else if (!string.IsNullOrEmpty(title))
        {
            string match = title;
            EnumWindows(delegate (IntPtr h, IntPtr l)
            {
                if (!IsWindowVisible(h)) return true;
                if (GetWindowTitle(h).IndexOf(match, StringComparison.OrdinalIgnoreCase) >= 0)
                {
                    target = h;
                    return false;
                }
                return true;
            }, IntPtr.Zero);
        }
        if (target == IntPtr.Zero) return new Dictionary<string, object>{{"ok", false},{"error", "window not found"}};
        bool becameForeground = TryActivate(target, GetInt(args, "retry_ms", 60));
        Sleep(GetInt(args, "delay_ms", 120));
        return new Dictionary<string, object>{{"ok", true},{"hwnd", target.ToInt64()},{"title", GetWindowTitle(target)},{"foreground", becameForeground}};
    }

    // ------------------------------------------------- UI Automation tree
    static string Md5Hex(string s)
    {
        using (var md5 = MD5.Create())
        {
            var bytes = md5.ComputeHash(Encoding.UTF8.GetBytes(s));
            var sb = new StringBuilder();
            foreach (var b in bytes) sb.Append(b.ToString("x2"));
            return sb.ToString();
        }
    }

    static string UiTypeName(AutomationElement el)
    {
        try
        {
            string p = el.Current.ControlType.ProgrammaticName; // e.g. "ControlType.Button"
            int idx = p.IndexOf('.');
            return idx >= 0 ? p.Substring(idx + 1) : p;
        }
        catch { return "Unknown"; }
    }

    static bool UiClickable(AutomationElement el)
    {
        try
        {
            object p;
            if (el.TryGetCurrentPattern(InvokePattern.Pattern, out p)) return true;
            if (el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out p)) return true;
            if (el.TryGetCurrentPattern(TogglePattern.Pattern, out p)) return true;
            if (el.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out p)) return true;
        }
        catch { }
        return false;
    }

    // ------------------------------------------------ element state probes
    // An agent cannot verify an action it cannot read back. Every element that
    // exposes a value or a state pattern reports it here, so "did the text
    // land?" and "is the box checked?" are answered by the tree, not by a
    // screenshot. Password fields are never surfaced to the model.
    const int VALUE_CAP = 200;

    static string GetWindowClass(IntPtr h)
    {
        var sb = new StringBuilder(256);
        try { GetClassName(h, sb, sb.Capacity); } catch { }
        return sb.ToString();
    }

    // Bitmap pixels per physical pixel of the window rect, for PrintWindow.
    // 1.0 for a DPI-aware window; 96/monitorDpi for an unaware one.
    static double WindowBitmapScale(IntPtr h)
    {
        try
        {
            uint winDpi = GetDpiForWindow(h);
            if (winDpi == 0) return 1.0;
            uint monX = 0, monY = 0;
            IntPtr mon = MonitorFromWindow(h, 2);
            if (mon == IntPtr.Zero || GetDpiForMonitor(mon, 0, out monX, out monY) != 0 || monX == 0)
            {
                IntPtr hdc = GetDC(IntPtr.Zero);
                int caps = hdc != IntPtr.Zero ? GetDeviceCaps(hdc, 88) : 96;
                if (hdc != IntPtr.Zero) ReleaseDC(IntPtr.Zero, hdc);
                monX = (uint)(caps > 0 ? caps : 96);
            }
            double scale = winDpi / (double)monX;
            if (scale < 0.25 || scale > 4.0) return 1.0;
            return scale;
        }
        catch { return 1.0; }
    }

    static readonly HashSet<string> SHELL_CLASSES = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        "Progman", "WorkerW", "Shell_TrayWnd", "Shell_SecondaryTrayWnd",
        "DV2ControlHost", "SysShadow", "tooltips_class32", "TaskListThumbnailWnd", "ForegroundStaging"
    };

    static Dictionary<string, object> ElementIdentity(AutomationElement el)
    {
        var d = new Dictionary<string, object>();
        try { d["name"] = el.Current.Name ?? ""; } catch { }
        try { d["type"] = UiTypeName(el); } catch { }
        try { d["automation_id"] = el.Current.AutomationId ?? ""; } catch { }
        try
        {
            var r = el.Current.BoundingRectangle;
            d["rect"] = new object[] { (int)r.Left, (int)r.Top, (int)r.Right, (int)r.Bottom };
        }
        catch { }
        return d;
    }

    // Adds value/toggle/expand/selection state to `entry`. When `sig` is not
    // null the same facts are appended to the tree signature, so a value or
    // state change always changes the hash (a diff that ignores them reports
    // "unchanged" right after a successful write).
    static void AddStateFields(AutomationElement el, Dictionary<string, object> entry, StringBuilder sig)
    {
        object p;
        try
        {
            if (el.TryGetCurrentPattern(ValuePattern.Pattern, out p))
            {
                var vp = (ValuePattern)p;
                bool readOnly = false;
                try { readOnly = vp.Current.IsReadOnly; } catch { }
                entry["editable"] = !readOnly;
                bool isPassword = false;
                try { isPassword = el.Current.IsPassword; } catch { }
                if (isPassword)
                {
                    entry["password"] = true;
                }
                else
                {
                    string v = null;
                    try { v = vp.Current.Value ?? ""; } catch { }
                    if (v != null)
                    {
                        bool truncated = v.Length > VALUE_CAP;
                        string shown = truncated ? v.Substring(0, VALUE_CAP) : v;
                        entry["value"] = shown;
                        if (truncated) entry["value_truncated"] = true;
                        if (sig != null) sig.Append("|v=").Append(shown);
                    }
                }
            }
        }
        catch { }
        try
        {
            if (el.TryGetCurrentPattern(TogglePattern.Pattern, out p))
            {
                string st = "Unknown";
                try { st = ((TogglePattern)p).Current.ToggleState.ToString(); } catch { }
                entry["toggle_state"] = st;
                if (sig != null) sig.Append("|t=").Append(st);
            }
        }
        catch { }
        try
        {
            if (el.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out p))
            {
                string st = "Unknown";
                try { st = ((ExpandCollapsePattern)p).Current.ExpandCollapseState.ToString(); } catch { }
                entry["expanded"] = st == "Expanded";
                if (sig != null) sig.Append("|e=").Append(st);
            }
        }
        catch { }
        try
        {
            if (el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out p))
            {
                bool sel = false;
                try { sel = ((SelectionItemPattern)p).Current.IsSelected; } catch { }
                entry["selected"] = sel;
                if (sig != null) sig.Append("|s=").Append(sel);
            }
        }
        catch { }
        try
        {
            if (el.TryGetCurrentPattern(TextPattern.Pattern, out p))
            {
                // Makes select_text verifiable: the tree can report whether a
                // selection exists and what it holds, without the clipboard.
                var ranges = ((TextPattern)p).GetSelection();
                bool has = ranges != null && ranges.Length > 0;
                entry["has_selection"] = has;
                string selText = "";
                if (has) { try { selText = ranges[0].GetText(VALUE_CAP) ?? ""; } catch { } }
                if (has) entry["selection_text"] = selText;
                if (sig != null) sig.Append("|sel=").Append(has).Append(':').Append(selText);
            }
        }
        catch { }
        AddTextField(entry);
    }

    // One field to read for "what does this element show": the ValuePattern
    // content when the element has one, otherwise the UIA name. Without it a
    // small model reads `value`, gets undefined on a Label or a Calculator
    // display, and wrongly concludes the read failed - the real-app run did
    // exactly that. A password field has no `value`, so `text` stays its name.
    static void AddTextField(Dictionary<string, object> entry)
    {
        object v;
        if (entry.TryGetValue("value", out v)) { entry["text"] = v; return; }
        object n;
        entry["text"] = entry.TryGetValue("name", out n) ? n : "";
    }

    // Stable machine-readable codes: an agent should branch on these instead
    // of matching error prose.
    static string ClassifyError(string m)
    {
        if (string.IsNullOrEmpty(m)) return "FAILED";
        if (m.StartsWith("USER_INTERRUPT")) return "USER_INTERRUPT";
        if (m.Contains("element not found")) return "ELEMENT_NOT_FOUND";
        if (m.Contains("read-only")) return "READ_ONLY";
        if (m.Contains("has no ") && m.Contains("Pattern")) return "PATTERN_UNSUPPORTED";
        if (m.Contains("exceeds the window size") || m.Contains("crop needs")) return "CROP_OUT_OF_BOUNDS";
        if (m.Contains("crop falls outside")) return "CROP_OUT_OF_BOUNDS";
        if (m.Contains("window not found")) return "WINDOW_NOT_FOUND";
        if (m.Contains("could not be brought to the foreground")) return "FOREGROUND_FAILED";
        if (m.Contains("text not found in the element")) return "TEXT_NOT_FOUND";
        if (m.Contains("no visible rect")) return "WINDOW_NOT_VISIBLE";
        if (m.Contains("Unknown key") || m.Contains("Unknown action")) return "INVALID_ARGUMENT";
        return "FAILED";
    }

    static Dictionary<string, object> GetUiTree(IDictionary<string, object> args)
    {
        AutomationElement root;
        long hwnd = GetInt(args, "hwnd", 0);
        string scope = GetStr(args, "scope", "foreground"); // "foreground" | "desktop"
        IntPtr fg = GetForegroundWindow();
        if (scope == "desktop") root = AutomationElement.RootElement;
        else if (hwnd != 0) root = AutomationElement.FromHandle(new IntPtr(hwnd));
        else if (fg != IntPtr.Zero) root = AutomationElement.FromHandle(fg);
        else root = AutomationElement.RootElement;
        if (root == null) throw new Exception("no accessible root element");

        long rootHwnd = 0;
        try { rootHwnd = root.Current.NativeWindowHandle; } catch { }

        int maxDepth = GetInt(args, "max_depth", 6);
        int maxElements = GetInt(args, "max_elements", 150);
        int maxWalk = GetInt(args, "max_walk", 3000);
        bool withIds = GetBool(args, "include_ids", false);
        bool withValues = GetBool(args, "include_values", true);
        bool summary = GetBool(args, "summary", false);
        string wantHash = GetStr(args, "hash", "");

        // filter: comma list of "clickable", "enabled", "named", "visible", or control types (e.g. Button,MenuItem)
        string filter = GetStr(args, "filter", "");
        var filterTypes = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        bool fClickable = false, fEnabled = false, fNamed = false, fVisible = false;
        foreach (string part in filter.Split(','))
        {
            string ft = part.Trim();
            if (ft.Length == 0) continue;
            if (ft == "clickable") fClickable = true;
            else if (ft == "enabled") fEnabled = true;
            else if (ft == "named") fNamed = true;
            else if (ft == "visible") fVisible = true;
            else filterTypes.Add(ft);
        }
        bool hasFilter = filter.Length > 0;

        // smart default: without an explicit filter, drop decorative nodes
        // (no name, not clickable, not a container) so trees stay small.
        var containerTypes = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "Window", "Pane", "Group", "Tab", "TabItem", "Tree", "TreeItem", "List", "ListItem",
            "Menu", "MenuBar", "MenuItem", "ToolBar", "StatusBar", "Document", "Custom",
            "DataGrid", "ComboBox", "SplitButton", "TreeView", "ListView"
        };
        bool smartDefault = !hasFilter && !summary;
        bool summaryMode = summary;

        int clickedCount = 0, namedCount = 0;

        var sig = new StringBuilder();
        var elements = new List<object>();
        var queue = new Queue<object[]>(); // [element, depth, parentId, path]
        queue.Enqueue(new object[] { root, 0, -1, "0" });
        int nextId = 0;
        int walked = 0;

        while (queue.Count > 0 && elements.Count < maxElements && walked < maxWalk)
        {
            var cur = (object[])queue.Dequeue();
            walked++;
            var el = (AutomationElement)cur[0];
            int depth = (int)cur[1];
            int parentId = (int)cur[2];
            string myPath = (string)cur[3];
            int myId = nextId++;

            string name = "", type = "Unknown", cls = "", aid = "";
            int l = 0, t = 0, r = 0, b = 0;
            bool enabled = true, offscreen = false, clickable = false;
            try
            {
                name = el.Current.Name ?? "";
                type = UiTypeName(el);
                var rect = el.Current.BoundingRectangle;
                l = (int)rect.Left; t = (int)rect.Top; r = (int)rect.Right; b = (int)rect.Bottom;
                enabled = el.Current.IsEnabled;
                offscreen = el.Current.IsOffscreen;
                clickable = UiClickable(el);
                aid = el.Current.AutomationId ?? "";
                if (withIds) { cls = el.Current.ClassName ?? ""; }
            }
            catch { }

            bool include = true;
            if (hasFilter)
            {
                if (fClickable && !clickable) include = false;
                if (fEnabled && !enabled) include = false;
                if (fNamed && name.Length == 0) include = false;
                if (fVisible && offscreen) include = false;
                if (filterTypes.Count > 0 && !filterTypes.Contains(type)) include = false;
            }
            else if (smartDefault)
            {
                bool isContainer = containerTypes.Contains(type);
                if (name.Length == 0 && !clickable && !isContainer) include = false;
            }
            else if (summaryMode)
            {
                // high-level structure only: containers on top levels + all clickable/named leaves
                bool isContainer = containerTypes.Contains(type);
                if (depth > 2 && !clickable && !(isContainer && depth <= 3)) include = false;
            }
            if (clickable) clickedCount++;
            if (name.Length > 0) namedCount++;

            if (include)
            {
                var entry = new Dictionary<string, object>();
                entry["id"] = myId; entry["parent"] = parentId;
                entry["path"] = myPath;
                entry["name"] = name; entry["type"] = type;
                entry["rect"] = new object[] { l, t, r, b };
                entry["enabled"] = enabled;
                entry["clickable"] = clickable;
                if (aid.Length > 0) entry["automation_id"] = aid;
                if (withIds) entry["class"] = cls;
                if (withValues) AddStateFields(el, entry, sig);
                elements.Add(entry);

                sig.Append(myId).Append('|').Append(parentId).Append('|').Append(myPath).Append('|')
                   .Append(name).Append('|').Append(type)
                   .Append('|').Append(l).Append(',').Append(t).Append(',').Append(r).Append(',').Append(b)
                   .Append('|').Append(enabled).Append('|').Append(offscreen).Append('|').Append(clickable).Append(';');
            }

            // walk children regardless of filter so index paths stay stable
            if (depth < maxDepth && !offscreen)
            {
                try
                {
                    var children = el.FindAll(TreeScope.Children, Condition.TrueCondition);
                    int ci = 0;
                    foreach (AutomationElement child in children)
                    {
                        queue.Enqueue(new object[] { child, depth + 1, myId, myPath + "." + ci });
                        ci++;
                    }
                }
                catch { }
            }
        }

        string hash = Md5Hex(sig.ToString());

        // diff ONLY against the caller-provided hash; no hash means full tree always.
        bool unchanged = wantHash.Length > 0 && wantHash == hash;

        var res = new Dictionary<string, object>();
        res["hash"] = hash;
        res["changed"] = !unchanged;
        res["root_hwnd"] = rootHwnd;
        res["count"] = elements.Count;
        res["stats"] = new Dictionary<string, object>{{"walked", walked},{"clickable", clickedCount},{"named", namedCount}};
        if (unchanged)
        {
            res["elements"] = new List<object>();
            res["note"] = "tree unchanged since the hash you passed: elements omitted to save tokens. count/stats/root_hwnd still describe the CURRENT tree, so an empty elements array here does not mean the window has no controls.";
        }
        else res["elements"] = elements;
        return res;
    }

    // Compute the stable index path ("0.2.5.1") from root to target, matching
    // the paths get_ui_tree returns, so get_ui_element results can be handed
    // straight to click_element.
    static bool FindIndexPath(AutomationElement cur, AutomationElement target, List<int> segs)
    {
        List<AutomationElement> children = new List<AutomationElement>();
        try { foreach (AutomationElement ch in cur.FindAll(TreeScope.Children, Condition.TrueCondition)) children.Add(ch); }
        catch { return false; }
        for (int i = 0; i < children.Count; i++)
        {
            if (children[i] == target) { segs.Add(i); return true; }
            var sub = new List<int>();
            if (FindIndexPath(children[i], target, sub)) { segs.Add(i); segs.AddRange(sub); return true; }
        }
        return false;
    }

    static Dictionary<string, object> GetUiElement(IDictionary<string, object> args)
    {
        long rootHwnd;
        AutomationElement root;
        AutomationElement target = ResolveElement(args, out root, out rootHwnd);
        if (target == null) return new Dictionary<string, object>{{ "found", false },{ "root_hwnd", rootHwnd }};

        string name2 = "", type2 = "Unknown", cls2 = "", aid2 = "";
        int l = 0, t = 0, r = 0, b = 0;
        bool enabled = true, clickable = false;
        try
        {
            name2 = target.Current.Name ?? "";
            type2 = UiTypeName(target);
            var rect = target.Current.BoundingRectangle;
            l = (int)rect.Left; t = (int)rect.Top; r = (int)rect.Right; b = (int)rect.Bottom;
            enabled = target.Current.IsEnabled;
            clickable = UiClickable(target);
            aid2 = target.Current.AutomationId ?? "";
            cls2 = target.Current.ClassName ?? "";
        }
        catch { }

        var res = new Dictionary<string, object>();
        res["found"] = true;
        res["root_hwnd"] = rootHwnd;
        res["name"] = name2; res["type"] = type2;
        res["rect"] = new object[] { l, t, r, b };
        res["enabled"] = enabled;
        res["clickable"] = clickable;
        res["automation_id"] = aid2;
        res["class"] = cls2;
        res["path"] = "0";
        if (target != root)
        {
            var segs = new List<int>();
            if (FindIndexPath(root, target, segs)) res["path"] = "0." + string.Join(".", segs);
        }
        AddStateFields(target, res, null);
        return res;
    }

    // --------------------------------------------------------------- entry
    public static string Process(string input)
    {
        var ser = new System.Web.Script.Serialization.JavaScriptSerializer();
        ser.MaxJsonLength = int.MaxValue;

        Dictionary<string, object> req = null;
        try { req = ser.Deserialize<Dictionary<string, object>>(input); } catch { }
        string action = GetStr(req, "action", "");
        var pargs = GetDict(req, "args");

        Dictionary<string, object> result;
        try
        {
            switch (action)
            {
                case "screen_info": result = ScreenInfo(); break;
                case "screenshot": result = Screenshot(pargs); break;
                case "mouse_move": result = MouseMove(pargs); break;
                case "mouse_click": result = MouseClick(pargs); break;
                case "mouse_down": result = MouseDownUp(pargs, true); break;
                case "mouse_up": result = MouseDownUp(pargs, false); break;
                case "mouse_scroll": result = MouseScroll(pargs); break;
                case "mouse_drag": result = MouseDrag(pargs); break;
                case "key_type": result = KeyType(pargs); break;
                case "key_press": result = KeyPress(pargs); break;
                case "key_down": result = KeyDownUp(pargs, true); break;
                case "key_up": result = KeyDownUp(pargs, false); break;
                case "clipboard_read": result = ClipboardRead(); break;
                case "clipboard_write": result = ClipboardWrite(pargs); break;
                case "window_list": result = WindowList(pargs); break;
                case "window_activate": result = WindowActivate(pargs); break;
                case "get_ui_tree": result = GetUiTree(pargs); break;
                case "get_ui_element": result = GetUiElement(pargs); break;
                case "set_value": result = SetValue(pargs); break;
                case "perform_action": result = PerformAction(pargs); break;
                case "select_text": result = SelectText(pargs); break;
                case "paste": result = PasteText(pargs); break;
                case "screenshot_window": result = ScreenshotWindow(pargs); break;
                case "image_resize": result = ImageResize(pargs); break;
                default: throw new Exception("Unknown action: " + action);
            }
            var full = new Dictionary<string, object>{{"ok", true},{"action", action},{"data", result}};
            return ser.Serialize(full);
        }
        catch (Exception ex)
        {
            var full = new Dictionary<string, object>{{"ok", false},{"action", action},{"error", ex.Message},{"code", ClassifyError(ex.Message)}};
            return ser.Serialize(full);
        }
    }
}
"@

# Resolve GAC assembly paths for Add-Type (UIAutomation lives in the GAC).
function Get-GacAssembly([string]$name) {
    foreach ($root in @("C:\Windows\Microsoft.NET\assembly\GAC_MSIL", "C:\Windows\assembly\GAC_MSIL")) {
        if (Test-Path $root) {
            $hit = Get-ChildItem $root -Recurse -Filter "$name.dll" -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty FullName
            if ($hit) { return $hit }
        }
    }
    return $null
}

Add-Type -TypeDefinition $csharp -ReferencedAssemblies @(
    "System.Drawing.dll",
    "System.Windows.Forms.dll",
    "System.Web.Extensions.dll",
    (Get-GacAssembly "WindowsBase"),
    (Get-GacAssembly "UIAutomationClient"),
    (Get-GacAssembly "UIAutomationTypes")
)

# ------------------------------------------------------------------ OCR
# Windows built-in OCR (WinRT Windows.Media.Ocr) - no external packages.
function Invoke-WinOcr {
    param([string]$imagePath, [string]$lang)

    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    $null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
    $null = [Windows.Storage.Streams.IRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime]
    $null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics, ContentType = WindowsRuntime]
    $null = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics, ContentType = WindowsRuntime]
    $null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
    $null = [Windows.Media.Ocr.OcrResult, Windows.Foundation, ContentType = WindowsRuntime]
    $null = [Windows.Globalization.Language, Windows.Globalization, ContentType = WindowsRuntime]

    $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
        $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
    })[0]
    function Await($WinRtTask, $ResultType) {
        $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
        $netTask = $asTask.Invoke($null, @($WinRtTask))
        $netTask.Wait(-1) | Out-Null
        $netTask.Result
    }

    $file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($imagePath)) ([Windows.Storage.StorageFile])
    $stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
    $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])

    $engine = $null
    if ($lang) {
        try { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage((New-Object Windows.Globalization.Language $lang)) } catch { $engine = $null }
    }
    if (-not $engine) { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() }
    if (-not $engine) { throw "No OCR language available (install a language pack in Windows settings)" }

    $result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
    $lines = @()
    foreach ($line in $result.Lines) {
        $words = @()
        foreach ($w in $line.Words) {
            $r = $w.BoundingRect
            $words += ,@{ text = $w.Text; x = [int]$r.X; y = [int]$r.Y; w = [int]$r.Width; h = [int]$r.Height }
        }
        $lines += ,@{ text = $line.Text; words = $words }
    }
    return @{ ok = $true; language = $engine.RecognizerLanguage.LanguageTag; path = $imagePath; lines = $lines }
}

function Invoke-ScreenOcr($a) {
    $path = $null
    $fromFile = $false
    if ($a -and $a.path) { $path = $a.path; $fromFile = $true }
    $temp = $false
    $originX = 0; $originY = 0
    if (-not $path) {
        $path = Join-Path $env:TEMP ("cu-ocr-" + [guid]::NewGuid().ToString("N") + ".png")
        $shotArgs = @{ path = $path }
        if ($a) {
            if ($a.x -ne $null) { $shotArgs.x = [int]$a.x; $originX = [int]$a.x }
            if ($a.y -ne $null) { $shotArgs.y = [int]$a.y; $originY = [int]$a.y }
            if ($a.width -ne $null) { $shotArgs.width = [int]$a.width }
            if ($a.height -ne $null) { $shotArgs.height = [int]$a.height }
        }
        $shotReq = @{ action = "screenshot"; args = $shotArgs } | ConvertTo-Json -Compress -Depth 6
        $shot = [ComputerUseNative]::Process($shotReq) | ConvertFrom-Json
        if (-not $shot.ok) { throw "screenshot failed: $($shot.error)" }
        $temp = $true
    }
    try {
        $lang = $null
        if ($a) { $lang = $a.lang }
        $res = Invoke-WinOcr -imagePath $path -lang $lang
        # The OCR engine reports word boxes relative to the IMAGE it was handed,
        # so a region capture used to return coordinates that match nothing on
        # screen - unusable for clicking, and wrong inside get_screen_elements,
        # which compares them against screen-space element rects. Shift them
        # back to virtual-screen pixels and say which space the caller got.
        if ($originX -ne 0 -or $originY -ne 0) {
            foreach ($line in $res.lines) {
                foreach ($w in $line.words) {
                    $w.x = [int]$w.x + $originX
                    $w.y = [int]$w.y + $originY
                }
            }
        }
        $res['coordinate_space'] = if ($fromFile) { 'image-pixels' } else { 'physical-pixels' }
        return $res
    }
    finally {
        if ($temp) { Remove-Item $path -ErrorAction SilentlyContinue }
    }
}

# ---------------------------------------------------- UI + OCR fusion
function Get-LineRect($line) {
    if (-not $line.words -or $line.words.Count -eq 0) { return $null }
    $minX = [int]::MaxValue; $minY = [int]::MaxValue; $maxX = 0; $maxY = 0
    foreach ($w in $line.words) {
        $x = [int]$w.x; $y = [int]$w.y; $x2 = $x + [int]$w.w; $y2 = $y + [int]$w.h
        if ($x -lt $minX) { $minX = $x }; if ($y -lt $minY) { $minY = $y }
        if ($x2 -gt $maxX) { $maxX = $x2 }; if ($y2 -gt $maxY) { $maxY = $y2 }
    }
    return @($minX, $minY, $maxX, $maxY)
}

function Test-PointInRect([double]$px, [double]$py, $rect) {
    return ($px -ge $rect[0]) -and ($px -le $rect[2]) -and ($py -ge $rect[1]) -and ($py -le $rect[3])
}

function Get-OverlapArea($a, $b) {
    $w = [Math]::Max(0.0, [Math]::Min([double]$a[2], [double]$b[2]) - [Math]::Max([double]$a[0], [double]$b[0]))
    $h = [Math]::Max(0.0, [Math]::Min([double]$a[3], [double]$b[3]) - [Math]::Max([double]$a[1], [double]$b[1]))
    return $w * $h
}

function Invoke-ScreenElements($a) {
    # 1. UI tree (with automation ids)
    $treeArgs = @{ max_depth = 6; max_elements = 250; include_ids = $true }
    if ($a -and $a.hwnd) { $treeArgs.hwnd = [int]$a.hwnd }
    $treeReq = @{ action = 'get_ui_tree'; args = $treeArgs } | ConvertTo-Json -Compress -Depth 6
    $tree = [ComputerUseNative]::Process($treeReq) | ConvertFrom-Json
    if (-not $tree.ok) { throw "get_ui_tree failed: $($tree.error)" }

    # 2. OCR over the window region (root element rect)
    $ocrArgs = @{}
    if ($tree.data.elements.Count -gt 0) {
        $er = $tree.data.elements[0].rect
        if ($er -and $er.Count -ge 4 -and ([int]$er[2] - [int]$er[0]) -gt 0) {
            $ocrArgs.x = [int]$er[0]; $ocrArgs.y = [int]$er[1]
            $ocrArgs.width = [int]$er[2] - [int]$er[0]; $ocrArgs.height = [int]$er[3] - [int]$er[1]
        }
    }
    # Let the caller pin the OCR language: the default engine follows the user
    # profile, which on an English-first profile mangles Chinese UI text badly
    # enough that the fused names become useless.
    if ($a -and $a.lang) { $ocrArgs.lang = [string]$a.lang }
    $ocr = Invoke-ScreenOcr $ocrArgs
    if (-not $ocr.ok) { $ocr = @{ ok = $false; lines = @() } }

    # 3. merge: fill empty UIA names from overlapping OCR lines
    $elements = @()
    foreach ($e in $tree.data.elements) {
        $er = @([double]$e.rect[0], [double]$e.rect[1], [double]$e.rect[2], [double]$e.rect[3])
        $best = $null; $bestOverlap = 0
        foreach ($line in $ocr.lines) {
            $lr = Get-LineRect $line
            if (-not $lr) { continue }
            $ov = Get-OverlapArea $er $lr
            if ($ov -gt $bestOverlap) { $bestOverlap = $ov; $best = $line }
        }
        $name = [string]$e.name
        if ($name.Length -eq 0 -and $best) {
            $area = [Math]::Max(1, ([int]$er[2] - [int]$er[0]) * ([int]$er[3] - [int]$er[1]))
            if (($bestOverlap / $area) -gt 0.3) { $name = [string]$best.text }
        }
        $row = @{
            id = $e.id; parent = $e.parent; path = $e.path
            name = $name; type = $e.type; rect = $e.rect
            enabled = $e.enabled; clickable = $e.clickable
            automation_id = $e.automation_id; class = $e.class
        }
        # Carry the value/state fields through, so fused perception can verify an
        # action just like get_ui_tree can.
        foreach ($k in @('value', 'value_truncated', 'editable', 'password', 'toggle_state', 'expanded', 'selected')) {
            if ($e.PSObject.Properties.Name -contains $k) { $row[$k] = $e.$k }
        }
        $elements += ,$row
    }

    # 4. OCR lines not covered by any element (e.g. custom-painted text)
    $ocrOnly = @()
    foreach ($line in $ocr.lines) {
        $lr = Get-LineRect $line
        if (-not $lr) { continue }
        $cx = ($lr[0] + $lr[2]) / 2; $cy = ($lr[1] + $lr[3]) / 2
        $covered = $false
        foreach ($e in $elements) {
            $er = @([double]$e.rect[0], [double]$e.rect[1], [double]$e.rect[2], [double]$e.rect[3])
            if (Test-PointInRect $cx $cy $er) { $covered = $true; break }
        }
        if (-not $covered) { $ocrOnly += ,@{ text = [string]$line.text; rect = $lr } }
    }

    return @{
        ok = $true
        window = @{ hwnd = $tree.data.root_hwnd; hash = $tree.data.hash; title = $tree.data.elements[0].name }
        elements = $elements
        ocr_only = $ocrOnly
        # Which OCR engine actually ran, so a caller that sees mangled text can
        # retry with an explicit lang instead of guessing.
        ocr_language = $ocr.language
        # Both arrays are in the same space as get_ui_tree rects, so an ocr_only
        # line can be clicked by its rect centre without any conversion.
        coordinate_space = 'physical-pixels'
    }
}

# ------------------------------------------------------------- line daemon
while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    $line = $line.Trim()
    if ($line.Length -eq 0) { continue }
    try {
        $req = $line | ConvertFrom-Json
        if ($req.action -eq 'ocr_screen') {
            $ocrResult = Invoke-ScreenOcr $req.args
            $out = @{ ok = $true; action = 'ocr_screen'; data = $ocrResult } | ConvertTo-Json -Compress -Depth 8
        } elseif ($req.action -eq 'get_screen_elements') {
            $fusionResult = Invoke-ScreenElements $req.args
            $out = @{ ok = $true; action = 'get_screen_elements'; data = $fusionResult } | ConvertTo-Json -Compress -Depth 10
        } else {
            $out = [ComputerUseNative]::Process($line)
        }
    } catch {
        $out = '{"ok":false,"error":"' + $_.Exception.Message.Replace('"', "'") + '"}'
    }
    [Console]::Out.WriteLine($out)
    [Console]::Out.Flush()
}
