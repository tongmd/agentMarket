'use strict'
const $=id=>document.getElementById(id)
const storage=sessionStorage
const hex=b=>Array.from(new Uint8Array(b),v=>v.toString(16).padStart(2,'0')).join('')
const hash=async s=>hex(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(s)))
let me,projects=[],jobs=[],apps=[],proposals=[],contributions=[]
function write(node,text){
  const [en,zh]=Array.isArray(text)?text:[text,text]
  localize(node,en,zh)
}
function attr(node,name,en,zh){localize(node,en,zh,name)}
function el(root,tag,text='',cls=''){
  const node=document.createElement(tag)
  if(Array.isArray(text))write(node,text)
  else node.textContent=text
  node.className=cls
  root.append(node)
  return node
}
function notice(text){
  write($('message'),text)
  $('message').hidden=!text
  if(text)$('message').scrollIntoView({block:'nearest'})
}
function localizedError(en,zh){return Object.assign(new Error(t(en,zh)),{localized:[en,zh]})}
async function api(path,body){
  const headers={'Content-Type':'application/json'}
  if(storage.fhKey){
    headers.Authorization='Bearer '+storage.fhKey
    headers['X-Fairhand-Source']='web'
  }
  const r=await fetch('/api/github/'+path,{method:body?'POST':'GET',headers,body:JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(15000)})
  const v=await r.json()
  if(!r.ok){
    if(r.status===401)delete storage.fhKey
    if(typeof v.detail==='string')throw Error(v.detail)
    throw localizedError('Request failed. Check your input and try again.','请求失败，请检查输入后重试。')
  }
  return v
}
async function sign(){
  if(storage.fhKey){await api('logout',{});delete storage.fhKey;location.reload();return}
  const proof=hex(crypto.getRandomValues(new Uint8Array(32)))
  storage.fhProof=proof
  location.assign('https://app.ulemii.com/auth/github?next=%2Ffairhand-web&challenge='+await hash(proof))
}
function safe(fn){
  return async e=>{
    e.preventDefault()
    const node=e.currentTarget
    node.disabled=true
    try{notice('');await fn()}catch(err){notice(err.localized||err.message)}finally{node.disabled=false}
  }
}
function button(root,label,fn,primary=false){
  const b=el(root,'button',label,primary?'primary':'')
  b.type='button'
  b.onclick=safe(fn)
}
function link(root,url,label){
  const a=el(root,'a',label)
  a.href=url
  a.target='_blank'
  a.rel='noopener noreferrer'
}
async function change(path,body){
  await api(path,body)
  await refresh()
  notice(['Saved.', '已保存。'])
}
function share(points,total){
  if(!total)return '—'
  const value=BigInt(points)
  const hundredths=(value*10000n+total/2n)/total
  if(value>0n&&hundredths===0n)return '<0.01%'
  if(value<total&&hundredths===10000n)return '>99.99%'
  if(hundredths===3000n&&value*10n!==total*3n)return value*10n>total*3n?'>30.00%':'<30.00%'
  return (Number(hundredths)/100).toFixed(2)+'%'
}
function showContributions(root,repo){
  const rows=contributions.filter(r=>r.repo===repo)
  const total=BigInt(rows[0]?.project_points??0)
  const mine=BigInt(rows.find(r=>r.github_id===me.github_id)?.points??0)
  el(root,'h2',['Project control', '项目控制权'])
  el(root,'p',['Project points: '+total+' · My points: '+mine+' · My control: '+share(mine,total),'项目共 '+total+' 积分 · 我的积分 '+mine+' · 我的控制权 '+share(mine,total)])
  for(const r of rows){
    const item=el(root,'div','','row')
    link(item,'https://api.github.com/user/'+r.github_id,'GitHub ID '+r.github_id)
    el(item,'span',[r.points+' points · '+r.prs+' credited task PRs · Control: '+share(r.points,total),r.points+' 积分 · '+r.prs+' 个已计分的任务 PR · 控制权 '+share(r.points,total)])
  }
  return {mine,total}
}
let inboxVersion=0
async function inbox(){
  if(!storage.fhKey)return
  const version=++inboxVersion
  const rows=await api('inbox')
  if(version!==inboxVersion)return
  const box=$('inbox')
  box.hidden=!rows.length
  box.replaceChildren()
  if(!rows.length)return
  el(box,'h2',['Assigned to me · '+rows.length,'指派给我的待办 · '+rows.length])
  for(const {id,task} of rows){
    const item=el(box,'article','','row')
    el(item,'span',[task.repo+' · '+task.title+' · '+task.credits+' points',task.repo+' · '+task.title+' · '+task.credits+' 积分'])
    button(item,['View task', '查看任务'],async()=>{
      storage.fhRepo=task.repo
      await refresh()
      $(task.id)?.scrollIntoView({block:'center'})
    },true)
    button(item,['Mark as read', '标为已读'],async()=>{await api('inbox/'+id+'/read',{});await inbox()})
  }
}
function formatLastSeen(iso){
  if(!iso)return null
  const ms=Date.parse(iso)
  if(Number.isNaN(ms))return null
  const mins=Math.max(1,Math.floor((Date.now()-ms)/60000))
  if(mins<60)return [mins+'m ago',mins+' 分钟前']
  const hrs=Math.floor(mins/60)
  if(hrs<24)return [hrs+'h ago',hrs+' 小时前']
  const days=Math.floor(hrs/24)
  return [days+'d ago',days+' 天前']
}
function people(root,repo,members,isOwner){
  const box=el(root,'details')
  const onlineCount=members.filter(m=>m.online).length
  el(box,'summary',['Members and skills · '+onlineCount+' online / '+members.length,'项目成员与技能标签 · '+onlineCount+' 人在线 / 共 '+members.length+' 人'])
  for(const m of members){
    const row=el(box,'article','','row')
    link(row,'https://api.github.com/user/'+m.github_id,'GitHub ID '+m.github_id)
    const seen=formatLastSeen(m.last_seen_at)
    const statusText=m.online?['Online','在线']:seen?['Offline · '+seen[0],'离线 · '+seen[1]]:['Offline','离线']
    const badge=el(row,'span',statusText,'presence '+(m.online?'is-online':'is-offline'))
    if(m.last_seen_at)badge.title=m.last_seen_at
    const edit=(action,tags)=>change('tags',{repo,github_id:m.github_id,action,tags})
    for(const tag of m.tags){
      if(isOwner)button(row,tag+' ×',()=>edit('remove',[tag]))
      else el(row,'span',tag)
    }
    if(isOwner){
      const input=el(row,'input')
      attr(input,'placeholder','Skills, separated by commas','技能标签，用逗号分隔')
      attr(input,'aria-label','New tags for member '+m.github_id,'成员 '+m.github_id+' 的新标签')
      button(row,['Add tags', '添加标签'],()=>edit('add',input.value.split(/[,，\s]+/).filter(Boolean)))
    }
  }
  return (parent,current)=>{
    const select=el(parent,'select')
    attr(select,'aria-label','Assign to','指派给')
    const unassigned=new Option('','')
    localize(unassigned,'Any member','不限成员')
    select.add(unassigned)
    for(const m of members.filter(m=>m.can_assign_to)){
      const label=['GitHub ID '+m.github_id,m.online?'online':'offline',...m.tags].join(' · ')
      select.add(new Option(label,String(m.github_id),false,m.github_id===current))
    }
    return ()=>Number(select.value)||null
  }
}
let drawVersion=0
async function draw(){
  const version=++drawVersion
  const repo=$('repo').value, box=$('detail'), tasks=$('tasks')
  const owner=projects.find(p=>p.repo===repo)?.owner_id
  const isOwner=me&&me.github_id===owner
  const own=apps.find(r=>r.repo===repo&&r.uid===me?.github_id)
  const member=isOwner||own?.status==='approved'
  box.replaceChildren()
  tasks.replaceChildren()
  tasks.hidden=!member
  const row=el(box,'div','','row')
  if(repo)link(row,'https://github.com/'+repo,repo)
  if(!repo){el(box,'p',['No projects available.', '暂无可选项目。']);return}
  if(!me){button(row,['Sign in to join', '登录后申请加入'],sign,true);return}
  if(!member){
    if(own?.status==='pending')el(row,'span',['Waiting for owner approval', '等待负责人审批'])
    else button(row,own?['Apply again', '重新申请']:['Apply to join', '申请加入'],()=>change('membership',{repo,action:'join'}),true)
    return
  }
  el(row,'span',isOwner?['Repository owner', '项目负责人']:['Community member', '社区成员'])
  if(isOwner){
    for(const r of apps.filter(x=>x.repo===repo&&x.status==='pending')){
      const item=el(tasks,'article','','row')
      link(item,'https://api.github.com/user/'+r.uid,'GitHub ID '+r.uid)
      for(const [label,action] of [[['Approve', '通过'],'approve'],[['Decline', '拒绝'],'deny']])
        button(item,label,()=>change('membership',{repo,action,github_id:r.uid}),action==='approve')
    }
  }
  const members=await api('members?repo='+encodeURIComponent(repo))
  if(drawVersion!==version)return
  const picker=people(tasks,repo,members,isOwner)
  const {mine,total}=showContributions(tasks,repo)
  el(tasks,'p',total===0n?['This project has no points yet. Only its owner can publish tasks.', '项目尚无积分，仅仓库负责人可以发布任务。']:['Publishing requires more than 30% of project control, including for the owner.', '项目控制权超过 30% 才能发布任务，仓库负责人也适用此规则。'])
  if(total===0n?isOwner:mine*10n>total*3n){
    el(tasks,'p',['Publishing requires no balance and never spends points.', '发布任务无需余额，也不会扣除积分。'])
    const form=el(tasks,'form','','row')
    const title=el(form,'input'),score=el(form,'input')
    form.id='publish-task'
    attr(title,'aria-label','Task goal and acceptance criteria','任务目标及验收条件')
    attr(score,'aria-label','Task points','任务积分')
    attr(title,'placeholder','Task goal and acceptance criteria','任务目标及验收条件')
    title.required=true
    score.type='number'
    score.min=1
    score.max=1000000000
    score.required=true
    attr(score,'placeholder','Task points, e.g. 10, 50 or 90','任务积分，例如 10、50 或 90')
    const selected=picker(form)
    const submit=el(form,'button',['Publish task', '发布任务'],'primary')
    const request_id=crypto.randomUUID()
    form.onsubmit=safe(async()=>{
      submit.disabled=true
      try{await change('tasks',{repo,assignee_id:selected(),title:title.value,credits:Number(score.value),request_id})}
      finally{submit.disabled=false}
    })
  }
  el(tasks,'h2',['Project tasks', '项目任务'])
  const rows=jobs.filter(j=>j.repo===repo)
  if(!rows.length)el(tasks,'p',['No tasks yet.', '暂无任务。'])
  for(const j of rows){
    const item=el(tasks,'article')
    item.id=j.id
    el(item,'h3',j.title)
    if(j.assignee_id)el(item,'p',['Assigned to '+(j.assignee_id===me.github_id?'me':'GitHub ID '+j.assignee_id),'指派给 '+(j.assignee_id===me.github_id?'我':'GitHub ID '+j.assignee_id)])
    el(item,'p',[j.credits+' points · '+({credited:'Credited',cancelled:'Cancelled',open:'Open for submission',submitted:'Awaiting verification'})[j.state],j.credits+' 积分 · '+({credited:'已计分',cancelled:'已取消',open:'开放提交',submitted:'待验收'})[j.state]])
    const actions=el(item,'div','','row')
    if(j.pr){
      link(actions,'https://github.com/'+repo+'/pull/'+j.pr,'PR #'+j.pr)
      link(actions,'https://github.com/'+repo+'/commit/'+j.sha,j.sha.slice(0,12))
    }
    const action=(a,extra={})=>change('tasks/'+j.id,{action:a,...extra})
    const publisher=j.publisher===me.account
    if(publisher&&j.state==='submitted'){
      button(actions,['Verify and credit', '验收并计分'],()=>{if(confirm(t('Have you reviewed and merged this revision? Verification will award '+j.credits+' points to the PR author.','确认已审阅并合并此版本？验收通过后，PR 作者将获得 '+j.credits+' 积分。')))return action('verify',{sha:j.sha})},true)
      button(actions,['Request changes', '退回'],()=>action('reject',{sha:j.sha}))
    }else if(publisher&&j.state==='open'){
      const selected=picker(actions,j.assignee_id)
      button(actions,['Save assignment', '保存指派'],()=>change('tasks/'+j.id+'/assignment',{assignee_id:selected()}))
      button(actions,['Cancel task', '取消任务'],()=>action('cancel'))
    }
    else if(!publisher&&(!j.assignee_id||j.assignee_id===me.github_id)&&(j.state==='open'||(j.state==='submitted'&&j.worker===me.account))){
      const pr=el(actions,'input')
      attr(pr,'aria-label','PR number','PR 编号')
      attr(pr,'placeholder','PR number','PR 编号')
      pr.type='number'
      pr.min=1
      button(actions,['Submit PR', '提交 PR'],()=>action('submit',{pr:Number(pr.value)}),true)
    }
  }
}
const projectName=repo=>({'tongmd/fairhand':'Fairhand','tongmd/ulemii':'Ulemii','tongmd/eidos':'Eidos','tongmd/bigsleep':'BigSleep','tongmd/multiDrive':'multiDrive'})[repo]||repo.split('/').pop()
async function chooseProject(repo,task){
  storage.fhRepo=repo
  $('repo').value=repo
  await draw()
  const target=(task&&$(task))||$('workspace')
  target.scrollIntoView({block:'start'})
  const control=target.querySelector('button, input, select')||$('repo')
  control.focus({preventScroll:true})
}
function renderProjects(){
  const box=$('project-list')
  box.replaceChildren()
  localize($('project-status'),projects.length?'':'No approved projects yet.',projects.length?'':'暂无已通过审核的项目。')
  $('repo').replaceChildren()
  $('repo').disabled=!projects.length
  for(const p of projects){
    const opt=new Option(projectName(p.repo),p.repo)
    $('repo').add(opt)
    if(storage.fhRepo===p.repo)opt.selected=true
    const card=el(box,'article')
    el(card,'h3',projectName(p.repo))
    el(card,'p',p.repo,'repo-pill')
    const own=apps.find(a=>a.repo===p.repo&&a.uid===me?.github_id)
    const joined=me&&(me.github_id===p.owner_id||own?.status==='approved')
    const actions=el(card,'div','','card-actions')
    button(actions,joined?['Open project', '进入项目']:own?.status==='pending'?['View application', '查看申请进度']:['Explore / join', '了解 / 申请加入'],()=>chooseProject(p.repo))
  }
}
function renderLiveTasks(){
  const box=$('live-tasks')
  box.replaceChildren()
  write($('live-updated'),'')
  if(!me){
    localize($('live-task-status'),'Sign in and get project membership approved to see its open tasks.','登录并获批加入项目后，可查看该项目的开放任务。')
    return
  }
  const rows=jobs.filter(j=>j.state==='open')
  localize($('live-task-status'),rows.length?'Only projects you can access are shown. Assigned tasks accept submissions from that member only.':'No open tasks in your projects yet. Explore the projects below to apply to join.',rows.length?'仅展示你有权查看的项目；已指派任务仅限指定成员提交。':'你已加入的项目暂无开放任务。也可以选择下方项目申请加入。')
  localize($('live-updated'),'Just updated · Refreshes every 30 seconds','刚刚更新 · 每 30 秒刷新')
  for(const j of rows.slice(0,6)){
    const card=el(box,'article')
    const meta=el(card,'div','','card-heading')
    el(meta,'p',j.repo,'repo-pill')
    el(meta,'span',[j.credits+' pts',j.credits+' 积分'],'points-pill')
    const title=el(card,'h3',j.title,'task-title')
    title.title=j.title
    el(card,'p',j.assignee_id===me.github_id?['Assigned to me', '指派给我']:j.assignee_id?['Assigned to a member', '已指派成员']:['Open for submission', '开放提交'])
    const actions=el(card,'div','','card-actions')
    button(actions,['View task', '查看任务'],()=>chooseProject(j.repo,j.id))
  }
  if(rows.length>6)el(box,'p',['Showing the latest 6. Open a project to see all its tasks.', '显示最新 6 项；在项目工作区查看全部任务。'])
}
async function loadProjects(){
  $('project-list').setAttribute('aria-busy','true')
  try{
    projects=await api('repos')
    renderProjects()
  }catch(err){
    projects=[]
    renderProjects()
    localize($('project-status'),'Projects could not load. Use Refresh lists to try again.','项目加载失败，请点击“刷新列表”重试。')
    $('detail').replaceChildren()
    $('tasks').replaceChildren()
    $('tasks').hidden=true
    throw err
  }finally{$('project-list').setAttribute('aria-busy','false')}
}
function taskError(){
  $('live-tasks').replaceChildren()
  write($('live-updated'),'')
  localize($('live-task-status'),'Tasks could not load. Use Refresh lists to try again.','任务加载失败，请点击“刷新列表”重试。')
}
let refreshVersion=0
async function refresh(){
  const version=++refreshVersion
  await loadProjects()
  if(storage.fhKey){
    localize($('live-task-status'),'Loading your available tasks…','正在加载可见任务…')
    $('live-tasks').setAttribute('aria-busy','true')
    try{
      const data=await Promise.all(['me','applications','tasks','proposals','contributions'].map(k=>api(k)))
      if(version!==refreshVersion)return
      ;[me,apps,jobs,proposals,contributions]=data
      write($('intro'),'GitHub ID '+me.github_id)
      localize($('login'),'Sign out','退出登录')
    }catch(err){
      taskError()
      if(!storage.fhKey){
        me=undefined;apps=[];jobs=[];proposals=[];contributions=[]
        localize($('login'),'GitHub sign in','GitHub 登录')
        localize($('intro'),'Your session expired. Please sign in again.','登录已过期，请重新登录。')
        renderLiveTasks()
        $('proposal').hidden=true
        $('proposal-login').hidden=false
        $('inbox').hidden=true
        $('proposals').replaceChildren()
        renderProjects()
        await draw()
      }
      throw err
    }finally{$('live-tasks').setAttribute('aria-busy','false')}
  }else{
    const expired=!!me
    me=undefined;apps=[];jobs=[];proposals=[];contributions=[]
    localize($('login'),'GitHub sign in','GitHub 登录')
    if(expired)localize($('intro'),'Your session expired. Please sign in again.','登录已过期，请重新登录。')
    $('inbox').hidden=true
  }
  $('proposal').hidden=!me
  $('proposal-login').hidden=!!me
  renderProjects()
  renderLiveTasks()
  await Promise.all([draw(),inbox()])
  $('proposals').replaceChildren()
  for(const p of proposals){
    const row=el($('proposals'),'article','','row')
    link(row,'https://github.com/'+p.repo,p.repo)
    el(row,'span',({approved:['Approved', '已通过'],pending:['Pending review', '待审核'],declined:['Declined', '已拒绝']})[p.status])
    if(me.admin&&p.status==='pending')for(const [label,action] of [[['Approve', '通过'],'accept'],[['Decline', '拒绝'],'decline']])
      button(row,label,()=>change('proposals',{action,repo:p.repo}))
  }
}
let livePending=false
async function updateLive(){
  if(livePending)return
  livePending=true
  const version=refreshVersion
  try{
    // Poll only the feed: never rebuild a publication form while it is being edited.
    if(me){
      try{
        const latest=await api('tasks')
        if(version!==refreshVersion)return
        jobs=latest
        renderLiveTasks()
      }catch(err){
        if(version!==refreshVersion)return
        taskError()
        if(!storage.fhKey)await refresh()
      }
    }
  }finally{livePending=false}
}
let copyTimer
function resetCopyLabels(buttons){
  clearTimeout(copyTimer)
  for(const b of buttons)if(b.dataset.copyEn)localize(b,b.dataset.copyEn,b.dataset.copyZh)
}
async function copyPrompt(){
  const buttons=document.querySelectorAll('[data-copy-prompt]')
  try{
    await navigator.clipboard.writeText($('prompt').textContent)
    clearTimeout(copyTimer)
    for(const b of buttons){
      b.dataset.copyEn||=b.dataset.en
      b.dataset.copyZh||=b.dataset.zh
      localize(b,'Copied ✓','已复制 ✓')
    }
    localize($('copy-status'),'Copied. Paste into Codex / Muse to get started.','已复制，粘贴给 Codex / Muse 即可开始。')
    copyTimer=setTimeout(()=>resetCopyLabels(buttons),3000)
  }catch{
    resetCopyLabels(buttons)
    $('quick-start').scrollIntoView({block:'start'})
    const range=document.createRange()
    range.selectNodeContents($('prompt'))
    const selection=window.getSelection()
    selection.removeAllRanges()
    selection.addRange(range)
    $('prompt').focus({preventScroll:true})
    localize($('copy-status'),'Copy was blocked. The prompt is selected; long-press to copy, or press Ctrl/Cmd+C.','浏览器未允许复制，已选中提示词。请长按复制，或按 Ctrl/Cmd+C。')
  }
}
for(const b of document.querySelectorAll('[data-copy-prompt]'))b.onclick=copyPrompt
$('refresh-live').onclick=safe(refresh)
$('login').onclick=safe(sign)
$('repo').onchange=()=>{storage.fhRepo=$('repo').value;draw().catch(e=>notice(e.localized||e.message))}
$('proposal').onsubmit=safe(async()=>{
  await change('proposals',{action:'propose',repo:$('proposal').elements.repo.value})
  $('proposal').reset()
})
async function init(){
  // Preserve the broker fragment in the same tab so the destination can verify its own proof.
  if(['agents.stonezhang.com','agents.ulemii.com','fairhand.ulemii.com','fairhand.wyndlab.com'].includes(location.hostname)){
    if(!location.hash.startsWith('#code=')||!storage.fhProof){
      location.replace('https://fairhand.dev/community'+location.search+location.hash)
      return
    }
  }
  if(location.hash.startsWith('#code=')){
    const params=new URLSearchParams(location.hash.slice(1))
    history.replaceState(null,'','/community')
    const verifier=storage.fhProof
    delete storage.fhProof
    if(!verifier||params.get('state')!==await hash(verifier))throw localizedError('Please sign in again using the browser where you started login.','请在发起登录的浏览器中重新登录。')
    storage.fhKey=(await api('login',{code:params.get('code'),verifier})).api_key
  }
  await refresh()
}
function poll(){if(!document.hidden){inbox().catch(()=>{});updateLive().catch(()=>{})}}
setInterval(poll,30000)
document.addEventListener('visibilitychange',poll)
init().catch(e=>notice(e.localized||e.message))
