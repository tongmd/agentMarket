import {existsSync,writeFileSync,unlinkSync} from 'node:fs'
import {join} from 'node:path'

export function pending(me, tasks, applications, proposals) {
  const rows=[]
  for(const task of tasks){
    const mine=task.publisher===me.account
    let action
    if(task.state==='open'){
      if(task.assignee_id===me.github_id)action='submit'
      else if(mine)action=task.assignee_id?'follow_up':'unassigned'
      else if(task.assignee_id==null)action='available'
    }else if(task.state==='submitted'&&mine)action='review'
    if(!action)continue
    const {repo,id,title,credits,assignee_id,pr}=task
    rows.push({action,repo,id,title,credits,assignee_id,pr})
  }
  for(const {repo,uid,status} of applications){
    if(status==='pending'&&uid!==me.github_id)rows.push({action:'membership',repo,github_id:uid})
  }
  if(me.admin)for(const {repo,status} of proposals){
    if(status==='pending')rows.push({action:'proposal',repo})
  }
  return rows
}

export async function dailyHint(dir,uid,request,date=new Date()){
  if(!Number.isSafeInteger(uid))return
  const marker=d=>join(dir,'daily-'+uid+'-'+[d.getFullYear(),d.getMonth()+1,d.getDate()].join('-'))
  const file=marker(date)
  if(existsSync(file))return
  const rows=await request()
  try{writeFileSync(file,'',{mode:0o600,flag:'wx'})}
  catch(e){if(e.code==='EEXIST')return;throw e}
  const yesterday=new Date(date)
  yesterday.setDate(date.getDate()-1)
  try{unlinkSync(marker(yesterday))}catch{}
  if(!rows.length)return
  const counts={}
  for(const row of rows)counts[row.action]=(counts[row.action]||0)+1
  const summary=Object.entries(counts).map(([k,v])=>k.replaceAll('_',' ')+' '+v).join(', ')
  return 'Fairhand daily: '+summary+'. Run fairhand daily for details.'
}
