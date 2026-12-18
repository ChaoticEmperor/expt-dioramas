# Headless Blender (Cycles) render of the Red Rock River diorama.
# Geometry: the calibrated layout exported from the three.js scene (blender/mesh/*.json).
# Every material is procedural shader nodes: no image textures.
#   Blender -b --factory-startup -P blender/build.py -- <out.png> <samples> <scale%> [blend_out]
import bpy, json, base64, os, sys, math
import numpy as np
from mathutils import Vector

HERE = os.path.dirname(os.path.abspath(__file__))
argv = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []
OUT = argv[0] if len(argv) > 0 else os.path.join(HERE, 'render.png')
SAMPLES = int(argv[1]) if len(argv) > 1 else 128
DISP = 0.16
SCALE = int(argv[2]) if len(argv) > 2 else 100
BLEND_OUT = argv[3] if len(argv) > 3 else None

def srgb(r, g, b, a=1.0):
    f = lambda c: c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4
    return (f(r), f(g), f(b), a)

# ---------------------------------------------------------------- scene reset
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene

# ---------------------------------------------------------------- mesh import
def load(fname):
    d = json.load(open(os.path.join(HERE, 'mesh', fname)))
    b = base64.b64decode(d['b64']); n = d['verts']; t = d['tris']
    es = sum(s for _, s in d['extra'])
    off = 0
    pos = np.frombuffer(b, np.float32, n * 3, off).reshape(n, 3); off += n * 12
    col = np.frombuffer(b, np.float32, n * 3, off).reshape(n, 3); off += n * 12
    ext = np.frombuffer(b, np.float32, n * es, off).reshape(n, es) if es else None; off += n * es * 4
    ind = np.frombuffer(b, np.uint32, t * 3, off)
    co = np.empty_like(pos); co[:, 0] = pos[:, 0]; co[:, 1] = -pos[:, 2]; co[:, 2] = pos[:, 1]   # three (y up) -> blender (z up)
    me = bpy.data.meshes.new(d['name'])
    me.vertices.add(n); me.vertices.foreach_set('co', co.ravel())
    me.loops.add(t * 3); me.loops.foreach_set('vertex_index', ind.astype(np.int32))
    me.polygons.add(t); me.polygons.foreach_set('loop_start', np.arange(0, t * 3, 3, dtype=np.int32))
    me.update(calc_edges=True)
    ca = me.color_attributes.new('Col', 'FLOAT_COLOR', 'POINT')
    rgba = np.ones((n, 4), np.float32); rgba[:, :3] = col
    ca.data.foreach_set('color', rgba.ravel())
    if es:
        k = 0
        for nm, sz in d['extra']:
            for c in range(sz):
                a = me.attributes.new(nm if sz == 1 else f'{nm}{c}', 'FLOAT', 'POINT')
                a.data.foreach_set('value', np.ascontiguousarray(ext[:, k])); k += 1
    me.shade_smooth()
    ob = bpy.data.objects.new(d['name'], me)
    scene.collection.objects.link(ob)
    return ob

