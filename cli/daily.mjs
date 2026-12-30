export function pending(me, tasks, applications, proposals) {
  const rows=[]
  for(const task of tasks){
    const mine=task.publisher===me.account
    let action
    if(task.state==='open'){
      if(task.assignee_id===me.github_id)action='submit'
      else if(mine)action=task.assignee_id?'follow_up':'unassigned'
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
