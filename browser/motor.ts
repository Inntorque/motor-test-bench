import {concat,now,pack,random32,SerialQueue,sleep,utc,view} from './bytes.ts';
import type {DeviceIo} from './messages.ts';
import {CanTransport} from './transports.ts';
import {FocLink,FocReplyTimeout,focRunning,type FocSnapshot} from './foc-protocol.ts';
import {focLimits,modeCommands,modeStates,requireZero,type MotorTarget} from './foc-modes.ts';

const feedbackDeadline=.4;
const faults=['正常','编码器','ADC','相电流过流','超速','零偏','辨识','对齐','计算超时','电机温度达到门限',
  '持续反向拖动',null,'通信超时或控制接收丢失','温度采样无效','母线采样无效','驱动板温度达到门限',
  '位置超行程','MIT 限矩停滞','母线欠压','母线过压'];

export class MotorDevice {
  private readonly io:DeviceIo;
  private readonly observe:(kind:string,data:unknown)=>void;
  private readonly queue=new SerialQueue();
  private readonly connectQueue=new SerialQueue();
  private link?:FocLink;
  private meta?:Awaited<ReturnType<FocLink['metadata']>>;
  private raw?:FocSnapshot;
  private timer?:ReturnType<typeof setInterval>;
  private polling=false;
  private generation=0;
  private receivedAt=0;
  private readAt=0;
  private lastHeartbeat=0;
  private target?:MotorTarget;
  private stopReply?: (data:Uint8Array)=>void;
  bus?:CanTransport;
  state={flags:0};
  error='';
  get session() {return !!this.target;}
  constructor(io:DeviceIo,observe:(kind:string,data:unknown)=>void=()=>{}) {
    this.io=io;
    this.observe=observe;
  }
  fail(error:Error) {
    this.error=error.message;
    this.generation++;
    this.link?.fail(error);
  }
  private accept(raw:FocSnapshot) {
    this.raw=raw;
    this.readAt=now();
    this.receivedAt=utc();
    this.state.flags=Number(focRunning(raw.state));
    this.error='';
    this.observe('motor_native_snapshot',{...raw,receivedAt:this.receivedAt});
    return raw;
  }
  connect(config:{node:number;device:string;baud:number;interface:string}) {
    return this.connectQueue.run(async()=>{
      if (this.session || this.state.flags&1) throw new Error('请先停止电机输出');
      await this.close();
      const bus=new CanTransport(this.io,(id:number,data:Uint8Array)=>{
        if (id===0x180+config.node+1 && data.length===8) this.stopReply?.(data);
        else link.receiveFrame(id,data);
      });
      const link=new FocLink(bus,config.node);
      this.bus=bus;
      this.link=link;
      const generation=this.generation;
      try {
        await bus.open(config);
        await this.queue.run(async()=>{
          this.check(generation);
          const model=await link.command(0);
          const raw=await link.snapshot();
          if (model!==String(raw.model).padStart(4,'0')) throw new Error('驱动身份应答与快照型号不一致');
          link.address={board:raw.board,model:raw.model,gearbox:raw.gearbox};
          this.meta=await link.metadata();
          this.check(generation);
          this.accept(raw);
        });
        this.timer=setInterval(()=>this.poll(),50);
        return this.snapshot();
      } catch(error) {
        await this.close();
        throw error;
      }
    });
  }
  private check(generation:number) {
    if (generation!==this.generation || !this.link || this.bus?.closed) throw new Error('本次操作已被停止取消');
    return this.link;
  }
  private async verify(link:FocLink) {
    const meta=await link.metadata();
    if (meta.uid!==this.meta?.uid || meta.version!==this.meta.version || meta.boot!==this.meta.boot)
      throw new Error('驱动 UID、固件版本或启动信息改变，请重新连接');
    if (!meta.confirmed) throw new Error('板端应用尚未完成启动确认');
  }
  private async heartbeat(link:FocLink) {
    await link.command(6,0,90);
    this.lastHeartbeat=now();
  }
  private poll() {
    if (this.polling || this.error || !this.session && now()-this.readAt<.18) return;
    this.polling=true;
    const generation=this.generation;
    void this.queue.run(async()=>{
      const link=this.check(generation);
      if (this.session && now()-this.lastHeartbeat>=.09) await this.heartbeat(link);
      this.check(generation);
      const raw=await link.snapshot(true,100);
      this.check(generation);
      if (this.session && now()-this.readAt>=feedbackDeadline) throw new Error('原生控制状态反馈过期');
      this.accept(raw);
    }).catch(error=>{
      if (generation!==this.generation) return;
      if (error instanceof FocReplyTimeout && now()-this.readAt<(this.session?feedbackDeadline:1.5)) {
        this.observe('motor_native_reply_missed',{error:error.message});
      } else this.fail(error);
    }).finally(()=>{this.polling=false;});
  }
  async wait(condition:()=>boolean,timeout:number,message:string) {
    const deadline=now()+timeout/1000;
    while (!condition()) {
      if (now()>=deadline) throw new Error(message);
      await sleep(15);
    }
  }
  refreshReadiness() {
    const generation=this.generation;
    return this.queue.run(async()=>{
      const link=this.check(generation);
      if (this.session) throw new Error('电机正在运行');
      await this.verify(link);
      this.check(generation);
      this.accept(await link.snapshot());
    });
  }
  control(target:MotorTarget,update:boolean,checkCancelled:()=>void) {
    const generation=this.generation;
    return this.queue.run(async()=>{
      const link=this.check(generation);
      const {limits,zeroFlags,motor}=this.snapshot();
      if (!limits) throw new Error('板型、电机或减速档不在当前固件参数表中');
      if (update ? this.target?.mode!==target.mode || motor.mode!==target.mode || !motor.output_on : this.session || this.raw?.state!==8)
        throw new Error('电机状态与请求不一致');
      requireZero(target.mode,zeroFlags);
      const commands=modeCommands(target,limits,update);
      const started=now();
      for (const [action,value] of commands) {
        checkCancelled();
        this.check(generation);
        if (update && now()-this.lastHeartbeat>=.09) await this.heartbeat(link);
        checkCancelled();
        this.check(generation);
        if (target.mode==='mit_cycle' && now()-started>=.5) throw new Error('循环 MIT 参数下发超时');
        this.observe('motor_native_command',{mode:target.mode,action,value});
        await link.command(action,value,update || commands.length>1?100:250);
      }
      this.check(generation);
      checkCancelled();
      if (!update) {
        this.target=target;
        await this.heartbeat(link);
      }
      this.check(generation);
      const raw=this.accept(await link.snapshot(true,120));
      this.check(generation);
      checkCancelled();
      if (raw.fault || raw.state!==modeStates[target.mode]) throw new Error(this.snapshot().readiness.detail || '运行状态未获确认');
      this.target=target;
      if (!update) this.observe('motor_output_confirmed',{on:true,receivedAt:this.receivedAt});
    });
  }
  private maintenance(action:25|32,checkStopped:()=>void) {
    const generation=this.generation;
    return this.queue.run(async()=>{
      const link=this.check(generation);
      checkStopped();
      await this.verify(link);
      this.check(generation);
      const raw=this.accept(await link.snapshot());
      checkStopped();
      this.check(generation);
      if (action===32 && (raw.zeroFlags&0x82)!==0x82) throw new Error('请停稳并等待驱动允许输出轴置零');
      await link.command(action);
      const until=now()+2;
      do {
        this.check(generation);
        const next=this.accept(await link.snapshot());
        if (next.state===8 && !next.fault && (action===25 || (next.zeroFlags&0x85)===0x85)) return;
        await sleep(50);
      } while (now()<until);
      throw new Error(action===25?'清故障后驱动未就绪':'手动零位未获回读确认');
    });
  }
  clearKnownFault(checkStopped:()=>void) {return this.maintenance(25,checkStopped);}
  zeroOutput(checkStopped:()=>void) {return this.maintenance(32,checkStopped);}