# ---------------------------------------------------------------- node helpers
class M:
    def __init__(self, name):
        self.mat = bpy.data.materials.new(name); self.mat.use_nodes = True
        self.nt = self.mat.node_tree; self.nt.nodes.clear()
        self.out = self.n('ShaderNodeOutputMaterial')
    def n(self, typ, **props):
        node = self.nt.nodes.new(typ)
        for k, v in props.items():
            setattr(node, k, v)
        return node
    def link(self, a, b):
        self.nt.links.new(a, b)
    def set(self, node, **inputs):
        for k, v in inputs.items():
            k = k.replace('_', ' ')
            if isinstance(v, bpy.types.NodeSocket): self.link(v, node.inputs[k])
            else: node.inputs[k].default_value = v
        return node
    def attr(self, name, kind='GEOMETRY'):
        return self.n('ShaderNodeAttribute', attribute_name=name, attribute_type=kind)
    def math(self, op, a, b=None, clamp=False):
        m = self.n('ShaderNodeMath', operation=op, use_clamp=clamp)
        for i, v in enumerate((a, b)):
            if v is None: continue
            if isinstance(v, bpy.types.NodeSocket): self.link(v, m.inputs[i])
            else: m.inputs[i].default_value = v
        return m.outputs[0]
    def mix(self, fac, a, b, blend='MIX'):
        m = self.n('ShaderNodeMix', data_type='RGBA', blend_type=blend)
        for sock, v in ((m.inputs[0], fac), (m.inputs[6], a), (m.inputs[7], b)):
            if isinstance(v, bpy.types.NodeSocket): self.link(v, sock)
            else: sock.default_value = v
        return m.outputs[2]
    def ramp(self, fac, stops):
        r = self.n('ShaderNodeValToRGB')
        el = r.color_ramp.elements
        while len(el) < len(stops): el.new(0.5)
        for e, (p, c) in zip(el, stops): e.position = p; e.color = c
        self.link(fac, r.inputs[0]); return r.outputs[0]
    def noise(self, vec, scale, detail=4, rough=0.5, dist=0.0, dims='3D'):
        t = self.n('ShaderNodeTexNoise', noise_dimensions=dims)
        self.set(t, Scale=scale, Detail=detail, Roughness=rough, Distortion=dist)
        if vec is not None: self.link(vec, t.inputs['Vector'])
        return t
    def smooth(self, x, e0, e1):
        m = self.n('ShaderNodeMapRange', interpolation_type='SMOOTHSTEP')
        self.link(x, m.inputs['Value']); m.inputs['From Min'].default_value = e0; m.inputs['From Max'].default_value = e1
        return m.outputs[0]
    def coords(self):
        return self.n('ShaderNodeTexCoord').outputs['Object']
    def sep(self, v):
        s = self.n('ShaderNodeSeparateXYZ'); self.link(v, s.inputs[0]); return s.outputs
    def bump(self, h, strength, dist, normal=None):
        b = self.n('ShaderNodeBump'); self.set(b, Strength=strength, Distance=dist); self.link(h, b.inputs['Height'])
        if normal is not None: self.link(normal, b.inputs['Normal'])
        return b.outputs[0]
    def principled(self, **kw):
        p = self.n('ShaderNodeBsdfPrincipled'); self.set(p, **kw); return p

# ---------------------------------------------------------------- materials
def rock_layers(m, p, nrm_z):
    """Sandstone colour: bedding bands, warm patches, darker streaks, paler tops."""
    w = m.n('ShaderNodeTexWave', wave_type='BANDS', bands_direction='Z', wave_profile='SIN')
    m.set(w, Scale=0.55, Distortion=5.0, Detail=4.0, Detail_Scale=1.4, Detail_Roughness=0.6)
    m.link(p, w.inputs['Vector'])
    b = w.outputs['Fac']
    base = m.ramp(b, [(0.0, srgb(0.80, 0.33, 0.15)), (0.5, srgb(0.85, 0.37, 0.17)), (1.0, srgb(0.88, 0.42, 0.20))])
    patch = m.noise(p, 0.9, 5, 0.55).outputs['Fac']
    base = m.mix(m.math('MULTIPLY', m.smooth(patch, 0.5, 0.8), 0.6), base, srgb(0.92, 0.55, 0.32), 'MIX')
    streak_v = m.n('ShaderNodeMapping'); m.link(p, streak_v.inputs['Vector']); streak_v.inputs['Scale'].default_value = (3.0, 3.0, 0.35)
    streak = m.noise(streak_v.outputs[0], 2.2, 3).outputs['Fac']
    base = m.mix(m.math('MULTIPLY', m.smooth(streak, 0.6, 0.78), 0.35), base, srgb(0.50, 0.17, 0.07), 'MIX')
    top = m.smooth(nrm_z, 0.6, 0.92)
    dust = m.noise(p, 2.5, 5, 0.6).outputs['Fac']
    base = m.mix(m.math('MULTIPLY', top, m.math('ADD', 0.25, m.math('MULTIPLY', m.smooth(dust, 0.45, 0.65), 0.45))), base, srgb(0.90, 0.62, 0.42), 'MIX')
    return base

