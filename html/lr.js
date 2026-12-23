// Experimental KA9Q-Web squelch and audio noise blanker.
(()=>{
if(window.ssbLR)return;
const preferenceKey='ka9q-web.audioProcessing';
const voiceModes=['HYBRID','VOICE','SNR'];
const defaults={mode:'OFF',voiceMode:'HYBRID',threshold:58,hang:1200,depth:80,delay:150,tone:true,qrn:true,
 nbEnabled:false,nbSensitivity:50,fmEnabled:false,fmThreshold:8,pauseRecordWhenSquelched:false};
const rangeLimits={threshold:[0,100,1],hang:[0,3000,50],depth:[0,80,1],delay:[0,250,10],
 nbSensitivity:[1,100,1],fmThreshold:[0,30,1]};
// Monitor is a temporary bypass and stays outside the saved preferences.
const cfg=window.ssbLR={...defaults,fmMonitor:false};

function loadPreferences() {
 try {
  const saved=JSON.parse(window.localStorage.getItem(preferenceKey));
  for (const [key, fallback] of Object.entries(defaults)) {
   const value=saved?.[key];
   if (typeof value!==typeof fallback) continue;
   if (key==='mode'&&value!=='OFF'&&!voiceModes.includes(value)) continue;
   if (key==='voiceMode'&&!voiceModes.includes(value)) continue;
   if (rangeLimits[key]) {
    const [min,max,step]=rangeLimits[key];
    if (!(value>=min&&value<=max&&(value-min)%step===0)) continue;
   }
   cfg[key]=value;
  }
 } catch {}
}

function savePreferences() {
 try {
  const saved={};
  for (const key of Object.keys(defaults)) saved[key]=cfg[key];
  window.localStorage.setItem(preferenceKey,JSON.stringify(saved));
 } catch {}
}

loadPreferences();
if (cfg.mode!=='OFF') cfg.voiceMode=cfg.mode;

let info='Waiting for Web Audio';
let repairedImpulses=0;
let voiceGateOpen=false;
let playbackPlayer=null;
cfg.setPauseRecordWhenSquelched=enabled=>{
 cfg.pauseRecordWhenSquelched=enabled;
 savePreferences();
 playbackPlayer?.syncRecordingPause();
};
const receiverMode=()=>document.getElementById('mode')?.value.toLowerCase()||'';
const supportsVoiceProcessing=mode=>/^(?:am|sam|w?[ul]sb)$/.test(mode);
const fmSignal={snr:NaN,frequency:null,receivedAt:-Infinity};
const fmHangMs=180, fmHysteresisDb=2, fmSignalTimeoutMs=3500;
let fmOpen=false, fmBelowSince=null;

function resetFmGate() {
 fmOpen=false;
 fmBelowSince=null;
}

function fmSignalIsFresh(now) {
 return !Number.isNaN(fmSignal.snr)&&now-fmSignal.receivedAt<=fmSignalTimeoutMs;
}

function fmSquelchState(now=performance.now()) {
 if(!cfg.fmEnabled) {
  resetFmGate();
  return 'Off';
 }
 if(!fmSignalIsFresh(now)) {
  resetFmGate();
  return cfg.fmMonitor?'Monitor':'Waiting for SNR';
 }
 if(fmSignal.snr>=cfg.fmThreshold)fmOpen=true;
 if(!fmOpen||fmSignal.snr>=cfg.fmThreshold-fmHysteresisDb) {
  fmBelowSince=null;
 } else {
  fmBelowSince??=now;
  if(now-fmBelowSince>=fmHangMs)fmOpen=false;
 }
 return cfg.fmMonitor?'Monitor':fmOpen?'Open':'Muted';
}

cfg.updateFmSignal=(snr=NaN,frequency=null)=>{
 const now=performance.now();
 if(frequency!==fmSignal.frequency||!fmSignalIsFresh(now))resetFmGate();
 Object.assign(fmSignal,{snr,frequency,receivedAt:now});
 fmSquelchState(now);
};

function noiseBlanker(rate) {
 // Allow enough look-ahead to decide whether the event is short and to find a clean endpoint.
 const maxWidth=Math.ceil(rate*.0025), lead=Math.ceil(rate*.00035), release=Math.ceil(rate*.00065);
 const delay=maxWidth+lead+release+1, size=delay+1;
 const cleanL=new Float32Array(size), cleanR=new Float32Array(size);
 const warmup=Math.ceil(rate*.04), silenceLimit=Math.ceil(rate*.005), smoothing=1/(rate*.008);
 let frame=0, start=-1, lastPeak=-1, baseline=0, envelope=0, previousL=0, previousR=0;
 let readyAt=warmup, silentFrames=0;

 function reset() {
  frame=baseline=envelope=previousL=previousR=repairedImpulses=0;
  start=lastPeak=-1;
  readyAt=warmup;
  silentFrames=0;
  cleanL.fill(0);
  cleanR.fill(0);
 }

 function process(left,right,threshold) {
  const index=frame%size;
  const slope=Math.max(Math.abs(left-previousL),Math.abs(right-previousR));
  const level=Math.max(Math.abs(left),Math.abs(right));
  const peakLevel=Math.max(level,Math.abs(previousL),Math.abs(previousR));
  previousL=left;
  previousR=right;
  cleanL[index]=left;
  cleanR[index]=right;

  // Playback can go digitally silent during startup or a stream gap. Let the
  // detector settle again when audio returns so it doesn't repair the onset.
  if(left===0&&right===0) {
   silentFrames++;
  } else {
   if(silentFrames>=silenceLimit)readyAt=frame+warmup;
   silentFrames=0;
  }

  const background=Math.max(.00012,baseline);
  const signalLevel=Math.max(.00012,envelope);
  // Limit how much a peak can raise the estimate used to spot the next one.
  baseline+=(Math.min(slope,3*background)-baseline)*smoothing;
  envelope+=(Math.min(level,3*signalLevel)-envelope)*smoothing;
  // A phase jump at a stream gap can have a steep edge at normal amplitude.
  if(frame>=readyAt&&slope>threshold*background&&(start>=0||peakLevel>2.5*signalLevel)) {
   if(start<0)start=frame;
   lastPeak=frame;
  } else if(start>=0&&frame-lastPeak>=release) {
   if(lastPeak-start<=maxWidth) {
    const before=start-lead, anchor=before%size, width=frame-before;
    const leftStart=cleanL[anchor], rightStart=cleanR[anchor];
    // Bridge the impulse between the two neighboring samples in each channel.
    for(let offset=1;offset<width;offset++) {
     const slot=(before+offset)%size, fraction=offset/width;
     cleanL[slot]=leftStart+(left-leftStart)*fraction;
     cleanR[slot]=rightStart+(right-rightStart)*fraction;
    }
    repairedImpulses++;
   }
   start=-1;
  }
  const output=(frame+size-delay)%size;
  frame++;
  return output;
 }

 return {reset,process,cleanL,cleanR};
}

function processor(player){
 const ctx=player.audioCtx;
 const rate=ctx.sampleRate, N=Math.round(rate*.04), hop=Math.round(rate*.01);
 const data=new Float32Array(N), leftRing=new Float32Array(Math.ceil(rate*.26));
 const rightRing=new Float32Array(leftRing.length);
 const win=data.map((_,i)=>.5-.5*Math.cos(2*Math.PI*i/N));
 const coeff=Array.from({length:100},(_,i)=>2*Math.cos(2*Math.PI*(300+25*i)/rate));
 const bands=[600,1000,1500,2000,2500,2800];
 let pos=0,ptr=0,tick=0,frames=0,g=1,hold=0,vote=0,lastMode='',lastReceiver='';
 const history=[],env=[],base=new Float64Array(6);
 const nb=noiseBlanker(rate);
 let nbActive=false;
 let fmGain=1;
 const fmFadeStep=1/(rate*.008);
 function detect(){
  const power=[],b=[0,0,0,0,0,0],x=new Float32Array(N);
  let peak=0,rms=0;
  // Remove DC from the analysis so the residual AM/SAM carrier does not affect it.
  let mean=0;
  for(let i=0;i<N;i++)mean+=data[i];
  mean/=N;
  for(let i=0;i<N;i++){const v=data[(pos+i)%N]-mean;x[i]=v*win[i];peak=Math.max(peak,v*v);rms+=v*v/N}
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
  if(!voiceGateOpen&&rms>1e-13){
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
  if(vote>=5||(voiceGateOpen&&ok&&score>=cfg.threshold-15)) {voiceGateOpen=true;hold=cfg.hang}
  else if((hold-=10)<=0)voiceGateOpen=false;
  info=(voiceGateOpen?'OPEN':'MUTED')+' · '+score.toFixed(0)+'/100 · Δ '+db.toFixed(1)+' dB · '+active+'/6 bands';
 }
 // ScriptProcessor supports plain HTTP LAN clients. One node per output context.
 const node=ctx.createScriptProcessor(rate<24000?256:1024,2,2);
 node.onaudioprocess=e=>{
  const l=e.inputBuffer.getChannelData(0),r=e.inputBuffer.getChannelData(1);
  const L=e.outputBuffer.getChannelData(0),R=e.outputBuffer.getChannelData(1);
  const receiver=receiverMode(), supported=supportsVoiceProcessing(receiver);
  const blanking=supported&&cfg.nbEnabled;
  const mode=supported?cfg.mode:'OFF';
  if(blanking!==nbActive||lastReceiver!==receiver) {
   nb.reset();
   nbActive=blanking;
  }
  if(lastMode!==mode||lastReceiver!==receiver){
   history.length=env.length=0;
   base.fill(0);data.fill(0);leftRing.fill(0);rightRing.fill(0);
   pos=ptr=tick=vote=hold=frames=0;voiceGateOpen=false;lastMode=mode;lastReceiver=receiver;g=1;
  }
  if(mode==='OFF')info='Voice Squelch off';
  const fmMuted=receiver==='fm'&&fmSquelchState()==='Muted';
  if(mode==='OFF')player.setSquelched(fmMuted);
  if(receiver==='fm') {
   if(fmMuted||fmGain<1) {
    for(let i=0;i<l.length;i++) {
     fmGain=fmMuted?Math.max(0,fmGain-fmFadeStep):Math.min(1,fmGain+fmFadeStep);
     L[i]=l[i]*fmGain;
     R[i]=r[i]*fmGain;
    }
    return;
   }
  } else {
   fmGain=1;
  }
  if(mode==='OFF'&&!blanking){
   L.set(l);R.set(r);
   return;
  }
  const lag=Math.round(cfg.delay*rate/1000),floor=10**(-cfg.depth/20);
  const threshold=18-.13*cfg.nbSensitivity;
  for(let i=0;i<l.length;i++){
   let left=l[i],right=r[i];
   if(blanking) {
    const read=nb.process(left,right,threshold);
    left=nb.cleanL[read];right=nb.cleanR[read];
   }
   if(mode==='OFF') {
    L[i]=left;R[i]=right;
    continue;
   }
   // Analyze one mix and keep the playback channels separate through the delay.
   data[pos]=(left+right)*Math.SQRT1_2;pos=(pos+1)%N;
   leftRing[ptr]=left;rightRing[ptr]=right;
   const read=(ptr+leftRing.length-lag)%leftRing.length;ptr=(ptr+1)%leftRing.length;
   if(++tick>=hop){tick=0;detect()}
   g=voiceGateOpen?Math.min(1,g+200/rate):Math.max(floor,g-1/(.03*rate));
   const gain=Math.max(floor,g);
   L[i]=leftRing[read]*gain;R[i]=rightRing[read]*gain;
  }
  if(mode!=='OFF')player.setSquelched(!voiceGateOpen);
 };
 return node
}
cfg.attach=player=>{
 const ctx=player.audioCtx;
 repairedImpulses=0;
 voiceGateOpen=false;
 playbackPlayer=null;
 try{
  const node=processor(player);
  node.connect(ctx.destination);
  player.gainNode.connect(node);
  player.lrNode=node;
  playbackPlayer=player;
 } catch(err){info=String(err);player.gainNode.connect(ctx.destination)}
};

function mountAudioPanels(meter, panels) {
 const nativePopover = typeof panels[0].panel.showPopover === 'function';
 const isOpen = ({ panel }) => nativePopover ? panel.matches(':popover-open') : !panel.hidden;

 function close({ panel, button }) {
  if (nativePopover) {
   panel.hidePopover();
  } else {
   panel.hidden = true;
   button.setAttribute('aria-expanded', 'false');
  }
 }

 function place(panel) {
  const rect = meter.getBoundingClientRect();
  if (!rect.width || !rect.height) return false;
  const viewportWidth = document.documentElement.clientWidth;
  const width = Math.min(Math.max(rect.width, 190), viewportWidth);
  const height = Math.min(rect.height, window.innerHeight);
  Object.assign(panel.style, {
   left: Math.max(0, Math.min(rect.right - width, viewportWidth - width)) + 'px',
   top: Math.max(0, Math.min(rect.top, window.innerHeight - height)) + 'px',
   width: width + 'px',
   height: height + 'px'
  });
  return true;
 }

 for (const popup of panels) {
  const { panel, button, focus } = popup;
  if (nativePopover) {
   panel.addEventListener('beforetoggle', event => {
    if (event.newState === 'open' && !place(panel)) event.preventDefault();
   });
   panel.addEventListener('toggle', event => {
    const open = event.newState === 'open';
    button.setAttribute('aria-expanded', String(open));
    if (open) focus();
   });
   continue;
  }

  close(popup);
  button.addEventListener('click', () => {
   const active = panels.find(isOpen);
   if (active) close(active);
   if (active === popup || !place(panel)) return;
   panel.hidden = false;
   button.setAttribute('aria-expanded', 'true');
   focus();
  });
  panel.querySelector('button[popovertargetaction="hide"]').addEventListener('click', () => {
   close(popup);
   button.focus({ preventScroll: true });
  });
 }
 if (!nativePopover) {
  document.addEventListener('keydown', event => {
   if (event.key !== 'Escape') return;
   const active = panels.find(isOpen);
   if (!active) return;
   close(active);
   active.button.focus({ preventScroll: true });
  });
  document.addEventListener('click', event => {
   const active = panels.find(isOpen);
   if (active && !active.panel.contains(event.target) && !active.button.contains(event.target)) close(active);
  });
 }

 function updatePosition() {
  for (const popup of panels) {
   if (isOpen(popup) && !place(popup.panel)) close(popup);
  }
 }
 window.addEventListener('resize', updatePosition);
 window.addEventListener('scroll', updatePosition);
 if (typeof ResizeObserver === 'function') {
  new ResizeObserver(updatePosition).observe(meter);
 }
}

function mount() {
 const sqButton = document.getElementById('sq_button');
 const nbButton = document.getElementById('nb_button');
 const sqPanel = document.getElementById('sq_controls');
 const nbPanel = document.getElementById('nb_controls');
 const meter = document.querySelector('.meter-panel');
 if (!sqButton || !nbButton || !sqPanel || !nbPanel || !meter) return;

 const audioButton = document.getElementById('audio_button');
 const sqPower = document.getElementById('sq-power');
 const sqEnabled = document.getElementById('sq-enabled');
 const sqOff = sqPower.querySelector('[value="off"]');
 const sqButtonState = document.getElementById('sq-button-state');
 const sqModeWarning = document.getElementById('sq-mode-warning');
 const settings = sqPanel.querySelector('.squelch-settings');
 const modeSelect = document.getElementById('squelch-mode');
 const status = document.getElementById('squelch-status');
 const voiceSection = document.getElementById('voice-squelch-section');
 const fmSection = document.getElementById('fm-squelch-section');
 const fmMonitor = document.getElementById('fm-squelch-monitor');
 const fmThreshold = document.getElementById('fm-squelch-threshold');
 const fmThresholdValue = document.getElementById('fm-squelch-value');
 const fmStatus = document.getElementById('fm-squelch-status');
 const nbPower = document.getElementById('nb-power');
 const nbEnabled = document.getElementById('nb-enabled');
 const nbOff = nbPower.querySelector('[value="off"]');
 const nbButtonState = document.getElementById('nb-button-state');
 const nbSensitivity = document.getElementById('nb-sensitivity');
 const nbValue = document.getElementById('nb-sensitivity-value');
 const nbStatus = document.getElementById('nb-status');

 mountAudioPanels(meter, [
  { panel: sqPanel, button: sqButton, focus: () => {
   updateSqControls();
   const target = sqEnabled.disabled ? document.getElementById('squelch-close') : sqPower.querySelector(':checked');
   target.focus({ preventScroll: true });
  } },
  { panel: nbPanel, button: nbButton, focus: () => {
   const target = nbEnabled.disabled ? document.getElementById('nb-close') : nbPower.querySelector(':checked');
   target.focus({ preventScroll: true });
  } }
 ]);

 function saveOnChange(control, event, update) {
  control.addEventListener(event, () => {
   update();
   savePreferences();
  });
 }

 modeSelect.value = cfg.voiceMode;
 saveOnChange(modeSelect, 'change', () => {
  cfg.voiceMode = modeSelect.value;
  if (cfg.mode !== 'OFF') cfg.mode = cfg.voiceMode;
  updateSqControls();
 });

 saveOnChange(sqPower, 'change', () => {
  const mode = receiverMode();
  if (mode === 'fm') {
   cfg.fmEnabled = sqEnabled.checked;
   if (!cfg.fmEnabled) cfg.fmMonitor = fmMonitor.checked = false;
  } else if (supportsVoiceProcessing(mode)) {
   cfg.mode = sqEnabled.checked ? cfg.voiceMode : 'OFF';
  }
  updateSqControls();
 });

 function updateSqControls() {
  const mode = receiverMode();
  const fm = mode === 'fm';
  const voice = supportsVoiceProcessing(mode);
  const now = performance.now();
  const fmState = fm ? fmSquelchState(now) : null;
  const enabled = fm ? cfg.fmEnabled : voice && cfg.mode !== 'OFF';
  const squelchEnabled = enabled && !(fm && cfg.fmMonitor);
  const gateOpen = fm ? fmState === 'Open' : voiceGateOpen;
  const playing = audioButton?.value === 'STOP' && playbackPlayer?.audioCtx?.state === 'running';
  const unmuted = squelchEnabled && gateOpen && playing;
  sqButton.classList.toggle('is-processing', squelchEnabled);
  sqButton.classList.toggle('is-unmuted', unmuted);
  let buttonState = enabled ? 'On' : 'Off';
  if (fmState === 'Monitor') buttonState = 'Monitor';
  else if (unmuted) buttonState = 'Open';
  else if (squelchEnabled && playing && (!fm || fmState === 'Muted')) buttonState = 'Muted';
  if (sqButtonState.textContent !== buttonState) sqButtonState.textContent = buttonState;
  const description = `Squelch ${buttonState.toLowerCase()}`;
  if (sqButton.getAttribute('aria-description') !== description) sqButton.setAttribute('aria-description', description);
  sqEnabled.disabled = sqOff.disabled = !(fm || voice);
  if (enabled) sqEnabled.checked = true;
  else sqOff.checked = true;
  sqModeWarning.hidden = fm || voice;
  fmSection.hidden = !fm;
  voiceSection.hidden = !voice;
  fmThreshold.disabled = fmMonitor.disabled = !cfg.fmEnabled;
  if (!fm) {
   cfg.fmMonitor = fmMonitor.checked = false;
   return;
  }
  const snr = fmSignal.snr === -Infinity ? '≤ 0 dB' : `${fmSignal.snr.toFixed(1)} dB`;
  const summary = fmSignalIsFresh(now) ? `${fmState} · SNR ${snr}` : fmState;
  if (fmStatus.textContent !== summary) fmStatus.textContent = summary;
 }

 function setFmControls() {
  cfg.fmMonitor = cfg.fmEnabled && fmMonitor.checked;
  cfg.fmThreshold = fmThreshold.valueAsNumber;
  fmThresholdValue.value = `${cfg.fmThreshold} dB`;
  updateSqControls();
 }

 fmMonitor.checked = cfg.fmMonitor;
 fmThreshold.value = cfg.fmThreshold;
 fmMonitor.addEventListener('change', setFmControls);
 saveOnChange(fmThreshold, 'input', setFmControls);
 setFmControls();

 function updateNbStatus() {
  const supported = supportsVoiceProcessing(receiverMode());
  const active = cfg.nbEnabled && supported;
  nbButton.classList.toggle('is-processing', active);
  const buttonState = active ? 'On' : cfg.nbEnabled ? 'Standby' : 'Off';
  if (nbButtonState.textContent !== buttonState) nbButtonState.textContent = buttonState;
  nbEnabled.disabled = nbOff.disabled = !supported;
  nbSensitivity.disabled = !active;
  const description = active ? 'Noise blanker active' : cfg.nbEnabled ? 'Unavailable in this mode' : 'Noise blanker off';
  if (nbButton.getAttribute('aria-description') !== description) nbButton.setAttribute('aria-description', description);
  const message = !supported ? 'Available in AM, SAM, USB and LSB' : !active ? 'Off' : `${repairedImpulses} repaired`;
  if (nbStatus.textContent !== message) nbStatus.textContent = message;
 }

 function updateNbControls() {
  cfg.nbEnabled = nbEnabled.checked;
  cfg.nbSensitivity = nbSensitivity.valueAsNumber;
  nbValue.value = nbSensitivity.value;
  updateNbStatus();
 }

 nbEnabled.checked = cfg.nbEnabled;
 nbSensitivity.value = cfg.nbSensitivity;
 saveOnChange(nbPower, 'change', updateNbControls);
 saveOnChange(nbSensitivity, 'input', updateNbControls);
 updateNbControls();

 const controls = [
  ['threshold', 'Threshold', ''],
  ['hang', 'Hang', ' ms'],
  ['depth', 'Mute', ' dB'],
  ['delay', 'Look-ahead', ' ms'],
  ['tone', 'Reject tone'],
  ['qrn', 'Reject impulse']
 ];
 for (const [key, name, unit] of controls) {
  const label = document.createElement('label');
  label.textContent = name;
  const input = document.createElement('input');
  label.append(input);
  if (!rangeLimits[key]) {
   input.type = 'checkbox';
   input.checked = cfg[key];
   saveOnChange(input, 'change', () => { cfg[key] = input.checked; });
  } else {
   const [min, max, step] = rangeLimits[key];
   label.className = 'squelch-range';
   Object.assign(input, { type: 'range', min, max, step, value: cfg[key] });
   const output = document.createElement('output');
   label.append(output);
   function updateValue() {
    cfg[key] = input.valueAsNumber;
    output.value = input.value + unit;
   }
   saveOnChange(input, 'input', updateValue);
   updateValue();
  }
  settings.append(label);
 }

 status.textContent = info;
 setInterval(() => {
  updateSqControls();
  updateNbStatus();
  if (status.textContent !== info) status.textContent = info;
 }, 200);
}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',mount);else mount();
})();
