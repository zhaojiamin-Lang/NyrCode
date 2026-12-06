"""枚举当前可见的顶层窗口，用于验证系统文件选择对话框是否真的弹出。
用法：python list_windows.py
"""
import ctypes
from ctypes import wintypes

user32 = ctypes.windll.user32

EnumWindowsProc = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

rows = []


def callback(hwnd, lparam):
    if not user32.IsWindowVisible(hwnd):
        return True
    length = user32.GetWindowTextLengthW(hwnd)
    if length == 0:
        return True
    buf = ctypes.create_unicode_buffer(length + 1)
    user32.GetWindowTextW(hwnd, buf, length + 1)
    title = buf.value
    cls = ctypes.create_unicode_buffer(256)
    user32.GetClassNameW(hwnd, cls, 256)
    pid = wintypes.DWORD()
    user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
    rows.append((title, cls.value, pid.value))
    return True


user32.EnumWindows(EnumWindowsProc(callback), 0)

KEY = ("选择", "打开", "folder", "Folder", "NyrCode", "浏览", "目录")
print("=== 与文件选择/项目相关的可见窗口 ===")
for title, cls, pid in rows:
    if any(k in title for k in KEY) or "Electron" in cls:
        print(f"  [{pid}] class={cls:<28} title={title}")

print()
print("=== 全部可见窗口（前 25）===")
for title, cls, pid in rows[:25]:
    print(f"  [{pid}] class={cls:<28} title={title[:60]}")
