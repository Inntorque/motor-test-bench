import {useState} from 'react';
import {subjectText} from '../testSubjects.ts';
import {referencesCsv,saveFile,referenceAnalysis,saveAnalysis} from './data.ts';

const show=(value: number,digits=3)=>Number.isFinite(value)?value.toFixed(digits):'—';
const STATES={starting:'正在启动',running:'运行中',settling:'等待稳定',stopping:'正在停止',completed:'已完成',stopped:'已停止',interrupted:'已中断',failed:'失败'};
const PHASES={heating:'升温采集',cooling:'降温采集'};

export function reportStatus(report: {state?: string; phase?: string; running?: boolean}) {
  const status=STATES[report.state]||report.state||'状态未知';
  return report.running?PHASES[report.phase]||report.phase||status:status;
}

function Metrics({values,digits=3}: {values: [string, number, string][]; digits?: number}) {
  return <dl className="sx-metrics">{values.map(([label,value,unit])=><div key={label}>
    <dt>{label}</dt><dd>{show(value,digits)}{Number.isFinite(value)&&<span>{unit}</span>}</dd>
  </div>)}</dl>;
}

type Series={label?: string; values: number[][]; color?: string};
const BLUE='#205eaa', ORANGE='#bd5a19';
const TICKS=[0,.25,.5,.75,1];

function Curve({title,xLabel,yLabel,series,yDigits=2}: {title: string; xLabel: string; yLabel: string; series: Series[]; yDigits?: number}) {
  const valid=series.map(line=>({...line,values:line.values.filter(([x,y])=>Number.isFinite(x)&&Number.isFinite(y))}));
  const points=valid.flatMap(line=>line.values);
  if(!points.length)return <section className="sx-chart"><h3>{title}</h3><p className="sx-muted">暂无有效数据</p></section>;
  const xs=points.map(([x])=>x),ys=points.map(([,y])=>y);
  const minX=Math.min(...xs),spanX=Math.max(...xs)-minX;
  const minY=Math.min(...ys),spanY=Math.max(...ys)-minY;
  const x0=spanX?minX:minX-.5, xRange=spanX||1;
  const yPad=spanY*.08||.5*10**(2-yDigits), y0=minY-yPad, yRange=spanY+2*yPad;
  const left=66,right=614,top=28,bottom=190;
  const plotX=(value: number)=>left+(value-x0)/xRange*(right-left);
  const plotY=(value: number)=>bottom-(value-y0)/yRange*(bottom-top);
  return <section className="sx-chart">
    <div className="sx-chart-heading">
      <h3>{title}</h3>
      {series.length>1&&<div className="sx-legend">{series.map(line=><span key={line.label}><i style={{background:line.color}}/>{line.label}</span>)}</div>}
    </div>
    <svg viewBox="0 0 640 235" role="img" aria-label={`${title} · ${xLabel} / ${yLabel}`}>
      {TICKS.map(t=>{
        const y=top+t*(bottom-top),x=left+t*(right-left);
        return <g key={t}>
          <path className="sx-gridline" d={`M${left} ${y}H${right} M${x} ${top}V${bottom}`}/>
          <text x={left-8} y={y+4} textAnchor="end">{show(y0+(1-t)*yRange,yDigits)}</text>
          <text x={x} y={bottom+18} textAnchor="middle">{show(x0+t*xRange,1)}</text>
        </g>;
      })}
      {valid.map(({label,values,color=BLUE})=><g key={label||title}>
        <polyline points={values.map(([x,y])=>`${plotX(x)},${plotY(y)}`).join(' ')} fill="none" stroke={color} strokeWidth="2" strokeLinejoin="round"/>
        {values.length<=150&&values.map(([x,y],index)=><circle key={index} cx={plotX(x)} cy={plotY(y)} r="3" fill={color}>
          <title>{`${show(x,3)} / ${show(y,Math.max(3,yDigits))}`}</title>
        </circle>)}
      </g>)}
      <text x={left} y="15">{yLabel}</text><text x="340" y="228" textAnchor="middle">{xLabel}</text>
    </svg>
  </section>;
}

