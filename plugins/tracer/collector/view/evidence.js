// Bind every evidence link to the active attempt and, for merged ATIF, the benchmark step.
const caseView=(()=>{
  const panel=document.getElementById("caseEvidence"),filter=document.getElementById("caseFilter");
  const taskFilter=document.getElementById("caseTask"),skillFilter=document.getElementById("caseSkill");
  const t=(en,zh)=>getLang()==="zh"?zh:en;
  const label=key=>({
    passed:t("Passed","通过"),failed:t("Failed","未通过"),score_only:t("Score only","仅分数"),
    pending:t("Awaiting judgment","待判分"),unavailable:t("No valid judgment","无有效判定"),
    preparing:t("Preparing","准备中"),solving:t("Solving","求解中"),awaiting_verification:t("Awaiting verification","等待验证"),
    verifying:t("Verifying","验证中"),finalizing:t("Finalizing","等待提交"),interrupted:t("Interrupted","已中断"),
    manual:t("Manual","手动"),threshold:t("Context threshold","达到上下文阈值"),overflow:t("Overflow","上下文溢出"),unknown:t("Unknown","未知"),
    completed:t("Completed","执行完成"),"timed-out":t("Timed out","执行超时"),cancelled:t("Cancelled","已取消"),
    complete:t("Complete","完整"),partial:t("Partial","部分"),missing:t("Missing","缺失"),"not-produced":t("Not produced","未生成"),
    failures_only:t("Failures only","仅失败项"),unsupported:t("Not observed","未采集"),skipped:t("Skipped","已跳过"),error:t("Error","出错"),
    yes:t("Yes","是"),no:t("No","否"),not_applicable:t("N/A","不适用"),
    user:t("User","用户"),task:t("Task","题目"),workspace:t("Workspace","工作区"),builtin:t("Built in","内置"),
    plugin:t("Plugin","插件"),extension:t("Extension","扩展"),instruction:t("Instruction","指令"),mcp:"MCP",skill:"Skill",
    tool:t("Tool","工具"),subagent:t("Subagent","子 Agent"),configured:t("Configured","已配置"),enabled:t("Enabled","启用"),
    materialized:t("Delivered","已交付"),available:t("Available","可用"),discovered:t("Discovered","发现"),
    read:t("Read","读取"),loaded:t("Loaded","加载"),invoked:t("Invoked","调用"),finished:t("Finished","完成"),
    compaction:t("Compaction","上下文压缩"),tool_truncated:t("Tool output truncated","工具内容截断"),
    generation_truncated:t("Generation truncated","模型输出截断"),preview_clipped:t("Preview clipped","预览裁剪"),
    stop:t("Model stop","模型停止"),length:t("Length limit","长度上限"),toolUse:t("Tool call","工具调用"),
    excluded:t("Excluded","已排除"),invalid:t("Invalid","无效"),agent:t("Agent timeout","Agent 超时"),
    infrastructure:t("Infrastructure timeout","基础设施超时"),selected:t("Selected result","计入成绩"),
    history:t("Earlier attempt","历史尝试"),all:t("All outcomes","全部判定"),other:t("Other","其他"),
  })[key]||String(key??"—");
  let active="",revision="",pending=null,loaded,expanded=true,previous="",lastLang="",fetched="";
  const state=oc=>oc?.outcome||(oc?.live?"pending":oc?.success!=null?(oc.success?"passed":"failed"):oc?.reward!=null?"score_only":oc?"unavailable":"pending");
  function marker(oc){
    const value=state(oc);
    return value==="passed"?"":value==="failed"?"bad":value==="pending"?"warn":"none";
  }
  function badge(oc){
    const code=oc?.live&&!oc.outcome?oc.stage:state(oc),cls=code==="passed"?"ok":code==="failed"?"bad":
      code==="verifying"?"verify":code==="awaiting_verification"?"wait":oc?.live?"live":"neutral";
    return '<span class="case-tag '+cls+'">'+esc(label(code))+'</span>';
  }
  function clearFilters(){filter.value="all";taskFilter.value="";skillFilter.value="";}
  function matches(oc,traj=TRAJ){
    const task=taskFilter.value.trim().toLowerCase(),skill=skillFilter.value.trim().toLowerCase();
    return (!filter.value||filter.value==="all"||state(oc)===filter.value||oc?.live&&!oc.outcome&&oc.stage===filter.value)&&
      (!task||String(oc?.task_id??traceField(traj,"task_id")??"").toLowerCase().includes(task))&&
      (!skill||(oc?.skills||[]).some(name=>name.toLowerCase().includes(skill)));
  }
  // Keep heavy documents bounded but allow lookup across all attempt labels.
  function moreMatches(){
    if(!REWARDS?.length||REWARDS_EPOCH!==CUR_EPOCH||SNAP&&!SNAP.docs)return "";
    if(!taskFilter.value&&!skillFilter.value&&filter.value==="all")return "";
    const key=(task,attempt)=>JSON.stringify([task,attempt]);
    const shown=new Set(TRACES.map(t=>key(taskKeyOf(t),traceField(t.traj,"attempt_id"))));
    const buttons=[];
    for(const record of REWARDS){
      if(!record.attempt_id||(!record.live&&!record.outcome)||!matches(record)||shown.has(key(record.task_id,record.attempt_id)))continue;
      if(buttons.length===20){
        buttons.push('<div class="case-note">'+t("Refine the filter to see more matches.","还有更多匹配项，请缩小筛选范围。")+'</div>');
        break;
      }
      buttons.push('<button class="case-lookup" data-attempt="'+esc(record.attempt_id)+'" data-unit="'+esc(record.task_id)+'">'+
        esc(record.task_id)+' · '+esc(record.attempt_id.slice(0,8))+badge(record)+'</button>');
    }
    return buttons.length?'<div class="case-note">'+t("Other matching attempts","其他匹配的尝试")+'</div>'+buttons.join(""):"";
  }
  function stepFor(event){
    if(!event?.callId)return null;
    const list=(TRAJ?.steps||[]).filter(s=>(event.benchmarkStep==null||s.extra?.evaluation_step===event.benchmarkStep||
      TRAJ?.extra?.step_path==="steps/"+event.benchmarkStep)&&s.tool_calls?.some(c=>c.tool_call_id===event.callId));
    return list.length===1?list[0].step_id:null;
  }
  function jump(event){
    const id=stepFor(event);
    if(id==null)return event.callId?'<code>'+esc(event.callId)+'</code>':"";
    return '<button class="case-link" data-case-step="'+esc(id)+'">'+t("Step ","步骤 ")+esc(id)+' ↗</button>';
  }
  const chip=(name,value)=>'<span class="case-chip">'+esc(name)+' <b>'+esc(value)+'</b></span>';
  function checkGroup(item){
    if(!item)return "";
    const checks=(item.checks||[]).map(c=>'<details class="case-check"><summary>'+badge({outcome:c.status})+
      esc([c.group,c.id].filter(Boolean).join(" / "))+'</summary><div>'+esc(t("Verification record","正式验证记录"))+
      ' · '+esc(item.benchmarkStep||t("Overall","整题"))+' · '+esc(c.id)+(c.reasonCode?' · '+esc(c.reasonCode):"")+'</div></details>').join("");
    const rewards=(item.components||[]).map(c=>'<div class="case-score"><span>'+esc(c.name)+(c.primary?" · "+t("Primary","主项"):"")+
      '</span><b>'+esc(c.value)+'</b></div>').join("");
    const rule=item.rule==="submission-failure-zero"?t("Submission failure scored as zero","提交失败记零分"):
      item.threshold!=null?t("Pass threshold ≥ ","通过阈值 ≥ ")+item.threshold:"";
    const step=item.benchmarkStep;
    const first=step&&(TRAJ?.steps||[]).find(s=>s.extra?.evaluation_step===step);
    return '<article><div class="case-heading"><strong>'+esc(step||t("Verification","验证结果"))+'</strong>'+
      (first?'<button class="case-link" data-case-step="'+esc(first.step_id)+'">'+t("First step","定位首步")+' ↗</button>':"")+
      (step&&item.score!=null?chip(t("Score","得分"),item.score):"")+
      '<small>'+esc(label(item.coverage))+'</small></div>'+rewards+(rule?'<small>'+esc(rule)+'</small>':"")+
      (item.total?chip(t("Checks passed","检查通过"),item.passedCount+" / "+item.total):"")+checks+
      (!checks&&!rewards?'<small>'+t("No public breakdown","无可披露的分项")+'</small>':"")+'</article>';
  }
  function showResources(data){
    const items=data?.items||[],events=data?.events||[];
    const counts=(data?.inventory||[]).map(i=>chip(label(i.scope)+" · "+label(i.fact),i.count)).join("");
    const title='<div class="case-heading"><strong>'+t("Agent resources","Agent 资源")+'</strong><small>'+
      (data?.dropped?.events?t("Events dropped · ","事件丢弃 · ")+data.dropped.events+" · ":"")+
      t("Unknown means insufficient evidence. Reading a skill does not establish adherence.","未知表示观测不足。仅读取 Skill 无法判断是否遵循其指令。")+'</small></div>';
    const count=(type,fact)=>items.filter(item=>item.type===type&&item.facts?.[fact]==="yes").length;
    const summary='<div class="case-summary">'+["configured","discovered","read"].map(fact=>
      chip("Skill · "+label(fact),count("skill",fact)||label("unknown"))).join("")+
      chip(t("Enabled plugins","启用插件"),count("plugin","enabled")||label("unknown"))+'</div>';
    if(!items.length)return '<article>'+title+summary+(counts||'<small>'+t("No item-level observations","暂无逐项资源证据")+'</small>')+'</article>';
    const keys=["configured","enabled","materialized","available","discovered","read","loaded","invoked","finished"];
    const head='<tr><th>'+t("Name · source","名称 · 来源")+'</th>'+keys.map(k=>'<th>'+label(k)+'</th>').join("")+'<th>'+
      t("First use","首次使用")+'</th><th>'+t("Errors","失败")+'</th></tr>';
    const body=items.map(row=>{
      const relevant=(row.events||[]).map(n=>events[n]).filter(Boolean);
      const first=relevant.find(e=>e.status==="yes"&&["read","invoked"].includes(e.fact));
      const links=relevant.map(e=>'<span class="case-event">'+esc([e.benchmarkStep,label(e.fact),label(e.status)].filter(Boolean).join(" · "))+" "+jump(e)+'</span>').join("");
      const version=row.version?'<small title="'+esc(row.version.digest)+'">'+(row.version.granularity==="collection"?t("Tree ","集合 "):t("Item ","单项 "))+esc(row.version.digest.slice(0,10))+'</small>':"";
      return '<tr><td><details><summary>'+esc(row.name)+' · '+esc(label(row.scope))+'</summary>'+version+
        '<div>'+esc(label(row.type))+' · '+esc(label("configured"))+' '+esc(label(row.facts?.configured))+'</div>'+links+'</details></td>'+
        keys.map(k=>{const v=row.facts?.[k];return '<td class="'+(v==="yes"?"positive":v==="no"?"negative":"")+'">'+
          (v==="not_applicable"?"—":esc(label(v)))+(row.counts?.[k]>1?' × '+row.counts[k]:"")+'</td>';}).join("")+
        '<td>'+(first?jump(first)||label("unknown"):"—")+'</td><td>'+(row.lowerBound?"≥ ":"")+esc(row.errors)+'</td></tr>';
    }).join("");
    return '<article>'+title+summary+counts+'<div class="case-table"><table><thead>'+head+'</thead><tbody>'+body+'</tbody></table></div></article>';
  }
  function taskLabels(){
    const info=RUN_LABELS,agent=TRAJ?.agent;
    const labels=[["Benchmark",info.dataset||info.benchmark||info.basis?.benchmark],
      ["Agent",info.executor||agent?.name],[t("Model","模型"),agent?.model_name||info.modelName]];
    const row=labels.filter(([,v])=>typeof v==="string"&&v).map(([name,v])=>chip(name,v)).join("");
    return row?'<div class="case-summary case-info">'+row+'</div>':"";
  }
  function taskPrompt(text){
    if(text==null)return '<small>'+t("Prompt not disclosed","题面未披露")+'</small>';
    if(text.length<=260&&text.split("\n").length<=4)return '<pre>'+esc(text)+'</pre>';
    const intro=Array.from(text.trim().split(/\n\s*\n/u,1)[0]).slice(0,240).join("");
    return '<details class="case-prompt"><summary><span>'+esc(intro)+(intro.length<text.length?"…":"")+'</span>'+
      '<b>'+t("Show full task","展开完整题面")+'</b><b>'+t("Collapse task","收起题面")+'</b></summary><pre>'+esc(text)+'</pre></details>';
  }
  function evidenceHTML(data,closed){
    if(data===undefined)return '<div class="case-note">'+t("Loading…","加载中…")+'</div>';
    if(!data)return '<div class="case-note">'+t("No additional evidence for this attempt","本次尝试没有额外证据")+'</div>';
    const inputs=(data.task?.inputs||[]).map(item=>{
      const prompt=taskPrompt(item.prompt);
      const fields=Object.entries(item.constraints||{}).map(([key,v])=>chip(key,v)).join("");
      const files=(item.attachments||[]).map(f=>chip(f.name||f.kind,f.sha256.slice(0,12))).join("");
      return '<article><div class="case-heading"><strong>'+t("Task description","题目描述")+(item.benchmarkStep?" · "+esc(item.benchmarkStep):"")+
        '</strong>'+(item.redacted?'<small>'+t("Redacted","已脱敏")+'</small>':"")+
        (item.truncated?'<small>'+t("Clipped","已裁剪")+'</small>':"")+'</div>'+prompt+fields+files+'</article>';
    }).join("");
    const ver=data.verification;
    const current=data.stages?.at(-1)?.benchmarkStep;
    const stages=(data.stages||[]).filter(x=>x.benchmarkStep===current).map(x=>x.stage);
    const timeline='<div class="case-phase">'+["preparing","solving","awaiting_verification","verifying","finalizing"].map(k=>
      '<span class="'+(data.stage===k?"active":"")+'">'+(stages.includes(k)&&data.stage!==k?"✓ ":"")+esc(label(k))+'</span>').join(" › ")+'</div>';
    const verification=closed?'<article><strong>'+label("unavailable")+'</strong><div class="case-note">'+
      t("Run ended without a committed result. Showing the last observed evidence.","运行已结束，未收到正式结果。下方保留最后一次观测到的证据。")+'</div></article>':
      data.live?'<article><strong>'+t("Attempt progress","尝试进度")+(current?" · "+esc(current):"")+'</strong>'+timeline+
      '<small>'+t("Waiting for a committed result. No pass/fail judgment yet.","等待正式结果，当前不判定通过或失败。")+'</small></article>':
      checkGroup(ver?.overall)+(ver?.steps||[]).map(checkGroup).join("");
    const events=(data.context||[]).filter(e=>e.fact!=="compaction").map(e=>'<span class="case-event">'+esc([e.benchmarkStep,
      e.turn!=null?t("Turn ","轮次 ")+e.turn:"",label(e.fact),e.reason&&e.reason!==e.fact?label(e.reason):""].filter(Boolean).join(" · "))+" "+jump(e)+'</span>');
    const signals=data.live?(data.missed?chip(t("Missing updates","缺失更新"),data.missed):""):[
      chip(t("Execution","执行"),data.executionStatus==="failed"?t("Failed","异常"):label(data.executionStatus)),
      chip(t("Evidence","收集"),label(data.collection?.status)),...(data.timeout?[chip(t("Timeout","超时"),label(data.timeout))]:[]),
      ...(data.errors||[]).map(e=>chip(e.stage||e.phase,e.code))].join("");
    const compressions=compactions(data).map(compressionHTML).join("");
    return (signals?'<div class="case-signals">'+signals+'</div>':"")+(data.issue?'<div class="case-note">'+t("Evidence could not be verified","附加证据未通过校验")+'</div>':"")+
      '<div class="case-grid"><div>'+(inputs||'<article>'+t("No public task description","无公开题面")+'</article>')+'</div><div>'+taskLabels()+verification+'</div></div>'+
      showResources(data.resources)+compressions+(events.length?'<details class="case-stops"><summary>'+t("Context and stop events","上下文与停止事件")+
        ' · '+events.length+'</summary><div>'+events.join("")+'</div></details>':"");
  }

  function compactions(data){
    const context=data?.context||[];
    return context.flatMap((event,i)=>{
      if(event.fact!=="compaction")return [];
      const next=context.slice(i+1).find(item=>item.benchmarkStep===event.benchmarkStep&&item.session===event.session&&
        ["compaction","stop","generation_truncated"].includes(item.fact));
      const input=next?.turn===event.turn+1?next.inputAfterCompaction:undefined;
      return [{event,input,...event.compaction}];
    });
  }
  function compressionHTML(item){
    const u=item.usage;
    const fields=[
      [t("After turn","此前轮次"),item.event.turn],[t("Trigger","触发原因"),item.trigger&&label(item.trigger)],
      [t("Activity","活动状态"),item.status&&label(item.status)],[t("Elapsed","持续时间"),item.durationMs!=null?dur(item.durationMs):null],
      [t("Summary calls","摘要调用"),item.calls],[t("Context before","压缩前上下文"),item.tokensBefore],
      [t("Estimated after","压缩后估计"),item.estimatedTokensAfter],[t("Next input","下一轮输入"),item.input],
      [t("Summary input","压缩输入"),u?.inputTokens],[t("Summary output","压缩输出"),u?.outputTokens],
      [t("Summary tokens","压缩用量"),u?u.inputTokens+u.outputTokens:null]];
    return '<div class="case-compression"><strong>◆ '+label("compaction")+'</strong><div>'+
      fields.filter(([,v])=>v!=null).map(([name,v])=>chip(name,typeof v==="number"?fmtNum(v):v)).join("")+'</div><small>'+
      (u?t("Native session usage, shown separately from assistant replies. Do not add it to the committed total.",
        "用量来自原生会话，独立于普通助手回复。正式总量中无需再次相加。"):t("Usage unknown","用量未知"))+'</small></div>';
  }
  function withContext(rows){
    if(!loaded?.context||!TRAJ||COLLAPSED.has(rows[0]?.id))return rows;
    const result=rows.slice();
    for(const [index,item] of compactions(loaded).entries()){
      const {event}=item;
      const steps=TRAJ.steps.filter(s=>s.source==="agent"&&(event.benchmarkStep==null||
        s.extra?.evaluation_step===event.benchmarkStep||TRAJ.extra?.step_path==="steps/"+event.benchmarkStep));
      const step=steps[event.turn-1];
      if(!step||event.source!=="pi")continue;
      const last=result.findLastIndex(r=>r.step===step);
      if(last<0)continue;
      const time=item.startedAt/1000;
      const known=Number.isFinite(time)&&time>=T0&&time<=T1;
      const start=known?time:result[last].e;
      const seconds=(item.durationMs||0)/1000;
      result.splice(last+1,0,{id:"compaction-"+index,parent:rows[0].id,depth:1,kind:"compaction",label:"◆ "+label("compaction"),
        sub:item.usage?fmtNum(item.usage.inputTokens+item.usage.outputTokens)+" Token":label("unknown"),
        s:start,e:start+seconds,inst:!known||!seconds,compaction:item});
    }
    return result;
  }
  function renderEvidence(oc){
    const lang=getLang();
    if(lang!==lastLang){
      const v=filter.value;
      filter.innerHTML=["all","passed","failed","score_only","unavailable","pending","preparing","solving","awaiting_verification","verifying","finalizing"]
        .map(k=>'<option value="'+k+'">'+label(k)+'</option>').join("");
      filter.value=v||"all";lastLang=lang;
      taskFilter.placeholder=t("Filter by unit ID","筛选题目 ID");
      skillFilter.placeholder=t("Filter by Skill","筛选 Skill 名称");
      taskFilter.setAttribute("aria-label",taskFilter.placeholder);skillFilter.setAttribute("aria-label",skillFilter.placeholder);
    }
    const key=JSON.stringify([CUR_EPOCH,oc?.task_id,oc?.attempt_id]);
    const version=JSON.stringify([oc?.live,oc?.revision,oc?.outcome]);
    if(active!==key||revision!==version){
      pending?.abort();pending=null;
      if(active!==key||!oc?.live){loaded=undefined;previous="";}
      active=key;revision=version;fetched="";
    }
    panel.hidden=!oc||(!oc.live&&!oc.outcome);
    if(panel.hidden){panel.replaceChildren();previous="";return;}
    if(SNAP)loaded=oc.harness||null;
    else if(!pending&&fetched!==version){
      const req=pending=new AbortController();
      fetched=version;
      const params=new URLSearchParams({epoch:CUR_EPOCH,task:oc.task_id,attempt:oc.attempt_id});
      fetch(apiUrl("/v1/harness-evidence?"+params),{signal:req.signal,cache:"no-store"}).then(r=>r.json()).then(v=>{
        if(pending===req)loaded=v.evidence||null;
      }).catch(()=>{if(pending===req)loaded=null;}).finally(()=>{
        if(pending===req){pending=null;render();}
      });
    }
    const code=JSON.stringify([key,lang,expanded,version,oc.selected,!!loaded,loaded===undefined,loaded?.revision,loaded?.missed,TRAJ?.steps?.length,
      RUN_LABELS.dataset,RUN_LABELS.executor,RUN_LABELS.modelName,RUN_LABELS.benchmark]);
    if(code===previous)return;
    const open=previous&&expanded?[...panel.querySelectorAll("details")].map(el=>el.open):[];
    const scroll=panel.querySelector("#caseBody")?.scrollTop||0;
    previous=code;
    const closed=oc.live&&!!oc.outcome;
    const status=closed?t("Run ended","已结束"):oc.live?t("In progress","运行中"):label(oc.selected?"selected":"history");
    panel.innerHTML='<button id="caseToggle" aria-expanded="'+expanded+'" aria-controls="caseBody"><span aria-hidden="true">'+(expanded?"▾":"▸")+
      '</span> '+t("Evaluation evidence","评测证据")+badge(oc)+'<small>'+esc(status)+
      ' · '+esc(oc.task_id)+'</small><span class="case-more">'+(expanded?t("Collapse","收起"):t("Task · checks · resources","题面 · 验证 · 资源"))+
      '</span></button><div id="caseBody" '+(expanded?"":"hidden")+'>'+(expanded?evidenceHTML(loaded,closed):"")+'</div>';
    if(open.length)panel.querySelectorAll("details").forEach((el,i)=>{el.open=!!open[i];});
    panel.querySelector("#caseBody").scrollTop=scroll;
  }
  function reconcile(){
    if(!TRACES.length||PENDING_SESSION||(TRAJ&&matches(outcomeOf(TRAJ))))return;
    const i=TRACES.findIndex(trace=>matches(outcomeOf(trace.traj),trace.traj));
    if(i>=0){selectTrace(i);return;}
    ACTIVE=-1;TRAJ=null;SEL_KEY=null;CUR_ROW=null;CUR_STEP=null;CUR_ROWS=[];STEPS=[];ROWS=[];
    syncSession(null);render();
    $("#details").innerHTML='<div class="emptyfull">'+emptyHTML(tr("No matching traces"),"")+'</div>';
  }
  filter.onchange=taskFilter.oninput=skillFilter.oninput=()=>{renderNav();reconcile();};
  panel.addEventListener("click",e=>{
    if(e.target.closest("#caseToggle")){expanded=!expanded;renderEvidence(outcomeOf(TRAJ));return;}
    const btn=e.target.closest("[data-case-step]");
    if(!btn)return;
    const id=Number(btn.dataset.caseStep);
    if(!TRAJ?.steps?.some(s=>s.step_id===id))return;
    setView("waterfall");setFilter("");gotoStep(id);
    const row=CUR_ROWS.find(r=>r.step?.step_id===id);
    if(row)details(row);
  });
  return {render:renderEvidence,matches,moreMatches,badge,marker,reconcile,clearFilters,withContext,compressionHTML};
})();
