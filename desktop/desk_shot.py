"""截取整个桌面，用于验证系统文件管理器是否真的弹出。
用法：python desk_shot.py <输出路径>
"""
import sys
from PIL import ImageGrab

out = sys.argv[1] if len(sys.argv) > 1 else "desk.png"
img = ImageGrab.grab(all_screens=True)
img.save(out)
print("saved:", out, img.size)