def rock_height(m, p):
    """Bump: fractured blocks (voronoi edges), bedding ledges, fine grain."""
    v = m.n('ShaderNodeTexVoronoi', feature='DISTANCE_TO_EDGE'); m.set(v, Scale=0.42, Randomness=0.9)
    wp = m.n('ShaderNodeVectorMath', operation='ADD'); m.link(p, wp.inputs[0])
    m.link(m.noise(p, 1.4, 2).outputs['Color'], wp.inputs[1])
    m.link(wp.outputs[0], v.inputs['Vector'])
    crack = m.smooth(v.outputs['Distance'], 0.0, 0.035)
    w = m.n('ShaderNodeTexWave', wave_type='BANDS', bands_direction='Z', wave_profile='SAW')
    m.set(w, Scale=0.9, Distortion=4.0, Detail=2.0); m.link(p, w.inputs['Vector'])
    grain = m.noise(p, 14.0, 8, 0.65).outputs['Fac']
    face = m.noise(p, 2.2, 4, 0.5).outputs['Fac']                 # gentle unevenness across each block face
    h = m.math('ADD', m.math('MULTIPLY', crack, 1.0), m.math('MULTIPLY', w.outputs['Fac'], 0.12))
    h = m.math('ADD', h, m.math('MULTIPLY', face, 0.25))
    return m.math('ADD', h, m.math('MULTIPLY', grain, 0.12)), crack

