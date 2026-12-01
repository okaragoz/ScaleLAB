// Buiter et al. (2016) experiment 2: 1 cm quartz / 1 cm corundum / 1 cm quartz sand, wall 2.5 cm/h
const {VPWedge}=require('../tools/vpwedge.js');const fs=require('fs');
const [nx,ny,short,tag]=[+process.argv[2]||200,+process.argv[3]||40,+process.argv[4]||10,process.argv[5]||'b2'];
const q=n=>({name:n,rho:1560,eta:0,brittle:{phi:36,phiR:31,C:30}}),co={name:'Corundum',rho:1890,eta:0,brittle:{phi:36,phiR:31,C:30}};
const mats=[q('Quartz top'),co,q('Quartz base'),{name:'Air',rho:0,eta:1e4}];
const layers=[{mat:2,bottom:0,top:.01},{mat:1,bottom:.01,top:.02},{mat:0,bottom:.02,top:.03}];
const v=2.5/100/3600,bl={cells:1,phi:16,phiR:14,C:30};
const e=new VPWedge({W:+process.env.W||.4,H:+process.env.H||.08,nx,ny,v,materials:mats,airIndex:3,layers,etaMax:1e12,etaMin:1e4,wallSlip:'noslip',softenBy:'finite',baseLayer:bl,wallLayer:bl,picard:+process.env.PIC||12});
const t0=Date.now();const snaps=[];let next=0;
const snap=()=>({t:e.time,short:e.time*v*100,nx:e.nx,ny:e.ny,W:e.W,H:e.H,mx:Array.from(e.mx.slice(0,e.nm),x=>+x.toFixed(5)),my:Array.from(e.my.slice(0,e.nm),x=>+x.toFixed(5)),mm:Array.from(e.mm.slice(0,e.nm)).map(m=>m===3?5:m),mep:Array.from(e.mex.slice(0,e.nm),x=>+x.toFixed(3)),surf:Array.from(e.surface())});
while(e.time*v*100<short){e.step();const s=e.time*v*100;if(s>=next){next+=short/5;snaps.push(snap());console.log(`short ${s.toFixed(2)} cm steps ${e.steps} dt ${e.dt.toFixed(0)} s picard ${e.picardIts} nl ${e.nlChange.toFixed(3)} yield ${e.nYield} wall ${((Date.now()-t0)/1000).toFixed(0)} s`);}}
snaps.push(snap());fs.writeFileSync(`/tmp/vp_${tag}.json`,JSON.stringify(snaps));
// surface slope: line through the surface from the wall region to the wedge front
const s=e.surface(),dx=e.dx;let front=0;for(let i=0;i<e.nx;i++)if(s[i]>.031)front=i;
const xs=[],ys=[];for(let i=Math.round(.02/dx);i<=front;i++){xs.push(i*dx);ys.push(s[i]);}
const n=xs.length,mx=xs.reduce((a,b)=>a+b,0)/n,my=ys.reduce((a,b)=>a+b,0)/n;let sxy=0,sxx=0;for(let k=0;k<n;k++){sxy+=(xs[k]-mx)*(ys[k]-my);sxx+=(xs[k]-mx)**2;}
console.log('done',((Date.now()-t0)/1000).toFixed(0),'s | max height',(Math.max(...s)*100).toFixed(2),'cm | front at',(front*dx*100).toFixed(1),'cm | mean surface slope',(-Math.atan(sxy/sxx)*180/Math.PI).toFixed(1),'deg');
