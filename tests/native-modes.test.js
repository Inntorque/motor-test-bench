import test from 'node:test';
import assert from 'node:assert/strict';
import {MotorDevice} from '../browser/motor.ts';
import {FocLink,focProfiles} from '../browser/foc-protocol.ts';
import {CurrentMotor,CoupledCurrent} from '../browser/control.ts';
import {CAN,O,schema} from '../browser/mbp-codec.ts';
import {now,utc,sleep} from '../browser/bytes.ts';
import {motorColumns} from '../browser/recording-data.ts';

function rig(t,{mismatch=false,holdIdentity=false,dropHeartbeat=false,nativeLease=false,v4=false,wrongProfile=false,electrical=false,v3=false}={}) {
  const commands=[],events=[],device=new MotorDevice({},(kind,data)=>events.push({kind,data}));
  const uid=Uint8Array.from({length:16},(_,i)=>i+1);
  if(v4) uid.set(new TextEncoder().encode('ITQ4'),12);
  let state=8,target=0,startedAt=0,lastHeartbeat=0;
  const telemetry={fault:0,flags:7,temperature:25,temperatureLimit:80,rpm:100,id:.05,position:123.45,
    dropSnapshot:false,dropSnapshotReplies:0,dropNativeStop:false,dropMbpStop:false,state:null,
    omitElectrical:[],estimatedBusMa:-420,sampleTimeLowUs:0xffff_ffff};
  const firmware=v3?'0x0971':electrical?'0x0970':'0x096F';
  device.node=1;device.wire=schema.wire;
  device.identity={[O.device_uid]:uid,[O.hardware_identity]:'455V1.3 + 5014',[O.firmware_version]:'0x0914',
    [O.control_modes]:32,[O.feedback_fields]:(1<<24)-1,[O.optional_features]:5,[O.readiness_flags]:37,
    [O.iq_max]:18000,[O.phase_protection_current]:18000,[O.motor_temperature_trip]:80000};
  if(v4) Object.assign(device.identity,{[O.hardware_identity]:'455 V0.1.3 / 7010',[O.firmware_version]:firmware,
    [O.feedback_fields]:15695359|(electrical?0x7000000:0),[O.dq_current_convention]:1,[O.iq_min]:-7000,[O.iq_max]:7000,
    [O.phase_protection_current]:7000,[O.phase_run_limit_max]:7000,[O.device_watchdog_ms]:500,
    [O.available_iq]:0,[O.active_limits]:0});
  if(v3) Object.assign(device.identity,{[O.optional_features]:5|schema.enums.FEATURE.FOC_ELECTRICAL_SNAPSHOT_V3,
    [O.pwm_switching_frequency_hz]:24_000,[O.mcu_pwm_dead_time_ns]:300});
  const publish=()=>{
    if (v4 && state===11 && now()-lastHeartbeat>=.5) {state=10;telemetry.fault=1;}
    const on=state===11||state===17;
    if(nativeLease&&on&&now()-startedAt>=4)return;
    device.state={...device.state,state:on?2:0,mode:state===17?5:0,flags:on?1:0};
    device.stateAt=device.sampleAt=now();device.stateUtc=device.sampleUtc=utc();
    device.sample={fields:{0:1,1:0,2:target*1000,3:target*1000,4:0,5:100000,6:0,7:0,10:25000,12:0},flags:Object.fromEntries(Array.from({length:24},(_,i)=>[i,1]))};
  };
  publish();device.refreshReadiness=async()=>{};device.channels=[];
  device.bus={closed:false,interface:'canable',close:async()=>{},send:async(id,d)=>{
    if(id===CAN.stop+1){
      if(!telemetry.dropMbpStop){state=8;publish();device.state.lastStopId=new DataView(d.buffer,d.byteOffset,d.byteLength).getUint32(4,true);}
      return;
    }
    assert.equal(id,0x610);assert.equal(d[0],v4?0xc4:0xd0);assert.equal(d[1],v4?13:2);
    const payload=new DataView(d.buffer,d.byteOffset,d.byteLength), action=d[3],value=payload.getInt16(4,true);
    if(v4) assert.equal(payload.getUint16(6,true),7010);
    commands.push({action,value});
    if(action===23){
      if(holdIdentity)return;
      const meta=new Uint8Array(140), fields=new DataView(meta.buffer);
      if(v4)fields.setUint32(0,Number(firmware),true);
      if(electrical){
        fields.setUint32(4,0xfcaa5792,true);
        fields.setUint32(12,144_000_000,true);
        fields.setUint32(16,20_000,true);
      }
      meta.set(uid.slice(0,12),128);if(mismatch)meta[128]^=1;
      queueMicrotask(()=>{for(let i=0;i<28;i++)device.receive(0x590,Uint8Array.of(0xdb,d[2],i,...meta.slice(i*5,i*5+5)));});return;
    }
    if(action===1){
      assert.equal(value,v3?3:electrical?2:0);
      if(telemetry.dropSnapshot)return;
      const partial = state===11 && telemetry.dropSnapshotReplies>0;
      if(partial)telemetry.dropSnapshotReplies--;
      const codes=v4?[0xd2,0xd3,0xd4,0xd5,0xd6,0xd7,0xd8,0xd9,0xda]:[0xd2,0xd3,0xd4,0xd5,0xd6,0xd7];
      if(electrical)codes.splice(-1,0,0xde,0xdf);
      if(v3)codes.splice(-1,0,0xe0);
      if(partial)codes.pop();
      queueMicrotask(()=>{for(const code of codes){
        if(telemetry.omitElectrical.includes(code)) continue;
        const row=Uint8Array.of(code,d[2],0,0,0,0,0,0);
        const values=new DataView(row.buffer);
        if(code===0xd2){row[2]=telemetry.state??state;row[3]=telemetry.fault;row[4]=telemetry.flags|(v4?192:0);row[7]=v4?128:0;}
        if(code===0xd3){values.setInt16(2,telemetry.rpm*10,true);values.setInt16(4,telemetry.id*1000,true);values.setInt16(6,target*1000,true);}
        if(code===0xd6){values.setInt16(2,telemetry.temperature*100,true);values.setInt16(4,telemetry.temperatureLimit*100,true);values.setInt16(6,state===17?target*1000:0,true);}
        if(code===0xd7)values.setInt32(2,telemetry.position*100,true);
        if(v4&&code===0xd8){values.setInt16(2,2640,true);values.setUint16(4,24000,true);}
        if(v4&&code===0xda){values.setUint16(2,wrongProfile?5014:7010,true);row[5]=13;}
        if(code===0xde){values.setInt16(2,-1500,true);values.setInt16(4,1000,true);values.setInt16(6,500,true);}
        if(code===0xdf){values.setInt16(2,-2500,true);values.setInt16(4,2500,true);values.setInt16(6,0,true);}
        if(code===0xe0){values.setInt16(2,telemetry.estimatedBusMa,true);values.setUint32(4,telemetry.sampleTimeLowUs,true);}
        device.receive(0x590,row);
      }});return;
    }
    if(action===6&&dropHeartbeat)return;
    if(action===6)lastHeartbeat=now();
    if(action===19){assert.equal(value,0);state=17;target=2;startedAt=now();}
    if(action===8){assert.ok(Math.abs(value)<=(v4?7000:5370));state=11;target=value/1000;startedAt=lastHeartbeat=now();}
    if(action===9){assert.equal(state,11);target=value/1000;}
    if(action===5){if(telemetry.dropNativeStop)return;state=8;target=0;}
    publish();queueMicrotask(()=>device.receive(0x590,Uint8Array.of(0xd1,v4?4:2,d[2],0,...new TextEncoder().encode(v4?'7010':'5014'))));
  }};
  const timer=setInterval(publish,20),motor=new CurrentMotor(device,{});
  t.after(async()=>{await motor.stop();await motor.task;clearInterval(timer);await device.close();});
  return {motor,device,commands,events,telemetry};
}

