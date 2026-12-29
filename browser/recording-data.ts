import {shaftPowerKw} from '../web/src/model.ts';

export interface RecordingContext {
  runId?: string; kind?: string; phase?: string;
  targetNm?: number; measuredNm?: number; currentA?: number;
}
export const alignmentLimits = {'current-motor':1.5,'torque-sensor':1,'motor-supply':3.5,'brake-supply':3.5};
const number = value => Number.isFinite(value) ? value : null;
const beijing = (value: number | null) => value == null ? null :
  new Date(Math.round(value * 1000) + 28_800_000).toISOString().replace('Z','+08:00');
const fresh = (stamp, received, limit) => Number.isFinite(received) && stamp >= received && stamp-received <= limit;

export function parameterRow(stamp, elapsed: number | undefined, drive = null, torqueSensor = null) {
  const motor = drive?.connected && fresh(stamp,drive.snapshot?.receivedAt,alignmentLimits['current-motor']) ? drive.snapshot : null;
  const sensorMaxAge = torqueSensor?.config?.protocol === 'modbus' ? 3.5 : alignmentLimits['torque-sensor'];
  const sensor = torqueSensor?.connected && fresh(stamp,torqueSensor.snapshot?.receivedAt,sensorMaxAge) ? torqueSensor.snapshot : null;
  const phase = motor?.phaseCurrent, feedback = motor?.feedback, electrical = motor?.boardElectrical;
  const phaseLive = phase?.stale === false && fresh(stamp,phase.updated_at,1.5);
  const amps = value => phaseLive && Number.isFinite(value) ? value/1000 : null;
  const boardTemp = motor?.boardNtc?.valid && motor.boardNtc.age_s <= 1.5 ? number(motor.boardNtc.temp_c) : null;
  const thermalAge = feedback?.deviceTimeUs != null && motor?.ntc?.sourceDeviceTimeUs != null
    ? (Number(feedback.deviceTimeUs)-Number(motor.ntc.sourceDeviceTimeUs))/1e6 : NaN;
  const thermalTimed = thermalAge >= 0 && thermalAge <= 1.5;
  const thermalStamp = boardTemp == null ? null : thermalTimed ? motor.receivedAt-thermalAge : motor.receivedAt;
  return {
    time_beijing:beijing(stamp),time_unix_ms:Math.round(stamp*1000),...(elapsed==null ? {} : {elapsed_s:Math.round(elapsed*1000)/1000}),
    drive_received_beijing:beijing(motor?.receivedAt ?? null),sensor_received_beijing:beijing(sensor?.receivedAt ?? null),
    board_temperature_time_beijing:beijing(thermalStamp),
    board_temperature_time_basis:boardTemp == null ? null : thermalTimed ? 'device_sample_age' : 'host_received',
    phase_u_current_A:amps(phase?.ia_mA),
    phase_v_current_A:amps(phase?.ib_mA),
    phase_w_current_A:amps(phase?.ic_mA),
    phase_current_source:phaseLive ? motor.feedbackSource === 'foc-v4' ? 'drive_native_0xde' : 'drive_mbp' : null,
    phase_u_voltage_V:number(motor?.phaseVoltage?.ua_v),phase_v_voltage_V:number(motor?.phaseVoltage?.ub_v),phase_w_voltage_V:number(motor?.phaseVoltage?.uc_v),
    phase_u_voltage_board_estimated_V:number(electrical?.estimatedPhaseVoltageV?.[0]),
    phase_v_voltage_board_estimated_V:number(electrical?.estimatedPhaseVoltageV?.[1]),
    phase_w_voltage_board_estimated_V:number(electrical?.estimatedPhaseVoltageV?.[2]),
    bus_voltage_V:number(feedback?.vbus_v),bus_current_A:number(feedback?.bus_current_a),
    bus_current_board_estimated_A:number(electrical?.estimatedBusCurrentA),
    board_adc_time_us_low32:number(electrical?.sampleTimeLowUs),
    torque_Nm:number(sensor?.torque),sensor_speed_rpm:number(sensor?.speed),rotor_speed_rpm:motor?.outputAxis?null:number(feedback?.speed_rpm),
    output_speed_rpm:motor?.outputAxis?number(feedback?.speed_rpm):null,output_position_deg:motor?.outputAxis?number(feedback?.position_deg):null,
    motor_mode:motor?.motor?.mode??null,...targetColumns(motor),
    board_temperature_C:boardTemp,
    switching_frequency_Hz:motor?.switching?.pwmHz ?? null,
    switching_frequency_source:motor?.switching?.pwmHz != null ? motor.switching.switchingFrequencySource ?? 'drive_foc_metadata' : null,
    mcu_pwm_dead_time_ns:motor?.switching?.deadTimeNs ?? null,
    dead_time_source:motor?.switching?.deadTimeNs != null ? motor.switching.deadTimeSource ?? 'firmware_profile_verified_crc' : null,
    firmware:motor?.version ?? null,firmware_image_crc32:motor?.switching?.imageCrc ?? null,
    drive_uid:motor?.deviceUid ?? null,drive_boot_id:motor?.bootId ?? null,
    drive_output_on:motor?.motor?.output_on ?? null,
  };
}

