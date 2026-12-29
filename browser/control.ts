import type {RunState, StopEvidence} from './types.ts';
export {CurrentMotor} from './motor-control.ts';
import {finite,now,utc,sleep} from './bytes.ts';
import {uid} from './storage.ts';
import {powerProblem} from './rs485.ts';
import {CHARACTERISTIC_INTERVAL_SECONDS,CHARACTERISTIC_WINDOW_SECONDS,CHARACTERISTIC_TIMING_TOLERANCE,StagePointCollector} from './characteristic-points.ts';
const fresh = channel => channel?.connected && utc() - (channel.snapshot?.receivedAt || 0) < 1.5;
export const brakeReference = [[.113077,0],[.4922,.2],[.7739,.25],[1.3149,.3],[1.3986,.35],[2.2483,.375],[2.7863,.4]];
const calibratedMaxTorqueNm = 2.7;
export const torqueMetadata = {
  minTargetNm:0,fixedMinTargetNm:.01,maxTargetNm:calibratedMaxTorqueNm,maxCurrentA:1.999,control:'open_loop',
  referenceMinNm:.3,referenceMaxNm:calibratedMaxTorqueNm,referenceMaxCurrentA:.4,backgroundNm:.2,date:'2026-10-20',
  reference:brakeReference.map(([torqueNm,commandA]) => ({torqueNm,commandA})),
};
export function brakeCurrentForTorque(target: number) {
  finite(target,'目标力矩',torqueMetadata.minTargetNm,torqueMetadata.maxTargetNm);
  if (target <= brakeReference[0][0]) return 0;
  const index = brakeReference.findIndex(([torque]) => torque >= target);
  const [t0,a0] = brakeReference[index - 1], [t1,a1] = brakeReference[index];
  const current = a0 + (a1 - a0) * (target - t0) / (t1 - t0);
  return Math.min(torqueMetadata.maxCurrentA,Math.round(current * 1000) / 1000);
}
export class StandstillConfirmation {
  static readonly durationSeconds = 5;
  samples = []; pending = false; evidence: StopEvidence = {};
  update(measured,status,eligible) {
    const snapshot = status.snapshot || {}, feedback = snapshot.feedback || {}, motor = snapshot.motor || {}, encoder = snapshot.encoder || {};
    const previous = this.evidence;
    this.evidence = {sensorSpeedRpm:measured.speed,confirmed:false};
    if (!eligible || !Number.isFinite(measured.speed) || !Number.isFinite(measured.torque) || Math.abs(measured.speed) >= 10 ** -Number(measured.speedDecimals ?? 1) * .5) { this.samples = []; this.pending = false; return false; }
    const times = [measured.receivedAt,motor.updated_at,feedback.updated_at,feedback.position_at];
    if (!times.every(t => Number.isFinite(t) && utc() - t >= -.25 && utc() - t <= 1) || ![feedback.speed_rpm,feedback.position_deg].every(Number.isFinite) || feedback.stale || feedback.position_stale || !encoder.valid || encoder.stale || motor.fault || motor.state !== 2 || motor.output_on !== true) {
      this.samples = []; this.pending = false; this.evidence.state = 'encoder_unconfirmed'; return false;
    }
    this.evidence.motorRotorRpm = feedback.speed_rpm;
    if (Math.abs(feedback.speed_rpm) > .1) { this.samples = []; this.pending = false; this.evidence.state = 'encoder_moving'; return false; }
    const stamp = Math.max(feedback.position_at,measured.receivedAt),last=this.samples.at(-1);
    if (last && (feedback.position_at<=last[2] || measured.receivedAt<=last[3])) { this.evidence = {...previous,...this.evidence}; return false; }
    if (last && stamp-last[0]>1)this.samples=[];
    this.samples.push([stamp,feedback.position_deg,feedback.position_at,measured.receivedAt]);
    const positions = this.samples.map(row => row[1]), span = Math.max(...positions) - Math.min(...positions);
    if (span > .5) { this.samples = []; this.pending = false; Object.assign(this.evidence,{state:'encoder_position_moving',positionSpanDeg:span}); return false; }
    this.pending = true; const duration = stamp - this.samples[0][0];
    while (this.samples.length > 128) this.samples.splice(1,1);
    const confirmed = this.samples.length >= 3 && duration >= StandstillConfirmation.durationSeconds;
    Object.assign(this.evidence,{state:confirmed ? 'confirmed' : 'confirming',positionSpanDeg:span,durationS:duration,samples:this.samples.length,confirmed});
    return confirmed;
  }
}
export class BrakeCurrent {
  declare channel;
  declare task: Promise<void> | undefined;

