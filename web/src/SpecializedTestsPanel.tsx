import {SpecializedReport, reportStatus} from './specialized/Results.tsx';
import {CHARACTERISTIC_INTERVAL_SECONDS} from '../../browser/characteristic-points.ts';
import type {Specialized} from '../../browser/specialized.ts';
import type {CoupledCurrent} from '../../browser/control.ts';
import {useEffect,useRef,useState} from 'react';
import {apiFetch} from './apiClient.ts';
import RecordSearch, {recordFilter} from './RecordSearch.tsx';
import {subjectText,setupText} from './testSubjects.ts';
import {loadAnalysis} from './specialized/data.ts';
import './specialized/specialized.css';

const CATEGORIES={performance:'性能测试',position:'MIT 定位精度',thermal:'温升曲线'};
type Category = keyof typeof CATEGORIES;
type Action = 'start' | 'load' | 'stopDrive' | 'stopEnvelope' | 'stopCapture';
const COUPLED_PHASES = {checking:'检查设备',ramping:'空载升速',awaiting_load:'等待阶梯加载',loading:'阶梯加载中',stopping:'正在停机'};
const FIELD_NAMES = {
  durationS:'采集时长',windowS:'统计窗口',settleS:'稳定等待',dwellS:'有效采样窗口',coolingS:'停机后采集',
  thermalWindowS:'热稳定观察窗口',thermalSlopeCPerMin:'热稳定斜率上限',target:'运行目标',cycles:'重复轮数',
  speedRpm:'MIT 移速',limitNm:'MIT 限矩',approachDeg:'换向接近距离',ktMaxSpeedRpm:'Kt 拟合转速范围',ktMaxIdA:'Kt 拟合 Id 范围',
  ratedSpeedRpm:'铭牌额定转速',ratedTorqueNm:'铭牌额定转矩',ambientC:'环境温度',
};
const DEFAULTS={name:'',ratedSpeedRpm:'',ratedTorqueNm:'',
  durationS:'600',windowS:'1',settleS:'1',dwellS:'2',coolingS:'60',ambientC:'',thermalWindowS:'600',thermalSlopeCPerMin:'0.1',stopWhenStable:false,
  operation:'observe',test:'capture',controlMode:'current',target:'1',iqLevels:'0.5,1,1.5,2',ktMaxSpeedRpm:'5',ktMaxIdA:'0.5',
  speedRpm:'30',limitNm:'0.3',positions:'0,45,90,135,180,225,270,315',cycles:'5',approachDeg:'2',positionReference:'relative',motionConfirmed:false,
  startNm:'0.1',stepNm:'0.1',maxNm:'2.7',bandwidthVerified:false,sensorInfo:'',coolingInfo:''};

export function useTestDrafts() {
  const [category,setCategory]=useState<Category>('performance');
  const [drafts,setDrafts]=useState({performance:DEFAULTS,position:{...DEFAULTS,test:'position'},thermal:{...DEFAULTS,test:'thermal'}});
  return {category,setCategory,drafts,setDrafts};
}

