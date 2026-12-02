import test from 'node:test';
import assert from 'node:assert/strict';
import {TORQUE_SWEEP_DEFAULTS,torqueSweepError,torqueSweepRequest} from '../web/src/torqueSweep.ts';
import {LoadTrial} from '../web/src/loadTrial.ts';
test('safe defaults and torque units, reject blanks and unmeasured targets',()=>{
  assert.equal(torqueSweepError(TORQUE_SWEEP_DEFAULTS),'');
  const request=torqueSweepRequest(TORQUE_SWEEP_DEFAULTS);
  assert.equal(request.motorMode,'dyno');assert.equal(request.targetA,0);
  assert.equal('negativeIdMinA' in request,false);assert.equal('maxPhaseA' in request,false);
  assert.equal(torqueSweepRequest({...TORQUE_SWEEP_DEFAULTS,motorMode:'full_current'}).motorMode,'dyno');
  assert.equal(torqueSweepRequest({...TORQUE_SWEEP_DEFAULTS,motorMode:'current_loop',targetA:'1.25'}).targetA,1.25);
  for(const targetA of ['', '10', '-5.38', 'NaN'])assert.ok(torqueSweepError({...TORQUE_SWEEP_DEFAULTS,motorMode:'current_loop',targetA}));
  assert.equal(torqueSweepError({...TORQUE_SWEEP_DEFAULTS,motorMode:'current_loop',targetA:'-5.37'},{},{currentLoopMinA:-6,currentLoopMaxA:8}),'');
  assert.equal(request.mode,'torque_sweep');assert.equal(request.brake.startNm,0);
  assert.equal(torqueSweepError({...TORQUE_SWEEP_DEFAULTS,startNm:'0'},{minTargetNm:0}),'');
  assert.ok(torqueSweepError({...TORQUE_SWEEP_DEFAULTS,startNm:'-0.1'}));
  assert.equal('rampS' in request,false);assert.equal('durationS' in request,false);
  assert.deepEqual(Object.keys(TORQUE_SWEEP_DEFAULTS),['startNm','stepNm']);
  assert.equal('currentA' in request.brake,false);
  assert.equal(request.brake.maxNm,99.9);
  assert.equal(torqueSweepRequest(TORQUE_SWEEP_DEFAULTS,{maxTargetNm:2.7}).brake.maxNm,2.7);
  assert.ok(torqueSweepError({...TORQUE_SWEEP_DEFAULTS,startNm:'2.8'},{maxTargetNm:2.7}));
  for(const override of [{startNm:''},{startNm:'100'},{stepNm:'.001'}])assert.ok(torqueSweepError({...TORQUE_SWEEP_DEFAULTS,...override}));
  // Ignore obsolete saved motor settings; they cannot alter the new request.
  assert.deepEqual(torqueSweepRequest({...TORQUE_SWEEP_DEFAULTS,rampS:'5',durationS:'10',intervalS:'0.001'}),request);
});
test('only an explicit dyno bus budget is sent to the bench',()=>{
  const form={...TORQUE_SWEEP_DEFAULTS,motorMode:'dyno'};
  assert.equal('busLimitA' in torqueSweepRequest({...form,busLimitA:''}),false);
  assert.equal('busLimitA' in torqueSweepRequest({...form,motorMode:'current_loop',targetA:2,busLimitA:8}),false);
  assert.equal(torqueSweepRequest({...form,busLimitA:'8.125'}).busLimitA,8.125);
  const caps={dynoBusBudget:true};
  assert.equal(torqueSweepError({...form,busLimitA:'8.125'},{},caps),'');
  assert.match(torqueSweepError({...form,busLimitA:8}),/驱动不支持/);
  for(const busLimitA of [-1,0,.09,20.001,2.0005,'NaN'])assert.match(torqueSweepError({...form,busLimitA},{},caps),/母线预算/);
});
test('load button discards earlier spinup from characteristic curve; frozen chart keeps exact cutoff',()=>{
  const trace=new LoadTrial({id:'a',running:true,startedAt:1000});
  const point=t=>({t,receivedAt:new Date(t*1000).toISOString(),torque:1,speed:3});
  trace.append([point(1000),point(1001),point(1002),point(1003)]);
  trace.update({id:'a',running:true,startedAt:1000,curveStartedAt:1002});
  assert.deepEqual(trace.snapshot().map(p=>p.t),[1002,1003]);
  trace.update({id:'a',running:false,startedAt:1000,curveStartedAt:1002,measurementEndedAt:1002.5});
  trace.append([point(1004)]);
  assert.deepEqual(trace.snapshot().map(p=>p.t),[1002]);
});
