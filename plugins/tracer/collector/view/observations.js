// Keep dashboard queries independent of ATIF replay. Server time measures request
// latency; only the elapsed wait since the latest snapshot advances in the browser.
const observationView=(()=>{
  let state=null,epoch="",section="overview",query={},timer=null,busy=false,dirty=false,loaded=0,controller=null;
  let refreshDelay=500,draft={};
  const fieldValue=name=>draft[name]??query[name]??"";
  const root=()=>document.getElementById("observationPanel");
  const t=(en,zh)=>getLang()==="zh"?zh:en;
  const label=(k)=>({
    overview:t("Overview","运行总览"),requests:t("Requests","模型请求"),execution:t("Execution & tools","执行与工具"),
    comparison:t("Compare","实验对比"),inference:t("Inference & devices","推理与设备"),
    completed:t("Completed","已完成"),cancelled:t("Cancelled","已取消"),interrupted:t("Interrupted","已中断"),
    running:t("Running","进行中"),error:t("Error","错误"),failed:t("Failed","失败"),"timed-out":t("Timeout","超时"),
    waiting:t("Waiting for output","等待首输出"),events:t("Stream events","流式事件"),none:t("Non-streaming","非流式"),
    prefix:t("Prefix only","仅响应前缀"),unknown:t("Unknown","未知"),pi:t("SDK layer","SDK 层采集"),
    relay:t("HTTP layer","HTTP 层采集"),callNumber:t("Model call number","模型调用序号"),
    durationMs:t("End to end","总耗时"),ttftMs:t("TTFT · first output","TTFT · 首输出"),
    firstTextMs:t("Request · first text","请求首正文"),firstReasoningMs:t("First reasoning","首思考"),firstToolMs:t("First tool input","首工具参数"),
    finalTextMs:t("Agent · first final text","Agent 最终轮首正文"),elapsed:t("Waited","已等待"),
    headersMs:t("Response headers","响应头"),firstChunkMs:t("First data frame","首数据帧"),maxGapMs:t("Longest pause","最长停顿"),
    afterLastOutputMs:t("Last output to end","末次输出至结束"),
    tpotMs:"TPOT",outputPerSecond:t("Output rate","输出速率"),retryWaitMs:t("Retry wait","重试等待"),
    inputTokens:t("Input tokens","输入 Token"),outputTokens:t("Output tokens","输出 Token"),
    cachedTokens:t("Cache read","缓存读取"),cacheWriteTokens:t("Cache write","缓存写入"),reasoningTokens:t("Reasoning","推理 Token"),
    compactions:t("Compactions","上下文压缩"),costUsd:t("Cost · USD","成本 · 美元"),chunks:t("Output chunks","有效输出块"),
    parent:t("Reference run","对照轮次"),task:t("Unit","评测单元"),attempt:t("Attempt","尝试"),status:t("Status","状态"),n:t("Samples","样本"),
    time:t("Start time","开始时间"),queue:t("Queue","排队"),trace:t("Trajectory","查看轨迹"),mean:t("Mean","均值"),
    coverage:t("Coverage","覆盖"),count:t("Count","数量"),errors:t("Errors","错误"),score:t("Score","得分"),
    minInput:t("Min input","最少输入"),maxInput:t("Max input","最多输入"),minConcurrency:t("Min concurrency","最低并发"),
    source:t("Collection layer","采集方式"),order:t("Order","排序"),live:t("Running first","进行中优先"),rate:t("Pass rate","通过率"),
    total:t("Total","总计"),known:t("Reported","已记录"),cost:t("Cost","成本"),tokens:"Token",latencyMs:t("Duration","耗时"),
    valid:t("Valid assessment","判分有效"),invalid:t("Invalid assessment","判分无效"),unavailable:t("No assessment","暂无判分"),
    success:t("Pass","通过")
  })[k]||k;
  const num=(v,p=2)=>v==null||!Number.isFinite(v)?"—":v.toLocaleString(getLang()==="zh"?"zh-CN":"en-US",{maximumFractionDigits:p});
  const pct=v=>v==null?"—":num(100*v,1)+"%";
  const ms=v=>v==null?"—":v>=1000?num(v/1000)+" s":num(v)+" ms";
  const ttftLabel=source=>source==="pi"?"SDK TTFT":source==="relay"?"HTTP TTFT":"TTFT";
  const origin=source=>source==="pi"?t("SDK stream invocation","调用 SDK 流式接口时"):t("HTTP request dispatch","发出 HTTP 请求时");
  const dollars=v=>v==null?"—":"$"+num(v,6);
  const sign=v=>v==null?"—":(v>0?"+":"")+num(v,4);
  const muted=x=>'<span class="ob-muted">'+esc(x)+'</span>';
  const small=x=>'<small>'+esc(x)+'</small>';
  const note=x=>'<p class="ob-note">'+esc(x)+'</p>';
  const badge=(v,cls="")=>'<span class="ob-badge '+cls+'">'+esc(v)+'</span>';
  const button=(action,text,value="",extra="")=>'<button type="button" data-ob="'+action+'" data-value="'+esc(value)+'" '+extra+'>'+esc(text)+'</button>';
  const jump=(id,name=label("trace"))=>button("trace",name,id,'class="ob-link"');
  const heading=(title,sub="")=>'<div class="ob-title"><h4>'+esc(title)+'</h4>'+muted(sub)+'</div>';
  const tile=(name,value,detail="",cls="")=>'<article class="ob-tile '+cls+'"><span>'+esc(name)+'</span><b>'+esc(value)+'</b>'+small(detail)+'</article>';
  const tiles=items=>'<div class="ob-tiles">'+items.join("")+'</div>';
  const grid=(cols,rows,cls="")=>'<div class="ob-scroll"><table class="ob-table '+cls+'"><thead><tr>'+
    cols.map(col=>'<th>'+esc(col)+'</th>').join("")+'</tr></thead><tbody>'+
    rows.map(row=>'<tr>'+row.map(cell=>'<td>'+cell+'</td>').join("")+'</tr>').join("")+'</tbody></table></div>';
  const panel=(title,sub,body)=>'<section class="ob-card">'+heading(title,sub)+body+'</section>';
  const performancePanel=(group,detail,body)=>panel(t("Model request performance","模型请求性能"),
    label(group.source)+" · "+detail,body);
  const meters=(parts,max)=>'<div class="ob-track">'+parts.filter(x=>x[0]!=null&&x[0]>0).map(([v,cls])=>
    '<i class="'+cls+'" style="width:'+Math.min(100,v*100/(max||1)).toFixed(2)+'%"></i>').join("")+'</div>';
  function bars(items,key,title,color="blue"){
    const values=items.map(row=>row[key]);
    const known=values.filter(Number.isFinite);
    const max=Math.max(0,...known);
    const tip=items.map((row,i)=>dtText(row.at)+" · "+title+" "+num(values[i])+
      (key==="count"?"":" · n="+(["ttft","tail","p99"].includes(key)?row.withTtft+"/":"")+row.count));
    return '<div class="ob-chart"><div class="ob-axis"><b>'+esc(title)+'</b>'+muted(t("Peak ","最高 ")+num(known.length?max:null))+'</div>'+
      '<div class="ob-bars" role="img" aria-label="'+esc(title)+'">'+values.map((v,i)=>
      '<span title="'+esc(tip[i])+'"><i class="'+color+'" style="height:'+(v>0?Math.max(2,v*100/max):0)+'%"></i></span>').join("")+'</div>'+
      '<div class="ob-axis">'+muted(dtText(items[0]?.at))+muted(dtText(items.at(-1)?.at))+'</div></div>';
  }
  function trendCharts(g,expanded=false){
    const pts=g.trend;
    if(pts.length<2)return "";
    const single=pts[0].count===1;
    const median=single?" · ms":" P50 · ms";
    const charts=[bars(pts,"ttft","TTFT"+median)];
    if(!single)charts.push(bars(pts,"tail","TTFT P95 · ms","gold"));
    if(expanded&&!single)charts.push(bars(pts,"p99","TTFT P99 · ms","gold"));
    if((single||expanded)&&g.stats.firstTextMs.n)charts.push(bars(pts,"text",label("firstTextMs")+median,"gold"));
    if((expanded||charts.length===1)&&g.stats.durationMs.n)charts.push(bars(pts,"duration","E2E"+median));
    if(expanded&&g.stats.tpotMs.n)charts.push(bars(pts,"tpot","TPOT"+median));
    if(expanded&&g.stats.outputPerSecond.n)charts.push(bars(pts,"rate",label("outputPerSecond")+(single?"":" P50")+" · tok/s","green"));
    return '<div class="ob-columns">'+charts.join("")+'</div>'+note(single?
      t("One column per request in start order. Gaps indicate missing measurements.","按请求开始时间排序，每列一次请求。缺测处留空。"):
      t("Start order · up to ","按请求开始时间排序，每组最多 ")+pts[0].count+t(" requests per group."," 次请求。"));
  }
  function distTable(rows,total,unit="ms"){
    const max=Math.max(0,...rows.map(r=>r.p95??0));
    return grid([t("Metric","指标"),label("n"),label("mean"),"P50","P95","P99",t("Max","最大值")],rows.map(r=>[
      esc(r.name)+(unit?small(unit):""),num(r.n)+" / "+num(total),num(r.mean),num(r.p50),
      '<span class="ob-quant">'+meters([[r.p95,"blue"]],max)+num(r.p95)+'</span>',num(r.p99),num(r.max)]));
  }
  function overview(data){
    const s=data.summary;
    const live=s.liveUsage, provisional=!data.finished&&(s.active||live?.attempts);
    const missing=s.missing+s.dropped+s.unconfirmed;
    let html=tiles([
      tile(t("Results / selected","已有结果 / 已选题目"),num(s.units)+" / "+num(s.expected),t("Valid assessments ","有效判分 ")+num(s.valid)),
      tile(label("rate"),pct(s.passRate),num(s.passed)+" / "+num(s.graded)+" · "+t("Boolean verdicts","有通过结论"),
        s.passRate===1?"ok":s.passRate===0?"bad":""),
      tile(t("Active attempts","执行中尝试"),num(s.active),t("Task retries ","题目重试 ")+num(s.retries)+" · "+label("timed-out")+" "+num(s.timeouts)),
      tile(t("Attempt P95","尝试耗时 P95"),ms(s.durations.p95),"P50 "+ms(s.durations.p50)+" · n="+s.durations.n),
      tile(t("Requests","模型请求"),num(data.model.total),t("Sealed attempts ","已封存尝试 ")+num(s.recorded)+" / "+num(s.attempted)),
      provisional&&!s.attempted&&live?
        tile(t("In progress · known tokens","运行中 · 已知 Token"),num(live.totalTokens),
          t("Paired samples ","已知输入输出 ")+live.pairs+" / "+live.samples):
      !s.attempted&&s.trajectories?
        tile(t("Tokens from trajectories","轨迹记录的 Token"),num(s.trajectoryTokens.value),label("coverage")+" "+s.trajectoryTokens.n+" / "+s.trajectories):
        tile(t("Committed · known tokens","已提交 · 已知 Token"),num(s.tokens.totalTokens.value),
          t("Attempts with totals ","有合计的尝试 ")+s.tokens.totalTokens.n+" / "+s.attempted+
          (s.incomplete?t(" · Unconfirmed usage "," · 用量不完整或未知 ")+s.incomplete:""),s.incomplete?"wait":"")
    ]);
    if(provisional&&live){
      const sources=Object.entries(live.sources).filter(([,n])=>n).map(([name,n])=>
        (name==="trajectory"?t("Trajectory summary","轨迹汇总"):name==="steps"?t("Step totals","步骤累计"):label(name))+" × "+n);
      if(live.requestSamples)sources.push(t("Requests with usage ","有用量的已结束请求 ")+live.requestPairs+" / "+live.requestSamples);
      html+=panel(t("In progress · provisional usage","运行中 · 暂计用量"),sources.join(" · "),
        tiles([tile(label("inputTokens"),num(live.inputTokens),t("Paired samples ","已知输入输出 ")+live.pairs+" / "+live.samples),
          tile(label("outputTokens"),num(live.outputTokens),t("Known total ","已知合计 ")+num(live.totalTokens)),
          tile(label("cachedTokens"),num(live.cachedTokens),t("Matched input ","同口径输入 ")+num(live.cacheInput)),
          tile(t("Cache hit rate","缓存命中率"),pct(live.cacheHitRate),t("Samples ","样本 ")+live.cacheSamples+" / "+live.samples)])+
        note(t("Open attempts only. One source per attempt. Unreported usage is unknown. Committed results replace these estimates.",
          "仅含未提交尝试，每次尝试只取一种来源。尚未上报的用量保持未知，提交后以正式结果为准。")+
          (live.sources.pi?t(" SDK figures count assistant replies. Summary usage appears separately on the trajectory.",
            " SDK 暂计只含普通回复，上下文压缩用量在轨迹中单列。"):"")));
    }
    if(missing||s.reduced||s.cleanup||data.incomplete)html+=note(t("Check coverage · not sealed ","请核对覆盖率 · 未封存 ")+s.missing+
      t(" · omitted "," · 遗漏 ")+s.dropped+t(" · reduced "," · 精简 ")+s.reduced+t(" · unsynchronized "," · 未同步 ")+s.unconfirmed+
      t(" · cleanup unconfirmed "," · 清理未确认 ")+s.cleanup+(data.incomplete?t(" · import saved results to recover"," · 可导入本地结果补齐"):""));
    if(data.active.length&&!data.finished)html+=panel(t("In progress","进行中"),t("Click a unit for its requests","点击题目查看对应请求"),
      '<div class="ob-links">'+data.active.map(a=>button("attempt",a.task,a.attempt)).join("")+'</div>');
    html+=agentOverview(s.agent)+data.model.groups.map(g=>modelOverview(g)).join("");
    if(!data.model.total)html+=note(t("No request timings yet. Historical trajectories and integrations without streaming events cannot supply TTFT.",
      "尚无请求计时。只有历史轨迹或未提供流式事件的运行时无法补算 TTFT。"));
    const speed=s.speed;
    html+='<div class="ob-columns">'+panel(t("Valid completions","有效完成量"),num(speed.perMinute)+t(" units/min"," 题/分"),
      (speed.points.length?bars(speed.points,"count",t("Units per window","各时间窗完成数"),"green"):"")+
      note(t("Selected attempts · observed time span. Mean score ","正式选定尝试 · 已观测时间范围。平均分 ")+num(s.scores.mean)+" · n="+s.scores.n))+
      panel(t("All attempts","全部尝试"),"n="+s.attempted,grid([t("Spend","消耗"),label("total"),label("coverage")],[
        [label("inputTokens"),num(s.tokens.inputTokens.value),s.tokens.inputTokens.n+" / "+s.attempted],
        [label("outputTokens"),num(s.tokens.outputTokens.value),s.tokens.outputTokens.n+" / "+s.attempted],
        [t("Cache hit rate","缓存命中率"),pct(s.cache?.cacheHitRate),num(s.cache?.cacheSamples)+" / "+s.attempted],
        [label("costUsd"),dollars(s.totalCost.value),s.totalCost.n+" / "+s.attempted],
        [t("Failed attempts · tokens","未通过或执行失败 · Token"),num(s.failedTokens.value),s.failedTokens.n+" / "+s.failures],
        [t("Cost per pass","每题通过成本"),dollars(s.perPass),muted(t("Full usage only","仅完整用量"))]
      ])+(s.totalCost.n&&s.totalCost.value===0?note(t("The executor reports zero cost. Check that the model has a price configured.",
        "执行器报告的费用为零，请核对是否配置了模型价格。")):""))+'</div>';
    html+=panel(t("Longest attempts","耗时最长的尝试"),t("Execution facts · all attempts","执行事实 · 含重试"),
      attemptTable(data.attempts.items.slice(0,6))+button("section",t("All attempts and tools →","全部尝试与工具 →"),"execution"));
    return html;
  }
  function agentOverview(agent){
    if(!agent?.attempts)return "";
    const dist=agent.finalTextMs;
    return panel(label("finalTextMs"),label("pi")+t(" · Committed attempts"," · 已提交尝试"),
      tiles([tile("P50",ms(dist.p50),"P95 "+ms(dist.p95)+" · P99 "+ms(dist.p99),"focus"),
        tile(label("coverage"),num(dist.n)+" / "+num(agent.attempts),t("Unconfirmed ","未确认 ")+num(agent.missing)),
        tile(t("No final text","最终轮无正文"),num(agent.noText),t("Truncated answers ","截断回答 ")+num(agent.truncated))])+
      note(t("From the first SDK call to the first text of the final answer, including tools and retries. Only sealed attempts with observed text enter percentiles.",
        "从首次 SDK 调用到最终回答的首段正文，含工具与重试等待。分位数只统计已封存且观测到最终正文的尝试。")));
  }
  function modelOverview(g){
    const st=g.stats;
    const ended=g.n-g.running;
    const coverage=t("TTFT coverage ","TTFT 覆盖 ")+st.ttftMs.n+" / "+g.n+
      (ended&&g.usagePairs!=null?t(" · Ended with usage "," · 已结束请求用量覆盖 ")+g.usagePairs+" / "+ended:"")+
      (g.retries?t(" · Request retries "," · 请求重试 ")+g.retries:"");
    return performancePanel(g,coverage,tiles([
      tile("TTFT · P50",ms(st.ttftMs.p50),"P95 "+ms(st.ttftMs.p95)+" · P99 "+ms(st.ttftMs.p99),"focus"),
      tile(label("firstTextMs")+" · P50",ms(st.firstTextMs.p50),label("n")+" "+st.firstTextMs.n+" / "+g.n),
      tile("E2E · P95",ms(st.durationMs.p95),"P50 "+ms(st.durationMs.p50)+" · n="+st.durationMs.n),
      tile(label("waiting"),num(g.waiting),label("running")+" "+num(g.running),"wait")])+
      trendCharts(g)+
      button("source",t("Inspect requests →","查看请求明细 →"),g.source));
  }
  const select=(key,values)=>'<label>'+esc(label(key))+'<select name="'+key+'">'+values.map(([id,text])=>
    '<option value="'+esc(id)+'"'+(fieldValue(key)===id?" selected":"")+'>'+esc(text)+'</option>').join("")+'</select></label>';
  const input=(name,type="number")=>'<label>'+esc(label(name))+'<input name="'+name+'" type="'+type+'" '+(type==="number"?'min="0" step="1"':'')+' value="'+esc(fieldValue(name))+'"></label>';
  function filters(data){
    if(SNAP){
      const focus=query.attempt||label(query.source||"");
      return note(t("Snapshot · up to 200 entries. Import the result directory for full filtering and pagination.","快照最多包含 200 条明细。导入结果目录可完整筛选和翻页。"))+
        (focus?button("reset",focus+" ×"):"");
    }
    const choices=keys=>keys.map(id=>[id,label(id)]);
    const all=["",t("All","全部")];
    return '<form class="ob-form">'+input("task","text")+(section==="requests"?
      select("source",[all,...choices(data.model.sources)])+select("status",[all,...choices(["running","waiting","completed","error","interrupted","cancelled"])])+
      input("minInput")+input("maxInput")+input("minConcurrency")+
      select("order",[["",label("live")],...choices(["time","ttftMs","durationMs","maxGapMs","inputTokens"])]):"")+
      '<button type="submit" class="ob-primary">'+t("Apply","筛选")+'</button>'+button("reset",t("Reset","重置"))+
      (query.attempt?button("clear",t("Attempt ","当前尝试 ")+query.attempt+" ×"):"")+'</form>';
  }
  function pagination(result,key){
    if(SNAP||result.matched<=50)return "";
    return '<div class="ob-pages">'+button("page","←",key+"|"+Math.max(0,result.offset-50),result.offset===0?"disabled":"")+
      muted((result.offset+1)+"–"+(result.offset+result.items.length)+" / "+result.matched)+
      button("page","→",key+"|"+(result.offset+50),result.offset+result.items.length>=result.matched?"disabled":"")+'</div>';
  }
  function requestTable(model){
    if(!model.items.length)return note(SNAP?t("No matching details in this snapshot. Import the result directory to check coverage.","快照内没有匹配的明细。可导入结果目录检查采集覆盖情况。"):
      t("No matching requests. Clear the filters or check the evidence coverage.","没有匹配的请求。可重置筛选条件或检查证据覆盖情况。"));
    const max=model.items.reduce((m,r)=>Math.max(m,r.durationMs??r.lastOutputMs??r.ttftMs??0),0);
    const sources=new Set(model.items.map(r=>r.source));
    const rows=model.items.map(r=>{
      const first=r.ttftMs,tail=r.afterLastOutputMs;
      const gen=r.durationMs!=null&&first!=null?r.durationMs-first-(tail??0):null;
      const live=r.status==="running",wait=live&&first==null;
      const firstKinds=first==null?[]:[["firstReasoningMs",t("Reasoning","思考")],["firstTextMs",t("Text","正文")],
        ["firstToolMs",t("Tool input","工具参数")]].filter(([key])=>r[key]===first).map(([,name])=>name);
      const firstLabel=firstKinds.length?t("First · ","首输出 · ")+firstKinds.join(" / "):
        wait?label("waiting"):r.stream==="none"?t("No TTFT","无 TTFT"):t("Not observed","未观测到首输出");
      const tag=badge(label(wait?"waiting":r.status),wait?"wait":r.status==="completed"?"ok":live?"focus":"bad");
      const timer=(name,value)=>Number.isFinite(value)?
        '<small>'+esc(name)+' <b '+(wait?'data-wait':'data-elapsed')+'="'+value+'">'+esc(ms(value))+'</b></small>':"";
      const elapsed=live?timer(wait?label("elapsed"):t("Active","已进行"),r.activeMs)+
        (r.chunks!=null?small(num(r.chunks)+t(" output chunks"," 个输出块")):"")+
        timer(t("Since output update","距输出更新"),r.sinceUpdateMs)+
        (r.maxGapMs!=null?small(label("maxGapMs")+" "+ms(r.maxGapMs)):""):"";
      const after=r.retryOf?" · "+t("retry","重试"):"";
      const facts=[["ID",r.id],[label("attempt"),r.attempt],[label("time"),dtText(r.startedAt)],
        [label("source"),label(r.source)+" · "+label(r.stream)],["HTTP",r.httpStatus??"—"],[t("Retried request","原请求 ID"),r.retryOf??"—"],
        [ttftLabel(r.source),ms(first)],[t("Request clock starts at","请求计时起点"),origin(r.source)],
        ...(r.piTurn?[ [label("callNumber"),num(r.piTurn)],[t("Since first SDK call","距首次 SDK 调用"),ms(r.agentOffsetMs)] ]:[]),
        ...(r.finalTextMs!=null?[[label("finalTextMs"),ms(r.finalTextMs)]]:[]),
        ...["headersMs","firstChunkMs","firstReasoningMs","firstTextMs","firstToolMs","retryWaitMs","maxGapMs"].map(k=>[label(k),ms(r[k])]),
        [t("Pause offset","停顿起点"),ms(r.maxGapAtMs)],[label("chunks"),num(r.chunks)],
        [t("Last output offset","最近输出位置"),ms(r.lastOutputMs)],[label("afterLastOutputMs"),ms(tail)],
        [label("outputPerSecond"),num(r.outputPerSecond)+" tok/s"],[label("costUsd"),dollars(r.costUsd)]];
      const detail='<details data-rid="'+esc(r.id)+'"><summary title="'+esc(r.task)+'">'+esc(r.task)+'</summary><div class="ob-facts">'+
        facts.map(([k,v])=>'<div>'+small(k)+'<b>'+esc(v)+'</b></div>').join("")+jump(r.attempt)+'</div></details>';
      return [detail+small(label(r.source)+after+(r.sealed?"":" · "+t("provisional","暂定"))),
        tag+elapsed+small((r.httpStatus?r.httpStatus+" · ":"")+label(r.stream)),meters([[first,"gold"],[gen,"blue"],[tail,"tail"]],max)+small(firstLabel),
        ms(first)+(sources.size>1?small(ttftLabel(r.source)):""),ms(r.firstTextMs),ms(r.durationMs),ms(r.tpotMs),
        num(r.inputTokens)+" / "+num(r.outputTokens),num(r.concurrency),jump(r.attempt)];
    });
    return grid([label("task"),label("status"),t("Request timeline","请求时间线"),sources.size===1?ttftLabel(model.items[0].source):"TTFT",label("firstTextMs"),"E2E","TPOT",
      t("Tokens in / out","输入 / 输出"),t("Overlap ≈","约并发"),label("trace")],rows,"ob-requests")+pagination(model,"offset");
  }
  function requests(data){
    let model=data.model;
    let coverage=num(model.matched)+" / "+num(model.total);
    if(SNAP){
      const items=model.items.filter(r=>(!query.attempt||r.attempt===query.attempt)&&(!query.source||r.source===query.source));
      // Offline exports carry run aggregates and only a page of details.
      // Never present overall percentiles as an individual attempt's values.
      const groups=query.attempt?[]:model.groups.filter(g=>!query.source||g.source===query.source);
      model={...model,items,groups};
      coverage=t("Included details · ","已内嵌明细 · ")+num(items.length)+(query.attempt?"":" / "+num(groups.reduce((n,g)=>n+g.n,0)));
    }
    let html=filters(data)+panel(t("Model requests","模型请求"),coverage,
      note(t("Open a unit for details. Amber shows time to first output. Blue shows elapsed time after that. Purple separates the time from the last observed output to termination when available, including protocol or error handling.",
        "展开题目查看详情。黄色为等待首输出，蓝色为首输出后的耗时。能确认末次输出时，紫色单列从末次输出到请求结束的时间，其中可能包含协议收尾和错误处理。"))+
      note(t("During continuous output, updates arrive about every 5 s. Time since an update includes delivery delays. The longest pause measures completed gaps between output chunks.",
        "连续生成时约每 5 秒更新一次。距输出更新的时间包含上报延迟，最长停顿只统计已观测到的相邻输出块间隔。"))+requestTable(model));
    for(const g of model.groups){
      const stats=g.stats;
      const latency=["ttftMs","firstTextMs","firstReasoningMs","firstToolMs","firstChunkMs","headersMs","durationMs","tpotMs","maxGapMs","afterLastOutputMs","retryWaitMs"].filter(k=>stats[k]);
      const rate=stats.outputPerSecond;
      const totals=Object.entries(g.totals).map(([name,entry])=>[esc(label(name)),name==="costUsd"?dollars(entry.value):num(entry.value),entry.n+" / "+g.n]);
      html+=performancePanel(g,t("Matched requests ","匹配请求数 ")+num(g.n),
        tiles([tile(label("errors"),num(g.errors),"HTTP 429 · "+(g.http?g.limited+" / "+g.http:"—")),
          tile(t("Retries","重试次数"),num(g.retries),t("Truncated ","截断 ")+g.truncated),
          tile(t("Empty responses","空响应"),num(g.empty),t("Full event streams only","仅完整事件流")),
          tile(label("outputPerSecond"),num(rate.p50)+" tok/s","P50 · n="+rate.n)])+
        distTable(latency.map(k=>({name:k==="ttftMs"?"TTFT":label(k),...stats[k]})),g.n)+
        trendCharts(g,true)+
        note(t("TTFT starts at ","TTFT 从")+origin(g.source)+t(". Reasoning, text and tool arguments count. First text only counts text. TPOT estimates generation time per token after the first. Output rate includes the initial wait.",
          "起算。首个非空思考、正文或工具参数计入 TTFT，请求首正文只计正文。TPOT 估算首输出之后的平均生成时延，输出速率包含初始等待。"))+
        note(label("none")+" "+g.nonstream+" · "+label("prefix")+" "+g.prefix+" · "+label("interrupted")+" "+g.interrupted+
          t(" · Peak overlap ≈ "," · 估算并发峰值 ")+num(g.peakConcurrency)+
          t(" · Monotonic start offsets "," · 使用单调时钟 ")+num(g.monotonic)+" / "+num(g.n)+
          t(". Other requests and alignment between sessions use wall clocks and may be skewed.",
            "。其余请求及不同会话之间按系统时间对齐，可能有偏差。"))+
        '<div class="ob-columns"><div>'+heading(t("Token and cost breakdown","Token 与成本"),label("coverage"))+
        grid([t("Metric","指标"),label("total"),label("n")],totals)+note(t("Failed requests · input / output / cost ","未成功请求 · 输入 / 输出 / 成本 ")+
        num(g.failedInput.value)+" / "+num(g.failedOutput.value)+" / "+dollars(g.failedCost.value))+'</div><div>'+
        heading(t("Output chunk gaps","输出块间隔"),"n="+num(g.gaps.n))+
        (g.gaps.n?gapChart(g.gaps):note(t("Two or more observed output chunks are required.","至少需要两个有效输出块。")))+
        note(t("Approximate percentile upper bounds from fixed buckets. Chunk spacing does not establish individual token timing.",
          "分位数取固定桶的近似上界。一个块可能包含多个 Token，无法据此还原逐 Token 时延。"))+
        heading(t("Context by request","请求上下文变化"),t("Mean input tokens","平均输入 Token"))+bars(g.trend,"input","Token","green")+'</div></div>');
    }
    return html;
  }
  function gapChart(g){
    const max=Math.max(...g.buckets,1);
    return '<div class="ob-bars">'+g.buckets.map((n,i)=>'<span title="'+(i===11?">1024":"≤"+2**i)+' ms · n='+n+'"><i class="blue" style="height:'+n/max*100+'%"></i></span>').join("")+
      '</div><div class="ob-axis"><span>≤ 1 ms</span><span>32 ms</span><span>&gt; 1,024 ms</span></div>'+
      note("P50 ≤ "+ms(g.p50)+" · P95 ≤ "+ms(g.p95)+" · P99 ≤ "+ms(g.p99)+" · Max "+ms(g.max));
  }
  function timingName(key){
    const names={
      prepare:t("Preparation","准备"),install:t("Installation","安装"),environment:t("Environment","环境准备"),
      execute:t("Execution","执行"),transfer:t("Transfer","传输"),collect:t("Artifact collection","产物收集"),
      cleanup:t("Cleanup","清理"),store:t("Storage","存储"),solve:t("Solving","求解"),verify:t("Verification","验证"),
      load:t("Loading","加载"),validate:t("Validation","校验"),profiling:t("Profiling","性能分析"),
      performance:t("Performance test","性能测试"),evaluate:t("Evaluation","评测")
    };
    return Object.hasOwn(names,key)?names[key]:key;
  }
  function attemptTable(items){
    if(!items.length)return note(t("No committed results yet.","还没有已提交的判分结果。"));
    return grid([label("task"),label("status"),label("score"),label("queue"),label("durationMs"),label("finalTextMs"),
      t("Tokens","Token"),label("cost"),t("Inspect","下钻")],items.map(a=>{
      const details=[...(a.answer?[[t("Final request","最终请求"),a.answer.requestId],[label("callNumber"),num(a.answer.turn)]]:[]),
        ...Object.entries(a.phases||{}).map(([k,v])=>[t("Phase · ","公共阶段 · ")+timingName(k),ms(v)]),
        ...Object.entries(a.stages||{}).map(([k,v])=>[t("Stage · ","执行步骤 · ")+timingName(k),ms(v)])];
      return ['<details data-rid="'+esc(a.id)+'"><summary>'+esc(a.task)+'</summary><div class="ob-facts">'+
        small(a.id)+small(dtText(Date.parse(a.started)))+details.map(([k,v])=>'<div>'+small(k)+'<b>'+esc(v)+'</b></div>').join("")+
        small([...(a.errors||[]),...(a.warnings||[])].join(" · "))+'</div></details>'+
        small("#"+(a.ordinal??"—")+" · "+(a.selected?t("selected","正式选定"):t("history","历史尝试"))),
        badge(label(a.status),a.status==="completed"?"ok":"bad")+small(label(a.assessment)),
        num(a.score)+(a.success==null?"":a.success?" ✓":" ×"),ms(a.queueMs),ms(a.durationMs),
        ms(a.answer?.finalTextMs)+(a.answer?.truncated?small(t("Truncated","已截断")):"")+
          (a.answer&&a.answer.finalTextMs==null?small(t("No text","无正文")):""),
        num(a.tokens?.totalTokens)+(a.complete===false?small(t("Partial usage","用量不完整")):""),
        dollars(a.cost),button("attempt",label("requests"),a.id)+jump(a.id)];
    }));
  }
  function execution(d){
    const s=d.summary;
    const tool=d.tools.length?grid([t("Tool","工具"),t("Calls","调用"),t("Failure rate","失败率"),t("Repeated","重复"),
      t("Recovered","恢复"),t("Timed","有计时"),label("mean"),t("Max","最长"),t("Cumulative","累计")],
      d.tools.map(x=>[esc(x.name),num(x.calls),pct(x.completed?x.failures/x.completed:null)+small(x.failures+" / "+x.completed),
        num(x.repeated),num(x.recovered),x.timed+" / "+x.calls,ms(x.timed?x.durationMs/x.timed:null),
        ms(x.timed?x.maxMs:null),ms(x.timed?x.durationMs:null)])):note(t("No tool calls captured for this range.","当前范围没有可用的工具调用。"));
    const timings=rows=>rows.map(r=>({...r,name:timingName(r.name)}));
    const counts=s.errors.map(e=>badge(e.code+" × "+e.n,"bad")).join(" ");
    return filters(d)+panel(t("Attempts by duration","按耗时排列的尝试"),t("Open a row for phases and stages","展开题目查看阶段明细"),
      attemptTable(d.attempts.items)+pagination(d.attempts,"attemptOffset"))+
      panel(t("Tool calls","工具调用"),t("From trajectories · measured intervals only","来自轨迹 · 仅统计实测耗时"),tool+
        note(t("Repeated means the same function and arguments in one trajectory. A recovery is the next successful call of a failed tool. Parallel durations overlap.",
          "同一轨迹中函数与参数相同计为重复，工具失败后下一次成功计为恢复。并行调用的时长可能重叠。")))+
      panel(t("Run-wide execution times","整轮执行耗时"),"n="+s.attempted,
        heading(t("Public phases and queue","公共阶段与排队"))+distTable([{name:label("queue"),...s.queue},...timings(d.phases)],s.attempted)+
        (d.stages.length?heading(t("Execution steps","执行步骤"))+distTable(timings(d.stages),s.attempted):"")+
        note(t("Phases and stages overlap. Read the attempt duration directly from execution facts.",
          "公共阶段与执行步骤的计时可能重叠。总耗时采用该次尝试的执行记录。"))+
        (counts?heading(t("Failure codes","失败分类"))+counts:""));
  }
  function comparison(d){
    const c=d.comparison;
    const list=EPOCHS.filter(item=>item.epoch!==epoch).map(item=>[item.epoch,String(item.epoch)+" · "+dtText(item.started_at)]);
    const pick=SNAP?"":'<form class="ob-form">'+select("parent",[["",t("Linked parent","已关联的父轮次")],...list])+
      '<button class="ob-primary" type="submit">'+t("Compare","对比")+'</button></form>';
    if(!c)return pick+note(t("Choose another run to compare units with valid assessments in both runs.","选择另一轮实验，比较两轮中都有有效判分的题目。"));
    const basis=(k,title)=>[title,esc(d.basis[k]??"—"),esc(c.previousBasis[k]??"—")];
    return pick+panel(t("Run conditions","运行条件"),t("All attempts","全部尝试"),
      grid([t("Field","项目"),t("Current","本轮"),t("Reference","对照轮次")],[
        basis("benchmark",t("Benchmark","基准")),basis("model",t("Model","模型")),basis("scheduler",t("Scheduler","调度器")),
        basis("budget",t("Timeout · s","超时预算 · 秒")),[t("Retries","重试"),num(d.summary.retries),num(c.previousRetries)],
        [t("Valid assessments","有效判分"),num(d.summary.valid),num(c.previous)],
        [t("Sealed observations / attempts","观测封存数 / 尝试数"),d.summary.recorded+" / "+d.summary.attempted,c.previousRecorded+" / "+c.previousAttempts]
      ]))+panel(t("Change on shared units","共同判分题的变化"),"n="+c.common,
      note(t("Current minus ","本轮减去 ")+c.parent+t(" · Attempts "," · 尝试次数 ")+d.summary.attempted+" / "+c.previousAttempts)+
      grid([t("Metric","指标"),label("n"),t("Mean change","平均变化")],Object.entries(c.summary).map(([k,r])=>
        [esc(label(k)),r.n+" / "+c.common,k==="success"&&r.mean!=null?sign(r.mean*100)+" pp":sign(r.mean)+(k==="latencyMs"?" ms":k==="cost"?" USD":"")]))+
      note(t("Units here are matched by ID. Task versions and scoring rules have not been verified. Missing measurements are excluded per metric.",
        "此处按题目 ID 对照，未核验题目版本和判分规则。各指标单独排除缺测样本。"))+
      heading(t("Regressions or slower units","退化或耗时增加的题目"),t("Up to 20","最多 20 项"))+
      grid([label("task"),label("success"),label("score"),"Δ ms","Δ Token","Δ USD"],c.regressions.map(r=>
        [jump(r.attempt,r.task),sign(r.success),sign(r.score),sign(r.latencyMs),sign(r.tokens),sign(r.cost)])));
  }
  function inference(d){
    const items=d.measurements;
    const ais=items.filter(item=>item.kind==="aisbench"),rec=items.filter(item=>item.kind==="recommendation");
    let html="";
    if(ais.length)html+=panel("AISBench · P90",t("Last measured row per group","各组最后一行实测统计"),
      grid([label("task"),t("Concurrency","并发"),label("n"),label("errors"),"TTFT ms","TPOT ms","E2E ms","req/s","In tok/s","Out tok/s","Total tok/s"],
        ais.map(x=>[esc(x.task)+small(x.measured&&x.assessment==="valid"?t("Measured","实测"):t("Incomplete","不完整")),num(x.concurrency),num(x.requests),
          num(x.errors),num(x.ttftP90),num(x.tpotP90),num(x.e2eP90),num(x.throughput),num(x.inputRate),num(x.outputRate),num(x.totalRate)])));
    if(rec.length)html+=panel(t("Recommendation · non-streaming","推荐负载 · 非流式"),
      t("End-to-end latency only · warmup excluded","仅完整响应耗时 · 排除预热"),
      grid([label("task"),t("Warmup","预热"),label("n"),label("errors"),"P50","P90","P95","P99","req/s"],
        rec.map(x=>[esc(x.task),num(x.warmup),x.e2e.n+" / "+x.requests,num(x.errors),ms(x.e2e.p50),ms(x.e2e.p90),ms(x.e2e.p95),ms(x.e2e.p99),num(x.throughput)])));
    if(!html&&!METRICS_RAW)html=note(t("No engine or device measurement was reported for this run.","本轮没有已上报的推理引擎或设备数据。"));
    return html;
  }
  function render(){
    const node=root();
    if(!node)return;
    const legacy=$("#metpane");
    const data=state;
    legacy.hidden=!!data&&(section!=="inference"||!METRICS_RAW);
    if(!data){node.innerHTML="";return;}
    const oldForm=node.querySelector("form");
    if(oldForm?.contains(document.activeElement))return;
    const open=new Set([...node.querySelectorAll("details[open]")].map(el=>el.dataset.rid));
    const x=[...node.querySelectorAll(".ob-scroll")].map(el=>el.scrollLeft);
    const body={overview,requests,execution,comparison,inference}[section](data);
    const subtitle=[data.modelName,data.executor,data.basis.benchmark,dtText(data.updated)].filter(Boolean).map(esc).join(" · ");
    node.innerHTML='<div class="ob-head"><div>'+badge(data.finished?t("Finished","已结束"):t("Live · provisional","实时 · 暂定"),data.finished?"":"ok")+
      ' <strong>'+esc(t("Run metrics","运行指标"))+'</strong> <span>'+subtitle+'</span></div>'+
      (SNAP?"":button("refresh",t("Refresh","刷新")))+'</div>'+
      '<nav class="ob-nav">'+["overview","requests","execution","inference","comparison"].map(id=>button("section",label(id),id,
      'aria-pressed="'+(id===section)+'"')).join("")+'</nav>'+body;
    node.querySelectorAll("details").forEach(el=>{if(open.has(el.dataset.rid))el.open=true;});
    node.querySelectorAll(".ob-scroll").forEach((el,i)=>{el.scrollLeft=x[i]||0;});
  }
  function reset(){
    refreshDelay=500;
    clearTimeout(timer);timer=null;
    if(controller)controller.abort();
    state=null;query={};draft={};epoch=CUR_EPOCH;section="overview";dirty=false;render();
  }
  function schedule(immediate=false){
    if(epoch!==CUR_EPOCH)reset();
    if(SNAP){
      if(!SNAP.observations)return;
      state=SNAP.observations;loaded=performance.now();render();return;
    }
    if(!epoch||TAB!=="met"||document.hidden)return;
    dirty=true;
    if(immediate&&timer){clearTimeout(timer);timer=null;}
    if(!timer&&!busy)timer=setTimeout(refresh,immediate?0:refreshDelay);
  }
  async function refresh(){
    timer=null;
    if(busy||!epoch||TAB!=="met"||document.hidden)return;
    if(root()?.querySelector("form :focus")&&dirty){timer=setTimeout(refresh,500);return;}
    busy=true;dirty=false;
    const started=performance.now();
    controller=new AbortController();
    const params=new URLSearchParams({epoch,...query});
    try{
      const response=await fetch(apiUrl("/v1/observations?"+params),{signal:controller.signal,cache:"no-store"});
      if(!response.ok)throw Error("HTTP "+response.status);
      const data=await response.json();
      if(data.epoch!==epoch||controller.signal.aborted)return;
      state=data;loaded=performance.now();render();
      refreshDelay=Math.min(5000,Math.max(500,Math.round((performance.now()-started)*4)));
    }catch(error){
      if(!controller.signal.aborted){
        if(!state)root().innerHTML=note(t("Metrics unavailable. Check the collection service.","指标暂不可用，请检查采集服务。"));
        else root().querySelector(".ob-head span").textContent=t("Disconnected · last snapshot","已断开 · 上次快照");
      }
    }finally{busy=false;if(dirty)schedule();}
  }
  function change(next,filters={}){
    if(controller)controller.abort();
    section=next;query=filters;draft={};
    if(document.activeElement?.closest("#observationPanel"))document.activeElement.blur();
    $("#metricsScroll").scrollTop=0;
    if(SNAP||(!Object.keys(query).length&&state&&!state.model.offset&&state.model.matched===state.model.total))render();
    schedule(true);
  }
  async function openTrace(id,task){
    const before=CUR_EPOCH;
    const belongs=doc=>!task||traceField(doc,"task_id")===task;
    const match=entry=>belongs(entry.traj)&&(entry.session===id||traceField(entry.traj,"attempt_id")===id);
    let index=TRACES.findIndex(match);
    if(index<0&&SNAP){
      const doc=SNAP.docs?.find(item=>Array.isArray(item.steps)&&belongs(item)&&(item.trajectory_id===id||traceField(item,"attempt_id")===id));
      if(doc){addTrace(doc);index=TRACES.findIndex(match);}
    }
    if(index<0&&!SNAP){
      try {
        const response=await fetch(apiUrl("/v1/sessions/"+encodeURIComponent(id)+"?epoch="+encodeURIComponent(before)));
        const data=await response.json();
        const trace=(data.batches||[]).find(entry=>entry.kind==="trajectory"&&belongs(entry.data));
        if(before!==CUR_EPOCH)return;
        if(trace){addTrace(trace.data);index=TRACES.findIndex(match);}
      } catch { /* A missing trajectory still has a usable outcome. */ }
    }
    if(before!==CUR_EPOCH)return;
    if(index<0&&task){
      const label=labelsByTask().get(task)?.find(r=>r.attempt_id===id);
      if(label&&caseView.matches(label)){addPreview(label);index=TRACES.findIndex(match);}
    }
    if(index<0){toast(t("No trajectory for this attempt yet.","该尝试尚无可用轨迹。"));return;}
    AUTO_TAB=false;PENDING_SESSION=null;setTab("traj");selectTrace(index);
  }
  root().addEventListener("click",event=>{
    const target=event.target.closest("[data-ob]");
    if(!target)return;
    const {ob,value}=target.dataset;
    if(ob==="refresh")schedule(true);
    if(ob==="section")change(value);
    if(ob==="attempt"||ob==="source")change("requests",{[ob]:value,order:"time"});
    if(ob==="trace")void openTrace(value);
    if(ob==="reset")change(section);
    if(ob==="clear"){const {attempt,...rest}=query;change(section,rest);}
    if(ob==="page"){const [key,value2]=value.split("|");change(section,{...query,[key]:value2});}
  });
  // A live refresh may complete between a field losing focus and the user
  // clicking Apply. Preserve the unsent form independently of the active query.
  root().addEventListener("input",event=>{
    if(event.target.form)draft=Object.fromEntries(new FormData(event.target.form));
  });
  root().addEventListener("submit",event=>{
    event.preventDefault();
    const values=Object.fromEntries([...new FormData(event.target)].filter(([,v])=>!!v));
    if(query.attempt)values.attempt=query.attempt;
    change(section,values);
  });
  document.addEventListener("visibilitychange",()=>{if(!document.hidden)schedule(true);});
  setInterval(()=>{
    if(TAB!=="met"||SNAP||document.hidden)return;
    root().querySelectorAll("[data-wait],[data-elapsed]").forEach(el=>{el.textContent=ms(Number(el.dataset.wait??el.dataset.elapsed)+performance.now()-loaded);});
  },500);
  return {schedule,render,reset,openTrace,inference:()=>change("inference")};
})();
window.__observationsChanged=kind=>{
  observationView.schedule();
  if(!kind||kind==="evidence"||kind==="outcome"||kind==="finish"){
    REWARDS_REVISION++;
    ensureRewards(true);
  }
};
