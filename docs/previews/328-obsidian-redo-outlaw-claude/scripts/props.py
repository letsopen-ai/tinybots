"""Blender (Cycles) prop renders in approved-art pixel space: ortho camera, 1 unit = 100 px @1024, origin = image centre.
usage: Blender -b --factory-startup -P props.py -- <prop> <out_dir> [key=val ...]   -> RGBA 16-bit PNG"""
import bpy, sys, math, os
from mathutils import Vector, Matrix
argv=sys.argv[sys.argv.index('--')+1:]; prop,out=argv[0],argv[1]; kv=dict(a.split('=') for a in argv[2:])
S=bpy.context.scene; bpy.ops.wm.read_factory_settings(use_empty=True); S=bpy.context.scene
P=lambda x,y,z=0:Vector(((x-512)/100,(512-y)/100,z))
def setup(samples=int(kv.get('spp',160))):
    S.render.engine='CYCLES'; S.cycles.samples=samples; S.cycles.use_denoising=True; S.render.film_transparent=True
    try:
        pr=bpy.context.preferences.addons['cycles'].preferences; pr.compute_device_type='METAL'; pr.get_devices()
        for d in pr.devices: d.use=True
        S.cycles.device='GPU'
    except Exception as e: print('cpu',e)
    S.render.resolution_x=S.render.resolution_y=int(kv.get('res',1024)); S.view_settings.view_transform='Standard'; S.view_settings.look='None'
    S.render.image_settings.file_format='PNG'; S.render.image_settings.color_mode='RGBA'; S.render.image_settings.color_depth='16'
    c=bpy.data.cameras.new('c'); c.type='ORTHO'; c.ortho_scale=10.24; o=bpy.data.objects.new('c',c); o.location=(0,0,30); S.collection.objects.link(o); S.camera=o
    w=bpy.data.worlds.new('w'); S.world=w; w.use_nodes=True; w.node_tree.nodes['Background'].inputs[0].default_value=(.05,.047,.05,1); w.node_tree.nodes['Background'].inputs[1].default_value=1.3
    def area(loc,tgt,size,energy,col,sy=None):
        l=bpy.data.lights.new('a','AREA'); l.energy=energy; l.color=col; l.size=size; 
        if sy: l.shape='RECTANGLE'; l.size_y=sy
        ob=bpy.data.objects.new('a',l); ob.location=loc; ob.rotation_euler=(Vector(tgt)-Vector(loc)).to_track_quat('-Z','Y').to_euler(); S.collection.objects.link(ob)
    K=float(kv.get('key',1.75)); V_=float(kv.get('violet',0))
    t=(float(kv.get('tx',0)),float(kv.get('ty',-3)),0)
    area((-5,7,10),t,3.2,900*K,(1,.96,.9),4.5)          # warm key, upper-left-front (matches buckle/star highlights)
    area((6,5,9),t,2.0,420*K,(.95,.97,1),3.5)           # weaker right window
    area((0,-8,6),t,5,190*K,(1,.93,.85))                 # floor bounce
    area((-10,1,-3),t,3,500*V_,(.22,.07,1),8); area((10,1,-3),t,3,500*V_,(.22,.07,1),8)  # violet rims