def mat_ground():
    m = M('ground')
    p = m.coords()
    geo = m.n('ShaderNodeNewGeometry')
    nz = m.sep(geo.outputs['Normal'])[2]
    rk = m.attr('aRock').outputs['Fac']
    cav = m.attr('aCav').outputs['Fac']
    bake_ao = m.attr('aAO').outputs['Fac']
    pz = m.sep(p)[2]
    # rock
    rock_c = rock_layers(m, p, nz)
    h, crack = rock_height(m, p)
    ao = m.n('ShaderNodeAmbientOcclusion', samples=8); m.set(ao, Distance=0.6)
    occ = m.math('MULTIPLY', ao.outputs['AO'], m.math('ADD', m.math('MULTIPLY', bake_ao, 0.5), 0.5))
    rock_c = m.mix(m.math('MULTIPLY', m.math('SUBTRACT', 1.0, crack), 0.25), rock_c, srgb(0.40, 0.13, 0.06), 'MIX')
    rock_c = m.mix(m.math('MULTIPLY', m.smooth(cav, 0.3, 0.9), 0.5), rock_c, srgb(0.30, 0.09, 0.04), 'MIX')
    # sand: pale grains, ripples, damp band at the waterline, darker river bed under water
    sand_c = m.ramp(m.noise(p, 3.0, 6, 0.6).outputs['Fac'], [(0.3, srgb(0.90, 0.80, 0.63)), (0.7, srgb(0.97, 0.90, 0.75))])
    speck = m.noise(p, 180.0, 2).outputs['Fac']
    sand_c = m.mix(m.math('MULTIPLY', m.smooth(speck, 0.62, 0.72), 0.6), sand_c, srgb(0.62, 0.42, 0.30), 'MIX')
    wet = m.math('MULTIPLY', m.smooth(pz, 0.22, 0.04), m.smooth(pz, -0.35, -0.05))
    sand_c = m.mix(m.math('MULTIPLY', wet, 0.8), sand_c, srgb(0.70, 0.60, 0.45), 'MIX')
    bed = m.math('MULTIPLY', m.smooth(pz, -0.02, -0.25), m.smooth(pz, 1.9, 1.6))
    bed2 = m.math('MULTIPLY', m.smooth(pz, 2.08, 1.85), m.smooth(pz, 1.0, 1.3))
    bedf = m.math('MAXIMUM', bed, bed2)
    pebble = m.n('ShaderNodeTexVoronoi'); m.set(pebble, Scale=9.0); m.link(p, pebble.inputs['Vector'])
    bed_c = m.mix(m.smooth(pebble.outputs['Distance'], 0.15, 0.4), srgb(0.55, 0.52, 0.40), srgb(0.78, 0.72, 0.56), 'MIX')
    sand_c = m.mix(bedf, sand_c, bed_c, 'MIX')
    rip = m.n('ShaderNodeTexWave', wave_type='BANDS', bands_direction='X'); m.set(rip, Scale=9.0, Distortion=6.0, Detail=2.0)
    m.link(p, rip.inputs['Vector'])
    sand_h = m.math('ADD', m.math('MULTIPLY', rip.outputs['Fac'], 0.3), m.math('MULTIPLY', m.noise(p, 60.0, 4).outputs['Fac'], 0.7))
    k = m.math('MAXIMUM', m.smooth(rk, 0.35, 0.65), m.smooth(pz, 0.6, 1.0))
    col = m.mix(k, sand_c, rock_c, 'MIX')
    hh = m.mix(k, sand_h, h, 'MIX')  # colour socket used as height (grey)
    bsdf = m.principled(Roughness=0.88)
    m.link(col, bsdf.inputs['Base Color'])
    m.link(m.bump(hh, 0.55, 0.05), bsdf.inputs['Normal'])
    m.link(bsdf.outputs[0], m.out.inputs['Surface'])
    # true displacement on the rock only: fractured blocks and bedding carved into the geometry
    disp = m.n('ShaderNodeDisplacement'); m.set(disp, Midlevel=0.6, Scale=DISP)
    m.link(m.math('MULTIPLY', h, m.smooth(rk, 0.4, 0.7)), disp.inputs['Height'])
    m.link(disp.outputs[0], m.out.inputs['Displacement'])
    m.mat.displacement_method = 'BOTH'
    return m.mat

def mat_rock():
    m = M('rock'); p = m.coords()
    nz = m.sep(m.n('ShaderNodeNewGeometry').outputs['Normal'])[2]
    c = rock_layers(m, p, nz)
    h, crack = rock_height(m, p)
    ao = m.n('ShaderNodeAmbientOcclusion', samples=8); m.set(ao, Distance=0.4)
    c = m.mix(m.math('SUBTRACT', 1.0, m.smooth(ao.outputs['AO'], 0.25, 0.95)), c, srgb(0.18, 0.05, 0.025))
    bsdf = m.principled(Roughness=0.88); m.link(c, bsdf.inputs['Base Color'])
    m.link(m.bump(h, 0.5, 0.05), bsdf.inputs['Normal'])
    m.link(bsdf.outputs[0], m.out.inputs['Surface']); return m.mat