function Performance({report}) {
  const metrics=report.performance||{}, densities=metrics.densities||{};
  const preview: {valid: boolean; steady: boolean; n: number; torque: number; iq: number}[]=report.preview||[];
  const points=preview.filter(row=>row.valid);
  return <>
    <Metrics values={[
      ['最高稳定转速',metrics.highestObservedRpm,'rpm'], ['转速采样峰值',Math.abs(metrics.rawSpeedPeak?.speedRpm),'rpm'],
      ['转矩采样峰值',Math.abs(metrics.rawTorquePeak?.torqueNm),'N·m'], ['窗口最大转矩',Math.abs(metrics.windowTorquePeak?.torque),'N·m'],
      ['同工况最大机械功率',Math.abs(metrics.maxObservedPowerPoint?.powerW),'W'],
      [report.config?.axis==='motor'?'电机轴实测 Kt':'输出端等效 Kt',metrics.outputEquivalentKt?.slope,'N·m/A'],
    ]}/>
    <div className="sx-charts">
      <Curve title="T–N 实测窗口" xLabel="实测转速 / rpm" yLabel="转矩 / N·m" series={[
        {label:'稳定窗口',color:BLUE,values:points.filter(row=>row.steady).map(row=>[row.n,row.torque])},
        {label:'过渡窗口',color:ORANGE,values:points.filter(row=>!row.steady).map(row=>[row.n,row.torque])},
      ]}/>
      <Curve title="转矩与实际 Iq" xLabel="实际 Iq / A（相峰值等效）" yLabel="转矩 / N·m" series={[{values:points.map(row=>[row.iq,row.torque])}]}/>
    </div>
    <p className="sx-muted">有效窗口 {metrics.validWindows??'—'}，其中稳定窗口 {metrics.steadyWindows??'—'}。峰值按幅值显示，采样峰值受传感器带宽影响。</p>
    <details className="sx-advanced">
      <summary>额定值、短时密度与拟合详情</summary>
      <Metrics values={[
        ['铭牌额定转速',metrics.ratedSpeedRpm,'rpm'], ['短时转矩密度',densities.peakTorquePerKg,'N·m/kg'],
        ['短时功率密度',densities.shortTimePowerWPerKg,'W/kg'], ['体积转矩密度',densities.peakTorquePerL,'N·m/L'],
        ['体积功率密度',densities.shortTimePowerWPerL,'W/L'],
      ]}/>
      <p className="sx-muted">{metrics.outputEquivalentKt?`Kt 截距 ${show(metrics.outputEquivalentKt.intercept)} N·m，R² ${show(metrics.outputEquivalentKt.rSquared)}。`:
        'Kt 拟合需要足够的低速、Id 合适且独立的稳定电流级。'}密度按当次配置中的被测总成质量或体积计算。连续额定能力需经稳态试验确认。</p>
    </details>
  </>;
}

