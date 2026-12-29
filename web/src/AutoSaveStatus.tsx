import {Icon} from './BenchPlots.tsx';
import React, {useEffect, useState} from 'react';

export default function AutoSaveStatus({onOpen}: {onOpen: () => void}) {
  const [error,setError] = useState('');
  const [ready,setReady] = useState(false);
  const [recording,setRecording] = useState(false);
  useEffect(() => {
    let active = true, pending = false;
    const refresh = async () => {
      if (pending) return;
      pending = true;
      try {
        const response = await fetch('/api/desktop/autosave');
        const status = await response.json();
        if (!response.ok) throw new Error(status.error || '无法读取自动保存状态');
        if (active) {setReady(Boolean(status));setRecording(Boolean(status?.running));setError(status?.error || '');}
      } catch (error) {if(active)setError(error.message);}
      finally {pending = false;}
    };
    void refresh(); const timer = setInterval(refresh,1000);
    return () => {active=false;clearInterval(timer);};
  },[]);
  const statusText=error?'自动保存失败':recording?'正在采集电机运行数据':ready?'自动保存已开启':'正在准备自动保存';
  return <div className={`auto-save-status ${error?'save-failed':ready?'save-ready':''}`} aria-label="自动保存状态">
    <button className="button desktop-data-folder" onClick={onOpen} aria-label="打开数据目录" title={statusText}>
      <span className="auto-save-indicator" role="img" aria-label={statusText}/>
      <Icon name="folder" size={16}/><span className="folder-label">数据目录</span>
    </button>
    {error&&<div className="auto-save-error" role="alert">自动保存失败：{error}</div>}
  </div>;
}