  run: RunState = {running:false,phase:'idle',targetA:0,steps:0,elapsed:0,reason:'',stopConfirmed:null}; generation = 0;
  private pauseFixedRecording?: (paused:boolean) => void;
  constructor(channel, pauseFixedRecording?: (paused:boolean) => void) {
    this.channel = channel;
    this.pauseFixedRecording = pauseFixedRecording;
  }
  status() { return {run:{...this.run},device:this.channel.status()}; }
  recoverOutput() {
    this.run = {mode:'fixed_torque',phase:'running',running:true,stopConfirmed:null};
    this.pauseFixedRecording?.(true);
  }
  async startFixedTorque(targetNm: number) {
    if (this.run.running || this.run.stopConfirmed === false) throw new Error('制动正在运行或尚未确认关闭');
    const {fixedMinTargetNm,maxTargetNm,referenceMinNm} = torqueMetadata;
    finite(targetNm,'固定制动力矩',fixedMinTargetNm,maxTargetNm);
    // Estimate the manual setpoint below the existing reference range from zero excitation.
    const current = targetNm < referenceMinNm
      ? Math.round(1000 * brakeCurrentForTorque(referenceMinNm) * targetNm / referenceMinNm) / 1000
      : brakeCurrentForTorque(targetNm);
    if (!fresh(this.channel.status())) throw new Error('制动电源反馈未就绪');
    this.channel.validateValues(24,current);
    const generation = ++this.generation;
    this.run = {id:uid(),mode:'fixed_torque',phase:'starting',running:true,targetNm,targetA:current,stopConfirmed:null};
    this.pauseFixedRecording?.(true);
    try {
      await this.channel.output(true,{voltage:24,current});
      if (generation!==this.generation) throw new Error('开启制动已取消');
      this.run.phase = 'running';
      return this.status();
    } catch (error) {
      if (generation===this.generation) await this.stop();
      throw error;
    }
  }
  async start(data) {
    if (this.run.running) throw new Error('已有制动任务');
    const hold = data.mode === 'hold', step = finite(hold ? data.currentA : data.stepA,'制动电流',hold ? 0 : .001,2.3), interval = hold ? .5 : finite(data.intervalS,'间隔',.2,10), duration = finite(data.durationS,'持续时间',1,255);
    if (!this.channel.status().connected) throw new Error('制动电源未连接');
    const generation = ++this.generation;
    this.run = {id:uid(),running:true,phase:'starting',targetA:0,steps:0,elapsed:0,reason:'',stopConfirmed:null};
    this.task = (async () => {
      let reason = '持续时间到期';
      try {
        await this.channel.output(false); await this.channel.setValues({voltage:24,current:hold ? step : 0});
        if (generation !== this.generation) return;
        await this.channel.output(true,{voltage:24,current:hold ? step : 0});
        const began = now(); let next = began + interval; this.run.phase = 'running';
        while (generation === this.generation && now() - began < duration) {
          this.run.elapsed = now() - began;
          if (!hold && now() >= next) { this.run.targetA = Math.min(2.3,Math.round((this.run.targetA + step) * 1000) / 1000); await this.channel.setValues({voltage:24,current:this.run.targetA}); this.run.steps++; next = now() + interval; }
          await sleep(50);
        }
      } catch (error) { reason = error.message; }
      finally { if (generation === this.generation) { try { await this.stop(); } catch (error) { reason += '；' + error.message; } this.run.reason = reason; } }
    })();
    return this.status();
  }
  async stop() {
    this.generation++;this.run.stopConfirmed = false;
    try {
      await this.channel.output(false);
      Object.assign(this.run,{targetA:0,stopConfirmed:true});
      if (this.run.mode==='fixed_torque') this.pauseFixedRecording?.(false);
    }
    finally {Object.assign(this.run,{running:false,phase:'stopped'});}
    return this.status();
  }
}
export class CoupledCurrent {
  declare env;
  declare task: Promise<void> | undefined;
  private cancelTail = false;
  private loadClock = 0;

