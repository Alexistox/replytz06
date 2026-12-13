import json
import sys
from PIL import Image, ImageDraw, ImageFont

spec = json.load(open(sys.argv[1]))
outdir = sys.argv[2]
REG = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"
BOLD = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"


def font(size, bold=False):
    return ImageFont.truetype(BOLD if bold else REG, size)


for card in spec["cards"]:
    if card["kind"] == "qr":
        qr = Image.open(card["qrPng"]).convert("RGB").resize((420, 420))
        img = Image.new("RGB", (600, 760), "white")
        d = ImageDraw.Draw(img)
        d.text((300, 40), card["bankTitle"], fill=(0, 80, 160), font=font(34, True), anchor="mm")
        img.paste(qr, (90, 90))
        d.text((300, 560), card["name"], fill="black", font=font(30, True), anchor="mm")
        if card.get("showAccount"):
            d.text((300, 610), card["account"], fill="black", font=font(28), anchor="mm")
        d.text((300, 700), "Quét mã để chuyển khoản", fill=(90, 90, 90), font=font(22), anchor="mm")
    else:
        img = Image.new("RGB", (600, 900), (245, 248, 252))
        d = ImageDraw.Draw(img)
        d.text((300, 60), card["bankTitle"], fill=(0, 100, 60), font=font(32, True), anchor="mm")
        d.text((300, 140), "Chuyển khoản thành công", fill=(0, 140, 60), font=font(30, True), anchor="mm")
        d.text((300, 220), card["amountText"], fill="black", font=font(46, True), anchor="mm")
        rows = [
            ("Thời gian", "12/12/2026 21:41"),
            ("Người chuyển", card["sender"]),
            ("Người nhận", card["name"]),
            ("Số tài khoản", card["account"]),
            ("Ngân hàng", card["bank"]),
            *([("Hình thức", card["channel"])] if card.get("channel") else []),
            ("Nội dung", card.get("memo", "chuyen tien")),
            ("Mã giao dịch", "FT26346" + str(card["id"]).zfill(6)),
        ]
        y = 330
        for k, v in rows:
            d.text((40, y), k, fill=(110, 110, 110), font=font(24))
            d.text((560, y), v, fill="black", font=font(26, True), anchor="ra")
            y += 70
    img.save(f"{outdir}/{card['file']}")
