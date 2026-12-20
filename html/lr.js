// Experimental KA9Q-Web mono SSB monitor. Version 2.92.10
(()=>{
if(window.ssbLR)return;
const cfg=window.ssbLR={mode:'OFF',threshold:58,hang:1200,depth:80,delay:150,tone:true,qrn:true};
let info='Waiting for Web Audio';
function processor(ctx){
 const rate=ctx.sampleRate, N=Math.round(rate*.04), hop=Math.round(rate*.01);
 const data=new Float32Array(N), ring=new Float32Array(Math.ceil(rate*.26));
 const win=data.map((_,i)=>.5-.5*Math.cos(2*Math.PI*i/N));
 const coeff=Array.from({length:100},(_,i)=>2*Math.cos(2*Math.PI*(300+25*i)/rate));
 const bands=[600,1000,1500,2000,2500,2800];
 let pos=0,ptr=0,tick=0,frames=0,g=1,hold=0,vote=0,last='',open=false;
 const history=[],env=[],base=new Float64Array(6);
 function detect(){
  const power=[],b=[0,0,0,0,0,0],x=new Float32Array(N);
  let peak=0,rms=0;
  for(let i=0;i<N;i++){let v=data[(pos+i)%N];x[i]=v*win[i];peak=Math.max(peak,v*v);rms+=v*v/N}
  let total=1e-18,logs=0,j=0;
  for(let k=0;k<100;k++){
   if(300+25*k>=bands[j])j++;
   let a=0,d=0,c=coeff[k];
   for(let i=0;i<N;i++){let z=x[i]+c*a-d;d=a;a=z}
   let p=Math.max(1e-18,a*a+d*d-c*a*d);
   b[j]+=p;total+=p;logs+=Math.log(p);power.push(p)
  }
  let top=power.indexOf(Math.max(...power)), line=power.slice(Math.max(0,top-2),top+3).reduce((a,v)=>a+v,0)/total;
  const flat=Math.exp(logs/100)*100/total;
  frames++;
  if(!open&&rms>1e-13){
   history.push(b);if(history.length>500)history.shift();
  }
  if(history.length<100){info='Calibrating · '+history.length+'%';return}
  if(!base[0]||frames%20===0)for(let i=0;i<6;i++)
   base[i]=history.map(v=>v[i]).sort((a,b)=>a-b)[Math.floor(history.length*.4)];
  const db=10*Math.log10(total/base.reduce((a,v)=>a+v)),level=b.map((v,i)=>10*Math.log10(v/base[i]));
  env.push(level);if(env.length>50)env.shift();
  const active=level.filter(v=>v>2.5).length;
  // Compare band envelopes 50 ms apart for speech-rate fluctuations.
  let mod=0;
  for(let i=5;i<env.length;i++)for(let k=0;k<6;k++)mod+=Math.abs(env[i][k]-env[i-5][k]);
  const clip=v=>Math.max(0,Math.min(1,v));
  mod=clip((mod/Math.max(1,6*(env.length-5))-1.7)/3);
  let shape=clip((.51-flat)/.38),occ=clip(active/3),sn=clip(db/8);
  let voice=.5*shape+.3*mod+.2*occ;
  let score=100*(cfg.mode==='SNR'?sn:cfg.mode==='VOICE'?voice:.3*sn+.2*shape+.3*mod+.2*occ);
  let ok=rms>1e-13&&!(cfg.tone&&line>.72)&&!(cfg.qrn&&peak>60*rms);
  vote=ok&&score>=cfg.threshold?Math.min(5,vote+1):Math.max(0,vote-2);
  if(vote>=5||(open&&ok&&score>=cfg.threshold-15)) {open=true;hold=cfg.hang}
  else if((hold-=10)<=0)open=false;
  info='R '+(open?'OPEN':'MUTED')+' · '+score.toFixed(0)+'/100 · Δ '+db.toFixed(1)+' dB · '+active+'/6 bands';
 }
 // ScriptProcessor supports plain HTTP LAN clients. One node per output context.
 const node=ctx.createScriptProcessor(rate<24000?256:1024,2,2);
 node.onaudioprocess=e=>{
  const l=e.inputBuffer.getChannelData(0),r=e.inputBuffer.getChannelData(1);
  const L=e.outputBuffer.getChannelData(0),R=e.outputBuffer.getChannelData(1);
  const select=document.getElementById('mode');
  const band=select?.selectedOptions[0]?.text.trim().toUpperCase()||'';
  const mode=/^(W?[UL]SB)\b/.test(band)?cfg.mode:'OFF';
  if(last!==mode+band){
   history.length=env.length=0;
   base.fill(0);data.fill(0);ring.fill(0);
   pos=ptr=tick=vote=hold=frames=0;open=false;last=mode+band;g=1;
  }
  if(mode==='OFF'){
   L.set(l);R.set(r);info='Stereo bypass';
   return;
  }
  const lag=Math.round(cfg.delay*rate/1000),floor=10**(-cfg.depth/20);
  for(let i=0;i<l.length;i++){
   // Both ears compare the same mono SSB signal, even when the input is panned.
   const sample=(l[i]+r[i])*Math.SQRT1_2;
   ring[ptr]=sample;data[pos]=sample;pos=(pos+1)%N;
   const read=(ptr+ring.length-lag)%ring.length,v=ring[read];ptr=(ptr+1)%ring.length;
   if(++tick>=hop){tick=0;detect()}
   g=open?Math.min(1,g+200/rate):Math.max(floor,g-1/(.03*rate));
   L[i]=v;R[i]=v*Math.max(floor,g);
  }
 };
 return node
}
cfg.attach=player=>{
 const ctx=player.audioCtx;
 try{
  const node=processor(ctx);
  node.connect(ctx.destination);
  player.gainNode.connect(node);
  player.lrNode=node;
 } catch(err){info=String(err);player.gainNode.connect(ctx.destination)}
};
function mount(){
 const button=document.getElementById('sq_button');
 if(!button)return;
 const host=document.createElement('aside');document.body.append(host);
 host.id='sq_controls';
 host.setAttribute('popover','auto');
 host.style.cssText='position:fixed;inset:auto;margin:0;padding:0;border:0;background:transparent;max-width:96vw';
 function place(){
  const b=button.getBoundingClientRect();
  host.style.left=Math.max(4,Math.min(innerWidth-host.offsetWidth-4,b.left))+'px';
  host.style.top=Math.max(4,Math.min(innerHeight-host.offsetHeight-4,b.top-host.offsetHeight-6))+'px';
 }
 host.addEventListener('toggle',place);
 window.addEventListener('resize',place);
 if(!('showPopover' in host)){
  host.hidden=true;host.style.zIndex=2147483647;
  button.onclick=()=>{host.hidden=!host.hidden;place()};
 }
 const root=host.attachShadow({mode:'open'});
 root.innerHTML=`<style>details{font:14px system-ui;background:#102433;color:white;padding:10px;border:1px solid #589695;border-radius:8px;max-height:75vh;overflow:auto}summary{cursor:pointer;color:#90ebda;font-weight:bold}label{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:9px}input{width:110px;accent-color:#4cceb9}output{min-width:60px;text-align:right}p{color:#f8d890;margin:10px 0 0}</style><details open><summary style="list-style:none;cursor:default">SSB · L open / R SQL</summary><label>Mode<select id="mode"><option>OFF</option><option>HYBRID</option><option>VOICE</option><option>SNR</option></select></label></details>`;
 const panel=root.querySelector('details');
 root.querySelector('summary').onclick=e=>e.preventDefault();
 root.querySelector('select').value=cfg.mode;
 root.querySelector('select').onchange=e=>cfg.mode=e.target.value;
 for(const [key,name,max,step,unit] of [['threshold','Threshold',100,1,''],['hang','Hang',3000,50,' ms'],['depth','Mute',80,1,' dB'],['delay','Look-ahead',250,10,' ms'],['tone','Reject tone'],['qrn','Reject impulse']]){
  let row=document.createElement('label');row.textContent=name;panel.append(row);
  let input=document.createElement('input'),out=document.createElement('output');row.append(input,out);
  if(max){Object.assign(input,{type:'range',min:0,max,step,value:cfg[key]});input.oninput=()=>{cfg[key]=+input.value;out.textContent=input.value+unit};input.oninput()}
  else{input.type='checkbox';input.checked=true;input.onchange=()=>cfg[key]=input.checked}
 }
 let status=document.createElement('p');panel.append(status);setInterval(()=>status.textContent=info,200)
}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',mount);else mount();
})();
