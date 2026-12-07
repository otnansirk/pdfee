"""Create the sample images the tests use: python3 tests/fixtures.py <dir>"""
import math, random, sys
from PIL import Image, ImageDraw, ImageFilter

d = sys.argv[1]
random.seed(1)
# small photo-like pictures (redact/rotate tests)
im = Image.new("RGB", (400, 200))
px = im.load()
for y in range(200):
    for x in range(400):
        px[x, y] = (int(128 + 100 * math.sin(x / 30)), int(128 + 90 * math.cos(y / 25)), (x + y) % 256)
im.save(f"{d}/photo.jpg", quality=90)
im.save(f"{d}/photo.png")
# big photo (compress test)
W, H = 3000, 2000
big = Image.linear_gradient("L").resize((W, H)).convert("RGB")
dr = ImageDraw.Draw(big)
for _ in range(300):
    x, y, r = random.randrange(W), random.randrange(H), random.randrange(10, 160)
    dr.ellipse((x, y, x + r, y + r), fill=(random.randrange(256), random.randrange(256), random.randrange(256)))
big = Image.blend(big.filter(ImageFilter.GaussianBlur(3)), Image.effect_noise((W, H), 25).convert("RGB"), 0.12)
big.save(f"{d}/big-photo.jpg", quality=95)
big.resize((1500, 1000)).save(f"{d}/big-photo.png")
la = Image.new("RGB", (2000, 2000), "white")
dr = ImageDraw.Draw(la)
for i in range(0, 2000, 40):
    dr.line((0, i, 2000, 2000 - i), fill=(20, 60, 160), width=6)
dr.rectangle((300, 300, 1700, 1700), outline=(200, 30, 30), width=20)
la.save(f"{d}/lineart.png")
# upright picture + phone-style EXIF rotated copies (images-to-PDF test)
up = Image.new("RGB", (600, 900), "white")
dr = ImageDraw.Draw(up)
dr.rectangle((0, 0, 600, 120), fill=(220, 30, 30))
dr.polygon([(300, 200), (450, 450), (150, 450)], fill=(20, 60, 200))
dr.rectangle((260, 450, 340, 800), fill=(20, 60, 200))
up.save(f"{d}/up.png")
for o, rot in [(6, 90), (8, -90), (3, 180)]:
    ex = Image.Exif()
    ex[0x0112] = o
    up.rotate(rot, expand=True).save(f"{d}/exif{o}.jpg", exif=ex.tobytes(), quality=90)
lan = Image.new("RGB", (1200, 500), (240, 240, 200))
ImageDraw.Draw(lan).rectangle((0, 0, 1200, 80), fill=(220, 30, 30))
lan.save(f"{d}/land.jpg")
print("fixtures ok")
