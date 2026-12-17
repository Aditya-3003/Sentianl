/* ---------- Background: cinematic charcoal + 3D luminous particle fluid ---------- */
      (() => {
        const c = $("#gl"),
          T = window.THREE;
        let ren;
        try {
          if (!T) throw 0;
          ren = new T.WebGLRenderer({
            canvas: c,
            antialias: false,
            alpha: false,
            powerPreference: "high-performance",
          });
        }
         catch (e) {
          c.style.background =
            "radial-gradient(circle at 70% 25%,#23262c,#07080a 70%)";
          return;
        }
        ren.setClearColor(0x07080a, 1);
        const sc = new T.Scene(),
          cam = new T.PerspectiveCamera(50, 1, 0.1, 80),
          CAMZ = 10,
          FOV = 50;
        cam.position.set(0, 0, CAMZ);

        /* --- cinematic backdrop: charcoal, key light, cool rim, soft god-rays, vignette, grain --- */
        const bgGeo = new T.BufferGeometry();
        bgGeo.setAttribute(
          "position",
          new T.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3),
        );
        const bgMat = new T.ShaderMaterial({
          depthTest: false,
          depthWrite: false,
          uniforms: {
            uRes: { value: new T.Vector2(1, 1) },
            uTime: { value: 0 },
            uMouse: { value: new T.Vector2() },
            uScroll: { value: 0 },
          },
          vertexShader: `varying vec2 vUv;
void main(){vUv=position.xy*.5+.5;gl_Position=vec4(position.xy,.999,1.);}`,
          fragmentShader: `varying vec2 vUv;
uniform vec2 uRes,uMouse;uniform float uTime,uScroll;
float hash(vec2 p){return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5453);}
void main(){
  float asp=uRes.x/uRes.y;
  vec2 p=(vUv-.5)*vec2(asp,1.);
  float sc=min(uScroll,4.);
  vec3 col=mix(vec3(.016,.018,.022),vec3(.05,.054,.062),smoothstep(-.55,.6,vUv.y-.5));
  vec2 k=vec2(.62,.42)-uMouse*.05;k.y+=sc*.05;
  vec2 q=(p-k)*vec2(.8,1.25);
  col+=vec3(1.,.62,.3)*exp(-dot(q,q)*2.3)*.07;
  vec2 r=p-vec2(-.78,-.34)-uMouse*.03;
  col+=vec3(.28,.48,1.)*exp(-dot(r,r)*2.6)*.06;
  vec2 h=p-uMouse*.06;h.y+=sc*.05;
  col+=vec3(.34,.48,.78)*exp(-dot(h,h)*4.2)*.055;
  vec2 v=p-k;float ang=atan(v.y,v.x);
  float ray=pow(.5+.5*sin(ang*11.+uTime*.05+sin(ang*5.-uTime*.03)*1.5),3.);
  col+=vec3(1.,.72,.45)*ray*exp(-length(v)*1.5)*.03;
  col*=1.-smoothstep(.42,1.15,length(p*vec2(.92,1.1)))*.7;
  col+=(hash(gl_FragCoord.xy+fract(uTime)*91.)-.5)*.013;
  gl_FragColor=vec4(col,1.);
}`,
        });
        const bg = new T.Mesh(bgGeo, bgMat);
        bg.frustumCulled = false;
        bg.renderOrder = -10;
        sc.add(bg);

        /* --- GPU particle fluid --- */
        const N = innerWidth < 760 ? 9000 : 18000,
          seed = new Float32Array(N * 4);
        for (let i = 0; i < seed.length; i++) seed[i] = Math.random();
        const geo = new T.BufferGeometry();
        geo.setAttribute("position", new T.BufferAttribute(new Float32Array(N * 3), 3));
        geo.setAttribute("aSeed", new T.BufferAttribute(seed, 4));
        const pm = new T.ShaderMaterial({
          transparent: true,
          depthWrite: false,
          depthTest: false,
          blending: T.AdditiveBlending,
          uniforms: {
            uTime: { value: 0 },
            uDisp: { value: 0 },
            uScale: { value: 22 },
            uScl: { value: 1 },
            uFocus: { value: CAMZ },
            uAlpha: { value: 0.42 },
            uMouseW: { value: new T.Vector3(0, 0, 0) },
          },
          vertexShader: `attribute vec4 aSeed;
uniform float uTime,uDisp,uScale,uScl,uFocus,uAlpha;uniform vec3 uMouseW;
varying vec3 vCol;varying float vA;
vec3 mod289(vec3 x){return x-floor(x*(1./289.))*289.;}
vec4 mod289(vec4 x){return x-floor(x*(1./289.))*289.;}
vec4 permute(vec4 x){return mod289(((x*34.)+1.)*x);}
vec4 tis(vec4 r){return 1.79284291400159-.85373472095314*r;}
float snoise(vec3 v){
  const vec2 C=vec2(1./6.,1./3.);const vec4 D=vec4(0.,.5,1.,2.);
  vec3 i=floor(v+dot(v,C.yyy));vec3 x0=v-i+dot(i,C.xxx);
  vec3 g=step(x0.yzx,x0.xyz);vec3 l=1.-g;vec3 i1=min(g.xyz,l.zxy);vec3 i2=max(g.xyz,l.zxy);
  vec3 x1=x0-i1+C.xxx;vec3 x2=x0-i2+C.yyy;vec3 x3=x0-D.yyy;
  i=mod289(i);
  vec4 p=permute(permute(permute(i.z+vec4(0.,i1.z,i2.z,1.))+i.y+vec4(0.,i1.y,i2.y,1.))+i.x+vec4(0.,i1.x,i2.x,1.));
  float n_=.142857142857;vec3 ns=n_*D.wyz-D.xzx;
  vec4 j=p-49.*floor(p*ns.z*ns.z);
  vec4 x_=floor(j*ns.z);vec4 y_=floor(j-7.*x_);
  vec4 x=x_*ns.x+ns.yyyy;vec4 y=y_*ns.x+ns.yyyy;vec4 h=1.-abs(x)-abs(y);
  vec4 b0=vec4(x.xy,y.xy);vec4 b1=vec4(x.zw,y.zw);
  vec4 s0=floor(b0)*2.+1.;vec4 s1=floor(b1)*2.+1.;vec4 sh=-step(h,vec4(0.));
  vec4 a0=b0.xzyw+s0.xzyw*sh.xxyy;vec4 a1=b1.xzyw+s1.xzyw*sh.zzww;
  vec3 p0=vec3(a0.xy,h.x);vec3 p1=vec3(a0.zw,h.y);vec3 p2=vec3(a1.xy,h.z);vec3 p3=vec3(a1.zw,h.w);
  vec4 nr=tis(vec4(dot(p0,p0),dot(p1,p1),dot(p2,p2),dot(p3,p3)));
  p0*=nr.x;p1*=nr.y;p2*=nr.z;p3*=nr.w;
  vec4 m=max(.6-vec4(dot(x0,x0),dot(x1,x1),dot(x2,x2),dot(x3,x3)),0.);m=m*m;
  return 42.*dot(m*m,vec4(dot(p0,x0),dot(p1,x1),dot(p2,x2),dot(p3,x3)));
}
vec3 formPos(vec4 s,float t,float r1,float r2,float r3,float r4){
  float u=s.x*2.-1.;float a=s.y*6.2831853;
  float q=sqrt(max(1.-u*u,0.));
  vec3 dir=vec3(q*cos(a),u,q*sin(a));
  vec3 P;
  if(s.z<.72){
    float n=snoise(dir*1.25+vec3(0.,t*.11,t*.06));
    float n2=snoise(dir*2.9-vec3(t*.09,t*.04,0.));
    float R=2.0*(1.+.34*n+.09*n2);
    R*=mix(.62,1.,pow(r1,.6));
    P=dir*R;
  }else{
    float th=r1*6.2831853+t*(.10+.08*r2);
    vec3 rp=vec3(cos(th)*3.1,sin(th*2.+t*.35)*.55,sin(th)*3.1);
    rp+=vec3(snoise(rp*.7+vec3(t*.1,0.,0.)),snoise(rp*.7+vec3(7.,t*.12,0.)),snoise(rp*.7+vec3(0.,13.,t*.1)))*.45;
    rp+=(vec3(r2,r3,r4)-.5)*.35;
    float cz=cos(.45),sz=sin(.45);
    P=vec3(cz*rp.x-sz*rp.y,sz*rp.x+cz*rp.y,rp.z);
  }
  return P;
}
vec3 dispPos(float t,float r1,float r2,float r3,float r4){
  vec3 d=normalize(vec3(r1,r2,r3)*2.-1.+vec3(.001));
  d*=(2.5+7.5*pow(r4,.7))*vec3(1.9,1.,.8);
  d+=vec3(snoise(d*.22+vec3(t*.05,0.,0.)),snoise(d*.22+vec3(5.,t*.05,0.)),snoise(d*.22+vec3(0.,9.,t*.05)))*2.2;
  return d;
}
void main(){
  vec4 s=aSeed;float t=uTime;
  float r1=fract(s.x*91.7),r2=fract(s.y*53.3),r3=fract(s.z*27.1),r4=fract(s.w*71.9);
  bool dust=s.w<.1;
  vec3 F=formPos(s,t,r1,r2,r3,r4);
  vec3 Dp=dispPos(t,r1,r2,r3,r4);
  float delay=fract(s.x*7.13+s.y*3.7);
  float k=dust?1.:smoothstep(0.,1.,clamp((uDisp-delay*.4)/.6,0.,1.));
  vec3 P=mix(F,Dp,k);
  float arc=sin(3.14159265*k);
  vec3 w=P*.35;
  P+=vec3(snoise(w+vec3(t*.1,0.,0.)),snoise(w+vec3(0.,7.+t*.1,0.)),snoise(w+vec3(0.,0.,13.+t*.1)))*1.6*arc;
  float rr=length(P.xz);
  float ang=(.55*sin(t*.13)+k*1.9)*1.5/(1.+.3*rr)+t*.035;
  float ca=cos(ang),sa=sin(ang);
  P.xz=vec2(ca*P.x-sa*P.z,sa*P.x+ca*P.z);
  P*=uScl;
  P+=.05*vec3(snoise(P*.9+vec3(t*.3,s.x*20.,0.)),snoise(P*.9+vec3(3.,t*.3,s.y*20.)),snoise(P*.9+vec3(s.z*20.,5.,t*.3)));
  vec3 n=normalize(P+vec3(.0001));
  vec2 dm=P.xy-uMouseW.xy;float dl=length(dm);
  P.xy+=dm/(dl+.001)*exp(-dl*dl*.5)*.8;
  vec4 mv=modelViewMatrix*vec4(P,1.);
  gl_Position=projectionMatrix*mv;
  float dist=-mv.z;
  float base=dust?mix(.8,2.4,r2):mix(.55,2.0,pow(r3,3.));
  float coc=abs(dist-uFocus)/uFocus;
  gl_PointSize=clamp(base*(1.+coc*1.5)*uScale/max(dist,.5),1.,48.);
  vec3 V=normalize(cameraPosition-P);
  vec3 L=normalize(vec3(.65,.7,.5));
  float dif=max(dot(n,L),0.);
  float rim=pow(1.-max(dot(n,V),0.),2.5);
  vec3 cB=vec3(.42,.72,1.),cG=vec3(.64,1.,.30),cA=vec3(1.,.72,.34),cW=vec3(.9,.95,1.);
  vec3 col=mix(cB,cW,r2*.55);
  col=mix(col,cG,smoothstep(.8,.92,r1));
  col=mix(col,cA,smoothstep(.9,.97,r3)*.9);
  col=mix(col,cA,dif*.22*(1.-k));
  float lit=.35+.75*dif+.6*rim;
  lit=mix(lit,.75,k*.6);
  float tw=.8+.2*sin(t*(1.+r3*2.)+r1*40.);
  float alpha=uAlpha*lit*tw/(1.+coc*coc*4.);
  if(dust)alpha*=.55;
  vCol=col*(1.+rim*.4);
  vA=alpha;
}`,
          fragmentShader: `varying vec3 vCol;varying float vA;
void main(){
  float d=length(gl_PointCoord-.5)*2.;
  if(d>1.)discard;
  float a=pow(1.-d,2.);
  gl_FragColor=vec4(vCol,a*vA);
}`,
        });
        const pts = new T.Points(geo, pm);
        pts.frustumCulled = false;
        pts.renderOrder = 1;
        sc.add(pts);

        /* --- sizing --- */
        function rs() {
          const dpr = Math.min(devicePixelRatio || 1, 1.75),
            w = innerWidth,
            h = innerHeight,
            asp = w / h;
          ren.setPixelRatio(dpr);
          ren.setSize(w, h, false);
          cam.aspect = asp;
          cam.updateProjectionMatrix();
          bgMat.uniforms.uRes.value.set(w * dpr, h * dpr);
          pm.uniforms.uScale.value = (h * dpr * 22) / 1080;
          pm.uniforms.uScl.value = Math.min(1, 0.45 + asp * 0.45);
          if (rm) draw(0);
        }

        /* --- interaction: smoothed pointer parallax + scroll depth --- */
        let mx = 0,
          my = 0,
          sx = 0,
          sy = 0,
          ss = 0;
        addEventListener(
          "pointermove",
          (e) => {
            mx = (e.clientX / innerWidth - 0.5) * 2;
            my = -(e.clientY / innerHeight - 0.5) * 2;
          },
          { passive: true },
        );

        const CYCLE = 30,
          tHalf = Math.tan((FOV * Math.PI) / 360) * CAMZ;
        function draw(t) {
          const cyc = 0.5 - 0.5 * Math.cos((t / CYCLE) * 6.2831853 + Math.PI),
            e = Math.min(1, Math.max(0, (cyc - 0.12) / 0.76)),
            disp = rm ? 0 : e * e * (3 - 2 * e),
            tt = rm ? 8 : t,
            sp = Math.min(ss, 5) * 0.4;
          pm.uniforms.uTime.value = tt;
          pm.uniforms.uDisp.value = disp;
          bgMat.uniforms.uTime.value = tt;
          bgMat.uniforms.uMouse.value.set(sx, sy);
          bgMat.uniforms.uScroll.value = ss;
          cam.position.set(sx * 1.1, sy * 0.6 - sp, CAMZ);
          cam.lookAt(sx * 0.15, -sp, 0);
          pm.uniforms.uMouseW.value.set(
            sx * tHalf * cam.aspect,
            sy * tHalf - sp,
            0,
          );
          ren.render(sc, cam);
        }

        rs();
        addEventListener("resize", rs);
        if (rm) return;
        const t0 = performance.now();
        (function f() {
          requestAnimationFrame(f);
          if (document.hidden) return;
          sx += (mx - sx) * 0.05;
          sy += (my - sy) * 0.05;
          ss += (scrollY / innerHeight - ss) * 0.08;
          draw((performance.now() - t0) / 1000);
        })();
      })();

      
