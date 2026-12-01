// ScaleLAB brittle engine: 2D incompressible Stokes on a staggered grid (velocity + pressure),
// augmented-Lagrangian pressure with a banded Cholesky direct solver, markers for materials,
// Drucker–Prager yield with the solution pressure, linear strain softening, sticky air with
// free-surface stabilisation. Kinematics in the frame of the backstop wall: the wall at x = 0 is fixed,
// the base and the right side move towards it at -v (equivalent to a wall pushing at +v over a fixed base).
// Units SI. y points up.
(function(root){
'use strict';
const clamp=(v,a,b)=>v<a?a:v>b?b:v;

class BandChol{
 constructor(N,b){this.N=N;this.b=b;this.w=b+1;this.a=new Float64Array(N*(b+1));}
 // lower band storage: a[i*w + (i-j)] = K(i,j), j in [i-b, i]
 clear(){this.a.fill(0);}
 add(i,j,v){if(j>i){const t=i;i=j;j=t;}this.a[i*this.w+(i-j)]+=v;}
 factor(){
  const {N,b,w,a}=this;
  for(let i=0;i<N;i++){
   const j0=Math.max(0,i-b),ri=i*w;
   for(let j=j0;j<=i;j++){
    const rj=j*w;let s=a[ri+(i-j)];
    const k0=Math.max(j0,j-b);
    // sum_k L(i,k) L(j,k), k in [k0, j-1]
    let ii=ri+(i-k0),jj=rj+(j-k0);
    for(let k=k0;k<j;k++,ii--,jj--)s-=a[ii]*a[jj];
    if(i===j){if(!(s>0))s=1e-300;a[ri]=Math.sqrt(s);}else a[ri+(i-j)]=s/a[rj];
   }
  }
 }
 solve(r,x){
  const {N,b,w,a}=this;const y=x;
  for(let i=0;i<N;i++){let s=r[i];const k0=Math.max(0,i-b),ri=i*w;for(let k=k0;k<i;k++)s-=a[ri+(i-k)]*y[k];y[i]=s/a[ri];}
  for(let i=N-1;i>=0;i--){let s=y[i];const k1=Math.min(N-1,i+b);for(let k=i+1;k<=k1;k++)s-=a[k*w+(k-i)]*y[k];y[i]=s/a[i*w];}
  return y;
 }
}

class VPWedge{
 constructor(p){
  this.p=p;const {W,H}=p;
  this.nx=p.nx;this.ny=p.ny;this.dx=W/this.nx;this.dy=H/this.ny;
  this.W=W;this.H=H;this.g=p.g??9.81;this.v=p.v;
  this.mats=p.materials;this.air=p.airIndex;
  this.etaMin=p.etaMin??1e2;this.etaMax=p.etaMax??1e9;this.kappa=p.kappa??1e4;
  const {nx,ny}=this;this.nc=nx*ny;this.bw=2*ny+1;this.N=nx*(2*ny+1)+ny;
  this.chol=new BandChol(this.N,this.bw);
  this.fixed=new Uint8Array(this.N);this.fval=new Float64Array(this.N);
  this.u=new Float64Array(this.N);this.rhs=new Float64Array(this.N);this.tmp=new Float64Array(this.N);
  this.P=new Float64Array(this.nc);this.eta=new Float64Array(this.nc);this.etaV=new Float64Array(this.nc);this.rho=new Float64Array(this.nc);
  this.etaN=new Float64Array((nx+1)*(ny+1));this.eII=new Float64Array(this.nc);this.tII=new Float64Array(this.nc);this.epr=new Float64Array(this.nc);
  this.yielding=new Uint8Array(this.nc);this.phiC=new Float64Array(this.nc);this.CC=new Float64Array(this.nc);this.brit=new Float64Array(this.nc);this.epC=new Float64Array(this.nc);
  this.exy=new Float64Array((nx+1)*(ny+1));this.eNc=new Float64Array(this.nc);this.etaNprev=new Float64Array((nx+1)*(ny+1));
  this.time=0;this.steps=0;this.dtPrev=0;
  this.setBC();this.seedMarkers();this.solve();
 }
 vxI(i,j){return i*(2*this.ny+1)+j;}
 vyI(i,j){return i*(2*this.ny+1)+this.ny+j;}
 setBC(){
  const {nx,ny,v}=this,f=this.fixed,fv=this.fval;f.fill(0);fv.fill(0);
  for(let j=0;j<ny;j++){f[this.vxI(0,j)]=1;fv[this.vxI(0,j)]=0;f[this.vxI(nx,j)]=1;fv[this.vxI(nx,j)]=-v;}
  const vout=v*this.H/this.W;
  for(let i=0;i<nx;i++){f[this.vyI(i,0)]=1;fv[this.vyI(i,0)]=0;f[this.vyI(i,ny)]=1;fv[this.vyI(i,ny)]=vout;}
  for(let k=0;k<this.N;k++)if(f[k])this.u[k]=fv[k];
 }
 // ---------- markers ----------
 layerAt(y){for(const L of this.p.layers)if(y>=L.bottom&&y<L.top)return L.mat;return this.air;}
 seedMarkers(){
  const {nx,ny,dx,dy}=this,m=this.p.markersPerCellDim??4,n=nx*ny*m*m;
  this.mx=new Float64Array(n*2);this.my=new Float64Array(n*2);this.mm=new Int16Array(n*2);this.mep=new Float64Array(n*2);this.mex=new Float64Array(n*2);this.nm=0;
  let r=12345;const rnd=()=>((r=(r*16807)%2147483647)/2147483647);this.rnd=rnd;
  for(let j=0;j<ny*m;j++)for(let i=0;i<nx*m;i++){const x=(i+.25+.5*rnd())*dx/m,y=(j+.25+.5*rnd())*dy/m;this.addMarker(x,y);}
  this.mDens=m*m/(dx*dy);
 }
 addMarker(x,y){
  if(this.nm>=this.mx.length){const grow=a=>{const b=new a.constructor(a.length*2);b.set(a);return b;};this.mx=grow(this.mx);this.my=grow(this.my);this.mm=grow(this.mm);this.mep=grow(this.mep);this.mex=grow(this.mex);}
  const k=this.nm++;this.mx[k]=x;this.my[k]=y;this.mm[k]=this.layerAt(y);this.mep[k]=0;this.mex[k]=0;
 }
 project(){
  // marker -> cell properties
  const {nx,ny,dx,dy,mats,nc}=this,nm=mats.length;
  const cnt=new Float64Array(nc*nm),epS=new Float64Array(nc),epN=new Float64Array(nc),byFinite=this.p.softenBy==='finite';
  for(let k=0;k<this.nm;k++){const i=Math.floor(this.mx[k]/dx),j=Math.floor(this.my[k]/dy);if(i<0||j<0||i>=nx||j>=ny)continue;const c=j*nx+i,m=this.mm[k];cnt[c*nm+m]++;if(mats[m].brittle){epS[c]+=byFinite?this.mex[k]:this.mep[k];epN[c]++;}}
  this.frac=cnt;
  for(let c=0;c<nc;c++){
   let t=0;for(let m=0;m<nm;m++)t+=cnt[c*nm+m];
   if(t===0){cnt[c*nm+this.air]=1;t=1;}
   let lr=0,rh=0,bw=0,ph=0,ph2=0,C=0,C2=0,e1=0,e2=0;
   for(let m=0;m<nm;m++){const f=cnt[c*nm+m]/t;if(!f)continue;const M=mats[m];rh+=f*M.rho;
    if(M.brittle){bw+=f;ph+=f*M.brittle.phi;ph2+=f*(M.brittle.phiR??M.brittle.phi);C+=f*M.brittle.C;C2+=f*(M.brittle.CR??M.brittle.C);e1+=f*(M.brittle.e1??.5);e2+=f*(M.brittle.e2??1);lr+=f*Math.log(this.etaMax);}
    else lr+=f*Math.log(M.eta);}
   this.rho[c]=rh;this.etaV[c]=Math.exp(lr);this.brit[c]=bw;
   const ep=epN[c]?epS[c]/epN[c]:0;this.epC[c]=ep;
   if(bw>0){ph/=bw;ph2/=bw;C/=bw;C2/=bw;e1/=bw;e2/=bw;const s=clamp((ep-e1)/Math.max(e2-e1,1e-9),0,1);this.phiC[c]=(ph+(ph2-ph)*s)*Math.PI/180;this.CC[c]=C+(C2-C)*s;}
   else{this.phiC[c]=0;this.CC[c]=0;}
   // frictional boundary layers along the base and the backstop (Buiter et al. 2016 approach)
   const i=c%nx,j=(c/nx)|0,B=(j<(this.p.baseLayer?.cells??0))?this.p.baseLayer:(i<(this.p.wallLayer?.cells??0)&&bw>.5)?this.p.wallLayer:null;
   if(B&&bw>.5){const s=clamp((ep-(B.e1??.5))/Math.max((B.e2??1)-(B.e1??.5),1e-9),0,1);this.phiC[c]=(B.phi+((B.phiR??B.phi)-B.phi)*s)*Math.PI/180;this.CC[c]=B.C;}
  }
 }
 // ---------- assembly ----------
 assemble(){
  const {nx,ny,dx,dy,chol,fixed:f,fval:fv,rhs,eta,etaN,rho,g}=this,A=dx*dy;
  chol.clear();rhs.fill(0);
  const add=(w,idx,co,c0)=>{ // w*(sum co_k v_k + c0)^2 / 2 energy -> K += w co co^T, rhs -= w c0 co
   let c=c0;for(let a=0;a<idx.length;a++)if(f[idx[a]])c+=co[a]*fv[idx[a]];
   for(let a=0;a<idx.length;a++){const p=idx[a];if(f[p])continue;rhs[p]-=w*c*co[a];for(let b=0;b<=a;b++){const q=idx[b];if(f[q])continue;chol.add(p,q,w*co[a]*co[b]);}}
  };
  const ix=1/dx,iy=1/dy;
  // cell terms: normal strain rates + penalty
  for(let j=0;j<ny;j++)for(let i=0;i<nx;i++){const c=j*nx+i,e=eta[c],lam=this.kappa*e;
   const a=this.vxI(i,j),b=this.vxI(i+1,j),cy=this.vyI(i,j),d=this.vyI(i,j+1);
   add(2*e*A,[a,b],[-ix,ix],0);add(2*e*A,[cy,d],[-iy,iy],0);add(lam*A,[a,b,cy,d],[-ix,ix,-iy,iy],0);
   // pressure: rhs += A P bdiv
   const P=this.P[c];if(!f[a])rhs[a]+=A*P*(-ix);if(!f[b])rhs[b]+=A*P*ix;if(!f[cy])rhs[cy]+=A*P*(-iy);if(!f[d])rhs[d]+=A*P*iy;
  }
  // node terms: shear strain rate
  const v=this.v;
  for(let j=0;j<=ny;j++)for(let i=0;i<=nx;i++){
   const en=etaN[j*(nx+1)+i];
   const left=i===0,right=i===nx,bot=j===0,top=j===ny;
   if((left||right)&&(bot||top))continue;
   if(top)continue; // free slip top
   if(left&&this.p.wallSlip!=='noslip')continue; // free-slip backstop
   if(bot){ // no-slip conveyor base: dvx/dy = (vx - vbase)/(dy/2), dvy/dx = 0
    add(en*A/2,[this.vxI(i,0)],[2*iy],2*iy*v);continue;}
   if(left){add(en*A/2,[this.vyI(0,j)],[2*ix],0);continue;}
   if(right){add(en*A/2,[this.vyI(nx-1,j)],[-2*ix],0);continue;}
   add(en*A,[this.vxI(i,j-1),this.vxI(i,j),this.vyI(i-1,j),this.vyI(i,j)],[-iy,iy,-ix,ix],0);
  }
  // gravity on vy faces, plus free-surface stabilisation (stable density steps only)
  const th=this.p.fssa??.5,dtS=this.dtPrev;
  for(let j=1;j<ny;j++)for(let i=0;i<nx;i++){const k=this.vyI(i,j);if(f[k])continue;const r0=rho[(j-1)*nx+i],r1=rho[j*nx+i];
   rhs[k]-=A*.5*(r0+r1)*g;
   if(th>0&&dtS>0&&r0>r1)chol.add(k,k,A*th*dtS*g*(r0-r1)/dy);}
  for(let k=0;k<this.N;k++)if(f[k]){chol.add(k,k,1);rhs[k]=fv[k];}
 }
 divC(c,i,j){const u=this.u;return (u[this.vxI(i+1,j)]-u[this.vxI(i,j)])/this.dx+(u[this.vyI(i,j+1)]-u[this.vyI(i,j)])/this.dy;}
 strain(){
  const {nx,ny,dx,dy,u}=this,v=this.v;
  // shear at nodes
  for(let j=0;j<=ny;j++)for(let i=0;i<=nx;i++){let gm=0;
   if(j>0&&j<ny&&i>0&&i<nx)gm=(u[this.vxI(i,j)]-u[this.vxI(i,j-1)])/dy+(u[this.vyI(i,j)]-u[this.vyI(i-1,j)])/dx;
   else if(j===0&&i>0&&i<nx)gm=2*(u[this.vxI(i,0)]+v)/dy;
   this.exy[j*(nx+1)+i]=gm/2;}
  for(let j=0;j<ny;j++)for(let i=0;i<nx;i++){const c=j*nx+i;
   const exx=(u[this.vxI(i+1,j)]-u[this.vxI(i,j)])/dx,eyy=(u[this.vyI(i,j+1)]-u[this.vyI(i,j)])/dy,d=(exx+eyy)/2;
   const n=nx+1,e2=(this.exy[j*n+i]**2+this.exy[j*n+i+1]**2+this.exy[(j+1)*n+i]**2+this.exy[(j+1)*n+i+1]**2)/4;
   this.eNc[c]=.5*((exx-d)**2+(eyy-d)**2);this.eII[c]=Math.sqrt(this.eNc[c]+e2)+1e-30;}
  this.haveStrain=true;
 }
 linearSolve(){
  this.assemble();this.chol.factor();
  const {nx,ny}=this;
  for(let it=0;it<(this.p.alIters??4);it++){
   if(it>0){this.assembleRHSOnly();}
   this.chol.solve(this.rhs,this.tmp);this.u.set(this.tmp);
   let dmax=0;for(let j=0;j<ny;j++)for(let i=0;i<nx;i++){const c=j*nx+i,dv=this.divC(c,i,j);this.P[c]-=this.kappa*this.eta[c]*dv;dmax=Math.max(dmax,Math.abs(dv));}
   this.divMax=dmax;
   // pressure relative to the open air at the top of the box
   {let s=0;for(let i=0;i<nx;i++)s+=this.P[(ny-1)*nx+i];s/=nx;for(let c=0;c<this.nc;c++)this.P[c]-=s;}
  }
 }
 assembleRHSOnly(){
  // rebuild rhs only (pressure changed): same as assemble without matrix
  const {nx,ny,dx,dy,fixed:f,fval:fv,rhs,rho,g}=this,A=dx*dy,ix=1/dx,iy=1/dy;rhs.fill(0);
  const add=(w,idx,co,c0)=>{let c=c0;for(let a=0;a<idx.length;a++)if(f[idx[a]])c+=co[a]*fv[idx[a]];for(let a=0;a<idx.length;a++){const p=idx[a];if(!f[p])rhs[p]-=w*c*co[a];}};
  for(let j=0;j<ny;j++)for(let i=0;i<nx;i++){const c=j*nx+i,e=this.eta[c],lam=this.kappa*e;const a=this.vxI(i,j),b=this.vxI(i+1,j),cy=this.vyI(i,j),d=this.vyI(i,j+1);
   add(2*e*A,[a,b],[-ix,ix],0);add(2*e*A,[cy,d],[-iy,iy],0);add(lam*A,[a,b,cy,d],[-ix,ix,-iy,iy],0);
   const P=this.P[c];if(!f[a])rhs[a]+=A*P*(-ix);if(!f[b])rhs[b]+=A*P*ix;if(!f[cy])rhs[cy]+=A*P*(-iy);if(!f[d])rhs[d]+=A*P*iy;}
  const v=this.v;
  for(let j=0;j<=ny;j++)for(let i=0;i<=nx;i++){const en=this.etaN[j*(nx+1)+i];const left=i===0,right=i===nx,bot=j===0,top=j===ny;
   if((left||right)&&(bot||top))continue;if(top)continue;if(left&&this.p.wallSlip!=='noslip')continue;
   if(bot){add(en*A/2,[this.vxI(i,0)],[2*iy],2*iy*v);continue;}
   if(left){add(en*A/2,[this.vyI(0,j)],[2*ix],0);continue;}
   if(right){add(en*A/2,[this.vyI(nx-1,j)],[-2*ix],0);continue;}
   add(en*A,[this.vxI(i,j-1),this.vxI(i,j),this.vyI(i-1,j),this.vyI(i,j)],[-iy,iy,-ix,ix],0);}
  for(let j=1;j<ny;j++)for(let i=0;i<nx;i++){const k=this.vyI(i,j);if(f[k])continue;rhs[k]-=A*.5*(rho[(j-1)*nx+i]+rho[j*nx+i])*g;}
  for(let k=0;k<this.N;k++)if(f[k])rhs[k]=fv[k];
 }
 nodeEta(relax){
  // node viscosity: mean of the four cells, then capped by the yield stress evaluated at the node itself,
  // so shear bands are not stiffened by unyielded neighbours
  const {nx,ny,eta}=this,n=nx+1,useCap=this.haveStrain&&this.p.nodeYield!==false;
  for(let j=0;j<=ny;j++)for(let i=0;i<=nx;i++){let s=0,k=0,P=0,b=0,ph=0,C=0,en=0;
   for(let q=0;q<4;q++){const a=i-1+(q&1),bb=j-1+(q>>1);if(a<0||bb<0||a>=nx||bb>=ny)continue;const c=bb*nx+a;s+=Math.log(this.etaV[c]>eta[c]?eta[c]:this.etaV[c]);
    s+=0;k++;P+=this.P[c];b+=this.brit[c];ph+=this.phiC[c];C+=this.CC[c];en+=this.eNc[c];}
   let e=Math.exp(s/k);
   if(useCap&&b/k>.5){const ex=this.exy[j*n+i],eII=Math.sqrt(en/k+ex*ex)+1e-30,Pn=Math.max(P/k,0),ty=(C/k)*Math.cos(ph/k)+Pn*Math.sin(ph/k),ec=Math.max(ty/(2*eII),this.etaMin);
    let ev=0;for(let q=0;q<4;q++){const a=i-1+(q&1),bb=j-1+(q>>1);if(a<0||bb<0||a>=nx||bb>=ny)continue;ev+=Math.log(this.etaV[bb*nx+a]);}ev=Math.exp(ev/k);
    const tgt=Math.min(ev,ec),old=this.etaNprev[j*n+i]||tgt;e=Math.exp(Math.log(old)+(relax??1)*(Math.log(tgt)-Math.log(old)));}
   this.etaN[j*n+i]=e;this.etaNprev[j*n+i]=e;}
 }
 // viscosity with Drucker–Prager cap from the current pressure and strain rate
 updateEta(relax){
  const {nc}=this;let ch=0,ny=0;
  for(let c=0;c<nc;c++){
   let e=this.etaV[c];this.yielding[c]=0;
   if(this.brit[c]>.5){const P=Math.max(this.P[c],0),ty=this.CC[c]*Math.cos(this.phiC[c])+P*Math.sin(this.phiC[c]),ep=ty/(2*this.eII[c]);
    if(ep<e){e=Math.max(ep,this.etaMin);this.yielding[c]=1;ny++;}}
   const old=this.eta[c]||e,nw=Math.exp(Math.log(old)+relax*(Math.log(e)-Math.log(old)));
   ch=Math.max(ch,Math.abs(Math.log(nw/old)));this.eta[c]=nw;
  }
  this.nYield=ny;return ch;
 }
 solve(){
  this.project();
  // start from previous effective viscosity where available
  if(!this.eta[0]){for(let c=0;c<this.nc;c++)this.eta[c]=this.etaV[c];}
  else for(let c=0;c<this.nc;c++)if(!(this.brit[c]>.5))this.eta[c]=this.etaV[c];else this.eta[c]=Math.min(this.eta[c],this.etaV[c]);
  const maxIt=this.p.picard??12;let ch=1;this.picardIts=0;
  for(let it=0;it<maxIt;it++){
   this.nodeEta(it<2?1:.7);this.linearSolve();this.strain();this.picardIts++;
   ch=this.updateEta(it<2?1:.7);
   if(ch<(this.p.picardTol??0.02)&&it>1)break;
  }
  this.nodeEta(.7);this.linearSolve();this.strain();this.nlChange=ch;
  // stresses and plastic strain rate
  for(let c=0;c<this.nc;c++){this.tII[c]=2*this.eta[c]*this.eII[c];this.epr[c]=this.yielding[c]?Math.max(0,this.eII[c]-this.tII[c]/(2*this.etaV[c])):0;}
  return true;
 }
 velAt(x,y){
  const {nx,ny,dx,dy,u}=this;
  // vx: nodes at (i dx, (j+.5)dy)
  let fx=clamp(x/dx,0,nx),fy=clamp(y/dy-.5,0,ny-1);let i=Math.min(Math.floor(fx),nx-1),j=Math.min(Math.floor(fy),ny-2);if(j<0)j=0;
  let a=fx-i,b=fy-j;if(ny<2){b=0;}
  const vx=(1-a)*(1-b)*u[this.vxI(i,j)]+a*(1-b)*u[this.vxI(i+1,j)]+(1-a)*b*u[this.vxI(i,Math.min(j+1,ny-1))]+a*b*u[this.vxI(i+1,Math.min(j+1,ny-1))];
  fx=clamp(x/dx-.5,0,nx-1);fy=clamp(y/dy,0,ny);i=Math.min(Math.floor(fx),nx-2);if(i<0)i=0;j=Math.min(Math.floor(fy),ny-1);a=fx-i;b=fy-j;
  const vy=(1-a)*(1-b)*u[this.vyI(i,j)]+a*(1-b)*u[this.vyI(Math.min(i+1,nx-1),j)]+(1-a)*b*u[this.vyI(i,j+1)]+a*b*u[this.vyI(Math.min(i+1,nx-1),j+1)];
  return [vx,vy];
 }
 step(){
  const {nx,ny,dx,dy}=this;
  let vm=1e-30;for(let k=0;k<this.N;k++)vm=Math.max(vm,Math.abs(this.u[k]));
  let dt=(this.p.cfl??.5)*Math.min(dx,dy)/vm;if(this.dtPrev>0)dt=Math.min(dt,1.25*this.dtPrev);if(this.p.dtMax)dt=Math.min(dt,this.p.dtMax);
  // plastic strain on markers (cell values) and RK2 advection
  for(let k=0;k<this.nm;k++){const i=Math.floor(this.mx[k]/dx),j=Math.floor(this.my[k]/dy);if(i>=0&&j>=0&&i<nx&&j<ny){const c=j*nx+i;if(this.mats[this.mm[k]].brittle)this.mep[k]+=this.epr[c]*dt;this.mex[k]+=this.eII[c]*dt;}}
  for(let k=0;k<this.nm;k++){const x=this.mx[k],y=this.my[k];const [u1,v1]=this.velAt(x,y);const [u2,v2]=this.velAt(x+.5*dt*u1,y+.5*dt*v1);this.mx[k]=x+dt*u2;this.my[k]=y+dt*v2;}
  // remove markers that left; inject new material at the right boundary
  let w=0;for(let k=0;k<this.nm;k++){const x=this.mx[k],y=this.my[k];if(x<0||x>=this.W||y<0||y>=this.H)continue;if(w!==k){this.mx[w]=x;this.my[w]=y;this.mm[w]=this.mm[k];this.mep[w]=this.mep[k];this.mex[w]=this.mex[k];}w++;}this.nm=w;
  const strip=this.v*dt,nAdd=Math.round(this.mDens*strip*this.H);
  for(let q=0;q<nAdd;q++)this.addMarker(this.W-strip*this.rnd(),this.H*this.rnd());
  this.time+=dt;this.steps++;this.dtPrev=dt;this.dt=dt;
  return this.solve();
 }
 surface(){ // top of non-air material per cell column (m)
  const {nx,dx}=this,s=new Float64Array(nx).fill(0);
  for(let k=0;k<this.nm;k++){if(this.mm[k]===this.air)continue;const i=Math.floor(this.mx[k]/dx);if(i>=0&&i<nx&&this.my[k]>s[i])s[i]=this.my[k];}
  return s;
 }
}
const api={VPWedge,BandChol};
if(typeof module!=='undefined'&&module.exports)module.exports=api;else root.ScaleLABBrittle=api;
})(typeof window!=='undefined'?window:globalThis);