def mat(name,col,metal=0,rough=.4,bump=0,scale=60,coat=0,emit=None,wear=None,aniso=0):
    m=bpy.data.materials.new(name); m.use_nodes=True; n=m.node_tree; b=n.nodes['Principled BSDF']; I=b.inputs
    I['Base Color'].default_value=(*col,1); I['Metallic'].default_value=metal; I['Roughness'].default_value=rough; I['Coat Weight'].default_value=coat
    if emit: I['Emission Color'].default_value=(*emit[0],1); I['Emission Strength'].default_value=emit[1]
    tc=n.nodes.new('ShaderNodeTexCoord')
    if bump:
        t=n.nodes.new('ShaderNodeTexNoise'); t.inputs['Scale'].default_value=scale; t.inputs['Detail'].default_value=6
        u=n.nodes.new('ShaderNodeBump'); u.inputs['Strength'].default_value=bump; u.inputs['Distance'].default_value=.02
        n.links.new(tc.outputs['Object'],t.inputs['Vector']); n.links.new(t.outputs['Fac'],u.inputs['Height']); n.links.new(u.outputs['Normal'],I['Normal'])
        r=n.nodes.new('ShaderNodeMapRange'); r.inputs['To Min'].default_value=rough-.07; r.inputs['To Max'].default_value=rough+.12
        t2=n.nodes.new('ShaderNodeTexNoise'); t2.inputs['Scale'].default_value=3.5; t2.inputs['Detail'].default_value=8; n.links.new(tc.outputs['Object'],t2.inputs['Vector']); n.links.new(t2.outputs['Fac'],r.inputs['Value']); n.links.new(r.outputs['Result'],I['Roughness'])
    if wear:
        t=n.nodes.new('ShaderNodeTexNoise'); t.inputs['Scale'].default_value=wear[1]; t.inputs['Detail'].default_value=12; t.inputs['Roughness'].default_value=.75
        cr=n.nodes.new('ShaderNodeValToRGB'); cr.color_ramp.elements[0].position=wear[2]; cr.color_ramp.elements[1].position=wear[2]+.16; cr.color_ramp.elements[0].color=(*col,1); cr.color_ramp.elements[1].color=(*wear[0],1)
        n.links.new(tc.outputs['Object'],t.inputs['Vector']); n.links.new(t.outputs['Fac'],cr.inputs[0]); n.links.new(cr.outputs[0],I['Base Color'])
    return m
def link(me,name,m,M=None,smooth=True,bevel=0,seg=4,sub=0):
    o=bpy.data.objects.new(name,me); S.collection.objects.link(o)
    if m: me.materials.append(m)
    if M: o.matrix_world=M
    if smooth and hasattr(me,'polygons'):
        for p in me.polygons: p.use_smooth=True
    if bevel: b=o.modifiers.new('b','BEVEL'); b.width=bevel; b.segments=seg; b.limit_method='ANGLE'; b.angle_limit=.6; b.harden_normals=True
    return o
def lathe(prof,m,M,seg=160,name='lathe'):
    """prof: [(r,z)]; revolve about Z."""
    V=[];F=[]; n=len(prof)
    for i in range(seg):
        a=2*math.pi*i/seg
        for r,z in prof: V.append((r*math.cos(a),r*math.sin(a),z))
    for i in range(seg):
        j=(i+1)%seg
        for k in range(n-1): F.append((i*n+k,j*n+k,j*n+k+1,i*n+k+1))
    me=bpy.data.meshes.new(name); me.from_pydata(V,[],F); me.validate(); return link(me,name,m,M)
def round_prof(pts,r=.03,n=5):
    """round polyline corners"""
    out=[pts[0]]
    for a,b,c in zip(pts,pts[1:],pts[2:]):
        a,b,c=Vector(a),Vector(b),Vector(c); d1=min(r,(a-b).length*.45); d2=min(r,(c-b).length*.45); p=b+(a-b).normalized()*d1; q=b+(c-b).normalized()*d2
        for i in range(n+1):
            t=i/n; out.append(tuple(p*(1-t)**2+b*2*t*(1-t)+q*t*t))
    return out+[pts[-1]]
def torus(M,R,r,m,sx=1,sy=1,seg=96):
    bpy.ops.mesh.primitive_torus_add(major_radius=R,minor_radius=r,major_segments=seg,minor_segments=24); o=bpy.context.object; o.matrix_world=M@Matrix.Diagonal((sx,sy,1,1)); o.data.materials.append(m)
    for p in o.data.polygons: p.use_smooth=True
    return o
def poly(pts,depth,m,M,bevel=.02,name='poly'):
    """extruded polygon (front face at z=+depth) from 2D outline"""
    c=bpy.data.curves.new(name,'CURVE'); c.dimensions='2D'; c.fill_mode='BOTH'; s=c.splines.new('POLY'); s.points.add(len(pts)-1); s.use_cyclic_u=True
    for p,q in zip(s.points,pts): p.co=(q[0],q[1],0,1)
    c.extrude=depth; c.bevel_depth=bevel; c.bevel_resolution=5; c.materials.append(m); o=bpy.data.objects.new(name,c); S.collection.objects.link(o); o.matrix_world=M; return o