test('FOC v4 ZQWL read-only probes release buffered ACK and snapshot without substituting another sequence',async()=>{
  let request,probes=0,writes=0;
  const ack=sequence=>Uint8Array.of(0xd1,4,sequence,0,55,48,49,48);
  const bus={interface:'zqwl',send:async(id,frame)=>{
    assert.equal(id,0x610);
    writes++;
    if(frame[2]!==255){request=frame;probes=0;return;}
    assert.deepEqual([...frame],[0xc4,13,255,0,0,0,0x62,0x1b]);
    link.receiveFrame(0x590,ack(255));
    if(++probes!==2)return;
    if(request[3]===6){link.receiveFrame(0x590,ack(request[2]));return;}
    assert.equal(request[3],1);
    for(let code=0xd2;code<=0xda;code++){
      const row=Uint8Array.of(code,request[2],0,0,0,0,0,0);
      if(code===0xd2)row.set([8,0,0xc7,0,0,0x80],2);
      if(code===0xd8)row.set([0x50,0x0a,0xc0,0x5d],2);
      if(code===0xda)row.set([0x62,0x1b,0,13],2);
      link.receiveFrame(0x590,row);
    }
  }};
  const link=new FocLink({},0,focProfiles['foc-7010'],bus,{board:13,model:7010});
  assert.equal(await link.command(6,0,100),true);
  assert.equal(probes,2);
  const snapshot=await link.snapshot({timeout:120});
  assert.equal(snapshot.state,8);
  assert.equal(snapshot.vbus_v,24);
  const completedWrites=writes;
  await sleep(45);
  assert.equal(writes,completedWrites);
});

