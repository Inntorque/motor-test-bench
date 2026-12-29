// InnTorQue 0x09B7: firmware/motor_profiles.json, host/scripts/motor_link.py.
export const modeNames = {speed:'速度模式', current:'电流模式', mit:'MIT 模式', mit_cycle:'循环 MIT 模式'} as const;
export const modeStates = {speed:9, current:11, mit:16, mit_cycle:21} as const;
export type MotorMode = keyof typeof modeNames;
export type MotorTarget =
  | {mode:'speed'; targetRpm:number}
  | {mode:'current'; targetA:number}
  | {mode:'mit'; speedRpm:number; limitNm:number; direction:number; positionDeg:number}
  | {mode:'mit_cycle'; speedRpm:number; limitNm:number; aDeg:number; bDeg:number};
export type FocCommand = readonly [action:number, value:number];
export interface FocAddress {board:number; model:number; gearbox:number}

export function isMotorMode(mode:unknown): mode is MotorMode {
  return typeof mode==='string' && Object.hasOwn(modeNames,mode);
}

const profiles = [
  {board:13,model:5014,gearbox:0,ratio:1,efficiency:1,rpm:3276.7,iq:5.37,trip:18,nm:0.5,revision:0x0000},
  {board:13,model:5014,gearbox:1,ratio:8.5,efficiency:1,rpm:3276.7,iq:5.37,trip:18,nm:0.5,revision:0x0000},
  {board:50,model:5014,gearbox:2,ratio:30,efficiency:1,rpm:3276.7,iq:5.37,trip:7,nm:0.5,revision:0x09ac},
  {board:13,model:7010,gearbox:0,ratio:1,efficiency:1,rpm:3000,iq:10,trip:7,nm:0.7,revision:0x0000},
  {board:70,model:7010,gearbox:2,ratio:30,efficiency:1,rpm:2500,iq:6.15,trip:7,nm:0.67,revision:0x09ac},
  {board:13,model:6910,gearbox:0,ratio:1,efficiency:1,rpm:1500,iq:20,trip:24,nm:0.9,revision:0x09aa},
  {board:13,model:6910,gearbox:1,ratio:8.35,efficiency:1,rpm:1500,iq:20,trip:24,nm:0.9,revision:0x09ab},
  {board:13,model:8513,gearbox:0,ratio:1,efficiency:1,rpm:3000,iq:15.5,trip:18,nm:1.78,revision:0x0000},
  {board:13,model:8513,gearbox:1,ratio:8.5,efficiency:1,rpm:3000,iq:15.5,trip:18,nm:1.78,revision:0x0000},
];

export function focLimits(address:FocAddress, version:number) {
  const p=profiles.find(p=>p.board===address.board && p.model===address.model && p.gearbox===address.gearbox);
  if (!p || version<p.revision) return null;
  return {
    ratio:p.ratio, speedRpm:Math.floor(p.rpm*10/p.ratio+1e-9)/10,
    currentA:Math.min(p.iq,(p.trip*1000-300)/1000), tripA:p.trip,
    torqueNm:Math.round(p.nm*p.ratio*p.efficiency*1000)/1000,
    shortest:version>=0x099d, cycle:p.board===13 && version>=0x09b0,
  };
}
export type FocLimits = NonNullable<ReturnType<typeof focLimits>>;

function scaled(n:number, name:string, min:number, max:number, scale:number) {
  const value=Math.round(n*scale);
  if (!Number.isFinite(n) || n<min || n>max || Math.abs(n*scale-value)>1e-7 || value< -32768 || value>32767)
    throw new Error(`${name} 范围 ${min}～${max}，步长 ${1/scale}`);
  return value;
}

export function modeCommands(target:MotorTarget, limits:FocLimits, update:boolean):FocCommand[] {
  const {mode}=target;
  if (mode==='speed') return [[update?4:3,scaled(target.targetRpm,'输出轴转速 rpm',-limits.speedRpm,limits.speedRpm,10)]];
  if (mode==='current') return [[update?9:8,scaled(target.targetA,'目标 Iq (A)',-limits.currentA,limits.currentA,1000)]];
  if (mode!=='mit' && mode!=='mit_cycle') throw new Error('不支持的电机模式');
  const torque=scaled(target.limitNm,'限矩 (N·m)',mode==='mit'?0:.001,limits.torqueNm,1000);
  const speed=scaled(target.speedRpm,'移速 rpm',.1,limits.speedRpm,10);
  if (mode==='mit') {
    if (![1,-1,2].includes(target.direction)) throw new Error('请选择 MIT 方向');
    if (target.direction===2 && !limits.shortest) throw new Error('最短路径需要 0x099D 或更新固件');
    return [[14,torque],[15,speed],[16,target.direction],[update?18:17,scaled(target.positionDeg,'目标角度 (°)',0,360,10)]];
  }
  if (!limits.cycle) throw new Error('循环 MIT 需要 G455 固件 0x09B0 或更新版本');
  const a=scaled(target.aDeg,'端点 A (°)',-359.9,359.9,10);
  const b=scaled(target.bDeg,'端点 B (°)',-359.9,359.9,10);
  if (Math.abs(a-b)<3 || Math.abs(a-b)>=3600) throw new Error('两端点间距须为 0.3～359.9°');
  return [[14,torque],[15,speed],[44,a],[update?46:45,b]];
}

export function requireZero(mode:MotorMode, flags:number) {
  if (mode==='mit_cycle' && (flags&0x8d)!==0x8d) throw new Error('循环 MIT 需要本次上电后手动置零');
  if (mode==='mit' && (flags&0x85)!==0x85) throw new Error('MIT 需要手动置零');
}
