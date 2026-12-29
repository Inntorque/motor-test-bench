import React,{useEffect,useRef,useState} from 'react';
import type {WorkbenchDevice} from './types.ts';
import {Icon} from './BenchPlots.tsx';
import BrakeCurrentPanel from './BrakeCurrentPanel.tsx';
import {supplyMeasurements as snapshotValues,supplyPoint,BRAKE_SUPPLY_CURRENT_LIMIT,MOTOR_SUPPLY_PRESET_CURRENT_A,brakeModeText,supplyOperatingMode} from './supplyPolicy.ts';
import {CHANNELS,SUPPLIES,numberText,loadConfig} from './deviceSettings.ts';

const DESKTOP=Boolean(globalThis.window?.inntorqueDesktop);
export type WorkbenchPort = {port: string; description: string; kind?: string; canInterface?: string | null};

interface SupplyPanelProps {
  supply: typeof SUPPLIES[number]; device: WorkbenchDevice; config: ReturnType<typeof loadConfig>;
  setConfig: (config: ReturnType<typeof loadConfig>) => void;
  point: ReturnType<typeof supplyPoint>; setPoint: (point: ReturnType<typeof supplyPoint>) => void;
  ports: WorkbenchPort[]; bridgeReady: boolean; busy: boolean; outputError?: string;
  onAuthorizePort: (id: string) => void;
  onRefreshPorts: () => void; onConnect: (id: string) => void; onDisconnect: (id: string) => void;
  onRead: (id: string) => void; onSet: (id: string) => void; onOutput: (id: string, on: boolean) => void;
  onLimits: (id: string) => void; token: React.RefObject<string>;
  onDeviceState: (device: WorkbenchDevice) => void; onEvent: (message: string) => void;
}
export const SupplyPanel = React.memo(function SupplyPanel({
  supply, device, config, setConfig, point, setPoint, ports, bridgeReady,
  busy, outputError, onRefreshPorts, onAuthorizePort, onConnect, onDisconnect, onRead, onSet, onOutput, onLimits, token, onDeviceState, onEvent,
}: SupplyPanelProps) {
  const [collapsed, setCollapsed] = useState(() => {
    try {
      const saved = localStorage.getItem(`motor-bench:${supply.id}:collapsed`);
      return saved === null ? Boolean(window.inntorqueDesktop) : saved === "true";
    }
    catch { return false; }
  });
  const values = snapshotValues(device);
  const ru = config.protocol === "ru";
  const motorSupply = supply.id === 'motor-supply';
  const settings = device?.snapshot?.settings;
  const validPoint = [point.voltage, point.current].every((value) => value.trim() !== "" && Number.isFinite(Number(value)) && Number(value) >= 0);
  const under = (value, cap) => cap == null || cap === "" || Number(value) <= Number(cap);
  const withinLimits = under(point.voltage,config.ratedVoltage) && under(point.current,config.ratedCurrent) &&
    under(point.voltage,config.maxVoltage) && under(point.current,config.maxCurrent) && (motorSupply || Number(point.current)<=BRAKE_SUPPLY_CURRENT_LIMIT);
  const registerSafe = Number(point.voltage) * 10 ** Number(config.voltageDecimals) <= 65535 &&
    Number(point.current) * 10 ** Number(config.currentDecimals) <= 65535;
  const outputOn = Boolean(device?.snapshot?.status & 0x80);
  const mayBeOn=outputOn||device?.outputUncertain||(!device?.connected&&Boolean(device?.config?.device));
  const locked = device?.connected || busy;
  const serialSelected = ports.some(port=>port.port===config.device);
  const patchConfig = (patch) => setConfig({ ...config, ...patch });
  const patchPoint = (patch) => setPoint({ ...point, ...patch });
  const voltageScale = 10 ** Number(config.voltageDecimals || 0);
  const currentScale = 10 ** Number(config.currentDecimals || 0);
  const brakeApplied = device?.connected && settings?.[1] === 24*voltageScale && settings?.[2] === Math.round(Number(point.current)*currentScale);
  const outputControls = <div className="hw-output-controls">
          {!motorSupply && <label className="hw-current-field">制动电流 A<input aria-label="制动电源目标电流 A" type="number" min="0" max={BRAKE_SUPPLY_CURRENT_LIMIT} step="any" value={point.current} disabled={!device?.connected || busy} onChange={(e) => patchPoint({ current: e.target.value })} /></label>}
          {!withinLimits && <p className="hw-inline-error">设定值超过电源额定范围或工作台最大限幅。</p>}
          {device?.snapshot?.protection && <p className="hw-readback">设备保护读回：OVP {device.snapshot.protection.voltage} V（{device.snapshot.protection.ovpEnabled ? "已启用" : "未启用"}） / OCP {device.snapshot.protection.current} A（{device.snapshot.protection.ocpEnabled ? "已启用" : "未启用"}）</p>}
          {device?.snapshot?.ruStatus && <p className="hw-readback">{device.snapshot.ruStatus.cc ? "恒流 CC" : device.snapshot.ruStatus.cv ? "恒压 CV" : "CC/CV 未激活"} · OVP {device.snapshot.ruStatus.ovp ? "触发" : "未触发"} · OCP {device.snapshot.ruStatus.ocp ? "触发" : "未触发"} · OTP {device.snapshot.ruStatus.otp ? "触发" : "未触发"}</p>}
          {outputError && <p className="hw-inline-error" role="alert">{outputError}</p>}
          <div className="hw-output-actions">
            {!motorSupply && <button className="button" disabled={!device?.connected || busy || !validPoint || !withinLimits || !registerSafe} onClick={() => onSet(supply.id)}>设置制动电流</button>}
            <button className={`button ${mayBeOn?'danger':'primary'}`} disabled={!mayBeOn&&(!device?.connected || busy || !validPoint || !withinLimits || !registerSafe || (!motorSupply && !brakeApplied))} onClick={() => onOutput(supply.id, !mayBeOn)}>{mayBeOn?`关闭${supply.title}`:`开启${supply.title}`}</button>
          </div>
          <p className="hw-safety-note">{motorSupply?`电源在面板固定设为 24 V / ${MOTOR_SUPPLY_PRESET_CURRENT_A} A；开启时只核验预设并切换输出，不重写 V/A。电机 Iq 在电机控制区设置。`:'先设置目标电流，再开启。恒流时电源随负载调节实际电压，最高 24 V；实际 CC/CV 以设备反馈为准。'}断开通信不会关闭电源输出。</p>
  </div>;

  useEffect(() => {
    try { localStorage.setItem(`motor-bench:${supply.id}:collapsed`, String(collapsed)); }
    catch { /* storage is optional */ }
  }, [collapsed, supply.id]);

  return (
    <section id={`device-${supply.id}`} tabIndex={-1} className={`hw-supply-card hw-compact-supply ${motorSupply ? 'is-motor-supply' : ''}`} aria-label={`${supply.title}控制`}>
      <div className="hw-supply-summary">
      <header className="hw-supply-head">
        <span className="hw-device-icon"><Icon name={supply.icon} size={21} /></span>
        <div className="hw-supply-title"><h2>{supply.title}</h2><p>{supply.role} · {ru ? "万瑞达 RU-36-6060" : "SSJ"} · Modbus RTU</p></div>
        <span className={`hw-status ${device?.connected ? "is-connected" : ""}`}><i />{device?.connected ? "已连接" : "未连接"}</span>
        <button
          type="button"
          className="hw-collapse-toggle"
          aria-label={`${collapsed ? "展开" : "收起"}${supply.title}控制`}
          aria-expanded={!collapsed}
          aria-controls={`${supply.id}-controls`}
          title={collapsed ? "展开控制区" : "收起控制区"}
          onClick={() => setCollapsed((current) => !current)}
        >
          {collapsed ? "展开" : "收起"}<span aria-hidden="true">{collapsed ? "⌄" : "⌃"}</span>
        </button>
      </header>
      <div className="hw-supply-readings" aria-label={`${supply.title}实时读数`}>
        <div><span>实际电压</span><strong>{values ? numberText(values.voltage, values.voltageDecimals) : "—"}<small>V</small></strong></div>
        <div><span>实际电流</span><strong>{values ? numberText(values.current, values.currentDecimals) : "—"}<small>A</small></strong></div>
        <div><span>{device?.snapshot?.powerCalculated ? "功率（V×A）" : "实际功率"}</span><strong>{values ? numberText(values.power, 0) : "—"}<small>W</small></strong></div>
        <div><span>设备输出</span><strong className={outputOn ? "hw-output-on" : ""}>{values ? values.output : "状态未知"}</strong></div>
      </div>
      </div>
      <div className="hw-supply-body" id={`${supply.id}-controls`} hidden={collapsed}>
        {device?.error && <div className="hw-inline-error" role="alert">{device.error}</div>}
        {!bridgeReady && <div className="hw-inline-error">设备服务未就绪，请检查初始化状态。</div>}
        <details className="hw-connection-config" open={!device?.connected}>
          <summary>独立通信参数</summary>
          <div className="hw-form-grid">
            {motorSupply && <label>电源型号 / 协议<span>万瑞达 RU-36-6060 / RU 系列 · Modbus RTU</span></label>}
              <label>串口<select value={serialSelected ? config.device : ""} disabled={locked} onChange={(e) => patchConfig({ device: e.target.value })}><option value="">选择串口</option>{ports.map((port) => <option key={port.port} value={port.port}>{port.description}</option>)}</select></label>
              <label>波特率<select value={config.baud} disabled={locked} onChange={(e) => patchConfig({ baud: e.target.value })}>{(ru ? [9600,1200,2400,4800,14400,19200,38400,43000,57600,76800,115200,128000] : [9600,19200,38400,115200,4800,2400,1200,57600]).map((baud) => <option key={baud} value={baud}>{baud}</option>)}</select></label>
              <label>校验<select value={config.parity} disabled={locked || ru} onChange={(e) => patchConfig({ parity: e.target.value })}><option value="N">无校验 N</option><option value="E">偶校验 E</option><option value="O">奇校验 O</option></select></label>
              <label>停止位<select value={config.stopbits} disabled={locked || ru} onChange={(e) => patchConfig({ stopbits: e.target.value })}><option value="1">1</option><option value="2">2</option></select></label>
            <label>Modbus 地址<input type="number" min="1" max={ru ? "255" : "247"} step="1" value={config.address} disabled={locked} onChange={(e) => patchConfig({ address: e.target.value })} /></label>
            <label>电压小数位{ru && "（自动读取）"}<select value={config.voltageDecimals} disabled={locked || ru} onChange={(e) => patchConfig({ voltageDecimals: e.target.value })}>{[0, 1, 2, 3, 4].map((value) => <option key={value}>{value}</option>)}</select></label>
            <label>电流小数位{ru && "（自动读取）"}<select value={config.currentDecimals} disabled={locked || ru} onChange={(e) => patchConfig({ currentDecimals: e.target.value })}>{[0, 1, 2, 3, 4].map((value) => <option key={value}>{value}</option>)}</select></label>
            <label>额定电压上限 V{ru ? "（自动读取）" : "（可选）"}<input type="number" min="0" step="any" value={config.ratedVoltage} disabled={locked || ru} onChange={(e) => patchConfig({ ratedVoltage: e.target.value })} /></label>
            <label>额定电流上限 A{ru ? "（自动读取）" : "（可选）"}<input type="number" min="0" step="any" value={config.ratedCurrent} disabled={locked || ru} onChange={(e) => patchConfig({ ratedCurrent: e.target.value })} /></label>
          </div>
          <div className="hw-connection-actions">
            {!device?.connected ? <>
              <button className="button primary" disabled={!bridgeReady || busy || !serialSelected} onClick={() => onConnect(supply.id)}>{busy ? "正在验证设备…" : "连接并验证"}</button>
              {(!DESKTOP
                ? <button className="button" disabled={!bridgeReady || busy} onClick={() => onAuthorizePort(supply.id)}>授权并绑定{supply.title}</button>
                : <button className="button" disabled={!bridgeReady || busy} onClick={onRefreshPorts}>刷新串口</button>)}
            </> : <>
              <button className="button" disabled={busy} onClick={() => onRead(supply.id)}>立即读取</button>
              <button className="button" disabled={busy || outputOn} title={outputOn ? "先关闭电源输出，再断开通讯" : "断开通讯不会改变电源输出状态"} onClick={() => onDisconnect(supply.id)}>断开通讯</button>
            </>}
            <span className="hw-confirmation">只有设备返回有效 CRC 和寄存器读数后才显示已连接。</span>
          </div>
        </details>
        <div className="hw-setpoint-section">
          <div className="hw-supply-meta">
          <div className="hw-section-title"><strong>电源输出控制</strong><span>设置值按设备读回确认</span></div>
          <p className="hw-readback">{motorSupply?`面板预设 24 V · 电源限流 ${MOTOR_SUPPLY_PRESET_CURRENT_A} A · 开启不改写预设`:'默认恒流 CC 控制 · 电压上限 24 V · 目标电流 0–2.3 A'}</p>
          {!motorSupply && <p className={supplyOperatingMode(device)==='cv'?'hw-inline-error':'hw-readback'} aria-live="polite">{brakeModeText(device)}</p>}
          {settings && device?.connected && <p className="hw-readback">当前设定读回：{(settings[1] / voltageScale).toFixed(Number(config.voltageDecimals))} V / {(settings[2] / currentScale).toFixed(Number(config.currentDecimals))} A</p>}
          </div>
          {motorSupply ? outputControls : <BrakeCurrentPanel token={token} onState={onDeviceState} onEvent={onEvent}>
            {outputControls}
          </BrakeCurrentPanel>}
        </div>
      </div>
    </section>
  );
});