const scaled = (value, decimals) => Number.isFinite(value) && Number.isFinite(decimals) ? value / 10 ** decimals : null;
export function sensorColumns(torque, speed) {
  const kw = shaftPowerKw(torque,speed);
  return {torque_Nm:number(torque),sensor_speed_rpm:number(speed),shaft_power_W:kw == null ? null : kw * 1000,
    shaft_power_signed_W:Number.isFinite(torque) && Number.isFinite(speed) ? torque * speed / 9550 * 1000 : null};
}
function targetColumns(snapshot) {
  const target=snapshot?.control?.target;
  return {target_speed_rpm:number(target?.targetRpm),target_iq_A:number(target?.targetA),
    mit_speed_rpm:number(target?.speedRpm),mit_limit_Nm:number(target?.limitNm),mit_direction:number(target?.direction),
    mit_position_deg:number(target?.positionDeg),mit_a_deg:number(target?.aDeg),mit_b_deg:number(target?.bDeg),
    mit_cycle_target_deg:number(snapshot?.feedback?.cycleTargetDeg)};
}
export function motorColumns(snapshot, ratio) {
  const feedback = snapshot.feedback || {}, live = feedback.stale === false;
  const phase = snapshot.phaseCurrent || {}, phaseLive = phase.stale === false;
  const position = feedback.position_stale === false ? number(feedback.position_deg) : null;
  const speed = live ? number(feedback.speed_rpm) : null;
  return {...targetColumns(snapshot),commanded_iq_A:scaled(snapshot.control?.iq_target_ma,3),
    actual_iq_A:live ? number(feedback.iq_a) : null,actual_id_A:live ? number(feedback.id_a) : null,
    reported_iq_reference_A:live ? number(feedback.iq_reference_a) : null,
    phase_a_A:phaseLive ? scaled(phase.ia_mA,3) : null,phase_b_A:phaseLive ? scaled(phase.ib_mA,3) : null,phase_c_A:phaseLive ? scaled(phase.ic_mA,3) : null,
    rotor_position_deg:snapshot.outputAxis?null:position,output_position_deg:snapshot.outputAxis?position:position != null && ratio > 0 ? position / ratio : null,
    rotor_speed_rpm:snapshot.outputAxis?null:speed,output_speed_rpm:snapshot.outputAxis?speed:speed != null && ratio > 0 ? speed / ratio : null,
    motor_ntc_C:snapshot.ntc?.valid === true ? number(snapshot.ntc.temp_c) : null,
    motor_output_on:snapshot.motor?.output_on ?? null,motor_mode:snapshot.motor?.mode ?? null,motor_fault:snapshot.motor?.fault ?? null,
    motor_sample_sequence:feedback.sampleSeq ?? null,motor_device_time_us:feedback.deviceTimeUs ?? null,motor_boot_id:snapshot.bootId ?? null};
}
export function supplyColumns(snapshot) {
  const config = snapshot.config || {}, measured = snapshot.measured || [], settings = snapshot.settings || [];
  const voltage = scaled(measured[0],config.voltageDecimals), current = scaled(measured[1],config.measuredCurrentDecimals ?? config.currentDecimals);
  return {supply_target_voltage_V:scaled(settings[1],config.voltageDecimals),supply_target_current_A:scaled(settings[2],config.currentDecimals),
    supply_actual_voltage_V:voltage,supply_actual_current_A:current,
    supply_actual_power_W:voltage != null && current != null ? voltage * current : null,
    supply_output_on:Number.isFinite(snapshot.status) ? Boolean(snapshot.status & 128) : null,
    supply_max_voltage_V:number(config.maxVoltage),supply_max_current_A:number(config.maxCurrent)};
}
export function brakeColumns(context: RecordingContext) {
  return {brake_target_torque_Nm:number(context.targetNm),brake_feedback_torque_Nm:number(context.measuredNm),brake_command_current_A:number(context.currentA)};
}
export const motorFields = Object.keys(motorColumns({},null));
export const sensorFields = Object.keys(sensorColumns(null,null));
export const supplyFields = Object.keys(supplyColumns({}));
export const qualityFields = ['connected','valid','received_unix_s','age_s'];
export const channelPrefixes = {'current-motor':'motor','torque-sensor':'sensor','motor-supply':'motor_supply','brake-supply':'brake_supply'};
export const measurementFields = [...new Set([...Object.keys(parameterRow(0,undefined)),...motorFields,...sensorFields,...Object.keys(brakeColumns({})),
  ...Object.values(channelPrefixes).flatMap(prefix=>qualityFields.map(field=>`${prefix}_${field}`)),
  ...['motor','brake'].flatMap(prefix=>supplyFields.map(field=>`${prefix}_${field}`))])];
export function alignedColumns(devices, stamp, ratio, context: RecordingContext) {
  const row: Record<string, unknown> = {...brakeColumns(context)};
  const parameters=parameterRow(stamp,undefined,devices['current-motor'],devices['torque-sensor']);
  for (const [key,value] of Object.entries(parameters)) if (value!=null) row[key]=value;
  for (const [id,prefix] of Object.entries(channelPrefixes)) {
    const device = devices[id], snapshot = device?.snapshot;
    const received = number(snapshot?.receivedAt), age = received == null ? null : stamp - received;
    const limit = id === 'torque-sensor' && device?.config?.protocol === 'modbus' ? 3.5 : alignmentLimits[id];
    const valid = !!device?.connected && age != null && age >= 0 && age <= limit;
    Object.assign(row,{[`${prefix}_connected`]:!!device?.connected,[`${prefix}_valid`]:valid,[`${prefix}_received_unix_s`]:received,[`${prefix}_age_s`]:age});
    if (!valid) continue;
    if (id === 'current-motor') Object.assign(row,motorColumns(snapshot,ratio));
    else if (id === 'torque-sensor') Object.assign(row,sensorColumns(snapshot.torque,snapshot.speed));
    else for (const [field,value] of Object.entries(supplyColumns(snapshot))) row[`${id === 'motor-supply' ? 'motor' : 'brake'}_${field}`] = value;
  }
  return row;
}
