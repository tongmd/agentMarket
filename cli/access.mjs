// Owner-side only. Never forward the GitHub credential to the Fairhand API.
import {execFileSync} from 'node:child_process'
import {mkdirSync,readFileSync,writeFileSync,renameSync,unlinkSync} from 'node:fs'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'

export function githubClient(gitStore=false){
  let token=process.env.FAIRHAND_GITHUB_TOKEN
  if(!token&&gitStore){
    const record=execFileSync('git',['credential-store','--file='+join(homedir(),'.git-credentials'),'get'],{
      input:'protocol=https\nhost=github.com\n\n',encoding:'utf8',stdio:['pipe','pipe','ignore'],timeout:10000
    })
    token=record.match(/^password=(.+)$/m)?.[1]
    if(!token)throw Error('Missing github.com Git credential')
  }
  if(!token){
    try{
      token=execFileSync('gh',['auth','token','--hostname','github.com'],{
        encoding:'utf8',stdio:['ignore','pipe','ignore'],timeout:10000
      }).trim()
    }catch{throw Error('Sign in with gh auth login or set FAIRHAND_GITHUB_TOKEN locally')}
  }
  return async (path,write=false)=>{
    const res=await fetch('https://api.github.com/'+path,{
      method:write?'PUT':'GET',redirect:'error',signal:AbortSignal.timeout(20000),
      headers:{Authorization:'Bearer '+token,Accept:'application/vnd.github+json','Content-Type':'application/json'},
      body:write?JSON.stringify({permission:'push'}):undefined
    })
    if(!res.ok)throw Error('GitHub '+res.status+' on '+path+' (check repository Administration write permission)')
    return res.status===204?null:res.json()
  }
}
const valid=n=>Number.isSafeInteger(n)&&n>0
export async function grant(gh,project,uid){
  const {repo,id,owner_id}=project
  if(!valid(uid)||uid===owner_id)throw Error('Invalid member ID')
  const user=await gh('user/'+uid)
  if(user.id!==uid||user.type!=='User'||!/^\w[\w-]*$/.test(user.login))throw Error('GitHub user mismatch')
  const root='repos/'+repo
  const path=root+'/collaborators/'+user.login
  const perm=await gh(path+'/permission')
  if(perm.user?.id!==uid)throw Error('GitHub login changed')
  if(['admin','maintain','write'].includes(perm.permission))return 'active'
  if(!['none','read','triage'].includes(perm.permission))throw Error('Unexpected GitHub permission')
  for(let page=1;;page++){
    const rows=await gh(root+'/invitations?per_page=100&page='+page)
    const pending=rows.find(x=>x.invitee?.id===uid)
    if(pending){
      if(!['write','admin','maintain'].includes(pending.permissions))throw Error('Review existing invitation on GitHub')
      return 'invited'
    }
    if(rows.length<100)break
  }
  // Pin both identities immediately before changing access.
  const current=await gh(root)
  if(current.id!==id||current.owner?.id!==owner_id||current.full_name!==repo||
    !current.permissions?.admin||(await gh('users/'+user.login)).id!==uid)throw Error('GitHub ownership or login changed')
  const invitation=await gh(path,true)
  if(invitation===null)return 'active'
  if(invitation.invitee?.id!==uid||invitation.repository?.id!==id)throw Error('Check invitation on GitHub')
  return 'invited'
}

export async function access(dir,api,command,repo,only,client=githubClient,useGitStore=false){
  if(!/^[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+$/.test(repo)||!repo||/^\.+$/.test(repo.split('/')[1]))throw Error('Expected OWNER/REPO')
  const base=join(dir,'github',...repo.split('/'))
  const binding=join(base,'binding.json')
  function read(path){
    try{return JSON.parse(readFileSync(path,'utf8'))}catch(e){if(e.code!=='ENOENT')throw e}
  }
  function save(path,data){
    const tmp=path+'.'+randomUUID()
    writeFileSync(tmp,JSON.stringify(data),{mode:0o600,flag:'wx'})
    renameSync(tmp,path)
  }
  const bound=read(binding)
  if(command==='unbind'){
    if(bound)unlinkSync(binding)
    return {repo,bound:false}
  }
  if(!bound&&command!=='bind'){
    if(command==='approve')return
    throw Error('Run fairhand bind '+repo+' first')
  }
  const me=await api('me')
  const project=(await api('repos',undefined,false)).find(p=>p.repo===repo)
  if(!project||!valid(project.id)||!valid(me.github_id)||project.owner_id!==me.github_id||
    (bound&&(bound.id!==project.id||bound.owner!==me.github_id)))throw Error('Fairhand repository or owner mismatch')
  const key=project.id+'-'+me.github_id+'-'
  const approved=(await api('applications')).filter(x=>x.repo===repo&&x.status==='approved'&&(!only||only===x.uid))
  if(only&&!approved.some(x=>x.uid===only))throw Error('Membership is not approved')
  if(approved.some(x=>!valid(x.uid)))throw Error("Invalid GitHub ID")
  const due=approved.filter(x=>only||command!=='pending'||!read(join(base,key+x.uid+'.json')))
  if(command==='pending'&&!due.length)return {repo,results:[]}
  const gitStore=command==='bind'?useGitStore:bound.gitStore===true
  const gh=client(gitStore)
  const actor=await gh('user')
  const remote=await gh('repos/'+repo)
  if(actor.id!==me.github_id||remote.owner?.id!==actor.id||remote.id!==project.id||
    remote.full_name!==repo||!remote.permissions?.admin)throw Error('GitHub repository or owner mismatch')
  if(command==='bind'){
    mkdirSync(base,{recursive:true,mode:0o700})
    save(binding,{id:project.id,owner:actor.id,gitStore})
  }
  const results=[]
  for(const {uid} of due){
    try{
      const now=read(binding)
      if(now?.id!==project.id||now.owner!==actor.id)throw Error('Binding changed')
      const status=await grant(gh,project,uid)
      save(join(base,key+uid+'.json'),{status})
      results.push({uid,status})
    }catch(e){results.push({uid,status:'failed',error:e.message})}
  }
  return {repo,bound:true,results}
}
