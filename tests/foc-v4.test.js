import test from 'node:test';
import assert from 'node:assert/strict';
import {focLimits,isMotorMode,modeCommands,modeNames,modeStates,requireZero} from '../browser/foc-modes.ts';
import {decodeFocSnapshot,focRequest} from '../browser/foc-protocol.ts';
import {motorColumns,parameterRow} from '../browser/recording-data.ts';
import {hex} from '../browser/bytes.ts';

const address={board:13,model:6910,gearbox:1};
const limits=focLimits(address,0x09b7);
const mit={mode:'mit',limitNm:1,speedRpm:30,positionDeg:30,direction:2};
const cycle={mode:'mit_cycle',limitNm:3,speedRpm:60,aDeg:0,bDeg:60};
const bytes=(seq,action,value)=>hex(focRequest(seq,action,value,address));

test('only the four FOC v4 motor states can be requested',()=>{
  assert.deepEqual(modeStates,{speed:9,current:11,mit:16,mit_cycle:21});
  assert.deepEqual(Object.keys(modeNames),Object.keys(modeStates));
  for(const mode of ['dyno','maximum_output','current_loop','position','torque','step','toString',null,undefined]) {
    assert.equal(isMotorMode(mode),false);
    assert.throws(()=>modeCommands({mode},limits,false));
  }
  assert.equal(hex(focRequest(1,0,0)),'d004010000000000');
  assert.equal(hex(focRequest(2,1,0)),'d004020100000000');
  assert.equal(bytes(3,23,1),'c40d03170100fe1a');
  assert.equal(bytes(4,32,0),'c40d04200000fe1a');
});
test('speed and Iq use signed deci-rpm and milliamp setpoints',()=>{
  const speed={mode:'speed',targetRpm:-179.6},current={mode:'current',targetA:-1.234};
  assert.deepEqual(modeCommands(speed,limits,false),[[3,-1796]]);
  assert.deepEqual(modeCommands(speed,limits,true),[[4,-1796]]);
  assert.deepEqual(modeCommands(current,limits,false),[[8,-1234]]);
  assert.deepEqual(modeCommands(current,limits,true),[[9,-1234]]);
  assert.equal(bytes(7,9,-1234),'c40d07092efbfe1a');
  assert.equal(limits.speedRpm,179.6);
  assert.equal(limits.torqueNm,7.515);
  assert.throws(()=>modeCommands({...speed,targetRpm:179.7},limits,false));
  for(const targetA of [NaN,Infinity,20.001,.0005,'0',null]) assert.throws(()=>modeCommands({mode:'current',targetA},limits,true));
});
test('ordinary MIT matches the four documented G455 commands and repeats all parameters on update',()=>{
  const commands=modeCommands(mit,limits,false);
  assert.deepEqual(commands.map(([a,v],i)=>bytes(0x21+i,a,v)),[
    'c40d210ee803fe1a','c40d220f2c01fe1a','c40d23100200fe1a','c40d24112c01fe1a']);
  assert.deepEqual(modeCommands({...mit,direction:-1,positionDeg:360},limits,true),[[14,1000],[15,300],[16,-1],[18,3600]]);
  for(const invalid of [{direction:0},{limitNm:-.01},{speedRpm:0},{positionDeg:-.1},{positionDeg:360.1}])
    assert.throws(()=>modeCommands({...mit,...invalid},limits,false));
  requireZero('mit',0x85);
  assert.throws(()=>requireZero('mit',0x81));
});
test('cycle matches the project capture, signed endpoints, spacing, firmware and manual-zero flags',()=>{
  assert.deepEqual(modeCommands(cycle,limits,false).map(([a,v],i)=>bytes([252,253,254,1][i],a,v)),[
    'c40dfc0eb80bfe1a','c40dfd0f5802fe1a','c40dfe2c0000fe1a','c40d012d5802fe1a']);
  assert.deepEqual(modeCommands({...cycle,aDeg:-60},limits,true),[[14,3000],[15,600],[44,-600],[46,600]]);
  for(const invalid of [{limitNm:0},{aDeg:-300},{aDeg:-360},{bDeg:360},{bDeg:.2}])
    assert.throws(()=>modeCommands({...cycle,...invalid},limits,true));
  assert.throws(()=>modeCommands(cycle,focLimits(address,0x09af),false));
  assert.throws(()=>requireZero('mit_cycle',0x85));
  requireZero('mit_cycle',0x8d);
  assert.equal(focLimits({...address,gearbox:44},0x09b7),null);
});

// Received payloads only, from Inntorque_foc/docs/g455-can-v4/examples/mit-capture.json.
test('D3 and D7 real capture remains in output shaft units throughout recording',()=>{
  const frames=new Map(['d2031500cf30b280','d303fcffdeffd800','d403280fe0000e00','d503cb011901cd21',
    'd6039df9401f0000','d7033c1700000000','d803310b935d8c08','d903401f00800080','de03480029ff8f00',
    'df03070077fe8201','e00306004c987007','da03fe1a000d018d'].map(str=>{const data=Buffer.from(str,'hex');return [data[0],data];}));
  const reading=decodeFocSnapshot(frames,address,true);
  assert.equal(reading.rpm,-.4);
  assert.equal(reading.iq,.216);
  assert.equal(reading.id,-.034);
  assert.equal(reading.position_deg,59.48);
  assert.equal(reading.zeroFlags,0x8d);
  assert.equal(reading.cycleTargetDeg,0);
  assert.deepEqual(reading.phaseCurrentMa,[72,-215,143]);
  assert.equal(reading.vbus_v,23.955);
  const snapshot={receivedAt:1,outputAxis:true,control:{target:cycle},feedback:{speed_rpm:reading.rpm,position_deg:reading.position_deg,
    stale:false,position_stale:false,cycleTargetDeg:reading.cycleTargetDeg}};
  const row=motorColumns(snapshot,8.35);
  assert.equal(row.output_position_deg,59.48);
  assert.equal(row.mit_cycle_target_deg,0);
  assert.equal(row.mit_b_deg,60);
  assert.equal(row.rotor_position_deg,null);
  assert.equal(parameterRow(1,0,{connected:true,snapshot}).output_speed_rpm,-.4);
  assert.throws(()=>decodeFocSnapshot(frames,{...address,gearbox:0},true));
  frames.get(0xd2)[4]&=~1;
  assert.equal(decodeFocSnapshot(frames,address,true).position_deg,null);
  frames.delete(0xd7);
  assert.equal(decodeFocSnapshot(frames,address,true),undefined);
});
