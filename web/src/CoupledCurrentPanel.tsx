import type {CoupledCurrent} from '../../browser/control.ts';
import type {RunState} from '../../browser/types.ts';
type PanelCallbacks = {onRunState?: (state: RunState) => void; onMotorState?: (state: unknown) => void; onBrakeState?: (state: unknown) => void; onEvent?: (message: string) => void};
import {subscribeDevices} from './deviceStore.ts';
import {apiFetch,StopConfirmationError} from './apiClient.ts';
import React, {useEffect, useRef, useState} from 'react';
import ControlDialog from './ControlDialog.tsx';
import {isOutputPoint} from '../../browser/characteristic-points.ts';
import {TORQUE_SWEEP_DEFAULTS,currentTargetError,dynoBudgetError,torqueSweepError,torqueSweepRequest} from './torqueSweep.ts';

const DESKTOP=Boolean(globalThis.window?.inntorqueDesktop);
const KEY='motor-bench:torque-sweep:v3';
function savedForm(): Record<string, string> {
  try {
    const current=localStorage.getItem(KEY)||localStorage.getItem('motor-bench:torque-sweep:v2');
    const saved=JSON.parse(current||localStorage.getItem('motor-bench:torque-sweep:v1')||'{}');
    return {motorMode:['current_loop','torque','current_loop_sweep'].includes(saved.motorMode)?saved.motorMode:'dyno',targetA:String(saved.targetA??0),targetNm:String(saved.targetNm??0),...Object.fromEntries(Object.entries(TORQUE_SWEEP_DEFAULTS).map(([key,value])=>[key,
      key==='startNm'&&!current?'0':String(saved?.[key]??value)]))};
  } catch {return {...TORQUE_SWEEP_DEFAULTS,motorMode:'dyno',targetA:'0',targetNm:'0'};}
}
const show=(value,digits=3)=>Number.isFinite(value)?value.toFixed(digits):'—';
const phases={idle:'未运行',checking:'检查设备',ramping:'空载升速',awaiting_load:'待确认空载转速',loading:'阶梯加载',stopping:'两路停机确认中',stopped:'已结束'};

