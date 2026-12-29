import test from 'node:test';
import assert from 'node:assert/strict';
import {Bench} from '../browser/bench.ts';
import {brakeCurrentForTorque} from '../browser/control.ts';
import {Recordings} from '../browser/storage.ts';
import {utc} from '../browser/bytes.ts';

async function fixture(t) {
  const store={put:async()=>{}};
  const bench=new Bench({call:async()=>{throw Error('Fixture must not use hardware');}},store,()=>{});
  const writes=[], motor=bench.motor, brake=bench.channels['brake-supply'];
  motor.status=()=>({connected:true,run:motor.run});
  motor.start=async data=>{
    assert.equal(data.mode,'current');
    writes.push(['motor-start',data.targetA]);
    Object.assign(motor.run,{id:'test-run',mode:data.mode,running:true,phase:'running',independent:data.independent});
  };
  motor.stop=async()=>{writes.push(['motor-stop']);motor.run.running=false;return motor.status();};
  motor.update=async ({targetA})=>{writes.push(['motor-target',targetA]);return motor.status();};
  brake.config={};
  let energized=false;
  brake.status=()=>({connected:true,snapshot:{status:energized?128:0,receivedAt:utc()}});
  brake.output=async (on,values)=>{
    writes.push(['brake',on,values?.current]);
    energized=on;
  };
  const auto=bench.autoRecording=new Recordings(store,()=>bench.source(),()=>({}),true);
  await auto.start();
  t.after(()=>clearInterval(auto.timer));
  const post=(action,body={})=>bench.request('/api/'+action,'POST',body,{'x-motorbench-token':bench.token,
    'x-workbench-client':'fixed-torque-fixture','x-control-epoch':String(bench.epoch)});
  return {bench,brake,motor,auto,writes,post};
}

test('fixed brake output and independent Iq can be started and stopped in either order',async t=>{
  const {bench,brake,motor,auto,writes,post}=await fixture(t);
  for (const targetNm of [0,.009,2.8]) {
    await assert.rejects(post('brake-current/fixed-output',{on:true,targetNm}),/超出范围/);
  }
  assert.deepEqual(writes,[]);
  assert.equal(auto.paused,false);

  const fixed=await post('brake-current/fixed-output',{on:true,targetNm:.5});
  assert.equal(fixed.run.targetNm,.5);
  assert.deepEqual(writes,[['brake',true,brakeCurrentForTorque(.5)]]);
  assert.equal(motor.run.running,false);
  assert.equal(auto.paused,true);
  auto.capture();
  assert.equal(auto.live.counts.measurement,undefined);
  assert.equal(bench.recordings.live,null);
  await assert.rejects(post('coupled-current/start',{mode:'current',targetA:2}),/已有输出任务/);
  await post('motor-current/start',{mode:'current',targetA:2});
  await post('motor-current/target',{id:motor.run.id,mode:'current',targetA:1.5});
  assert.equal(brake.status().snapshot.status,128);
  await post('brake-current/fixed-output',{on:false});
  assert.equal(motor.run.running,true);
  assert.equal(auto.paused,false);

  const low=await post('brake-current/fixed-output',{on:true,targetNm:.1});
  assert.equal(low.run.targetNm,.1);
  assert.equal(low.run.targetA,.033);
  assert.equal(motor.run.running,true);
  await post('motor-current/stop-output');
  assert.equal(brake.status().snapshot.status,128);
  assert.equal(auto.paused,true);
  await post('brake-current/fixed-output',{on:false});
  assert.deepEqual(writes,[
    ['brake',true,brakeCurrentForTorque(.5)],['motor-start',2],['motor-target',1.5],['brake',false,undefined],
    ['brake',true,.033],['motor-stop'],['brake',false,undefined],
  ]);
  assert.equal(auto.paused,false);
  auto.capture();
  assert.equal(auto.live.counts.measurement,1);
});
