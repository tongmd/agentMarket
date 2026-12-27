#!/usr/bin/env node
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
const base='https://agents.stonezhang.com/api/github/'
const dir=join(homedir(),'.config','fairhand'), file=join(dir,'login.json')
const args=process.argv.slice(2), json=args.includes('--json')
const [cmd,a,b,...rest]=args.filter(x=>x!=='--json')
const print=x=>console.log(JSON.stringify(x,null,json?0:2))
function config(){
  try{return JSON.parse(readFileSync(file,'utf8'))}
  catch(e){if(e.code!=='ENOENT')throw e}
}
async function api(path,body,auth=true){
  const headers={'Content-Type':'application/json'}
  if(auth){
    if(!config()?.api_key)throw Error('Run fairhand login first')
    headers.Authorization='Bearer '+config().api_key
  }
  const res=await fetch(base+path,{headers,method:body?'POST':'GET',body:JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(30000)})
  const data=await res.json()
  if(!res.ok)throw Error(typeof data.detail==='string'?data.detail:'Request failed ('+res.status+')')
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
  print({github_id:result.github_id,account:result.actor.id})
}
async function list(){
  const projects=await api('repos',undefined,false)
  projects.sort((x,y)=>x.repo.localeCompare(y.repo))
  if(json)print(projects.map(project=>({...project,fairhand:true})))
  else for(const project of projects)console.log(project.repo+'\tFairhand')
}
async function contributions(){
  const authors=new Map(), tasks=new Set(), pulls=new Set()
  for(const job of await api('tasks')){
    if(job.state!=='paid'||!job.merge_sha)continue
    const pr=job.repo_id+'#'+job.pr
    if(tasks.has(job.id)||pulls.has(pr))continue
    tasks.add(job.id)
    pulls.add(pr)
    const row=authors.get(job.author)??{github_id:job.author,prs:0,credits:0n}
    row.prs++
    row.credits+=BigInt(job.credits)
    authors.set(job.author,row)
  }
  const rows=[...authors.values()].sort((x,y)=>
    x.credits===y.credits?x.github_id-y.github_id:x.credits>y.credits?-1:1)
  if(json)return print(rows.map(row=>({...row,credits:row.credits.toString()})))
  if(!rows.length)return console.log('No paid, merged PRs in your visible Fairhand tasks.')
  console.log('GitHub ID\tMerged PRs\tCredits')
  for(const row of rows)console.log([row.github_id,row.prs,row.credits].join('\t'))
}
async function run(){
  switch(cmd){
    case '--version':case '-v':return console.log(JSON.parse(readFileSync(new URL('./package.json',import.meta.url),'utf8')).version)
    case 'login':return login()
    case 'logout':if(config()){await api('logout',{});unlinkSync(file)}return
    case 'list':return list()
    case 'contributions':return contributions()
    case 'propose':case 'accept':case 'decline':return print(await api('proposals',{repo:a,action:cmd}))
    case 'proposals':case 'me':case 'applications':case 'tasks':return print(await api(cmd))
    case 'join':case 'approve':case 'deny':return print(await api('membership',{repo:a,action:cmd,github_id:cmd==='join'?undefined:Number(b)}))
    case 'publish':{
      const request_id=process.env.FAIRHAND_REQUEST_ID||randomUUID()
      console.error('Retry with FAIRHAND_REQUEST_ID='+request_id)
      return print(await api('tasks',{repo:a,credits:Number(b),title:rest.join(' '),request_id}))
    }
    case 'submit':case 'verify':case 'reject':case 'cancel':
      if(!/^fh_[a-f0-9]{32}$/.test(a))throw Error('Expected task ID')
      return print(await api('tasks/'+a,{action:cmd,...(cmd==='submit'?{pr:Number(b)}:{sha:b})}))
    default:console.log('fairhand login [--no-browser] | logout | me\n'+
      'fairhand list [--json]  Show approved Fairhand community projects only\n'+
      'fairhand contributions [--json]  Show paid, merged PRs and credits by GitHub ID\n'+
      'fairhand propose OWNER/REPO | proposals | accept|decline OWNER/REPO\n'+
      'fairhand join OWNER/REPO | applications | approve|deny OWNER/REPO GITHUB_ID\n'+
      'fairhand tasks | publish OWNER/REPO CREDITS TITLE | submit TASK PR_NUMBER\n'+
      'fairhand verify|reject TASK HEAD_SHA | cancel TASK')
  }
}
run().catch(e=>{console.error(e.message);process.exitCode=1})
