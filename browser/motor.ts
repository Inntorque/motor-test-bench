import {controlCapabilities} from './capabilities.ts';
import {CAN, OP, O, schema, objects, packet, unpack, decodeTlvs, values, tlv, IsoTp, SampleAssembler} from './mbp-codec.ts';
import {finite, concat, crc32, hex, jsonValue, now, pack, random32, random64, SerialQueue, sleep, utc, view} from './bytes.ts';
import {CanTransport, ZqwlDecoder} from './transports.ts';
import {decodeFocSwitching, FocLink, FocReplyTimeout, focProfiles, focRunning, focValue} from './foc-protocol.ts';
import profile from '../profiles/bench.json' with {type:'json'};
const results = Object.keys(schema.enums.RESULT);
const objectSpecs = Object.fromEntries(Object.values(schema.objects).map(spec => [spec.id,spec]));
const electricalV3Feature = schema.enums.FEATURE.FOC_ELECTRICAL_SNAPSHOT_V3;
const v4FeedbackDeadline = .4; // Less than the board's 500 ms control watchdog.
export type DynoBusBudget = {busLimitA:number; busVoltageV:number};
type MotorControlMode = 'dyno' | 'current_loop' | 'torque';
const nativeStarts = {dyno:{action:19,state:17},current_loop:{action:8,state:11},torque:{action:12,state:15}};
export class MotorDevice {
  declare bootTag;
  declare bus: CanTransport | undefined;
  declare channels: IsoTp[] | undefined;
  declare diagnosing: boolean | undefined;
  declare diagnosticTimer: number | undefined;
  declare error;
  declare heartbeatTimer: number | undefined;
  declare identifiedAt: number | undefined;
  declare identifiedUtc: number | undefined;
  declare io;
  declare lastFaultEvent: { code: number; severity: number; source: number; deviceMs: number; receivedAt: number; } | undefined;
  declare maximum: { state: number; window: Record<number, [number, unknown]>; updated_at: number; } | undefined;
  declare node: number | undefined;
  declare observe: (kind: string, data: unknown) => void;
  declare sampleUtc: number | undefined;
  declare stateUtc: number | undefined;
  declare uptime: number | undefined;
  declare wire: [number, number] | undefined;
  private boardSequence = random32() % 254;
  private boardRequest?: {sequence:number; sentAt:number; valid?:boolean; raw?:number};
  private boardReading?: {temperature:number | null; at:number};
  private switching?: ReturnType<typeof decodeFocSwitching>;
  private nativeLink?: FocLink;
  private nativeQueue = new SerialQueue();
  private nativeGeneration = 0;
  private nativeMode?: MotorControlMode;
  private nativeTimer?: ReturnType<typeof setInterval>;
  private nativePolling = false;
  private nativeSnapshot?: Awaited<ReturnType<FocLink['snapshot']>>;
  private nativeSnapshotAt = 0;
  private nativeSnapshotUtc = 0;
  private nativeTarget = 0;
  private nativeStartSent = false;

