import {useEffect,useRef,useState} from 'react';
import {isMotorMode,modeCommands,modeNames,requireZero,type MotorMode,type MotorTarget} from '../../browser/foc-modes.ts';
import type {CurrentMotor} from '../../browser/motor-control.ts';
import type {CoupledCurrent} from '../../browser/control.ts';
import {isOutputPoint} from '../../browser/characteristic-points.ts';
import type {RunState} from '../../browser/types.ts';
import {Icon} from './BenchPlots.tsx';
import {apiFetch,StopConfirmationError} from './apiClient.ts';
import {subscribeDevices} from './deviceStore.ts';

interface Props {
  draft:ReturnType<typeof useControlDraft>;
  token:{current:string};
  bridgeReady:boolean;
  motorSupplyOn:boolean;
  sensorConnected:boolean;
  onRunState:(run:RunState)=>void;
  onEvent:(message:string)=>void;
}
type Status=Omit<ReturnType<CoupledCurrent['status']>,'motor'> & {motor:ReturnType<CurrentMotor['status']>};
const defaults={targetRpm:'30',targetA:'0.5',speedRpm:'30',limitNm:'0.3',direction:'2',positionDeg:'0',aDeg:'0',bDeg:'60',
  startNm:'0',stepNm:'0.1',maxNm:'2.7',fixedNm:'0.5'};
const phases:Record<string,string>={idle:'待机',checking:'检查设备',starting:'启动中',running:'运行中',ramping:'空载升速',awaiting_load:'待加载',loading:'阶梯加载',stopping:'停机确认中',stopped:'已停止'};
const show=(value:number|null|undefined,precision=1)=>value!=null && Number.isFinite(value)?value.toFixed(precision):'—';
const numeric=(value:string)=>value.trim()?Number(value):NaN;

function motorTarget(mode:MotorMode,form:typeof defaults):MotorTarget {
  if (mode==='speed') return {mode,targetRpm:numeric(form.targetRpm)};
  if (mode==='current') return {mode,targetA:numeric(form.targetA)};
  const speedRpm=numeric(form.speedRpm), limitNm=numeric(form.limitNm);
  return mode==='mit'?{mode,speedRpm,limitNm,direction:Number(form.direction),positionDeg:numeric(form.positionDeg)}
    :{mode,speedRpm,limitNm,aDeg:numeric(form.aDeg),bDeg:numeric(form.bDeg)};
}

export function useControlDraft() {
  const [form,setForm]=useState(defaults);
  const [selected,setSelected]=useState<MotorMode>('speed');
  const [stepped,setStepped]=useState(false);
  return {form,setForm,selected,setSelected,stepped,setStepped};
}

