import test from 'node:test';
import assert from 'node:assert/strict';
import {MotorDevice} from '../browser/motor.ts';
import {Bench} from '../browser/bench.ts';
import {VirtualBoard} from './fixtures/virtual-foc.js';

async function fixture(t) {
  const board=new VirtualBoard(), device=new MotorDevice(board);
  t.after(()=>device.close());
  board.state=10;board.fault=1;
  await device.connect({node:0,device:'fixture',interface:'zqwl',baud:1000000});
  return {device,board};
}
test('a single addressed clear requires fresh READY feedback',async t=>{
  const {device,board}=await fixture(t);
  await device.clearKnownFault(()=>{});
  const writes=board.commands.filter(c=>c.action===25);
  assert.equal(writes.length,1);
  assert.equal(writes[0].data[0],0xc4);
  assert.equal(device.snapshot().motor.fault,false);
});
test('UID mismatch prevents clear',async t=>{
  const {device,board}=await fixture(t);
  board.uid++;
  await assert.rejects(device.clearKnownFault(()=>{}),/UID/);
  assert.equal(board.commands.some(c=>c.action===25),false);
});
test('cancellation prevents the maintenance write',async t=>{
  const {device,board}=await fixture(t);
  let calls=0;
  await assert.rejects(device.clearKnownFault(()=>{if(++calls===2)throw Error('状态已变化');}),/状态已变化/);
  assert.equal(board.commands.some(c=>c.action===25),false);
});
test('a rejected clear leaves a visible error',async t=>{
  const {device,board}=await fixture(t);
  board.reject.add(25);
  await assert.rejects(device.clearKnownFault(()=>{}),/拒绝/);
});
test('backend rejects a clear while output is on or stop is unconfirmed',async()=>{
  const bench=new Bench({}, {},()=>{}); bench.claim=async()=>{};
  bench.coupled.run={running:false,stopConfirmed:true}; bench.motor.run={running:false,stopConfirmed:false};
  bench.brake.run={running:false};
  bench.device.snapshot=()=>({motor:{output_on:true,age_s:0,fault:true,state:4}});
  let sent=false; bench.device.clearKnownFault=async check=>{check();sent=true;};
  const request=()=>bench.request('/api/motor-current/clear-fault','POST',{}, {'x-motorbench-token':bench.token});
  await assert.rejects(request(),/输出关闭/); assert.equal(sent,false);
  bench.coupled.run.stopConfirmed=false;
  await assert.rejects(request(),/确认输出关闭/); assert.equal(sent,false);
});
