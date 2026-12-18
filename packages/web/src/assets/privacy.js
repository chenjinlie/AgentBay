'use strict';
function defaultArchiveRoot() {
  try {
    const value=localStorage.getItem('defaultArchiveRoot');
    return typeof value==='string' ? value : '';
  } catch {
    return '';
  }
}

async function startPrivateScan() {
  window.addEventListener('storage',event=>{
    if(event.key==='agentbay.scopeChanged') location.reload();
  });
  const policy=await request('privacy');
  if (policy.configured) return scan();
  $('scan').onclick=()=>run(()=>editPrivacy());
  $('summary').textContent='请先确认扫描范围';
  return editPrivacy(policy);
}

function openSettings() {
  $('sidebar').classList.remove('expanded');
  const scanned=typeof data!=='undefined' && Boolean(data);
  const root=field('例如 ~/Documents/AI 归档',defaultArchiveRoot());
  root.className='grow';
  root.setAttribute('aria-label','默认归档根目录');
  const rootStatus=el('small');
  rootStatus.setAttribute('role','status');
  rootStatus.hidden=true;
  const saveRoot=()=>{
    try {
      localStorage.setItem('defaultArchiveRoot',root.value.trim());
      root.value=defaultArchiveRoot();
      rootStatus.hidden=false;
      rootStatus.textContent='已保存到本机，仅在项目未填写目录时使用。';
    } catch {
      rootStatus.hidden=false;
      rootStatus.textContent='本机偏好保存失败，请检查浏览器存储权限。';
    }
  };
  root.onkeydown=event=>{ if(event.key==='Enter'){ event.preventDefault(); saveRoot(); } };
  const themeState=span(document.documentElement.dataset.theme==='dark'?'当前：深色':'当前：浅色');
  const switchTheme=()=>{
    setTheme(document.documentElement.dataset.theme!=='dark');
    try { localStorage.setItem('theme',document.documentElement.dataset.theme); } catch { /* storage unavailable */ }
    themeState.textContent=document.documentElement.dataset.theme==='dark'?'当前：深色':'当前：浅色';
  };
  let storedDays='0';
  try { storedDays=localStorage.getItem('retentionDays') || '0'; } catch { /* storage unavailable */ }
  const days=/^\d+$/.test(storedDays)?Number(storedDays):0;
  popup('系统设置',
    el('small','','隐私范围与偏好保存在本机，不会自动更改已配置项目的归档位置。'),
    box('line settings',button('扫描范围与排除',()=>run(()=>editPrivacy(),'正在读取扫描范围…')),span('选择参与扫描的工具并排除路径','grow')),
    box('line settings',el('strong','','默认归档根目录'),root,button('保存',saveRoot)),
    rootStatus,
    el('small','','在项目中留空路径，点击「从归档根目录生成」并确认即可。已有位置不变。'),
    box('line settings',button('保留天数',retentionView,'',!scanned),span(days===0?'当前：永久保留':'当前：'+days+' 天','grow')),
    !scanned?el('small','','尚未完成扫描，依赖扫描结果的保留期限设置暂不可用。'):null,
    box('line settings',button('模型设置',()=>run(async()=>{
      const saved=await request('ai/settings');
      modelSettings(saved);
    },'正在读取模型配置…')),span('按需读取本机模型配置','grow')),
    box('line settings',button('外观',switchTheme),themeState));
}

async function editPrivacy(policy) {
  policy ??= await request('privacy');
  const firstRun=!policy.configured;
  const tools=box('details');
  const roots=new Map();
  const norm=p=>p.replaceAll('\\','/').replace(/\/+$/,'').toLowerCase();
  for (const tool of policy.tools) for (const root of tool.roots) {
    const input=el('input');
    input.type='checkbox';
    input.checked=!policy.excluded.some(p=>norm(p)===norm(root));
    roots.set(root,input);
    tools.append(el('label','line',input,span(tool.name),el('small','clip',root)));
  }
  const excluded=el('textarea');
  excluded.rows=5;
  excluded.style.width='100%';
  excluded.placeholder='每行一个绝对路径';
  excluded.setAttribute('aria-label','排除的文件或目录');
  excluded.value=policy.excluded.filter(p=>![...roots.keys()].some(r=>norm(r)===norm(p))).join('\n');
  popup('扫描范围与排除',
    ...(firstRun?[
      el('strong','','首次使用 · 简明入门'),
      el('small','','只选一种工具即可开始：初次使用建议先勾选一种工具的目录，取消其他工具目录。'),
      el('small','','首次扫描只在本机读取所选范围并建立索引；整理默认保留原件，扫描后可重新设定（系统设置 → 扫描范围与排除）。'),
      el('small','','保存范围、清理、归档等操作仍需你明确确认，不会绕过确认，也不会自动发送数据。')
    ]:[]),
    el('small','','勾选参与扫描的工具。工具内部索引可能交叉引用，排除内部任一路径将暂停该工具。'),
    firstRun?el('small','','提示：只选一种工具也能开始，其他工具可稍后再加回。'):null,
    tools,el('strong','','排除的文件或目录'),excluded,
    el('small','','本地项目按路径排除。设置排除后，将隐藏无法核对来源的历史压缩记录、项目索引和受影响任务，保留原文件。'),
    button('保存范围并扫描',()=>run(async()=>{
      const paths=excluded.value.split(/\r?\n/).map(p=>p.trim()).filter(Boolean);
      for (const [root,input] of roots) if (!input.checked) paths.push(root);
      await request('privacy',{excluded:paths,revision:policy.revision});
      try { localStorage.setItem('agentbay.scopeChanged',String(Date.now())); } catch { /* storage unavailable */ }
      location.reload();
    }),'primary'));
}