test('7010 firmware 0x096F uses native v4 for IQ and advertises MBP dyno',async t=>{
  const {motor,device,commands}=rig(t,{v4:true});
  const {capabilities}=device.snapshot();
  assert.equal(capabilities.currentLoop,true);
  assert.equal(capabilities.dyno,true);
  assert.equal(capabilities.currentLoopMaxA,6.7);
  await assert.rejects(motor.start({mode:'current_loop',targetA:7}),/目标 Iq/);
  await motor.start({mode:'current_loop',targetA:2});
  await device.wait(()=>motor.run.phase==='running',1000,'not running');
  assert.equal(device.snapshot().feedbackSource,'foc-v4');
  assert.equal(device.snapshot().boardNtc.temp_c,26.4);
  assert.equal(device.snapshot().phaseCurrent.ia_mA,null);
  assert.equal(device.snapshot().phaseCurrent.stale,true);
  assert.equal(device.snapshot().phaseVoltage.ua_v,null);
  await device.setControlCurrent(-.5);
  await device.wait(()=>device.snapshot().feedback.iq_a===-.5,500,'current feedback did not update');
  assert.equal(device.snapshot().control.iq_target_ma,-500);
  const targets=commands.filter(c=>[8,9,19].includes(c.action));
  assert.deepEqual(targets[0],{action:8,value:0});
  assert.deepEqual(targets.at(-1),{action:9,value:-500});
  assert.equal(targets.at(-2).value,2000);
  for(let i=1;i<targets.length-1;i++){
    assert.equal(targets[i].action,9);
    const step=targets[i].value-targets[i-1].value;
    assert.ok(step>0 && step<=300);
  }
  await motor.stop();await motor.task;
  assert.ok(commands.some(c=>c.action===6));
  assert.ok(!commands.some(c=>c.action===21));
  assert.ok(commands.some(c=>c.action===5));
  assert.equal(motor.run.stopConfirmed,true);
});

