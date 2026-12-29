import React, {useEffect, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import type {TestSubjects} from '../../browser/storage.ts';
import {apiFetch} from './apiClient.ts';
import './testSubjects.css';
export {subjectText} from './testSubjects.ts';

type Setup = Awaited<ReturnType<TestSubjects['saveSetup']>>['item'];
type Selection = {motorId:string; driverBoardId:string; testSetupId:string};
interface Catalog {
  configurationLocked?:boolean;
  motors:{id:string; name:string; defaultSetupId?:string}[];
  driverBoards:{id:string; name:string}[];
  testSetups:Setup[];
  selected:Selection;
}
const EMPTY:Catalog = {motors:[],driverBoards:[],testSetups:[],selected:{motorId:'',driverBoardId:'',testSetupId:''}};
const GROUPS = [
  {kind:'motor',list:'motors',label:'电机'},
  {kind:'driverBoard',list:'driverBoards',label:'驱动板'},
] as const;
type Kind = typeof GROUPS[number]['kind'];
type Editor = {kind:Kind; mode:'create'|'edit'|'delete'; id:string; name:string};

function motorSetup(catalog:Catalog,motorId:string) {
  const setups = catalog.testSetups.filter(item=>item.motorId===motorId);
  const remembered = catalog.motors.find(item=>item.id===motorId)?.defaultSetupId;
  return setups.find(item=>motorId===catalog.selected.motorId && item.id===catalog.selected.testSetupId)
    ?? setups.find(item=>item.id===remembered) ?? (setups.length===1 ? setups[0] : undefined);
}

async function request(action = '', body?:object) {
  let options:Parameters<typeof apiFetch>[1] = {forceNetwork:true,cache:'no-store',signal:AbortSignal.timeout(5000)};
  if (body) {
    const health = await apiFetch('/api/health');
    if (!health.ok) throw new Error('无法连接工作台');
    options = {method:'POST',headers:{'Content-Type':'application/json','X-MotorBench-Token':(await health.json()).token},body:JSON.stringify(body)};
  }
  const response = await apiFetch('/api/test-subjects'+action,options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || '档案操作失败');
  return data;
}

export default function TestSubjectPicker({triggerRef}: {triggerRef?:React.Ref<HTMLButtonElement>}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const revision = useRef(0);
  const [catalog,setCatalog] = useState<Catalog>(EMPTY);
  const [selected,setSelected] = useState<Selection>(EMPTY.selected);
  const [editor,setEditor] = useState<Editor>(null);
  const [ready,setReady] = useState(false);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const [hasGearbox,setHasGearbox] = useState(false);
  const [ratio,setRatio] = useState('');

  function loadGearbox(data:Catalog,motorId:string) {
    const setup = motorSetup(data,motorId);
    setHasGearbox(setup?.hasGearbox ?? false);
    setRatio(setup?.hasGearbox && setup.ratioConfirmed!==false ? String(setup.ratio) : '');
    return setup?.id || '';
  }

  useEffect(()=>{
    let active = true;
    const refresh = async () => {
      const version = revision.current;
      try {
        const data = await request();
        if (active && version===revision.current) setCatalog(data);
      } catch { /* Opening the dialog reads again and reports connection errors. */ }
    };
    void refresh();
    const timer = window.setInterval(refresh,1000);
    return ()=>{active=false;clearInterval(timer);};
  },[]);

  async function open() {
    setEditor(null);setError('');setReady(false);
    if (!dialog.current.open) dialog.current.showModal();
    const version = ++revision.current;
    try {
      const data = await request();
      if (version!==revision.current) return;
      setCatalog(data);setSelected({...data.selected,testSetupId:loadGearbox(data,data.selected.motorId)});setReady(true);
    } catch (failure) {if (version===revision.current) setError(failure.message);}
  }

  function choose(kind:Kind,id:string,data=catalog) {
    const setup = kind==='motor' ? {testSetupId:loadGearbox(data,id)} : {};
    setSelected(previous=>({...previous,[kind+'Id']:id,...setup}));
    setEditor(null);setError('');
  }

  function start(kind:Kind,mode:Editor['mode'],item?:{id:string;name:string}) {
    setEditor({kind,mode,id:item?.id || '',name:item?.name || ''});
    setError('');
  }

  async function submit() {
    if (busy) return;
    setBusy(true);setError('');revision.current++;
    try {
      if (!editor) {
        const gearbox = selected.motorId ? {hasGearbox,ratio:hasGearbox?Number(ratio):1} : {};
        setCatalog(await request('/select',{...selected,...gearbox}));
        dialog.current.close();
        return;
      }
      const {kind,id,name,mode} = editor;
      const field = `${kind}Id` as const;
      if (mode==='delete') {
        const data = await request('/delete',{kind,id});
        setCatalog(data.catalog);
        choose(kind,'');
      } else {
        const items = kind==='motor'?catalog.motors:catalog.driverBoards;
        if (items.some(item=>item.id!==id && item.name.toLowerCase()===name.trim().toLowerCase())) throw new Error('该名称已被使用');
        const result = await request(mode==='create'?'/create':'/rename',{kind,id,name});
        setCatalog(result.catalog);
        if (selected[field]!==result.item.id) choose(kind,result.item.id,result.catalog);
      }
      setEditor(null);
    } catch (failure) {setError(failure.message);}
    finally {revision.current++;setBusy(false);}
  }

  const {motorId,driverBoardId,testSetupId} = catalog.selected;
  const motor = catalog.motors.find(item=>item.id===motorId), board = catalog.driverBoards.find(item=>item.id===driverBoardId);
  const setup = catalog.testSetups.find(item=>item.id===testSetupId);
  const drive = setup?.hasGearbox ? `减速比 ${setup.ratio}:1` : '裸机';
  const title = motor || board ? `${motor?.name || '选择电机'}${setup?` · ${drive}`:''} / ${board?.name || '选择驱动板'}` : '选择电机 / 驱动板';
  const locked = catalog.configurationLocked;
  const validRatio = Number.isFinite(Number(ratio)) && Number(ratio)>=0.000001;
  const choosingDisabled = busy || !ready || !!editor;
  return <div className="test-subject-picker">
    <button ref={triggerRef} className="button subject-trigger" aria-label="选择电机和驱动板" aria-haspopup="dialog" title={title} onClick={open}>
      <span>{title}</span><span aria-hidden="true">⌄</span>
    </button>
    {createPortal(<dialog ref={dialog} className="subject-dialog" aria-label="电机与驱动板" onCancel={event=>{if(busy)event.preventDefault();}}
      onKeyDown={event=>{if(event.key==='Escape'){event.preventDefault();if(!busy) dialog.current.close();}}}>
      <header><h2>电机与驱动板</h2><button className="button" disabled={busy} onClick={()=>dialog.current.close()}>关闭</button></header>
      <div className="subject-body">
        {GROUPS.map(({kind,list,label})=>{
          const items = catalog[list];
          const id = selected[`${kind}Id`];
          const item = items.find(entry=>entry.id===id);
          const active = editor?.kind===kind;
          const protectedItem = locked && catalog.selected[`${kind}Id`]===id;
          const saveBlocked = busy || (editor?.mode!=='create' && protectedItem);
          return <section key={kind}>
            <div className="subject-heading"><h3>{label}</h3>
              <button className="button" aria-label={'新建'+label} disabled={choosingDisabled}
                onClick={()=>start(kind,'create')}>新建</button></div>
            <div className="subject-row">
              <select aria-label={'测试'+label} value={id} disabled={choosingDisabled}
                onChange={event=>choose(kind,event.target.value)}>
                <option value="">未选择</option>
                {items.map(entry=><option key={entry.id} value={entry.id}>{entry.name}</option>)}
              </select>
              <button className="button" aria-label={'重命名'+label} disabled={!item || choosingDisabled || protectedItem}
                onClick={()=>start(kind,'edit',item)}>重命名</button>
              <button className="button subject-delete" aria-label={'删除'+label} disabled={!item || choosingDisabled || protectedItem}
                onClick={()=>start(kind,'delete',item)}>删除</button>
            </div>
            {active && <form key={editor.mode+editor.id} className="subject-editor" onSubmit={event=>{event.preventDefault();void submit();}}>
              {editor.mode==='delete'?<p>删除「{editor.name}」{kind==='motor' && catalog.testSetups.some(setup=>setup.motorId===id)?'及其减速箱设置':''}？历史试验记录保留。</p>:
                <label>{label}名称<input autoFocus required maxLength={80} value={editor.name} disabled={busy}
                  onChange={e=>setEditor({...editor,name:e.target.value})}/></label>
              }
              <div className="subject-actions">
                <button type="button" className="button" disabled={busy} onClick={()=>{setEditor(null);setError('');}}>取消</button>
                <button className={editor.mode==='delete'?'button subject-destructive':'button primary'} disabled={saveBlocked || (editor.mode!=='delete'&&!editor.name.trim())}>
                  {editor.mode==='delete'?'确认删除':'保存'+label}</button>
              </div>
            </form>}
          </section>;
        })}
        <fieldset className="subject-gearbox" disabled={choosingDisabled || locked || !selected.motorId}>
          <legend>是否带减速箱</legend>
          <label><input type="radio" name="gearbox" checked={!!selected.motorId && !hasGearbox} onChange={()=>setHasGearbox(false)}/>否</label>
          <label><input type="radio" name="gearbox" checked={!!selected.motorId && hasGearbox} onChange={()=>setHasGearbox(true)}/>是</label>
          {hasGearbox && <label className="subject-ratio">减速比
            <input type="number" required min="0.000001" step="any" value={ratio} placeholder="请输入减速比" onChange={e=>setRatio(e.target.value)}/><span>: 1</span>
          </label>}
        </fieldset>
      </div>
      <footer>{error?<span role="alert">{error}</span>:locked?<span>测试或记录进行中，当前组合已锁定</span>:null}
        {!ready && error && <button className="button" onClick={open}>重新读取</button>}
        <button className="button primary" disabled={choosingDisabled || locked || (hasGearbox && !validRatio)} onClick={submit}>应用选择</button>
      </footer>
    </dialog>,document.body)}
  </div>;
}