def rrect(w,h,r,n=10):
    o=[]
    for cx,cy,a0 in ((w/2-r,h/2-r,0),(-w/2+r,h/2-r,90),(-w/2+r,-h/2+r,180),(w/2-r,-h/2+r,270)):
        for i in range(n+1): a=math.radians(a0+90*i/n); o.append((cx+r*math.cos(a),cy+r*math.sin(a)))
    return o
def text(s,size,m,M,ext=.004,font='/System/Library/Fonts/Supplemental/Bodoni 72.ttc'):
    c=bpy.data.curves.new('t','FONT'); c.body=s; c.size=size; c.extrude=ext; c.align_x='CENTER'; c.align_y='CENTER'
    try: c.font=bpy.data.fonts.load(font)
    except Exception as e: print('font',e)
    c.materials.append(m); o=bpy.data.objects.new('t',c); S.collection.objects.link(o); o.matrix_world=M
T=Matrix.Translation; R=lambda deg,ax:Matrix.Rotation(math.radians(deg),4,ax)
setup()
BRASS=dict(col=(.74,.50,.19),metal=1,rough=.25,bump=.05,scale=45)
brass=mat('brass',**BRASS); brassd=mat('brassd',(.34,.20,.06),1,.42,.08,40); steel=mat('steel',(.50,.48,.46),1,.3,.08,45)
black=mat('blk',(.012,.011,.011),0,.45); leather=mat('lea',(.0065,.0058,.0055),0,.46,.6,30,wear=((.05,.033,.02),6,.56))
BOLT=[(658,166),(609,182),(576,239),(600,238),(577,279),(602,277),(566,361),(675,258),(646,258),(675,211),(646,213)]  # approved cap patch silhouette (px)
def bolt(h):
    k=h/195; return [((x-620)*k,(263-y)*k) for x,y in BOLT][::-1]
def chain(path,link_len,wire,m,width=.62):
    """curb chain along px path [(x,y)]; links alternate twist"""
    pts=[P(*p,.25) for p in path]; seg=[(b-a).length for a,b in zip(pts,pts[1:])]; L=sum(seg); n=max(1,int(L/(link_len*.62)))
    for i in range(n):
        d=i*link_len*.62; k=0
        while k<len(seg)-1 and d>seg[k]: d-=seg[k]; k+=1
        p=pts[k].lerp(pts[k+1],d/seg[k]); t=(pts[k+1]-pts[k]).normalized(); a=math.degrees(math.atan2(t.y,t.x))
        torus(T(p)@R(a,'Z')@R(38,'X'),link_len*.5-wire,wire,m,1,width,48)
if prop=='medal':
    cx,cy,r=[float(kv.get(k,d)) for k,d in (('cx',523),('cy',951),('r',71))]; r/=100
    tilt=float(kv.get('tilt',0)); M=T(P(cx,cy,.3))@R(tilt,'Y')@R(-4,'X')
    lathe(round_prof([(0,.05),(r*.80,.05),(r*.83,.15),(r*.90,.18),(r*.98,.14),(r,.05),(r*.97,-.06),(0,-.06)],.03),brass,M)
    lathe([(0,.056),(r*.79,.056)],mat('enamel',(.010,.009,.011),0,.34,.35,50,coat=.5),M)
    for i in range(36):
        a=2*math.pi*i/36; bpy.ops.mesh.primitive_uv_sphere_add(radius=.018,segments=12,ring_count=8); o=bpy.context.object; o.matrix_world=M@T((r*.755*math.cos(a),r*.755*math.sin(a),.062)); o.data.materials.append(brass)
    w=r*.17; pts=[(-.43,.02),(-.13,-.30),(.46,.33)]; A,Bp,C=[Vector(p)*r for p in pts]
    d1=(Bp-A).normalized(); d2=(C-Bp).normalized(); n1=Vector((-d1.y,d1.x)); n2=Vector((-d2.y,d2.x)); h=w*.62
    def isec(p,d,q,e): t=((q-p).x*e.y-(q-p).y*e.x)/(d.x*e.y-d.y*e.x); return p+d*t
    pl=[A+n1*h,isec(A+n1*h,d1,Bp+n2*h,d2),C+n2*h,C-n2*h,isec(A-n1*h,d1,Bp-n2*h,d2),A-n1*h]
    poly([(p.x,p.y+.02*r) for p in pl][::-1],.03,brass,M@T((0,0,.10)),.035) if 0 else poly([(p.x*1.06,(p.y+.02*r)*1.06) for p in pl][::-1],.022,mat('chk',(.84,.57,.21),1,.38,.10,30),M@T((0,0,.10))@R(-9,'X')@R(-7,'Y'),.042)