  identity = {}; sample: {fields?: Record<number, number>; flags?: Record<number, number>; seq?: number; receivedMonotonic?: number; receivedAt?: number; bootId?: string; deviceUid?: string; recordSchema?: number; runGeneration?: number; sessionId?: string} = {}; state: {state?: number; mode?: number; flags?: number; lastStopId?: number} = {}; stateAt = 0; sampleAt = 0; bootId = 0n; session = 0n; generation = 0; sequence = 0;
  pending = new Map(); requestId = random32(); assembler = new SampleAssembler(); queues = [new SerialQueue(),new SerialQueue()];
  constructor(io, observe: (kind: string, data: unknown) => void = () => {}) { this.io = io; this.observe = observe; }
  event(kind, data) { this.observe(kind,jsonValue({bootId:this.bootId,deviceUid:hex(this.identity[O.device_uid] || []),receivedMonotonic:now(),...data})); }
  fail(error) {
    this.error = error.message || String(error); this.session = 0n;
    this.boardRequest = this.boardReading = undefined;
    this.switching = undefined;
    clearInterval(this.nativeTimer); this.nativeGeneration++; this.nativeLink?.fail(new Error(this.error));
    for (const pending of this.pending.values()) pending.reject(new Error(this.error));
    this.pending.clear();
  }
  receive(id, data) {
    try {
      if (id === 0x590 && this.boardRequest) this.receiveBoardTemperature(data);
      this.nativeLink?.receiveFrame(id,data);
      const base = id - this.node, source = view(data);
      if (base === CAN.response || base === CAN.diagnostic_response) return this.channels[base === CAN.diagnostic_response ? 1 : 0].receive(data);
      if (base === CAN.status && data.length === 8) {
        if (this.wire && this.wire[0] !== schema.wire[0]) return;
        const flags = source.getUint16(2,true);
        if (data[0] > 4 || data[1] > 5 || flags & ~63) return;
        this.state = {state:data[0],mode:data[1],flags,lastStopId:source.getUint32(4,true)};
        this.stateAt = now(); this.stateUtc = utc();
      } else if (base === CAN.device_heartbeat && data.length === 8) {
        const tag = source.getUint32(0,true), uptime = source.getUint32(4,true);
        if (this.bootTag !== undefined && (tag !== this.bootTag || ((uptime - this.uptime) >>> 0) > 0x80000000)) {
          this.identity = {}; this.state = {}; this.sample = {}; this.stateAt = 0; this.sampleAt = 0; this.bootId = 0n;
          this.fail(new Error('驱动板已重启，请重新连接识别'));
        }
        this.bootTag = tag; this.uptime = uptime;
      } else if (base === CAN.sample) {
        const sample = this.assembler.receive(data);
        if (sample) {
          this.sample = {...sample,receivedMonotonic:now(),receivedAt:utc(),bootId:this.bootId.toString(),deviceUid:hex(this.identity[O.device_uid] || []),recordSchema:2,runGeneration:this.generation,sessionId:this.session.toString()};
          this.sampleAt = now(); this.sampleUtc = utc(); this.event('motor_snapshot',this.sample);
        }
      } else if (base === CAN.event && data.length === 8) {
        const event = {code:source.getUint16(0,true),severity:data[2],source:data[3],deviceMs:source.getUint32(4,true),receivedAt:utc()};
        if (event.severity === 2) { this.lastFaultEvent = event; if (event.source === 1) this.identity[O.vendor_fault_code] = event.code; }
        this.event('motor_event',event);
      }
    } catch (error) { this.event('motor_protocol_rejected',{id,data:hex(data),error:error.message}); }
  }
  private pollBoardTemperature() {
    const uid = this.identity[O.device_uid];
    if (this.error || this.nativeMode || !this.bus || this.bus.closed || this.node !== 1 || this.wire?.[0] !== schema.wire[0]
      || (Number(this.identity[O.feedback_fields]) & (1 << 11)) || !(uid instanceof Uint8Array)
      || uid.length !== 16 || hex(uid.subarray(12)) !== '49545134') return;
    // ITQ4 firmware pairs MBP node 1 with native node 0. Action 1 only reads its snapshot.
    this.boardSequence = this.boardSequence % 254 + 1;
    const request = {sequence:this.boardSequence,sentAt:now()};
    this.boardRequest = request;
    void this.bus.send(0x610,Uint8Array.of(0xd0,4,request.sequence,1,0,0,0,0)).catch(()=>{
      if (this.boardRequest === request) this.boardRequest = undefined;
    });
  }
  private receiveBoardTemperature(data:Uint8Array) {
    const request = this.boardRequest;
    if (!request || data.length !== 8 || data[1] !== request.sequence || now()-request.sentAt > .5) return;
    if (data[0] === 0xd2 && (data[7] & 0x80)) request.valid = Boolean(data[4] & 0x40);
    else if (data[0] === 0xd8) request.raw = view(data).getInt16(2,true);
    else return;
    if (request.valid === undefined || request.raw === undefined) return;
    this.boardReading = {temperature:request.valid && request.raw !== -32768 ? request.raw / 100 : null,at:request.sentAt};
    this.boardRequest = undefined;
  }
  response(channel, data) {
    try {
      const response = unpack(data), pending = this.pending.get(response.request);
      if (!pending || pending.channel !== channel || pending.opcode !== response.opcode) return;
      if (!(response.flags & 1) || response.body.length < 4) throw new Error('invalid response');
      const rc = view(response.body).getUint16(0,true), stage = response.body[2];
      if (response.body[3] || stage > 2 || rc >= results.length) throw new Error('invalid result');
      const decoded = decodeTlvs(response.body.slice(4));
      const dictionary = response.opcode === OP.read_transfer ? schema.compounds.transfer_response : objectSpecs;
      for (const [id,[type,value]] of Object.entries(decoded)) {
        if (response.major !== schema.wire[0] && Number(id) > 5) continue;
        const spec = dictionary[id];
        if (spec && type !== schema.types[Array.isArray(spec) ? spec[1] : spec.type]) throw new Error('response object type');
        if (type === 10 && response.opcode !== OP.read_transfer && spec) {
          const name = Object.keys(schema.objects).find(name => schema.objects[name].id === Number(id));
          const fields = schema.compounds[name] || {};
          for (const [field,[fieldType]] of Object.entries(value as Record<number, [number, unknown]>)) if (fields[field] && fieldType !== schema.types[fields[field][1]]) throw new Error('compound field type');
        }
      }
      this.wire = [response.major,response.minor];
      const result = Object.fromEntries(Object.entries(decoded).map(([id,[,value]]) => [id,value]));
      const identity = response.opcode === OP.identify ? result : this.identity;
      const legacyRead = stage === 1 && this.node === 1 && identity[O.hardware_identity] === '455V1.3 + 5014' &&
        identity[O.sdk_version] === '1.0.0' && [OP.identify, OP.read_objects, OP.read_state, OP.read_diagnostic, OP.read_transfer].includes(response.opcode);
      if (rc > 1) pending.reject(new Error(`驱动板拒绝：${results[rc]}`));
      else if(rc===1||stage!==2&&!legacyRead)this.event('motor_command_progress',{requestId:response.request,result:results[rc],stage});
      else pending.resolve({rc,stage,result});
    } catch (error) { this.event('motor_protocol_rejected',{channel,error:error.message}); }
  }
  request(opcode, body = new Uint8Array(), {mutation = false, channel = 0} = {}) {
    return this.queues[channel].run(async () => {
      if (this.nativeMode) throw new Error('原生控制运行期间不发送 MBP 请求');
      if (mutation) {
        if (!this.session) throw new Error('没有 MBP 控制会话');
        this.sequence++;
        body = concat(pack('QQII',this.bootId,this.session,this.generation,this.sequence),body);
      }
      const request = this.requestId = (this.requestId + 1) >>> 0 || 1;
      this.event('motor_command_request',{requestId:request,opcode,body:hex(body),sessionId:this.session.toString(),generation:this.generation,commandSeq:this.sequence});
      let timer;
      const reply = new Promise<{rc: number; stage: number; result: ReturnType<typeof values>}>((resolve,reject) => {
        this.pending.set(request,{channel,opcode,resolve,reject});
        timer = setTimeout(() => reject(new Error(`MBP ${opcode} 应答超时；动作不自动重发`)),3000);
      });
      const sending = this.channels[channel].start(packet(opcode,request,body));
      try {
        const response = await Promise.all([reply,sending]).then(([response]) => response);
        this.event('motor_command_response',{requestId:request,result:results[response.rc],stage:response.stage,objects:response.result});
        return response.result;
      } finally { clearTimeout(timer); this.pending.delete(request); }
    });
  }
  private connectQueue = new SerialQueue();
  connect(config) {return this.connectQueue.run(() => this.identifyConnection(config));}

