import type {ApiOptions} from './apiClient.ts';
import type {DeviceMap, WorkbenchDevice} from './types.ts';
import {apiFetch,StopConfirmationError} from './apiClient.ts';
import {sensorFrameBatch,subscribeSensorFrames,subscribeDevices,subscribeReadings} from './deviceStore.ts';
import RecordSearch, {recordFilter} from './RecordSearch.tsx';
import {Icon,Plot,ELECTRICAL_METRICS} from './BenchPlots.tsx';
import { useEffect, useMemo, useRef, useState } from "react";
import { appendSamples } from "./livePerformance.ts";
import { useLiveActions } from "./useLiveActions.ts";
import AutoSaveStatus from "./AutoSaveStatus.tsx";
import DesktopDevices from "./DesktopDevices.tsx";

import CoupledCurrentPanel, {useControlDraft} from "./CoupledCurrentPanel.tsx";
import {SupplyPanel,SensorPanel,Settings,type WorkbenchPort} from './DevicePanels.tsx';
import {CHANNELS,SUPPLIES,DEFAULT_SENSOR_CONFIG,loadConfig,loadSensorConfig,numberText} from './deviceSettings.ts';
import TorqueCharacteristics from "./TorqueCharacteristics.tsx";
import EncoderCompareView from "./EncoderCompareView.tsx";
import {LoadTrial} from './loadTrial.ts';
import SpecializedTestsPanel, {useTestDrafts} from "./SpecializedTestsPanel.tsx";
import TestSubjectPicker, {subjectText} from './TestSubjectPicker.tsx';
import {supplyMeasurements as snapshotValues,supplyPoint,supplyReadbackPoint} from './supplyPolicy.ts';
import {
  STORE_KEY,
  readRecords,
  saveRecords,
  mergeRecords,
  relativeSamples,
  eventCsv,
} from "./records.ts";
import { toCsv, formatDuration, shaftPowerKw as calculateShaftPowerKw, motorTemperatureC, motorTargetCurrentA, motorLiveCurrents, motorElectricalSample } from "./model.ts";
const DESKTOP = Boolean(globalThis.window?.inntorqueDesktop);
const appIcon = new URL('../../desktop/icon.svg',import.meta.url).href;

const MAX_SAMPLES = 1500;
const SENSOR_POLL_MS = 50;
const LIVE_SAMPLE_LIMIT = 60000;
function initialBenchState() {
  return {
    range: 100, t: 0, torque: null, speed: null, current: null,
    targetSpeed: null, targetCurrent: null, motorEnabled: false,
    loadEnabled: null, motorConnected: false, sensorConnected: false,
    supplyConnected: false, motorSupplyConnected: false,
    motorSupplyVoltage: null, motorSupplyCurrent: null, motorSupplyPower: null,
    brakeSupplyVoltage: null, brakeSupplyCurrent: null, brakeSupplyPower: null,
  };
}