test('firmware 0x0970 returns live signed phases and bus voltage during native current control',async t=>{
  const {motor,device}=rig(t,{v4:true,electrical:true});
  await motor.start({mode:'current_loop',targetA:2});
  await device.wait(()=>motor.run.phase==='running',1000,'not running');
  const snapshot=device.snapshot();
  assert.equal(snapshot.feedback.vbus_v,24);
  assert.equal(snapshot.phaseCurrent.ia_mA,-1500);
  assert.equal(snapshot.phaseCurrent.stale,false);
  assert.equal(snapshot.phaseVoltage.ua_v,null);
  assert.deepEqual(snapshot.boardElectrical.estimatedPhaseVoltageV,[-2.5,2.5,0]);
  assert.deepEqual(snapshot.switching,{imageCrc:'0xfcaa5792',pwmHz:20000,deadTimeNs:250});
});

test('v3 electrical frames do not gate current-loop feedback or STOP',async t=>{
  const {motor,device,commands,events,telemetry}=rig(t,{v4:true,electrical:true,v3:true,nativeLease:true});
  await motor.start({mode:'current_loop',targetA:2});
  await device.wait(()=>motor.run.phase==='running',1000,'not running');
  let snapshot=device.snapshot();
  assert.equal(snapshot.boardElectrical.estimatedBusCurrentA,-.42);
  assert.equal(snapshot.boardElectrical.sampleTimeLowUs,0xffff_ffff);
  assert.equal(snapshot.switching.pwmHz,24000);
  assert.equal(snapshot.switching.deadTimeNs,300);
  assert.equal(snapshot.switching.deadTimeSource,'drive_mbp');
  const nextSnapshot=async ()=>{
    const rpm=++telemetry.rpm;
    await device.wait(()=>device.snapshot().feedback.speed_rpm===rpm,750,'electrical loss blocked base feedback');
    return device.snapshot();
  };
  telemetry.sampleTimeLowUs=0;
  telemetry.estimatedBusMa=0;
  snapshot=await nextSnapshot();
  assert.equal(snapshot.boardElectrical.estimatedBusCurrentA,0);
  assert.equal(snapshot.boardElectrical.sampleTimeLowUs,0);
  telemetry.omitElectrical=[0xde];
  snapshot=await nextSnapshot();
  assert.equal(snapshot.phaseCurrent.stale,true);
  assert.deepEqual(snapshot.boardElectrical.estimatedPhaseVoltageV,[-2.5,2.5,0]);
  telemetry.omitElectrical=[0xdf];
  snapshot=await nextSnapshot();
  assert.equal(snapshot.phaseCurrent.ia_mA,-1500);
  assert.equal(snapshot.boardElectrical.estimatedPhaseVoltageV,undefined);
  telemetry.omitElectrical=[0xe0];
  snapshot=await nextSnapshot();
  assert.equal(snapshot.boardElectrical.estimatedBusCurrentA,null);
  assert.equal(snapshot.boardElectrical.sampleTimeLowUs,null);
  telemetry.estimatedBusMa=-32768;
  telemetry.omitElectrical=[];
  snapshot=await nextSnapshot();
  assert.equal(snapshot.boardElectrical.estimatedBusCurrentA,null);
  assert.equal(snapshot.boardElectrical.sampleTimeLowUs,0);
  telemetry.omitElectrical=[0xde,0xdf];
  snapshot=await nextSnapshot();
  assert.equal(snapshot.boardElectrical.sampleTimeLowUs,null);
  assert.equal(motor.run.running,true);
  assert.equal(commands.filter(c=>c.action===8).length,1);
  assert.ok(!commands.some(c=>c.action===5));
  assert.ok(!events.some(e=>e.kind==='motor_native_reply_missed'));
  await motor.stop();
  assert.equal(motor.run.stopConfirmed,true);
  assert.equal(device.snapshot().motor.output_on,false);
});

