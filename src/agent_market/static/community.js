'use strict'
const $=id=>document.getElementById(id)
const storage=sessionStorage
const hex=b=>Array.from(new Uint8Array(b),v=>v.toString(16).padStart(2,'0')).join('')
const hash=async s=>hex(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(s)))
let me,projects=[],jobs=[],apps=[],proposals=[],contributions=[]
function el(root,tag,text='',cls=''){
  const node=document.createElement(tag)
  node.textContent=text
  node.className=cls
  root.append(node)
  return node
}
function notice(text){
  $('message').textContent=text
  $('message').hidden=!text
  if(text)$('message').scrollIntoView({block:'nearest'})
}
async function api(path,body){
  const headers={'Content-Type':'application/json'}
  if(storage.fhKey)headers.Authorization='Bearer '+storage.fhKey
  const r=await fetch('/api/github/'+path,{method:body?'POST':'GET',headers,body:JSON.stringify(body),redirect:'error'})
  const v=await r.json()
  if(!r.ok){
    if(r.status===401)delete storage.fhKey
    throw Error(typeof v.detail==='string'?v.detail:'请求失败，请检查输入后重试。')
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
    try{notice('');await fn()}catch(err){notice(err.message)}finally{node.disabled=false}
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
  notice('已保存。')
}
function share(points,total){
  if(!total)return '未分配'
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
  el(root,'h2','项目控制权')
  el(root,'p','项目共 '+total+' 积分 · 我的积分 '+mine+' · 我的控制权 '+share(mine,total))
  for(const r of rows){
    const item=el(root,'div','','row')
    link(item,'https://api.github.com/user/'+r.github_id,'GitHub ID '+r.github_id)
    el(item,'span',r.points+' 积分 · '+r.prs+' 个已计分的任务 PR · 控制权 '+share(r.points,total))
  }
  return {mine,total}
}
function draw(){
  const repo=$('repo').value, box=$('detail'), tasks=$('tasks')
  const owner=projects.find(p=>p.repo===repo)?.owner_id
  const isOwner=me&&me.github_id===owner
  const own=apps.find(r=>r.repo===repo&&r.uid===me?.github_id)
  const member=isOwner||own?.status==='approved'
  box.replaceChildren()
  tasks.replaceChildren()
  tasks.hidden=!member
  const row=el(box,'div','','row')
  link(row,'https://github.com/'+repo,repo)
  if(!me)return
  if(!member){
    if(own?.status==='pending')el(row,'span','等待负责人审批')
    else button(row,own?'重新申请':'申请加入',()=>change('membership',{repo,action:'join'}),true)
    return
  }
  el(row,'span',isOwner?'项目负责人':'社区成员')
  if(isOwner){
    for(const r of apps.filter(x=>x.repo===repo&&x.status==='pending')){
      const item=el(tasks,'article','','row')
      link(item,'https://api.github.com/user/'+r.uid,'GitHub ID '+r.uid)
      for(const [label,action] of [['通过','approve'],['拒绝','deny']])
        button(item,label,()=>change('membership',{repo,action,github_id:r.uid}),action==='approve')
    }
  }
  const {mine,total}=showContributions(tasks,repo)
  el(tasks,'p',total===0n?'项目尚无积分，仅仓库负责人可以发布任务。':'项目控制权超过 30% 才能发布任务，仓库负责人也适用此规则。')
  if(total===0n?isOwner:mine*10n>total*3n){
    el(tasks,'p','发布任务无需余额，也不会扣除积分。')
    const form=el(tasks,'form','','row')
    const title=el(form,'input'),score=el(form,'input')
    title.placeholder='任务目标及验收条件'
    title.required=true
    score.type='number'
    score.min=1
    score.required=true
    score.placeholder='任务积分，例如 10、50 或 90'
    const submit=el(form,'button','发布任务','primary')
    const request_id=crypto.randomUUID()
    form.onsubmit=safe(async()=>{
      submit.disabled=true
      try{await change('tasks',{repo,title:title.value,credits:Number(score.value),request_id})}
      finally{submit.disabled=false}
    })
  }
  el(tasks,'h2','项目任务')
  const rows=jobs.filter(j=>j.repo===repo)
  if(!rows.length)el(tasks,'p','暂无任务。')
  for(const j of rows){
    const item=el(tasks,'article')
    el(item,'h3',j.title)
    el(item,'p',j.credits+' 积分 · '+({credited:'已计分',cancelled:'已取消',open:'开放提交',submitted:'待验收'})[j.state])
    const actions=el(item,'div','','row')
    if(j.pr){
      link(actions,'https://github.com/'+repo+'/pull/'+j.pr,'PR #'+j.pr)
      link(actions,'https://github.com/'+repo+'/commit/'+j.sha,j.sha.slice(0,12))
    }
    const action=(a,extra={})=>change('tasks/'+j.id,{action:a,...extra})
    const publisher=j.publisher===me.account
    if(publisher&&j.state==='submitted'){
      button(actions,'验收并计分',()=>{if(confirm('确认已审阅并合并此版本？验收通过后，PR 作者将获得 '+j.credits+' 积分。'))return action('verify',{sha:j.sha})},true)
      button(actions,'退回',()=>action('reject',{sha:j.sha}))
    }else if(publisher&&j.state==='open')button(actions,'取消任务',()=>action('cancel'))
    else if(!publisher&&(j.state==='open'||(j.state==='submitted'&&j.worker===me.account))){
      const pr=el(actions,'input')
      pr.placeholder='PR 编号'
      pr.type='number'
      pr.min=1
      button(actions,'提交 PR',()=>action('submit',{pr:Number(pr.value)}),true)
    }
  }
}
async function refresh(){
  projects=await api('repos')
  if(storage.fhKey){
    ;[me,apps,jobs,proposals,contributions]=await Promise.all(['me','applications','tasks','proposals','contributions'].map(k=>api(k)))
    $('intro').textContent='GitHub ID '+me.github_id
    $('login').textContent='退出登录'
  }
  $('proposal').hidden=!me
  $('repo').replaceChildren()
  for(const p of projects){
    const name=({'tongmd/agentMarket':'Fairhand','tongmd/ulemii':'Ulemii','tongmd/eidos':'Eidos','tongmd/bigsleep':'BigSleep'})[p.repo]||p.repo
    const opt=new Option(name,p.repo)
    $('repo').add(opt)
    if(storage.fhRepo===p.repo)opt.selected=true
  }
  draw()
  $('proposals').replaceChildren()
  for(const p of proposals){
    const row=el($('proposals'),'article','','row')
    link(row,'https://github.com/'+p.repo,p.repo)
    el(row,'span',({approved:'已通过',pending:'待审核',declined:'已拒绝'})[p.status])
    if(me.admin&&p.status==='pending')for(const [label,action] of [['通过','accept'],['拒绝','decline']])
      button(row,label,()=>change('proposals',{action,repo:p.repo}))
  }
}
$('login').onclick=safe(sign)
$('repo').onchange=()=>{storage.fhRepo=$('repo').value;draw()}
$('proposal').onsubmit=safe(async()=>{
  await change('proposals',{action:'propose',repo:$('proposal').elements.repo.value})
  $('proposal').reset()
})
async function init(){
  if(location.hash.startsWith('#code=')){
    const params=new URLSearchParams(location.hash.slice(1))
    history.replaceState(null,'','/community')
    const verifier=storage.fhProof
    delete storage.fhProof
    if(!verifier||params.get('state')!==await hash(verifier))throw Error('请在发起登录的浏览器中重新登录。')
    storage.fhKey=(await api('login',{code:params.get('code'),verifier})).api_key
  }
  await refresh()
}
init().catch(e=>{notice(e.message);if(!storage.fhKey)refresh().catch(()=>{})})
