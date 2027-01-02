#!/usr/bin/env node
import {skill} from './skill.mjs'
import {setup, ensureSetup} from './setup.mjs'
import {pending,dailyHint} from './daily.mjs'
import {access} from './access.mjs'
import {interactive, isLocalInstall, autoUpdate, upgradeNow} from './updates.mjs'
import {firstNotice, fetchBrief, formatBriefText, runHook} from './hook.mjs'
import * as http from 'node:http'
import {createHash,randomBytes,randomUUID} from 'node:crypto'
import {spawn} from 'node:child_process'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {mkdirSync,readFileSync,writeFileSync,renameSync,unlinkSync} from 'node:fs'

// Use the same HTTPS proxy and NO_PROXY configuration as npm when available.
if(process.env.NODE_USE_ENV_PROXY===undefined&&(process.env.HTTPS_PROXY||process.env.https_proxy)){
  http.setGlobalProxyFromEnv?.()
}
const base='https://fairhand.dev/api/github/'
const dir=join(homedir(),'.config','fairhand'), file=join(dir,'login.json')
const args=process.argv.slice(2), json=args.includes('--json')
const [cmd,a,b,...rest]=args.filter(x=>x!=='--json')
const pkgVersion=()=>JSON.parse(readFileSync(new URL('./package.json',import.meta.url),'utf8')).version
const localInstall=isLocalInstall(import.meta.url)
const print=x=>console.log(JSON.stringify(x,null,json?0:2))
function config(){
  try{return JSON.parse(readFileSync(file,'utf8'))}
  catch(e){if(e.code!=='ENOENT')throw e}
}
async function api(path,body,auth=true,timeout=30000){
  const headers={'Content-Type':'application/json'}
  if(auth){
    if(!config()?.api_key)throw Error('Run fairhand login first')
    headers['X-Fairhand-Source']=cmd==='hook'||cmd==='codex-notify'?'hook':'cli'
    headers.Authorization='Bearer '+config().api_key
  }
  const res=await fetch(base+path,{headers,method:body?'POST':'GET',body:JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(timeout)})
  if(res.status===404&&path==='contributions'){
    const err=Error('This Fairhand server does not support project contributions yet. Update the server or try again later.')
    err.status=404
    throw err
  }
  if(res.status===404&&(path==='messages'||path.startsWith('messages?')||path.startsWith('messages/'))){
    const err=Error('This Fairhand server does not support direct messages yet. Update the server or try again later.')
    err.status=404
    throw err
  }
  const data=await res.json()
  if(!res.ok){
    const err=Error(typeof data.detail==='string'?data.detail:'Request failed ('+res.status+')')
    err.status=res.status
    throw err
  }
  return data
}
async function login(){
  const verifier=randomBytes(32).toString('hex')
  const state=createHash('sha256').update(verifier).digest('hex')
  const url='https://app.ulemii.com/auth/github?next=%2Ffairhand&challenge='+state
  const code=await new Promise((resolve,reject)=>{
    const server=http.createServer((req,res)=>{
      const u=new URL(req.url,'http://127.0.0.1:19638')
      const code=u.searchParams.get('code')
      if(req.method!=='GET'||req.headers.host!=='127.0.0.1:19638'||u.pathname!=='/callback'||u.searchParams.get('state')!==state||!code||!/^[0-9a-f]{64}$/.test(code)){
        res.writeHead(400).end('Invalid callback')
        return
      }
      res.writeHead(200,{'Content-Type':'text/plain','Cache-Control':'no-store','Connection':'close'}).end('Return to your Fairhand terminal.')
      clearTimeout(timer)
      server.close()
      resolve(code)
    })
    const timer=setTimeout(()=>{server.close();reject(Error('Login timed out'))},300000)
    server.on('error',e=>{clearTimeout(timer);reject(e)})
    server.listen(19638,'127.0.0.1',()=>{
      console.error('Sign in with GitHub on this computer\n'+url)
      if(!args.includes('--no-browser')){
        const app=process.platform==='darwin'?'open':process.platform==='win32'?'rundll32.exe':'xdg-open'
        spawn(app,app==='rundll32.exe'?['url.dll,FileProtocolHandler',url]:[url],{stdio:'ignore',detached:true}).on('error',()=>{}).unref()
      }
    })
  })
  const result=await api('login',{code,verifier},false)
  mkdirSync(dir,{recursive:true,mode:0o700})
  const tmp=file+'.'+randomUUID()
  writeFileSync(tmp,JSON.stringify(result),{flag:'wx',mode:0o600})
  renameSync(tmp,file)
  try{ensureSetup(dir,pkgVersion())}catch{}
  print({github_id:result.github_id,account:result.actor.id})
}
async function canon(){
  const {token,owner}=await api('suite/canon',{})
  if(!/^fhc_[A-Za-z0-9_-]{43}$/.test(token)||owner!=='github-'+config().github_id)throw Error('Unexpected Canon account')
  const tokenFile=join(dir,'canon-'+config().github_id+'.token')
  const tmp=tokenFile+'.'+randomUUID()
  writeFileSync(tmp,token,{flag:'wx',mode:0o600})
  renameSync(tmp,tokenFile)
  const url=base+'suite/canon'
  print({CANON_URL:url,CANON_OWNER:owner,CANON_TOKEN_FILE:tokenFile,mcp:url+'/mcp'})
}
async function list(){
  const projects=await api('repos',undefined,false)
  projects.sort((x,y)=>x.repo.localeCompare(y.repo))
  if(json)print(projects.map(project=>({...project,fairhand:true})))
  else for(const project of projects)console.log(project.repo+'\tFairhand')
}
function controlPercent(points,total,display=false){
  const n=BigInt(points), d=BigInt(total)
  if(n<0n||n>d)throw Error('Invalid project contribution totals')
  if(!d)return display?'0.00%':'0'
  // Round directly from the exact share for both the table and JSON.
  const digits=display?2:6, scale=10n**BigInt(digits)
  const scaled=(n*100n*scale+d/2n)/d
  const percent=String(scaled/scale)+'.'+(scaled%scale).toString().padStart(digits,'0')
  if(!display)return percent.replace(/0+$/,'').replace(/\.$/,'')
  if(n>0n&&scaled===0n)return '<0.01%'
  if(n<d&&scaled===100n*scale)return '>99.99%'
  return percent+'%'
}
async function contributions(repo){
  if(b||repo&&!/^[\w.-]+\/[\w.-]+$/.test(repo))throw Error('Usage: fairhand contributions [OWNER/REPO] [--json]')
  const rows=(await api('contributions'))
    .filter(row=>!repo||row.repo.toLowerCase()===repo.toLowerCase())
    .map(row=>({...row,
      control_percent:controlPercent(row.points,row.project_points,!json),
      can_publish:BigInt(row.points)*10n>BigInt(row.project_points)*3n
    }))
    .sort((x,y)=>x.repo.localeCompare(y.repo)||
      (x.points===y.points?x.github_id-y.github_id:BigInt(x.points)>BigInt(y.points)?-1:1))
  if(json)return print(rows)
  if(!rows.length)return console.log('No visible contributions for '+(repo||'your Fairhand projects')+'.')
  console.log('Project\tGitHub ID\tPoints/Total\tControl\tVerified PRs\tPublish')
  for(const row of rows)console.log([row.repo,row.github_id,row.points+'/'+row.project_points,row.control_percent,row.prs,row.can_publish?'yes':'no'].join('\t'))
}
function memberId(id){
  if(!/^[1-9][0-9]*$/.test(id)||!Number.isSafeInteger(Number(id)))throw Error('Expected numeric GitHub ID')
  return Number(id)
}
async function availableTasks(repo){
  if(b||repo&&!/^[\w.-]+\/[\w.-]+$/.test(repo))throw Error('Usage: fairhand available [OWNER/REPO] [--json]')
  const data=await fetchBrief(api,15000)
  const filter=row=>!repo||row.repo.toLowerCase()===repo.toLowerCase()
  const rows=[
    ...data.assigned_tasks.filter(filter).map(row=>({...row,kind:'assigned'})),
    ...data.claimable_tasks.filter(filter).map(row=>({...row,kind:'available'}))
  ]
  if(json)return print(rows)
  if(!rows.length)return console.log('No available tasks in '+(repo||'your Fairhand projects')+'.')
  console.log('Status\tProject\tTask ID\tPoints\tTitle')
  for(const row of rows)console.log([row.kind,row.repo,row.id,row.credits,row.title].join('\t'))
}
async function sendMessage(){
  const raw=[a,b,...rest].filter(x=>x!==undefined)
  if(raw.length<3)throw Error('Usage: fairhand send OWNER/REPO GITHUB_ID [--task TASK_ID] MESSAGE')
  const repo=raw[0], recipient_id=memberId(raw[1])
  const tail=raw.slice(2)
  let task_id
  const idx=tail.indexOf('--task')
  if(idx>=0){
    task_id=tail[idx+1]
    if(!/^fh_[a-f0-9]{32}$/.test(task_id||''))throw Error('Expected task ID after --task')
    tail.splice(idx,2)
    if(tail.includes('--task'))throw Error('Specify one --task')
  }
  if(tail.some(x=>x.startsWith('--task=')))throw Error('Use --task TASK_ID')
  const body=tail.join(' ').trim()
  if(!body)throw Error('Message text is required')
  const request_id=process.env.FAIRHAND_REQUEST_ID||randomUUID()
  console.error('Retry with FAIRHAND_REQUEST_ID='+request_id)
  return print(await api('messages',{repo,recipient_id,body,request_id,task_id}))
}
async function listMessages(){
  const flags=[a,b,...rest].filter(x=>x!==undefined)
  const unread=!flags.includes('--all')
  let repo
  const rIdx=flags.indexOf('--repo')
  if(rIdx>=0){
    repo=flags[rIdx+1]
    if(!repo||!/^[\w.-]+\/[\w.-]+$/.test(repo))throw Error('Expected OWNER/REPO after --repo')
  }
  const query=new URLSearchParams({unread:String(unread)})
  if(repo)query.set('repo',repo)
  const once=flags.indexOf('--codex-once')
  if(once>=0){
    const uid=config()?.github_id
    const ids=flags[once+1]?.split(',')
    if(!json||!unread||!Number.isSafeInteger(uid)||!ids?.length||ids.length>50||
       ids.some(id=>!/^msg_[a-f0-9]{32}$/.test(id)))throw Error('Expected unread Codex message IDs and --json')
    const rows=await api('messages?'+query)
    if(config()?.github_id!==uid)throw Error('Account changed')
    return print(rows.filter(row=>ids.includes(row.id)&&firstNotice(dir,uid,row)))
  }
  const rows=await api('messages?'+query)
  if(json)return print(rows)
  if(!rows.length)return console.log(unread?'No unread Fairhand messages.':'No Fairhand messages.')
  console.log('Message ID\tProject\tFrom\tTask\tMessage')
  for(const row of rows)console.log([row.id,row.repo,row.sender_id,row.task_id||'-',row.body.replace(/[\r\n\t]+/g,' ')].join('\t'))
}
async function assignments(){
  let seenInbox=new Set(), seenMessages=new Set()
  for(;;){
    try{
      const rows=await api('inbox')
      for(const row of rows)if(!seenInbox.has(row.id))print(row)
      seenInbox=new Set(rows.map(row=>row.id))
    }catch(e){console.error(e.message)}
    try{
      const msgs=await api('messages?unread=true')
      for(const msg of msgs)if(!seenMessages.has(msg.id))print({type:'message',...msg})
      seenMessages=new Set(msgs.map(msg=>msg.id))
    }catch(e){if(e.status!==404)console.error(e.message)}
    await new Promise(resolve=>setTimeout(resolve,60000))
  }
}
async function run(){
  switch(cmd){
    case '--version':case '-v':return console.log(pkgVersion())
    case 'login':return login()
    case 'canon':return canon()
    case 'logout':if(config()){await api('logout',{});unlinkSync(file)}return
    case 'list':return list()
    case 'contributions':return contributions(a)
    case 'available':case 'open':return availableTasks(a)
    case 'brief':{
      const data=await fetchBrief(api,15000)
      if(json)return print(data)
      const text=formatBriefText(data)
      return console.log(text||'No pending Fairhand messages, tasks, or approvals.')
    }
    case 'send':case 'msg':return sendMessage()
    case 'messages':return listMessages()
    case 'codex-notify':{
      const {watchCodex}=await import('./codex-notify.mjs')
      return watchCodex({dir,thread:a,uid:memberId(b),config,api})
    }
    case 'update':case 'upgrade':return print(await upgradeNow(dir,pkgVersion(),localInstall,{force:args.includes('--force')}))
    case 'setup':return print(setup(args.includes('--remove')?'remove':'install',{forceSkill:args.includes('--force')}))
    case 'hook':{
      const flags=[a,b,...rest].filter(x=>x!==undefined)
      const fIdx=flags.indexOf('--format')
      const format=fIdx>=0?flags[fIdx+1]:'codex'
      const out=await runHook({
        format,
        dir,
        cfg:config(),
        api,
        currentVersion:pkgVersion(),
        local:localInstall,
        noCache:flags.includes('--no-cache')
      })
      if(out)process.stdout.write(out+'\n')
      return
    }
    case 'propose':case 'accept':case 'decline':return print(await api('proposals',{repo:a,action:cmd}))
    case 'proposals':case 'me':case 'applications':case 'tasks':return print(await api(cmd))
    case 'watch':{
      const repos=[...new Set(args.slice(1).filter(x=>x!=='--json'))]
      if(!repos.length)throw Error('Expected one or more bound repositories')
      for(;;){
        for(const repo of repos){
          try{
            const report=await access(dir,api,'pending',repo)
            if(report.results.length)print(report)
          }catch(e){console.error(repo,e.message)}
        }
        await new Promise(resolve=>setTimeout(resolve,60000))
      }
    }
    case 'bind':case 'unbind':case 'sync':{
      const report=await access(dir,api,cmd==='sync'&&args.includes('--pending')?'pending':cmd,a,undefined,undefined,args.includes('--git-store'))
      if(report.results?.some(x=>x.status==='failed'))process.exitCode=1
      return print(report)
    }
    case 'approve':{
      if(!Number.isSafeInteger(Number(b))||Number(b)<=0)throw Error('Expected GitHub ID')
      const result=await api('membership',{repo:a,action:cmd,github_id:Number(b)})
      try{
        const report=await access(dir,api,cmd,a,Number(b))
        if(report)result.github=report.results[0]
      }catch(e){result.github={status:'failed',error:e.message}}
      if(result.github?.status==='failed'){
        process.exitCode=1
        console.error('Fairhand approved. Retry GitHub with fairhand sync '+a)
      }
      return print(result)
    }
    case 'join':case 'deny':return print(await api('membership',{repo:a,action:cmd,github_id:cmd==='join'?undefined:Number(b)}))
    case 'daily':{
      const rows=await Promise.all(['me','tasks','applications','proposals'].map(k=>api(k)))
      return print(pending(...rows))
    }
    case 'skill':return print(skill(a,undefined,{force:args.includes('--force')}))
    case 'online':case 'presence':{
      if(b||a&&!/^[\w.-]+\/[\w.-]+$/.test(a))throw Error('Usage: fairhand online [OWNER/REPO] [--json]')
      const data=await api('presence'+(a?'?repo='+encodeURIComponent(a):''))
      if(json)return print(data)
      console.log(data.online_count+' online, '+data.offline_count+' offline')
      for(const row of data.members){
        console.log([row.status,'#'+row.github_id,'last seen '+(row.last_seen_at||'unknown'),row.repos?.join(', ')].filter(Boolean).join('  '))
      }
      return
    }
    case 'heartbeat':case 'ping':{
      if(a)throw Error('Usage: fairhand heartbeat [--json]')
      const data=await api('heartbeat',{})
      if(json)return print(data)
      return console.log('#'+data.github_id+' online  last seen '+data.last_seen_at)
    }
    case 'members':case 'match':{
      if(!a||(cmd==='match'&&!b))throw Error('Expected OWNER/REPO and at least one tag for match')
      const query=new URLSearchParams({repo:a,tags:[b,...rest].filter(Boolean).join(',')})
      return print(await api('members?'+query))
    }
    case 'tag':case 'untag':{
      if(!rest.length)throw Error('Expected OWNER/REPO GITHUB_ID TAG ...')
      return print(await api('tags',{repo:a,github_id:memberId(b),action:cmd==='tag'?'add':'remove',tags:rest.flatMap(t=>t.split(','))}))
    }
    case 'inbox':return a==='--watch'?assignments():print(await api('inbox'))
    case 'read':{
      const message=/^msg_[a-f0-9]{32}$/.test(a)
      if(!message&&!/^[a-f0-9]{32}$/.test(a))throw Error('Expected notification or message ID')
      const result=await api((message?'messages/':'inbox/')+a+'/read',{})
      // A cached brief can still contain the unread item after the server acknowledges it.
      try{unlinkSync(join(dir,'brief-cache.json'))}catch{ /* Cache removal is best effort. */ }
      return print(result)
    }
    case 'assign':case 'unassign':
      if(!/^fh_[a-f0-9]{32}$/.test(a))throw Error('Expected task ID')
      return print(await api('tasks/'+a+'/assignment',{assignee_id:cmd==='assign'?memberId(b):null}))
    case 'publish':{
      const index=rest.indexOf('--to')
      let assignee_id
      if(index>=0){
        assignee_id=memberId(rest[index+1])
        rest.splice(index,2)
        if(rest.includes('--to'))throw Error('Choose one assignee')
      }
      if(rest.some(x=>x.startsWith('--to=')))throw Error('Use --to GITHUB_ID')
      const request_id=process.env.FAIRHAND_REQUEST_ID||randomUUID()
      console.error('Retry with FAIRHAND_REQUEST_ID='+request_id)
      return print(await api('tasks',{repo:a,credits:Number(b),title:rest.join(' '),request_id,assignee_id}))
    }
    case 'submit':case 'verify':case 'reject':case 'cancel':
      if(!/^fh_[a-f0-9]{32}$/.test(a))throw Error('Expected task ID')
      return print(await api('tasks/'+a,{action:cmd,...(cmd==='submit'?{pr:Number(b)}:{sha:b})}))
    default:console.log('fairhand login [--no-browser] | logout | me | canon\n'+
      'fairhand list [--json]  Show approved Fairhand community projects only\n'+
      'fairhand available [OWNER/REPO] [--json]  Show assigned and open claimable tasks\n'+
      'fairhand send OWNER/REPO GITHUB_ID [--task TASK_ID] MESSAGE  Message a project teammate\n'+
      'fairhand codex-notify THREAD_UUID GITHUB_ID  Watch for new DMs in a Codex thread\n'+
      'fairhand messages [--all] [--repo OWNER/REPO] [--json]  Read incoming teammate messages\n'+
      'fairhand brief [--json]  Show unread messages, open claimable tasks and pending reviews\n'+
      'fairhand update | setup [--remove] | hook --format codex|antigravity|claude\n'+
      'fairhand contributions [OWNER/REPO] [--json]  Show project points, control and scored PRs by GitHub ID\n'+
      'fairhand propose OWNER/REPO | proposals | accept|decline OWNER/REPO\n'+
      'fairhand join OWNER/REPO | applications | approve|deny OWNER/REPO GITHUB_ID\n'+
      'fairhand bind OWNER/REPO (invite approved members with write access) | sync OWNER/REPO [--pending] | unbind OWNER/REPO\n'+
      'fairhand watch OWNER/REPO [OWNER/REPO ...]  Check bound projects for new approvals every minute\n'+
      'fairhand daily [--json] | skill install|remove\n'+
      'fairhand online [OWNER/REPO] [--json] | heartbeat [--json]\n'+
      'fairhand members OWNER/REPO | match OWNER/REPO TAG ... [--json]\n'+
      'fairhand tag|untag OWNER/REPO GITHUB_ID TAG ...\n'+
      'fairhand assign TASK GITHUB_ID | unassign TASK | inbox [--watch] | read NOTIFICATION_OR_MSG_ID\n'+
      'fairhand tasks | publish OWNER/REPO POINTS [--to GITHUB_ID] TITLE | submit TASK PR_NUMBER\n'+
      'fairhand verify|reject TASK HEAD_SHA | cancel TASK')
  }
}
function notify(){
  if(['codex-notify','hook','update','upgrade','setup','skill','--version','-v'].includes(cmd))return
  if(!interactive(args,process.env,process.stdout,process.stderr))return
  autoUpdate(dir,pkgVersion(),localInstall).then(result=>{
    if(result?.message)console.error(result.message)
  }).catch(()=>{})
}
if(!['codex-notify','hook','setup','skill','logout','--version','-v'].includes(cmd)){
  try{ensureSetup(dir,pkgVersion())}catch{}
}
notify()
if(cmd==='watch'||(cmd==='inbox'&&a==='--watch'))setInterval(notify,24*3600000).unref()
function reminders(){
  if(json||!process.stderr.isTTY||!process.stdout.isTTY||process.env.CI||
     process.env.FAIRHAND_REMINDERS==='0'||['--version','-v','logout','skill','setup','hook','update','upgrade','daily','inbox','brief','messages','available','open'].includes(cmd))return
  const uid=config()?.github_id
  if(!uid)return
  dailyHint(dir,uid,async()=>{
    const rows=await Promise.all(['me','tasks','applications','proposals'].map(k=>api(k,undefined,true,2500)))
    return pending(...rows)
  }).then(message=>{if(message)console.error(message)}).catch(()=>{})
  api('inbox',undefined,true,2000).then(rows=>{
    if(rows.length)console.error('Fairhand: '+rows.length+' unread task assignment(s). Run fairhand inbox')
  }).catch(()=>{})
}
if(cmd==='watch'){
  reminders()
  setInterval(reminders,3600000).unref()
}
run().then(()=>{if(cmd!=='watch')reminders()}).catch(e=>{console.error(e.message);process.exitCode=1})