if prop=='watch':
    cx,cy,r,tilt,sec=[float(kv.get(k,d)) for k,d in (('cx',777),('cy',929),('r',92),('tilt',19),('sec',0))]; r/=100
    M=T(P(cx,cy,.35))@R(-tilt,'Z')@R(-5,'X')
    lathe(round_prof([(r*.80,.10),(r*.83,.19),(r*.90,.23),(r*.98,.17),(r,.04),(r*.95,-.10),(0,-.14)],.035),brass,M)
    lathe([(0,.09),(r*.82,.09)],mat('dial',(.012,.011,.013),0,.5,.12,70) if kv.get('dial')=='black' else mat('dial',(.70,.60,.42),0,.55,.12,30,wear=((.50,.37,.20),2.2,.55)),M)
    ink=brass if kv.get('dial')=='black' else mat('ink',(.012,.010,.010),0,.4)
    for i,s in enumerate(['XII','I','II','III','IV','V','VI','VII','VIII','IX','X','XI']):
        a=math.radians(90-30*i); text(s,r*.235,ink,M@T((r*.60*math.cos(a),r*.60*math.sin(a),.096))@R(-30*i,'Z'))
    for i in range(60):
        a=90-6*i; big=i%5==0; poly(rrect(r*(.05 if big else .03),r*(.016 if big else .008),.001,1),.002,ink,M@T((r*.775*math.cos(math.radians(a)),r*.775*math.sin(math.radians(a)),.095))@R(a,'Z'),.0005)
    def hand(a,l,w,z,m,tail=.12):
        poly([(-tail*r,-w*.5),(l*r*.62,-w),(l*r,0),(l*r*.62,w),(-tail*r,w*.5)],.006,m,M@T((0,0,z))@R(90-a,'Z'),.004)
    hand(305,.42,.030,.125,ink); hand(62,.62,.024,.14,ink)
    if sec>=0: hand(sec,.68,.010,.158,mat('red',(.55,.03,.02),0,.35) if kv.get('dial')!='black' else steel,.2)
    lathe([(0,.19),(.045,.18),(.05,.15)],brass,M)
    lathe(round_prof([(0,-.0),(.085,0),(.085,.10),(.13,.10),(.13,.22),(0,.22)],.02),brass,M@T((0,r-.02,.04))@R(-90,'X'))
    torus(M@T((0,r+.27,.04)),.115,.026,brass,1.1,1)
    if 'chain' in kv: chain([tuple(map(float,p.split(','))) for p in kv['chain'].split(';')],.36,.05,brass)
    if kv.get('glass','1')=='1':
        g=bpy.data.materials.new('g'); g.use_nodes=True; n=g.node_tree; n.nodes.clear(); o_=n.nodes.new('ShaderNodeOutputMaterial'); mx=n.nodes.new('ShaderNodeMixShader'); tr=n.nodes.new('ShaderNodeBsdfTransparent'); gl=n.nodes.new('ShaderNodeBsdfGlossy'); gl.inputs['Roughness'].default_value=.06; fr=n.nodes.new('ShaderNodeFresnel'); fr.inputs[0].default_value=1.45
        n.links.new(fr.outputs[0],mx.inputs[0]); n.links.new(tr.outputs[0],mx.inputs[1]); n.links.new(gl.outputs[0],mx.inputs[2]); n.links.new(mx.outputs[0],o_.inputs[0])
        lathe([(r*.82*math.sin(t/16*1.57),.17+.10*math.cos(t/16*1.57)) for t in range(17)],g,M)