export default function CoupledCurrentPanel({token,draft,bridgeReady,sensorConnected,motorSupplyOn,onRunState,onEvent}:Props) {
  const {form,setForm,selected,setSelected,stepped,setStepped}=draft;
  const [status,setStatus]=useState<Status>();
  const [pending,setPending]=useState(''),[error,setError]=useState('');
  const busy=!!pending;
  const callbacks=useRef({onRunState,onEvent}),ended=useRef<string>(undefined),intent=useRef(0);
  callbacks.current={onRunState,onEvent};
  useEffect(()=>subscribeDevices((packet:{routes:Record<string,Status>})=>{
    const data:Status=packet.routes?.['/api/coupled-current/status'];
    if (!data) return;
    setStatus(data);
    callbacks.current.onRunState(data.run);
    if (data.run.id && !data.run.running && ended.current!==data.run.id) {
      ended.current=data.run.id;
      callbacks.current.onEvent('阶梯加载结束，'+(data.run.reason||'任务结束'));
    }
  }),[]);
  const motor=status?.motor, snapshot=motor?.snapshot, limits=snapshot?.limits, drive=motor?.run;
  const run=status?.run, brake=status?.brake, fixed=brake?.run?.running && brake.run.mode==='fixed_torque';
  const lastRun=useRef<string>(undefined);
  useEffect(()=>{
    if (!drive?.running || !drive.target || drive.id===lastRun.current) return;
    lastRun.current=drive.id;
    const {mode,...parameters}=drive.target;
    setSelected(mode);
    setForm(previous=>({...previous,...Object.fromEntries(Object.entries(parameters).map(([key,value])=>[key,String(value)]))}));
  },[drive]);
  const active=drive?.running || run?.running, liveMode=run?.running?run.mode:drive?.mode;
  const mode=active && isMotorMode(liveMode)?liveMode:selected;
  const mit=mode==='mit'||mode==='mit_cycle';
  const sweep=run?.running||(!drive?.running && !mit && stepped);
  const target=motorTarget(mode,form);
  const safety=status?.safety, zero=snapshot?.zeroFlags??0;
  const stopped=!!snapshot && !snapshot.motor.output_on && !active && !brake?.run.running;
  const ready=bridgeReady && !!token.current && !safety?.stopping;
  const canUpdate=drive?.phase==='running' && (sweep?run?.running && !run.loadRequested && ['ramping','awaiting_load'].includes(run.phase??''):drive.independent);
  const calibration=status?.torqueCalibration;
  const brakeOn=!!(brake?.device?.snapshot?.status&128);
  const canStopMotor=drive?.running || snapshot?.motor.output_on || safety?.stopTargets?.motor || pending==='motor-current/start';
  const canStopBoth=canStopMotor || run?.running || brake?.run.running || brakeOn || safety?.stopTargets?.both ||
    pending==='coupled-current/start' || pending==='brake-current/fixed-output';
  const brakeCurrent=brake?.device.connected?brake.device.snapshot?.measured?.[1]/10**Number(brake.device.config?.measuredCurrentDecimals??brake.device.config?.currentDecimals??3):null;
  const fixedTarget=numeric(form.fixedNm);
  const fixedValid=calibration && fixedTarget>=calibration.fixedMinTargetNm && fixedTarget<=calibration.maxTargetNm;
  const points=run?.characteristicPoints?.filter(isOutputPoint)??[];
  const brakeParams={startNm:numeric(form.startNm),stepNm:numeric(form.stepNm),maxNm:numeric(form.maxNm)};
  let invalid='';
  if (limits) {
    try {
      modeCommands(target,limits,!!active);
      requireZero(mode,zero);
    } catch (failure) {invalid=failure.message;}
  }
  const reason=!bridgeReady?'等待设备服务连接':safety?.blocked?[safety.reason,...(safety.errors||[])].filter(Boolean).join('，'):
    !active && run?.stopConfirmed===false?'两路关闭未确认。'+(run.stopErrors??[]).join('，'):
    !motor?.connected||!snapshot?motor?.error||'请先连接电机驱动板':!active && !snapshot.readiness.flags?snapshot.readiness.detail:
    invalid||(!active && !motorSupplyOn?'请先开启电机电源':sweep && (!sensorConnected || !brake?.device.connected)?'阶梯加载需要转矩传感器和制动电源':
    sweep && !active && brake?.run.running?'请先关闭固定制动':
    sweep && !active && !(brakeParams.startNm>=0 && brakeParams.stepNm>=.01 && brakeParams.stepNm<=1 && brakeParams.maxNm>0 && brakeParams.maxNm<=(calibration?.maxTargetNm??0) && brakeParams.startNm<=brakeParams.maxNm)?'请核对起点、步长和结束力矩':'');
  const phase=(run?.running?run:drive)?.phase;
  const message=error || safety?.stopping && '正在确认停机' || reason || motor?.error || (!active && sweep && run?.reason);
  const warning=error || snapshot?.motor.fault || safety?.blocked && !safety.waitingForSupply;
  async function send(route:string,body:object,label:string,stopping=false) {
    if (busy && !stopping) return;
    const request=++intent.current;
    setPending(route);
    setError('');
    try {
      const response=await apiFetch('/api/'+route,{method:'POST',headers:{'Content-Type':'application/json','X-MotorBench-Token':token.current},
        body:JSON.stringify(body),signal:AbortSignal.timeout(12000)});
      const result=await response.json();
      if (!response.ok) throw new Error(result.error||'设备未确认操作');
      if (request!==intent.current) return;
      if (result.skipped) return;
      if (result.motor) {setStatus(result);onRunState(result.run);}
      else if (route.startsWith('motor-current/')) setStatus(old=>old && {...old,motor:result});
      else setStatus(old=>old && {...old,brake:result});
      onEvent(label);
    } catch (failure) {
      if (request===intent.current) {
        if (!(failure instanceof StopConfirmationError)) setError(failure.message);
        onEvent(failure.message);
      }
    } finally {if (request===intent.current) setPending('');}
  }
  function field(key:keyof typeof defaults,label:string,step=.1,min?:number,max?:number,locked=false) {
    const stage=key==='startNm'||key==='stepNm'||key==='maxNm'?run?.torqueConfig?.[key]:undefined;
    const activeValue=run?.running && stage!=null?String(stage):key==='fixedNm' && fixed?String(brake.run.targetNm??''):form[key];
    return <label>{label}<input type="number" value={activeValue} disabled={busy||locked} step={step} min={min} max={max}
      onChange={e=>{setForm({...form,[key]:e.target.value});setError('');}}/></label>;
  }
  const route=sweep?'coupled-current/':'motor-current/';
  return <section className="panel coupled-current-panel" aria-label="电机控制与制动加载">
    <div className="control-title">
      <h2><Icon name="motor" size={18}/>电机控制</h2>
      <span className="drive-indicator" data-state={snapshot?.motor.fault?'fault':!motor?.connected?'offline':active?'running':'ready'}>
        {snapshot?.motor.fault?'驱动故障':!motor?.connected?'未连接':phases[phase??'idle']||'待机'}
      </span>
    </div>
    <div className="control-scroll">
      {message&&<p className={warning?'hw-inline-error':'drive-note'} role={warning?'alert':'status'}>
        <Icon name="info" size={15}/>{message==='电机未识别'?'请先连接电机驱动板':message}
      </p>}
      {snapshot?.motor.fault && <button className="button" disabled={!stopped||!ready||busy} onClick={()=>send('motor-current/clear-fault',{},'清故障已确认')}>清除故障</button>}
      <div className="coupled-device coupled-motor">
        <label className="coupled-mode">电机输出模式<select aria-label="电机输出模式" value={mode} disabled={busy||active}
          onChange={e=>{if(isMotorMode(e.target.value))setSelected(e.target.value);setError('');}}>
          {Object.entries(modeNames).map(([key,name])=><option key={key} value={key}>{name}</option>)}
        </select></label>
        <div className="hw-form-grid coupled-load-fields">
          {mode==='speed' && field('targetRpm','目标转速 / rpm',.1,limits?-limits.speedRpm:undefined,limits?.speedRpm)}
          {mode==='current' && field('targetA','目标 Iq / A',.001,limits?-limits.currentA:undefined,limits?.currentA)}
          {mit && <>{field('speedRpm','移速 / rpm',.1,.1,limits?.speedRpm)}{field('limitNm','限矩 / N·m',.001,mode==='mit'?0:.001,limits?.torqueNm)}</>}
          {mode==='mit' && <>{field('positionDeg','位置 / °',.1,0,360)}
            <label>方向<select aria-label="方向" value={form.direction} disabled={busy} onChange={e=>setForm({...form,direction:e.target.value})}>
              <option value="2">最短路径</option><option value="1">角度增加</option><option value="-1">角度减小</option>
            </select></label></>}
          {mode==='mit_cycle' && <>{field('aDeg','端点 A / °',.1,-359.9,359.9)}{field('bDeg','端点 B / °',.1,-359.9,359.9)}</>}
        </div>
        {limits && <p className="hw-readback">{mit?'上限 '+limits.speedRpm+' rpm · '+limits.torqueNm+' N·m':
          mode==='current'?'范围 ±'+limits.currentA+' A':'输出轴范围 ±'+limits.speedRpm+' rpm'}</p>}
        {mit && <div className="motor-zero"><span>{(zero&0x8d)===0x8d?'本次上电已置零':(zero&0x85)===0x85?'已有手动零位':'等待手动置零'}</span>
          <button className="button" disabled={!stopped || !ready || busy || (zero&0x82)!==0x82}
            onClick={()=>send('motor-current/zero',{},'输出轴零位已确认')}>当前位置置零</button></div>}
        <div className="hw-output-actions coupled-stage-actions">
          <button className="button primary" disabled={busy || !ready || !!reason || !!active || !limits}
            onClick={()=>send(route+'start',sweep?{...target,brake:brakeParams}:target,'已请求启动'+modeNames[mode])}><Icon name="play" size={15}/>启动{modeNames[mode]}</button>
          <button className="button" disabled={!ready || busy || !canUpdate || !!invalid}
            onClick={()=>send(route+'target',{...target,id:sweep?run?.id:drive?.id},'目标已更新')}><Icon name="check" size={15}/>更新目标</button>
        </div>
      </div>
      <div className="drive-details">
        <dl className="stage-progress motor-feedback" aria-label="电机实时反馈">
          <div><dt>输出轴 rpm</dt><dd>{show(snapshot?.feedback.speed_rpm)}</dd></div>
          <div><dt>Iq / A</dt><dd>{show(snapshot?.feedback.iq_a,3)}</dd></div>
          <div><dt>位置 / °</dt><dd>{show(snapshot?.feedback.position_deg,2)}</dd></div>
        </dl>
        {mode==='mit_cycle' && <p className="hw-readback">板端自动换向 · 当前目标 {show(snapshot?.feedback.cycleTargetDeg)}°</p>}
        {mode==='mit' && drive?.running && <p className="hw-readback">{snapshot?.feedback.holding?'已保持':'移动中'}</p>}
        {snapshot && <details className="coupled-help"><summary>{snapshot.model} · 节点 {snapshot.node} · {snapshot.version}</summary>
          <p>板型 {snapshot.board} · 减速档 {snapshot.gearbox} · 状态 {snapshot.motor.nativeState}<br/>
            母线 {show(snapshot.feedback.vbus_v,2)} V · Id {show(snapshot.feedback.id_a,3)} A<br/>
            电机 {show(snapshot.ntc.temp_c)} °C · 驱动 {show(snapshot.boardNtc.temp_c)} °C</p>
        </details>}
      </div>
      {!mit && <div className="coupled-device coupled-brake">
        <label className="motor-check"><input type="checkbox" checked={!!sweep} disabled={busy||active} onChange={e=>setStepped(e.target.checked)}/>阶梯加载<span> · 每级 2 s</span></label>
        {sweep && <>
          <div className="hw-form-grid coupled-load-fields">
            {field('startNm','起点 / N·m',.01,0,calibration?.maxTargetNm,active)}
            {field('stepNm','步长 / N·m',.01,.01,1,active)}
            {field('maxNm','结束 / N·m',.01,.01,calibration?.maxTargetNm,active)}
          </div>
          <div className="hw-output-actions"><button className="button primary" disabled={busy||!ready||!motor?.connected||!sensorConnected||!motorSupplyOn||!brake?.device.connected||!run?.running||run.phase!=='awaiting_load'||run.loadRequested}
            onClick={()=>send('coupled-current/load',{id:run?.id,clickedAt:Date.now()/1000},'开始阶梯加载')}>开始阶梯加载</button></div>
          {run?.loadStartedAt!=null && <dl className="stage-progress">
            <div><dt>{run.running?'当前设定':'结束设定'}</dt><dd>{show(run.targetNm,2)} N·m</dd></div>
            <div><dt>最近完成</dt><dd>{show(points.at(-1)?.torque,2)} N·m</dd></div>
            <div><dt>已生成</dt><dd>{points.length} 点</dd></div>
          </dl>}
          {run?.running && run.stopConfirmation?.state==='confirming' && <p className="hw-readback">保持制动 · 零速确认 {show(run.stopConfirmation.durationS)} / 5 s</p>}
        </>}
      </div>}
      {(!sweep || fixed || brakeOn && !run?.running) && <div className="coupled-device fixed-brake">
        <div className="coupled-device-title"><strong>固定制动</strong><b>回读 {show(brakeCurrent,3)} A</b></div>
        <div className="hw-form-grid coupled-load-fields">
          {field('fixedNm','制动力矩 / N·m',.01,calibration?.fixedMinTargetNm,calibration?.maxTargetNm,fixed)}
          <button className={'button '+(fixed||brakeOn?'danger':'')} disabled={!bridgeReady || !fixed && !brakeOn && (!fixedValid || !!safety?.blocked || busy || !brake?.device.connected || !!active && !drive?.independent)}
            onClick={()=>send('brake-current/fixed-output',fixed||brakeOn?{on:false}:{on:true,targetNm:fixedTarget},fixed||brakeOn?'固定制动已关闭':'固定制动已开启',fixed||brakeOn)}>
            {fixed||brakeOn?'关闭制动':'开启制动'}</button>
        </div>
        {fixed && <p className="hw-readback">制动已开启 · {show(brake.run.targetA,3)} A{brake.run.targetNm<(calibration?.referenceMinNm??0)?' · 低量程为估算值':''}</p>}
      </div>}
    </div>
    <div className="hw-output-actions coupled-stop-actions">
      <button className="button danger" disabled={!ready || !!run?.running || !canStopMotor}
        onClick={()=>send('motor-current/stop-output',{},'电机输出已关闭',true)}><Icon name="stop" size={14}/>停止电机输出</button>
      <button className="button danger" disabled={!ready || !canStopBoth}
        onClick={()=>send('coupled-current/stop',{},'两路输出已关闭',true)}><Icon name="stop" size={14}/>停止两路输出</button>
    </div>
  </section>;
}