export default function SpecializedTestsPanel({token,bridgeReady,onChooseSubject,draftsState}:{
  token:{current:string}; bridgeReady:boolean; onChooseSubject?:()=>void; draftsState:ReturnType<typeof useTestDrafts>;
}) {
  const {category,setCategory,drafts,setDrafts}=draftsState;
  const form=drafts[category];
  const [state,setState]=useState<{automatic: Partial<ReturnType<Specialized['status']>>; specialized: Partial<ReturnType<Specialized['status']>>; coupled: Partial<ReturnType<CoupledCurrent['status']>>}>({automatic:{records:[]},specialized:{records:[]},coupled:{run:{}}});
  const [catalog,setCatalog]=useState(null);
  const [selected,setSelected]=useState<{id: string; origin: string}>(null);
  const [detail,setDetail]=useState(null),[history,setHistory]=useState(false),[historyFilter,setHistoryFilter]=useState('all');
  const [historySearch,setHistorySearch]=useState('');
  const [busy,setBusy]=useState(false),[error,setError]=useState(''),[statusError,setStatusError]=useState('');
  const inFlight=useRef<Promise<void> | null>(null), actionPending=useRef(false);
  const content=useRef<HTMLElement>(null);
  function patch(value: Partial<typeof DEFAULTS>) {
    setDrafts(old=>({...old,[category]:{...old[category],motionConfirmed:false,...value}}));
  }
  async function request(path,body = undefined) {
    const response=await apiFetch(path,body?{method:'POST',headers:{'Content-Type':'application/json','X-MotorBench-Token':token.current},body:JSON.stringify(body)}:{cache:'no-store',forceNetwork:true,signal:AbortSignal.timeout(5000)});
    const data=await response.json();if(!response.ok)throw Error(data.error||'专项服务请求失败');return data;
  }
  function refresh(withHistory=true) {
    if(inFlight.current)return inFlight.current;
    const suffix=withHistory?'?history=1':'?history=0';
    inFlight.current=Promise.all(['/api/automatic/status'+suffix,'/api/specialized/status'+suffix,'/api/coupled-current/status','/api/test-subjects'].map(path=>request(path)))
      .then(([automatic,specialized,coupled,subjects])=>{
        setCatalog(subjects);
        setState(old=>({automatic:{...old.automatic,...automatic},specialized:{...old.specialized,...specialized},coupled}));
        setStatusError('');
      },failure=>setStatusError(failure.message))
      .finally(()=>{inFlight.current=null;});
    return inFlight.current;
  }
  useEffect(()=>{void refresh();const timer=setInterval(()=>refresh(false),1000);return()=>clearInterval(timer);},[]);

  const reports=[...(state.automatic.records||[]).map(report=>({...report,origin:'automatic'})),...(state.specialized.records||[]).map(report=>({...report,origin:'specialized'}))].sort((a,b)=>b.startedAt-a.startedAt);
  const automatic=state.automatic.current, capture=state.specialized.current, coupled=state.coupled.run;
  const capturing=Boolean(capture?.running||['running','settling'].includes(capture?.state));
  const anyActive=Boolean(automatic?.running||capturing||coupled?.running);
  useEffect(()=>{
    if (!history && (automatic?.running!==false && capture?.running!==false)) return;
    void refresh();
  },[history,automatic?.running,capture?.running]);
  const current=[automatic,capture].filter(Boolean);
  const live=current.find(row=>row.running&&row.specializedSchema===2);
  const report=detail||[...current,...reports].find(row=>row.id===selected?.id&&row.origin===selected?.origin)||
    (live?.category===category?live:null);
  const setup=(catalog?.testSetups||[]).find(item=>item.id===catalog?.selected?.testSetupId&&item.motorId===catalog?.selected?.motorId);
  useEffect(()=>{
    setDrafts(old=>({
      performance:{...old.performance,motionConfirmed:false},
      position:{...old.position,motionConfirmed:false},
      thermal:{...old.thermal,motionConfirmed:false},
    }));
  },[setup?.id,setup?.revision]);
  const envelope=category==='performance'&&form.test==='envelope';
  const point=category==='performance'&&form.test==='point';
  const kt=category==='performance'&&form.test==='kt';
  const thermalActive=category==='thermal'&&form.operation==='active';
  const requiresMotion=envelope||point||kt||thermalActive||category==='position';
  const startBlock=!bridgeReady?'设备通信未就绪':statusError?'无法读取专项状态':!setup?'请先选择电机和测试配置':
    anyActive?'当前任务结束后可启动新试验':requiresMotion&&!form.motionConfirmed?'请先确认运动条件':'';
  function recipe() {
    if(!setup)throw Error('请先在右上角选择电机及其测试配置');
    const result={...form,suite:category,testSetupId:setup.id,testSetupRevision:setup.revision??0,iqLevelsA:form.iqLevels.split(/[,，\s]+/).filter(Boolean).map(Number),positionsDeg:form.positions.split(/[,，\s]+/).filter(Boolean).map(Number)};
    for(const key of ['positions','iqLevels','startNm','stepNm','maxNm'])delete result[key];
    for(const key of ['durationS','windowS','settleS','dwellS','coolingS','thermalWindowS','thermalSlopeCPerMin','target','speedRpm','limitNm','cycles','approachDeg','ktMaxSpeedRpm','ktMaxIdA']) {
      if(form[key].trim()===''||!Number.isFinite(Number(form[key])))throw Error(`${FIELD_NAMES[key]}必须填写有效数值`);
      result[key]=Number(form[key]);
    }
    for(const key of ['ratedSpeedRpm','ratedTorqueNm','ambientC']) {
      if(form[key]!==''&&!Number.isFinite(Number(form[key])))throw Error(`${FIELD_NAMES[key]}必须为有效数值或留空`);
      result[key]=form[key]===''?null:Number(form[key]);
    }
    return result;
  }
  async function act(action) {
    if(actionPending.current || action==='start'&&startBlock)return;
    actionPending.current=true;
    setBusy(true);setError('');
    let captureId;
    try {
      if(action==='start') {
        const body=recipe();let response;
        if(envelope&&['startNm','stepNm','maxNm'].some(key=>form[key].trim()===''||!Number.isFinite(Number(form[key]))))throw Error('加载参数必须填写有效数值');
        if(category==='performance'&&(form.test==='capture'||envelope)) {
          response=await request('/api/specialized/start',{...body,test:'capture'});captureId=response.current.id;
          if(envelope)await request('/api/coupled-current/start',{mode:body.controlMode,...(body.controlMode==='speed'?{targetRpm:body.target}:{targetA:body.target}),
            brake:{startNm:Number(form.startNm),stepNm:Number(form.stepNm),maxNm:Number(form.maxNm)}});
        }else if(category==='thermal'&&!thermalActive)response=await request('/api/specialized/start',body);
        else response=await request('/api/automatic/start',body);
        setSelected(response.current);setDetail(null);
        const origin=response.current.origin;
        setState(old=>({...old,[origin]:{...old[origin],current:response.current}}));
        patch({motionConfirmed:false});
        content.current?.scrollTo({top:0});
      }else if(action==='load')await request('/api/coupled-current/load',{id:state.coupled.run.id});
      else if(action==='stopDrive')await request('/api/automatic/stop',{id:state.automatic.current?.id});
      else if(action==='stopEnvelope')await request('/api/coupled-current/stop',{});
      else await request('/api/specialized/stop',{id:state.specialized.current?.id});
      await inFlight.current;
      await refresh();
    } catch(failure) {
      setError(failure.message);
      if(captureId)try{await request('/api/specialized/stop',{id:captureId});}catch{}
    }finally{actionPending.current=false;setBusy(false);}
  }
  async function showReport(row) {
    if(actionPending.current)return;
    actionPending.current=true;
    setBusy(true);setError('');
    try {
      const data=await request(`/api/${row.origin}/files/${row.id}/report.json`);
      setDetail(loadAnalysis({...data,origin:row.origin}));setSelected(row);setHistory(false);
      content.current?.scrollTo({top:0});
    }catch(failure){setError(failure.message);}finally{actionPending.current=false;setBusy(false);}
  }
  function openCategory(next: Category) {
    setDrafts(old=>({...old,[category]:{...old[category],motionConfirmed:false}}));
    setCategory(next);setHistory(false);setSelected(null);setDetail(null);setError('');
    content.current?.scrollTo({top:0});
  }
  const locked=anyActive||busy;
  const field=(key,label,{text=false,wide=false,placeholder=undefined}={})=><label className={wide?'sx-wide':undefined} key={key}>
    <span>{label}</span><input value={form[key]} type={text?'text':'number'} step={text?undefined:'any'} placeholder={placeholder}
      onChange={event=>patch({[key]:event.target.value})}/>
  </label>;
  const select=(key,label,choices)=><label><span>{label}</span><select value={form[key]} onChange={event=>patch({[key]:event.target.value})}>
    {choices.map(([value,text])=><option key={value} value={value}>{text}</option>)}
  </select></label>;
  const check=(key,label)=><label className="sx-check"><input type="checkbox" checked={form[key]} onChange={event=>patch({[key]:event.target.checked})}/>{label}</label>;
  const match=recordFilter(historySearch);
  const shownReports=history?reports.filter(row=>(historyFilter==='all'||row.category===historyFilter) && match(row)):[];
  const latest=reports.find(row=>row.category===category&&!row.running);
  const setupLabel=setup?setupText(setup):'未选择测试配置';
  const runLabel=coupled?.running?(COUPLED_PHASES[coupled.phase]||'测功任务运行中'):
    live?`${CATEGORIES[live.category]||'专项'} · ${reportStatus(live)}`:capturing?'正在采集':null;
  const elapsed=coupled?.running?coupled.elapsed:live?.elapsedS;

  return <section className="specialized-tests sx-suite" aria-label="专项测试">
    <header className="sx-toolbar">
      <nav className="sx-tabs" aria-label="专项视图">
        {(Object.keys(CATEGORIES) as Category[]).map(key=><button type="button" key={key} aria-pressed={!history&&!detail&&category===key}
          disabled={busy} onClick={()=>openCategory(key)}>{CATEGORIES[key]}</button>)}
        <button type="button" aria-pressed={history||!!detail} disabled={busy} onClick={()=>{
          setHistory(true);setError('');content.current?.scrollTo({top:0});
        }}>历史记录{reports.length>0&&<span className="sx-count">{reports.length}</span>}</button>
      </nav>
      {onChooseSubject ? <button className="button sx-context" aria-haspopup="dialog" onClick={onChooseSubject} title={setupLabel}>
        {setup?setupLabel:'选择测试配置'}<span aria-hidden="true">›</span>
      </button> : <span className="sx-context" aria-label="当前测试配置" title={setupLabel}>{setupLabel}</span>}
    </header>

    <div className="sx-command">
      <div className="sx-command-status" role="status">
        <span className="sx-indicator" data-live={anyActive}/>
        <span>{runLabel||(busy?'正在处理…':history?'浏览历史记录':detail?'查看测试结果':startBlock||'配方就绪')}</span>
        {Number.isFinite(elapsed)&&<time>{elapsed.toFixed(1)} s</time>}
      </div>
      <div className="sx-actions">
        {live&&(history||!report||report.id!==live.id)&&<button type="button" className="button" disabled={busy} onClick={()=>openCategory(live.category)}>查看实时结果</button>}
        {!history&&!detail&&!anyActive&&<button type="button" className="button primary" disabled={busy||!!startBlock} onClick={()=>act('start')}>
          {envelope?'空载启动':requiresMotion?'开始专项测试':'开始采集'}
        </button>}
        {coupled?.running&&<>
          {coupled.phase==='awaiting_load'&&<button type="button" className="button primary" disabled={busy} onClick={()=>act('load')}>开始阶梯加载</button>}
          <button type="button" className="button sx-stop" disabled={busy} onClick={()=>act('stopEnvelope')}>停止加载并停机</button>
        </>}
        {automatic?.running&&<button type="button" className="button sx-stop" disabled={busy} onClick={()=>act('stopDrive')}>停止专项并停机</button>}
        {capturing&&<button type="button" className="button" disabled={busy} onClick={()=>act('stopCapture')}>仅结束专项采集</button>}
      </div>
    </div>

    <section className="sx-content" ref={content} aria-label="专项工作区">
      {error&&<p className="sx-error" role="alert">{error}</p>}
      {statusError&&<p className="sx-error" role="alert">专项状态读取失败 · {statusError}</p>}
      {history?<section className="sx-card" aria-label="专项历史记录">
        <div className="sx-card-heading">
          <h2>专项历史记录</h2>
          {reports.length>0 && <RecordSearch value={historySearch} onChange={setHistorySearch}/>}
          <label className="sx-filter"><span>测试类别</span><select value={historyFilter} onChange={event=>setHistoryFilter(event.target.value)}>
            <option value="all">全部</option>
            {Object.entries(CATEGORIES).map(([key,label])=><option key={key} value={key}>{label}</option>)}
          </select></label>
        </div>
        {shownReports.length>0?<div className="sx-table sx-history-table"><table>
          <thead><tr><th>记录</th><th>测试对象</th><th>开始时间</th><th>状态</th><th>操作</th></tr></thead>
          <tbody>{shownReports.map(row=><tr key={`${row.origin}-${row.id}`}>
            <td><strong>{row.name||row.config?.group||row.kind||'专项记录'}</strong><small>{CATEGORIES[row.category]||'旧版专项'}</small></td>
            <td>{subjectText(row.testSubject)}</td>
            <td>{new Date(row.startedAt*1000).toLocaleString('zh-CN',{hour12:false})}</td>
            <td>{reportStatus(row)}</td>
            <td><button type="button" className="button" disabled={busy||row.running} onClick={()=>showReport(row)}>查看完整结果</button></td>
          </tr>)}</tbody>
        </table></div>:<p className="sx-muted">{historySearch.trim()?'没有匹配的记录，请调整关键词或测试类别。':reports.length?'这个类别暂无记录。':'暂无专项记录。'}</p>}
      </section>:<>
        {report&&<SpecializedReport key={`${report.origin}-${report.id}`} report={report} complete={!!detail} busy={busy||anyActive}
          onOpen={()=>showReport(report)} onUpdate={setDetail} onError={setError}
          onBack={detail?()=>{setHistory(true);setError('');content.current?.scrollTo({top:0});}:undefined}/>}
        {!detail&&<section className="sx-card" aria-label="专项配方">
          <div className="sx-card-heading"><h2>{CATEGORIES[category]}配方</h2><span className="sx-type">{requiresMotion?'主动控制':'观察采集'}</span></div>

          <fieldset className="sx-group" disabled={locked}>
            <legend>运行设置</legend>
            <div className="sx-fields">
              {category==='performance'&&select('test','性能配方',[
                ['capture','T-N · 记录现有工况'],['envelope','T-N · 阶梯加载'],['kt','转矩常数 · 低速电流分级'],['point','指定工况测量'],
              ])}
              {category==='thermal'&&select('operation','温升运行方式',[['observe','只记录现有工况'],['active','专项保持指定工况']])}
              {field('name','记录名称',{text:true,placeholder:`默认：${CATEGORIES[category]}`})}
              {category!=='position'&&field('durationS','采集时长 / s')}
              {category!=='position'&&field('coolingS','停机后采集 / s')}
              {(thermalActive||point||envelope)&&<>
                {select('controlMode','工况控制方式',[['current','指定 Iq'],['speed','指定输出转速']])}
                {field('target',form.controlMode==='current'?'目标 Iq / A':'目标输出转速 / rpm')}
              </>}
              {envelope&&<>
                {field('startNm','起始负载 / N·m')}{field('stepNm','负载步长 / N·m')}{field('maxNm','结束负载 / N·m')}
              </>}
              {kt&&<>
                {field('iqLevels','Iq 电流级 / A（逗号分隔）',{text:true,wide:true})}
                {field('settleS','每级稳定等待 / s')}{field('dwellS','每级有效采样 / s')}
              </>}
              {category==='position'&&<>
                {field('speedRpm','MIT 移速 / rpm')}{field('limitNm','MIT 限矩 / N·m')}
                {select('positionReference','位置坐标',[['relative','相对测试起点'],['absolute','输出轴手动零位']])}
                {field('positions','目标位置 / °（逗号分隔）',{text:true,wide:true})}
                {field('cycles','正反向重复轮数')}{field('approachDeg','换向接近距离 / °')}
                {field('settleS','到位后等待 / s')}{field('dwellS','到位采样窗口 / s')}
              </>}
            </div>
            {category==='position'&&<p className="sx-muted">请先手动置零。单圈定位点 0～359.9°，正反向接近路径包含两端各 {form.approachDeg}°。输出端精度评估需要独立参考角度。</p>}
            {envelope&&<p className="sx-muted">空载升速完成后，在顶部操作栏开始阶梯加载。每级保持 {CHARACTERISTIC_INTERVAL_SECONDS} s。</p>}
          </fieldset>

          {category==='thermal'&&<fieldset className="sx-group" disabled={locked}>
            <legend>温升与热稳定</legend>
            <div className="sx-fields">
              {field('ambientC','环境温度 / °C',{placeholder:'可留空'})}
              {field('thermalWindowS','热稳定观察窗口 / s')}
              {field('thermalSlopeCPerMin','热稳定斜率上限 / °C/min')}
              {field('coolingInfo','测点与散热条件',{text:true,placeholder:'可留空'})}
            </div>
            {check('stopWhenStable','达到热稳定条件时结束升温')}
            <p className="sx-muted">温度来自电机 NTC 测点。填写环境温度后计算相对环境温升。</p>
          </fieldset>}

          <details className="sx-advanced" key={category}>
            <summary>统计与试验备注</summary>
            <fieldset disabled={locked}>
              <div className="sx-fields">
                {field('windowS','统计窗口 / s')}
                {category!=='position'&&<>
                  {field('ratedSpeedRpm','铭牌额定转速 / rpm',{placeholder:'可留空'})}
                  {field('ratedTorqueNm','铭牌额定转矩 / N·m',{placeholder:'可留空'})}
                </>}
                {kt&&<>{field('ktMaxSpeedRpm','Kt 拟合转速范围 / ±rpm')}{field('ktMaxIdA','Kt 拟合 Id 均值与波动范围 / A')}</>}
                {category==='performance'&&field('sensorInfo','转矩传感器、标定与带宽',{text:true,wide:true,placeholder:'可留空'})}
              </div>
              {category==='performance'&&check('bandwidthVerified','已核对转矩传感器的动态带宽')}
            </fieldset>
          </details>

          {requiresMotion&&<fieldset className="sx-confirm" disabled={locked}>
            {check('motionConfirmed','已确认电源、负载、散热及本次目标和换向路径允许运动')}
          </fieldset>}
        </section>}
        {!detail&&!report&&<div className="sx-recent">
          <span>{latest?`最近记录 · ${latest.name||CATEGORIES[category]}`:'本类别暂无测试结果'}</span>
          {latest&&<button type="button" className="button" disabled={busy} onClick={()=>showReport(latest)}>查看最近结果</button>}
        </div>}
      </>}
    </section>
  </section>;
}