function Position({report,complete,busy,onOpen,onUpdate,onError}) {
  const position=report.positionMetrics||{};
  const visits: {visitId: number; nominalDeg: number}[]=report.positionVisits||[];
  const count=report.positionVisitCount??visits.length;
  const initial=report.referenceInstrument;
  const [instrument,setInstrument]=useState({name:initial?.name||'',zeroDeg:String(initial?.zeroDeg??0),aligned:!!initial?.aligned});
  const [importing,setImporting]=useState(false);

  async function importReferences(file: File) {
    if(!file)return;
    setImporting(true);onError('');
    try {
      const rows=referencesCsv(await file.text());
      if(!rows.length)throw Error('CSV 没有参考数据');
      if(!instrument.name.trim()||!instrument.aligned||!instrument.zeroDeg.trim()||!Number.isFinite(Number(instrument.zeroDeg))) {
        throw Error('请填写仪器和参考零位，并确认坐标已对齐');
      }
      const analysis=referenceAnalysis(report,rows,{name:instrument.name.trim(),zeroDeg:Number(instrument.zeroDeg),aligned:true});
      onUpdate({...report,...analysis});
      try {saveAnalysis(report,analysis);}catch{onError('分析已生成，但浏览器保存失败，请导出专项报告 JSON。');}
    }catch(failure){onError(failure.message);}finally{setImporting(false);}
  }

  return <>
    <p className="sx-muted">已记录 {count} 次到位 · 已导入 {position.referenceCount||0} 次外部角度</p>
    <Metrics digits={6} values={[
      ['反馈最大均值误差',position.feedbackMaxAbsMeanErrorDeg,'°'], ['反馈最差重复极差',position.feedbackWorstRepeatRangeDeg,'°'],
      ['外部参考最大均值误差',position.externalMaxAbsMeanErrorDeg,'°'], ['外部参考最差重复极差',position.externalWorstRepeatRangeDeg,'°'],
      ['外部参考换向差',position.externalReversalDifferenceDeg,'°'],
    ]}/>
    <div className="sx-charts">{[['feedback','驱动反馈定位偏差'],['external','外部参考定位偏差']].map(([key,title])=>{
      const rows: {direction: string; targetDeg: number; mean?: number}[]=position[key]||[];
      return <Curve key={key} title={title} xLabel="目标角度 / °" yLabel="偏差 / °" yDigits={6}
        series={['forward','reverse'].map((direction,index)=>({label:index?'反向':'正向',color:index?ORANGE:BLUE,
          values:rows.filter(row=>row.direction===direction).map(row=>[row.targetDeg,row.mean])}))}/>;
    })}</div>
    {!position.externalCoverageComplete&&<p className="sx-note">完整的输出端精度评估需要为每次到位提供外部参考角度。</p>}
    {!report.running&&(complete?<fieldset className="sx-reference" disabled={busy||importing}>
      <legend>外部参考角度</legend>
      <p className="sx-muted">按模板的访问编号填写实测角度。导入时以参考零位加目标角度计算期望位置。</p>
      <div className="sx-fields">
        <label>参考仪器<input value={instrument.name} onChange={event=>setInstrument({...instrument,name:event.target.value})}/></label>
        <label>外部参考零位 / °<input type="number" step="any" value={instrument.zeroDeg} onChange={event=>setInstrument({...instrument,zeroDeg:event.target.value})}/></label>
        <label>导入参考角度 CSV<input type="file" accept=".csv,text/csv" disabled={!visits.length}
          onChange={event=>{void importReferences(event.target.files?.[0]);event.target.value='';}}/></label>
      </div>
      <div className="sx-actions">
        <label className="sx-check"><input type="checkbox" checked={instrument.aligned}
          onChange={event=>setInstrument({...instrument,aligned:event.target.checked})}/>参考坐标和零位已对齐，单位为 °</label>
        <button type="button" className="button" disabled={!visits.length} onClick={()=>saveFile(`position-${report.id}-reference.csv`,
          '\uFEFFvisit_id,target_deg,reference_deg\r\n'+visits.map(visit=>`${visit.visitId},${visit.nominalDeg},`).join('\r\n'))}>下载完整角度模板</button>
      </div>
    </fieldset>:<div className="sx-recent"><span>完整报告可下载角度模板并导入外部测量。</span>
      <button type="button" className="button" disabled={busy} onClick={onOpen}>打开完整报告</button>
    </div>)}
  </>;
}

