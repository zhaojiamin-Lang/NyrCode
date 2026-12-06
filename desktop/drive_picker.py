"""自动化操作 Windows 原生「选择文件夹」对话框：
在「文件夹」输入框填入目标路径，回车确定。

用于端到端验证「调起系统文件管理器 → 选中目录 → 添加到项目清单」整条链路。

用法：python drive_picker.py <目标目录>
"""
import ctypes
import sys
import time
from ctypes import wintypes

user32 = ctypes.windll.user32

WM_SETTEXT = 0x000C
WM_KEYDOWN = 0x0100
WM_KEYUP = 0x0101
VK_RETURN = 0x0D

EnumWindowsProc = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
EnumChildProc = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)


def find_dialog():
    hit = []

    def cb(hwnd, lparam):
        if user32.IsWindowVisible(hwnd):
            n = user32.GetWindowTextLengthW(hwnd)
            if n:
                b = ctypes.create_unicode_buffer(n + 1)
                user32.GetWindowTextW(hwnd, b, n + 1)
                title = b.value
                if ("选择" in title and ("目录" in title or "文件夹" in title)) or "选择目录" in title:
                    hit.append((hwnd, title))
        return True

    user32.EnumWindows(EnumWindowsProc(cb), 0)
    return hit[0] if hit else None


def list_children(hwnd):
    out = []

    def cb(h, lparam):
        out.append(h)
        return True

    user32.EnumChildWindows(hwnd, EnumChildProc(cb), 0)
    return out


def get_text(hwnd):
    n = user32.GetWindowTextLengthW(hwnd)
    if not n:
        return ""
    b = ctypes.create_unicode_buffer(n + 1)
    user32.GetWindowTextW(hwnd, b, n + 1)
    return b.value


def get_class(hwnd):
    b = ctypes.create_unicode_buffer(256)
    user32.GetClassNameW(hwnd, b, 256)
    return b.value


target = sys.argv[1] if len(sys.argv) > 1 else r"D:\program\java\short_link-master"

dlg = find_dialog()
if not dlg:
    print("NOT_FOUND: 对话框没弹出")
    sys.exit(2)

hwnd, title = dlg
print("dialog:", title)

# 找 Edit 类控件（文件名/文件夹输入框）
edit = None
for h in list_children(hwnd):
    if get_class(h) == "Edit":
        edit = h
        break

if not edit:
    print("NO_EDIT: 找不到输入框")
    # 打印所有子控件便于排查
    for h in list_children(hwnd):
        print("   ", get_class(h), repr(get_text(h))[:50])
    sys.exit(3)

user32.SetForegroundWindow(hwnd)
time.sleep(0.3)
user32.SendMessageW(edit, WM_SETTEXT, 0, target)
time.sleep(0.3)
user32.SendMessageW(edit, WM_KEYDOWN, VK_RETURN, 0)
user32.SendMessageW(edit, WM_KEYUP, VK_RETURN, 0)
print("typed:", target)
time.sleep(1.2)

# 回车后焦点通常落在「选择文件夹」按钮上，直接回车确认
user32.SetForegroundWindow(hwnd)
time.sleep(0.2)
user32.keybd_event(VK_RETURN, 0, 0, 0)
user32.keybd_event(VK_RETURN, 0, 2, 0)
print("confirmed")
time.sleep(1.0)