def mat_skirt():
    m = M('skirt'); p = m.coords(); pz = m.sep(p)[2]
    w = m.n('ShaderNodeTexWave', wave_type='BANDS', bands_direction='Z'); m.set(w, Scale=1.8, Distortion=3.0, Detail=3.0)
    m.link(p, w.inputs['Vector'])
    grad = m.smooth(pz, -1.0, 0.3)
    c = m.mix(grad, srgb(0.90, 0.66, 0.42), srgb(0.96, 0.86, 0.66))
    c = m.mix(m.math('MULTIPLY', w.outputs['Fac'], 0.12), c, srgb(0.86, 0.56, 0.32))
    rockish = m.smooth(pz, 0.5, 0.9)
    c = m.mix(rockish, c, rock_layers(m, p, m.sep(m.n('ShaderNodeNewGeometry').outputs['Normal'])[2]))
    h, crack = rock_height(m, p)
    c = m.mix(m.math('MULTIPLY', m.math('MULTIPLY', m.math('SUBTRACT', 1.0, crack), 0.45), rockish), c, srgb(0.36, 0.11, 0.05))
    bsdf = m.principled(Roughness=0.9); m.link(c, bsdf.inputs['Base Color'])
    m.link(m.bump(m.noise(p, 25.0, 6).outputs['Fac'], 0.3, 0.02), bsdf.inputs['Normal'])
    m.link(bsdf.outputs[0], m.out.inputs['Surface'])
    disp = m.n('ShaderNodeDisplacement'); m.set(disp, Midlevel=0.6, Scale=DISP)
    m.link(m.math('MULTIPLY', h, rockish), disp.inputs['Height']); m.link(disp.outputs[0], m.out.inputs['Displacement'])
    m.mat.displacement_method = 'BOTH'
    return m.mat

def mat_boulder():
    m = M('boulder'); p = m.coords()
    vc = m.attr('Col').outputs['Color']
    var = m.noise(p, 3.0, 6).outputs['Fac']
    c = m.mix(m.math('MULTIPLY', m.smooth(var, 0.4, 0.7), 0.35), vc, srgb(0.55, 0.45, 0.38), 'MULTIPLY')
    ao = m.n('ShaderNodeAmbientOcclusion', samples=8); m.set(ao, Distance=0.3)
    c = m.mix(m.math('SUBTRACT', 1.0, ao.outputs['AO']), c, srgb(0.15, 0.08, 0.05))
    bsdf = m.principled(Roughness=0.8); m.link(c, bsdf.inputs['Base Color'])
    h = m.math('ADD', m.noise(p, 6.0, 8, 0.6).outputs['Fac'], m.math('MULTIPLY', m.noise(p, 40.0, 4).outputs['Fac'], 0.3))
    m.link(m.bump(h, 0.5, 0.04), bsdf.inputs['Normal'])
    m.link(bsdf.outputs[0], m.out.inputs['Surface']); return m.mat

def mat_foliage(name, trans=0.35, rough=0.55):
    m = M(name); p = m.coords()
    vc = m.attr('Col').outputs['Color']
    var = m.noise(p, 4.0, 3).outputs['Fac']
    c = m.mix(m.math('MULTIPLY', var, 0.35), vc, srgb(0.75, 0.80, 0.35), 'MIX')
    bsdf = m.principled(Roughness=rough); m.link(c, bsdf.inputs['Base Color'])
    bsdf.inputs['Specular IOR Level'].default_value = 0.35
    tr = m.n('ShaderNodeBsdfTranslucent'); m.link(m.mix(1.0, c, srgb(0.85, 0.95, 0.4), 'MULTIPLY'), tr.inputs['Color'])
    mx = m.n('ShaderNodeMixShader'); mx.inputs[0].default_value = trans
    m.link(bsdf.outputs[0], mx.inputs[1]); m.link(tr.outputs[0], mx.inputs[2])
    m.link(mx.outputs[0], m.out.inputs['Surface']); return m.mat

def mat_bark():
    m = M('bark'); p = m.coords()
    c = m.ramp(m.noise(p, 12.0, 5).outputs['Fac'], [(0.3, srgb(0.36, 0.31, 0.27)), (0.7, srgb(0.58, 0.52, 0.46))])
    bsdf = m.principled(Roughness=0.85); m.link(c, bsdf.inputs['Base Color'])
    m.link(bsdf.outputs[0], m.out.inputs['Surface']); return m.mat

FALLS_XY = (-1.15, 1.55 - 0.9)   # pool below the falls, blender xy