function CoupledCurrentPanel({token,bridgeReady,sensorConnected,missingDevices,outputSpeedRpm,motorSupplyOn,onMotorState,onBrakeState,onEvent,onRunState}) {
  const [form,setForm]=useState(savedForm),[status,setStatus]=useState<Partial<ReturnType<CoupledCurrent['status']>>>({run:{},motor:{},brake:{}});
  const [busy,setBusy]=useState(false),[error,setError]=useState('');
  const [fixedNm,setFixedNm]=useState('');
  const [busLimitA,setBusLimitA]=useState('');
  const [brakePending,setBrakePending]=useState(false);
  const [pauseRequested,setPauseRequested]=useState(false);
  const intent=useRef(0),pending=useRef(0),stopPending=useRef(false),motorStopPending=useRef(false),ended=useRef(null);
  const callbacks=useRef<PanelCallbacks>({});callbacks.current={onMotorState,onBrakeState,onEvent,onRunState};
  function apply(data) {
    setStatus(previous=>({...previous,...data}));
    if(data.run)callbacks.current.onRunState?.(data.run);
    if(data.motor)callbacks.current.onMotorState(data.motor);
    if(data.brake?.device)callbacks.current.onBrakeState(data.brake.device);
    if(data.run?.id&&!data.run.running&&ended.current!==data.run.id) {
      ended.current=data.run.id;
      callbacks.current.onEvent(`力矩测试结束：${data.run.reason||'任务结束'}；${data.run.stopConfirmed===true?'两路输出关闭已确认':data.run.stopConfirmed===false?'存在未确认关闭的输出':'未开启输出'}`);
    }
  }
  const applyRef=useRef(apply);applyRef.current=apply;
  useEffect(()=>{try{localStorage.setItem(KEY,JSON.stringify(form));}catch{}},[form]);
  useEffect(()=>subscribeDevices(state=>{
    if(pending.current)return;
    const data=state.routes?.['/api/coupled-current/status'];
    if(data)applyRef.current(state.streamOnline===false?{...data,motor:{connected:false}}:data);
  }),[]);
  const run=status.run||{}, motorRun=status.motor?.run||{};
  const supported=status.capabilities?.fullIqRamp===true;
  const independentRunning=!!(motorRun.running&&motorRun.independent);
  const selectedMode=run.running?(run.motorMode==='current_loop'?'current_loop_sweep':'dyno')
    :independentRunning?motorRun.mode:form.motorMode;
  const torque=selectedMode==='torque', independent=selectedMode==='current_loop'||torque, maximum=selectedMode==='dyno';
  const caps=status.motor?.snapshot?.capabilities;
  const budgetSelectable=maximum && caps?.dynoBusBudget===true;
  const budgetError=budgetSelectable?dynoBudgetError(busLimitA):'';
  useEffect(()=>{setBusLimitA('');},[status.motor?.snapshot?.deviceUid]);
  const sweepForm={...form,motorMode:maximum?'dyno':'current_loop',busLimitA:budgetSelectable?busLimitA:''};
  const targetKey=torque?'targetNm':'targetA', targetLabel=torque?'目标力矩 / N·m':'目标 Iq / A 峰值';
  const torqueLimit=caps?.torqueLimitNm;
  const torqueTarget=Number(form.targetNm);
  const invalid=torque?(torqueLimit==null?'等待读取驱动板力矩范围。'
    :!form.targetNm.trim()||!Number.isFinite(torqueTarget)||Math.abs(torqueTarget)>torqueLimit?`目标力矩为 −${torqueLimit} 至 ${torqueLimit} N·m。`:'')
    :independent?currentTargetError(form.targetA,caps):torqueSweepError(sweepForm,status.torqueCalibration,caps);
  const otherOutput=!run.running && (status.brake?.run?.running || motorRun.running);
  const safetyBlocked=status.safety?.blocked || run.stopConfirmed===false;
  const canAdjustTarget=independent?independentRunning&&motorRun.phase==='running':!maximum&&run.running&&!run.loadRequested;
  const blockedReason=!bridgeReady?'通信桥未连接。':!independent&&!supported?'通信服务尚未支持新版流程。'
    :status.safety?.stopping||run.phase==='stopping'?'正在确认输出关闭，请等待。'
    :safetyBlocked?'输出关闭未确认，请先重试停止。'
    :!independent&&otherOutput?'请先关闭独立电机或制动输出。'
    :!motorSupplyOn?'电机电源输出关闭，请先手动开启电机电源。'
    :!status.motor?.connected?`电机通信未就绪：${status.motor?.error||'请连接电机并等待新鲜反馈。'}`
    :!run.running&&!motorRun.running&&status.motor?.snapshot?.startBlockReason?status.motor.snapshot.startBlockReason
    :!caps?.[maximum?'dyno':torque?'torque':'currentLoop']?'驱动板未声明所选控制模式的完整能力。'
    :!independent&&!status.brake?.device?.connected?'制动电源未连接。'
    :!independent&&!sensorConnected?'扭矩传感器未连接。':'';
  const elapsed=run.loadStartedAt!=null ? (run.measurementEndedAt!=null?run.measurementEndedAt-run.loadStartedAt:run.loadElapsedS) : run.elapsed;
  const ready=!blockedReason && (independent||!missingDevices);
  const canLoad=!independent&&ready&&run.running&&!run.loadRequested&&run.mode==='torque_sweep'&&run.phase==='awaiting_load';
  async function action(name,{pause=false}={}) {
    const clickedAt = Date.now() / 1000;
    const motorOnly=name.startsWith('motor-');
    const localStop=name==='motor-stop';
    const stopping=name==='stop'||localStop;
    if(pending.current&&!stopping)return;
    if(stopping&&stopPending.current || localStop&&motorStopPending.current)return;
    if(!stopping&&name!=='load'&&invalid){setError(invalid);return;}
    if(name==='load'&&!canLoad)return;
    if(name==='stop')stopPending.current=true;
    if(localStop)motorStopPending.current=true;
    const currentIntent=++intent.current;
    if(name==='start')setPauseRequested(false);
    if(name==='stop'){
      setPauseRequested(pause);
      setStatus(previous=>({...previous,run:{...previous.run,phase:'stopping',stopConfirmed:null}}));
    }
    pending.current++;setBusy(true);setError('');
    try {
      if(!token.current||!['load','stop'].includes(name)){
        const response=await apiFetch('/api/health',{cache:'no-store',signal:AbortSignal.timeout(3000)});
        if(!response.ok)throw new Error('通信桥不可用');
        token.current=(await response.json()).token;
      }
      if(currentIntent!==intent.current)return;
      const route=motorOnly?(name==='motor-stop'?'stop-output':name.slice(6)):name;
      const target={[targetKey]:Number(form[targetKey])};
      const body=name==='motor-start'?{mode:selectedMode,...target}
        :name==='start'?torqueSweepRequest(sweepForm,status.torqueCalibration)
        :name==='load'?{id:run.id,clickedAt}
        :route==='target'?{id:motorOnly?motorRun.id:run.id,...target}:{};
      const response=await apiFetch(`/api/${motorOnly?'motor-current':'coupled-current'}/${route}`,{method:'POST',
        headers:{'Content-Type':'application/json','X-MotorBench-Token':token.current},
        body:JSON.stringify(body),signal:AbortSignal.timeout(15000)});
      const data=await response.json();
      if(currentIntent!==intent.current)return;
      if(!response.ok)throw new Error(data.error||(motorOnly?'电机操作失败':'力矩测试操作失败'));
      if(localStop&&data.run?.stopConfirmed!==true)throw new Error('电机输出关闭未确认');
      applyRef.current(motorOnly?{motor:data}:data);
      if(name==='motor-start')callbacks.current.onEvent(torque?'已请求启动力矩模式':'已请求启动独立电流环');
      if(name==='motor-stop')callbacks.current.onEvent('电机停止输出已确认');
      if(name==='start'){
        callbacks.current.onEvent(`启动${data.run?.motorMode==='dyno'?'测功模式':'电流环模式'}，电流参考由驱动平滑拉升；制动保持零励磁。`);
      }
      if(route==='target')callbacks.current.onEvent(torque?`目标力矩已设置为 ${data.run.targetNm} N·m`:`电流环目标 Iq 已设置为 ${form.targetA} A`);
      if(name==='load')callbacks.current.onEvent(`开始力矩加载：起点 ${form.startNm} N·m，步长 ${form.stepNm} N·m，结束目标 ${run.torqueConfig?.maxNm??'—'} N·m`);
      if(name==='stop'&&pause&&data.run?.stopConfirmed===true)callbacks.current.onEvent('满转已暂停：电机输出关闭已确认，制动未加载；再次测试需重新启动①。');
    }catch(failure){
      if(currentIntent!==intent.current)return;
      if(failure instanceof StopConfirmationError)setStatus(previous=>({...previous,safety:failure.safety}));
      else setError(failure.message);
    }
    finally{pending.current--;setBusy(pending.current>0);if(name==='stop')stopPending.current=false;if(localStop)motorStopPending.current=false;}
  }
  async function fixedOutput(on:boolean) {
    setBrakePending(true);setError('');
    try {
      const health=await apiFetch('/api/health',{cache:'no-store',signal:AbortSignal.timeout(3000)});
      if(!health.ok)throw new Error('通信桥不可用');
      token.current=(await health.json()).token;
      const response=await apiFetch('/api/brake-current/fixed-output',{method:'POST',
        headers:{'Content-Type':'application/json','X-MotorBench-Token':token.current},
        body:JSON.stringify(on?{on,targetNm:Number(fixedNm)}:{on}),signal:AbortSignal.timeout(15000)});
      const data=await response.json();
      if(!response.ok)throw new Error(data.error||'制动电源操作失败');
      setStatus(previous=>({...previous,brake:data}));
      callbacks.current.onBrakeState?.(data.device);
    }catch(failure){setError(failure.message);}
    finally{setBrakePending(false);}
  }
  async function clearFault() {
    if(pending.current)return;
    const currentIntent=++intent.current;
    pending.current++;setBusy(true);setError('');
    try {
      const health=await apiFetch('/api/health',{cache:'no-store',signal:AbortSignal.timeout(3000)});
      if(!health.ok)throw new Error('通信桥不可用');
      token.current=(await health.json()).token;
      const response=await apiFetch('/api/motor-current/clear-fault',{method:'POST',
        headers:{'Content-Type':'application/json','X-MotorBench-Token':token.current},
        body:'{}',signal:AbortSignal.timeout(10000)});
      const data=await response.json();
      if(currentIntent!==intent.current)return;
      if(!response.ok)throw new Error(data.error||'清除故障失败');
      setStatus(previous=>({...previous,motor:data}));
      callbacks.current.onMotorState?.(data);
      callbacks.current.onEvent('已请求清除电机故障，设备状态已读回。');
    }catch(failure){if(currentIntent===intent.current)setError(failure.message);}
    finally{pending.current--;setBusy(pending.current>0);}
  }
  const field=(key,label,min,max,step)=><label key={key}>{label}<input aria-label={label} type="number" value={run.running ? run.torqueConfig?.[key] ?? form[key] : form[key]} min={min} max={max} step={step}
    disabled={busy||run.running} onChange={event=>setForm(previous=>({...previous,[key]:event.target.value}))}/></label>;
  const brake=status.brake?.device,amp=brake?.connected?brake.snapshot?.measured?.[1]/10**Number(brake.config?.currentDecimals??3):null;
  const fixed = status.brake?.run?.mode==='fixed_torque';
  const fixedOn = fixed && status.brake.run.running;
  const brakeOn = !!(brake?.snapshot?.status & 128);
  const fixedMin = status.torqueCalibration?.fixedMinTargetNm;
  const fixedLimit = status.torqueCalibration?.maxTargetNm;
  const fixedReferenceMin = status.torqueCalibration?.referenceMinNm;
  const fixedTarget = Number(fixedNm);
  const validFixedTarget = Number.isFinite(fixedTarget) && fixedTarget>=fixedMin && fixedTarget<=fixedLimit;
  const lowEstimate = fixedOn && status.brake.run.targetNm<fixedReferenceMin;
  const brakeCommandsLocked = brakePending||busy&&!independent||!bridgeReady||run.running||run.phase==='stopping'||status.safety?.stopping||
    (status.brake?.run?.running && !fixed);
  const notices = [
    run.recordingError && {text:'记录异常：'+run.recordingError,alert:true},
    error && {text:error,alert:true},
    status.safety?.stopping && {text:'正在确认输出关闭。',alert:false},
    !status.safety?.stopping&&run.stopConfirmed===false && {text:'两路关闭未全部确认：'+(run.stopErrors||[]).join('；')+'。请重试停止。',alert:true},
    status.safety?.blocked&&!status.safety?.stopping&&run.stopConfirmed!==false && {text:[status.safety.reason,...(status.safety.errors||[])].filter(Boolean).join('；'),alert:true},
    independent&&motorRun.reason&&{text:'电机停止：'+motorRun.reason,alert:true},
    !independent&&missingDevices && {text:'待连接：'+missingDevices,alert:false},
    !run.running&&invalid&&invalid!==budgetError && {text:invalid,alert:true},
    !independent&&!supported && {text:'通信服务尚未就绪。',alert:false},
    !run.running&&(independent||supported)&&!error&&!invalid&&!safetyBlocked&&(independent||!missingDevices)&&blockedReason && {text:blockedReason,alert:false},
    !independent&&run.reason && {text:'结束原因：'+run.reason,alert:false},
    !independent&&run.stopConfirmed===true && {text:pauseRequested?'电机已暂停，制动未加载。':'电机与制动输出关闭均已确认',alert:false},
  ].filter(Boolean);
  const points=run.characteristicPoints?.filter(isOutputPoint) || [];
  const advanced=<dl className="bench-diagnostics">
    <dt>轴端扭矩</dt><dd>{show(run.measuredNm)} N·m</dd>
    <dt>制动器励磁电流 · 设定</dt><dd>{show(run.brakeCurrentA)} A</dd>
    <dt>制动器励磁电流 · 回读</dt><dd>{show(amp)} A</dd>
    {run.recordingId&&<><dt>记录编号</dt><dd>{run.recordingId}</dd></>}
  </dl>;
  const noticeList = notices.map((notice,index)=><p key={index} className={notice.alert?'hw-inline-error':'hw-readback'}>{notice.text}</p>);
  return <section className="panel coupled-current-panel" aria-label="电机模式与力矩加载测试">
    <div className="control-title"><h2>电机控制 / 力矩加载</h2></div>
    <div className="hw-output-actions coupled-stage-actions">
      <button className="button primary" disabled={busy||run.running||motorRun.running||!ready||!!invalid}
        onClick={()=>action(independent?'motor-start':'start')}>{torque?'启动力矩模式':independent?'启动电流环':maximum?'① 启动测功模式':'① 启动电流环测功'}</button>
      {independent
        ? <button className="button danger" disabled={stopPending.current||motorStopPending.current||!bridgeReady||!(independentRunning||busy||motorRun.stopConfirmed===false)}
          onClick={()=>action('motor-stop')}>停止电机输出</button>
        : <button className="button primary" disabled={busy||!canLoad} onClick={()=>action('load')}>② 开启力矩输出</button>}
      <button className="button danger" disabled={stopPending.current||!bridgeReady} onClick={()=>action('stop')}>停止两路输出</button>
      {globalThis.INNTORQUE_BROWSER_DIRECT && status.motor?.connected && status.motor?.snapshot?.motor?.fault &&
        <button className="button" disabled={busy||run.running||motorRun.running||status.brake?.run?.running||status.safety?.stopping||status.safety?.blocked||run.stopConfirmed===false||motorRun.stopConfirmed===false||status.motor.snapshot.motor.output_on!==false||!(status.motor.snapshot.motor.age_s>=0 && status.motor.snapshot.motor.age_s<=1)}
          onClick={clearFault}>{busy?'正在清除故障…':'清除故障'}</button>}
    </div>
    {notices.length>0&&<div className="coupled-notices">
      {DESKTOP?<><p className={notices[0].alert?'hw-inline-error':'hw-readback'} role={notices[0].alert?'alert':'status'} title={notices[0].text}>{notices[0].text}</p>
        {(notices.length>1||notices[0].alert||run.reason)&&<ControlDialog label="状态详情">{noticeList}</ControlDialog>}</>:noticeList}
    </div>}
    <div className="coupled-device coupled-motor">
      <div className="coupled-device-title"><strong>{torque?'力矩模式设置':independent?'电流环设置':'① 电机空载准备'}</strong></div>
      <label className="coupled-mode">电机输出模式<select aria-label="电机输出模式" disabled={busy||run.running||motorRun.running} value={selectedMode} onChange={event=>setForm(previous=>({...previous,motorMode:event.target.value}))}>
        <option value="dyno">测功模式</option><option value="current_loop">电流环模式</option><option value="torque">力矩模式</option><option value="current_loop_sweep">电流环阶梯测功</option></select></label>
      {budgetSelectable&&<div className="coupled-current-target"><label>测功母线预算 / A<input type="number" min={.1} max={20} step={.001} placeholder="驱动板默认"
        aria-invalid={!!budgetError} aria-describedby={budgetError?'dyno-budget-error':undefined}
        value={busLimitA} disabled={busy||run.running} onChange={event=>setBusLimitA(event.target.value)}/></label></div>}
      {budgetError&&<p id="dyno-budget-error" className="hw-inline-error" role="alert">{budgetError}</p>}
      {!maximum&&<div className="coupled-current-target"><label>{targetLabel}<input aria-label={targetLabel} type="number"
        min={torque?(torqueLimit==null?undefined:-torqueLimit):caps?.currentLoopMinA??undefined} max={(torque?torqueLimit:caps?.currentLoopMaxA)??undefined}
        step={torque ? 0.001 : 0.01} value={form[targetKey]} disabled={busy||!!run.loadRequested} onChange={event=>setForm(previous=>({...previous,[targetKey]:event.target.value}))}/></label>
        <button className="button" disabled={busy||!canAdjustTarget||!!invalid||(independent&&!ready)} onClick={()=>action(independent?'motor-target':'target')}>{torque?'应用力矩':'应用电流'}</button></div>}
      <div className="hw-output-actions coupled-motor-actions">
        {DESKTOP?<ControlDialog label="诊断读数">{advanced}</ControlDialog>:<details className="coupled-help"><summary>诊断读数</summary>{advanced}</details>}{!independent&&<button className="button danger" disabled={busy||stopPending.current||!bridgeReady||!run.running||run.mode!=='torque_sweep'||run.loadRequested||!['checking','ramping','awaiting_load'].includes(run.phase)}
        onClick={()=>action('stop',{pause:true})}>暂停电机输出</button>}</div>
    </div>
    {!independent&&<div className="coupled-device coupled-brake">
      <div className="coupled-device-title"><strong>② 制动力矩阶梯 · 固定 2 s</strong></div>
      <div className="hw-form-grid coupled-load-fields">{field('startNm','起始力矩 N·m',0,status.torqueCalibration?.maxTargetNm??99.9,.1)}{field('stepNm','力矩步长 N·m',.01,1,.01)}</div>
      {run.loadStartedAt!=null && <dl className="stage-progress">
        <div><dt>{run.running?'当前设定':'结束设定'}</dt><dd>{show(run.targetNm,2)} N·m</dd></div>
        <div><dt>最近完成</dt><dd>{show(points.at(-1)?.torque,2)} N·m</dd></div>
        <div><dt>已生成</dt><dd>{points.length} 点</dd></div>
      </dl>}
    </div>}
    <div className="coupled-device fixed-brake">
      <div className="manual-output-controls">
        <label>固定制动力矩 N·m<input type="number" aria-label="固定制动力矩 N·m" min={fixedMin} max={fixedLimit} step={.01}
          value={fixedOn?status.brake.run.targetNm??'':fixedNm} onChange={event=>setFixedNm(event.target.value)}
          disabled={brakeCommandsLocked||fixedOn}/></label>
        <button className="button" disabled={brakeCommandsLocked||!brake?.connected||status.safety?.blocked||fixedOn||brakeOn||
          !validFixedTarget} onClick={()=>fixedOutput(true)}>开启制动</button>
        <button className="button" disabled={brakeCommandsLocked||!brake?.connected||!(fixedOn||brakeOn||status.brake?.run?.stopConfirmed===false)}
          onClick={()=>fixedOutput(false)}>关闭制动</button>
      </div>
      {!fixedOn && fixedNm.trim() && Number.isFinite(fixedMin) && !validFixedTarget &&
        <p className="hw-inline-error">请输入 {fixedMin}–{fixedLimit} N·m</p>}
      {fixedOn && <p className="hw-readback">制动已开启{Number.isFinite(status.brake.run.targetA)?` · ${show(status.brake.run.targetA)} A`:''}
        {lowEstimate?'（低力矩估算）':''}</p>}
    </div>
    {torque && independentRunning && <p className="run-status" role="status">
      {motorRun.phase==='starting'?'正在启动力矩模式':'力矩模式运行中'} · 目标 {show(motorRun.targetNm)} N·m
    </p>}
    {run.running && <p className="run-status" role="status">{run.stopConfirmation?.state==='confirming'
      ? `保持制动 · 零速确认 ${show(run.stopConfirmation.durationS,1)} / 5 s`
      : `${phases[run.phase]||'运行中'} · ${Math.max(0,elapsed||0).toFixed(1)} s`}
      {run.loadStartedAt==null && Number.isFinite(outputSpeedRpm) && ` · ${show(outputSpeedRpm,1)} rpm`}</p>}
  </section>;
}
export default React.memo(CoupledCurrentPanel);
