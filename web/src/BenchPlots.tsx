import React, {useEffect,useMemo,useRef,useState} from 'react';
import PlotCursor from './PlotCursor.tsx';
import {plotColumns} from './livePerformance.ts';
import {useChartVisibility} from './useChartVisibility.ts';
import {characteristicAxisMax,formatDuration} from './model.ts';
const DESKTOP = Boolean(globalThis.window?.inntorqueDesktop);
export const ELECTRICAL_METRICS = {
  busVoltage: {label:'母线电压',unit:'V',color:'#2563bd'},
  busCurrent: {label:'板端母线电流',unit:'A',color:'#158078',signed:true},
  phaseIU: {label:'U 相电流',unit:'A',color:'#bd6028',signed:true},
  phaseIV: {label:'V 相电流',unit:'A',color:'#318978',signed:true},
  phaseIW: {label:'W 相电流',unit:'A',color:'#3479df',signed:true},
  phaseVU: {label:'U 相电压',unit:'V',color:'#bd6028',signed:true},
  phaseVV: {label:'V 相电压',unit:'V',color:'#318978',signed:true},
  phaseVW: {label:'W 相电压',unit:'V',color:'#3479df',signed:true},
};
export function Icon({ name, size = 20, ...props }) {
  const paths = {
    bench: (
      <>
        <rect x="3" y="3" width="7" height="7" rx="1.5" />
        <rect x="14" y="3" width="7" height="7" rx="1.5" />
        <rect x="3" y="14" width="7" height="7" rx="1.5" />
        <rect x="14" y="14" width="7" height="7" rx="1.5" />
      </>
    ),
    records: (
      <>
        <path d="M7 3h8l4 4v14H5V3h2Z" />
        <path d="M14 3v5h5M8 12h8M8 16h6" />
      </>
    ),
    settings: (
      <>
        <path d="M4 7h16M4 17h16" />
        <circle cx="9" cy="7" r="3" />
        <circle cx="15" cy="17" r="3" />
      </>
    ),
    motor: (
      <>
        <rect x="5" y="6" width="14" height="12" rx="3" />
        <path d="M1 10h4m14 2h4M8 3v3m8-3v3M8 18v3m8-3v3M9 10v4m3-4v4m3-4v4" />
      </>
    ),
    sensor: (
      <>
        <path d="M2 12h5m10 0h5" />
        <circle cx="12" cy="12" r="5" />
        <path d="m9 15 6-6" />
      </>
    ),
    power: (
      <>
        <path d="M12 2v9M6.5 5.5a9 9 0 1 0 11 0" />
      </>
    ),
    flask: (
      <>
        <path d="M9 3h6m-5 0v6L4 19a1.4 1.4 0 0 0 1 2h14a1.4 1.4 0 0 0 1-2L14 9V3M7 15h10" />
      </>
    ),
    play: <path d="m8 4 12 8-12 8Z" />,
    pause: (
      <>
        <path d="M8 4v16M16 4v16" />
      </>
    ),
    stop: <rect x="5" y="5" width="14" height="14" rx="2" />,
    download: (
      <>
        <path d="M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5" />
      </>
    ),
    chevron: <path d="m8 10 4 4 4-4" />,
    close: <path d="m6 6 12 12M6 18 18 6" />,
    check: <path d="m5 12 4 4L19 6" />,
    clock: (
      <>
        <circle cx="12" cy="12" r="9" />
        <path d="M12 7v5l3 2" />
      </>
    ),
    info: (
      <>
        <circle cx="12" cy="12" r="9" />
        <path d="M12 11v6M12 7v.5" />
      </>
    ),
    folder: <path d="M3 7V5a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Zm1 3h16"/>,
    search: <><circle cx="10" cy="10" r="6.5"/><path d="m15 15 6 6"/></>,
    thermometer: <path d="M9 14V5a3 3 0 1 1 6 0v9a5 5 0 1 1-6 0Zm3 3V9"/>,
    speed: <><path d="M4 18a10 10 0 1 1 16 0M12 14l5-6"/><circle cx="12" cy="14" r="1.4"/></>,
    bolt: <path d="M13 2 4 14h7l-1 8 10-13h-8l1-7Z"/>,
    back: <path d="M20 12H4m6-6-6 6 6 6"/>,
    pulse: <path d="M2 12h5l3-8 4 16 3-8h5" />,
    plus: <path d="M12 5v14M5 12h14" />,
    minus: <path d="M5 12h14" />,
  };
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      {paths[name] || paths.info}
    </svg>
  );
}

