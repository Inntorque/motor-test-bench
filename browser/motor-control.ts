import {now,sleep,utc} from './bytes.ts';
import {isMotorMode,modeCommands,requireZero,type MotorTarget} from './foc-modes.ts';
import type {MotorDevice} from './motor.ts';
import type {RunState} from './types.ts';

type Snapshot=ReturnType<MotorDevice['snapshot']>;
type MotorRun=RunState & {target?:MotorTarget};
type Environment={subjects?:{selection():unknown}; observe?:(kind:string,data:unknown)=>void};

export class CurrentMotor {
  readonly device:MotorDevice;
  private readonly env:Environment;
  private pending=false;
  private stopping?:Promise<ReturnType<CurrentMotor['status']>>;
  run:MotorRun={phase:'idle',running:false,stopConfirmed:null};
  error='';
  generation=0;
  constructor(device:MotorDevice,env:Environment) {this.device=device;this.env=env;}
  status() {
    let snapshot:Snapshot|null=null, error='';
    try {snapshot=this.device.snapshot();}
    catch (failure) {error=String(failure instanceof Error?failure.message:failure);}
    return {connected:!!snapshot,snapshot,error:this.error||error,run:{...this.run},testSubject:this.env.subjects?.selection()};
  }
  healthy(snapshot:Snapshot,starting=false) {
    const {motor,readiness,ntc,encoder,feedback,phaseCurrent:phase,limitA}=snapshot;
    if (motor.fault) throw new Error(`驱动板保护：${readiness.detail}（厂家代码 ${readiness.vendorCode}）`);
    if (!ntc.valid || ntc.age_s>1.5 || ntc.temp_c==null) throw new Error('温度反馈无效或超时');
    if (!Number.isFinite(ntc.limit_c) || ntc.temp_c>=ntc.limit_c) throw new Error('达到设备 NTC 温度保护边界');
    if (!encoder.valid || encoder.stale) throw new Error('编码器反馈无效或超时');
    if (starting) {
      if (!(readiness.flags&1) || motor.output_on) throw new Error(readiness.detail || '驱动未就绪');
      return;
    }
    if (feedback.stale || ![feedback.iq_a,feedback.id_a].every(Number.isFinite)) throw new Error('电流 Id/Iq 反馈缺失或超时');
    if (limitA && Math.max(Math.abs(feedback.id_a),Math.abs(feedback.iq_a))>limitA*1.1)
      throw new Error('实际电流超过设备电流保护限值');
    if (limitA && !phase.stale && phase.updated_at===feedback.updated_at &&
        [phase.ia_mA,phase.ib_mA,phase.ic_mA].some(ma=>ma!=null && Math.abs(ma)>limitA*1100))
      throw new Error('板端实测相电流超过设备电流保护限值');
  }
  async connect(config:Parameters<MotorDevice['connect']>[0]) {
    await this.device.connect(config);
    this.error='';
    return this.status();
  }
  private check(generation:number) {
    if (generation!==this.generation) throw new Error('操作已被停止取消');
  }
  async start(data:MotorTarget & {independent?:boolean;scriptId?:string}) {
    if (!isMotorMode(data.mode)) throw new Error('不支持的电机模式');
    if (this.run.running || this.stopping || this.pending) throw new Error('已有电机任务');
    const generation=++this.generation;
    this.pending=true;
    try {
      await this.device.refreshReadiness();
      this.check(generation);
      const snapshot=this.device.snapshot();
      this.healthy(snapshot,true);
      if (!snapshot.limits) throw new Error('未知电机配置');
      requireZero(data.mode,snapshot.zeroFlags);
      modeCommands(data,snapshot.limits,false);
      const {independent,scriptId,...target}=data;
      this.error='';
      this.run={id:crypto.randomUUID().replaceAll('-',''),mode:data.mode,independent,scriptId,
        running:true,phase:'starting',target,targetA:data.mode==='current'?data.targetA:undefined,
        elapsed:0,limitReached:false,stopConfirmed:null};
      const initial:MotorTarget=data.mode==='current'?{mode:'current',targetA:0}:target;
      await this.device.control(initial,false,()=>this.check(generation));
      this.check(generation);
      this.run.startedAt=utc();
      void this.monitor(generation,initial);
      return this.status();
    } catch(error) {
      if (generation===this.generation && this.run.running) await this.abort(String(error));
      throw error;
    } finally {this.pending=false;}
  }
  private async abort(reason:string) {
    this.error=this.run.reason=reason;
    this.env.observe?.('motor_control_failed',{runId:this.run.id,mode:this.run.mode,reason});
    try {await this.stop();} catch(error) {this.error=reason+'；'+String(error);}
  }
  private async monitor(generation:number,initial:MotorTarget) {
    const began=now(),goal=initial.mode==='current'?Math.round((this.run.targetA??0)*1000):0;
    let sent=0,lastRamp=began,lastFeedback=0;
    try {
      while (generation===this.generation) {
        const snapshot=this.device.snapshot();
        this.healthy(snapshot);
        if (!snapshot.motor.output_on || snapshot.motor.mode!==initial.mode) throw new Error('电机输出已停止或模式变化');
        this.run.elapsed=now()-began;
        if (sent!==goal && snapshot.motor.updated_at>lastFeedback) {
          const tick=now(),step=Math.floor(5000*Math.min(.06,tick-lastRamp));
          if (step>0) {
            sent+=Math.sign(goal-sent)*Math.min(step,Math.abs(goal-sent));
            await this.device.control({mode:'current',targetA:sent/1000},true,()=>this.check(generation));
            this.check(generation);
            lastFeedback=snapshot.motor.updated_at;
            lastRamp=tick;
          }
        }
        if (sent===goal) {this.run.phase='running';this.run.limitReached=true;}
        await sleep(50);
      }
    } catch(error) {
      if (generation===this.generation) await this.abort(error instanceof Error?error.message:String(error));
    }
  }
  async update(target:MotorTarget) {
    const generation=this.generation;
    if (!this.run.running || this.run.phase!=='running' || this.run.mode!==target.mode) throw new Error('当前电机模式未运行');
    await this.device.control(target,true,()=>this.check(generation));
    this.check(generation);
    this.run.target=target;
    if (target.mode==='current') this.run.targetA=target.targetA;
    return this.status();
  }
  async stop() {
    this.generation++;
    if (this.stopping) return this.stopping;
    this.run.stopConfirmed=false;
    this.stopping=this.device.stop().then(()=>{
      Object.assign(this.run,{running:false,phase:'stopped',targetA:null,stopConfirmed:true,stopMethod:'device-disabled'});
      return this.status();
    }).catch(error=>{
      Object.assign(this.run,{running:false,phase:'stopped'});
      this.error=error.message;
      throw error;
    }).finally(()=>{this.stopping=undefined;});
    return this.stopping;
  }
}
