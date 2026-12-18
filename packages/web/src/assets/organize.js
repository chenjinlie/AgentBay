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
    if(!window.confirm('以下旧副本将移入系统回收站，不能再从任务中心撤销。保留原件和已核验的新副本。\n'+
      candidates.join('\n')+'\n确认回收？')) return;
    const {retired,unresolved}=await request('archive-versions',{projectId:project.projectId,confirm:token});
    popup('版本处理结果',el('strong','','已回收 '+retired+' 份 · 待复核 '+unresolved.length+' 份'),
      ...unresolved.map(name=>el('small','',name)),button('重新核对',()=>run(()=>versionView(project))));
  })));
  popup('版本核对 · '+project.name,el('small','','只处理标有“拟回收”的旧副本，每次最多 100 份。修改过、共用或无法核实的文件保留。两分钟内确认有效。'),rows,actions);
}

async function organize(all,waiting) {
  const tasks=[];
  const changes=all.filter(s=>!s.locked && needsFormatting(s));
  const previews=changes.length?await request('rename/preview',{sessionIds:changes.map(sessionKey),template:renameTemplate}):[];
  const proposals=new Map(previews.map(p=>[sessionKey(p),p]));
  function add(kind,item,title,date,note,blocked=false,edit='') {
    const ids=item.projectIds || [];
    const p=ids.length===1?projects.get(ids[0]):null;
    const target=p?.archiveTargetDir;
    if(kind!=='改名') {
      if(!p || p.projectId==='unclaimed') blocked='请先核对项目归属';
      else if(!target) blocked='请先在项目中设置独立归档目录';
    }
    tasks.push({kind,item,title,date,note,blocked,edit,p,target,checked:false,
      preview:kind==='改名'?proposals.get(sessionKey(item)):null});
  }
  for(const s of all) {
    const r=proposals.get(sessionKey(s));
    if(r) add('改名',s,titleOf(s),s.updatedAt,r.willNativeRename?'将写入原工具':'本机别名',false,r.proposedTitle||'');
    add('封档',s,titleOf(s),s.updatedAt,'明文 Markdown · 仅可读问答',s.locked?'使用中':false);
  }
  for(const f of waiting) add('归档',f,f.displayPath,f.modifiedAt,(f.seenBefore?'遗留':'新增')+' · '+bytes(f.sizeBytes)+' · '+(f.copyUnavailable?'原副本异常 · 另存并保留旧版':f.staleArchive?'更新已有归档 · 旧内容可能无法从问答还原':'按类型复制 · 保留原件'),
    f.locked?'正在使用':f.isDirectoryGroup||f.output?.kind==='excluded'?'请单独核对该项目':false);

  const kind=select(['全部','改名','封档','归档'].map(k=>[k,k]),'全部','任务类型');
  const project=select([['','全部项目'],...Array.from(projects,([id,p])=>[id,p.name])],'','筛选项目');
  const date=select([['0','全部时间'],['7','近 7 天'],['30','近 30 天'],['90','近 90 天']],'0','时间范围');
  const age=select([['','全部来源'],['old','遗留文件'],['new','新增文件'],['changed','更新或异常文件']],'','待办来源');
  const selectedOnly=check('只看已选',false,draw);
  const rows=box('details'),total=el('strong','grow'),summary=el('small');
  let shown=[],limit=80;
  const confirm=button('确认执行整理',()=>run(execute,'正在执行已确认的整理项…'),'primary',true);
  function tally() {
    const state=AgentBayLogic.planState(tasks,shown,limit);
    const picked=state.picked;
    total.textContent=['改名','封档','归档'].map(k=>k+' '+picked.filter(t=>t.kind===k).length).join(' · ')+
      '（筛选外 '+state.hidden+'，未展开 '+state.notExpanded+'）';
    total.textContent+=' · 文件预计写入 '+bytes(size(picked.filter(t=>t.kind==='归档').map(t=>t.item)))+'（封档另计）';
    confirm.textContent='确认执行整理（'+picked.length+' 项）';
    confirm.disabled=!state.canExecute;
  }
  function draw() {
    rows.replaceChildren();
    shown=AgentBayLogic.visibleTasks(tasks,{age:age.value,kind:kind.value,project:project.value,date:date.value,
      selectedOnly:selectedOnly.checked},Date.now());
    summary.textContent='匹配 '+shown.length+' 项 · 需先处理 '+shown.filter(t=>t.blocked).length+' 项。筛选外有勾选时，请点“只看已选”核对。';
    for(const t of shown.slice(0,limit)) {
      const toggle=check(t.kind+' '+t.title,t.checked,v=>{t.checked=v;tally();},!!t.blocked);
      const info=box('grow',t.kind+' · '+t.title,el('small','',[
        t.p?.name,tools[t.item.toolId],formatTime(t.date),t.blocked||t.note,t.kind!=='改名'&&t.target
      ].filter(Boolean).join(' · ')));
      if(t.p && !t.target && t.p.projectId!=='unclaimed' && t.kind!=='改名')
        info.append(button('去设置归档位置',()=>{
          if(tasks.some(r=>r.checked)&&!window.confirm('离开将清空当前勾选，是否继续？'))return;
          modal.close();scope=t.p.projectId;search.value='';render();
        },'plain'));
      if(t.kind==='改名') {
        if(t.preview?.needsConfirmation) info.append(el('small','orange','日期或主题待确认，请手动勾选'));
        const edit=field('修改标题',t.edit);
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
  function drawPlan() {
    popup('集中整理',el('small','','默认不勾选。封档写入明文，改名可能修改原工具，归档只复制。本次不会执行清理或调用模型。'),
      box('line settings',project,kind,date,age,el('label','',selectedOnly,'只看已选')),
      box('line',button('选择已展开项',()=>{AgentBayLogic.selectRange(shown,limit,'page');draw();}),
        button('选择全部匹配项',()=>{AgentBayLogic.selectRange(shown,limit,'all');draw();}),
        button('清空全部',()=>{AgentBayLogic.clearSelection(tasks);selectedOnly.checked=false;draw();})),
      summary,rows,box('line',total,confirm));
    reset();
  }
  async function execute() {
    const picked=AgentBayLogic.planState(tasks,shown,limit).picked;
    if(!AgentBayLogic.authorize(tasks,shown)) throw Error('请重新核对勾选范围');
    if(!window.confirm(total.textContent+'。将按预览改名、明文封档或提交复制任务。原件保留。确定执行？'))return;
    const anchor=data.items[0]?.itemId;
    if(anchor) data.lastReview=(await request('reviewed',{anchor})).at;
    const log=box('details'),retry=new Set(),failedNames=new Set();
    function report(t,msg,failed=false) {
      if(failed) retry.add(t);else t.blocked='本轮已处理';
      log.append(box('detail',t.kind+' · '+t.title,el('small',failed?'orange':'',msg)));
    }
    const names=picked.filter(t=>t.kind==='改名');
    if(names.length) {
      try {
        const response=await request('rename/apply',{items:names.map(t=>({toolId:t.item.toolId,sessionId:t.item.sessionId,willNativeRename:t.preview.willNativeRename,newTitle:t.edit.trim()}))});
        applyRenameResult(response,false);
        const results=new Map(response.results.map(r=>[sessionKey(r),r]));
        for(const t of names) {
          const row=results.get(sessionKey(t.item));
          if(!row||row.error||row.unverified) {failedNames.add(sessionKey(t.item));report(t,row?.error||'结果未知，请重新扫描',true);}
          else report(t,row.isLocalAlias?'仅本机已改名':'原生改名已确认');
        }
      } catch(e) {for(const t of names){failedNames.add(sessionKey(t.item));report(t,e.message,true);}}
    }
    for(const mode of ['封档','归档']) {
      const groups=new Map();
      for(const t of picked.filter(t=>t.kind===mode)) {
        if(mode==='封档'&&failedNames.has(sessionKey(t.item))) {report(t,'改名未确认，已跳过',true);continue;}
        if(!groups.has(t.p))groups.set(t.p,[]);
        groups.get(t.p).push(t);
      }
      for(const [p,list] of groups) {
        const batchSize=mode==='封档'?20:500;
        for(let i=0;i<list.length;i+=batchSize) {
          const batch=list.slice(i,i+batchSize);
          const common={projectId:p.projectId,expectedTarget:batch[0].target};
          try {
            if(mode==='封档') {
              const {results}=await request('conversations/export',{...common,ids:batch.map(t=>sessionKey(t.item))});
              for(const t of batch) {
                const r=results.find(row=>row.id===sessionKey(t.item));
                report(t,r?.error||({created:'新建',unchanged:'无变化',updated:'已更新'}[r?.status]||'结果未知'),!r||!!r.error);
              }
            } else {
              const {job}=await request('archive-jobs',{...common,itemIds:batch.map(t=>t.item.itemId),
                projectMaterials:true,classify:true,onConflict:'version',writeRedirectStub:false,trashSourceAfterVerify:false});
              jobs.set(job.id,job);
              if (!activeJob(job)) jobChanges.set(job.id,job);
              pollGeneration++;updateJobCount();scheduleJobs(250);
              for(const t of batch)report(t,'已提交，最终结果见任务中心');
            }
          } catch(e){for(const t of batch)report(t,e.message,true);}
        }
      }
    }
    popup('本次整理结果',el('strong','','已核对 '+picked.length+' 项 · 失败或需复核 '+retry.size+' 项'),log,
      button('查看归档任务',()=>{modal.close();openJobs();}),
      button('重新核对未完成项',()=>{tasks.forEach(t=>t.checked=retry.has(t));showChosen();drawPlan();},'',!retry.size));
  }
  drawPlan();
}