export default function App() {
  const [initial] = useState(() => readRecords());
  const [records, setRecords] = useState(initial.records);
  const recordsRef = useRef(initial.records);
  const engine = useRef(initialBenchState());
  const [state, setState] = useState(engine.current);
  const [samples, setSamples] = useState([]);
  const [electricalSamples,setElectricalSamples] = useState([]);
  const [frozenElectrical,setFrozenElectrical] = useState(null);
  const [view, setView] = useState("bench");
  const [settings, setSettings] = useState<boolean | string>(false);
  const subjectButton = useRef<HTMLButtonElement>(null);
  const controlDraft = useControlDraft();
  const testDrafts = useTestDrafts();
  const [desktopPane, setDesktopPane] = useState("chart");
  const [controlsVisible, setControlsVisible] = useState(false);
  const [metric, setMetric] = useState("torque");
  const [characteristicView, setCharacteristicView] = useState(false);
  const [windowSeconds, setWindowSeconds] = useState(30);
  const [frozen, setFrozen] = useState(null);
  const trial = useRef(null);
  const [trialRun,setTrialRun] = useState(null);
  const [frozenRun,setFrozenRun] = useState(null);
  const [events, setEvents] = useState([
    { at: new Date(), text: "真实设备模式已就绪；全部接口初始为未连接。" },
  ]);
  const [toast, setToast] = useState("");
  const [storageError, setStorageError] = useState(initial.error);
  const [storageWarning, setStorageWarning] = useState("");
  const [saving, setSaving] = useState(false);
  const unsavedIds = useRef(new Set());
  const recording = useRef(null);
  const [previewRecord, setActiveRecord] = useState(null);
  const [backendSession, setBackendSession] = useState(null);
  const [fullHistory, setFullHistory] = useState([]);
  const [search, setSearch] = useState("");
  const historyDetail = useRef<HTMLElement>(null);
  const [recordBusy, setRecordBusy] = useState(false);
  const [recordServiceOnline, setRecordServiceOnline] = useState(false);
  const recordBusyRef = useRef(false);
  const backendSessionRef = useRef(null);
  backendSessionRef.current = backendSession;
  const activeRecord = backendSession?.running ? {...previewRecord, id:backendSession.id,
    count:(Object.values(backendSession.counts || {}) as number[]).reduce((sum,value)=>sum+value,0)} : previewRecord;
  const [recordName, setRecordName] = useState("减速箱加载试验");
  const [selected, setSelected] = useState(null);
  const [historyMetric, setHistoryMetric] = useState("torque");
  const [showEvents, setShowEvents] = useState(false);
  const [bridgeReady, setBridgeReady] = useState(false);
  const [motorSupplyOutputError, setMotorSupplyOutputError] = useState("");
  const motorSupplyOutputRecovery = useRef<{on: boolean; after: number} | null>(null);
  const [ports, setPorts] = useState<WorkbenchPort[]>([]);
  const rs485Ports = useMemo(() => ports.filter((port) => port.kind === 'serial' && !port.canInterface), [ports]);
  const [connectingAll, setConnectingAll] = useState(false);
  const [disconnectingAll, setDisconnectingAll] = useState(false);
  const [motorConnectionAction, setMotorConnectionAction] = useState<"connect" | "disconnect" | null>(null);
  const [motorConnectionError, setMotorConnectionError] = useState("");
  const [connectionReport, setConnectionReport] = useState([]);
  const connectionSweep = useRef(false);
  const [devices, setDevices] = useState<DeviceMap>({
    "current-motor": { connected: false, snapshot: null, error: "" },
    "motor-supply": { connected: false, config: null, snapshot: null, error: "" },
    "brake-supply": { connected: false, config: null, snapshot: null, error: "" },
    "torque-sensor": { connected: false, config: null, snapshot: null, error: "" },
  });
  const [configs, setConfigs] = useState(() => Object.fromEntries(SUPPLIES.map(({ id }) => [id, loadConfig(id)])));
  const [sensorConfig, setSensorConfig] = useState(loadSensorConfig);
  const [setpoints, setSetpoints] = useState({
    "motor-supply": supplyPoint('motor-supply'),
    "brake-supply": supplyPoint('brake-supply'),
  });
  const [busy, setBusy] = useState({ "motor-supply": false, "brake-supply": false });
  const [sensorBusy, setSensorBusy] = useState(false);
  const [displayRate, setDisplayRate] = useState(0);
  const token = useRef("");
  useEffect(() => {
    const desktop = window.inntorqueDesktop;
    if (!desktop) return;
    return desktop.onChooseDataDirectory(async () => {
      try {
        const status = await fetchJson('/api/desktop/parameters');
        if (status.running || status.saving) {
          setToast('本次运行记录保存后可更换数据目录');
          return;
        }
        await desktop.chooseDataDirectory();
      } catch (error) { setToast(`切换数据目录失败：${error.message}`); }
    });
  }, []);
  const inFlight = useRef(new Set());
  const supplyReads = useRef(new Map());
  const supplyGeneration = useRef({});
  const devicesRef = useRef(devices);
  const configsRef = useRef(configs);
  const pageStart = useRef(performance.now());
  const pageWallStart = useRef(Date.now() / 1000);
  devicesRef.current = devices;
  configsRef.current = configs;

  useEffect(()=>{
    let alive=true, inFlight=false, needHistory=true;
    async function pollRecording() {
      if(inFlight)return;
      inFlight=true;
      try {
        const history=needHistory;
        const result=await fetchJson(`/api/recordings/status?history=${history?1:0}`,{cache:'no-store',signal:AbortSignal.timeout(3000)});
        if(!alive || recordBusyRef.current)return;
        const known=backendSessionRef.current;
        let current=result.current;
        if(known && current && (current.startedAt<known.startedAt || (current.id===known.id && known.finishedAt && current.running)))return;
        if(!current && known)current=(result.records || []).find(row=>row.id===known.id) || known;
        if(history){needHistory=false;setFullHistory(result.records || []);}
        else if(current && (current.id!==known?.id || current.running!==known?.running)) needHistory=true;
        backendSessionRef.current=current;setBackendSession(current);setRecordServiceOnline(true);
        if(current && !current.running && recording.current?.fullRecordId===current.id)
          void finishRef.current(current.reason || '后台记录已结束');
      } catch {if(alive)setRecordServiceOnline(false);}
      finally {inFlight=false;}
    }
    void pollRecording();const timer=setInterval(pollRecording,1000);
    return()=>{alive=false;clearInterval(timer);};
  },[view]);

  const addEvent = (text) => {
    const at = new Date();
    setEvents((previous) => [{ at, text }, ...previous].slice(0, 100));
    if (recording.current) {
      recording.current.events.push({
        at: at.toISOString(),
        t: Math.max(0, engine.current.t - recording.current.engineOrigin),
        text,
      });
    }
  };

  const update = (patch) => {
    engine.current = { ...engine.current, ...patch };
    setState(engine.current);
  };

  function hardwareSample(deviceSet = devicesRef.current, t = engine.current.t) {
    const motor = deviceSet["motor-supply"];
    const brake = deviceSet["brake-supply"];
    const sensor = deviceSet["torque-sensor"];
    const motorValues = snapshotValues(motor);
    const brakeValues = snapshotValues(brake);
    const sensorValues = sensor?.connected ? sensor.snapshot : null;
    const received = [motor, brake, sensor]
      .filter((device) => device?.connected && device.snapshot?.receivedAt)
      .map((device) => device.snapshot.receivedAt)
      .filter(Number.isFinite);
    const latestReceived = received.length ? Math.max(...received) : Date.now() / 1000;
    const sampleReceivedAt = sensorValues?.receivedAt ?? latestReceived;
    const shaftPowerKw = calculateShaftPowerKw(sensorValues?.torque, sensorValues?.speed);
    return {
      source: "hardware",
      receivedAt: new Date(sampleReceivedAt * 1000).toISOString(),
      t,
      torque: sensorValues?.torque ?? null,
      speed: Number.isFinite(sensorValues?.speed) ? Math.abs(sensorValues.speed) : null,
      torqueDecimals: sensorValues?.torqueDecimals ?? 2,
      speedDecimals: sensorValues?.speedDecimals ?? 1,
      shaftPowerKw,
      current: motorTargetCurrentA(deviceSet["current-motor"]),
      motorSupplyVoltage: motorValues?.voltage ?? null,
      motorSupplyCurrent: motorValues?.current ?? null,
      motorSupplyPower: motorValues?.power ?? null,
      motorSupplyReceivedAt: motor?.snapshot?.receivedAt ?? null,
      brakeSupplyVoltage: brakeValues?.voltage ?? null,
      brakeSupplyCurrent: brakeValues?.current ?? null,
      brakeSupplyPower: brakeValues?.power ?? null,
      brakeSupplyReceivedAt: brake?.snapshot?.receivedAt ?? null,
      targetSpeed: deviceSet["current-motor"]?.snapshot?.control?.target?.targetRpm ?? null,
      targetCurrent: Number.isFinite(engine.current.targetCurrent) ? engine.current.targetCurrent : null,
      motorEnabled: deviceSet["current-motor"]?.connected ? deviceSet["current-motor"].snapshot?.motor?.output_on ?? null : null,
      loadEnabled: brakeValues ? Boolean(brakeValues.status & 0x80) : null,
      range: engine.current.range,
    };
  }

  function syncBenchState(deviceSet) {
    const motor = deviceSet["motor-supply"];
    const brake = deviceSet["brake-supply"];
    const sensor = deviceSet["torque-sensor"];
    const motorValues = snapshotValues(motor);
    const brakeValues = snapshotValues(brake);
    const sensorValues = sensor?.connected ? sensor.snapshot : null;
    const brakeConfig = brake?.config || brake?.snapshot?.config || {};
    const currentDecimals = Number(brakeConfig.currentDecimals ?? 2);
    const rawTargetCurrent = brake?.snapshot?.settings?.[2];
    const targetCurrent = Number.isFinite(rawTargetCurrent)
      ? rawTargetCurrent / 10 ** currentDecimals
      : null;
    const patch = {
      motorConnected: Boolean(deviceSet["current-motor"]?.connected && deviceSet["current-motor"]?.snapshot),
      motorEnabled: deviceSet["current-motor"]?.connected ? deviceSet["current-motor"].snapshot?.motor?.output_on ?? null : null,
      motorSupplyConnected: Boolean(motor?.connected && motor?.snapshot),
      supplyConnected: Boolean(brake?.connected && brake?.snapshot),
      sensorConnected: Boolean(sensor?.connected && sensor?.snapshot),
      torque: sensorValues?.torque ?? null,
      speed: Number.isFinite(sensorValues?.speed) ? Math.abs(sensorValues.speed) : null,
      motorSupplyVoltage: motorValues?.voltage ?? null,
      motorSupplyCurrent: motorValues?.current ?? null,
      motorSupplyPower: motorValues?.power ?? null,
      motorSupplyReceivedAt: motor?.snapshot?.receivedAt ?? null,
      brakeSupplyVoltage: brakeValues?.voltage ?? null,
      brakeSupplyCurrent: brakeValues?.current ?? null,
      brakeSupplyPower: brakeValues?.power ?? null,
      current: deviceSet["current-motor"]?.connected ? deviceSet["current-motor"].run?.targetA ?? null : null,
      loadEnabled: brakeValues ? Boolean(brakeValues.status & 0x80) : null,
      targetCurrent,
    };
    engine.current = { ...engine.current, ...patch };
    setState(engine.current);
  }

  function appendHardwareSample(deviceSet: DeviceMap) {
    const connected = Object.entries(deviceSet).some(([id, device]) => id !== "current-motor" && device?.connected && device?.snapshot);
    if (!connected) return;
    const elapsed = Math.max(engine.current.t, (performance.now() - pageStart.current) / 1000);
    engine.current = { ...engine.current, t: elapsed };
    setState(engine.current);
    const sample = hardwareSample(deviceSet, elapsed);
    appendTrialSamples([sample]);
    setSamples(previous => appendSamples(previous, [sample], LIVE_SAMPLE_LIMIT));
    if (recording.current) {
      const recordedSample = { ...sample, t: Math.max(0, elapsed - recording.current.engineOrigin) };
      recording.current.samples.push(recordedSample);
      setActiveRecord({ ...recording.current, count: recording.current.samples.length });
      if (recording.current.samples.length >= MAX_SAMPLES)
        recording.current.samples=recording.current.samples.filter((_,index)=>index%2===0);
    }
  }

  function updateDevice(id, payload, { capture = false } = {}) {
    const connected = payload?.connected === true;
    const snapshot = connected
      ? payload.snapshot || (Array.isArray(payload.measured) ? payload : null)
      : null;
    const previous = devicesRef.current;
    // A slow health response must not overwrite a newer sensor read.
    if (connected && previous[id]?.connected && snapshot?.receivedAt &&
        previous[id]?.snapshot?.receivedAt > snapshot.receivedAt) return;
    const next = {
      ...previous,
      [id]: {
        ...previous[id],
        connected: Boolean(connected && snapshot),
        config: payload?.config || snapshot?.config || previous[id]?.config || null,
        snapshot,
        run: payload?.run || previous[id]?.run || {},
        error: payload?.error || "",
        outputUncertain:payload?.outputUncertain??previous[id]?.outputUncertain??false,
      },
    };
    const recovery = motorSupplyOutputRecovery.current;
    if (id === 'motor-supply' && recovery && connected && snapshot?.receivedAt > recovery.after && Number.isInteger(snapshot.status) &&
        Boolean(snapshot.status & 128) === recovery.on) {
      motorSupplyOutputRecovery.current = null;
      setMotorSupplyOutputError('');
    }
    devicesRef.current = next;
    setDevices(next);
    syncBenchState(next);
    if (capture && connected && snapshot) appendHardwareSample(next);
  }

  const saveFinished = async (message = "真实采集记录已完成") => {
    const record = recording.current;
    const session=backendSessionRef.current;
    if(recordBusyRef.current || (!record && !session?.running))return;
    recordBusyRef.current=true;setRecordBusy(true);
    try {
      if(session?.running || (record?.fullRecordId && session?.id!==record.fullRecordId)) {
        const result=await fetchJson('/api/recordings/stop',{method:'POST',headers:{'Content-Type':'application/json','X-MotorBench-Token':token.current},
          body:JSON.stringify({id:record?.fullRecordId || session.id}),signal:AbortSignal.timeout(10000)});
        backendSessionRef.current=result.current;setBackendSession(result.current);
        setFullHistory(previous=>[result.current,...previous.filter(row=>row.id!==result.current.id)].slice(0,200));
      }
      if(!record){setActiveRecord(null);setToast('完整参数记录已保存，可导出 CSV / JSONL 和报告');return;}
    addEvent(`${message} · 完整时间序列已落盘；${record.samples.length} 个网页预览点`);
    recording.current = null;
    const complete = {
      ...record,
      duration: Math.max(0, engine.current.t - record.engineOrigin),
      finishedAt: Date.now(),
    };
    delete complete.engineOrigin;
    const next = mergeRecords([complete], recordsRef.current);
    recordsRef.current = next;
    unsavedIds.current.add(complete.id);
    setRecords(next);
    setActiveRecord(null);
    setSaving(true);
    const result = await saveRecords(next);
    recordsRef.current = mergeRecords(result.records, recordsRef.current);
    setRecords(recordsRef.current);
    setStorageError(result.error);
    setStorageWarning(result.warning || "");
    if (result.saved) unsavedIds.current.clear();
    setSaving(false);
    setToast(result.saved ? '完整时间序列已保存，可导出 CSV / JSONL 和报告' : '完整时间序列已落盘，网页预览保存失败；可直接导出完整 CSV');
    } catch(error) {setToast(`记录收尾失败：${error.message}；可重试停止记录`);}
    finally {recordBusyRef.current=false;setRecordBusy(false);setSaving(false);}
  };
  const finishRef = useRef(saveFinished);
  finishRef.current = saveFinished;

  async function fetchJson(url, options: ApiOptions = {}) {
    const response = await apiFetch(url, options);
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = Object.assign(new Error(payload.error || `通信失败 (${response.status})`),{payload});
      throw error;
    }
    return payload;
  }

  async function refreshPorts(showToast = false) {
    try {
      const result = await fetchJson("/api/ports");
      setPorts(result.ports || []);
      if (showToast) setToast(result.ports?.length ? `发现 ${result.ports.length} 个串口` : (DESKTOP ? "未发现设备接口，请检查 USB 连接" : "请先点击顶部授权串口，再选择设备"));
    } catch {
      setPorts([]);
      if (showToast) setToast(DESKTOP ? "无法读取设备列表，请检查设备连接与系统权限" : "无法读取串口，请检查浏览器授权与初始化状态");
    }
  }

  async function authorizeRs485(id: string) {
    try {
      const port = await window.inntorqueSelectRs485();
      const assignments = {...configsRef.current,'torque-sensor':sensorConfig};
      if (Object.entries(assignments).some(([key,config]) => key !== id && config.device === port))
        throw new Error('该串口已绑定到其他设备，请选择对应的转接器');
      if (id === 'torque-sensor') setSensorConfig(previous => ({...previous,device:port}));
      else setConfigs(previous => ({...previous,[id]:{...previous[id],device:port}}));
    } catch (error) {
      if (error.name !== 'NotFoundError') setToast(error.message);
    }
  }

  useEffect(() => {
    const refresh = () => { void refreshPorts(false); };
    window.addEventListener('inntorque-ports-changed', refresh);
    return () => window.removeEventListener('inntorque-ports-changed', refresh);
  }, []);

  function readSupply(id, quiet = false) {
    if (!token.current || inFlight.current.has(id)) return;
    if (supplyReads.current.has(id)) return supplyReads.current.get(id);
    const request = (async () => {
      const generation=supplyGeneration.current[id]||0;
      if (!quiet) setBusy(previous => ({ ...previous, [id]: true }));
      try {
        const payload = await fetchJson(`/api/supplies/${id}/read`, {
          method: "POST", headers: { "X-MotorBench-Token": token.current },
          signal: AbortSignal.timeout(4000),
        });
        if(generation===(supplyGeneration.current[id]||0))updateDevice(id, payload, { capture: true });
      } catch (error) {
        if(generation!==(supplyGeneration.current[id]||0))return;
        if (error.payload && typeof error.payload.connected === "boolean") updateDevice(id, error.payload);
        else updateDevice(id, { connected: false, error: error.message });
      } finally {
        supplyReads.current.delete(id);
        if (!quiet && !inFlight.current.has(id)) setBusy(previous => ({ ...previous, [id]: false }));
      }
    })();
    supplyReads.current.set(id, request);
    return request;
  }

  async function runTorqueSensorAction(action, { quiet = false, payload = {} } = {}) {
    const id = "torque-sensor";
    if (!token.current || inFlight.current.has(id)) return;
    inFlight.current.add(id);
    if (!quiet) setSensorBusy(true);
    try {
      const result = await fetchJson(`/api/sensors/${id}/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-MotorBench-Token": token.current },
        body: JSON.stringify(payload),
      });
      updateDevice(id, result, { capture: action !== "disconnect" });
      if (result.connected && result.config) {
        setSensorConfig({
          ...DEFAULT_SENSOR_CONFIG,
          ...result.config,
          protocol: ["hex6", "hex8"].includes(result.config.protocol) ? result.config.protocol : "modbus",
          baud: String(result.config.baud || 19200),
          address: String(result.config.address || 1),
          stopbits: String(result.config.stopbits ?? 2),
        });
      }
      if (action !== "read") {
        addEvent(action === "connect" ? "动态扭矩传感器：真实协议验证通过" : "动态扭矩传感器：通信已断开");
        if (!quiet) setToast(action === "connect" ? "动态扭矩传感器已通过只读协议验证" : "传感器通信已断开");
      }
    } catch (error) {
      if (error.payload && typeof error.payload.connected === "boolean") updateDevice(id, error.payload);
      else updateDevice(id, { connected: false, error: error.message });
      setDevices((previous) => ({ ...previous, [id]: { ...previous[id], error: error.message } }));
    } finally {
      inFlight.current.delete(id);
      if (!quiet) setSensorBusy(false);
    }
  }

  function connectTorqueSensor() {
    return runTorqueSensorAction("connect", {
      payload: {
        device: sensorConfig.device,
        protocol: sensorConfig.protocol,
        torqueDecimals: Number(sensorConfig.torqueDecimals),
        speedDecimals: Number(sensorConfig.speedDecimals),
        baud: Number(sensorConfig.baud),
        address: Number(sensorConfig.address),
        stopbits: Number(sensorConfig.stopbits),
      },
    });
  }

  function disconnectTorqueSensor() {
    void runTorqueSensorAction("disconnect");
  }

  function serverConfigToForm(serverConfig, previous) {
    return {
      ...previous,
      ...serverConfig,
      device: serverConfig.device || "",
      baud: String(serverConfig.baud || 9600),
      address: String(serverConfig.address || 1),
      stopbits: String(serverConfig.stopbits || 1),
      voltageDecimals: String(serverConfig.voltageDecimals ?? 2),
      currentDecimals: String(serverConfig.currentDecimals ?? 2),
      ratedVoltage: serverConfig.ratedVoltage ?? "",
      ratedCurrent: serverConfig.ratedCurrent ?? "",
      maxVoltage: serverConfig.maxVoltage == null ? "" : String(serverConfig.maxVoltage),
      maxCurrent: serverConfig.maxCurrent == null ? "" : String(serverConfig.maxCurrent),
    };
  }

  useEffect(() => {
    for (const [id, config] of Object.entries(configs)) {
      try { localStorage.setItem(`motor-bench:${id}:config`, JSON.stringify(config)); } catch { /* storage is optional */ }
    }
  }, [configs]);

  useEffect(() => {
    try { localStorage.setItem("motor-bench:torque-sensor:config", JSON.stringify(sensorConfig)); } catch { /* storage is optional */ }
  }, [sensorConfig]);

  useEffect(() => {
    let active=true;
    function syncConfig(id:string,device:WorkbenchDevice) {
      const config=device.config || device.snapshot?.config;
      if (!config || !device.connected) return;
      if (id==='torque-sensor') {
        setSensorConfig({...DEFAULT_SENSOR_CONFIG,...config,baud:String(config.baud),address:String(config.address),stopbits:String(config.stopbits)});
      } else if (id.endsWith('-supply')) {
        setConfigs(previous=>({...previous,[id]:serverConfigToForm(config,previous[id])}));
        const values=device.snapshot?.settings;
        if (values) setSetpoints(previous=>({...previous,[id]:supplyReadbackPoint(id,previous[id],values,config)}));
      }
    }
    const unsubscribeReadings=subscribeReadings(device=>{
      if(!devicesRef.current['torque-sensor']?.connected)syncConfig('torque-sensor',device);
      updateDevice('torque-sensor',device,{capture:true});
    });
    let electricalStamp = '';
    const unsubscribeDevices = subscribeDevices(packet => {
      const online = packet.streamOnline !== false;
      const health = packet.routes?.['/api/health'];
      if (health?.token) token.current = health.token;
      setBridgeReady(online);
      for (const channel of CHANNELS) {
        const device = packet.devices?.[channel.id];
        if (!device) continue;
        const old=devicesRef.current[channel.id];
        if (online && !old?.connected) syncConfig(channel.id,device);
        const capture=channel.id.endsWith('-supply') && !packet.devices['torque-sensor']?.connected && device.snapshot?.receivedAt!==old?.snapshot?.receivedAt;
        updateDevice(channel.id, online ? device : {...device,connected:false,error:'设备状态流已中断，等待恢复'},{capture});
      }
      const drive=devicesRef.current['current-motor'];
      const reading=motorElectricalSample(drive);
      const stamp=Object.values(reading).some(Number.isFinite)
        ? `${drive?.snapshot?.receivedAt||''}/${drive?.snapshot?.phaseCurrent?.updated_at||''}` : '';
      if (stamp!==electricalStamp) {
        electricalStamp=stamp;
        const t=(performance.now()-pageStart.current)/1000;
        setElectricalSamples(previous=>appendSamples(previous,[{...reading,t}],600));
      }
      const connection = packet.routes?.['/api/connections/status'];
      if (connection) setConnectionReport(connection.report || []);
    });
    void refreshPorts(false);
    let frameRequest = 0, receiveTimer = 0, cursor = 0, lastPaint = 0, rateStarted = performance.now(), paintCount = 0;
    let pending = [], latestBatch = null, latestPoint = null, resetView = false;
    let recordedSequence = null, streamError = false, receiving = false;
    // Stream arrivals wake the receiver; polling remains available and never overlaps it.
    async function receiveSensor() {
      if (!active || receiving) return;
      receiving = true;
      window.clearTimeout(receiveTimer);
      const started = performance.now();
      const sensor = devicesRef.current["torque-sensor"];
      if (active && sensor?.connected && ["hex6", "hex8"].includes(sensor.config?.protocol)) {
        try {
          const batch = sensorFrameBatch(cursor) || await fetchJson(`/api/sensors/torque-sensor/frames?since=${cursor}`,
            { signal: AbortSignal.timeout(2500), cache: "no-store" });
          if (!active) { receiving = false; return; }
          if (batch.frames?.length || batch.reset || batch.snapshot !== sensor.snapshot ||
              batch.config !== sensor.config || batch.connected !== sensor.connected || batch.error !== sensor.error) {
            latestBatch = batch;
            if(!frameRequest)frameRequest=requestAnimationFrame(displaySensor);
          }
          streamError = false;
          if (batch.reset) { pending = []; resetView = true; }
          if (batch.frames?.length) {
            const config = batch.config;
            const base = hardwareSample(devicesRef.current);
            const torqueScale = 10 ** config.torqueDecimals, speedScale = 10 ** config.speedDecimals;
            // Old buffered frames precede this page session; do not clamp them all to t=0.
            for (const [seq, wall, rawTorque, rawSpeed] of batch.frames) {
              if (wall < pageWallStart.current) continue;
              const torque = rawTorque / torqueScale, speed = Math.abs(rawSpeed / speedScale);
              const power = calculateShaftPowerKw(torque, speed);
              const inputFresh = Number.isFinite(base.motorSupplyReceivedAt) && Math.abs(wall - base.motorSupplyReceivedAt) <= 2;
              const point = { ...base, sequence: seq, receivedAt: new Date(wall * 1000).toISOString(),
                t: wall - pageWallStart.current, torque, speed, shaftPowerKw: power,
                efficiencyPercent: inputFresh && base.motorSupplyPower > 0 ? power * 100000 / base.motorSupplyPower : null };
              pending.push(point);
              latestPoint = point;
            }
            cursor = batch.frames.at(-1)[0];
            if (pending.length > LIVE_SAMPLE_LIMIT) pending = pending.slice(-LIVE_SAMPLE_LIMIT);
            if (batch.dropped) setToast(`网页恢复时有 ${batch.dropped} 帧已超出高速缓存`);
          }
        } catch (error) {
          if (active && !streamError) setToast(`高速数据刷新失败：${error.message}`);
          streamError = true;
        }
      }
      receiving = false;
      if (active) receiveTimer = window.setTimeout(receiveSensor, Math.max(0, (sensor?.connected ? 20 : 250) - (performance.now() - started)));
    }
    // At most 30 display updates/s, aligned to screen frames; keep all received samples.
    function displaySensor(now) {
      frameRequest=0;
      if (!active) return;
      if (now - lastPaint >= 1000 / 30) {
        lastPaint = now - ((now - lastPaint) % (1000 / 30));
        if (latestBatch) { updateDevice("torque-sensor", latestBatch); latestBatch = null; }
        if (pending.length) {
          paintCount++;
          const points = pending; pending = [];
          appendTrialSamples(points);
          const reset = resetView; resetView = false;
          engine.current.t = points.at(-1).t;
          setSamples(previous => appendSamples(reset ? [] : previous, points, LIVE_SAMPLE_LIMIT));
        }
      }
      if(latestBatch||pending.length)frameRequest=requestAnimationFrame(displaySensor);
    }
    const displayRateTimer=window.setInterval(()=>{
      const now=performance.now();
      setDisplayRate(Math.round(paintCount * 1000 / (now - rateStarted)));
      paintCount=0;rateStarted=now;
    },1000);
    const unsubscribeFrames = subscribeSensorFrames(() => { void receiveSensor(); });
    void receiveSensor();
    const sensorTimer = window.setInterval(() => {
      const sensor = devicesRef.current["torque-sensor"];
      if (!sensor?.connected) return;
      if (["hex6", "hex8"].includes(sensor.config?.protocol) && recording.current && latestPoint && latestPoint.sequence !== recordedSequence) {
        recordedSequence = latestPoint.sequence;
        recording.current.samples.push({ ...latestPoint, t: Math.max(0, latestPoint.t - recording.current.engineOrigin) });
        setActiveRecord({ ...recording.current, count: recording.current.samples.length });
        if (recording.current.samples.length >= MAX_SAMPLES)
          recording.current.samples=recording.current.samples.filter((_,index)=>index%2===0);
      }
    }, SENSOR_POLL_MS);
    return () => { active = false; unsubscribeReadings(); window.clearInterval(sensorTimer);
      unsubscribeDevices();unsubscribeFrames();window.clearTimeout(receiveTimer); window.clearInterval(displayRateTimer); cancelAnimationFrame(frameRequest); };

  }, []);

  async function runAction(id, action, payload: {on?: boolean; [field: string]: unknown} = {}, successText = "操作完成") {
    const stopping=action==='output'&&payload.on===false;
    const motorSupplyOutput = id === 'motor-supply' && action === 'output';
    if (!token.current || (!stopping&&inFlight.current.has(id))) return;
    const generation=(supplyGeneration.current[id]||0)+1;
    supplyGeneration.current[id]=generation;
    inFlight.current.add(id);
    if (motorSupplyOutput) {setMotorSupplyOutputError("");motorSupplyOutputRecovery.current=null;}
    setBusy((previous) => ({ ...previous, [id]: true }));
    try {
      // Queue the user's operation behind the current read instead of dropping the click.
      if(!stopping)await supplyReads.current.get(id);
      const result = await fetchJson(`/api/supplies/${id}/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-MotorBench-Token": token.current },
        body: JSON.stringify(payload),
        signal:AbortSignal.timeout(stopping?15000:12000),
      });
      if(generation!==supplyGeneration.current[id])return;
      if(stopping && ((result.snapshot||result).status&128))throw new Error('电源输出关闭尚未确认，请重试关闭');
      updateDevice(id, result, { capture: true });
      const resultSnapshot = result.snapshot || (Array.isArray(result.measured) ? result : null);
      if (result.connected && resultSnapshot?.settings && ['connect','set','output'].includes(action)) {
        const serverConfig = result.config || resultSnapshot.config || configsRef.current[id];
        setSetpoints((previous) => ({
          ...previous,
          [id]: supplyReadbackPoint(id, previous[id], resultSnapshot.settings, serverConfig, ['set','output'].includes(action)),
        }));
      }
      if (result.connected && ["connect","limits"].includes(action) && result.config) {
        setConfigs((previous) => ({ ...previous, [id]: serverConfigToForm(result.config, previous[id]) }));
      }
      if (action !== "read") {
        const name = SUPPLIES.find((item) => item.id === id)?.title || id;
        addEvent(`${name}：${successText}`);
      }
      setToast(successText);
    } catch (error) {
      if(generation!==supplyGeneration.current[id])return;
      if (motorSupplyOutput) {
        if (error instanceof StopConfirmationError) {
          motorSupplyOutputRecovery.current={on:false,after:Date.now()/1000};
          setMotorSupplyOutputError('等待电机电源关闭回读');
          addEvent(`电机电源操作：${error.message}`);return;
        }
        if (error.message === '电源输出状态读回与指令不一致') motorSupplyOutputRecovery.current={on:payload.on,after:Date.now()/1000};
        setMotorSupplyOutputError(error.message);addEvent(`电机电源操作：${error.message}`);return;
      }
      if (error.payload && typeof error.payload.connected === "boolean") updateDevice(id, error.payload);
      else updateDevice(id, { connected: false, error: error.message });
      setDevices((previous) => ({ ...previous, [id]: { ...previous[id], error: error.message } }));
    } finally {
      if(generation===supplyGeneration.current[id]){
        inFlight.current.delete(id);
        setBusy((previous) => ({ ...previous, [id]: false }));
      }
    }
  }

  function connectionPayload(id) {
    const config = configs[id];
    const common = {
      transport: config.transport,
      protocol: id === "motor-supply" ? "ru" : "ssj",
      address: Number(config.address),
      voltageDecimals: Number(config.voltageDecimals),
      currentDecimals: Number(config.currentDecimals),
      ratedVoltage: config.ratedVoltage === "" ? null : Number(config.ratedVoltage),
      ratedCurrent: config.ratedCurrent === "" ? null : Number(config.ratedCurrent),
      maxVoltage: config.maxVoltage === "" ? null : Number(config.maxVoltage),
      maxCurrent: config.maxCurrent === "" ? null : Number(config.maxCurrent),
    };
    return { ...common, device: config.device, baud: Number(config.baud), parity: config.parity, stopbits: Number(config.stopbits) };
  }

  function connectSupply(id) {
    return runAction(id, "connect", connectionPayload(id), `已通过 Modbus 握手连接${SUPPLIES.find((item) => item.id === id).title}`);
  }
  async function connectAll() {
    if (connectionSweep.current || !bridgeReady) return;
    connectionSweep.current = true;
    setConnectingAll(true);
    setConnectionReport([]);
    try {
      await refreshPorts(false);
      const hints = Object.fromEntries(SUPPLIES.map(supply => [supply.id, connectionPayload(supply.id)]));
      hints["torque-sensor"] = sensorConfig;
      let progress = await fetchJson('/api/connections/start', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-MotorBench-Token': token.current },
        body: JSON.stringify(hints), signal: AbortSignal.timeout(5000),
      });
      setConnectionReport(progress.report || []);
      while (progress.running) {
        await new Promise(resolve => window.setTimeout(resolve, 400));
        progress = await fetchJson('/api/connections/status', { signal: AbortSignal.timeout(5000), cache: 'no-store' });
        setConnectionReport(progress.report || []);
      }
      const health = await fetchJson('/api/health', { signal: AbortSignal.timeout(5000) });
      for (const [id, device] of Object.entries(health.channels || {})) updateDevice(id, device);
      addEvent(`一键连接完成：${(progress.report || []).join("；")}`);
    } catch (error) {
      setConnectionReport(previous => [...previous, `连接检查中断：${error.message}；可再次点击查看/继续`]);
    } finally { connectionSweep.current = false; setConnectingAll(false); }
  }
  async function disconnectAll() {
    if (connectionSweep.current || !bridgeReady) return;
    connectionSweep.current = true;
    setDisconnectingAll(true);
    setConnectionReport([]);
    try {
      const result = await fetchJson('/api/connections/disconnect', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-MotorBench-Token': token.current },
        body: '{}', signal: AbortSignal.timeout(20000),
      });
      setConnectionReport(result.report);
      addEvent(`一键断开结果：${result.report.join('；')}`);
    } catch (error) {
      setToast(`断开结果未确认：${error.message}`);
    } finally { connectionSweep.current = false; setDisconnectingAll(false); }
  }

  async function changeMotorConnection(action: "connect" | "disconnect") {
    if (connectionSweep.current || !bridgeReady) return;
    connectionSweep.current = true;
    setMotorConnectionAction(action);
    setMotorConnectionError("");
    try {
      const result = await fetchJson(`/api/motor-current/${action}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-MotorBench-Token': token.current },
        body: '{}', signal: AbortSignal.timeout(20000),
      });
      updateDevice("current-motor", result);
      addEvent(action === "connect" ? "电机驱动板已连接" : "电机驱动板已断开，CAN 接口已释放");
    } catch (error) {
      setMotorConnectionError(error.message);
    } finally { connectionSweep.current = false; setMotorConnectionAction(null); }
  }

  function disconnectSupply(id) {
    void runAction(id, "disconnect", {}, "通信已断开；电源输出状态不会因此改变");
  }
  function setSupplyValues(id) {
    const point = supplyPoint(id,setpoints[id]);
    void runAction(id, "set", { voltage: Number(point.voltage), current: Number(point.current) }, "V/A 设定已写入并读回");
  }
  function setSupplyOutput(id, on) {
    const point = supplyPoint(id,setpoints[id]);
    void runAction(id, "output", { on, voltage: Number(point.voltage), current: Number(point.current) }, on ? "电源输出开启已由设备状态确认" : "电源输出关闭已由设备状态确认");
  }

  const stopAll = () => {
    setSupplyOutput("brake-supply", false);
  };
  const changeRange = (value) => {
    if (recording.current || backendSessionRef.current?.running || engine.current.loadEnabled === true) return;
    update({ range: Number(value) === 100 ? 100 : 50 });
    setSamples([]);
    addEvent(`切换扭矩传感器量程配置至 ${value} N·m。`);
  };
  const startRecord = async () => {
    const connected = Object.values(devicesRef.current).some(device=>device.connected && device.snapshot);
    if (recording.current || backendSessionRef.current?.running || saving || recordBusyRef.current || !connected) return;
    recordBusyRef.current=true;setRecordBusy(true);
    try {
    const response=await fetchJson('/api/recordings/start',{method:'POST',headers:{'Content-Type':'application/json','X-MotorBench-Token':token.current},
      body:JSON.stringify({name:recordName.trim() || '未命名功率测试',range:state.range}),signal:AbortSignal.timeout(10000)});
    backendSessionRef.current=response.current;setBackendSession(response.current);
    const first = hardwareSample(devicesRef.current, 0);
    const record = {
      id: `hardware-${crypto.randomUUID()}`,
      name: recordName.trim() || "未命名功率测试",
      range: state.range,
      startedAt: Date.now(),
      engineOrigin: engine.current.t,
      samples: [first],
      fullRecordId:response.current.id,
      testSubject:response.current.testSubject,
      config: {
        testSubject:response.current.testSubject,
        fullRecordId:response.current.id,
        previewOnly:true,
        source: "hardware",
        sensorRangeNm: state.range,
        motorTargetSpeedRpm: first.targetSpeed,
        brakeTargetCurrentA: Number.isFinite(state.targetCurrent) ? state.targetCurrent : null,
        motorConnected: state.motorConnected,
        sensorConnected: state.sensorConnected,
        torqueSensor: devicesRef.current["torque-sensor"]?.config || sensorConfig,
        motorSupply: configs["motor-supply"],
        brakeSupply: configs["brake-supply"],
      },
      events: [],
    };
    recording.current = record;
    setActiveRecord({ ...record, count: 1 });
    addEvent(`开始记录真实设备数据 · ${record.name}`);
    } catch(error) {setToast(`无法开始完整记录：${error.message}`);}
    finally {recordBusyRef.current=false;setRecordBusy(false);}
  };
  const downloadFull = (report,name='timeline.csv') => {
    const anchor=document.createElement('a');anchor.href=`/api/recordings/files/${encodeURIComponent(report.id)}/${name}`;
    anchor.download=name;anchor.click();
  };
  const download = (record, eventsOnly = false) => {
    if(record?.config?.fullRecordId && !eventsOnly){downloadFull({id:record.config.fullRecordId});return;}
    if (!record?.samples?.length || !Number.isFinite(new Date(record.startedAt).getTime())) {
      setToast("此记录无法导出，请检查本地记录提示。");
      return;
    }
    const blob = new Blob([eventsOnly ? eventCsv(record.events || []) : toCsv(record.samples, record.testSubject || record.config?.testSubject)], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    const prefix = record.samples[0]?.source === "hardware" ? "HARDWARE" : "LEGACY";
    anchor.download = `${prefix}_${eventsOnly ? "EVENTS_" : ""}${record.range}Nm_${new Date(record.startedAt).toISOString().replaceAll(":", "-")}.csv`;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setToast(`${prefix === "HARDWARE" ? "真实采集" : "历史演示"} CSV 已导出`);
  };

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(""), 4500);
    return () => clearTimeout(timer);
  }, [toast]);
  useEffect(() => {
    const warn = (event) => {
      if (!DESKTOP && (recording.current || saving || unsavedIds.current.size > 0)) { event.preventDefault(); event.returnValue = ""; }
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [saving]);
  useEffect(() => {
    const syncRecords = (event) => {
      if (event.key !== STORE_KEY && event.key !== null) return;
      const latest = readRecords();
      recordsRef.current = mergeRecords(recordsRef.current, latest.records);
      const storedIds = new Set(latest.records.map((record) => record.id));
      unsavedIds.current = new Set(recordsRef.current.filter((record) => !storedIds.has(record.id)).map((record) => record.id));
      setRecords(recordsRef.current);
      setStorageError(latest.error || (unsavedIds.current.size ? "本地存储在其他页面发生变化，部分记录仅保留在当前页，请导出保存。" : ""));
    };
    window.addEventListener("storage", syncRecords);
    return () => window.removeEventListener("storage", syncRecords);
  }, []);

  function appendTrialSamples(points) {
    const trace=trial.current;
    if(trace?.append(points)&&trace.run.measurementEndedAt) {
      setFrozen(trace.snapshot());setFrozenRun(trace.run);
    }
  }
  function coupledState(run) {
    if (!run.id)return;
    if (run.running && trial.current?.run.id!==run.id) {
      trial.current=new LoadTrial(run);
      setFrozen(null);setFrozenRun(null);setCharacteristicView(Boolean(run.loadStartedAt));
      if (!run.loadStartedAt) setMetric("speed");
    }
    if (trial.current?.run.id!==run.id)return;
    if (run.loadStartedAt && !trial.current.run.loadStartedAt) {
      setFrozen(null);setFrozenRun(null);setCharacteristicView(true);
    }
    const wasRunning=trial.current.run.running;
    const previousCutoff=trial.current.run.measurementEndedAt;
    trial.current.update(run);
    setTrialRun(run);
    if ((run.measurementEndedAt&&!previousCutoff)||(wasRunning && !run.running)||run.postStopZero || run.postStopTailState!==trialRun?.postStopTailState) {
      const measured=trial.current.snapshot();
      // Keep an empty completed trace for delayed final batches; never replace
      // a stopped trial with live readings while waiting for those samples.
      setFrozen(measured);setFrozenRun(run);
      if(!previousCutoff && run.stallEndpoint && run.stopConfirmation?.confirmed)setCharacteristicView(true);
    }
  }
  function resumeChart() {
    trial.current=null;setTrialRun(null);setFrozen(null);setFrozenRun(null);setFrozenElectrical(null);
  }
  const curveSamples=useMemo(()=>frozen || (trial.current?.run.running ? trial.current.snapshot():samples),[frozen,samples,trialRun]);
  const fullTrial=Boolean(frozenRun || trialRun?.running);
  const actions = useLiveActions({
    addEvent, connectSupply, disconnectSupply, readSupply, setSupplyValues, setSupplyOutput,
    refreshPorts: () => refreshPorts(true),
    authorizeRs485,
    limits: (id, limits) => runAction(id, "limits", limits, "电机电源最大限幅已应用"),
    updateDevice,
    showSupplies: () => DESKTOP ? setSettings(true) : document.getElementById("supply-controls")?.scrollIntoView({ behavior: "smooth", block: "start" }),
    coupledState,
  });
  const supplyActions = useMemo(() => Object.fromEntries(SUPPLIES.map(({id}) => [id, {
    onDeviceState: payload => actions.updateDevice(id, payload),
    setConfig: next => setConfigs(previous => ({...previous, [id]: next})),
    setPoint: next => setSetpoints(previous => ({...previous, [id]: next})),
  }])), [actions]);

  const sample = hardwareSample();
  const motorTemperature = motorTemperatureC(devices["current-motor"]);
  const boardTemperature = motorTemperatureC(devices["current-motor"],"boardNtc");
  const liveCurrents = motorLiveCurrents(devices["current-motor"]);
  const lastRecord = records[0];
  const lastFullRecord = backendSession && !backendSession.running ? backendSession : fullHistory.find(row=>!row.running);
  const rangeLocked = Boolean(activeRecord || state.loadEnabled === true);
  const duration = backendSession?.running ? backendSession.elapsedS || 0 : activeRecord ? Math.max(0, state.t - activeRecord.engineOrigin) : 0;
  const disconnectedChannels = CHANNELS.filter((channel) => !state[channel.key]);
  const canRecord = recordServiceOnline && Object.values(devices).some(device=>device.connected && device.snapshot);
  const electricalMetric = ELECTRICAL_METRICS[metric];
  const plottedSamples = electricalMetric ? frozenElectrical || electricalSamples : curveSamples;
  const displayPaused = electricalMetric ? Boolean(frozenElectrical) : Boolean(frozen);
  const electricalLabels = useMemo(() => {
    const samples = frozenElectrical || electricalSamples;
    const start = Math.max(windowSeconds,samples.at(-1)?.t || 0) - windowSeconds;
    const visible = samples.filter(sample => sample.t >= start);
    return Object.fromEntries(Object.entries(ELECTRICAL_METRICS).map(([key,item]) => {
      const hasEstimate = visible.some(sample => sample.estimated.includes(key));
      const hasMeasurement = hasEstimate && visible.some(sample => Number.isFinite(sample[key]) && !sample.estimated.includes(key));
      return [key,item.label+(hasMeasurement ? '（含板端估算）' : hasEstimate ? '（板端估算）' : '')];
    }));
  }, [frozenElectrical,electricalSamples,windowSeconds]);
  const metricHasData = useMemo(() => plottedSamples.some(item => Number.isFinite(item[metric])), [plottedSamples, metric]);
  const historyValues = useMemo(() => selected ? selected.samples.map((item) => item[historyMetric]).filter(Number.isFinite) : [], [selected, historyMetric]);
  const historySamples = useMemo(() => view === 'records' && selected ? relativeSamples(selected.samples) : [], [view, selected]);
  const historyPeak = useMemo(() => historyValues.reduce((peak, value) => Math.max(peak, Math.abs(value)), 0), [historyValues]);
  const historyUnit = { torque: "N·m", speed: "rpm", shaftPowerKw: "kW", current: "A" }[historyMetric];
  const display = (value, digits) => value == null ? "—" : value.toFixed(digits);

  const {localRows,fullRows} = useMemo(() => {
    const matches=recordFilter(search);
    return search ? {localRows:records.filter(matches),fullRows:fullHistory.filter(matches)}
      : {localRows:records,fullRows:fullHistory};
  }, [records,fullHistory,search]);
  const recordCount=records.length+fullHistory.length;
  const driveMetric=electricalMetric || metric==="current";
  const metricSourceConnected=driveMetric ? state.motorConnected : state.sensorConnected;
  const noReading=displayPaused ? "暂停范围内没有有效读数" : metricSourceConnected ?
    (driveMetric?"暂无有效驱动板读数":"暂无有效传感器读数") : undefined;
  function readingShortcut(key:string,label:string) {
    if (!DESKTOP) return null;
    const diagnostics=key==='temperature' || key==='iq';
    const active=diagnostics?undefined:desktopPane==='chart' && !characteristicView && metric===key;
    return <button className="reading-link" aria-label={label} title={label} aria-pressed={active}
      onClick={()=>{
        setDesktopPane(diagnostics?'diagnostics':'chart');
        if (diagnostics) {
          requestAnimationFrame(()=>{
            const panel=document.querySelector<HTMLElement>('.measurement-diagnostics');
            if (panel) panel.scrollTop=key==='temperature' ? panel.querySelector<HTMLElement>('.encoder-compare')?.offsetTop ?? 0 : 0;
          });
        } else {setCharacteristicView(false);setMetric(key);}
      }}/>;
  }
  const motorDevice = devices["current-motor"];
  const motorConnectionBusy = !bridgeReady || connectingAll || disconnectingAll || Boolean(motorConnectionAction);

  const connectionControls = (
    <section className="connection-notice connection-overview" aria-label="一键连接">
      <div className="connection-summary" role={disconnectedChannels.length ? "alert" : "status"}>
        <p className={disconnectedChannels.length ? "connection-summary-missing" : "connection-summary-ready"}>
          <strong>{disconnectedChannels.length
            ? `${disconnectedChannels.map((ch) => ch.name).join("、")}未连接`
            : "全部接口已连接"}</strong>
        </p>
        <p>
          {disconnectedChannels.length > 0 && <>
            {!state.sensorConnected ? "暂时无法读取扭矩和转速。" : "部分设备反馈不可用。"}
            {state.loadEnabled === true ? <strong>制动电源输出仍开启。</strong> : "未连接的接口不参与控制。"}
            {activeRecord && "记录继续，未连接设备的读数留空。"}
          </>}
          连接不自动开启输出。
        </p>
      </div>
      <div className="connection-actions">
        <button className="button primary" onClick={connectAll}
          disabled={motorConnectionBusy || sensorBusy || Object.values(busy).some(Boolean) || motorDevice?.run?.running}>
          {connectingAll ? "正在轮询连接…" : "一键连接全部接口"}
        </button>
        <button className="button" onClick={disconnectAll} disabled={motorConnectionBusy}>
          {disconnectingAll ? "正在断开…" : "一键断开"}
        </button>
        {!DESKTOP && <>
          {view==="bench" && <button className="button small" onClick={actions.showSupplies}>电源与传感器</button>}
          <button className="button small" onClick={() => setSettings(true)}>接口设置</button>
        </>}
      </div>
      <details className="connection-details" open={connectingAll || disconnectingAll || connectionReport.length > 0}>
        <summary>{disconnectingAll ? '正在断开…' : connectingAll ? '正在连接…' : connectionReport.length ? '接口操作结果' : '连接说明'}</summary>
        <div className="connection-report" role="status" aria-live="polite">
          {CHANNELS.map(channel => {
            const device=devices[channel.id], line=connectionReport.find(line=>line.startsWith(channel.name+'：'));
            const result = line?.slice(channel.name.length + 1);
            const detail = result?.startsWith('断开失败') ? result
              : device?.connected ? '已连接' : result === '已断开' ? result : device?.error || (result && !result.startsWith('已') ? result : '未连接');
            return <p key={channel.id}>{channel.name}：{detail}</p>;
          })}
          {connectionReport.filter(line=>!CHANNELS.some(channel=>line.startsWith(channel.name+'：'))).map((line,index)=><p key={`scan-${index}`}>{line}</p>)}
          {!connectionReport.length && <p>{DESKTOP
            ? "应用自动列出本机设备接口。一键连接会自动识别两台电源和扭矩传感器。驱动板上电后发起 CAN 识别。"
            : "首次使用时，在顶部逐个授权 USB 转接器。一键连接会自动识别两台电源和扭矩传感器。驱动板上电后发起 CAN 识别。"}</p>}
        </div>
      </details>
    </section>
  );
  const supplyControls = (
    <div className="hw-supply-grid" id="supply-controls">
      {SUPPLIES.map((supply) => (
        <SupplyPanel
          key={supply.id}
          supply={supply}
          token={token}
          {...supplyActions[supply.id]}
          onEvent={actions.addEvent}
          device={devices[supply.id]}
          config={configs[supply.id]}
          point={setpoints[supply.id]}
          ports={rs485Ports}
          bridgeReady={bridgeReady}
          busy={busy[supply.id]}
          outputError={supply.id === 'motor-supply' ? motorSupplyOutputError : undefined}
          onRefreshPorts={actions.refreshPorts}
          onAuthorizePort={actions.authorizeRs485}
          onConnect={actions.connectSupply}
          onDisconnect={actions.disconnectSupply}
          onRead={actions.readSupply}
          onSet={actions.setSupplyValues}
          onOutput={actions.setSupplyOutput}
          onLimits={actions.limits}
        />
      ))}
      <SensorPanel
        displayRate={displayRate}
        device={devices["torque-sensor"]}
        config={sensorConfig}
        setConfig={setSensorConfig}
        ports={rs485Ports}
        bridgeReady={bridgeReady}
        busy={sensorBusy}
        onRefreshPorts={actions.refreshPorts}
        onAuthorizePort={actions.authorizeRs485}
        onConnect={connectTorqueSensor}
        onDisconnect={disconnectTorqueSensor}
        onRead={() => runTorqueSensorAction("read")}
      />
    </div>
  );
  const rangeControl = (
    <label className="profile-select">
      <span>设备量程</span>
      <select
        aria-label="设备量程配置"
        value={state.range}
        onChange={(e) => changeRange(e.target.value)}
        disabled={rangeLocked}
        title={
          rangeLocked
            ? "停止电机、关闭制动输出并结束记录后可切换"
            : "设置扭矩传感器量程"
        }
      >
        <option value="50">50 N·m 配置</option>
        <option value="100">100 N·m 配置</option>
      </select>
    </label>
  );

  return (
    <div className={`app-shell hardware-app desktop-view-${view}`} data-pane={desktopPane} data-controls={controlsVisible}>
      <aside className="sidebar">
        <a
          className="brand"
          href="#"
          onClick={(e) => {
            e.preventDefault();
            setView("bench");
          }}
          aria-label="Inntorque 扭矩工作台"
        >
          {DESKTOP && <img className="app-icon" src={appIcon} alt="" width={26} height={26} />}
          <span className="brand-mark">
            <i />
            <i />
            <i />
          </span>
          <div>
            Inntorque<span>TEST & MEASUREMENT</span>
          </div>
        </a>
        <div className="nav-label">工作空间</div>
        <nav aria-label="主导航">
          <button
            aria-current={view === "bench" ? "page" : undefined} className={`nav-item ${view === "bench" ? "active" : ""}`}
            onClick={() => setView("bench")}
          >
            <Icon name="bench" />
            扭矩工作台
          </button>
          <button
            aria-current={view === "records" ? "page" : undefined} className={`nav-item ${view === "records" ? "active" : ""}`}
            onClick={() => setView("records")}
          >
            <Icon name="records" />
            试验记录{recordCount>0 && <span className="nav-count">{recordCount}</span>}
          </button>
          <button aria-current={view === "specialized" ? "page" : undefined} className={`nav-item ${view === "specialized" ? "active" : ""}`} onClick={() => setView("specialized")}>
            <Icon name="flask" />专项测试
          </button>
        </nav>
        {DESKTOP && <div className="desktop-toolbar">
          <AutoSaveStatus onOpen={() => {
            void window.inntorqueDesktop.openDataFolder().catch(error => setToast(`无法打开数据目录：${error.message}`));
          }}/>
          <TestSubjectPicker triggerRef={subjectButton} />
          {view === "bench" && <select aria-label="工作区视图" value={controlsVisible?'controls':desktopPane}
            onChange={event=>{
              const pane=event.target.value;
              setControlsVisible(pane==='controls');
              setDesktopPane(pane==='controls'?'chart':pane);
              if (pane==='controls') requestAnimationFrame(()=>document.querySelector<HTMLElement>('.coupled-mode select')?.focus());
            }}>
            <option value="chart">测量曲线</option>
            <option value="diagnostics">反馈与事件</option>
            <option value="controls">试验控制</option>
          </select>}
        </div>}
        <div className="sidebar-bottom">
          <button className="nav-item" aria-haspopup="dialog" onClick={() => setSettings(true)}>
            <Icon name="settings" />
            {DESKTOP ? <>设备设置 · <span className="device-count" data-ready={!disconnectedChannels.length}>{CHANNELS.length-disconnectedChannels.length}/{CHANNELS.length}</span></> : "设备与连接"}
          </button>
          <div className="version">
            <span>INTERFACE PREVIEW</span>
            <span>v0.2 · 真实设备模式</span>
          </div>
        </div>
      </aside>
      <main>
        <header className="page-header">
          <div>
            <div className="eyebrow">
              INNTORQUE LAB / {view === "bench" ? "WORKBENCH" : view === "specialized" ? "SPECIAL TESTS" : "RECORDINGS"}
            </div>
            <h1>{view === "bench" ? "扭矩工作台" : view === "specialized" ? "专项测试" : "试验记录"}</h1>
            <p>
              {view === "bench"
                ? "电机 · 减速箱 · 磁粉制动器"
                : view === "specialized" ? "独立测量 · 工况记录 · 原始数据与统计报告" : "回看加载过程，保留每一次试验。"}
            </p>
          </div>
          <div className="header-actions">
            {!DESKTOP && <TestSubjectPicker />}
            {!DESKTOP && rangeControl}
            <button
              className="button settings-button"
              onClick={() => setSettings(true)}
            >
              <Icon name="settings" size={17} />
              设备设置
            </button>
          </div>
        </header>
        {!DESKTOP && <div className={`simulation-banner hardware-banner ${bridgeReady ? "ready" : ""}`}>
          <div>
            <Icon name="info" size={17} />
            <strong>{bridgeReady ? "真实设备模式" : "设备服务未就绪"}</strong>
            <span>{bridgeReady ? "读数来自实际设备应答；未接入接口保持未连接" : "设备通道不可用；不会显示模拟连接或读数"}</span>
          </div>
          <button onClick={() => setSettings(true)}>
            查看接口状态
            <Icon name="info" size={15} />
          </button>
        </div>}
        {!DESKTOP && <section className="bench-status" aria-label="当前设备运行状态">
          <div className="bench-status-items">
            <span>
              <strong>电机</strong>
              {state.motorConnected ? (state.motorEnabled ? "运行中" : "未使能") : "未连接"}
            </span>
            <span>
              <strong>制动</strong>
              {state.loadEnabled == null ? "状态未知" : state.loadEnabled ? "输出开启" : "输出关闭"}
            </span>
            <span>
              <strong>记录</strong>
              {activeRecord
                ? `采集中 ${formatDuration(duration)}`
                : saving
                  ? "正在保存"
                  : "未记录"}
            </span>
          </div>
          <button
            className="button stop-all"
            onClick={stopAll}
            disabled={!bridgeReady}
            title="关闭制动电源输出；电机输出使用电机控制面板停止"
          >
            <Icon name="stop" size={15} />
            关闭制动输出
          </button>
        </section>}
        {!DESKTOP && connectionControls}
        {storageError && (
          <div role="alert" className="storage-error">
            {storageError}
          </div>
        )}
        {storageWarning && (
          <div role="status" className="storage-error">
            {storageWarning}
          </div>
        )}

        {view === "bench" ? (
          <>
            {!DESKTOP && <section className="connections" aria-label="设备真实连接状态">
              {CHANNELS.map((ch) => (
                <button
                  key={ch.key}
                  className="connection"
                  onClick={() => setSettings(true)}
                >
                  <span className="device-icon">
                    <Icon name={ch.icon} />
                  </span>
                  <span className="connection-info">
                    <strong>{ch.name}</strong>
                    <span>{ch.detail}</span>
                  </span>
                  <span
                    className={`connection-status ${state[ch.key] ? "" : "disconnected"}`}
                  >
                    <i />
                    {state[ch.key] ? "已连接" : "未连接"}
                  </span>
                </button>
              ))}
            </section>}
            <div className="workspace-grid">
              <section className="measurement-area" aria-label="测量与记录">
                <div className="readings">
                  <article
                    className={`reading torque-reading ${!state.sensorConnected ? "stale" : ""}`}
                  >
                    {readingShortcut('torque','查看扭矩时间曲线')}
                    <div className="reading-label">
                      <span>减速箱输出扭矩</span>
                      <Icon name="sensor" size={20} />
                    </div>
                    <div className="value">
                      <span>
                        {sample.torque == null
                          ? "—"
                          : `${sample.torque >= 0 ? "+" : ""}${sample.torque.toFixed(Number(sample.torqueDecimals ?? 2))}`}
                      </span>
                      <small>N·m</small>
                    </div>
                    <div className="range-track">
                      <i
                        style={{
                          width: `${Math.min(100, (Math.abs(sample.torque || 0) / state.range) * 100)}%`,
                        }}
                      />
                    </div>
                    <div className="reading-foot">
                      <span>量程 {state.range} N·m</span>
                    </div>
                  </article>
                  <article className="reading speed-reading">
                    {readingShortcut('speed','查看转速时间曲线')}
                    <div className="reading-label">
                      <span>输出转速</span>
                      <Icon name="speed" size={19} />
                    </div>
                    <div className="value">
                      <span>{display(sample.speed, 0)}</span>
                      <small>rpm</small>
                    </div>
                    {DESKTOP && <div className="reading-foot">传感器实测</div>}
                  </article>
                  <article className="reading shaft-reading">
                    {readingShortcut('shaftPowerKw','查看轴功率时间曲线')}
                    <div className="reading-label"><span>输出轴功率</span><Icon name="bolt" size={18} /></div>
                    <div className="value"><span>{display(Number.isFinite(sample.shaftPowerKw) ? sample.shaftPowerKw * 1000 : null, 1)}</span><small>W</small></div>
                    {DESKTOP && <div className="reading-foot">扭矩与转速计算值</div>}
                  </article>
                  <article className="reading current-reading" aria-label="驱动 Iq">
                    {readingShortcut('iq','查看电流详细反馈')}
                    <div className="reading-label">
                      <span>实时 Iq</span>
                      <Icon name="pulse" size={18} />
                    </div>
                    <div className="value current-iq">
                      <span>{display(liveCurrents.iq, 3)}</span><small>A</small>
                    </div>
                    <div className="current-line">
                      <span>目标 Iq</span><strong>{display(sample.current, 3)} <small>A</small></strong>
                    </div>
                    <div className="current-phases" aria-label="三相瞬时电流">
                      {['ia', 'ib', 'ic'].map((key, index) => <div className="current-line" key={key}>
                        <span>{['A', 'B', 'C'][index]} 相</span><strong>{display(liveCurrents[key], 3)} <small>A</small></strong>
                      </div>)}
                    </div>
                  </article>
                  <article className="reading temp-reading" aria-label="电机温度读数">
                    {readingShortcut('temperature','查看温度和编码器对比')}
                    <div className="reading-label"><span>电机温度</span><Icon name="thermometer" size={18} /></div>
                    <div className="value"><span>{display(motorTemperature, 1)}</span><small>°C</small></div>
                    <div className="current-line" aria-label="板载温度读数"><span>板载温度</span><strong>{display(boardTemperature, 1)} <small>°C</small></strong></div>
                    <div className="reading-foot"><span>{!state.motorConnected ? null
                      : devices["current-motor"]?.snapshot?.ntc?.fault ? "NTC 故障"
                      : motorTemperature == null ? "温度无效或已过期"
                      : devices["current-motor"]?.snapshot?.ntc?.tripped_latched || (Number.isFinite(devices["current-motor"]?.snapshot?.ntc?.limit_c) && motorTemperature >= devices["current-motor"].snapshot.ntc.limit_c) ? "过温保护"
                      : devices["current-motor"]?.snapshot?.ntc?.over ? "温度偏高 · 暂不可重新启动" : null}</span></div>
                  </article>
                </div>
                <section className="panel chart-panel">
                  <div className="panel-heading">
                    <div>
                      <h2><Icon name="pulse" size={18}/>{characteristicView ? "扭矩特性曲线" : "实时曲线"}</h2>
                      {displayPaused && <span className="panel-caption">{frozenRun ? "试验已结束" : "显示已暂停"}</span>}
                    </div>
                    <div className="chart-tools">
                      <button className="button small chart-switch" aria-pressed={characteristicView}
                        onClick={() => setCharacteristicView(!characteristicView)}>
                        {characteristicView ? "查看时间曲线" : "查看扭矩特性曲线"}
                      </button>
                      {!characteristicView && <>
                      <select
                        aria-label="曲线时间范围"
                        value={windowSeconds}
                        disabled={!electricalMetric&&fullTrial}
                        onChange={(e) =>
                          setWindowSeconds(Number(e.target.value))
                        }
                      >
                        <option value="30">最近 30 秒</option>
                        <option value="60">最近 60 秒</option>
                      </select>
                      <button
                        aria-pressed={displayPaused} className={`button small ${displayPaused ? "selected" : ""}`}
                        onClick={() => {
                          if (electricalMetric) setFrozenElectrical(frozenElectrical ? null : electricalSamples);
                          else if(frozen) resumeChart();
                          else {setFrozen([...curveSamples]);setFrozenRun(trialRun);}
                        }}
                      >
                        <Icon name={displayPaused ? "play" : "pause"} size={15} />
                        {displayPaused ? "恢复实时" : "暂停曲线"}
                      </button>
                      </>}
                    </div>
                  </div>
                  {!characteristicView && <>
                  <div className="chart-subhead">
                    <div className="metric-tabs" aria-label="曲线指标">
                      {[
                        ["torque", "扭矩", "N·m"],
                        ["speed", "转速", "rpm"],
                        ["shaftPowerKw", "轴功率", "kW"],
                        ["current", "目标 Iq", "A"],
                      ].map(([key, name, unit]) => (
                        <button
                          key={key}
                          className={`${key} ${metric===key?"active":""}`}
                          aria-pressed={metric === key}
                          onClick={() => setMetric(key)}
                        >
                          <i />
                          {name}
                          <span>{unit}</span>
                        </button>
                      ))}
                      <select aria-label="电气曲线" className={electricalMetric?'active':''} value={electricalMetric?metric:''}
                        onChange={event=>setMetric(event.target.value || 'torque')}>
                        <option value="">电气曲线</option>
                        {Object.entries(ELECTRICAL_METRICS).map(([key,item])=>
                          <option key={key} value={key}>{electricalLabels[key]} {item.unit}</option>)}
                      </select>
                    </div>
                    <span className="chart-live">
                      {activeRecord && (
                        <>
                          <i />
                          记录中
                        </>
                      )}
                    </span>
                  </div>
                  <Plot
                    samples={plottedSamples}
                    metric={metric}
                    metricLabel={electricalLabels[metric]}
                    range={state.range}
                    windowSeconds={!electricalMetric&&fullTrial?Math.max(windowSeconds,(curveSamples.at(-1)?.t||0)-(curveSamples[0]?.t||0)):windowSeconds}
                    paused={displayPaused}
                    empty={!metricHasData}
                    waitingFor={driveMetric ? "电机驱动板" : "扭矩传感器"}
                    emptyLabel={noReading}
                    onConnect={noReading ? undefined : actions.showSupplies}
                  />
                  </>}
                  {characteristicView && <TorqueCharacteristics loadRun={frozenRun || (trialRun?.running?trialRun:null)} />}
                </section>
                {!DESKTOP && <section
                  className={`panel recording-panel ${activeRecord ? "is-recording" : ""}`}
                  aria-label="试验记录操作"
                >
                  <div className="record-heading">
                    <div
                      className={`record-icon ${activeRecord ? "recording" : ""}`}
                    >
                      <Icon
                        name={activeRecord ? "pulse" : "records"}
                        size={21}
                      />
                    </div>
                    <div>
                      <h2>
                        {activeRecord ? "正在记录真实设备数据" : "记录这次试验"}
                      </h2>
                      <p>
                        {activeRecord
                          ? `${formatDuration(duration)} · ${activeRecord.count} 条完整记录 · 后台写入磁盘`
                          : lastFullRecord || lastRecord
                            ? "上次记录已结束，可导出或继续新试验"
                            : "调整好参数后，随时开始记录"}
                      </p>
                    </div>
                    <span className="record-badge">CSV</span>
                  </div>
                  <div className="record-controls">
                    <input
                      aria-label="试验名称"
                      value={recordName}
                      onChange={(e) => setRecordName(e.target.value)}
                      placeholder="试验名称"
                      maxLength={60}
                      disabled={Boolean(activeRecord)}
                    />
                    <button
                      className={`button ${activeRecord ? "record-stop" : "primary"}`}
                      onClick={() =>
                        activeRecord ? saveFinished() : startRecord()
                      }
                      disabled={recordBusy || (!activeRecord && (!canRecord || saving))}
                    >
                      <Icon name={activeRecord ? "stop" : "plus"} size={16} />
                      {activeRecord
                        ? "停止记录"
                        : saving || recordBusy
                          ? "正在保存"
                          : "开始记录"}
                    </button>
                    <button
                      className="button"
                      onClick={() => lastFullRecord ? downloadFull(lastFullRecord) : lastRecord && download(lastRecord)}
                      disabled={(!lastFullRecord && !lastRecord) || Boolean(activeRecord) || saving || recordBusy}
                    >
                      <Icon name="download" size={16} />
                      导出 CSV
                    </button>
                  </div>
                  <details className="record-details" open={!DESKTOP}>
                    <summary hidden={!DESKTOP}>记录说明与完整导出</summary>
                  {lastFullRecord && !activeRecord && <div className="hw-output-actions">
                    <button className="button" onClick={()=>downloadFull(lastFullRecord,'timeline.jsonl')}>导出完整字段 JSONL</button>
                    <button className="button" onClick={()=>downloadFull(lastFullRecord,'report.json')}>导出统计报告</button>
                  </div>}
                  {lastFullRecord?.state==='interrupted' && !activeRecord && <p className="hw-inline-error">记录中断，已有数据保留：{lastFullRecord.reason}</p>}
                  {!recordServiceOnline && <p className="hw-inline-error">完整记录服务暂不可用，请等待恢复后重试。</p>}
                  <div
                    className={`record-note ${!canRecord && !activeRecord ? "error-text" : ""}`}
                  >
                    {activeRecord
                      ? "完整参数与后台专用记录均已开启，扭矩逐帧保存。点击停止记录会同步结束两份记录，不会停止电机或改变电源输出。"
                      : !canRecord
                        ? "连接并读取至少一个真实设备后，才可开始记录完整参数。"
                        : '点击开始记录，同时开启完整参数与后台专用记录；未开始时不记录。停止记录后同步结束保存，导出 CSV 为完整时间序列。'}
                  </div>
                  </details>
                </section>}
                <div className="measurement-diagnostics">
                <section className="event-section">
                  <button
                    className="event-toggle"
                    onClick={() => setShowEvents(!showEvents)}
                    aria-expanded={showEvents}
                  >
                    <Icon name="clock" size={16} />
                    <strong>操作事件</strong>
                    <time>
                      {events[0].at.toLocaleTimeString("zh-CN", {
                        hour12: false,
                      })}
                    </time>
                    <span>{events[0].text}</span>
                    <Icon
                      name="chevron"
                      size={16}
                      className={showEvents ? "rotated" : ""}
                    />
                  </button>
                  {showEvents && (
                    <ol className="event-list">
                      {events.map((event, i) => (
                        <li key={i}>
                          <time>
                            {event.at.toLocaleTimeString("zh-CN", {
                              hour12: false,
                            })}
                          </time>
                          <span>{event.text}</span>
                        </li>
                      ))}
                    </ol>
                  )}
                </section>
                {DESKTOP && <section className="panel desktop-current-feedback" aria-label="电流详细反馈">
                  <h2>电机电流反馈</h2>
                  <dl>{[['iq', '实时 Iq'], ['ia', 'A 相'], ['ib', 'B 相'], ['ic', 'C 相']].map(([key, label]) =>
                    <div key={key}><dt>{label}</dt><dd>{display(liveCurrents[key], 3)} A</dd></div>)}</dl>
                  <p>三相为瞬时采样值；— 表示反馈缺失或已过期。</p>
                </section>}

                <EncoderCompareView sensor={devices['torque-sensor']} motor={devices['current-motor']}/>
                </div>
              </section>
              <aside className="control-area" aria-label="试验控制">
                <CoupledCurrentPanel token={token} draft={controlDraft} bridgeReady={bridgeReady}
                  sensorConnected={Boolean(devices['torque-sensor']?.connected)}
                  motorSupplyOn={Boolean(devices['motor-supply']?.connected && (devices['motor-supply']?.snapshot?.status & 128))}
                  onEvent={actions.addEvent} onRunState={actions.coupledState} />
                {!DESKTOP&&<div className="control-hint"><Icon name="info" size={17} /><p>扭矩和转速必须来自真实传感器。制动电源的 V/A 设置与输出状态由设备应答确认。</p></div>}
              </aside>
            </div>
            {!DESKTOP && supplyControls}
          </>
        ) : view === "specialized" ? (
          <SpecializedTestsPanel token={token} bridgeReady={bridgeReady} draftsState={testDrafts}
            onChooseSubject={DESKTOP ? ()=>subjectButton.current?.click() : undefined} />
        ) : (
          <section className="records-view">
            {recordCount>0 && <div className="records-toolbar">
              <h2>本地记录 <span>{fullRows.length+localRows.length} / {recordCount}</span></h2>
              <RecordSearch value={search} onChange={value=>{setSearch(value);setSelected(null);}}/>
              <button className="button" onClick={() => setView("bench")}>
                <Icon name="back" size={16}/>{activeRecord ? "返回正在记录的试验" : "返回工作台"}
              </button>
            </div>}
            {fullRows.length>0 && <section className="panel full-records" aria-label="完整参数记录历史">
              <h3>完整参数记录 <span>{fullRows.length}</span></h3>
              <div className="records-table-wrap">
                <table className="records-table">
                  <thead><tr><th>试验名称</th><th>开始时间</th><th>状态</th><th>完整数据</th></tr></thead>
                  <tbody>
                    {fullRows.map(row=><tr key={row.id}>
                      <td>{row.name}<small className="record-subject">{subjectText(row.testSubject)}</small></td>
                      <td>{new Date(row.startedAt*1000).toLocaleString("zh-CN",{hour12:false})}</td>
                      <td>
                        <span className="record-status" data-state={row.running?'running':row.state}>
                          {row.running?'记录中':row.state==='interrupted'?`中断：${row.reason}`:'已保存'}
                        </span>
                      </td>
                      <td>{!row.running && <div className="record-exports">
                        <button className="button small" onClick={()=>downloadFull(row)}>CSV</button>
                        <button className="button small" onClick={()=>downloadFull(row,'timeline.jsonl')}>JSONL</button>
                        <button className="button small" onClick={()=>downloadFull(row,'report.json')}>报告</button>
                      </div>}</td>
                    </tr>)}
                  </tbody>
                </table>
              </div>
            </section>}
            {!localRows.length && !fullRows.length && (
              <div className="empty-records">
                <Icon name={recordCount?"search":"records"} size={36} />
                <h3>{recordCount?"没有匹配的记录":"暂无试验记录"}</h3>
                <p>{recordCount?"可以按试验名称、电机或驱动板重新搜索。":"在工作台完成采集后，可在这里查看记录和导出数据。"}</p>
                {recordCount ? <button className="button" onClick={()=>setSearch("")}>清空搜索</button>
                  : <button className="button primary" onClick={() => setView("bench")}>前往工作台</button>}
              </div>
            )}
            {localRows.length>0 && (
              <div className="records-table-wrap">
                <table className="records-table">
                  <thead>
                    <tr>
                      <th>试验名称</th>
                      <th>配置 / 来源</th>
                      <th>开始时间</th>
                      <th>时长</th>
                      <th>数据点</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {localRows.map((record) => (
                      <tr
                        key={record.id}
                        className={
                          selected?.id === record.id ? "selected-row" : ""
                        }
                      >
                        <td>
                          <button
                            className="record-name"
                            onClick={() => {
                              setSelected(record);
                              requestAnimationFrame(()=>historyDetail.current?.focus());
                              setHistoryMetric("torque");
                            }}
                          >
                            {record.name}
                          </button>
                        </td>
                        <td>
                          {record.range} N·m{" "}
                          <span className="demo-tag">{record.samples[0]?.source === "hardware" ? "真实采集" : "历史演示数据"}</span>
                          {unsavedIds.current.has(record.id) && (
                            <span className="error-text"> · 未保存</span>
                          )}
                        </td>
                        <td>
                          {new Date(record.startedAt).toLocaleString("zh-CN", {
                            hour12: false,
                          })}
                        </td>
                        <td className="mono">
                          {formatDuration(record.duration)}
                        </td>
                        <td className="mono">{record.samples.length}</td>
                        <td>
                          <button
                            className="button small"
                            aria-label={`导出 ${record.name}`}
                            onClick={() => download(record)}
                          >
                            <Icon name="download" size={15} />
                            CSV
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {selected && (
              <section ref={historyDetail} tabIndex={-1} className="panel history-chart history-details">
                <div className="panel-heading">
                  <div>
                    <h2>{selected.name}</h2>
                    <small className="record-subject">{subjectText(selected.testSubject || selected.config?.testSubject)}</small>
                    <span className="panel-caption">
                      {selected.config?.fullRecordId?'压缩预览 · 导出 CSV 为完整时间序列':'完整记录'} · 相对试验起点计时 · {selected.samples[0]?.source === "hardware" ? "真实设备采集" : "历史演示数据"}
                    </span>
                  </div>
                  <button
                    className="icon-button"
                    aria-label="关闭记录详情"
                    onClick={() => setSelected(null)}
                  >
                    <Icon name="close" />
                  </button>
                </div>
                <dl className="record-summary">
                  <div>
                    <dt>试验时长</dt>
                    <dd>{formatDuration(selected.duration)}</dd>
                  </div>
                  <div>
                    <dt>当前指标有效点</dt>
                    <dd>
                      {historyValues.length} / {selected.samples.length}
                    </dd>
                  </div>
                  <div>
                    <dt>缺失点</dt>
                    <dd>{selected.samples.length - historyValues.length}</dd>
                  </div>
                  <div>
                    <dt>峰值绝对值</dt>
                    <dd>
                      {historyValues.length
                        ? historyPeak.toFixed(historyMetric === "current" || historyMetric === "shaftPowerKw" ? 3 : 2)
                        : "—"}{" "}
                      {historyUnit}
                    </dd>
                  </div>
                </dl>
                <div className="chart-subhead">
                  <div className="metric-tabs" aria-label="历史曲线指标">
                    {[
                      ["torque", "扭矩", "N·m"],
                      ["speed", "转速", "rpm"],
                      ["shaftPowerKw", "轴功率", "kW"],
                      ["current", "目标 Iq", "A"],
                    ].map(([key, name, unit]) => (
                      <button
                        key={key}
                        className={`${key} ${historyMetric===key?"active":""}`}
                        aria-pressed={historyMetric === key}
                        onClick={() => setHistoryMetric(key)}
                      >
                        <i />
                        {name}
                        <span>{unit}</span>
                      </button>
                    ))}
                  </div>
                </div>
                <Plot
                  samples={historySamples}
                  empty={!historyValues.length}
                  emptyLabel="本记录没有该指标的有效读数"
                  metric={historyMetric}
                  range={selected.range}
                  windowSeconds={Math.max(
                    1,
                    selected.samples.at(-1).t - selected.samples[0].t,
                  )}
                />
                <div className="record-config">
                  <strong>开始时的配置</strong>
                  {selected.config ? (
                    <dl>
                      <div>
                        <dt>传感器量程</dt>
                        <dd>{selected.range} N·m</dd>
                      </div>
                      <div>
                        <dt>电机目标转速</dt>
                        <dd>
                          {Number.isFinite(selected.config.motorTargetSpeedRpm)
                            ? selected.config.motorTargetSpeedRpm
                            : "—"}{" "}
                          rpm
                        </dd>
                      </div>
                      <div>
                        <dt>制动目标电流</dt>
                        <dd>
                          {Number.isFinite(selected.config.brakeTargetCurrentA)
                            ? selected.config.brakeTargetCurrentA.toFixed(2)
                            : "—"}{" "}
                          A
                        </dd>
                      </div>
                      <div>
                        <dt>电机电源</dt>
                        <dd>待接入</dd>
                      </div>
                    </dl>
                  ) : (
                    <p>此旧记录未保存配置快照。</p>
                  )}
                </div>
                <details className="record-events">
                  <summary>
                    操作事件 · {selected.events?.length || 0} 条
                  </summary>
                  {selected.events?.length ? (
                    <>
                      <div className="record-events-head">
                        <span>设定、连接和输出变化均按试验时间排列。</span>
                        <button
                          className="button small"
                          onClick={() => download(selected, true)}
                        >
                          导出事件 CSV
                        </button>
                      </div>
                      <ol className="event-list">
                        {selected.events.map((event, index) => (
                          <li key={index}>
                            <time title={event.at}>
                              {formatDuration(event.t)}
                            </time>
                            <span>{event.text}</span>
                          </li>
                        ))}
                      </ol>
                    </>
                  ) : (
                    <p>此旧记录未保存操作事件。</p>
                  )}
                </details>
              </section>
            )}
          </section>
        )}
        <footer className="page-footer">
          <span>
            <i />
            INNTORQUE ENGINEERING
          </span>
          <span>未接入设备的读数保持空值</span>
        </footer>
      </main>
      {DESKTOP && <footer className="device-strip" aria-label="设备状态">
        {CHANNELS.map(channel=>{
          const device=devices[channel.id];
          const connected=Boolean(device?.connected && device.snapshot);
          const on=channel.id==='current-motor'?state.motorEnabled:channel.id==='torque-sensor'?null:
            Boolean(device?.snapshot?.status & 128);
          const status=connected?(on?'输出中':'已连接'):'未连接';
          return <button key={channel.id} data-connected={!!connected} data-active={!!connected && !!on}
            title={channel.name+' · '+status+'，打开设备设置'} aria-label={channel.name+' · '+status} aria-haspopup="dialog"
            onClick={()=>setSettings(channel.id)}>
            <i/>{channel.name}<span>{status}</span>
          </button>;
        })}
        {view==="bench" && <button className="controls-toggle" aria-pressed={controlsVisible}
          onClick={()=>{setControlsVisible(!controlsVisible);setDesktopPane("chart");}}>
          <Icon name={controlsVisible?'back':'motor'} size={15}/>{controlsVisible?'返回曲线':'试验控制'}
        </button>}
        {view==="bench" && <button className="feedback-toggle" aria-pressed={desktopPane==='diagnostics'}
          onClick={()=>{setControlsVisible(false);setDesktopPane(desktopPane==='diagnostics'?'chart':'diagnostics');}}>
          <Icon name={desktopPane==='diagnostics'?'bench':'pulse'} size={15}/>
          {desktopPane==='diagnostics'?'返回曲线':'反馈与事件'}
        </button>}
      </footer>}
      {DESKTOP && <DesktopDevices open={!!settings} target={typeof settings==="string"?settings:""} onClose={() => setSettings(false)}
        overview={connectionControls} range={rangeControl}>
        <section className="connection-notice" id="device-current-motor" aria-label="电机驱动板连接" tabIndex={-1}>
          <div className="connection-summary">
            <p><strong>电机驱动板</strong></p>
            <p role="status">{motorConnectionAction === "connect" ? "正在连接…" : motorConnectionAction === "disconnect" ? "正在释放 CAN 接口…" : motorDevice?.connected ? "已连接" : "未连接"}</p>
            {motorConnectionError && <p role="alert">{motorConnectionError}</p>}
          </div>
          <div className="connection-actions">
            <button className="button" disabled={motorConnectionBusy || motorDevice?.connected}
              onClick={() => changeMotorConnection("connect")}>连接电机</button>
            <button className="button" disabled={motorConnectionBusy || motorDevice?.run?.running || motorDevice?.snapshot?.motor?.output_on === true}
              onClick={() => changeMotorConnection("disconnect")}>断开电机</button>
          </div>
        </section>
        {supplyControls}
      </DesktopDevices>}
      {!DESKTOP && settings && (
        <Settings
          onClose={() => setSettings(false)}
          state={state}
          devices={devices}
          bridgeReady={bridgeReady}
          stopAll={stopAll}
        />
      )}
      <div className={`toast ${toast ? "visible" : ""}`} role="status">
        <Icon name="check" size={17} />
        {toast}
      </div>
    </div>
  );
}
