import test from 'node:test';
import assert from 'node:assert/strict';
import {MotorDevice} from '../browser/motor.ts';
import {CurrentMotor} from '../browser/motor-control.ts';
import {VirtualBoard} from './fixtures/virtual-foc.js';

async function rig(t) {
  const board=new VirtualBoard(),device=new MotorDevice(board),motor=new CurrentMotor(device,{});
  t.after(async()=>{
    if(motor.run.running) await motor.stop();
    await device.close();
  });
  await motor.connect({device:'fixture',node:0,interface:'zqwl',baud:1000000});
  return {board,device,motor};
}

for(const [target,update,actions] of [
  [{mode:'speed',targetRpm:25},{targetRpm:-5},[3,4]],
  [{mode:'current',targetA:0},{targetA:-1.234},[8,9]],
  [{mode:'mit',positionDeg:90,speedRpm:30,direction:2,limitNm:1},{positionDeg:45},[14,15,16,17,14,15,16,18]],
  [{mode:'mit_cycle',aDeg:-10,bDeg:20,speedRpm:30,limitNm:1},{bDeg:45},[14,15,44,45,14,15,44,46]],
]) test(target.mode+' starts and updates with an addressed group, then confirms STOP',async t=>{
  const {board,device,motor}=await rig(t);
  assert.equal(board.commands.some(c=>c.action===32),false);
  if(target.mode.startsWith('mit')) {
    await assert.rejects(motor.start(target),/置零/);
    await device.zeroOutput(()=>{});
  }
  await motor.start(target);
  await motor.update({...target,...update});
  assert.equal(device.snapshot().motor.mode,target.mode);
  const writes=board.commands.filter(c=>![0,1,6,23,32].includes(c.action));
  assert.deepEqual(writes.map(c=>c.action),actions);
  assert.ok(writes.every(c=>c.data[0]===0xc4 && c.data[1]===13 && c.data[6]===254 && c.data[7]===26));
  await device.wait(()=>board.commands.filter(c=>c.action===6).length>=2,500,'no heartbeat');
  await motor.stop();
  assert.equal(device.snapshot().motor.output_on,false);
  assert.equal(motor.run.stopConfirmed,true);
});

test('UID changes cancel a start before output',async t=>{
  const {board,motor}=await rig(t);
  board.uid++;
  await assert.rejects(motor.start({mode:'speed',targetRpm:20}),/UID/);
  assert.equal(board.commands.some(c=>c.action===3),false);
});
test('a rejected MIT field cancels all remaining writes',async t=>{
  const {device,board,motor}=await rig(t);
  await device.zeroOutput(()=>{});
  board.reject.add(15);
  await assert.rejects(motor.start({mode:'mit_cycle',aDeg:0,bDeg:30,limitNm:.5,speedRpm:20}),/拒绝/);
  assert.equal(board.commands.some(c=>[44,45].includes(c.action)),false);
  assert.equal(motor.run.stopConfirmed,true);
});
test('missing STOP acknowledgement uses the separately addressed stop identifier',async t=>{
  const {motor,board}=await rig(t);
  await motor.start({mode:'speed',targetRpm:10});
  board.ignore.add(5);
  await motor.stop();
  assert.equal(board.state,8);
  assert.equal(motor.run.stopConfirmed,true);
});
test('persistent loss of heartbeat acknowledgements ends the run',async t=>{
  const {motor,board,device}=await rig(t);
  await motor.start({mode:'current',targetA:0});
  board.ignore.add(6);
  await device.wait(()=>motor.run.stopConfirmed===true,2000,'no STOP after heartbeat loss');
  assert.equal(board.state,8);
  assert.match(motor.error,/应答|过期/);
});
test('same-snapshot signed phase overcurrent still trips the measurement check',async t=>{
  const {device,motor}=await rig(t);
  const sample=device.snapshot();
  sample.phaseCurrent={stale:false,updated_at:sample.feedback.updated_at,ia_mA:-30000};
  assert.throws(()=>motor.healthy(sample),/相电流/);
});
