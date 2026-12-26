"""
Builds emoji/remmin-emoji.woff2 from the drawings in emoji/svg/.

  pip install fonttools brotli picosvg
  python scripts/build-emoji-font.py

Change an icon:  edit its .svg and run this again.
New icon:        add <unicode>-<name>.svg (24 x 24), run this, and add the code
                 that is printed at the end to `unicode-range` in style.css.

Colours in the .svg files:
  #8b7ff5 purple (lines), #c9c2ff light (details), #3a3178 dark purple (filling)
  currentColor = takes over the text colour of the button it is in
"""
import re
from pathlib import Path

import pathops
from fontTools.colorLib.builder import buildCOLR, buildCPAL
from fontTools.fontBuilder import FontBuilder
from fontTools.misc.transform import Transform
from fontTools.pens.cu2quPen import Cu2QuPen
from fontTools.pens.transformPen import TransformPen
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.svgLib.path import parse_path
from picosvg.svg import SVG

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / 'emoji' / 'svg'
OUT = ROOT / 'emoji' / 'remmin-emoji.woff2'

PALETTE = ['#8b7ff5', '#c9c2ff', '#3a3178']     # SVG colours: lines, light details, filling
# CPAL palette indices referenced by base-palette in style.css. Keeping the theme colours in
# the font avoids runtime override-colors allocations in Chromium's DirectWrite font cache.
THEME_PALETTES = [
    ('normal', PALETTE),
    ('--emoji-on-primary', ['#ffffff', '#ffffff', '#4a3fa8']),
    ('--emoji-red', ['#ef6c70', '#fcc0c2', '#5b2527']),
    ('--emoji-on-red', ['#ffffff', '#ffffff', '#993336']),
    ('--emoji-orange', ['#efa06c', '#fcd8c0', '#5b3a25']),
    ('--emoji-on-orange', ['#241002', '#241002', '#edad82']),
    ('--emoji-yellow', ['#efd06c', '#fceec0', '#5b4e25']),
    ('--emoji-on-yellow', ['#231a02', '#231a02', '#edd482']),
    ('--emoji-green', ['#6cefa3', '#c0fcd9', '#255b3b']),
    ('--emoji-on-green', ['#04200f', '#04200f', '#82edaf']),
    ('--emoji-cyan', ['#6cddef', '#c0f4fc', '#25535b']),
    ('--emoji-on-cyan', ['#02212a', '#02212a', '#82dfed']),
    ('--emoji-blue', ['#6c9eef', '#c0d7fc', '#253a5b']),
    ('--emoji-on-blue', ['#ffffff', '#ffffff', '#335a99']),
    ('--emoji-magenta', ['#ef6cdb', '#fcc0f3', '#5b2552']),
    ('--emoji-on-magenta', ['#ffffff', '#ffffff', '#99338a']),
    ('--emoji-grey', ['#a8acb3', '#dbdde0', '#3e3f42']),
    ('--emoji-on-grey', ['#ffffff', '#ffffff', '#62656a']),
    ('--emoji-danger', ['#f87171', '#fecaca', '#5b2330']),
]
UPEM = 1000
MIDDLE = 360                                    # middle of the capitals of Inter
EMOJI_SIZE, CONTROL_SIZE = 1220, 1060           # size of the 24 x 24 square, in 1/1000 of the font size
MARGIN = 20


def rgba(h):
    return tuple(int(h[i:i + 2], 16) / 255 for i in (1, 3, 5)) + (1.0,)


def outline(paths, size):
    s = size / 24
    t = Transform(s, 0, 0, -s, MARGIN, MIDDLE + size / 2)
    pen = TTGlyphPen(None)
    # one shape without overlaps (else pieces drawn in opposite directions make holes)
    joined = pathops.Path()
    for d in paths:
        shape = pathops.Path()
        parse_path(d, shape.getPen())
        joined = pathops.op(joined, shape, pathops.PathOp.UNION)
    joined.draw(TransformPen(Cu2QuPen(pen, 0.6), t))
    return pen.glyph()


def layers_of(file):
    """[(colour, [path, …])], bottom first; lines are already turned into shapes"""
    text = file.read_text(encoding='utf-8').replace('currentColor', '#000001')
    pico = SVG.fromstring(text).topicosvg()
    out = []
    for shape in pico.shapes():
        colour = shape.fill.lower()
        if out and out[-1][0] == colour:
            out[-1][1].append(shape.as_path().d)
        else:
            out.append((colour, [shape.as_path().d]))
    return out


glyphs, widths, cmap, colr = {'.notdef': TTGlyphPen(None).glyph()}, {'.notdef': 1000}, {}, {}
for file in sorted(SRC.glob('*.svg')):
    code = int(re.match(r'[0-9a-f]+', file.stem).group(), 16)
    name = f'u{code:04X}'
    layers = layers_of(file)
    control = all(c == '#000001' for c, _ in layers)
    size = CONTROL_SIZE if control else EMOJI_SIZE
    cmap[code] = name
    widths[name] = size + 2 * MARGIN
    # without colour support: only the lines
    glyphs[name] = outline([d for c, ds in layers if c != PALETTE[2] for d in ds], size)
    if control:
        continue
    colr[name] = []
    for i, (colour, ds) in enumerate(layers):
        if colour not in PALETTE:
            raise SystemExit(f'{file.name}: colour {colour} is not in the palette {PALETTE}')
        part = f'{name}.{i}'
        glyphs[part], widths[part] = outline(ds, size), widths[name]
        colr[name].append((part, PALETTE.index(colour)))

fb = FontBuilder(UPEM, isTTF=True)
fb.setupGlyphOrder(list(glyphs))
# FE0F ("show as emoji") behind a character gives the same drawing
fb.setupCharacterMap(cmap, uvs=[(code, 0xFE0F, None) for code in cmap])
fb.setupGlyf(glyphs)
table = fb.font['glyf']
fb.setupHorizontalMetrics({n: (w, getattr(table[n], 'xMin', 0) or 0) for n, w in widths.items()})
fb.setupHorizontalHeader(ascent=969, descent=-242)
fb.setupOS2(sTypoAscender=969, sTypoDescender=-242, sTypoLineGap=0, usWinAscent=969, usWinDescent=242)
fb.setupNameTable({'familyName': 'Remmin Emoji', 'styleName': 'Regular'})
fb.setupPost()
fb.font['COLR'] = buildCOLR(colr, version=0)
fb.font['CPAL'] = buildCPAL([[rgba(c) for c in colors] for _, colors in THEME_PALETTES])
fb.font.flavor = 'woff2'
fb.save(OUT)

print(f'{len(cmap)} icons, {len(THEME_PALETTES)} palettes, {OUT.stat().st_size / 1024:.1f} KB')
print('unicode-range: ' + ', '.join(f'U+{c:X}' for c in sorted(cmap)) + ', U+FE0F;')