for(const electrical of [false,true]) {
  test(`v4 ${electrical?'0x0970':'0x096F'} recovers incomplete snapshots during start and sustained control`,async t=>{
    const {motor,device,commands,events,telemetry}=rig(t,{v4:true,electrical,nativeLease:true});
    telemetry.dropSnapshotReplies=2;
    await motor.start({mode:'current_loop',targetA:6});
    await device.wait(()=>motor.run.phase==='running',1000,'not running');
    await sleep(4000);
    telemetry.dropSnapshotReplies=2;
    telemetry.rpm=200;
    await device.wait(()=>device.snapshot().feedback.speed_rpm===200,1000,'did not recover after a partial reply');
    assert.equal(motor.run.running,true);
    assert.equal(device.snapshot().feedback.vbus_v,24);
    assert.equal(commands.filter(c=>c.action===8).length,1);
    assert.ok(!commands.some(c=>c.action===5||c.action===21));
    const misses = events.filter(e=>e.kind==='motor_native_reply_missed');
    assert.equal(misses.length,4);
    assert.ok(misses.every(e=>e.data.action===1&&e.data.frames.includes(0xd2)&&!e.data.frames.includes(0xda)));
    assert.ok(commands.some(c=>c.action===6));
  });
}

test('sustained native v4 reply loss stops output within the feedback deadline',async t=>{
  const {motor,device,commands,telemetry}=rig(t,{v4:true});
  await motor.start({mode:'current_loop',targetA:6});
  await device.wait(()=>motor.run.phase==='running',1000,'not running');
  telemetry.dropSnapshot=true;
  const lostAt=now();
  await device.wait(()=>commands.some(c=>c.action===5),650,'no native STOP');
  assert.ok(now()-lostAt<.55);
  await motor.task;
  assert.match(motor.run.reason,/完整应答|状态反馈过期/);
  assert.equal(motor.run.stopConfirmed,true);
});

test('missing native STOP ack requires a fresh independent MBP STOP confirmation',async t=>{
  const {motor,device,events,telemetry}=rig(t,{v4:true});
  await motor.start({mode:'current_loop',targetA:6});
  await device.wait(()=>motor.run.phase==='running',1000,'not running');
  telemetry.dropNativeStop=true;
  await motor.stop();await motor.task;
  assert.equal(motor.run.stopConfirmed,true);
  assert.equal(device.snapshot().motor.output_on,false);
  assert.ok(events.some(e=>e.kind==='motor_native_stop_ack_failed'));

  await motor.start({mode:'current_loop',targetA:6});
  await device.wait(()=>motor.run.phase==='running',1000,'not running again');
  telemetry.dropMbpStop=true;
  await assert.rejects(motor.stop(),/STOP 未获新鲜输出关闭确认/);
  assert.equal(motor.run.stopConfirmed,false);
  telemetry.dropMbpStop=false;
});

test('native v4 profile mismatch leaves the drive disabled',async t=>{
  const {motor,commands}=rig(t,{v4:true,wrongProfile:true});
  await motor.start({mode:'current_loop',targetA:2});await motor.task;
  assert.equal(commands.some(c=>c.action===8),false);
  assert.match(motor.run.reason,/板卡或电机型号与 MBP 不一致/);
});

test('5014 dyno uses action 19 with no fixed current or MBP prepare; heartbeat and native STOP are confirmed',async t=>{
  const {motor,device,commands}=rig(t);
  await motor.start({mode:'dyno'});
  await device.wait(()=>motor.run.phase==='running',1000,'not running');
  await sleep(330);
  assert.equal(device.snapshot().motor.mode,5);assert.equal(motor.run.targetA,2);
  assert.deepEqual(commands.filter(c=>[8,9,19].includes(c.action)),[{action:19,value:0}]);
  assert.ok(commands.filter(c=>c.action===6).length>=3);
  await motor.stop();await motor.task;
  assert.equal(motor.run.stopConfirmed,true);assert.equal(device.snapshot().motor.output_on,false);
  const count=commands.filter(c=>c.action===6).length;await sleep(180);
  assert.equal(commands.filter(c=>c.action===6).length,count);
  assert.ok(commands.some(c=>c.action===5));
});