  run: RunState = {running:false,phase:'idle',reason:'',stopConfirmed:null}; generation = 0;
  constructor(env) { this.env = env; }
  status(motor = this.env.motor.status(),brake = this.env.brake.status(),safety = this.env.safety()) { return {run:structuredClone(this.run),motor,brake,safety,torqueCalibration:torqueMetadata}; }
  async finishTail() {
    if (this.run.running || !this.task) return;
    this.cancelTail = true;
    await this.task;
  }
  async start(data) {
    const startGeneration = this.generation;
    await this.finishTail();
    if (this.generation!==startGeneration || this.env.stopping || this.run.running || this.run.stopConfirmed === false ||
        this.env.motor.run.running || this.env.brake.run.running) throw new Error('已有输出任务或输出关闭未确认');
    this.cancelTail = false;
    if (!['speed','current'].includes(data.mode)) throw new Error('阶梯加载仅支持速度或电流模式');
    const c = data.brake || {}, config = {
      startNm:finite(c.startNm,'起点力矩',0,torqueMetadata.maxTargetNm),
      stepNm:finite(c.stepNm,'力矩步长',.01,1),
      maxNm:Math.min(finite(c.maxNm,'结束力矩',Number.MIN_VALUE,99.9),torqueMetadata.maxTargetNm),
      intervalS:CHARACTERISTIC_INTERVAL_SECONDS,
    };
    if (config.startNm > config.maxNm) throw new Error('起始力矩不能超过结束力矩');
    const generation = ++this.generation;
    this.run = {id:uid(),mode:data.mode,running:true,phase:'checking',reason:'',elapsed:0,stopConfirmed:null,torqueConfig:config,targetNm:0,measuredNm:null,brakeCurrentA:0,loadSteps:0,motorName:this.env.subjects?.selection()?.motor?.name,characteristicSchema:2,characteristicPoints:[]};
    this.task = this.sweep(data,generation); return this.status();
  }
  async setTarget(data) {
    const run=this.run;
    if (!run.running || run.id!==data.id || run.loadRequested || !['ramping','awaiting_load'].includes(run.phase) || run.mode!==data.mode)
      throw new Error('仅可在空载准备阶段调整目标');
    await this.env.motor.update(data.mode==='current'?{mode:'current',targetA:data.targetA}:{mode:'speed',targetRpm:data.targetRpm});
    return this.status();
  }
  load(data) {
    if (!this.run.running || this.run.phase !== 'awaiting_load' || data.id !== this.run.id || this.run.loadRequested) throw new Error('请先完成空载准备，再开始加载');
    const accepted = utc(), clicked = data.clickedAt ?? accepted;
    if (!Number.isFinite(clicked) || clicked < this.run.startedAt || clicked > accepted + .05 || accepted - clicked > 1)
      throw new Error('加载请求时间已过期，请重新开启力矩输出');
    const start = Math.min(clicked, accepted);
    this.loadClock = now() - (accepted - start);
    Object.assign(this.run, {loadRequested:true, loadStartedAt:start, curveStartedAt:start, loadElapsedS:0});
    this.env.observe('characteristic_start',{runId:this.run.id,receivedAt:start,motorName:this.run.motorName,characteristicSchema:2});
    return this.status();
  }
  async sweep(data,generation) {
    const env = this.env, brakeChannel = env.channels['brake-supply'], standstill = new StandstillConfirmation(), samples = [];
    const run = this.run, interval = run.torqueConfig.intervalS;
    let reason = '任务结束', recording, began, loadAt, lastSensor, rotated = false, commandedStage = 0;
    let commandConfirmedAt = Infinity;
    let collector: StagePointCollector | null = null;
    let brakeTask: Promise<void> | null = null, brakeError: Error | null = null;
    const savePoint = point => {if(point){this.run.characteristicPoints.push(point);env.observe('characteristic_point',point);}};
    try {
      if (!fresh(env.sensor.status())) throw new Error('扭矩传感器未连接或读数过期');
      const power = await env.channels['motor-supply'].read();
      if (!power.connected || !(power.snapshot.status & 128) || powerProblem('motor-supply',power.config,power.snapshot)) throw new Error('请先开启电机电源并确认供电');
      const motorSnapshot=env.motor.status().snapshot;
      if (!motorSnapshot || !motorSnapshot.encoder?.valid) throw new Error('加载测试需要编码器反馈');
      await brakeChannel.output(false); await brakeChannel.setValues({voltage:24,current:0});
      if (generation !== this.generation) return;
      if (!env.recordings.live?.running) { const report = await env.recordings.start({name:'阶梯加载试验'}); recording = report.id; }
      this.run.recordingId = recording || env.recordings.live?.id;
      if (generation !== this.generation) return;
      await env.motor.start(run.mode==='current'?{mode:'current',targetA:data.targetA}:{mode:'speed',targetRpm:data.targetRpm});
      await env.device.wait(() => !env.motor.run.running || env.motor.run.phase === 'running',5000,'电机启动超时');
      if (!env.motor.run.running) throw new Error(env.motor.run.reason || env.motor.error || '电机启动失败');
      began = now(); Object.assign(this.run,{phase:'ramping',startedAt:utc()});
      let target = 0, deadline = Infinity;
      while (generation === this.generation) {
        if(brakeError)throw brakeError;
        const sensor = env.sensor.status(), supply = env.channels['motor-supply'].status(), motor = env.motor.status();
        if (!fresh(sensor)) throw new Error('扭矩传感器反馈过期');
        if (!supply.connected || !(supply.snapshot.status & 128) || utc() - supply.snapshot.receivedAt > 2) throw new Error('电机电源关闭或反馈过期');
        if (!motor.run.running) throw new Error(motor.run.reason || env.motor.error || '电机输出任务已结束');
        const measured = sensor.snapshot;
        if (lastSensor !== measured.receivedAt) { lastSensor = measured.receivedAt; samples.push([now(),Math.abs(measured.torque)]); }
        while (samples.length && samples[0][0] < now() - .5) samples.shift();
        const actual = samples.length ? samples.reduce((sum,row) => sum + row[1],0) / samples.length : null;
        const moving = Math.abs(measured.speed) >= .5 * 10 ** -Number(measured.speedDecimals ?? 1); rotated ||= moving;
        const full = motor.run.limitReached;
        const energized=motor.snapshot?.motor?.output_on===true && !motor.snapshot.motor.fault;
        const brake=brakeChannel.status(),wasConfirming=standstill.pending;
        if (!brakeTask && !fresh(brake)) throw new Error('制动电源反馈过期');
        if (!brakeTask && Boolean(brake.snapshot.status & 128) !== Boolean(this.run.brakeEnabled))
          throw new Error(this.run.brakeEnabled?'制动输出意外关闭':'零励磁阶段制动输出意外开启');
        const outputConfirmed = commandedStage === this.run.loadSteps && measured.receivedAt >= commandConfirmedAt;
        const stopped = standstill.update(measured,motor,loadAt!=null && outputConfirmed && rotated && full && energized && fresh(brake) && !!(brake.snapshot.status & 128));
        this.run.stopConfirmation = {...standstill.evidence};
        if (standstill.pending) this.run.stallDetectedAt ??= measured.receivedAt;
        else delete this.run.stallDetectedAt;
        if (stopped) {
          savePoint(collector?.stall(measured,supply));
          this.run.stallEndpoint = {...measured,encoderConfirmation:{...standstill.evidence}};
          this.run.measurementEndedAt = measured.receivedAt;
          Object.assign(this.run,{measuredNm:Math.abs(measured.torque),measuredSpeedRpm:0,elapsed:now()-began});
          reason='加载中连续零速 5 秒且编码器确认静止，已记录本次工况堵转扭矩和特性图';break;
        }
        Object.assign(this.run,{measuredNm:actual,measuredSpeedRpm:measured.speed,elapsed:now() - began});
        if (full && moving && this.run.phase === 'ramping') this.run.phase = 'awaiting_load';
        if (this.run.loadRequested && loadAt == null) {
          loadAt = this.loadClock;
          deadline = loadAt + interval;
          target = this.run.torqueConfig.startNm;
          const startedAt = this.run.loadStartedAt, stage = {targetNm:target,startedAt,scheduledAt:startedAt};
          Object.assign(this.run,{phase:'loading',targetNm:target,loadSteps:1,loadStages:[stage]});
          collector = new StagePointCollector(this.run.id,0,target,startedAt,interval);
          env.observe('torque_stage',stage);
        }
        if(loadAt!=null)this.run.loadElapsedS=Math.max(0,now()-loadAt);
        if(wasConfirming && !standstill.pending && collector) {
          const hold = Math.max(0,Math.ceil((now()+CHARACTERISTIC_WINDOW_SECONDS-deadline)/interval))*interval;
          deadline += hold;
          collector=new StagePointCollector(run.id,run.loadSteps-1,target,measured.receivedAt,collector.deadline+hold-measured.receivedAt);
        }
        if(collector && outputConfirmed && full && energized && !standstill.pending)collector.update(measured,supply);
        if(collector && !standstill.pending && now()>=deadline){
          if(brakeTask || commandedStage!==run.loadSteps)throw new Error('固定周期到点时控制或通信未完成；停止加载，不补发、不延长周期');
          if(!full || !energized)throw new Error('固定周期到点时电机输出无效，未生成特性点');
          savePoint(collector.finish());
          if(target>=this.run.torqueConfig.maxNm){
            reason=target===torqueMetadata.maxTargetNm?'标定范围内的力矩阶梯完成，保留实测结果':'设定力矩阶梯完成，保留实测结果';
            break;
          }
          target=Math.min(this.run.torqueConfig.maxNm,Math.round((target+this.run.torqueConfig.stepNm)*1000000)/1000000);
          const startedAt=utc(),scheduledAt=collector.deadline,transition=now();
          const late=transition-deadline>CHARACTERISTIC_TIMING_TOLERANCE;
          deadline=(late ? transition : deadline)+interval;
          this.run.targetNm=target;this.run.loadSteps++;this.run.loadStages.push({targetNm:target,startedAt,scheduledAt});
          env.observe('torque_stage',this.run.loadStages.at(-1));
          collector=new StagePointCollector(run.id,run.loadSteps-1,target,late ? startedAt : scheduledAt,interval);
        }
        if (loadAt != null && commandedStage!==this.run.loadSteps && !standstill.pending && !brakeTask && now()<deadline-CHARACTERISTIC_WINDOW_SECONDS) {
          const current = brakeCurrentForTorque(target), stage = this.run.loadSteps, commandedTarget = target;
          brakeTask=(async()=>{
            const values = {voltage:24,current};
            if (this.run.brakeEnabled) await brakeChannel.setValues(values);
            else if (current > 0) {
              await brakeChannel.output(true,values);
              if (generation !== this.generation) return;
              this.run.brakeEnabled = true;
            }
            if (generation !== this.generation) return;
            commandedStage = stage;
            commandConfirmedAt = utc();
            this.run.brakeCurrentA = current;
            env.observe('torque_feedback',{id:this.run.id,targetNm:commandedTarget,measuredNm:actual,currentA:current});
          })().catch(error=>{if(generation===this.generation)brakeError=error;}).finally(()=>{brakeTask=null;});
        }
        await sleep(30);
      }
    } catch (error) { reason = error.message; }
    finally {
      run.measurementEndedAt ??= utc();
      if (generation === this.generation) { run.reason = reason; await this.stop(); }
      const {id,motorName,loadStartedAt,measurementEndedAt} = run;
      env.observe('characteristic_end',{id,motorName,loadStartedAt,measurementEndedAt,reason:run.reason});
      await brakeTask;
      if (recording && env.recordings.live?.id === recording && env.recordings.live.running) {
        await this.collectStopTail(recording);
        env.sensor.flushFrames?.();
        if (env.recordings.live?.id === recording && env.recordings.live.running) await env.recordings.stop(recording);
      }
    }
  }
  private async collectStopTail(recording) {
    const run = this.run, env = this.env;
    while (run.running && !this.cancelTail) await sleep(30);
    if (this.cancelTail || !run.measurementEndedAt || !run.startedAt) return;
    if (!run.stopConfirmed) {
      run.postStopTailState = 'unconfirmed';
      env.observe('post_stop_tail_end',{runId:run.id,recordingId:recording,state:run.postStopTailState,zero:null});
      return;
    }
    run.postStopTailState = 'collecting';
    env.observe('post_stop_tail_start',{runId:run.id,recordingId:recording,measurementEndedAt:run.measurementEndedAt});
    const deadline = now() + 15;
    let lastStamp = run.measurementEndedAt, lastSequence = -1, zeroSince = null, endpoint = null;
    while (!this.cancelTail && this.run === run && now() < deadline && env.recordings.live?.id === recording && env.recordings.live.running) {
      const sensor = env.sensor.status(), sample = sensor.snapshot;
      if (!fresh(sensor)) { run.postStopTailState = 'disconnected'; break; }
      if (sample.receivedAt > lastStamp && (sample.framesReceived == null || sample.framesReceived > lastSequence)) {
        lastStamp = sample.receivedAt; lastSequence = sample.framesReceived ?? lastSequence;
        if (Number.isFinite(sample.torque) && sample.speed === 0) {
          zeroSince ??= sample.receivedAt;
          endpoint = {receivedAt:sample.receivedAt,torque:sample.torque,speed:0};
          if (sample.receivedAt - zeroSince >= .5) { run.postStopZero = endpoint; run.postStopTailState = 'zero'; break; }
        } else { zeroSince = null; endpoint = null; }
      }
      await sleep(50);
    }
    if (run.postStopTailState === 'collecting') run.postStopTailState = this.cancelTail ? 'cancelled' : 'timeout';
    env.observe('post_stop_tail_end',{runId:run.id,recordingId:recording,state:run.postStopTailState,zero:run.postStopZero || null});
  }
  async stop() {
    if (this.run.running && !this.run.reason) this.run.reason = '操作者停止';
    this.generation++; this.run.phase = 'stopping'; this.run.measurementEndedAt ??= utc();
    const results = await Promise.allSettled([this.env.motor.device.bus && !this.env.motor.device.bus.closed ? this.env.motor.stop() : Promise.resolve(),this.env.channels['brake-supply'].config ? this.env.brake.stop() : Promise.resolve()]);
    const errors = results.filter(result => result.status === 'rejected').map(result => result.reason.message);
    Object.assign(this.run,{running:false,phase:'stopped',stopConfirmed:!errors.length,stopErrors:errors});
    return this.status();
  }
}
