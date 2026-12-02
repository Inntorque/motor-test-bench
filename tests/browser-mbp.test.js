import {VirtualBoard} from './fixtures/virtual-mbp.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {CurrentMotor} from '../browser/control.ts';
import {MotorDevice} from '../browser/motor.ts';
import {CAN,OP,O,schema,IsoTp,packet,unpack,objects,values,tlv} from '../browser/mbp-codec.ts';
import {concat,crc32,pack,view,sleep,hex} from '../browser/bytes.ts';
import {zqwlFrame} from '../browser/transports.ts';

test('an unpowered drive releases its CAN port and can reconnect once powered',async t => {
  const board = new VirtualBoard(), io = board.call.bind(board);
  let powered = false, open = false;
  board.call = async (method,args) => {
    if (method === 'serial-open') {assert.equal(open,false);open = true;}
    if (method === 'serial-close') {assert.equal(open,true);open = false;}
    if (method === 'serial-write' && args.data[0] === 0x5a && !powered) return;
    return io(method,args);
  };
  const device = new MotorDevice(board);
  t.after(() => device.close());
  const config = {device:'virtual-test-only',node:1,interface:'zqwl',baud:500000};
  await assert.rejects(device.connect(config),/节点 1 未回应 MBP\/1 握手/);
  assert.equal(open,false);
  assert.equal(board.listeners.size,0);
  assert.equal(device.pending.size,0);
  powered = true;
  const timer = setInterval(() => board.publish(),50);
  t.after(() => clearInterval(timer));
  const status = await device.connect(config);
  assert.equal(status.motor.output_on,false);
  assert.deepEqual(board.commands.map(({opcode}) => opcode),[OP.identify,OP.read_state]);
});

test('maximum output reads current drive readiness before authorizing a start',async t => {
  const board = new VirtualBoard(), device = new MotorDevice(board), motor = new CurrentMotor(device,{});
  const timer = setInterval(() => board.publish(),50);
  t.after(async () => {clearInterval(timer);await device.close();});
  await motor.connect({device:'virtual-test-only',node:1,interface:'zqwl',baud:500000});

  device.identity[O.readiness_flags] &= ~1;
  device.identity[O.readiness_detail] = 'cached not ready';
  assert.equal(motor.status().snapshot.startBlockReason,'cached not ready');
  await motor.start({mode:'maximum_output',busLimitA:20,busVoltageV:24});
  await device.wait(() => motor.run.phase === 'running',1500,'fixture did not start');
  const opcodes = board.commands.map(command => command.opcode);
  assert.ok(opcodes.includes(OP.read_objects) && opcodes.indexOf(OP.read_objects) < opcodes.indexOf(OP.claim_control));
  await motor.stop();
  await motor.task;

  board.identity[O.readiness_flags] &= ~1;
  board.identity[O.readiness_detail] = 'drive still not ready';
  const before = board.commands.filter(command => command.opcode === OP.prepare_run).length;
  await assert.rejects(motor.start({mode:'maximum_output'}),/drive still not ready/);
  assert.equal(board.commands.filter(command => command.opcode === OP.prepare_run).length,before);
});

test('ZQWL uses normal CAN transmission for multi-frame MBP preparation',async t => {
  const board = new VirtualBoard(), deliver = board.call.bind(board);
  const device = new MotorDevice(board);
  const timer = setInterval(() => board.publish(),50);
  t.after(async () => {clearInterval(timer);await device.close();});
  const modes = [];
  board.call = async (method,args) => {
    if (method === 'serial-write' && args.data[0] === 0x5a) {
      const frame = args.data;
      if (((frame[5] << 8) | frame[6]) === CAN.request + 1) {
        modes.push(frame[2] & 0xc0);
        // Model an arbitration loss that the adapter only recovers in normal mode.
        if (frame[7] === 0x28 && (frame[2] & 0xc0)) return;
      }
    }
    return deliver(method,args);
  };
  await device.connect({device:'virtual-test-only',node:1,interface:'zqwl',baud:500000});
  const prepared = await device.prepare({[O.run_mode]:5,[O.direction]:1,[O.iq_target]:0,
    [O.phase_run_limit]:0,[O.bus_current_budget]:20000,[O.bus_voltage_basis]:24000,
    [O.negative_id_min]:0,[O.speed_soft_limit]:0});
  assert.equal(prepared,88);
  assert.ok(modes.length > 8 && modes.every(mode => mode === 0));
  assert.equal(board.commands.filter(({opcode}) => opcode === OP.prepare_run).length,1);
  assert.equal(device.snapshot().motor.output_on,false);
  assert.ok(!board.commands.some(({opcode}) => opcode === OP.start));
});

