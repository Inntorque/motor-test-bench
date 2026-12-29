import {BRAKE_SUPPLY_CURRENT_LIMIT,MOTOR_SUPPLY_CURRENT_LIMIT} from './supplyPolicy.ts';

export const CHANNELS = [
  {
    key: "motorConnected", id: "current-motor",
    name: "电机驱动板",
    icon: "motor",
    detail: "FOC v4 · 速度 / 电流 / MIT / 循环 MIT",
  },
  {
    key: "sensorConnected", id: "torque-sensor",
    name: "动态扭矩传感器",
    icon: "sensor",
    detail: "独立 RS485 · 只读测量",
  },
  {
    key: "supplyConnected", id: "brake-supply",
    name: "制动电源",
    icon: "power",
    detail: "Modbus RTU · 制动负载",
  },
  {
    key: "motorSupplyConnected", id: "motor-supply",
    name: "电机电源",
    icon: "power",
    detail: "万瑞达 RU · Modbus RTU",
  },
];

export const SUPPLIES = [
  { id: "motor-supply", title: "电机电源", role: "驱动侧供电", icon: "motor", stateKey: "motorSupplyConnected" },
  { id: "brake-supply", title: "制动电源", role: "制动线圈加载", icon: "power", stateKey: "supplyConnected" },
];
const DEFAULT_CONFIG = {
  transport: "serial", device: "", baud: "9600",
  address: "1", parity: "N", stopbits: "1", voltageDecimals: "2",
  currentDecimals: "2", ratedVoltage: "", ratedCurrent: "",
  maxVoltage: "", maxCurrent: "",
};
export const DEFAULT_SENSOR_CONFIG = { device: "", protocol: "modbus", baud: "19200", address: "1", stopbits: "2", torqueDecimals: "2", speedDecimals: "1" };

export function loadConfig(id:string) {
  const motor=id === "motor-supply";
  const defaults={ ...DEFAULT_CONFIG, protocol:motor?"ru":"ssj", currentDecimals:motor?"2":"3",
    maxVoltage:"24", maxCurrent:motor?String(MOTOR_SUPPLY_CURRENT_LIMIT):String(BRAKE_SUPPLY_CURRENT_LIMIT) };
  try {
    const saved=JSON.parse(localStorage.getItem(`motor-bench:${id}:config`) || "{}");
    const next={ ...defaults, ...saved };
    next.transport="serial";
    delete next.host;delete next.tcpPort;
    if(motor && saved.protocol!=="ru") {
      Object.assign(next,{protocol:"ru",baud:"9600",parity:"N",stopbits:"1",address:"1",
        voltageDecimals:"2",currentDecimals:"2",measuredCurrentDecimals:"2",
        ratedVoltage:"",ratedCurrent:"",ratingsVerified:false});
    }
    // SSJ keeps its independently confirmed current scaling.
    if(id === "brake-supply") { next.protocol="ssj"; next.currentDecimals="3"; }
    next.maxVoltage="24";
    next.maxCurrent=id === "motor-supply"?String(MOTOR_SUPPLY_CURRENT_LIMIT):String(BRAKE_SUPPLY_CURRENT_LIMIT);
    return next;
  } catch {
    return defaults;
  }
}

export function loadSensorConfig() {
  try {
    return { ...DEFAULT_SENSOR_CONFIG, ...JSON.parse(localStorage.getItem("motor-bench:torque-sensor:config") || "{}") };
  } catch {
    return { ...DEFAULT_SENSOR_CONFIG };
  }
}

export function numberText(value:number, decimals = 2) {
  return Number.isFinite(value) ? value.toFixed(decimals) : "—";
}