def flow_coords(m, p, along, across):
    """Coordinates stretched along the river's flow (aFlow, exported per vertex)."""
    fx = m.attr('aFlow0').outputs['Fac']; fz = m.attr('aFlow1').outputs['Fac']
    x, y = m.sep(p)[0], m.sep(p)[1]
    # three (x, z) -> blender (x, -y): flow vector in blender is (fx, -fz)
    u = m.math('SUBTRACT', m.math('MULTIPLY', x, fx), m.math('MULTIPLY', y, m.math('MULTIPLY', fz, -1.0)))
    v = m.math('ADD', m.math('MULTIPLY', x, m.math('MULTIPLY', fz, -1.0)), m.math('MULTIPLY', y, fx))
    c = m.n('ShaderNodeCombineXYZ')
    m.link(m.math('MULTIPLY', u, along), c.inputs[0]); m.link(m.math('MULTIPLY', v, across), c.inputs[1])
    return c.outputs[0]

def mat_water(level):
    m = M(f'water_{level}'); p = m.coords()
    depth = m.attr('aDepth').outputs['Fac']
    d = m.smooth(depth, 0.0, 0.8)
    col = m.ramp(d, [(0.0, srgb(0.70, 0.92, 0.86)), (0.3, srgb(0.45, 0.84, 0.85)), (0.7, srgb(0.24, 0.68, 0.76)), (1.0, srgb(0.14, 0.55, 0.66))])
    fc = flow_coords(m, p, 0.5, 4.0)
    streak = m.noise(fc, 2.0, 6, 0.6, 0.8).outputs['Fac']
    fc2 = flow_coords(m, p, 1.5, 9.0)
    streak2 = m.noise(fc2, 2.0, 8, 0.65).outputs['Fac']
    rip = m.noise(p, 6.0, 8, 0.6, 0.6).outputs['Fac']
    h = m.math('ADD', m.math('MULTIPLY', rip, 0.35), m.math('ADD', m.math('MULTIPLY', streak, 0.35), m.math('MULTIPLY', streak2, 0.3)))
    # foam: broken lines along the current, thicker over the shallows and in the falls pool
    fx = m.n('ShaderNodeVectorMath', operation='DISTANCE'); m.link(p, fx.inputs[0]); fx.inputs[1].default_value = (FALLS_XY[0], FALLS_XY[1], level)
    pool = m.math('MULTIPLY', m.smooth(fx.outputs['Value'], 2.8, 0.5), 1.0 if level < 1 else 0.0)
    shallow = m.smooth(depth, 0.12, 0.0)
    amt = m.math('MAXIMUM', m.math('MULTIPLY', shallow, 0.8), pool)
    amt = m.math('ADD', amt, 0.45)
    lines = m.smooth(m.math('ADD', streak2, m.math('MULTIPLY', amt, 0.25)), 0.7, 0.8)
    foam = m.math('MULTIPLY', lines, m.math('MINIMUM', m.math('MULTIPLY', amt, 1.6), 1.0))
    foam = m.math('MAXIMUM', foam, m.math('MULTIPLY', m.smooth(m.noise(p, 5.0, 6, 0.6, 1.0).outputs['Fac'], 0.55, 0.65), m.math('MULTIPLY', pool, 0.9)))
    glass = m.principled(Roughness=0.02, IOR=1.333)
    m.link(col, glass.inputs['Base Color'])
    m.link(m.math('MULTIPLY', m.math('SUBTRACT', 1.0, d), 0.75), glass.inputs['Transmission Weight'])
    m.link(m.bump(h, 1.0, 0.12), glass.inputs['Normal'])
    white = m.principled(Roughness=0.55); white.inputs['Base Color'].default_value = srgb(0.96, 0.98, 0.98)
    mx = m.n('ShaderNodeMixShader'); m.link(m.math('MINIMUM', foam, 1.0), mx.inputs[0])
    m.link(glass.outputs[0], mx.inputs[1]); m.link(white.outputs[0], mx.inputs[2])
    m.link(mx.outputs[0], m.out.inputs['Surface']); return m.mat