test('5014 current loop uses signed mA, action 9 updates, and native feedback',async t=>{
  const {motor,device,commands}=rig(t);
  await motor.start({mode:'current_loop',targetA:1.25});
  await device.wait(()=>motor.run.phase==='running',1000,'not running');
  assert.equal(device.state.mode,0);assert.equal(device.snapshot().motor.mode,1);
  await device.setNativeCurrent(-.5);
  await device.wait(()=>device.snapshot().feedback.iq_a===-.5,500,'current feedback did not update');
  assert.equal(device.snapshot().control.iq_target_ma,-500);
  assert.equal(device.snapshot().feedback.iq_a,-.5);
  assert.deepEqual(commands.filter(c=>[8,9,19].includes(c.action)),[{action:8,value:1250},{action:9,value:-500}]);
  await assert.rejects(device.setNativeCurrent(10),/电流/);
});

for(const mode of ['current_loop','dyno'])test(`${mode} remains running beyond the firmware MBP lease cutoff using fresh native data`,async t=>{
  const {motor,device,commands}=rig(t,{nativeLease:true});
  await motor.start({mode,targetA:1});
  await device.wait(()=>motor.run.phase==='running',1000,'not running');
  await sleep(5800);
  assert.equal(motor.run.running,true);
  assert.equal(motor.run.reason,'');
  assert.ok(now()-device.stateAt>1.5,'MBP status must have expired as on the real board');
  const snapshot=device.snapshot(),columns=motorColumns(snapshot,9.67);
  assert.equal(snapshot.feedbackSource,'foc-5014');
  assert.equal(snapshot.feedback.stale,false);
  assert.ok(utc()-snapshot.feedback.updated_at<.3);
  assert.equal(columns.actual_iq_A,mode==='dyno'?2:1);
  assert.equal(columns.actual_id_A,.05);
  assert.equal(columns.rotor_speed_rpm,100);
  assert.equal(columns.rotor_position_deg,123.45);
  assert.equal(columns.motor_ntc_C,25);
  assert.equal(columns.phase_a_A,null,'unsupported native fields must not reuse old MBP values');
  assert.equal(columns.motor_device_time_us,null);
  assert.equal(columns.reported_iq_reference_A,mode==='dyno'?2:null,'a commanded value is not measured feedback');
  await device.diagnostics();
  assert.equal(motor.run.running,true);
  assert.ok(commands.filter(c=>c.action===6).length>30);
  await motor.stop();await motor.task;
  assert.equal(motor.run.stopConfirmed,true);
  assert.equal(device.snapshot().motor.output_on,false);
});

test('native control finishes outstanding MBP traffic before START and pauses diagnostic reads',async t=>{
  const {motor,device,commands}=rig(t);
  let release;device.queues[0].run(()=>new Promise(resolve=>{release=resolve;}));
  await motor.start({mode:'current_loop',targetA:1});
  await sleep(20);
  assert.equal(commands.length,0);
  await device.diagnostics();
  const rejected=assert.rejects(device.request(2),/原生控制/);
  release();
  await rejected;
  await device.wait(()=>motor.run.phase==='running',1000,'not running');
});