  private async confirmBenchStop(link:FocLink) {
    // The independent bench STOP uses the native node plus one, and echoes its stop ID.
    const id=random32();
    let confirmed=false;
    this.stopReply=data=>{
      if (view(data).getUint32(4,true)===id && !(data[2]&1) && [0,4].includes(data[0])) confirmed=true;
    };
    try {
      await link.bus.send(0x80+link.node+1,concat(new TextEncoder().encode('STOP'),pack('I',id)),false);
      await this.wait(()=>confirmed,2000,'STOP 未获新鲜输出关闭确认');
    } finally {this.stopReply=undefined;}
  }
  async stop() {
    const link=this.link;
    if (!link || this.bus?.closed) throw new Error('CAN 未连接，不能确认电机停止');
    ++this.generation;
    link.fail(new Error('操作已被停止取消'));
    this.target=undefined;
    await this.queue.run(async()=>{
      try {
        await link.command(5);
        const raw=this.accept(await link.snapshot());
        if (focRunning(raw.state)) throw new Error('电机仍在输出');
      } catch (error) {
        this.observe('motor_native_stop_ack_failed',{error:String(error)});
        await this.confirmBenchStop(link);
        this.raw=undefined;
        this.state.flags=0;
      }
      this.observe('motor_output_confirmed',{on:false,receivedAt:utc()});
    });
  }
  snapshot() {
    const raw=this.raw, meta=this.meta, link=this.link;
    if (!raw || !meta || !link || this.error) throw new Error(this.error || '电机未识别');
    const age=now()-this.readAt, stamp=this.receivedAt;
    if (age>=(this.session?feedbackDeadline:1.5)) throw new Error('原生控制状态反馈过期');
    const limits=focLimits(raw,meta.version);
    const mode=Object.entries(modeStates).find(([,state])=>state===raw.state)?.[0]??null;
    const fault=raw.state===10 || !!raw.fault, on=focRunning(raw.state);
    const encoder=raw.encoder_ok && raw.calibrated;
    const ready=raw.state===8 && !fault && encoder && raw.temperature!=null && raw.vbus_v!=null && !!limits;
    const detail=fault?(raw.fault && faults[raw.fault] || '驱动故障'):on?'运行中':!limits?'请核对板型、型号和减速档':!encoder?'请先在电机上位机完成校准':!ready?'驱动板未就绪':'';
    const phase=raw.phaseCurrentMa;
    return {
      node:link.node,board:raw.board,model:raw.model,gearbox:raw.gearbox,zeroFlags:raw.zeroFlags,limits,
      deviceUid:meta.uid,bootId:String(meta.boot),version:'0x'+meta.version.toString(16).toUpperCase(),switching:meta.switching,
      feedbackSource:'foc-v4',receivedAt:stamp,limitA:limits?.tripA,outputAxis:true,
      readiness:{flags:Number(ready),detail,vendorCode:raw.fault,faultCategory:raw.fault},
      motor:{available:true,mode,state:fault?4:on?2:0,nativeState:raw.state,output_on:on,fault,updated_at:stamp,age_s:age},
      encoder:{valid:encoder,stale:false,raw:raw.encoder_raw},boardNtc:{valid:raw.board_temperature!=null,temp_c:raw.board_temperature,age_s:age},
      ntc:{temp_c:raw.temperature,limit_c:raw.temperature_limit,valid:raw.temperature!=null,fault:raw.temperature==null,age_s:age},
      phaseCurrent:{ia_mA:phase?.[0],ib_mA:phase?.[1],ic_mA:phase?.[2],stale:!phase?.some(Number.isFinite),updated_at:stamp},
      boardElectrical:{estimatedPhaseVoltageV:raw.phaseVoltageMv?.map(mv=>mv==null?null:mv/1000),
        estimatedBusCurrentA:raw.estimatedBusCurrentMa==null?null:raw.estimatedBusCurrentMa/1000,
        sampleTimeLowUs:raw.electricalSampleTimeLowUs,updated_at:stamp},
      feedback:{speed_rpm:raw.rpm,position_deg:raw.position_deg,position_stale:raw.position_deg==null,
        position_at:stamp,iq_a:raw.iq,id_a:raw.id,vbus_v:raw.vbus_v,stale:false,updated_at:stamp,sampleSeq:raw.sequence,
        cycleTargetDeg:raw.cycleTargetDeg,holding:raw.mit_holding},
      control:{target:this.target,iq_target_ma:this.target?.mode==='current'?Math.round(this.target.targetA*1000):null,updated_at:stamp},
    };
  }
  async close() {
    clearInterval(this.timer);
    this.generation++;
    this.link?.fail(new Error('CAN 已关闭'));
    await this.queue.tail;
    await this.bus?.close();
    this.raw=this.meta=this.link=this.target=undefined;
    this.state.flags=0;
    this.error='';
  }
}
