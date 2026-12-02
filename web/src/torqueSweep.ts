export const TORQUE_SWEEP_DEFAULTS = {startNm:'0',stepNm:'0.1'};

export function dynoBudgetError(input:unknown) {
  if(!String(input??'').trim())return '';
  const value=Number(input);
  return !Number.isFinite(value) || value<.1 || value>20 || Math.abs(value*1000-Math.round(value*1000))>1e-6
    ? '测功母线预算为 0.1–20 A，分辨率 0.001 A' : '';
}

export function torqueSweepError(form, calibration: {minTargetNm?: number; maxTargetNm?: number}={}, capabilities?: {currentLoopMinA?:number; currentLoopMaxA?:number; dynoBusBudget?:boolean}) {
  const values=Object.fromEntries(Object.keys(TORQUE_SWEEP_DEFAULTS).map(key=>[key,Number(form[key])]));
  if(Object.keys(values).some(key=>String(form[key]??'').trim()===''||!Number.isFinite(values[key])))return '请填写完整、有限的测试参数。';
  const min=calibration.minTargetNm??0,max=calibration.maxTargetNm??99.9;
  if(values.startNm<min||values.startNm>max)return `起始力矩须在 ${min}–${max} N·m 范围内。`;
  if(values.stepNm<.01||values.stepNm>1)return '力矩步长为 0.01–1 N·m。';
  if(form.motorMode==='dyno' && String(form.busLimitA??'').trim()){
    if(!capabilities?.dynoBusBudget)return '当前驱动不支持显式测功母线预算';
    return dynoBudgetError(form.busLimitA);
  }
  return form.motorMode==='current_loop' ? currentTargetError(form.targetA,capabilities) : '';
}

export function currentTargetError(input:unknown, capabilities?: {currentLoopMinA?:number; currentLoopMaxA?:number; v4Current?:boolean}) {
  const value=Number(input);
  const minA=capabilities?.currentLoopMinA,maxA=capabilities?.currentLoopMaxA;
  if(!Number.isFinite(minA)||!Number.isFinite(maxA))return '等待读取驱动板电流范围。';
  if(String(input??'').trim()===''||!Number.isFinite(value)||value<minA||value>maxA)return `目标 Iq 为 ${minA} 至 ${maxA} A 峰值。${capabilities?.v4Current ? '已为相电流过流保护预留余量。' : ''}`;
  return '';
}

export function torqueSweepRequest(form, calibration: {maxTargetNm?: number}={}) {
  return {mode:'torque_sweep',motorMode:form.motorMode==='current_loop'?'current_loop':'dyno',
    targetA:form.motorMode==='current_loop'?Number(form.targetA):0,
    ...(form.motorMode==='dyno' && String(form.busLimitA??'').trim() ? {busLimitA:Number(form.busLimitA)} : {}),
    brake:{...Object.fromEntries(['startNm','stepNm'].map(key=>[key,Number(form[key])])),maxNm:calibration.maxTargetNm??99.9}};
}