def mat_water_sides():
    m = M('water_sides'); p = m.coords(); pz = m.sep(p)[2]
    c = m.mix(m.smooth(pz, -1.0, 0.0), srgb(0.10, 0.50, 0.50), srgb(0.40, 0.82, 0.78))
    bsdf = m.principled(Roughness=0.08, IOR=1.333); m.link(c, bsdf.inputs['Base Color'])
    bsdf.inputs['Transmission Weight'].default_value = 0.55
    m.link(bsdf.outputs[0], m.out.inputs['Surface']); return m.mat

def mat_fall():
    m = M('fall'); p = m.coords(); pz = m.sep(p)[2]
    st = m.n('ShaderNodeMapping'); m.link(p, st.inputs['Vector']); st.inputs['Scale'].default_value = (7.0, 7.0, 0.5)
    s1 = m.noise(st.outputs[0], 3.0, 8, 0.65, 0.5).outputs['Fac']
    white_amt = m.math('MAXIMUM', m.smooth(s1, 0.4, 0.58), m.smooth(pz, 0.45, 0.0))
    gaps = m.smooth(m.noise(st.outputs[0], 1.6, 4).outputs['Fac'], 0.3, 0.42)       # broken curtain: some see-through gaps
    white = m.principled(Roughness=0.5); white.inputs['Base Color'].default_value = srgb(0.97, 0.99, 1.0)
    tint = m.principled(Roughness=0.03, IOR=1.333); tint.inputs['Base Color'].default_value = srgb(0.70, 0.92, 0.94)
    tint.inputs['Transmission Weight'].default_value = 1.0
    mx = m.n('ShaderNodeMixShader'); m.link(white_amt, mx.inputs[0])
    m.link(tint.outputs[0], mx.inputs[1]); m.link(white.outputs[0], mx.inputs[2])
    tr = m.n('ShaderNodeBsdfTransparent')
    mx2 = m.n('ShaderNodeMixShader'); m.link(gaps, mx2.inputs[0])
    m.link(tr.outputs[0], mx2.inputs[1]); m.link(mx.outputs[0], mx2.inputs[2])
    m.link(mx2.outputs[0], m.out.inputs['Surface']); return m.mat

def mat_mist():
    m = M('mist'); p = m.coords()
    vec = m.n('ShaderNodeVectorMath', operation='DISTANCE'); m.link(p, vec.inputs[0])
    fall = m.smooth(vec.outputs['Value'], 1.0, 0.0)
    dens = m.math('MULTIPLY', m.math('MULTIPLY', fall, m.noise(p, 3.0, 4).outputs['Fac']), 1.6)
    v = m.n('ShaderNodeVolumePrincipled'); v.inputs['Color'].default_value = srgb(1, 1, 1)
    m.link(dens, v.inputs['Density'])
    m.link(v.outputs[0], m.out.inputs['Volume']); return m.mat

# ---------------------------------------------------------------- build
MATS = {}
def assign(ob, mat):
    ob.data.materials.append(mat)

ground_m = mat_ground(); boulder_m = mat_boulder()
GROUND = None
for f, key in [('m01.json', ground_m), ('m02.json', mat_skirt()), ('m03.json', boulder_m), ('m04.json', boulder_m),
               ('m05.json', boulder_m), ('m06.json', mat_foliage('blades', 0.3, 0.45)), ('m07.json', mat_foliage('leaves', 0.4, 0.55)),
               ('m08.json', mat_bark()), ('m16.json', mat_water(0)), ('m17.json', mat_water(2))]:
    ob = load(f); assign(ob, key)
    if f in ('m01.json', 'm02.json'):
        sm = ob.modifiers.new('subd', 'SUBSURF'); sm.subdivision_type = 'SIMPLE'; sm.levels = 0; sm.render_levels = 3
        sm.use_adaptive_subdivision = True; sm.adaptive_pixel_size = max(1.0, SCALE / 50.0)
    if f == 'm01.json': GROUND = ob