export function SensorPanel({ displayRate, device, config, setConfig, ports, bridgeReady, busy, onRefreshPorts, onAuthorizePort, onConnect, onDisconnect, onRead }) {
  const snapshot = device?.connected ? device.snapshot : null;
  const sensorPorts = ports.filter((port) => !/can|slcan/i.test(`${port.port} ${port.description || ""}`));
  const serialSelected = sensorPorts.some((port) => port.port === config.device);
  const locked = Boolean(device?.connected || busy);
  const patchConfig = (patch) => setConfig({ ...config, ...patch });

  return (
    <section id="device-torque-sensor" tabIndex={-1} className="hw-supply-card hw-sensor-panel" aria-label="动态扭矩传感器连接">
      <details className="hw-sensor-details" open={!window.inntorqueDesktop && !device?.connected}>
      <summary className="hw-supply-head">
        <span className="hw-device-icon"><Icon name="sensor" size={21} /></span>
        <div className="hw-supply-title"><h2>动态扭矩传感器</h2><p>{config.protocol === "hex6" ? "HEX 6 字节" : config.protocol === "hex8" ? "HEX 8 字节" : "Modbus RTU"} · RS485 · 只读采集</p></div>
        <span className={`hw-status ${device?.connected ? "is-connected" : ""}`}><i />{device?.connected ? "已连接" : "未连接"}</span>
        <span className="hw-sensor-toggle" aria-hidden="true" />
      </summary>
      <div className="hw-sensor-details-body">
      <p className="hw-readback">通信校验：{snapshot ? "CRC 有效" : "未验证"}</p>
      {snapshot?.framesReceived != null && <p className="hw-readback">目标接收 1000 次/秒 · 实际接收 {snapshot.frameRateHz} 次/秒 · 累计 {snapshot.framesReceived} 帧 · 重同步跳过 {snapshot.resyncBytes} 字节<br />后台逐帧采集，网页与曲线同步显示 {displayRate} 次/秒（上限 30）；高速缓存保留最近 60000 帧。<a className="button small" href="/api/sensors/torque-sensor/capture.csv" download>导出高速原始数据</a></p>}
      <details className="hw-connection-config" open={!device?.connected}>
        <summary>独立 RS485 参数</summary>
        <div className="hw-form-grid">
          <label>接收协议<select value={config.protocol || "modbus"} disabled={locked} onChange={(e) => patchConfig({ protocol: e.target.value, baud: e.target.value === "modbus" ? "19200" : "115200", stopbits: e.target.value === "modbus" ? "2" : "1" })}><option value="hex6">HEX 6 字节主动接收（模式 0）</option><option value="hex8">HEX 8 字节主动接收（模式 3）</option><option value="modbus">Modbus RTU 只读查询（模式 1）</option></select></label>

          <label>USB-RS485 串口<select value={serialSelected ? config.device : ""} disabled={locked} onChange={(e) => patchConfig({ device: e.target.value })}><option value="">选择传感器串口</option>{sensorPorts.map((port) => <option key={port.port} value={port.port}>{port.description}</option>)}</select></label>
          <label>波特率<select value={config.baud} disabled={locked} onChange={(e) => patchConfig({ baud: e.target.value })}>{(config.protocol === "modbus" ? [19200, 14400, 9600, 4800, 2400, 1200] : [115200, 57600, 38400, 19200, 14400, 9600]).map((baud) => <option key={baud} value={baud}>{baud}</option>)}</select></label>
          {config.protocol === "modbus" && <label>Modbus 地址<input type="number" min="1" max="120" step="1" value={config.address} disabled={locked} onChange={(e) => patchConfig({ address: e.target.value })} /></label>}
          <label>停止位<select value={config.stopbits} disabled={locked} onChange={(e) => patchConfig({ stopbits: e.target.value })}><option value="2">2（Modbus 说明默认）</option><option value="1">1（参数表默认）</option></select></label>
          {config.protocol !== "modbus" && <><label>扭矩小数位（与设备一致）<input type="number" min="0" max="4" value={config.torqueDecimals} disabled={locked} onChange={(e) => patchConfig({ torqueDecimals: e.target.value })} /></label><label>转速小数位（与设备一致）<input type="number" min="0" max="3" value={config.speedDecimals} disabled={locked} onChange={(e) => patchConfig({ speedDecimals: e.target.value })} /></label></>}
        </div>
        <p className="hw-readback">串口格式为 8N（8 数据位、无校验）；手册奇偶校验记法有歧义，当前不自动猜测。</p>
        <div className="hw-connection-actions">
          {!device?.connected ? <>
            <button className="button primary" disabled={!bridgeReady || busy || !serialSelected} onClick={onConnect}>{busy ? "正在只读验证…" : "连接并验证"}</button>
            {!DESKTOP
              ? <button className="button" disabled={!bridgeReady || busy} onClick={() => onAuthorizePort('torque-sensor')}>授权并绑定扭矩传感器</button>
              : <button className="button" disabled={!bridgeReady || busy} onClick={onRefreshPorts}>刷新串口</button>}
          </> : <>
            <button className="button" disabled={busy} onClick={onRead}>立即读取</button>
            <button className="button" disabled={busy} onClick={onDisconnect}>断开通讯</button>
          </>}
          <span className="hw-confirmation">{config.protocol === "modbus" ? "只读查询模式、停止位、小数位和测量值。" : "只接收主动上传；需设备面板设好模式与波特率，连续 CRC 帧验证后连接。"}不会清零或改写传感器参数。</span>
        </div>
      </details>
      </div>
      </details>
      {device?.error && <div className="hw-inline-error" role="alert">{device.error}</div>}
      {!bridgeReady && <div className="hw-inline-error">设备服务未就绪，请检查初始化状态。</div>}
    </section>
  );
}

