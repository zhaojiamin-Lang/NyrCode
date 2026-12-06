# -*- coding: utf-8 -*-
"""
生成 NyrCode 桌面客户端的应用图标。

规格：圆角正方形、纯黑底、居中白色大写字母 N。

产出：
  assets/icon-1024.png   主图标（透明圆角外的黑底会带 alpha）
  assets/icon-256.png
  assets/icon-128.png
  assets/icon-64.png
  assets/icon.ico        Windows 多尺寸图标（16/24/32/48/64/128/256）

字体优先用 Arial Bold / Segoe UI Bold，取第一个存在的。
"""

import os
from PIL import Image, ImageDraw, ImageFont

HERE = os.path.dirname(os.path.abspath(__file__))
ASSETS = os.path.join(os.path.dirname(HERE), "assets")

BG = (0, 0, 0, 255)
FG = (255, 255, 255, 255)

FONT_CANDIDATES = [
    r"C:\Windows\Fonts\arialbd.ttf",
    r"C:\Windows\Fonts\segoeuib.ttf",
    r"C:\Windows\Fonts\calibrib.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
]


def find_font():
    for p in FONT_CANDIDATES:
        if os.path.exists(p):
            return p
    raise SystemExit("找不到可用的粗体字体")


def render(size: int) -> Image.Image:
    """按目标尺寸渲染图标：圆角正方形黑底 + 居中白色 N。"""
    ss = 4  # 超采样倍数，保证圆角和字形边缘平滑
    s = size * ss

    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)

    # 圆角半径取边长的 22%，接近现代桌面图标的观感
    radius = int(s * 0.22)
    d.rounded_rectangle([0, 0, s - 1, s - 1], radius=radius, fill=BG)

    # 字母 N：字号让字形高度约占整体 62%
    font_size = int(s * 0.82)
    font = ImageFont.truetype(find_font(), font_size)

    # 用 bbox 精确定位字形，忽略 ascender/descender 留白
    bbox = d.textbbox((0, 0), "N", font=font)
    tw = bbox[2] - bbox[0]
    th = bbox[3] - bbox[1]
    x = (s - tw) / 2 - bbox[0]
    y = (s - th) / 2 - bbox[1]
    d.text((x, y), "N", font=font, fill=FG)

    return img.resize((size, size), Image.LANCZOS)


def main():
    os.makedirs(ASSETS, exist_ok=True)

    master = render(1024)
    master.save(os.path.join(ASSETS, "icon-1024.png"))

    for size in (256, 128, 64, 32):
        render(size).save(os.path.join(ASSETS, "icon-%d.png" % size))

    # Windows .ico：多尺寸合集
    ico_sizes = [(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)]
    master.save(
        os.path.join(ASSETS, "icon.ico"),
        format="ICO",
        sizes=ico_sizes,
    )

    print("图标已生成于:", ASSETS)


if __name__ == "__main__":
    main()
