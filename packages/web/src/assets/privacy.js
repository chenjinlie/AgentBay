'use strict';
async function startPrivateScan() {
  window.addEventListener('storage',event=>{
    if(event.key==='agentbay.scopeChanged') location.reload();
  });
  $('jobs').before(button('扫描范围与排除',()=>run(()=>editPrivacy()),'plain'));
  const policy=await request('privacy');
  if (policy.configured) return scan();
  $('scan').onclick=()=>run(()=>editPrivacy());
  $('summary').textContent='请先确认扫描范围';
  return editPrivacy(policy);
}

async function editPrivacy(policy) {
  policy ??= await request('privacy');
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
  popup('扫描范围与排除',el('small','','勾选参与扫描的工具。工具内部索引可能交叉引用，排除内部任一路径将暂停该工具。'),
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
