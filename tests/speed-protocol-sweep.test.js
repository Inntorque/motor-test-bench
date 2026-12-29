import test from 'node:test';
import assert from 'node:assert/strict';
import {Bench} from '../browser/bench.ts';
import {concat,crc16} from '../browser/bytes.ts';
import {SupplyFixture} from './fixtures/modbus-supply.js';
import {VirtualBoard} from './fixtures/virtual-foc.js';

async function startBench(t) {
  const board=new VirtualBoard(), ru=new SupplyFixture(), ssj=new SupplyFixture('ssj');
  const sensorListeners=new Set(), devices={board,ru,ssj};
  const io={
    subscribe(device,listener){
      if(device!=='sensor')return devices[device].subscribe(device,listener);
      sensorListeners.add(listener);return ()=>sensorListeners.delete(listener);
    },
    async call(method,args){
      if(args.device==='sensor' && ['serial-open','serial-close'].includes(method))return;
      return devices[args.device].call(method,args);
    },
  };
  const data=new Map(), store={
    get:async key=>data.get(key),put:async(key,value)=>data.set(key,structuredClone(value)),
    latest:async (prefix,accept=()=>true)=>[...data].filter(([key])=>key.startsWith(prefix)).map(([,value])=>value)
      .filter(accept).sort((a,b)=>b.startedAt-a.startedAt).slice(0,200),
  };
  const bench=new Bench(io,store,()=>{});
  await bench.initialize();
  let sequence=0;
  const timer=setInterval(()=>{
    // This virtual shaft stops at the last calibrated brake setting.
    const loaded=ssj.coils.get(133) && ssj.settings[1]>=396;
    board.speedRpm=board.state===9 && !loaded ? 120 : 0;
    const torque=(loaded ? 257 : 241) + (++sequence % 3);
    const speed=board.speedRpm*10;
    const frame=Uint8Array.of(torque>>8,torque,speed>>8,speed);
    for(const emit of sensorListeners)emit(concat(frame,crc16(frame)));
  },25);
  t.after(async()=>{
    bench.timers.forEach(clearInterval);
    if(bench.coupled.run.running)bench.beginStop('测试结束',Object.keys(bench.channels));
    await bench.stopTask;await bench.coupled.finishTail();
    clearInterval(timer);
    await bench.sensor.disconnect();await bench.device.close();
    for(const supply of Object.values(bench.channels))await supply.transport?.close();
    clearInterval(bench.recordings.timer);
  });
  await bench.motor.connect({device:'board',interface:'zqwl',node:1});
  await bench.sensor.connect({device:'sensor',protocol:'hex6',speedDecimals:1},2);
  await bench.channels['brake-supply'].connect({device:'ssj'});
  ru.coils.set(133,true);ru.cc=true;ru.measuredCurrent=2000;
  await bench.channels['motor-supply'].connect({device:'ru'});
  const command=(path,body)=>bench.request(path,'POST',body,{
    'x-motorbench-token':bench.token,'x-workbench-client':'virtual-speed-workbench','x-control-epoch':String(bench.epoch),
  });
  await command('/api/coupled-current/start',{mode:'speed',targetRpm:120,brake:{startNm:2.5,stepNm:.2,maxNm:2.7}});
  const run=bench.coupled.run;
  await bench.device.wait(()=>run.phase==='awaiting_load' || !run.running,5000,'等待模拟驱动空载超时');
  assert.equal(run.phase,'awaiting_load',run.reason);
  await command('/api/coupled-current/load',{id:run.id});
  return {bench,board,ru,ssj,run};
}

test('v4 speed mode with RU at 20 A in CC reaches the final calibrated brake step and reports a powered stall',{timeout:18000},async t=>{
  const {bench,board,ru,ssj,run}=await startBench(t);
  let glitched=false, readAfterGlitch=false;
  ru.editReply=(reply,func,register)=>{
    if(func!==4 || register!==100)return;
    if(!glitched){reply[reply.length-1]^=1;glitched=true;}
    else readAfterGlitch=true;
  };
  await bench.coupled.task;
  assert.ok(glitched && readAfterGlitch);
  assert.equal(run.stopConfirmed,true,run.reason);
  assert.equal(run.stallEndpoint?.encoderConfirmation.confirmed,true,run.reason);
  assert.ok(run.stallEndpoint.encoderConfirmation.durationS>=5);
  assert.deepEqual(run.characteristicPoints.map(p=>[p.kind,p.torque]),[['stage',2.5],['stall',2.7]]);
  assert.ok(run.characteristicPoints[1].measuredTorque<2.7);
  assert.equal(run.characteristicPoints[0].current,20);
  assert.equal(board.commands.filter(c=>c.action===3).length,1);
  assert.equal(board.state,8);assert.equal(ssj.coils.get(133),false);
});

test('RU opens its output on OCP mid-sweep: record the confirmed trip and release the brake without declaring a peak',{timeout:13000},async t=>{
  const {bench,board,ru,ssj,run}=await startBench(t);
  await bench.device.wait(()=>run.brakeEnabled,2000,'模拟制动未开启');
  ru.trips=[false,true,false];ru.coils.set(133,false);ru.measuredCurrent=0;
  await bench.coupled.task;
  await bench.stopTask;
  assert.match(run.reason,/OCP/);
  assert.equal(run.stallEndpoint,undefined);
  assert.equal(bench.lastPowerFault.channel,'motor-supply');
  assert.equal(bench.lastPowerFault.evidence.second.ruStatus.ocp,true);
  assert.equal(bench.lastPowerFault.evidence.second.status & 128,0);
  const report=JSON.parse((await bench.recordings.file(run.recordingId,'report.json')).body);
  assert.equal(report.characteristicRuns.find(summary=>summary.id===run.id).reason,run.reason);
  assert.equal(board.state,8);assert.equal(ssj.coils.get(133),false);
  assert.equal(board.commands.filter(c=>c.action===3).length,1);
});