  private async identifyConnection(config) {
    const opening = !this.bus || this.bus.closed || !!this.error;
    if (opening) {
      if (this.bus) await this.bus.close();
      this.node = Number(config.node ?? 1);
      if (!Number.isInteger(this.node) || this.node < 1 || this.node > 63) throw new Error('MBP 节点必须为 1–63');
      this.identity = {}; this.state = {}; this.sample = {}; this.stateAt = this.sampleAt = 0;
      this.bootId = 0n; this.bootTag = undefined; this.wire = undefined;
      this.stateUtc = this.sampleUtc = undefined;
      this.maximum = this.lastFaultEvent = undefined;
      this.assembler = new SampleAssembler();
      this.bus = new CanTransport(this.io,(id,data) => this.receive(id,data));
      // Let the CAN controller retry ISO-TP frames that lose bus arbitration.
      this.channels = [0,1].map(channel => new IsoTp(
        data => this.bus.send((channel ? CAN.diagnostic_request : CAN.request) + this.node,data,false),
        data => this.response(channel,data),channel ? 256 : 1024));
    }
    try {
      if (opening) await this.bus.open(config);
      return await this.identify();
    } catch (error) {
      if (!opening) throw error;
      const message = error.message === 'ISO-TP flow control timeout'
        ? `USB-CAN 已打开，节点 ${this.node} 未回应 MBP/1 握手。请确认驱动板已上电，并核对 CAN 接线和节点。`
        : error.message;
      try {await this.close();} finally {this.error = message;}
      throw new Error(message,{cause:error});
    }
  }
  private async identify() {
    this.error = '';
    const identity = await this.request(OP.identify);
    const required = [O.device_uid,O.boot_id,...(this.wire[0] === schema.wire[0] ? [O.control_modes,O.feedback_fields,O.dq_current_convention] : [])];
    if (required.some(id => identity[id] === undefined) || (identity[O.device_uid] as Uint8Array)?.length !== 16) throw new Error('缺少有效 MBP 核心身份／能力对象');
    this.boardRequest = this.boardReading = undefined;
    this.identity = identity; this.bootId = identity[O.boot_id] as bigint; this.identifiedAt = now(); this.identifiedUtc = utc();
    if (this.wire[0] === schema.wire[0]) {
      await this.request(OP.read_state);
      await this.wait(() => this.stateAt > 0,1000,'没有新鲜 STATUS');
    }
    clearInterval(this.heartbeatTimer); clearInterval(this.diagnosticTimer);
    const watchdogMs = Number(identity[O.device_watchdog_ms]);
    const heartbeatMs = watchdogMs > 250 ? Math.min(250,Math.floor(watchdogMs / 3)) : 250;
    let heartbeatPending = false;
    this.heartbeatTimer = setInterval(async () => {
      if (!this.session || heartbeatPending) return;
      heartbeatPending = true;
      try { await this.bus.send(CAN.control_heartbeat + this.node,pack('Q',this.session),false); }
      catch (error) { this.fail(error); }
      finally { heartbeatPending = false; }
    },heartbeatMs);
    this.pollBoardTemperature();
    this.diagnosticTimer = setInterval(() => { this.pollBoardTemperature(); if (!this.diagnosing) void this.diagnostics(); },1000);
    return this.snapshot();
  }
  async diagnostics() {
    if (this.nativeMode) return;
    this.diagnosing = true;
    try {
      if (this.wire[0] !== schema.wire[0]) { this.identity = await this.request(OP.identify); this.identifiedAt = now(); this.identifiedUtc = utc(); return; }
      Object.assign(this.identity,await this.request(OP.read_objects));
      if (Number(this.identity[O.optional_features] || 0) & 8) {
        const data = await this.request(OP.read_diagnostic,pack('H',1),{channel:1});
        this.maximum = {state:(data[O.maximum_state] as number) ?? 3,window:(data[O.maximum_window] as Record<number, [number, unknown]>) || {},updated_at:utc()};
        this.event('maximum_output_window',this.maximum);
      }
    } catch (error) { this.event('motor_diagnostic_error',{error:error.message}); }
    finally { this.diagnosing = false; }
  }
  async refreshReadiness() {
    this.snapshot();
    if (this.wire[0] !== schema.wire[0]) throw new Error('协议主版本不兼容，保持只读');
    const readiness = await this.request(OP.read_objects);
    if (readiness[O.readiness_flags] === undefined) throw new Error('驱动板未返回就绪状态');
    Object.assign(this.identity,readiness);
  }
  async wait(condition, timeout, message) {
    const deadline = now() + timeout / 1000;
    while (!condition()) { if (now() >= deadline) throw new Error(message); await sleep(10); }
  }
  async claim() {
    if (this.wire?.[0] !== schema.wire[0] || this.identity[O.dq_current_convention] !== 1) throw new Error('协议或 dq 电流定义不兼容，保持只读');
    const state = await this.request(OP.read_state), session = random64(), generation = Number(state[O.run_generation]) + 1;
    await this.request(OP.claim_control,pack('QQII',this.bootId,session,generation,1));
    this.session = session; this.generation = generation; this.sequence = 1;
  }
  async prepare(config): Promise<number> {
    if (!this.session) await this.claim();
    const result = await this.request(OP.prepare_run,objects(config),{mutation:true});
    for (const [id,value] of Object.entries(config)) if (result[id] !== value) throw new Error(`运行配置读回不一致：${id}`);
    if (!result[O.prepared_id]) throw new Error('缺少 prepared_id');
    Object.assign(this.identity,await this.request(OP.read_objects,pack('H',O.phase_protection_current)));
    return result[O.prepared_id] as number;
  }
  async start(prepared) {
    const threshold = now();
    await this.request(OP.start,objects({[O.prepared_id]:prepared}),{mutation:true});
    await this.wait(() => {
      if (this.stateAt > threshold && this.state.state === 4) throw new Error('设备启动触发保护');
      return this.stateAt > threshold && this.state.state === 2 && this.state.flags & 1 && this.sampleAt > threshold && this.sample.flags?.[2] & 1 && this.sample.flags?.[4] & 1;
    },2000,'没有新鲜 RUNNING/output_on 确认');
    this.event('motor_output_confirmed',{on:true});
  }
  setTarget(oid,value) { return this.request(OP.set_target,objects({[oid]:value}),{mutation:true}); }
  private v4Profile(): import('./foc-protocol.ts').FocProfile | null {
    const uid = this.identity[O.device_uid];
    const firmware = this.identity[O.firmware_version];
    const electricalV3 = (Number(this.identity[O.optional_features]) & electricalV3Feature) && /^0x[0-9a-f]{4,8}$/i.test(firmware);
    if (this.node!==1 || this.wire?.[0]!==schema.wire[0] || (!electricalV3 && !['0x096F','0x0970'].includes(firmware))
      || this.identity[O.dq_current_convention]!==1 || !(uid instanceof Uint8Array)
      || uid.length!==16 || hex(uid.subarray(12))!=='49545134') return null;
    const match = /^455 V0\.1\.3 \/ (5014|7010|8513)$/.exec(String(this.identity[O.hardware_identity]));
    return match ? focProfiles[`foc-${match[1]}`] : null;
  }

