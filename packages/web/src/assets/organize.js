'use strict';

function retentionView() {
  const input=field('保留天数，0 表示永久保留',localStorage.getItem('retentionDays') || '0');
  input.type='number';input.min=0;input.max=36500;
  const rows=box('details'),summary=el('small');
  input.oninput=()=>{rows.replaceChildren();summary.textContent='请重新计算';};
  popup('对话保留期限',box('line',input,span('天 · 0 表示永久保留'),button('保存并预览',()=>run(async()=>{
    const days=input.valueAsNumber;
    if (!Number.isInteger(days)||days<0||days>36500) throw Error('请填写 0 到 36500 的整数');
    const res=await request('retention-review',{days});
    localStorage.setItem('retentionDays',String(days));
    rows.replaceChildren();
    const older=res.rows.filter(r=>r.state==='older');
    summary.textContent=days===0?'永久保留 · 没有到期对话':
      '早于 '+formatTime(new Date(res.now-days*86400000).toISOString())+' · '+older.length+' 条超过保留期 · '+
      res.rows.filter(r=>r.state==='busy'||r.state==='unknown').length+' 条占用或时间未知，已排除';
    for(const r of older) {
      const s=sessions.get(r.id);
      if(!s) continue;
      const row=box('detail',titleOf(s),el('small','',tools[s.toolId]+' · '+formatTime(s.updatedAt)));
      const project=s.projectIds.length===1?projects.get(s.projectIds[0]):null;
      if(project?.archiveTargetDir) {
        const result=el('small');
        row.append(button('核对问答封档',()=>run(async()=>{
          result.textContent='';
          const {results}=await request('conversations/check',{ids:[r.id],projectId:project.projectId,
            expectedTarget:project.archiveTargetDir});
          const v=results[0];
          result.textContent=v.error||(({missing:'未找到问答封档',outdated:'问答或标题有更新',
            unchanged:'当前可读问答与封档一致'}[v.status]||'无法核验')+
            ' · 扫描关联项 '+v.linked+'，其中有归档警告 '+v.flagged+'。附件完整性未确认。');
        }),'plain'),result);
      } else row.append(el('small','','请先确认所属项目与归档位置'));
      rows.append(row);
    }
  }),'primary')),el('small','','按本次扫描的最后活跃时间查看。仅在本浏览器保存偏好，不代表已封档或允许删除。'),summary,rows);
}

async function versionView(project) {
  const {groups,token}=await request('archive-versions',{projectId:project.projectId});
  const rows=box('details');
  const candidates=[];
  const labels={current:'与当前原件一致',different:'与原件不同，保留待核对',edited:'归档被修改',unknown:'原件无法核验',unavailable:'归档无法访问',outside:'在其他归档位置'};
  for(const g of groups) {
    rows.append(el('strong','',tools[g.tool]+' · '+g.name));
    for(const c of g.copies) {
      if(c.candidate) candidates.push(c.relative);
      rows.append(box('detail',c.candidate?'拟回收 · '+c.relative:c.name,
      el('small','',formatTime(c.time)+' · '+(c.candidate?'旧副本已核验':labels[c.state])+(c.shared?' · 共用副本':''))));
    }
  }
  if(!groups.length) rows.append(empty('当前没有同一来源的多份归档'));
  const actions=box('line');
  if(token && candidates.length) actions.append(button('保留最新版，回收 '+candidates.length+' 份旧副本',()=>run(async()=>{
    if(!window.confirm('以下旧副本将移入系统回收站，不能再从任务与记录撤销。保留原件和已核验的新副本。\n'+
      candidates.join('\n')+'\n确认回收？')) return;
    const {retired,unresolved}=await request('archive-versions',{projectId:project.projectId,confirm:token});
    popup('版本处理结果',el('strong','','已回收 '+retired+' 份 · 待复核 '+unresolved.length+' 份'),
      ...unresolved.map(name=>el('small','',name)),button('重新核对',()=>run(()=>versionView(project))));
  })));
  popup('版本核对 · '+project.name,el('small','','只处理标有“拟回收”的旧副本，每次最多 100 份。修改过、共用或无法核实的文件保留。两分钟内确认有效。'),rows,actions);
}