test('500 ms drive watchdog survives a missed dyno heartbeat and expires on sustained loss',async t=>{
  const board=new VirtualBoard(), device=new MotorDevice(board), motor=new CurrentMotor(device,{});
  board.identity[O.device_watchdog_ms]=500;
  const write=board.call.bind(board), modes=[];
  let received=0, dropped=0, dropAll=false, refreshedAt=performance.now(), expired=false;
  board.call=async(method,args)=>{
    if(method==='serial-write' && args.data[0]===0x5a){
      const frame=args.data, id=frame[5]<<8|frame[6];
      if(id===CAN.control_heartbeat+1 || id===CAN.stop+1){
        modes.push(frame[2]&0xc0);
        if(frame[2]&0xc0)return; // A one-shot frame loses arbitration.
      }
      if(id===CAN.control_heartbeat+1){
        if(dropAll || (received===1 && !dropped)){dropped++;return;}
        received++;refreshedAt=performance.now();
      }
    }
    return write(method,args);
  };
  const timer=setInterval(()=>{
    if(!board.session)refreshedAt=performance.now();
    else if(performance.now()-refreshedAt>500){board.state=4;board.session=0n;expired=true;}
    board.publish();
  },20);
  t.after(async()=>{clearInterval(timer);await device.close();});
  await motor.connect({device:'fixture',interface:'zqwl',node:1});
  await motor.start({mode:'dyno'});
  await device.wait(()=>received>=3 || expired,1600,'drive received too few heartbeats');
  assert.equal(dropped,1);
  assert.equal(expired,false);
  assert.equal(motor.run.phase,'running');
  dropAll=true;
  await device.wait(()=>expired && !motor.run.running,1600,'watchdog loss did not stop the run');
  await motor.task;
  assert.match(motor.run.reason,/驱动板保护/);
  assert.equal(motor.run.stopConfirmed,true);
  assert.ok(modes.length>=4 && modes.every(mode=>mode===0));
  assert.equal(board.commands.filter(r=>r.opcode===OP.start).length,1);
});

test('drive limiting at high current keeps dyno running until actual overcurrent',async t=>{
  const board=new VirtualBoard(), device=new MotorDevice(board), motor=new CurrentMotor(device,{});
  let actualIqMa=29990;
  const publish=board.toHost.bind(board);
  board.toHost=(id,data)=>{
    if(id===CAN.sample+1 && data[2]===2 && board.state===2)view(data).setInt32(4,actualIqMa,true);
    publish(id,data);
  };
  const timer=setInterval(()=>board.publish(),30);
  t.after(async()=>{clearInterval(timer);await device.close();});
  await motor.connect({device:'fixture',interface:'zqwl',node:1});
  await motor.start({mode:'dyno'});
  await device.wait(()=>motor.run.phase==='running',1500,'dyno did not start');
  board.identity[O.active_limits]=31;
  board.identity[O.available_iq]=29990;
  await device.wait(()=>device.snapshot().dynamicLimits.activeLimits===31,1800,'active limits were not refreshed');
  assert.equal(device.snapshot().feedback.iq_a,29.99);
  assert.equal(device.snapshot().dynamicLimits.availableIqA,29.99);
  assert.equal(motor.run.running,true);
  actualIqMa=34000;
  await device.wait(()=>!motor.run.running,1000,'actual overcurrent did not stop the run');
  await motor.task;
  assert.match(motor.run.reason,/实际电流超过设备电流保护限值/);
  assert.equal(motor.run.stopConfirmed,true);
});