function Thermal({report}) {
  const temperature=report.thermal||{};
  const points: {t: number; temperatureC: number}[]=report.thermalPreview||[];
  const ambient=report.config?.ambientC, operating=report.verifiedOperatingPoint;
  return <>
    <Metrics digits={2} values={[
      ['初温',temperature.initialC,'°C'], ['当前 / 末温',temperature.lastC,'°C'], ['最高温',temperature.maxC,'°C'],
      ['相对环境温升',temperature.riseK,'K'], ['相对初温变化',temperature.changeFromInitialK,'K'], ['观察窗口斜率',temperature.slopeCPerMin,'°C/min'],
    ]}/>
    <p className="sx-muted">电机 NTC · 有效温度样本 {temperature.count||0} · {temperature.stable?'满足热稳定观察条件':'尚未满足热稳定观察条件'}</p>
    {report.heatingResult&&<p className="sx-muted">升温段 · {report.heatingResult.stable?'满足热稳定观察条件':'未完成热稳定验证'}</p>}
    {operating&&<p className="sx-note">热稳定工况 · {show(operating.n)} rpm / {show(operating.torque)} N·m / {show(operating.powerW)} W。
      工况转矩密度 {show(operating.torquePerKg)} N·m/kg，功率密度 {show(operating.powerWPerKg)} W/kg。适用范围为当次负载和散热条件。</p>}
    <div className="sx-charts">
      <Curve title="温度–时间（含降温段）" xLabel="时间 / s" yLabel="温度 / °C" series={[{values:points.map(row=>[row.t,row.temperatureC])}]}/>
      {Number.isFinite(ambient)&&<Curve title="相对环境温升" xLabel="时间 / s" yLabel="温升 / K" series={[{values:points.map(row=>[row.t,row.temperatureC-ambient])}]}/>}
    </div>
  </>;
}

export function SpecializedReport({report,complete,busy,onOpen,onBack,onUpdate,onError}) {
  const file=`/api/v1/${report.origin}/files/${report.id}`;
  const recording=`/api/v1/recordings/files/${report.recordingId}`;
  return <section className="sx-card sx-report" aria-label="专项结果">
    <div className="sx-card-heading">
      <div><h2>{report.name||'专项结果'}</h2><p className="sx-muted">{subjectText(report.testSubject)}</p></div>
      <div className="sx-actions">
        <span className="sx-type" data-running={!!report.running}>{reportStatus(report)}</span>
        {onBack&&<button type="button" className="button" onClick={onBack}>返回历史记录</button>}
      </div>
    </div>
    <p className="sx-report-status">{Number.isFinite(report.elapsedS)&&<time>{show(report.elapsedS,1)} s</time>}{report.reason&&<span>{report.reason}</span>}</p>
    {report.specializedSchema===2?<>
      {report.category==='performance'&&<Performance report={report}/>}
      {report.category==='position'&&<Position {...{report,complete,busy,onOpen,onUpdate,onError}}/>}
      {report.category==='thermal'&&<Thermal report={report}/>}
      {!!report.qualityIssues?.length&&<p className="sx-error">数据质量 · {report.qualityIssues.join('、')}</p>}
    </>:<p className="sx-note">旧版记录可导出原始数据与原报告。</p>}
    {(report.recordingId||!report.running)&&<details className="sx-advanced sx-download">
      <summary>导出数据</summary>
      <div className="sx-actions">
        {report.recordingId&&<>
          <a className="button" href={`${recording}/timeline.csv`} download>完整参数 CSV</a>
          <a className="button" href={`${recording}/timeline.jsonl`} download>完整参数 JSONL</a>
        </>}
        {!report.running&&<>
          <a className="button" href={`${file}/data.csv`} download>原始 CSV</a>
          <button type="button" className="button" disabled={busy&&!complete} onClick={()=>{
            if(!complete){onOpen();return;}
            saveFile(`specialized-${report.id}-report.json`,JSON.stringify(report,null,2),'application/json');
          }}>{complete?'报告 JSON':'查看完整报告'}</button>
          {report.referenceData&&Object.keys(report.referenceData).length>0&&<button type="button" className="button" onClick={()=>saveFile(`specialized-${report.id}-reference.csv`,
            '\uFEFFvisit_id,reference_deg\r\n'+Object.entries(report.referenceData).map(([id,angle])=>`${id},${angle}`).join('\r\n'))}>外部参考 CSV</button>}
          {report.specializedSchema===2&&<a className="button" href={`${file}/timeline.jsonl`} download>专项来源 JSONL</a>}
        </>}
      </div>
    </details>}
  </section>;
}