async function organize(all,waiting) {
  const tasks=[];
  const previewStatus={new:'新增',update:'更新已有归档',conflict:'同名冲突（另存）',duplicate:'内容相同（复用已校验副本）',skip:'跳过',unavailable:'不可用'};
  const changes=all.filter(s=>!s.locked && needsFormatting(s));
  const previews=changes.length?await request('rename/preview',{sessionIds:changes.map(sessionKey),template:renameTemplate}):[];
  if(!Array.isArray(previews)) throw Error('改名预览结果无效，请重试');
  const proposals=new Map(previews.map(p=>[sessionKey(p),p]));
  const renameBlockedReason=(row,fallbackToolId)=>{
    const toolId=row?.toolId || fallbackToolId;
    return toolId==='antigravity' && typeof row?.blockedReason==='string' ? row.blockedReason.trim() : '';
  };
  function add(kind,item,title,date,note,blocked=false,edit='') {
    const ids=item.projectIds || [];
    const p=ids.length===1?projects.get(ids[0]):null;
    const target=p?.archiveTargetDir;
    const preview=kind==='改名'?proposals.get(sessionKey(item)):null;
    const blockedReason=kind==='改名'?renameBlockedReason(preview,item.toolId):'';
    if(kind!=='改名') {
      if(!p || p.projectId==='unclaimed') blocked='请先核对项目归属';
      else if(!target) blocked='请先在项目中设置独立归档目录';
    } else if(blockedReason) {
      blocked=true;
    }
    tasks.push({kind,item,title,date,note,blocked,blockedReason,edit,p,target,checked:false,preview});
  }
  async function markTranscripts() {
    const groups=new Map();
    for(const t of tasks) {
      if(t.kind!=='封档'||t.blocked||!t.p||!t.target||t.p.projectId==='unclaimed') continue;
      const s=t.item;
      if(!['antigravity','codex','workbuddy'].includes(s.toolId) || s.isSubagent ||
          /个人空间|保险箱/.test(t.p.name) || (s.projectIds||[]).length!==1 ||
          s.projectIds[0]!==t.p.projectId) continue;
      if(!groups.has(t.p)) groups.set(t.p,[]);
      groups.get(t.p).push(t);
    }
    for(const [p,list] of groups) {
      for(let i=0;i<list.length;i+=20) {
        const batch=list.slice(i,i+20);
        try {
          const response=await request('conversations/check',{ids:batch.map(t=>sessionKey(t.item)),
            projectId:p.projectId,expectedTarget:batch[0].target});
          if(!Array.isArray(response.results)) throw Error('返回结果无效');
          const byId=new Map(response.results.map(r=>[r.id,r]));
          for(const t of batch) {
            const r=byId.get(sessionKey(t.item));
            if(r?.error) {
              t.archiveState='unknown';
              t.note='封档未核对（'+r.error+'）· 明文 Markdown · 仅可读问答';
            } else if(r?.status==='unchanged') {
              t.archiveState='unchanged';t.skipDefault=true;
              t.note='封档已核对一致 · 内容未变化，默认跳过 · 明文 Markdown';
            } else if(r?.status==='missing') {
              t.archiveState='missing';
              t.note='未封档 · 将新建独立档案 · 明文 Markdown · 仅可读问答';
            } else if(r?.status==='outdated') {
              t.archiveState='outdated';
              t.note='已封档但问答或标题有更新 · 将更新现有档案 · 明文 Markdown';
            } else {
              t.archiveState='unknown';
              t.note='封档状态未知 · 需重新核对 · 明文 Markdown · 仅可读问答';
            }
          }
        } catch(e) {
          for(const t of batch) {
            t.archiveState='unknown';
            t.note='封档状态未核对（'+(e.message||'读取失败')+'）· 明文 Markdown · 仅可读问答';
          }
        }
      }
    }
  }
  for(const s of all) {
    const r=proposals.get(sessionKey(s));
    if(r) add('改名',s,titleOf(s),s.updatedAt,r.willNativeRename?'将写入原工具':'本机别名',false,r.proposedTitle||'');
    add('封档',s,titleOf(s),s.updatedAt,'明文 Markdown · 仅可读问答',s.locked?'使用中':false);
  }
  for(const f of waiting) add('归档',f,f.displayPath,f.modifiedAt,(f.seenBefore?'遗留':'新增')+' · '+bytes(f.sizeBytes)+' · '+(f.copyUnavailable?'原副本异常 · 另存并保留旧版':f.staleArchive?'更新已有归档 · 旧内容可能无法从问答还原':'按类型复制 · 保留原件'),
    f.locked?'正在使用':f.isDirectoryGroup||f.output?.kind==='excluded'?'请单独核对该项目':false);
  await markTranscripts();

  const kind=select(['全部','改名','封档','归档'].map(k=>[k,k]),'全部','任务类型');
  const project=select([['','全部项目'],...Array.from(projects,([id,p])=>[id,p.name])],'','筛选项目');
  const date=select([['0','全部时间'],['7','近 7 天'],['30','近 30 天'],['90','近 90 天']],'0','时间范围');
  const age=select([['','全部来源'],['old','遗留文件'],['new','新增文件'],['changed','更新或异常文件']],'','待办来源');
  const selectedOnly=check('只看已选',false,draw);
  const rows=box('details'),total=el('strong','grow'),summary=el('small');
  let shown=[],limit=80;
  const confirm=button('确认执行整理',()=>run(execute,'正在核对选中项…'),'primary',true);
  function tally() {
    const state=AgentBayLogic.planState(tasks,shown,limit);
    const picked=state.picked;
    const blockedCount=picked.filter(t=>t.blocked||t.blockedReason).length;
    total.textContent=['改名','封档','归档'].map(k=>k+' '+picked.filter(t=>t.kind===k).length).join(' · ')+
      '（筛选外 '+state.hidden+'，未展开 '+state.notExpanded+'）';
    total.textContent+=' · 文件预计写入 '+bytes(size(picked.filter(t=>t.kind==='归档').map(t=>t.item)))+'（封档另计）';
    confirm.textContent=blockedCount?'不可提交：有 '+blockedCount+' 项不可用':'确认执行整理（'+picked.length+' 项）';
    confirm.disabled=!state.canExecute||blockedCount>0;
  }
  function draw() {
    for(const t of tasks) if(t.blockedReason) t.checked=false;
    rows.replaceChildren();
    shown=AgentBayLogic.visibleTasks(tasks,{age:age.value,kind:kind.value,project:project.value,date:date.value,
      selectedOnly:selectedOnly.checked},Date.now());
    const skipped=shown.filter(t=>t.skipDefault).length;
    const hiddenCount=AgentBayLogic.planState(tasks,shown,limit).hidden;
    summary.textContent='匹配 '+shown.length+' 项 · 需先处理 '+shown.filter(t=>t.blocked).length+' 项'+
      (skipped?' · 已封档未变化默认跳过 '+skipped+' 项':'')+
      (hiddenCount?' · 另有 '+hiddenCount+' 项已选在当前筛选外，请点“只看已选”核对。':'');
    for(const t of shown.slice(0,limit)) {
      const toggle=check(t.kind+' '+t.title,t.checked,v=>{t.checked=!!v&&!t.blocked;tally();},!!t.blocked);
      const info=box('grow',t.kind+' · '+t.title,el('small','',[
        t.p?.name,tools[t.item.toolId],formatTime(t.date),t.blockedReason?'':t.blocked,
        t.blockedReason?'':t.note,t.kind!=='改名'&&t.target
      ].filter(Boolean).join(' · ')));
      if(t.blockedReason)
        info.append(box('line rename-blocked',span('不可用','badge red'),
          el('strong','red rename-blocked-reason','不可改名：'+t.blockedReason)));
      if(t.p && !t.target && t.p.projectId!=='unclaimed' && t.kind!=='改名')
        info.append(button('去设置归档位置',()=>{
          if(tasks.some(r=>r.checked)&&!window.confirm('离开将清空当前勾选，是否继续？'))return;
          modal.close();navigate('projects',t.p.projectId);
        },'plain'));
      if(t.kind==='改名') {
        if(!t.blockedReason&&t.preview?.needsConfirmation) info.append(el('small','orange','日期或主题待确认，请手动勾选'));
        const edit=field('修改标题',t.edit);
        edit.disabled=!!t.blockedReason;
        edit.oninput=()=>{t.edit=edit.value;tally();};info.append(edit);
      }
      rows.append(box('line detail',toggle,info));
    }
    if(shown.length>limit) rows.append(button('再显示 80 项',()=>{limit+=80;draw();}));
    if(!shown.length) rows.append(empty('当前条件下没有待处理项'));
    tally();
  }
  function reset(){limit=80;draw();}
  age.onchange=kind.onchange=date.onchange=project.onchange=reset;
  const showChosen=()=>{age.value='';project.value='';date.value='0';kind.value='全部';selectedOnly.checked=true;reset();};
  selectedOnly.onchange=()=>selectedOnly.checked?showChosen():reset();
  function selectVisible(mode) {
    for(const t of tasks) if(t.blocked||t.blockedReason) t.checked=false;
    const scope=mode==='page'?shown.slice(0,limit):shown;
    for(const t of scope) if(!t.blockedReason&&AgentBayLogic.selectable(t)&&!t.skipDefault) t.checked=true;
    draw();
  }
  async function recheckRenamePreview() {
    const names=tasks.filter(t=>t.kind==='改名');
    if(!names.length) return;
    const fresh=await request('rename/preview',{sessionIds:names.map(t=>sessionKey(t.item)),template:renameTemplate});
    if(!Array.isArray(fresh)) throw Error('重新检测结果无效，请重试');
    const byKey=new Map(fresh.map(p=>[sessionKey(p),p]));
    for(const [key,row] of byKey) proposals.set(key,row);
    for(const t of names) {
      const row=byKey.get(sessionKey(t.item));
      if(!row) {
        t.preview=null;t.blocked=true;t.blockedReason='重新检测未返回该对话，请重新扫描核对';
        t.checked=false;continue;
      }
      t.preview=row;
      t.note=row.willNativeRename?'将写入原工具':'本机别名';
      const reason=renameBlockedReason(row,t.item.toolId);
      t.blockedReason=reason;
      t.blocked=!!reason;
      if(reason || row.dateSource==='unknown') t.checked=false;
    }
    draw();
  }
  function drawPlan() {
    popup('集中整理',el('small','','默认不勾选。封档写入明文，改名可能修改原工具，归档只复制。本次不会执行清理或调用模型。'),
    el('small', '', '自定义记忆库或系统目录请先在根目录创建空文件 .agentbay-protect，再重新扫描。AgentBay 将跳过该目录及全部子目录，归档目标请另选。'),
      box('line settings',project,kind,date,age,el('label','',selectedOnly,'只看已选')),
      box('line',button('选择已展开项',()=>selectVisible('page')),
        button('选择全部匹配项',()=>selectVisible('all')),
        button('清空全部',()=>{AgentBayLogic.clearSelection(tasks);selectedOnly.checked=false;draw();}),
        button('重新检测改名预览',()=>run(recheckRenamePreview,'正在重新检测改名预览…'),'plain',!tasks.some(t=>t.kind==='改名'))),
      summary,rows,box('line',total,confirm));
    reset();
  }
  async function previewArchives(archivePicked) {
    const groups=new Map();
    for(const t of archivePicked) {
      if(!groups.has(t.p)) groups.set(t.p,[]);
      groups.get(t.p).push(t);
    }
    const previews=[];
    for(const [p,list] of groups) {
      const params={projectId:p.projectId,expectedTarget:list[0].target,
        itemIds:list.map(t=>t.item.itemId),projectMaterials:true,classify:true,
        onConflict:'version',writeRedirectStub:false,trashSourceAfterVerify:false};
      let response;
      try {response=await request('archive-preview',params);}
      catch(e){throw Error('归档预览失败，未提交任何写入：'+(e.message||'请稍后重试'));}
      if(!response||!Array.isArray(response.files)) throw Error('归档预览结果无效，未提交任何写入');
      const byId=new Map(response.files.map(f=>[f&&f.itemId,f]));
      const selected=new Set(list.map(t=>t.item.itemId));
      if(response.files.length!==list.length || response.files.some(f=>!f||!selected.has(f.itemId)) ||
          list.some(t=>{
            const f=byId.get(t.item.itemId);
            return !f||typeof f.path!=='string'||!Object.prototype.hasOwnProperty.call(previewStatus,f.status);
          })) throw Error('归档预览结果不完整或标记无效，未提交任何写入');
      const invalid=response.files.find(f=>f.status==='unavailable'||!f.path);
      if(invalid) throw Error('无法核验 '+list.find(t=>t.item.itemId===invalid.itemId).title+'，请取消勾选或重新扫描');
      previews.push({p,params,list,files:list.map(t=>({t,file:byId.get(t.item.itemId)}))});
    }
    return previews;
  }
  function confirmArchivePreview(previews,bound) {
    const total=previews.reduce((n,g)=>n+g.list.length,0);
    const listBox=box('details');
    listBox.open=true;
    listBox.append(el('summary','','逐项归档预览 · '+total+' 项（完整清单）'));
    for(const g of previews) {
      listBox.append(el('strong','',g.p.name+' · '+g.list.length+' 项 · 目标 '+g.p.archiveTargetDir));
      for(const {t,file} of g.files) {
        listBox.append(box('detail',
          box('line',span(t.title,'grow'),span(previewStatus[file.status],
            'badge '+(file.status==='new'?'green':file.status==='unavailable'?'red':
              file.status==='conflict'||file.status==='update'?'orange':'muted'))),
          el('small','','来源：'+t.item.displayPath),
          file.sameContentName ? el('small','','与「'+file.sameContentName+'」同内容、不同名，保留各自文件名') : null,
          el('small','','旧副本：'+(file.previousPath||'无')),
          el('small','','候选路径：'+(file.path||'未提供'))));
      }
    }
    return new Promise(resolve=>{
      let settled=false;
      const finish=ok=>{
        if(settled)return;settled=true;
        modal.removeEventListener('close',onClose);
        modal.inert=true;
        if(modal.open) modal.close();
        resolve(ok);
      };
      const onClose=()=>finish(false);
      modal.addEventListener('close',onClose);
      popup('归档预览 · 确认前核对',
        el('strong','',bound.filter(t=>t.kind==='改名').length+' 项改名 · '+bound.filter(t=>t.kind==='封档').length+' 项明文封档 · '+total+' 项归档'),
        el('small','','原件保留。旧内容可能无法从问答还原，回收旧副本需另行确认。'),
        el('small','','只读预览。仅在实际确认后写入下列候选路径；取消不会写入或提交任何整理动作。确认范围绑定刚才的选中项。'),
        listBox,
        el('strong','','本次共选中 '+bound.length+' 项，其中归档 '+total+' 项。'),
        box('line',button('取消',()=>finish(false)),
          button('确认执行整理（'+bound.length+' 项）',()=>finish(true),'primary')));
      modal.inert=false;
    });
  }
  async function execute() {
    const picked=AgentBayLogic.planState(tasks,shown,limit).picked.slice();
    if(picked.some(t=>t.blocked||t.blockedReason)) throw Error('存在不可用行，请先取消勾选或重新检测');
    if(!AgentBayLogic.authorize(tasks,shown)) throw Error('请重新核对勾选范围');
    const archivePicked=picked.filter(t=>t.kind==='归档');
    let archivePreviews=[];
    if(archivePicked.length) {
      archivePreviews=await previewArchives(archivePicked);
      if(!await confirmArchivePreview(archivePreviews,picked)) return;
    } else if(!window.confirm(total.textContent+'。将按预览改名、明文封档或提交复制任务。原件保留。确定执行？')) return;
    const anchor=data.items[0]?.itemId;
    if(anchor) data.lastReview=(await request('reviewed',{anchor})).at;
    const log=box('details'),retry=new Set(),renameBySession=new Map();
    log.open=true;log.append(el('summary','','逐项结果 · '+picked.length+' 项'));
    const results=new Map(),rowRefs=new Map();
    for(const t of picked) {
      const status=span('排队','badge muted'),message=el('small','','等待处理');
      rowRefs.set(t,{status,message});
      log.append(box('detail',box('line',el('strong','grow',t.kind+' · '+t.title),status),message));
      results.set(t,{state:'queued',text:'等待处理'});
    }
    const resultSummary=el('strong','');
    let retryBtn;
    function paint(t) {
      const ref=rowRefs.get(t),result=results.get(t);
      if(!ref||!result)return;
      const labels={queued:'排队',success:'成功',skipped:'跳过',failed:'失败',unknown:'未知'};
      const classes={queued:'muted',success:'green',skipped:'muted',failed:'red',unknown:'orange'};
      ref.status.textContent=labels[result.state]||'未知';
      ref.status.className='badge '+(classes[result.state]||'muted');
      ref.message.textContent=result.text||'';
    }
    function updateSummary() {
      const counts={queued:0,success:0,skipped:0,failed:0,unknown:0};
      for(const t of picked) {
        const state=results.get(t)?.state||'unknown';
        counts[state]=Object.prototype.hasOwnProperty.call(counts,state)?counts[state]+1:1;
      }
      resultSummary.textContent='共 '+picked.length+' 项 · 排队 '+counts.queued+' · 成功 '+counts.success+
        ' · 跳过 '+counts.skipped+' · 失败 '+counts.failed+' · 未知 '+counts.unknown;
      if(retryBtn) retryBtn.disabled=!retry.size;
    }
    function setResult(t,state,text) {
      const previous=results.get(t);
      if(previous?.state===state && previous.text===text) return;
      results.set(t,{state,text});
      if(state==='failed'||state==='unknown') retry.add(t);else retry.delete(t);
      paint(t);
    }
    const errorState=e=>typeof e?.status==='number'?'failed':'unknown';
    const names=picked.filter(t=>t.kind==='改名');
    for(const t of names) renameBySession.set(sessionKey(t.item),t);
    if(names.length) {
      try {
        const response=await request('rename/apply',{items:names.map(t=>({toolId:t.item.toolId,sessionId:t.item.sessionId,willNativeRename:t.preview.willNativeRename,expectedTitle:t.preview.currentCanonicalTitle,newTitle:t.edit.trim()}))});
        applyRenameResult(response,false);
        const byKey=new Map((Array.isArray(response?.results)?response.results:[]).map(r=>[sessionKey(r),r]));
        for(const t of names) {
          const row=byKey.get(sessionKey(t.item));
          if(!row) setResult(t,'unknown','未返回改名结果，请重新扫描');
          else if(row.unverified||row.error?.endsWith?.(' update pending')) setResult(t,'unknown',row.error||'原生改名结果未验证，请重新扫描');
          else if(row.error!==undefined) setResult(t,'failed',row.error||'改名失败，请核对原因');
          else setResult(t,'success',row.isLocalAlias?'已保存本机别名':'原生改名已确认');
        }
      } catch(e) {
        for(const t of names) setResult(t,errorState(e),e.message||'改名请求未完成');
      }
    }
    const transcriptGroups=new Map();
    for(const t of picked.filter(t=>t.kind==='封档')) {
      const rename=renameBySession.get(sessionKey(t.item));
      if(rename&&results.get(rename)?.state!=='success') {
        setResult(t,'skipped','同一会话改名未确认，已跳过封档');continue;
      }
      if(!transcriptGroups.has(t.p)) transcriptGroups.set(t.p,[]);
      transcriptGroups.get(t.p).push(t);
    }
    for(const [p,list] of transcriptGroups) {
      for(let i=0;i<list.length;i+=20) {
        const batch=list.slice(i,i+20);
        try {
          const response=await request('conversations/export',{projectId:p.projectId,expectedTarget:batch[0].target,
            ids:batch.map(t=>sessionKey(t.item))});
          const rows=Array.isArray(response?.results)?response.results:[];
          const byId=new Map(rows.map(r=>[r.id,r]));
          for(const t of batch) {
            const r=byId.get(sessionKey(t.item));
            if(!r) setResult(t,'unknown','未返回封档结果，请重新核对');
            else if(r.error) setResult(t,'failed',r.error);
            else if(r.status==='created') setResult(t,'success','已新建独立封档');
            else if(r.status==='updated') setResult(t,'success','已更新独立封档');
            else if(r.status==='unchanged') setResult(t,'skipped','问答与标题未变化，已跳过');
            else setResult(t,'unknown','封档结果未知，请重新核对');
          }
        } catch(e) {
          const state=errorState(e);
          for(const t of batch) setResult(t,state,state==='failed'?(e.message||'封档失败'):'封档请求结果未确认，请重新核对');
        }
      }
    }
    const archiveJobs=new Map();
    function fileOutcome(file,job) {
      const state=file.status;
      if(state==='skipped') return ['skipped',file.error||'已跳过'];
      if(file.error) return ['failed',file.error];
      if(state==='failed') return ['failed','归档失败'];
      if(state==='copied'||state==='staged') return ['success',state==='staged'?'已复制并暂存原件':'已复制并核对'];
      if(state==='pending'||state==='queued') {
        if(job?.status==='cancelled') return ['unknown','任务已取消，此项未执行'];
        if(job?.status==='failed') return ['unknown','任务失败，此项未处理'+(job.error?'：'+job.error:'')];
        if(job?.status==='paused') return ['queued','任务已暂停，仍排队'];
        if(job?.status==='completed') return ['unknown','任务已结束，但此项没有结果'];
        return ['queued','后台排队中'];
      }
      if(state==='unconfirmed') return ['unknown','回收结果待核对'];
      if(state==='retired'||state==='retiring') return ['unknown','旧版处理中或已回收，请核对'];
      if(state==='expired') return ['unknown','暂存已到期，需核对'];
      if(state==='undone') return ['unknown','已撤销，不再视为成功'];
      return ['unknown','状态未知'+(state?'（'+state+'）':'')];
    }
    function updateArchiveJob(jobId) {
      const batch=archiveJobs.get(jobId),job=jobs.get(jobId);
      if(!batch||!job)return;
      const files=new Map((job.files||[]).map(f=>[f.itemId,f]));
      for(const t of batch) {
        const file=files.get(t.item.itemId);
        if(!file) {setResult(t,'unknown','任务明细中未找到该项，请查看任务与记录');continue;}
        const [state,text]=fileOutcome(file,job);
        setResult(t,state,text);
      }
    }
    for(const preview of archivePreviews) {
      const list=preview.list;
      for(let i=0;i<list.length;i+=500) {
        const batch=list.slice(i,i+500);
        for(const t of batch) setResult(t,'queued','正在提交归档任务');
        try {
          const confirmedFiles=preview.files.slice(i,i+batch.length).map(({file:{itemId,path,status}})=>({itemId,path,status}));
          const {job}=await request('archive-jobs',{...preview.params,itemIds:batch.map(t=>t.item.itemId),confirmedFiles});
          jobs.set(job.id,job);
          if (!activeJob(job)) jobChanges.set(job.id,job);
          pollGeneration++;updateJobCount();scheduleJobs(250);
          archiveJobs.set(job.id,batch);
          for(const t of batch) setResult(t,'queued','已提交，后台排队中');
          updateArchiveJob(job.id);
        } catch(e) {
          const state=errorState(e);
          for(const t of batch) setResult(t,state,state==='failed'?(e.message||'归档任务提交失败'):
            '提交结果未确认，请查看任务与记录'+(e.message?'：'+e.message:''));
        }
      }
    }
    for(const jobId of archiveJobs.keys()) updateArchiveJob(jobId);
    updateSummary();
    let timer;
    const stopTracking=()=>{if(timer){clearInterval(timer);timer=undefined;}};
    modal.addEventListener('close',stopTracking,{once:true});
    if(archiveJobs.size) timer=setInterval(()=>{
      if(!modal.open || !resultSummary.isConnected) return stopTracking();
      for(const jobId of archiveJobs.keys()) updateArchiveJob(jobId);
      updateSummary();
      if([...archiveJobs.keys()].every(id=>jobs.has(id)&&!activeJob(jobs.get(id)))) stopTracking();
    },500);
    retryBtn=button('重新核对未完成项',()=>{
      modal.removeEventListener('close',stopTracking);stopTracking();
      tasks.forEach(t=>t.checked=retry.has(t));
      showChosen();drawPlan();
    },'',!retry.size);
    popup('本次整理结果',resultSummary,log,
      box('line',button('查看任务与记录',()=>{stopTracking();modal.close();openJobs();}),retryBtn));
  }
  drawPlan();
}