export function Settings({ onClose, state, devices, bridgeReady, stopAll }) {
  const dialog = useRef(null);
  useEffect(() => {
    dialog.current.showModal();
  }, []);
  return (
    <dialog ref={dialog} className="settings-dialog" onCancel={onClose}
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}
      aria-labelledby="settings-title">
      <div className="dialog-head">
        <div><div className="eyebrow">DEVICE SETUP</div><h2 id="settings-title">设备与连接</h2></div>
        <button className="icon-button" aria-label="关闭设备设置" onClick={onClose}><Icon name="close" /></button>
      </div>
      <div className="dialog-body">
        <div className="notice">
          <Icon name="info" />
          <div><strong>{bridgeReady ? "设备服务已就绪" : "设备服务未就绪"}</strong>
            <p>电机、电源和传感器连接状态只由设备真实协议回复确认。未接入的接口保持未连接，读数留空，不生成模拟数据。</p>
          </div>
        </div>
        {CHANNELS.map((channel) => {
          const connected = Boolean(state[channel.key]);
          const deviceId = channel.key === "motorSupplyConnected" ? "motor-supply" : channel.key === "supplyConnected" ? "brake-supply" : channel.key === "sensorConnected" ? "torque-sensor" : "current-motor";
          const snapshot = deviceId ? devices[deviceId]?.snapshot : null;
          return <section className="device-setup" key={channel.key}>
            <div className="setup-title">
              <span className="device-icon"><Icon name={channel.icon} /></span>
              <div><h3>{channel.name}</h3><p>{channel.detail}</p></div>
              <span className={`connection-status ${connected ? "" : "disconnected"}`}><i />{connected ? "已连接" : "未连接"}</span>
            </div>
            <dl>
              {deviceId === "torque-sensor" ? <>
                <div><dt>连接方式</dt><dd>独立 USB-RS485 · {snapshot?.config?.protocol === "hex6" ? "HEX 6 字节主动接收" : snapshot?.config?.protocol === "hex8" ? "HEX 8 字节主动接收" : "Modbus RTU"}</dd></div>
                <div><dt>实际扭矩 / 转速</dt><dd>{connected && snapshot ? `${numberText(snapshot.torque, snapshot.torqueDecimals)} N·m / ${numberText(snapshot.speed, snapshot.speedDecimals)} rpm` : "—"}</dd></div>
                <div><dt>读数验证</dt><dd>{connected ? snapshot?.framesReceived != null ? "连续 HEX 帧 CRC 已验证" : "CRC、通信模式、停止位和缩放已验证" : "未完成握手"}</dd></div>
                <div><dt>写入操作</dt><dd>只读；未执行清零或参数修改</dd></div>
              </> : deviceId === "current-motor" ? <>
                <div><dt>接口</dt><dd>CAN · FOC v4</dd></div>
                <div><dt>固件版本</dt><dd>{snapshot?.version || "—"}</dd></div>
                <div><dt>Iq 指令上限</dt><dd>{snapshot?.limits?.currentA ?? "—"} A</dd></div>
                <div><dt>设备输出</dt><dd>{connected ? snapshot?.motor?.output_on ? "输出开启" : "输出关闭" : "状态未知"}</dd></div>
              </> : <>
                <div><dt>连接方式</dt><dd>Modbus RTU 串口</dd></div>
                <div><dt>设备输出</dt><dd>{connected && Number.isFinite(snapshot?.status) ? (snapshot.status & 0x80 ? "输出开启" : "输出关闭") : "状态未知"}</dd></div>
                <div><dt>实际电压 / 电流</dt><dd>{connected && snapshot?.measured ? `${numberText(snapshotValues(devices[deviceId])?.voltage, snapshotValues(devices[deviceId])?.voltageDecimals)} V / ${numberText(snapshotValues(devices[deviceId])?.current, snapshotValues(devices[deviceId])?.currentDecimals)} A` : "—"}</dd></div>
                <div><dt>寄存器应答</dt><dd>{connected ? "有效 CRC 与读回已验证" : "未完成握手"}</dd></div>
              </>}
            </dl>
          </section>;
        })}
        <div className="demo-note"><strong>测功链路</strong><p>电机 → 减速箱 → 动态扭矩传感器 → 磁粉制动器。扭矩、转速和计算轴功率来自传感器有效读数；电机支持速度、电流、MIT 和循环 MIT。连接后需手动启动。</p></div>
        <div className="demo-note"><strong>双电源</strong><p>电机电源与制动电源分别配置独立通信通道。断开通信不会改变设备输出状态，输出开关须以设备状态读回为准。</p></div>
      </div>
      <div className="dialog-foot">
        <button className="button stop-all" onClick={stopAll} disabled={!bridgeReady}>关闭制动电源输出</button>
        <button className="button primary" onClick={onClose}>完成</button>
      </div>
    </dialog>
  );
}