test('verified FOC firmware echoes an explicit dyno bus budget before START; plain dyno uses board defaults',async t=>{
  const board=new VirtualBoard(), device=new MotorDevice(board), motor=new CurrentMotor(device,{});
  board.identity[O.device_uid].set(new TextEncoder().encode('ITQ4'),12);
  Object.assign(board.identity,{[O.hardware_identity]:'455 V0.1.3 / 7010',[O.firmware_version]:'0x0971',[O.optional_features]:37n});
  const timer=setInterval(()=>board.publish(),30);
  t.after(async()=>{clearInterval(timer);await device.close();});
  await motor.connect({device:'fixture',interface:'zqwl',node:1});
  assert.equal(device.snapshot().capabilities.dynoBusBudget,true);
  await motor.start({mode:'dyno',busLimitA:20,busVoltageV:24});
  await device.wait(()=>motor.run.phase==='running',1000,'plain dyno did not start');
  assert.equal(board.config[O.bus_current_budget],0);
  assert.equal(board.config[O.bus_voltage_basis],0);
  await motor.stop();await motor.task;
  const budget={busLimitA:8.125,busVoltageV:23.5};
  await motor.start({mode:'dyno'},budget);
  await device.wait(()=>motor.run.phase==='running',1000,'budgeted dyno did not start');
  assert.equal(board.config[O.bus_current_budget],8125);
  assert.equal(board.config[O.bus_voltage_basis],23500);
  await motor.stop();await motor.task;

  const channel=board.channels[0], send=channel.start.bind(channel);
  channel.start=bytes=>{
    const reply=unpack(bytes);
    if(reply.opcode!==OP.prepare_run)return send(bytes);
    const applied={...values(reply.body.slice(4)),[O.bus_current_budget]:5000};
    return send(packet(reply.opcode,reply.request,concat(reply.body.slice(0,4),objects(applied)),1));
  };
  await motor.start({mode:'dyno'},budget);await motor.task;
  assert.match(motor.run.reason,/运行配置读回不一致/);
  assert.equal(board.commands.filter(command=>command.opcode===OP.start).length,2);
  device.identity[O.hardware_identity]='Third-party MBP drive';
  assert.equal(device.snapshot().capabilities.dynoBusBudget,false);
  await assert.rejects(device.startControl('dyno',0,()=>{},budget),/不支持显式测功母线预算/);
});

test('same-sample signed phase overcurrent is detected even when both dq components are below the limit',async t=>{
  const board=new VirtualBoard(),device=new MotorDevice(board),motor=new CurrentMotor(device,{});
  const publish=board.toHost.bind(board);
  const fields={2:24000,4:24000,16:-33941,17:16970,18:16971};
  let flags=3;
  board.toHost=(id,data)=>{
    if(id===CAN.sample+1 && board.state===2 && Object.hasOwn(fields,data[2])){
      view(data).setInt32(4,fields[data[2]],true);
      if(data[2]===16)data[3]=flags;
    }
    publish(id,data);
  };
  const timer=setInterval(()=>board.publish(),20);
  t.after(async()=>{clearInterval(timer);await device.close();});
  await motor.connect({device:'fixture',interface:'zqwl',node:1});
  await motor.start({mode:'dyno'});
  await device.wait(()=>motor.run.phase==='running',1000,'dyno did not start');
  for(const invalidFlags of [3,0]){
    flags=invalidFlags;
    await sleep(120);
    assert.equal(device.snapshot().phaseCurrent.ia_mA,null);
    assert.equal(motor.run.running,true);
  }
  const sample=device.snapshot();
  sample.phaseCurrent.ia_mA=-33941;
  sample.phaseCurrent.updated_at-=2;
  assert.doesNotThrow(()=>motor.healthy(sample));
  flags=1;
  await device.wait(()=>!motor.run.running,1000,'measured phase overcurrent did not stop the run');
  await motor.task;
  assert.match(motor.run.reason,/板端实测相电流/);
  assert.equal(motor.run.stopConfirmed,true);
});

test('a latched MBP fault is stopped before looking up its category and vendor code',async t=>{
  const board=new VirtualBoard(), device=new MotorDevice(board), motor=new CurrentMotor(device,{});
  const publish=board.toHost.bind(board), events=[];
  let fault=false;
  board.toHost=(id,data)=>{
    if(fault && id===CAN.status+1){
      data[0]=4;data[2]=4;
      if(view(data).getUint32(4,true))events.push('stop-confirmed');
    }
    publish(id,data);
  };
  const request=board.request.bind(board);
  board.request=(channel,raw)=>{
    if(fault && unpack(raw).opcode===OP.read_objects)events.push('read-fault');
    return request(channel,raw);
  };
  const timer=setInterval(()=>board.publish(),25);
  t.after(async()=>{clearInterval(timer);await device.close();});
  await motor.connect({device:'fixture',interface:'zqwl',node:1});
  clearInterval(device.diagnosticTimer);
  await motor.start({mode:'dyno'});
  await device.wait(()=>motor.run.phase==='running',1000,'dyno did not start');
  Object.assign(board.identity,{[O.fault_category]:3,[O.vendor_fault_code]:15,[O.readiness_flags]:16,[O.readiness_detail]:'drive fault'});
  fault=true;
  await motor.task;
  assert.ok(events.includes('stop-confirmed'));
  assert.ok(events.indexOf('read-fault')>events.indexOf('stop-confirmed'));
  assert.match(motor.run.reason,/分类 3，厂家代码 15/);
  assert.equal(motor.run.stopConfirmed,true);
});