function PlotDrawing({
  samples,
  metric,
  range,
  paused,
  empty,
  onConnect,
  emptyLabel,
  waitingFor,
  metricLabel,
  windowSeconds,
  chartRef,
}) {
  const svgRef = useRef(null);
  const [plotSize, setPlotSize] = useState({ width: 900, height: 220 });
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      setPlotSize({
        width: Math.max(280, entry.contentRect.width),
        height: Math.max(100, entry.contentRect.height),
      });
    });
    observer.observe(svgRef.current);
    return () => observer.disconnect();
  }, []);
  const meta = {
    torque: {
      label: "减速箱输出扭矩",
      unit: "N·m",
      color: "#3479df",
      max: range,
    },
    speed: {
      label: "输出转速", unit: "rpm", color: "#318978",
      max: 10,
    },
    shaftPowerKw: {
      label: "计算轴功率幅值", unit: "kW", color: "#ab7651",
      max: 10,
    },
    current: {
      label: "电机输出目标电流", unit: "A", color: "#d28131",
      max: 10,
    },
  }[metric] ?? {...ELECTRICAL_METRICS[metric],max:1};

  const { width, height } = plotSize;
  const tickCount = width < 500 ? 3 : 6;
  const left = 56,
    right = 24,
    top = 20,
    bottom = 36;
  const end = Math.max(windowSeconds, samples.at(-1)?.t || 0),
    start = end - windowSeconds;
  const { peak, plotted } = useMemo(() => {
    if (ELECTRICAL_METRICS[metric]) {
      const plotted = samples.filter(sample=>sample.t>=start);
      const peak = plotted.reduce((max,sample)=>Number.isFinite(sample[metric])?Math.max(max,Math.abs(sample[metric])):max,0);
      return {peak,plotted};
    }
    return plotColumns(samples,metric,start,windowSeconds,width-left-right);
  }, [samples, metric, start, windowSeconds, width]);
  meta.max = characteristicAxisMax(peak);
  const cursorPoints = useMemo(()=>ELECTRICAL_METRICS[metric]
    ? plotted.filter(sample=>Number.isFinite(sample[metric])) : plotted, [plotted,metric]);
  const signed = metric==="torque" || ELECTRICAL_METRICS[metric]?.signed ||
    (metric==="current" || metric==="speed") && plotted.some(sample=>sample[metric]<0);
  const minimum = signed ? -meta.max : 0;
  const tickPrecision = Math.max(0, Math.min(6, 2-Math.floor(Math.log10(meta.max))));
  let path = "",
    drawing = false;
  for (const sample of plotted) {
    const value = sample[metric];
    if (!Number.isFinite(value)) {
      drawing = false;
      continue;
    }
    const x =
      left + ((sample.t - start) / windowSeconds) * (width - left - right);
    const y =
      top +
      (1 - Math.min(1, Math.max(0, (value - minimum) / (meta.max - minimum)))) *
        (height - top - bottom);
    path += `${drawing ? "L" : "M"}${x.toFixed(2)},${y.toFixed(2)} `;
    drawing = true;
  }
  return (
    <div className="plot-wrap" ref={chartRef}>
      <svg
        ref={svgRef}
        className="plot"
        viewBox={`0 0 ${width} ${height}`}
        role={cursorPoints.length?"group":"img"}
        aria-label={`${metricLabel || meta.label}实时采集曲线，单位${meta.unit}${paused ? "，视图已暂停" : ""}`}
      >
        {[0, 0.25, 0.5, 0.75, 1].map((v) => {
          const y = top + v * (height - top - bottom);
          return (
            <g key={v}>
              <line
                x1={left}
                y1={y}
                x2={width - right}
                y2={y}
                stroke="#e7ecf2"
                strokeDasharray="4 5"
              />
              <text x={left - 14} y={y + 4} textAnchor="end">
                {Number((meta.max - v * (meta.max - minimum)).toFixed(tickPrecision))}
              </text>
            </g>
          );
        })}
        {Array.from({ length: tickCount + 1 }, (_, v) => v).map((v) => {
          const x = left + (v / tickCount) * (width - left - right);
          return (
            <g key={v}>
              <line
                x1={x}
                y1={top}
                x2={x}
                y2={height - bottom}
                stroke="#f1f3f6"
              />
              <text x={x} y={height - 11} textAnchor="middle">
                {windowSeconds < 10
                  ? `${(start + (v / tickCount) * windowSeconds).toFixed(1)} s`
                  : formatDuration(start + (v / tickCount) * windowSeconds)}
              </text>
            </g>
          );
        })}
        <path
          d={path}
          fill="none"
          stroke={meta.color}
          strokeWidth="2.5"
          strokeLinejoin="round"
        />
        {!empty && <PlotCursor key={metric} points={cursorPoints} metric={metric} label={metricLabel || meta.label}
          unit={meta.unit} color={meta.color} minimum={minimum} maximum={meta.max}
          left={left} top={top} width={width-left-right} height={height-top-bottom} start={start} duration={windowSeconds}/>}
      </svg>
      {empty && (
        <div className="plot-empty">
          <div className="empty-signal"><Icon name="pulse" size={26}/></div>
          <span>{emptyLabel||"等待读数"}</span>
          {waitingFor && !emptyLabel && <p>连接{waitingFor}后自动显示曲线</p>}
          {onConnect&&<button
            className="button primary"
            onClick={onConnect}
          >
            <Icon name="settings" size={16} />
            {DESKTOP ? "设备设置" : "前往电源控制"}
          </button>}
        </div>
      )}
    </div>
  );
}

const MemoPlotDrawing=React.memo(PlotDrawing);
function PlotView(props) {
  const [chartRef,visible]=useChartVisibility();
  const drawn=useRef(props);
  if(visible)drawn.current=props;
  return <MemoPlotDrawing {...drawn.current} chartRef={chartRef}/>;
}
export const Plot = React.memo(PlotView);