# adaptive subdivision so the displacement has geometry to move (about 1 px per micropolygon)
assign(load('m18.json'), mat_water_sides())
fm = mat_fall()
for f in ('m19.json', 'm20.json', 'm21.json', 'm22.json'):
    assign(load(f), fm)

# mist around the foot of the falls: a unit sphere scaled into a low ellipsoid
bpy.ops.mesh.primitive_uv_sphere_add(radius=1.0, location=(FALLS_XY[0], FALLS_XY[1] + 0.2, 0.25))
mist = bpy.context.active_object; mist.scale = (1.6, 1.2, 0.7); mist.name = 'mist'
mist.data.materials.append(mat_mist())

# floor: shadow catcher
bpy.ops.mesh.primitive_plane_add(size=300, location=(0, 0, -1.01))
floor = bpy.context.active_object; floor.is_shadow_catcher = True

# ---------------------------------------------------------------- light
sun_dir = Vector((-0.25, -0.69, 0.68)).normalized()
sd = bpy.data.lights.new('sun', 'SUN'); sd.energy = 5.2; sd.angle = math.radians(3.0); sd.color = (1.0, 0.92, 0.80)
sun = bpy.data.objects.new('sun', sd); scene.collection.objects.link(sun)
sun.rotation_euler = (-sun_dir).to_track_quat('-Z', 'Y').to_euler()

world = bpy.data.worlds.new('world'); scene.world = world; world.use_nodes = True
wn = world.node_tree; wn.nodes.clear()
bg = wn.nodes.new('ShaderNodeBackground'); bg.inputs['Color'].default_value = srgb(0.72, 0.82, 0.98); bg.inputs['Strength'].default_value = 0.9
wo = wn.nodes.new('ShaderNodeOutputWorld'); wn.links.new(bg.outputs[0], wo.inputs['Surface'])

# ---------------------------------------------------------------- camera (calib.js, three -> blender)
target = Vector((0.254, 0.42, 0.0))
vdir = Vector((0.6094, -0.6094, 0.5071)).normalized()
cd = bpy.data.cameras.new('cam'); cd.type = 'ORTHO'; cd.ortho_scale = (554 / 32.5) * (735 / 554); cd.clip_end = 400
cam = bpy.data.objects.new('cam', cd); scene.collection.objects.link(cam)
cam.location = target + vdir * 120
cam.rotation_euler = (-vdir).to_track_quat('-Z', 'Y').to_euler()
scene.camera = cam

# ---------------------------------------------------------------- render settings
r = scene.render
r.engine = 'CYCLES'; r.resolution_x = 1470; r.resolution_y = 1108; r.resolution_percentage = SCALE
r.film_transparent = True; r.image_settings.file_format = 'PNG'; r.image_settings.color_mode = 'RGBA'
r.filepath = OUT
prefs = bpy.context.preferences.addons['cycles'].preferences
prefs.compute_device_type = 'METAL'; prefs.get_devices()
for dv in prefs.devices: dv.use = dv.type != 'CPU'
c = scene.cycles; c.device = 'GPU'
c.dicing_rate = 1.0; c.samples = SAMPLES; c.use_denoising = True
c.max_bounces = 8; c.transmission_bounces = 8; c.volume_bounces = 1; c.caustics_reflective = False; c.caustics_refractive = False
try:
    scene.view_settings.view_transform = 'Standard'; scene.view_settings.look = 'None'
except Exception as e:
    print('view transform:', e)
scene.view_settings.exposure = 0.0

if BLEND_OUT:
    bpy.ops.wm.save_as_mainfile(filepath=BLEND_OUT)
import time
t = time.time(); bpy.ops.render.render(write_still=True)
print(f'RENDERED {OUT} in {time.time() - t:.1f}s')