if prop=='loupe':
    cx,cy,r,ang,L=[float(kv.get(k,d)) for k,d in (('cx',640),('cy',540),('r',142),('ang',-62),('len',560))]; r/=100
    M=T(P(cx,cy,1.6))
    lathe(round_prof([(r*.895,-.10),(r*.895,.10),(r*.925,.17),(r*.98,.17),(r,.10),(r,-.10),(r*.95,-.16),(r*.895,-.10)],.03),brass,M)
    torus(M@T((0,0,.17)),r*.905,.016,brassd)
    H=M@R(ang,'Z')@T((r,0,0))@R(90,'Y')   # local +z runs down the handle
    lathe(round_prof([(0,-.05),(.12,-.05),(.12,.06),(.085,.10),(.085,.34),(.15,.38),(.15,.46),(.10,.50),(.10,.56),(.165,.60),(.165,.74),(0,.74)],.02),brass,H,96)
    lathe(round_prof([(.0,.70),(.145,.70),(.155,.9),(.175,1.6),(.19,2.4),(.18,L/100),(0,L/100)],.05),leather,H,96)
    for z in (1.35,1.43): torus(H@T((0,0,z)),.168,.018,brass)
    for i in range(0,34):  # tan stitch line along the grip, like the cap seams
        z=.84+i*.115
        if abs(z-1.39)<.10: continue
        R_=.157+ (z-.9)*.02; poly(rrect(.012,.062,.005,3),.006,mat('st',(.50,.27,.10),0,.7),H@R(-90,'Z')@R(float(kv.get('stitch',75)),'Z')@T((R_,0,z))@R(90,'Y')@R(90,'Z'),.006)
if prop=='laptop':
    cx,top,w,hh,bot=[float(kv.get(k,d)) for k,d in (('cx',512),('top',757),('w',424),('h',232),('bot',1034))]; w/=100; h=hh/100
    lid=mat('lid',(.085,.081,.090),1,.42); edge=mat('edge',(.30,.29,.31),1,.24); hm=mat('hinge',(.03,.03,.032),.9,.3)
    M=T(P(cx,top+hh/2,1.0))@R(-7,'X'); k=1.035     # lid leans toward camera at the top -> slight keystone
    key=lambda pts:[(x*(1+(k-1)*(y/h+.5)),y) for x,y in pts]
    poly(key(rrect(w,h,.17,16)),.030,lid,M,.022)
    poly(key(rrect(w+.012,h+.012,.176,16)),.008,edge,M@T((0,0,-.045)),.014)          # bright chamfer = screen bezel edge
    yb=top+hh+6; bh=(bot-yb)/100
    for sx in (-1,1): poly(rrect(w*.17,.085,.04,8),.10,hm,T(P(cx+sx*w*33,yb-2,.95)),.012)   # two hinge barrels
    pts=[(-w*.525,bh/2),(w*.525,bh/2),(w*.525,bh*.1),(w*.50,-bh/2),(-w*.50,-bh/2),(-w*.525,bh*.1)][::-1]
    poly(pts,.30,lid,T(P(cx,(yb+bot)/2,1.0)),.02); poly(rrect(w*1.052,.018,.008,3),.31,edge,T(P(cx,yb+3,1.0)),.008)
    for vx in range(-8,9): poly(rrect(.075,.026,.012,4),.004,black,T(P(cx+vx*11.5,(yb+bot)/2+1,1.33)),.001)
    poly(bolt(1.02),.022,mat('bolt',(.80,.52,.16),1,.36,.12,40),M@T((0,.03,.055)),.016)
os.makedirs(out,exist_ok=True); bb=dict(medal=(420,830,630,1024),watch=(670,740,910,1024),loupe=(470,370,1024,1024),laptop=(270,730,760,1024))[prop]; S.render.use_border=True; S.render.use_crop_to_border=True; S.cycles.denoising_use_gpu=True; S.render.border_min_x,S.render.border_max_x,S.render.border_min_y,S.render.border_max_y=bb[0]/1024,bb[2]/1024,1-bb[3]/1024,1-bb[1]/1024
S.render.filepath=f"{out}/{kv.get('name',prop)}.png"; bpy.ops.render.render(write_still=True)