  async startControl(mode: MotorControlMode, target: number, checkCancelled: () => void, budget?: DynoBusBudget) {
    const snapshot=this.snapshot();
    if(budget && (mode!=='dyno' || !snapshot.capabilities.dynoBusBudget))throw new Error('当前驱动不支持显式测功母线预算');
    if(mode==='torque' || snapshot.capabilities.nativeControl || mode==='current_loop' && snapshot.capabilities.v4Current)return this.startNative(mode,target,checkCancelled);
    if(!snapshot.capabilities[mode==='dyno'?'dyno':'currentLoop'])throw new Error('驱动板未声明所选模式的完整能力');
    checkCancelled();
    const config={[O.run_mode]:mode==='dyno'?5:1,[O.direction]:1,[O.iq_target]:Math.round(target*1000),
      [O.phase_run_limit]:Math.min(Math.round(snapshot.limitA*1000),Number(snapshot.limits[O.phase_run_limit_max])),
      [O.bus_current_budget]:budget ? Math.round(finite(budget.busLimitA,'测功母线预算',.1,20)*1000) : 0,
      [O.bus_voltage_basis]:budget ? Math.round(finite(budget.busVoltageV,'测功电源电压',6,24)*1000) : 0,
      [O.negative_id_min]:0,[O.speed_soft_limit]:0};
    const prepared=await this.prepare(config);
    checkCancelled();
    await this.start(prepared);
    checkCancelled();
    if(mode==='current_loop')await this.wait(()=>this.snapshot().control.iq_target_ma===Math.round(target*1000),2000,'启动目标电流未获回读确认');
    checkCancelled();
  }
  async setControlCurrent(targetA: number) {
    const snapshot=this.snapshot(),caps=snapshot.capabilities;
    finite(targetA,'目标 Iq',caps.currentLoopMinA,caps.currentLoopMaxA);
    if(this.nativeLink && this.nativeMode==='current_loop')return this.setNativeCurrent(targetA);
    if(!caps.currentLoop || !this.session || snapshot.motor.mode!==1 || !snapshot.motor.output_on)throw new Error('电流环尚未运行');
    const threshold=now();
    await this.setTarget(O.iq_target,Math.round(targetA*1000));
    await this.wait(()=>this.sampleAt>threshold && this.snapshot().control.iq_target_ma===Math.round(targetA*1000),2000,'目标电流未获新鲜回读确认');
  }
  async startNative(mode: MotorControlMode, target: number, checkCancelled: () => void) {
    const caps = this.snapshot().capabilities;
    if (mode==='torque' && !caps.torque) throw new Error('当前驱动不支持力矩模式');
    const v4 = mode==='torque' || mode==='current_loop' && caps.v4Current ? this.v4Profile() : null;
    if (!(caps.nativeControl || v4) || this.session || this.nativeLink) throw new Error('当前驱动不支持所选原生控制模式，或控制会话仍在使用');
    const nativeProfile = v4 ?? focProfiles['foc-5014'];
    if (mode==='current_loop') finite(target,'目标 Iq',caps.currentLoopMinA,caps.currentLoopMaxA);
    const {action,state} = nativeStarts[mode];
    const value = mode==='dyno' ? 0 : focValue(nativeProfile,action,target);
    const generation = ++this.nativeGeneration;
    const electrical = caps.features & electricalV3Feature ? 3 : (caps.fields & 0x7000000)===0x7000000 ? 2 : undefined;
    const link = new FocLink(this.io,0,nativeProfile,this.bus,v4 ? {board:13,model:Number(v4.model),electrical} : undefined);
    this.nativeLink = link; this.nativeMode = mode; this.nativeSnapshot = undefined; this.nativeTarget = target; this.nativeStartSent = false;
    const check = () => {if(this.error)throw new Error(this.error);checkCancelled();if(generation !== this.nativeGeneration)throw new Error('启动已被停止取消');};
    // The firmware's native lease excludes MBP requests; finish existing reads before taking it.
    await Promise.all(this.queues.map(queue => queue.tail));
    await this.nativeQueue.run(async () => {
      check(); await link.command(0);
      const meta = await link.diagnostic(23,1000), uid = this.identity[O.device_uid] as Uint8Array;
      if (!(uid instanceof Uint8Array) || uid.length !== 16 || !uid.slice(0,12).every((byte,i) => byte === meta[128+i])) throw new Error('原生接口与当前驱动 UID 不一致，未启动');
      if (v4 && view(meta).getUint32(0,true)!==Number(this.identity[O.firmware_version])) throw new Error('原生 FOC v4 固件版本与 MBP 不一致');
      if (link.v4) this.switching = decodeFocSwitching(meta,link.v4.board);
      check();
      const before = await link.snapshot();
      if (before.state !== 8 || before.fault || !before.calibrated || !before.encoder_ok ||
          v4 && (!before.ntc_valid || !Number.isFinite(before.temperature) || before.temperature>=before.temperature_limit || before.vbus_v==null || before.vbus_v<6)) throw new Error('原生接口未确认电机就绪');
      check();
      this.event('motor_native_command',{action,value,mode});
      this.nativeStartSent = true;
      await link.command(action,value);
      check();
    });
    const feedbackDeadline = link.v4 ? v4FeedbackDeadline : 1.5;
    let confirmedAt = now();
    const poll = async () => {
      if (this.nativePolling || generation !== this.nativeGeneration) return;
      this.nativePolling = true;
      try {
        await this.nativeQueue.run(async () => {
          check();
          await link.command(6,0,link.v4 ? 100 : 250);
          check();
          const snapshot = await link.snapshot({timeout:link.v4 ? 120 : 250}); check();
          if (link.v4 && now()-confirmedAt >= feedbackDeadline) throw new Error('原生控制状态反馈过期');
          this.nativeSnapshot = snapshot; this.nativeSnapshotAt = confirmedAt = now(); this.nativeSnapshotUtc = utc();
          this.event('motor_native_snapshot',{...snapshot,receivedAt:this.nativeSnapshotUtc,mode});
        });
      } catch(error) {
        if (generation !== this.nativeGeneration) return;
        if (link.v4 && error instanceof FocReplyTimeout && now()-confirmedAt < feedbackDeadline) {
          const adapter = link.bus.decoder;
          this.event('motor_native_reply_missed',{
            mode, action:error.action, frames:error.frames, error:error.message,
            ...(adapter instanceof ZqwlDecoder ? {adapterStatus:adapter.heartbeat?.[10],dropped:adapter.dropped} : {}),
          });
        } else this.fail(error);
      }
      finally {this.nativePolling = false;}
    };
    this.nativeTimer = setInterval(() => {void poll();},link.v4 ? 60 : 150);
    await poll(); check();
    await this.wait(() => {
      check();
      if(this.nativeSnapshot?.fault)throw new Error(v4 && this.nativeSnapshot.fault===3 ? '驱动板保护：相电流过流（厂家代码 3）' : `原生控制启动故障 ${this.nativeSnapshot.fault}`);
      return this.nativeSnapshot?.state === state && now()-this.nativeSnapshotAt < feedbackDeadline;
    },2000,'未收到原生模式与输出开启确认');
    this.event('motor_output_confirmed',{on:true});
  }
  async setNativeCurrent(targetA: number) {
    return this.setNativeTarget('current_loop',targetA);
  }
  async setControlTorque(targetNm: number) {
    return this.setNativeTarget('torque',targetNm);
  }
  private async setNativeTarget(mode: 'current_loop' | 'torque', target: number) {
    const torque = mode === 'torque', label = torque ? '力矩模式' : '电流环';
    const generation = this.nativeGeneration;
    return this.nativeQueue.run(async () => {
      if(this.error || this.nativeMode !== mode || !this.nativeLink || generation !== this.nativeGeneration)throw new Error(`${label}未运行`);
      const {motor,readiness}=this.snapshot();
      if(motor.fault || !motor.output_on || motor.mode!==(torque ? 2 : 1))throw new Error(readiness.detail || `${label}已退出`);
      const action = torque ? 13 : 9;
      const value = focValue(this.nativeLink.profile,action,target);
      this.event('motor_native_command',{action,value,mode});
      await this.nativeLink.command(action,value);
      this.nativeTarget = target;
    });
  }
  async clearKnownFault(checkStopped: () => void) {
    if (!this.bus || this.bus.closed || this.node !== 1 || this.session || this.nativeLink) throw new Error('驱动未连接、节点不匹配或控制会话仍在使用');
    const uid = this.identity[O.device_uid] as Uint8Array, hardware = this.identity[O.hardware_identity], version = this.identity[O.firmware_version];
    const model = hardware === '455V1.3 + 5014' && version === '0x0914' ? 'foc-5014' : hardware === '455V1.3 + 8513' && version === '0x0916' ? 'foc-8513' : null;
    const v4=this.v4Profile();
    if ((!model && !v4) || !(uid instanceof Uint8Array) || uid.length !== 16) throw new Error('当前驱动身份或固件不支持此清故障方式');
    const link = new FocLink(this.io,0,v4 ?? focProfiles[model],this.bus,v4 ? {board:13,model:Number(v4.model)} : undefined);
    this.nativeLink = link;
    try {
      checkStopped();
      const meta = await link.diagnostic(23,1000);
      if (!uid.slice(0,12).every((byte,i) => byte === meta[128+i])) throw new Error('原生接口与当前驱动 UID 不一致，未清除故障');
      if (v4 && view(meta).getUint32(0,true)!==Number(version)) throw new Error('清故障前固件版本核对失败');
      checkStopped();
      await link.command(v4 ? 25 : 20);
      const threshold = now();
      await this.wait(() => this.stateAt > threshold && this.state.state===0 && !(this.state.flags & 5),2000,'板端尚未回报故障解除且输出关闭');
      await this.refreshReadiness();
      const snapshot = this.snapshot();
      if (this.session || snapshot.motor.output_on || snapshot.motor.fault || snapshot.motor.state === 4 || !(snapshot.readiness.flags & 1)) throw new Error(`设备仍未就绪：${snapshot.readiness.detail || '状态未解除'}`);
      return snapshot;
    } finally { this.nativeLink = undefined; }
  }
  async stop() {
    if (!this.bus || this.bus.closed) throw new Error('CAN 未连接，不能确认电机停止');
    this.nativeGeneration++; clearInterval(this.nativeTimer);
    let nativeError;
    if(this.nativeMode && this.nativeLink) {
      const link = this.nativeLink;
      link.fail(new Error('控制已被停止取消'));
      try {await this.nativeQueue.run(async () => {if(this.nativeStartSent){this.event('motor_native_command',{action:5,value:0});await link.command(5);}});}
      catch(error) {nativeError = error;}
      finally {this.nativeLink = undefined; this.nativeMode = undefined; this.nativeSnapshot = undefined; this.nativeStartSent = false;}
    }
    this.session = 0n;
    for (const channel of this.channels) channel.reset();
    for (const pending of this.pending.values()) pending.reject(new Error('控制已被停止取消'));
    this.pending.clear();
    const id = random32(), threshold = now();
    await this.bus.send(CAN.stop + this.node,concat(new TextEncoder().encode('STOP'),pack('I',id)),false);
    await this.wait(() => this.stateAt > threshold && this.state.lastStopId === id && !(this.state.flags & 1) && [0,4].includes(this.state.state),2000,'STOP 未获新鲜输出关闭确认');
    if (nativeError) this.event('motor_native_stop_ack_failed',{error:nativeError.message,lastStopId:id});
    this.event('motor_output_confirmed',{on:false});
    return {lastStopId:id,deviceDisabled:true};
  }
  async readFrozen() {
    const result = await this.request(OP.read_diagnostic,pack('H',3),{channel:1});
    const descriptor = result[O.frozen_transfer_descriptor], get = id => descriptor[id][1];
    const dataset = get(1), total = get(5), crc = get(6);
    let data = new Uint8Array();
    while (data.length < total) {
      const part = await this.request(OP.read_transfer,concat(tlv(1,3,dataset),tlv(2,3,data.length),tlv(3,2,Math.min(160,total - data.length))),{channel:1}) as {1: number; 2: number; 3: Uint8Array; 4: number};
      if (part[1] !== dataset || part[2] !== data.length || !part[3]?.length || crc32(part[3]) !== part[4]) throw new Error('冻结数据块校验失败');
      data = concat(data,part[3]);
    }
    if (data.length !== total || crc32(data) !== crc) throw new Error('冻结数据集不完整');
    return {descriptor,data};
  }
  snapshot() {
    if (!Object.keys(this.identity).length || this.error) throw new Error(this.error || '电机未识别');
    if (this.wire[0] !== schema.wire[0]) {
      if (now() - this.identifiedAt > 3) throw new Error('只读身份反馈过期');
      return {wireProtocol:this.wire,deviceUid:hex(this.identity[O.device_uid]),bootId:this.bootId.toString(),version:this.identity[O.firmware_version],sdkVersion:this.identity[O.sdk_version],capabilities:{modes:0,fields:0,features:0,maximumOutput:false},readiness:{flags:0,detail:'协议主版本不兼容，仅允许身份读取与 STOP'},motor:{available:false,output_on:null},feedback:{stale:true,position_stale:true},ntc:{valid:false}};
    }
    const native = this.nativeMode && this.nativeSnapshot;
    if (native ? now()-this.nativeSnapshotAt >= (this.nativeLink?.v4 ? v4FeedbackDeadline : 1.5) : now()-this.stateAt > 1.5)
      throw new Error(native ? '原生控制状态反馈过期' : 'MBP 状态反馈过期');
    const f = this.sample.fields || {}, flags = this.sample.flags || {}, age = now() - this.sampleAt;
    const valid = id => f[id] !== undefined && flags[id] & 1 && age <= 1.5;
    const number = (id,scale = 1000) => valid(id) ? (f[id] | 0) / scale : null;
    const measured = (id:number,scale=1000) => flags[id] & 2 ? null : number(id,scale);
    const position = BigInt.asIntN(64,BigInt(f[7] || 0) << 32n | BigInt(f[6] || 0));
    const positionValid = Boolean(valid(6) && valid(7)), readiness = this.identity[O.readiness_flags] || 0;
    const modes = this.identity[O.control_modes], features = Number(this.identity[O.optional_features] || 0), fields = Number(this.identity[O.feedback_fields]);
    const iqMax = this.identity[O.iq_max], limit = this.identity[O.phase_protection_current], state = this.state;
    const nativeControl = this.node === 1 && this.identity[O.hardware_identity] === '455V1.3 + 5014';
    const caps = controlCapabilities(this.identity,nativeControl?focProfiles['foc-5014'].current:null), v4 = this.v4Profile();
    const torqueLimitNm = v4?.torque ?? (nativeControl ? focProfiles['foc-5014'].torque : null);
    // Retain the board firmware's dyno current margin below its measured phase trip.
    const nativeCeiling = v4 ? Math.min(v4.current,Math.max(0,(Number(this.identity[O.phase_protection_current])-300)/1000)) : 0;
    const nativeMin = v4 && caps.currentLoopMinA!=null ? Math.max(-nativeCeiling,caps.currentLoopMinA) : null;
    const nativeMax = v4 && caps.currentLoopMaxA!=null ? Math.min(nativeCeiling,caps.currentLoopMaxA) : null;
    const v4Current = !caps.currentLoop && nativeMin!=null && nativeMin<0 && nativeMax!=null && nativeMax>0;
    const dynoBusBudget = !!v4 && caps.dyno && !!(features & electricalV3Feature) && Number(this.identity[O.firmware_version])===0x0971;
    const pwmHz = this.identity[O.pwm_switching_frequency_hz] as number | undefined;
    const deadTimeNs = this.identity[O.mcu_pwm_dead_time_ns] as number | undefined;
    const switching = features & electricalV3Feature && (pwmHz || deadTimeNs!=null) ? {
      ...this.switching,
      pwmHz:pwmHz || this.switching?.pwmHz || null,
      deadTimeNs:deadTimeNs ?? this.switching?.deadTimeNs ?? null,
      ...(pwmHz ? {switchingFrequencySource:'drive_mbp'} : {}),
      ...(deadTimeNs!=null ? {deadTimeSource:'drive_mbp'} : {}),
    } : this.switching;
    const raw = Object.fromEntries(Object.entries((this.maximum?.window || {}) as Record<string, [number, unknown]>).map(([id,[,value]]) => [id,value])) as Record<number, unknown> & {[K in 7 | 8 | 9 | 10 | 11]?: number};
    const boardAge = this.boardReading ? now()-this.boardReading.at : Infinity;
    const boardTemperature = fields & (1 << 11) ? number(11) : boardAge <= 1.5 ? this.boardReading?.temperature : null;
    const snapshot = {motorProfile:profile.motor,profileProvenance:profile.provenance,wireProtocol:this.wire,sdkVersion:this.identity[O.sdk_version],version:this.identity[O.firmware_version],deviceUid:hex(this.identity[O.device_uid]),bootId:this.bootId.toString(),node:this.node,
      capabilities:{modes,fields,features,nativeControl,...caps,torque:torqueLimitNm!=null,torqueLimitNm,dynoBusBudget,...(v4Current ? {v4Current,adapter:'foc-v4' as const,currentLoop:true,currentLoopMinA:nativeMin,currentLoopMaxA:nativeMax} : {}),maximumOutput:Boolean(modes & 1 << 5 && features & 1 && this.identity[O.available_iq] !== undefined && this.identity[O.active_limits] !== undefined),coherentSample:Boolean(features & 4)},
      dynamicLimits:{availableIqA:(this.identity[O.available_iq] || 0) / 1000,activeLimits:this.identity[O.active_limits]},limits:Object.fromEntries(Object.entries(this.identity).filter(([id]) => Number(id) >= 0x200 && Number(id) < 0x300)),
      readiness:{flags:readiness,detail:v4 && this.identity[O.vendor_fault_code]===3 ? '相电流过流' : this.identity[O.readiness_detail],faultCategory:this.identity[O.fault_category],vendorCode:this.identity[O.vendor_fault_code],lastFaultEvent:this.lastFaultEvent},
      motor:{available:true,mode:state.mode,state:state.state,state_name:['DISABLED','STARTING','RUNNING','STOPPING','FAULT'][state.state],output_on:Boolean(state.flags & 1),fault:Boolean(state.flags & 4),fault_reason:this.identity[O.vendor_fault_code],updated_at:this.stateUtc,age_s:now() - this.stateAt},
      phaseVoltage:{ua_v:measured(24),ub_v:measured(25),uc_v:measured(26),updated_at:this.sampleUtc},
      boardElectrical:{estimatedPhaseVoltageV:[24,25,26].map(id=>flags[id] & 2 ? number(id) : null),
        estimatedBusCurrentA:flags[14] & 2 ? number(14) : null,updated_at:this.sampleUtc},
      switching,
      phaseCurrent:{ia_mA:measured(16,1),ib_mA:measured(17,1),ic_mA:measured(18,1),stale:![16,17,18].some(id=>measured(id,1)!=null),updated_at:this.sampleUtc},
      encoder:{valid:positionValid,stale:!positionValid,electrical_calibrated:Boolean(readiness & 4),electrical_angle_valid:Boolean(readiness & 32)},
      boardNtc:{temp_c:boardTemperature ?? null,valid:boardTemperature != null,age_s:fields & (1 << 11) ? age : boardAge},
      ntc:{temp_c:number(10),valid:Boolean(valid(10)),sourceDeviceTimeUs:valid(21) && valid(22) ? (BigInt(f[22]) << 32n | BigInt(f[21])).toString() : null,limit_c:this.identity[O.motor_temperature_trip] / 1000 || null,over:Boolean(readiness & 8),fault:!valid(10),tripped_latched:Boolean(readiness & 16 && this.identity[O.fault_category] === 3),age_s:age},
      feedback:{vbus_v:measured(8),bus_current_a:measured(9),iq_a:number(2),id_a:number(4),iq_reference_a:number(3),speed_rpm:number(5),position_deg:positionValid ? Number(position) / 1000000 * 360 : null,positionMicroturns:positionValid ? position.toString() : null,deviceTimeUs:(BigInt(f[1] || 0) << 32n | BigInt(f[0] || 0)).toString(),sampleSeq:this.sample.seq,stale:!valid(2),position_stale:!positionValid,updated_at:this.sampleUtc,position_at:this.sampleUtc},
      control:{mode:state.mode,state:state.state,iq_target_ma:number(12,1),updated_at:this.sampleUtc},receivedAt:this.sampleUtc,limitA:limit ? limit / 1000 : null,supportedMaxA:iqMax ? iqMax / 1000 : null,
      maximumOutput:this.maximum ? {state:this.maximum.state,receivedAt:this.maximum.updated_at,updated_at:this.maximum.updated_at,schema:raw[1],windowId:raw[2],mcuTimeUs:raw[3],iqReferenceA:(raw[7] || 0) / 1000,idReferenceA:(raw[8] || 0) / 1000,operatingCurrentA:(raw[9] || 0) / 1000,voltageLimitV:this.identity[O.dq_voltage_limit] / 1000,flags:raw[6],iqMeanA:(raw[10] || 0) / 1000,idMeanA:(raw[11] || 0) / 1000,raw} : null};
    if (!native) return jsonValue(snapshot);
    const stamp = this.nativeSnapshotUtc, nativeAge = now()-this.nativeSnapshotAt;
    const fault = !!native.fault || native.state === 10, on = focRunning(native.state);
    const nativeState = fault ? 4 : on ? 2 : 0, mode = native.state === 17 ? 5 : native.state === 15 ? 2 : native.state === 11 ? 1 : 0;
    const nativePositionValid = native.encoder_ok && native.calibrated;
    const readyFlags = (native.state === 8 && !fault && nativePositionValid && native.ntc_valid ? 1 : 0) |
      (native.encoder_ok ? 2 : 0) | (native.calibrated ? 4 : 0) | (nativePositionValid ? 32 : 0);
    const targetA = this.nativeMode === 'dyno' ? native.dyno_iq_target : this.nativeMode === 'current_loop' ? this.nativeTarget : null;
    const phaseCurrent = native.phaseCurrentMa;
    return jsonValue({...snapshot,feedbackSource:this.nativeLink.v4?'foc-v4':'foc-5014',dynamicLimits:null,maximumOutput:null,
      readiness:{flags:readyFlags,detail:fault ? (this.nativeLink.v4 && native.fault===3 ? '相电流过流' : `原生驱动故障 ${native.fault}`) : on ? '运行中' : '输出已关闭',faultCategory:this.nativeLink.v4 && native.fault===3 ? 2 : null,vendorCode:native.fault,lastFaultEvent:null},
      motor:{available:true,mode,state:nativeState,state_name:fault ? 'FAULT' : on ? 'RUNNING' : 'DISABLED',output_on:on,fault,fault_reason:native.fault,updated_at:stamp,age_s:nativeAge},
      phaseCurrent:{ia_mA:phaseCurrent?.[0]??null,ib_mA:phaseCurrent?.[1]??null,ic_mA:phaseCurrent?.[2]??null,
        stale:!phaseCurrent?.some(Number.isFinite),updated_at:phaseCurrent ? stamp : null},
      phaseVoltage:{ua_v:null,ub_v:null,uc_v:null,updated_at:null},
      boardElectrical:{estimatedPhaseVoltageV:native.phaseVoltageMv?.map(value=>value==null ? null : value/1000),
        estimatedBusCurrentA:native.estimatedBusCurrentMa==null ? null : native.estimatedBusCurrentMa/1000,
        sampleTimeLowUs:native.electricalSampleTimeLowUs,updated_at:stamp},
      encoder:{valid:nativePositionValid,stale:false,electrical_calibrated:native.calibrated,electrical_angle_valid:nativePositionValid},
      boardNtc:this.nativeLink.v4 ? {temp_c:native.board_temperature,valid:native.board_temperature!=null,age_s:nativeAge} : snapshot.boardNtc,
      ntc:{temp_c:native.temperature,valid:native.ntc_valid,sourceDeviceTimeUs:null,limit_c:native.temperature_limit,over:native.temperature != null && native.temperature >= native.temperature_limit,fault:!native.ntc_valid,tripped_latched:false,age_s:nativeAge},
      feedback:{iq_a:native.iq,id_a:native.id,iq_reference_a:this.nativeMode === 'dyno' ? native.dyno_iq_target : null,speed_rpm:native.rpm,position_deg:nativePositionValid ? native.position_deg : null,positionMicroturns:null,deviceTimeUs:null,sampleSeq:null,stale:false,position_stale:!nativePositionValid,updated_at:stamp,position_at:stamp,vbus_v:native.vbus_v},
      control:{mode,state:nativeState,iq_target_ma:targetA==null ? null : targetA*1000,updated_at:stamp},receivedAt:stamp});
  }
  async close() { clearInterval(this.heartbeatTimer); clearInterval(this.diagnosticTimer); this.fail(new Error('CAN connection closed')); if (this.bus) await this.bus.close(); }
}