test('browser USB-CAN -> ISO-TP -> MBP client identifies, prepares, starts maximum Iq, reads frozen data and confirms STOP',async t => {
  const board = new VirtualBoard(), events = [], device = new MotorDevice(board,(kind,data) => events.push([kind,data]));
  t.after(async () => {await device.close();clearInterval(board.timer);});
  board.timer = setInterval(() => board.publish(),50);
  const initial = await device.connect({device:'virtual-test-only',node:1,interface:'zqwl',baud:500000});
  assert.equal(initial.deviceUid,'000102030405060708090a0b0c0d0e0f');assert.equal(initial.bootId,'1234605616436508552');assert.equal(initial.capabilities.maximumOutput,true);
  assert.equal(initial.feedback.positionMicroturns,'-1234567890123');assert.equal(initial.motor.output_on,false);
  const prepared = await device.prepare({[O.run_mode]:5,[O.direction]:1,[O.iq_target]:0,[O.phase_run_limit]:0,[O.bus_current_budget]:20000,[O.bus_voltage_basis]:24000,[O.negative_id_min]:0,[O.speed_soft_limit]:0});
  assert.equal(prepared,88);await device.start(prepared);
  const active = device.snapshot();assert.equal(active.motor.output_on,true);assert.equal(active.feedback.iq_reference_a,27);assert.equal(active.feedback.iq_a,26.8);assert.equal(active.feedback.id_a,-.4);assert.equal(active.ntc.temp_c,25);assert.equal(active.boardNtc.temp_c,26);
  const claim = board.commands.find(request => request.opcode === OP.claim_control);assert.equal(view(claim.body).getBigUint64(0,true),board.boot);assert.equal(view(claim.body).getUint32(16,true),1);
  const frozen = await device.readFrozen();assert.deepEqual(frozen.data,board.trace);
  const stopped = await device.stop();assert.equal(stopped.deviceDisabled,true);assert.equal(device.snapshot().motor.output_on,false);assert.equal(device.session,0n);assert.equal(device.pending.size,0);
  assert.equal(events.some(([kind]) => kind === 'motor_protocol_rejected'),false);
});

test('ITQ4 reads board NTC independently through its read-only native snapshot',async t=>{
  const board=new VirtualBoard(),device=new MotorDevice(board),transport=board.call.bind(board);
  board.identity[O.device_uid].set(new TextEncoder().encode('ITQ4'),12);
  board.identity[O.feedback_fields]&=~(1n<<11n);
  let sequence,requests=0;
  board.call=async(method,args)=>{
    const frame=args.data;
    if(method==='serial-write' && (frame[5]<<8|frame[6])===0x610){
      const data=frame.slice(7,-1);
      sequence=data[2];requests++;
      assert.deepEqual(Array.from(data),[0xd0,4,sequence,1,0,0,0,0]);
      return;
    }
    return transport(method,args);
  };
  const timer=setInterval(()=>board.publish(),50);
  t.after(async()=>{clearInterval(timer);await device.close();});
  await device.connect({device:'fixture',node:1,interface:'zqwl',baud:500000});
  assert.equal(requests,1);
  const header=(seq,valid)=>Uint8Array.of(0xd2,seq,8,0,valid?0x44:4,0,0,0x80);
  const thermal=(seq,raw)=>pack('BBHHH',0xd8,seq,raw&0xffff,24500,2600);
  device.receive(0x590,thermal(sequence,4225));
  device.receive(0x590,header(sequence+1,true));
  assert.equal(device.snapshot().boardNtc.temp_c,null);
  device.receive(0x590,header(sequence,true));
  assert.equal(device.snapshot().boardNtc.temp_c,42.25);
  assert.equal(device.snapshot().ntc.temp_c,25);
  for(const [valid,raw,expected] of [[false,1234,null],[true,-32768,null],[true,-125,-1.25]]){
    const before=requests;
    await device.wait(()=>requests>before,1600,'missing board temperature poll');
    device.receive(0x590,header(sequence,valid));
    device.receive(0x590,thermal(sequence,raw));
    assert.equal(device.snapshot().boardNtc.temp_c,expected);
  }
  await sleep(1550);
  assert.equal(device.snapshot().boardNtc.temp_c,null);
  assert.equal(device.snapshot().ntc.temp_c,25);
});