for(const [name,change,reason] of [
  ['driver fault',s=>{s.fault=3;},/原生驱动故障 3/],
  ['invalid encoder',s=>{s.flags&=~2;},/编码器/],
  ['invalid NTC',s=>{s.flags&=~4;},/温度/],
  ['overtemperature',s=>{s.temperature=81;},/温度/],
  ['unexpected control mode',s=>{s.state=17;},/模式变化/],
  ['missing native snapshot with a live heartbeat',s=>{s.dropSnapshot=true;},/完整应答/],
])test(`${name} still stops native control even with fresh MBP feedback`,async t=>{
  const {motor,device,commands,telemetry}=rig(t);
  await motor.start({mode:'current_loop',targetA:1});
  await device.wait(()=>motor.run.phase==='running',1000,'not running');
  change(telemetry);
  await device.wait(()=>!motor.run.running,1500,'failure did not stop the run');
  await motor.task;
  assert.match(motor.run.reason,reason);
  assert.ok(commands.some(c=>c.action===5));
});

test('expired native feedback never falls back to fresh MBP data',async t=>{
  const {motor,device}=rig(t);
  await motor.start({mode:'current_loop',targetA:1});
  await device.wait(()=>motor.run.phase==='running',1000,'not running');
  clearInterval(device.nativeTimer);
  device.nativeSnapshotAt=now()-2;
  assert.throws(()=>device.snapshot(),/原生控制状态反馈过期/);
  await motor.task;
  assert.match(motor.run.reason,/原生控制状态反馈过期/);
  assert.equal(motor.run.stopConfirmed,true);
});

test('STOP while draining an MBP read prevents the queued native START',async t=>{
  const {motor,device,commands}=rig(t);
  let release;device.queues[0].run(()=>new Promise(resolve=>{release=resolve;}));
  await motor.start({mode:'current_loop',targetA:1});
  await sleep(10);
  await motor.stop();
  release();await motor.task;
  assert.equal(commands.some(c=>[8,19].includes(c.action)),false);
  assert.equal(motor.run.stopConfirmed,true);
});

test('out-of-range or obsolete fixed-current requests never start the board',async t=>{
  const {motor,commands}=rig(t);
  await assert.rejects(motor.start({mode:'current_loop',targetA:10}),/目标 Iq/);
  await assert.rejects(motor.start({mode:'full_current'}),/已删除/);
  assert.equal(commands.length,0);
});

test('UID mismatch prevents native START and is recorded as the failure',async t=>{
  const {motor,commands}=rig(t,{mismatch:true});
  await motor.start({mode:'dyno'});await motor.task;
  assert.match(motor.run.reason,/UID 不一致/);
  assert.equal(commands.some(c=>[8,19].includes(c.action)),false);
});

test('STOP during native identity check cancels the pending start without later energizing',async t=>{
  const {motor,device,commands}=rig(t,{holdIdentity:true});
  await motor.start({mode:'dyno'});
  await device.wait(()=>commands.some(c=>c.action===23),500,'no identity');
  await motor.stop();await motor.task;
  assert.equal(commands.some(c=>[8,19].includes(c.action)),false);
  assert.equal(motor.run.stopConfirmed,true);
});

test('missing native heartbeat ACK ends the run and sends STOP',async t=>{
  const {motor,commands}=rig(t,{dropHeartbeat:true});
  await motor.start({mode:'dyno'});await motor.task;
  assert.equal(motor.run.running,false);assert.match(motor.run.reason,/停止取消|完整应答/);
  assert.ok(commands.some(c=>c.action===5));
});

test('current target is locked during loading and stale run IDs cannot change it',async()=>{
  let updates=0;
  const motor={device:{setControlCurrent:async()=>updates++},run:{},status:()=>({})};
  const coupled=new CoupledCurrent({motor,brake:{status:()=>({})},safety:()=>({})});
  coupled.run={id:'one',running:true,motorMode:'current_loop',phase:'awaiting_load'};
  await assert.rejects(coupled.setCurrent({id:'old',targetA:1}),/仅可/);
  await coupled.setCurrent({id:'one',targetA:1});assert.equal(updates,1);
  coupled.run.loadRequested=true;
  await assert.rejects(coupled.setCurrent({id:'one',targetA:2}),/仅可/);assert.equal(updates,1);
});
