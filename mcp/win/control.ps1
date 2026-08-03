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

$csharp = @"
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

public static class ComputerUseNative
{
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
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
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
    static void MouseEvent(uint flags, int dx, int dy, uint data)
    {
        INPUT i = new INPUT();
        i.type = INPUT_MOUSE;
        i.U.mi.dx = dx; i.U.mi.dy = dy; i.U.mi.mouseData = data;
        i.U.mi.dwFlags = flags; i.U.mi.time = 0; i.U.mi.dwExtraInfo = IntPtr.Zero;
        SendInput(1, new INPUT[] { i }, Marshal.SizeOf(typeof(INPUT)));
    }

    static void KeyEvent(ushort vk, bool up, bool unicode = false)
    {
        INPUT i = new INPUT();
        i.type = INPUT_KEYBOARD;
        i.U.ki.wVk = unicode ? (ushort)0 : vk;
        i.U.ki.wScan = unicode ? vk : (ushort)0;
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
        {"up",0x26},{"down",0x28},{"left",0x25},{"right",0x27},{"home",0x24},{"end",0x23},{"pageup",0x21},{"pgup",0x21},{"pagedown",0x22},{"pgdn",0x22},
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

    static Dictionary<string, object> MouseMove(IDictionary<string, object> args)
    {
        POINT p; GetCursorPos(out p);
        int x = GetInt(args, "x", int.MinValue);
        int y = GetInt(args, "y", int.MinValue);
        int dx = GetInt(args, "dx", 0);
        int dy = GetInt(args, "dy", 0);
        int nx = (x == int.MinValue) ? p.X + dx : x;
        int ny = (y == int.MinValue) ? p.Y + dy : y;
        SetCursorPos(nx, ny);
        Sleep(GetInt(args, "duration_ms", 0));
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
        int dx = GetInt(args, "dx", 0);
        int dy = GetInt(args, "dy", 0);
        int amount = GetInt(args, "amount", int.MinValue);
        if (amount != int.MinValue) dy = amount / 120;
        int times = Math.Max(1, GetInt(args, "times", 1));
        for (int i = 0; i < times; i++)
        {
            if (dy != 0) MouseEvent(MOUSEEVENTF_WHEEL, 0, 0, (uint)(dy * 120));
            if (dx != 0) MouseEvent(MOUSEEVENTF_HWHEEL, 0, 0, (uint)(dx * 120));
            Sleep(GetInt(args, "interval_ms", 30));
        }
        return new Dictionary<string, object>{{"ok", true},{"dx", dx},{"dy", dy},{"times", times}};
    }

    static Dictionary<string, object> MouseDrag(IDictionary<string, object> args)
    {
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
        string text = GetStr(args, "text", "");
        int interval = GetInt(args, "interval_ms", 5);
        foreach (char c in text)
        {
            KeyEvent((ushort)c, false, true);
            KeyEvent((ushort)c, true, true);
            if (interval > 0) Sleep(interval);
        }
        return new Dictionary<string, object>{{"ok", true},{"chars", text.Length}};
    }

    static Dictionary<string, object> KeyPress(IDictionary<string, object> args)
    {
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
        string text = GetStr(args, "text", "");
        Clipboard.SetText(text ?? "");
        return new Dictionary<string, object>{{"ok", true},{"chars", (text ?? "").Length}};
    }

    static Dictionary<string, object> WindowList()
    {
        var windows = new List<object>();
        EnumWindows(delegate (IntPtr h, IntPtr l)
        {
            if (!IsWindowVisible(h)) return true;
            string title = GetWindowTitle(h);
            if (string.IsNullOrEmpty(title)) return true;
            RECT r;
            GetWindowRect(h, out r);
            if (r.Right - r.Left <= 0 || r.Bottom - r.Top <= 0) return true;
            uint pid;
            GetWindowThreadProcessId(h, out pid);
            windows.Add(new Dictionary<string, object>{
                {"hwnd", h.ToInt64()}, {"title", title}, {"pid", pid},
                {"rect", new Dictionary<string, object>{{"x",r.Left},{"y",r.Top},{"width",r.Right-r.Left},{"height",r.Bottom-r.Top}}}
            });
            return windows.Count < 100;
        }, IntPtr.Zero);
        return new Dictionary<string, object>{{"windows", windows}};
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
        ShowWindow(target, SW_RESTORE);
        SetForegroundWindow(target);
        Sleep(GetInt(args, "delay_ms", 120));
        return new Dictionary<string, object>{{"ok", true},{"hwnd", target.ToInt64()},{"title", GetWindowTitle(target)}};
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
                case "window_list": result = WindowList(); break;
                case "window_activate": result = WindowActivate(pargs); break;
                default: throw new Exception("Unknown action: " + action);
            }
            var full = new Dictionary<string, object>{{"ok", true},{"action", action},{"data", result}};
            return ser.Serialize(full);
        }
        catch (Exception ex)
        {
            var full = new Dictionary<string, object>{{"ok", false},{"action", action},{"error", ex.Message}};
            return ser.Serialize(full);
        }
    }
}
"@

Add-Type -TypeDefinition $csharp -ReferencedAssemblies @("System.Drawing.dll", "System.Windows.Forms.dll", "System.Web.Extensions.dll")

# ------------------------------------------------------------- line daemon
while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    $line = $line.Trim()
    if ($line.Length -eq 0) { continue }
    try {
        $out = [ComputerUseNative]::Process($line)
    } catch {
        $out = '{"ok":false,"error":"' + $_.Exception.Message.Replace('"','''') + '"}'
    }
    [Console]::Out.WriteLine($out)
    [Console]::Out.Flush()
}
