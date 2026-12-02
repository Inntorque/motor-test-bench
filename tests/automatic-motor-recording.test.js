import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate} from 'node:timers/promises';
import {Bench} from '../browser/bench.ts';
import {utc} from '../browser/bytes.ts';
import {VirtualBoard} from './fixtures/virtual-mbp.js';

async function fixture(t, writeParameter) {
  const packets = [];
  const archives = [];
  const io = {async call(method, args) {
    if (method === 'archive-write') {archives.push(args.archive);return {directory:'/fixture/data'};}
    assert.equal(method,'parameter-write','the fixture has no hardware');
    const packet = args.parameter;
    packets.push(packet);
    await writeParameter?.(packet);
    return {file:'/fixture/data/'+packet.id+'.csv'};
  }};
  const store = {get:async()=>undefined,put:async()=>{},entries:async()=>[]};
  const bench = new Bench(io,store,()=>{},true);
  const brake = bench.channels['brake-supply'];
  let brakeOn = false, output = false, phaseMa = 0, age = 0;
  brake.config = {maxVoltage:24,maxCurrent:2,voltageDecimals:2,currentDecimals:3};
  brake.status = () => ({connected:true,snapshot:{receivedAt:utc(),status:brakeOn ? 128 : 0}});
  brake.output = async on => {brakeOn = on;};
  bench.motor.status = () => {
    if (output == null) return {connected:false,snapshot:null,run:bench.motor.run};
    const stamp = utc() - age;
    return {connected:true,run:bench.motor.run,snapshot:{receivedAt:stamp,bootId:'1',deviceUid:'drive',
      motor:{output_on:output,state:output ? 2 : 0,available:true,updated_at:stamp,age_s:age},
      phaseCurrent:{updated_at:stamp,stale:false,ia_mA:phaseMa,ib_mA:0,ic_mA:-phaseMa}}};
  };
  await bench.initialize();
  bench.timers.forEach(clearInterval);
  t.after(async () => {
    await bench.request('/api/desktop/close-ready?finish=1','GET',{}).catch(()=>{});
    clearInterval(bench.autoRecording?.timer);
  });
  const tick = (on,current = 0,sampleAge = 0) => {
    output = on;
    phaseMa = current;
    age = sampleAge;
    bench.capture();
  };
  const status = () => bench.request('/api/desktop/parameters','GET',{});
  return {bench,tick,packets,archives,status};
}

test('each motor run uses its own archive across fixed brake intervals',async t=>{
  const {bench,tick,packets,archives,status} = await fixture(t);
  await bench.brake.startFixedTorque(.3);
  tick(false);
  assert.deepEqual(packets,[]);
  assert.deepEqual(archives,[]);
  Object.assign(bench.motor.run,{id:'current-loop',running:true,phase:'running',mode:'current_loop'});
  tick(true,1234);
  await setImmediate();
  assert.equal((await status()).running,true);
  tick(null);
  tick(false,9001,10);
  tick(true,2345);
  await bench.brake.stop();
  tick(true,3456);
  await bench.brake.startFixedTorque(.4);
  tick(true,4567);
  bench.motor.run.running = false;
  tick(false);
  await setImmediate();
  assert.equal((await status()).running,false);
  await bench.brake.stop();
  Object.assign(bench.motor.run,{id:'dyno',running:true,phase:'running',mode:'dyno'});
  tick(true,5678);
  bench.motor.run.running = false;
  tick(false);
  await setImmediate();
  const headers = packets.filter(packet=>packet.part===0);
  assert.equal(headers.length,2);
  assert.notEqual(headers[0].id,headers[1].id);
  const completed=archives.filter(packet=>packet.report?.running===false);
  assert.deepEqual(completed.map(packet=>packet.id),headers.map(packet=>packet.archiveId));
  assert.equal(new Set(completed.map(packet=>packet.id)).size,2);
  assert.equal(archives.filter(packet=>packet.report?.running===true).length,2);
  const rows = id => packets.filter(packet=>packet.id===id && packet.part>0).map(packet=>packet.body).join('');
  const first = rows(headers[0].id), second = rows(headers[1].id);
  for (const value of ['1.234','2.345','3.456','4.567']) assert.ok(first.includes('"'+value+'"'),value);
  assert.ok(!first.includes('"5.678"'));
  assert.ok(!first.includes('"9.001"'));
  assert.ok(second.includes('"5.678"'));
  assert.ok(!second.includes('"4.567"'));
});

test('a write failure from the preceding motor run cannot suppress a later recording',async t=>{
  let failedId;
  const {tick,packets,archives,status} = await fixture(t,packet=>{
    if (packet.part===0 && !failedId) failedId=packet.id;
    if (packet.id===failedId && packet.part>0) throw new Error('/fixture/data: disk full');
  });
  tick(true,1234);
  tick(false);
  await setImmediate();
  assert.match((await status()).error,/disk full/);
  tick(true,2345);
  tick(false);
  await setImmediate();
  const saved = packets.filter(packet=>packet.id!==failedId && packet.part>0);
  assert.ok(saved.some(packet=>packet.body.includes('"2.345"')));
  assert.ok(saved.every(packet=>!packet.body.includes('"1.234"')));
  assert.equal((await status()).running,false);
  const incomplete=packets.find(packet=>packet.id===failedId && packet.part===0).archiveId;
  assert.ok(archives.some(packet=>packet.id===incomplete && packet.jsonl));
  assert.ok(!archives.some(packet=>packet.id===incomplete && packet.report?.running===false));
  assert.equal(archives.filter(packet=>packet.report?.running===false).length,1);
});

test('a confirmed MBP start and stop saves the run even with the 50 ms capture timer disabled',async t=>{
  const {bench,packets,status} = await fixture(t);
  const board = new VirtualBoard(), device = bench.device;
  delete bench.motor.status;
  device.io = board;
  const timer = setInterval(()=>board.publish(),30);
  t.after(async()=>{clearInterval(timer);await device.close();});
  await device.connect({device:'virtual-test-only',interface:'zqwl',node:1});
  for (const mode of ['current_loop','dyno']) {
    await device.startControl(mode,1,()=>{});
    assert.equal((await status()).running,true);
    await device.stop();
    assert.equal((await status()).running,false);
  }
  await setImmediate();
  assert.equal(packets.filter(packet=>packet.part===0).length,2);
  assert.equal(new Set(packets.filter(packet=>packet.part>0).map(packet=>packet.id)).size,2);
});

test('confirmed motor power isolation finishes a recording after a loss of CAN feedback',async t=>{
  const {bench,tick,status} = await fixture(t);
  tick(true,1234);
  tick(null);
  assert.equal((await status()).running,true);
  bench.device.bus={closed:false};
  bench.motor.stop=async()=>{throw new Error('无 STOP 应答');};
  const supply=bench.channels['motor-supply'];
  supply.config={voltageDecimals:2};
  supply.output=async()=>{};
  supply.read=async()=>{supply.snapshot={status:0,measured:[0,0],receivedAt:utc()};};
  bench.beginStop('操作者停止');
  await bench.stopTask;
  assert.equal(bench.motor.run.stopConfirmed,true);
  assert.equal(bench.motorIsolated,true);
  assert.equal((await status()).running,false);
});
