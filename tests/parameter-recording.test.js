import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rename, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {decodeMetadata} from '../browser/foc-protocol.ts';
import {ParameterRecording,parameterRow} from '../browser/parameter-recording.ts';
import {ParameterCsv} from '../desktop/archive.mjs';
import {motorElectricalSample} from '../web/src/model.ts';

test('parameter rows align Beijing time and separate board estimates from measured fields',()=>{
  const drive={connected:true,snapshot:{receivedAt:100,feedbackSource:'foc-v4',
    phaseCurrent:{ia_mA:1200,ib_mA:-200,ic_mA:-1000,stale:false,updated_at:100},
    boardElectrical:{estimatedPhaseVoltageV:[1,-2,1],estimatedBusCurrentA:.25,sampleTimeLowUs:0},
    switching:{pwmHz:20000,deadTimeNs:250,switchingFrequencySource:'drive_mbp',deadTimeSource:'drive_mbp'},
    feedback:{vbus_v:24,deviceTimeUs:'2000000',speed_rpm:1000},
    boardNtc:{valid:true,temp_c:27,age_s:.01},ntc:{sourceDeviceTimeUs:'1750000'}}};
  const sensor={connected:true,snapshot:{receivedAt:99.9,torque:.6,speed:999}};
  const row=parameterRow(100.125,.125,drive,sensor);
  assert.equal(row.time_beijing,'1970-01-01T08:01:40.125+08:00');
  assert.equal(row.time_unix_ms,100125);
  assert.equal(row.board_temperature_time_beijing,'1970-01-01T08:01:39.750+08:00');
  assert.deepEqual([row.phase_u_current_A,row.phase_v_current_A,row.phase_w_current_A],[1.2,-.2,-1]);
  assert.equal(row.phase_current_source,'drive_native_0xde');
  assert.equal(row.phase_v_voltage_V,null);
  assert.equal(row.phase_v_voltage_board_estimated_V,-2);
  assert.equal(row.bus_current_A,null);
  assert.equal(row.bus_current_board_estimated_A,.25);
  assert.equal(row.board_adc_time_us_low32,0);
  assert.equal(row.switching_frequency_Hz,20000);
  assert.equal(row.switching_frequency_source,'drive_mbp');
  assert.equal(row.mcu_pwm_dead_time_ns,250);
  assert.equal(row.dead_time_source,'drive_mbp');
  assert.equal(row.bus_voltage_V,24);
  assert.equal(row.torque_Nm,.6);
  assert.equal(row.sensor_speed_rpm,999);
  assert.equal(row.rotor_speed_rpm,1000);
  assert.equal(row.board_temperature_C,27);
  assert.equal(parameterRow(102,2,drive,sensor).phase_w_current_A,null);
  assert.equal(parameterRow(102,2,drive,sensor).torque_Nm,null);
  drive.snapshot.ntc.sourceDeviceTimeUs=null;
  assert.equal(parameterRow(100.125,.125,drive,sensor).board_temperature_time_basis,'host_received');
  drive.snapshot.phaseCurrent.ib_mA=null;
  const partial=parameterRow(100.125,.125,drive,sensor);
  assert.deepEqual([partial.phase_u_current_A,partial.phase_v_current_A,partial.phase_w_current_A],[1.2,null,-1]);
});

test('live electrical values use only fresh drive-board data and identify estimates',()=>{
  const drive={connected:true,snapshot:{receivedAt:100,
    feedback:{updated_at:100,vbus_v:24,bus_current_a:null},
    phaseVoltage:{updated_at:100,ua_v:2},
    phaseCurrent:{updated_at:100,stale:false,ia_mA:1200,ib_mA:null,ic_mA:-1000},
    boardElectrical:{updated_at:100,estimatedPhaseVoltageV:[1,-2,1],estimatedBusCurrentA:0}}};
  assert.deepEqual(motorElectricalSample(drive,100.1),{
    busVoltage:24,busCurrent:0,phaseIU:1.2,phaseIV:null,phaseIW:-1,
    phaseVU:2,phaseVV:-2,phaseVW:1,estimated:['busCurrent','phaseVV','phaseVW'],
  });
  assert.equal(motorElectricalSample(drive,102).phaseVV,null);
  assert.equal(motorElectricalSample({...drive,connected:false},100.1).busCurrent,null);
});

test('FOC metadata identifies the image and PWM rate and only uses the 36 tick estimate for a 144 MHz clock',()=>{
  const meta=new Uint8Array(140), data=new DataView(meta.buffer);
  data.setUint32(0,0x09b7,true);
  data.setUint32(4,0xfcaa5792,true);
  data.setUint32(12,144_000_000,true);
  data.setUint32(16,20_000,true);
  assert.deepEqual(decodeMetadata(meta).switching,{imageCrc:'0xfcaa5792',pwmHz:20000,deadTimeNs:250,deadTimeSource:'drive_profile_36_ticks'});
  data.setUint32(12,0,true);
  data.setUint32(16,0,true);
  assert.equal(decodeMetadata(meta).switching.deadTimeNs,null);
  assert.equal(decodeMetadata(meta).switching.pwmHz,null);
});

const archiveId='a'.repeat(32);
function capture(recorder,output,currentMa=1000) {
  const stamp=Date.now()/1000;
  recorder.capture({'current-motor':{connected:true,snapshot:{receivedAt:stamp,
    motor:{available:true,output_on:output,updated_at:stamp},
    phaseCurrent:{stale:false,updated_at:stamp,ia_mA:currentMa}}}},archiveId,{}, {});
}

test('an unacknowledged write keeps its original batch when a new sample arrives',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'inntorque-parameters-'));
  t.after(()=>rm(directory,{force:true,recursive:true}));
  const fileStore=new ParameterCsv();
  let dropped=false;
  const recorder=new ParameterRecording({call:async(method,{parameter})=>{
    assert.equal(method,'parameter-write');
    const result=await fileStore.write(parameter,directory);
    if(parameter.part===1&&!dropped){dropped=true;throw Error('lost write reply');}
    return result;
  }});
  capture(recorder,true,1000);
  await recorder.flush();
  capture(recorder,true,2000);
  capture(recorder,false,0);
  await recorder.stop();
  const result=recorder.status();
  assert.equal(result.running,false);
  assert.equal(result.rows,3);
  const lines=(await readFile(result.filePath,'utf8')).trim().split('\r\n');
  assert.equal(lines.length,4);
  const phase=lines[0].split(',').indexOf('phase_u_current_A');
  assert.deepEqual(lines.slice(1).map(line=>line.split(',')[phase]),['"1"','"2"','"0"']);
});

test('parameter CSV recreates the chosen folder and counts rows in the replacement file',async t=>{
  const root=await mkdtemp(join(tmpdir(),'inntorque-parameters-resume-'));
  t.after(()=>rm(root,{force:true,recursive:true}));
  const directory=join(root,'capture'), store=new ParameterCsv();
  const recorder=new ParameterRecording({call:(_,args)=>store.write(args.parameter,directory)});
  capture(recorder,true);
  capture(recorder,true);
  await recorder.flush();
  assert.equal(recorder.status().rows,2);
  await rename(directory,join(root,'moved'));
  capture(recorder,false);
  await recorder.stop();
  const result=recorder.status();
  assert.equal(result.rows,1);
  const lines=(await readFile(result.filePath,'utf8')).trim().split('\r\n');
  assert.equal(lines.length,2);
  assert.match(lines[0],/time_beijing,time_unix_ms/);
});
