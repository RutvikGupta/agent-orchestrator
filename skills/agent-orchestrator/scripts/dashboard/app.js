const $=(t,a={},...kids)=>{const e=document.createElement(t);for(const[k,v]of Object.entries(a)){if(k==="class")e.className=v;else if(k==="value")e.value=v;else if(k==="disabled")e.disabled=!!v;else if(k.startsWith("on"))e.addEventListener(k.slice(2),v);else e.setAttribute(k,v)}
for(const c of kids.flat())if(c!=null)e.append(c.nodeType?c:document.createTextNode(String(c)));return e};
const fmt=n=>n==null?"-":n<1000?String(n):n<1e6?(n/1000).toFixed(n<1e4?1:0)+"k":(n/1e6).toFixed(1)+"M";
const outcome=t=>t.phase==="parked"?"parked":t.closed&&t.state==="idle"?"completed":t.state;
const exitedLabel=t=>outcome(t);
const cls=s=>s==="running"?"s-running":s==="needs-decision"?"s-ask":s==="completed"?"s-completed":s==="parked"?"s-parked":s==="prepared"||s==="closed"||s==="idle"||s==="ended"||s==="stopped"?"s-idle":"s-bad";
// The attempt of its task that started an agent, once the task has had more than one.
const startedIn=(x,parent)=>x.taskAgent&&x.taskAttempt&&parent?.attempt>1?x.taskAttempt:null;
let sel=null,state=[],lastState="",lastDetail="",server=null;const IND=18;
// The tree's lines, for the rows shown, in tree order. For each row: `last`, it has no later
// sibling, so its parent's line ends at it; `cont[k]`, its ancestor at depth k has a later sibling,
// so that ancestor's line runs on through this row; `kids`, its own sub-agents are shown below it,
// so a line starts under it; `tone[k]`, the status (a row's `tone`, its dot's class) of the row at
// depth k that this row is or sits under, which colours the line at that depth beside this row.
function treeGuides(rows){const out=new Map(),path=[];
  for(let i=0;i<rows.length;i++){const d=rows[i].depth||0,cont=[],tone=[];path[d]=rows[i];
    const after=k=>{for(let j=i+1;j<rows.length;j++){const e=rows[j].depth||0;if(e<=k)return e===k}return false};
    for(let k=1;k<d;k++)cont[k]=after(k);
    for(let k=0;k<=d;k++)tone[k]=path[k]?.tone||"";
    out.set(rows[i].key,{last:d>0&&!after(d),cont,kids:(rows[i+1]?.depth||0)>d,tone})}
  return out}
// One tree cell's lines as background layers (--gi images, --gs sizes, --gp positions). The line
// of a row at depth d is 2px wide on whole pixels (a line on a half pixel blurs in a dimmed row),
// centred under its parent's arrow at 12+IND*(d-1)px, and runs the whole
// height of the row, so a parent's line ends at the bottom of its last child's row. Each stretch
// has the colour of the status it stands beside; the line that starts under an open parent has the
// parent's. `second` is the row's second line.
const TONES={"d-run":"var(--run)","d-ok":"var(--ok)","d-ask":"var(--ask)","d-bad":"var(--bad)","d-park":"var(--park)","d-review":"var(--ask)"};
function guideLayers(d,g,second){if(!g)return"";const L=[],x=k=>12+IND*(k-1)+"px",c=k=>TONES[g.tone?.[k]]||"var(--guide)";
  for(let k=1;k<d;k++)if(g.cont[k])L.push(["2px 100%",x(k)+" 0",c(k)]);
  if(d>0)L.push(["2px 100%",x(d)+" 0",c(d)]);
  if(g.kids)L.push(["2px "+(second?"100%":"30%"),x(d+1)+" 100%",c(d)]);
  return L.length?";--gi:"+L.map(l=>"linear-gradient("+l[2]+","+l[2]+")").join(",")+";--gs:"+L.map(l=>l[0]).join(",")+";--gp:"+L.map(l=>l[1]).join(","):""}
// A row with sub-agents opens while any agent under it runs and closes once none do; clicking its
// arrow, or the row itself, overrides that until the running state under it changes.
const manual=new Map(),live=new Map();
// The rows that are open without a click: a running agent, or a main session, with a running row
// somewhere under it. A finished agent's sub-agents stay closed, on every load too, even while one
// of them still runs: its row then says how many rows are hidden and how many of those run.
const autoOpen=tasks=>{const byKey=new Map(tasks.map(t=>[t.key,t])),open=new Set();
  for(const t of tasks)if(t.state==="running")for(let p=t.parentKey;p;p=byKey.get(p)?.parentKey){const up=byKey.get(p);if(up&&(up.main||up.state==="running"))open.add(p)}
  return open};
const isOpen=k=>{const a=!!live.get(k),m=manual.get(k);if(m&&m.auto===a)return m.open;manual.delete(k);return a};
// Sections whose older rows (finished and quiet a while; the server flags them) are shown, until
// "hide older" is clicked or the page reloads.
const olderShown=new Set();
// Rows and goal blocks are rebuilt when data changes; starting every pulse, and the stripes of a goal in
// work, at the page timeline's origin keeps rebuilt ones in step instead of restarting their beat.
// Rows that changed place glide from their old position to the new one (rising or dropping), and
// new rows fade in, instead of the order jumping.
const slide=(root,before)=>{if(!before.size||matchMedia("(prefers-reduced-motion: reduce)").matches)return;
  for(const b of root.querySelectorAll("tbody.session")){const old=before.get(b.dataset.key),dy=old==null?null:old-b.getBoundingClientRect().top;
    if(dy==null)b.animate([{opacity:0},{opacity:1}],{duration:350,easing:"ease-out"});
    else if(Math.abs(dy)>1)b.animate([{transform:"translateY("+dy+"px)"},{transform:"none"}],{duration:550,easing:"cubic-bezier(.2,.8,.2,1)"})}};
// A finished task whose result waits on review pulses purple, like a running one, until it is accepted.
const reviewing=t=>t.attention?.kind==="awaiting-review";
const syncPulses=root=>{for(const d of root.querySelectorAll(".dot.d-run,.dot.d-review,.g-work"))for(const a of d.getAnimations({subtree:true}))if(a.animationName)a.startTime=0};
const dotClass=t=>{const s=outcome(t);return reviewing(t)?"d-review":s==="running"?"d-run":s==="needs-decision"?"d-ask":s==="completed"?"d-ok":s==="parked"?"d-park":["idle","ended","prepared","closed"].includes(s)?"":"d-bad"};
// A row's elapsed time in the board's own format, but with no seconds once it passes a minute. A
// running row's is counted here from its start, every second (tick), so it moves between board
// reads; any other row shows what the board sent. A parked task does not count up.
function elapsedText(ms){const s=Math.max(0,Math.round(ms/1000)),p=n=>String(n).padStart(2,"0"),d=Math.floor(s/86400);
  return s<60?s+"s":s<3600?Math.floor(s/60)+"m":s<86400?Math.floor(s/3600)+"h"+p(Math.floor(s%3600/60))+"m":d<30?d+"d"+Math.floor(s%86400/3600)+"h":d<365?Math.floor(d/30)+"mo"+d%30+"d":Math.floor(d/365)+"y"+Math.floor(d%365/30)+"mo"}
const shortElapsed=text=>String(text??"").replace(/^(\d+m)\d+s$/,"$1"),ticking=t=>t.state==="running"&&t.phase!=="parked"&&t.remote?.elapsedMs==null&&Number.isFinite(Date.parse(t.startedAt));
const sectionTitle=run=>run.goal||run.id.replace(/^\d{8}-\d{6}-/,"");
// A section's heading shows at most about 60 characters of its title, cut at a word, so a long goal
// does not push the tables down; the whole title shows under it once the pointer rests on it
// (the pointerover listener near the end of this file).
const TITLE_MAX=60,shortTitle=text=>text.length<=TITLE_MAX?text:text.slice(0,TITLE_MAX).replace(/\s+\S*$/,"").replace(/[\s,;:.(-]+$/,"")+"…";
// A session's activity line, after a short marker while it is stuck on one failing command.
const nowText=t=>(t.stuck?"stuck: `"+(t.stuck.command.length>30?t.stuck.command.slice(0,29)+"…":t.stuck.command)+"` failed "+t.stuck.failures+"× · ":"")+(t.now||"");
// Choosing a row marks it and paints its details at once from the board already loaded; the table and
// the row's log refresh behind it.
function choose(el){if(!el)return;sel=el.dataset.key;
  for(const b of document.querySelectorAll("tbody.session.sel"))b.classList.remove("sel");el.classList.add("sel");
  compose();document.querySelector("main").classList.remove("no-detail");detail();lastState="";refresh()}
// Choose a session from the attention lane as its row would be chosen, opening the rows above it
// (an open stays until the running state under that row changes) and scrolling its row into view.
function reveal(key){const[runId,taskKey]=key.split("/"),run=state.find(r=>r.id===runId),byKey=new Map((run?.tasks||[]).map(t=>[t.key,t]));
  for(let p=byKey.get(taskKey)?.parentKey;p;p=byKey.get(p)?.parentKey){const k=runId+"/"+p;if(!isOpen(k))manual.set(k,{open:true,auto:!!live.get(k)})}
  sel=key;compose();lastState="";document.querySelector("main").classList.remove("no-detail");
  const at='[data-key="'+CSS.escape(key)+'"]';
  refresh().then(()=>{document.querySelector("tbody.session"+at)?.scrollIntoView({block:"nearest",inline:"nearest"});return detail()})}
// Close the details panel: the table takes the full width until a session is chosen again.
function closeDetail(){sel=null;lastDetail="";lastState="";document.querySelector("main").classList.add("no-detail");refresh()}
document.addEventListener("keydown",e=>{if(lightbox){if(e.key==="Escape"){e.preventDefault();e.stopPropagation();closeLightbox();return}if(lightbox.images.length>1&&(e.key==="ArrowLeft"||e.key==="ArrowRight")){e.preventDefault();stepLightbox(e.key==="ArrowRight"?1:-1);return}if(e.key==="Tab"){trapLightboxFocus(e);return}}if(e.key==="Escape"&&sel&&!e.target?.closest?.("#compose"))closeDetail()});
// Clicking anywhere on a row with sub-agents opens it; clicking it again while it is chosen closes it.
function toggleRow(row){const k=row?.dataset.key;if(!k||!row.querySelector(".caret[data-key]"))return;
  const open=sel===k?!isOpen(k):true;if(open!==isOpen(k))manual.set(k,{open,auto:!!live.get(k)})}
const pick=row=>{toggleRow(row);choose(row)};
document.getElementById("runs").addEventListener("click",e=>{const cr=e.target.closest(".caret[data-key]");
  if(cr){const k=cr.dataset.key;manual.set(k,{open:!isOpen(k),auto:!!live.get(k)});lastState="";refresh();return}
  const ob=e.target.closest(".older[data-run]");if(ob){const r=ob.dataset.run;if(!olderShown.delete(r))olderShown.add(r);redrawSection(r);return}
  if(!getSelection().isCollapsed)return;const a=e.target.closest(".attn[data-key]");if(a)reveal(a.dataset.key);else pick(e.target.closest("tbody.session"))});
document.getElementById("runs").addEventListener("pointerover",e=>{const row=e.target.closest("tbody.session");if(row&&row.dataset.key!==sel)preload(row.dataset.key)});
document.getElementById("runs").addEventListener("focusin",e=>{if(refocusing)return;const row=e.target.closest("tbody.session");if(row&&row.dataset.key!==sel)preload(row.dataset.key)});
document.getElementById("runs").addEventListener("keydown",e=>{if(e.key!=="Enter")return;const a=e.target.closest(".attn[data-key]");if(a)return reveal(a.dataset.key);
  pick(e.target.closest("tbody.session"))});
document.getElementById("runs").addEventListener("focusout",()=>{setTimeout(catchUp,0)});
// Ask once, only after a deliberate click on the attention count. Remember a dismissed prompt
// too, so polling, reconnecting and reloading the dashboard never ask again.
let notificationAsked=false;
function askNotifications(){
  if(!("Notification" in window)||Notification.permission!=="default"||notificationAsked)return;
  try{if(localStorage.getItem("orchNotificationAsked"))return;localStorage.setItem("orchNotificationAsked","1")}catch{}
  notificationAsked=true;Notification.requestPermission().catch(()=>{});
}
const needButton=document.getElementById("need");
needButton.addEventListener("click",()=>{document.getElementById("runs").scrollTo({top:0});askNotifications()});
needButton.addEventListener("keydown",e=>{if(e.key==="Enter"||e.key===" "){e.preventDefault();needButton.click()}});
// Hold a panel still while the user presses in it, has text selected in it, or types in an inbox
// reply field inside it, so an update does not wipe the selection or interrupt typing.
let pressed=null,behind=false;
const holding=el=>{if(!el)return false;if(pressed&&el.contains(pressed))return true;const a=document.activeElement;if(a&&el.contains(a)&&/^(INPUT|TEXTAREA)$/.test(a.tagName))return true;const s=getSelection();return !!s&&!s.isCollapsed&&el.contains(s.anchorNode)};
function catchUp(){const board=document.getElementById("board")||document.getElementById("runs");if(!behind||holding(board)||holding(document.getElementById("inbox"))||holding(document.getElementById("detail")))return;behind=false;lastState="";lastDetail="";refresh().then(detail)}
// A press holds its panel from pointerdown until pointerup or pointercancel, so the click that follows
// lands on the very element that was pressed, never on one a redraw put in its place; then one
// pending redraw catches up, after the click has been handled.
const release=()=>{pressed=null;setTimeout(catchUp,0)};
document.addEventListener("pointerdown",e=>{pressed=e.target},true);
document.addEventListener("pointerup",release,true);
document.addEventListener("pointercancel",release,true);
document.addEventListener("selectionchange",()=>{if(getSelection().isCollapsed)catchUp()});
async function refresh(){
  // Reads overlap (a click, a push and the timer all start one). One that started earlier but answers
  // after a newer one is dropped, so the board never steps back to a state before a message was stored.
  const mine=refresh.sent=(refresh.sent||0)+1;
  // A read that never answers (a stopped or hung server) would hold every later refresh behind it,
  // so it is given up after 20 seconds: the page says "disconnected" and reads again.
  const limit=typeof AbortSignal!=="undefined"&&AbortSignal.timeout?{signal:AbortSignal.timeout(20000)}:{};
  let text,heavy={running:0,waiting:0},stale=null;try{const r=await fetch("api/state",limit),v=r.headers.get("x-orch-server");if(server&&v&&v!==server){keepState();location.reload();return}server=v;heavy=JSON.parse(r.headers.get("x-orch-heavy")||"null")||heavy;text=await r.text();stale=staleNote(r,text)}catch{const st=document.getElementById("stamp");st.className="live off";st.textContent="disconnected";st.title="";return}
  if(mine<(refresh.applied||0))return;refresh.applied=mine;
  // The mark follows every answer, whether or not the board changed: a green dot while the board is
  // current, red "stale: <reason>" while it is a cached one (or the server has none to send yet).
  const st=document.getElementById("stamp"),now=new Date().toLocaleTimeString();
  if(stale){st.className="live off";st.textContent="stale: "+(stale.why.length>100?stale.why.slice(0,99)+"…":stale.why);
    st.title=(stale.failed?"no board from the server":"showing a cached board"+(stale.age==null?"":", "+dur(stale.age*1000)+" old"))+": "+stale.why+" · checked "+now}
  else{st.className="live";st.textContent="";st.title=""}
  if(stale?.failed)return; // an error body is not a board: the one on the page stays
  const heavyText=" · heavy: "+heavy.running+" running, "+heavy.waiting+" waiting";
  const grand=document.getElementById("grand");grand.textContent=grand.textContent.replace(/ · heavy:.*$/, "")+heavyText;
  if(text===lastState)return;
  const root=document.getElementById("board")||document.getElementById("runs");
  if(holding(root)){behind=true;return}lastState=text;state=JSON.parse(text);
  let tin=0,tout=0,running=0;
  renderInbox();
  const before=new Map([...root.querySelectorAll("tbody.session")].map(b=>[b.dataset.key,b.getBoundingClientRect().top]));
  // The board keeps its focus across the redraw.
  const focus=focusedOn(root);
  root.replaceChildren();
  if(!state.length)root.append($("p",{class:"muted empty"},"No runs active recently."));
  const dig=digestNode();if(dig)root.append(dig);
  // The attention lane: what needs someone now across every section, in the server's order (most
  // urgent kind first, then the longest waiting); shown only when something does. Items addressed
  // to the user come first and alone make the header's count; items an agent must act on (`to` is
  // "agent") follow, muted, each "for" that agent. An item whose agent is gone is the user's.
  const lane=state.flatMap(run=>(run.attention||[]).map(a=>({...a,run,k:run.id+"/"+a.key}))).sort((a,b)=>a.rank-b.rank||a.sinceMs-b.sinceMs);
  const hasInbox=state.some(r=>Array.isArray(r.inbox));
  const laneItems=hasInbox?lane.filter(a=>!(a.to!=="agent"&&(a.kind==="question"||a.kind==="needs-decision"||a.label==="usage limit"))&&!(a.to==="agent"&&a.kind==="awaiting-review")):lane;
  const forUser=laneItems.filter(a=>a.to!=="agent"),theirs=laneItems.filter(a=>a.to==="agent");
  const openCount=hasInbox?state.reduce((n,r)=>n+(r.inbox||[]).length,0):forUser.length;
  const need=document.getElementById("need");need.hidden=!openCount;need.textContent=openCount+(openCount===1?" needs":" need")+" attention";
  const attn=a=>$("div",{class:"attn a-"+a.kind+(a.to==="agent"?" for-agent":"")+(sel===a.k?" sel":""),"data-key":a.k,tabindex:"0",role:"button",...(a.to==="agent"?{style:"opacity:.6"}:{})},
    $("span",{class:"tag",...(a.kind==="question"?{style:"color:var(--ask)"}:{})},a.label),$("b",{},a.name||a.id),$("span",{class:"where"},a.runGoal||(a.runId?a.runId.replace(/^\d{8}-\d{6}-/,""):sectionTitle(a.run))),
    a.sinceMs?$("span",{class:"tick","data-since":String(a.sinceMs)},dur(Date.now()-a.sinceMs)):null,
    $("span",{class:"why"},a.reason.replace(/^(waiting|no events for) [^·]+(· )?/,"")),
    a.to==="agent"?$("span",{class:"muted",style:"flex:none"},"for "+a.agent)
      :a.gone&&a.agent?$("span",{style:"color:var(--bad)"},a.agent+" "+(a.agentState||"is gone")):null);
  if(laneItems.length)root.append($("div",{class:"lane"},...(forUser.length?[$("h2",{},"Needs attention"),...forUser.map(attn)]:[]),
    ...(theirs.length?[$("h2",{class:"muted"},"For agents"),...theirs.map(attn)]:[])));
  tick();
  for(const run of state){tin+=run.totals.tokensIn;tout+=run.totals.tokensOut;running+=run.totals.running;root.append(sectionView(run))}
  refocus(root,focus);
  syncPulses(root);
  slide(root,before);
  document.getElementById("grand").textContent=running+" running · "+fmt(tin)+" in / "+fmt(tout)+" out"+heavyText;
  compose();
}
// What a read of the board says about itself. The server marks a cached board (it could not rebuild one)
// with x-orch-stale, its age in seconds, and x-orch-error, the first line of why. A refusal (503 while the
// first board builds, 500 with nothing cached) has an error for a body, not a board. Null for a fresh board.
function staleNote(r,body){const age=r.headers.get("x-orch-stale"),head=r.headers.get("x-orch-error"),refused=r.ok===false;if(!refused&&age==null&&head==null)return null;
  let why=String(head||"");
  if(!why.trim()&&refused){try{why=String(JSON.parse(body)?.error||"")}catch{why=String(body||"")}}
  why=why.split("\n")[0].trim()||(refused?"HTTP "+r.status:"cached board");
  const n=age==null||age===""?NaN:Number(age);return{why,age:Number.isFinite(n)?n:null,failed:refused}}
const clock=ms=>{const d=new Date(ms),t=d.toLocaleTimeString([],{hour:"2-digit",minute:"2-digit"});return d.toDateString()===new Date().toDateString()?t:d.toLocaleDateString([],{month:"short",day:"numeric"})+" "+t};
const notesOpen=new Set();
function notesView(r,multiple){
  const n=r.notes.length;
  return $("details",{class:"shared-notes",...(notesOpen.has(r.id)?{open:""}:{}),ontoggle:e=>{
    if(e.currentTarget.open)notesOpen.add(r.id);else notesOpen.delete(r.id)}},
    $("summary",{"data-run":r.id},n+" shared note"+(n===1?"":"s")+(multiple?" · "+shortTitle(sectionTitle(r)):"")),
    ...r.notes.map(note=>{
      const since=Date.parse(note.time);
      return $("div",{class:"shared-note"},
        $("div",{class:"muted"},note.name||note.task,Number.isFinite(since)?[" · ",$("span",{class:"note-age","data-since":String(since)},dur(Date.now()-since))," ago"]:null),
        note.text,note.files?.length?$("small",{class:"muted"},note.files.join(", ")):null)}))}
// One section of the board: its header and its session tree. A task that `rename` named shows its name,
// with its id in the tooltip; the id stays the row's key. Only orch.mjs tasks have names.
function sectionView(run){
  // One <tbody> per session, so its row and its activity line hover and select as one item.
  const byKey=new Map(run.tasks.map(t=>[t.key,t])),open=autoOpen(run.tasks);
  for(const t of run.tasks)live.set(run.id+"/"+t.key,open.has(t.key));
  // Older rows stay folded away unless the section shows them; the chosen session and the rows
  // above it always show. Arrows and "+N hidden" count only the rows listed.
  const chosen=new Set();if(sel?.startsWith(run.id+"/"))for(let k=sel.slice(run.id.length+1);k;k=byKey.get(k)?.parentKey)chosen.add(k);
  const older=new Set(run.tasks.filter(t=>t.older&&!chosen.has(t.key))),showOlder=olderShown.has(run.id);
  const listed=run.tasks.filter(t=>showOlder||!older.has(t)),kids=new Map(),below=new Map(),busy=new Map();
  for(const t of listed){if(t.parentKey)kids.set(t.parentKey,(kids.get(t.parentKey)||0)+1);for(let p=t.parentKey;p;p=byKey.get(p)?.parentKey){below.set(p,(below.get(p)||0)+1);if(t.state==="running")busy.set(p,(busy.get(p)||0)+1)}}
  const hiddenBy=t=>{for(let p=t.parentKey;p;p=byKey.get(p)?.parentKey)if(!isOpen(run.id+"/"+p))return true;return false};
  const shown=listed.filter(t=>!hiddenBy(t)),guides=treeGuides(shown.map(t=>({key:t.key,depth:t.depth,tone:dotClass(t)})));
  const items=new Map((run.runs||[]).flatMap(r=>r.work?.items||[]).map(i=>[i.run+"/"+i.id,i]));
  const rows=shown.map(t=>{
    const key=run.id+"/"+t.key,c="session"+(sel===key?" sel":"")+(t.closed?" closed":"")+(reviewing(t)?" reviewing":""),nk=kids.get(t.key)||0,nd=below.get(t.key)||0,shut=nk>0&&!isOpen(key);
    const indent=(w,second)=>({class:"name",style:"padding-left:"+(6+t.depth*IND+w)+"px;--pad:"+(4+t.depth*IND)+"px"+guideLayers(t.depth,guides.get(t.key),second)});
    return $("tbody",{class:c,"data-key":key,tabindex:"0"},$("tr",{},
      $("td",{...indent(0)},
        nk?$("span",{class:"caret "+dotClass(t),"data-key":key},shut?"▶":"▼"):$("span",{class:"caret blank"}),
        $("span",{class:"dot "+dotClass(t)}),t.main?$("b",{},"main session"):t.name?$("span",{},t.name):t.id,
        t.scopeViolations?.length?$("span",{class:"warn",title:"changed outside its planned files:\n"+t.scopeViolations.join("\n")},"⚠"):null,
        t.inbox?.unread>0?$("span",{class:"mail"},"✉ "+t.inbox.unread+" waiting"):null,
        shut&&nd?$("span",{class:"more"},"+"+nd+" hidden"+(busy.get(t.key)?" · "+busy.get(t.key)+" running":"")):null),$("td",{},t.coordinator?"coordinator":t.kind||t.agent),$("td",{},t.modelLabel),$("td",{},t.mode),
      $("td",{class:"state "+(reviewing(t)?"s-ask":cls(outcome(t)))},exitedLabel(t)+(outcome(t)==="running"?t.interrupting?" · resuming":t.idle?" · idle"+(t.reported?" · reported":""):"":"")),$("td",ticking(t)?{class:"num el","data-start":String(Date.parse(t.startedAt)),...(items.has(t.run+"/"+t.id)?{class:"num el paced","data-item":t.run+"/"+t.id,...paceOf(items.get(t.run+"/"+t.id),Date.now())}:{})}:{class:"num"},ticking(t)?elapsedText(Date.now()-Date.parse(t.startedAt)):shortElapsed(t.elapsed)),$("td",{class:"num"},t.steps),
      $("td",{class:"num"},(t.tokensExact?"":"~")+fmt(t.tokensIn)),$("td",{class:"num"},(t.tokensExact?"":"~")+fmt(t.tokensOut)),
      $("td",{},t.session?t.session.slice(0,8):"-")),
      $("tr",{class:"nowrow"},$("td",{...indent(32,true),colspan:"10"},nowText(t))))});
  // The run's goal as its title, with a short status after it. The heading has no tooltip.
  const tt=run.totals,ap=tt.exact?"":"~",started=clock(Date.parse(run.createdAt)),awaiting=(run.attention||[]).filter(a=>a.kind==="awaiting-review").length;
  const summary=[tt.running?tt.running+" running":null,tt.finished?tt.finished+" finished":null,awaiting?awaiting+" awaiting review":null,ap+fmt(tt.tokensIn)+" in / "+ap+fmt(tt.tokensOut)+" out","started "+started,!run.running&&run.activeMs?"last active "+clock(run.activeMs):null].filter(Boolean).join(" · ");
  const worked=(run.runs||[]).filter(r=>r.work),current=currentRuns(worked),folded=older.size+worked.length-current.length;
  const toggle=folded?$("button",{class:"older","data-run":run.id},showOlder?"hide older":"show "+folded+" older"):null;
  return $("div",{class:"run","data-run":run.id},$("h2",{},sectionTitle(run).length>TITLE_MAX?$("span",{class:"ttl","data-run":run.id,"data-full":sectionTitle(run)},shortTitle(sectionTitle(run))):sectionTitle(run),$("span",{class:"sub"}," · "+summary),toggle),
    ...runWorkNodes(showOlder?worked:current,sectionTitle(run)),
    $("table",{},$("thead",{},$("tr",{},$("th",{},"task"),$("th",{},"agent"),$("th",{},"model"),$("th",{},"mode"),$("th",{},"state"),$("th",{class:"num"},"elapsed"),
      $("th",{class:"num"},"steps"),$("th",{class:"num"},"tokens in"),$("th",{class:"num"},"out"),$("th",{},"session"))),...(rows.length?rows:[$("tbody",{},$("tr",{},$("td",{colspan:"10",class:"muted"},older.size?"every row is older; show them from the header":"no tasks yet")))])),
    ...(run.runs||[]).filter(r=>r.notes?.length).map(r=>notesView(r,run.runs.length>1)),
  )}
// A redraw replaces every element of the board. The one that had focus (a tree row by its task key,
// an attention item, or a section's "older" toggle) is found again and focused without scrolling, so
// Tab and Enter keep working. Focus outside the board, such as in the message box, is never taken.
// The details panel passes its own `keys` (PANEL_FOCUS).
const FOCUS_KEYS=[["tbody.session",["key"]],[".attn",["key"]],[".older",["run"]],[".shared-notes summary",["run"]],[".run-work .pgoal",["run","goal"]]];
function focusedOn(root,keys=FOCUS_KEYS){const a=document.activeElement;if(!a||a===root||!root.contains(a))return null;
  const hit=keys.find(([s])=>a.matches(s));
  return hit?hit[0]+hit[1].map(k=>"[data-"+k+'="'+CSS.escape(a.dataset[k]??"")+'"]').join(""):null}
let refocusing=false; // the focusin handler leaves a refocused row's log alone
function refocus(root,selector){const el=selector&&root.querySelector(selector);if(!el||document.activeElement===el)return;
  refocusing=true;try{el.focus({preventScroll:true})}finally{refocusing=false}}
// A section's own toggle redraws just that section from the board already loaded, even while text
// is selected elsewhere on the board, which holds every other redraw back.
function redrawSection(id){const root=document.getElementById("board")||document.getElementById("runs"),run=state.find(r=>r.id===id),old=root.querySelector('.run[data-run="'+CSS.escape(id)+'"]');
  if(!run||!old){lastState="";refresh();return}
  const focus=focusedOn(root),fresh=sectionView(run);old.replaceWith(fresh);refocus(root,focus);syncPulses(fresh)}
// Decision inbox UI: open cards oldest first in #inbox above #board (which rebuilds on polls,
// leaving #inbox untouched so typing survives redraws), in-place answering, collapsed Answered
// list, and collapsed per-run digest of routine completions.
const inboxDrafts=new Map(),inboxSending=new Set(),inboxError=new Map(),digestOpen=new Set();
let answeredOpen=false,lastInbox="";
const INBOX_KIND_LABEL={question:"question",todo:"to-do","needs-decision":"decision","usage-limit":"usage limit"};
let lightbox=null;
const safeInboxImgUrl=u=>typeof u==="string"&&u.startsWith("api/inbox/image?");
function lightboxFocusable(){const box=document.getElementById("lightbox");return box?[...box.querySelectorAll("button")].filter(b=>!b.disabled):[]}
function trapLightboxFocus(e){const list=lightboxFocusable();if(!list.length)return;const first=list[0],last=list[list.length-1],cur=document.activeElement;
  if(e.shiftKey){if(cur===first||!list.includes(cur)){e.preventDefault();last.focus()}}else if(cur===last||!list.includes(cur)){e.preventDefault();first.focus()}}
function renderLightbox(){const box=document.getElementById("lightbox");if(!box)return null;if(!lightbox){box.replaceChildren();box.hidden=true;return null}
  const{images,index}=lightbox,img=images[index],many=images.length>1,name=img.name||("Image "+(index+1));
  box.setAttribute("aria-label","Image preview: "+name+(many?" ("+(index+1)+" of "+images.length+")":""));
  const closeBtn=$("button",{type:"button",class:"lb-btn lb-close","aria-label":"Close image preview",onclick:closeLightbox},"×");
  const prevBtn=many?$("button",{type:"button",class:"lb-btn lb-nav lb-prev","aria-label":"Previous image",onclick:()=>stepLightbox(-1)},"‹"):null;
  const nextBtn=many?$("button",{type:"button",class:"lb-btn lb-nav lb-next","aria-label":"Next image",onclick:()=>stepLightbox(1)},"›"):null;
  box.replaceChildren(
    $("div",{class:"lb-bar"},$("span",{class:"lb-name"},name+(many?" · "+(index+1)+" / "+images.length:"")),closeBtn),
    $("div",{class:"lb-stage"},prevBtn,$("img",{class:"lb-img",src:img.url,alt:name}),nextBtn));
  box.hidden=false;return closeBtn}
function openLightbox(images,index=0,opener=null){const valid=(images||[]).filter(i=>safeInboxImgUrl(i?.url));if(!valid.length)return;
  lightbox={images:valid,index:Math.max(0,Math.min(index,valid.length-1)),opener:opener||document.activeElement};
  renderLightbox()?.focus?.()}
function stepLightbox(delta){if(!lightbox||lightbox.images.length<2)return;
  const cur=document.activeElement,keep=cur?.classList?.contains("lb-prev")?".lb-prev":cur?.classList?.contains("lb-next")?".lb-next":".lb-close";
  const n=lightbox.images.length;lightbox.index=(lightbox.index+delta+n)%n;renderLightbox();
  const box=document.getElementById("lightbox");(box?.querySelector(keep)||box?.querySelector(".lb-close"))?.focus?.()}
function closeLightbox(){if(!lightbox)return;const opener=lightbox.opener;lightbox=null;renderLightbox();
  if(opener&&typeof opener.focus==="function"&&(!("isConnected" in opener)||opener.isConnected))opener.focus()}
document.getElementById("lightbox")?.addEventListener("click",e=>{if(e.target===e.currentTarget||e.target?.classList?.contains("lb-stage"))closeLightbox()});
function inboxImagesView(card){const imgs=(card.images||[]).filter(i=>safeInboxImgUrl(i?.url));if(!imgs.length)return null;
  return $("div",{class:"ic-images",role:"group","aria-label":"Attached images"},...imgs.map((img,i)=>{const name=img.name||("Image "+(i+1));
    return $("button",{type:"button",class:"ic-thumb","aria-label":"View full size: "+name,onclick:e=>openLightbox(imgs,i,e?.currentTarget||null)},
      $("img",{src:img.url,alt:name,loading:"lazy"}))}))}
function inboxRunLabel(item){return item.runGoal||(item.runId?item.runId.replace(/^\d{8}-\d{6}-/,""):"")}
function inboxCardView(card,hasKey){
  const busy=inboxSending.has(card.id),err=inboxError.get(card.id);
  const who=card.task?(card.taskName||card.task):"session";
  const opts=(card.options||[]).map(opt=>{const rec=card.recommend&&opt===card.recommend;
    return $("button",{type:"button",class:"ic-opt"+(rec?" rec":""),"data-option":opt,disabled:busy||!hasKey,onclick:()=>answerInbox(card,{answer:opt})},
      opt,rec?$("span",{class:"rec-badge"},"recommended"):null)});
  const approveReject=card.kind==="question"&&!opts.length?[
    $("button",{type:"button",class:"ic-approve","data-answer":"Approve",disabled:busy||!hasKey,onclick:()=>answerInbox(card,{answer:"Approve"})},"Approve"),
    $("button",{type:"button",class:"ic-reject","data-answer":"Reject",disabled:busy||!hasKey,onclick:()=>answerInbox(card,{answer:"Reject"})},"Reject"),
  ]:[];
  const doneBtn=card.kind==="todo"?$("button",{type:"button",class:"ic-done","data-done":card.id,disabled:busy||!hasKey,onclick:()=>answerInbox(card,{done:true})},"Done"):null;
  const images=inboxImagesView(card);
  const form=$("form",{class:"ic-reply",onsubmit:e=>{e.preventDefault();const v=(inboxDrafts.get(card.id)||"").trim();if(v)answerInbox(card,{answer:v})}},
    $("input",{type:"text",name:"reply",class:"ic-input","data-inbox-input":card.id,placeholder:card.kind==="todo"?"Optional note or reply…":"Write a reply…",value:inboxDrafts.get(card.id)||"",disabled:busy,oninput:e=>{inboxDrafts.set(card.id,e.target.value)}}),
    $("button",{type:"submit",class:"ic-send",disabled:busy||!hasKey},busy?"Sending…":"Send"));
  return $("div",{class:"inbox-card k-"+card.kind,"data-inbox-id":card.id,"data-kind":card.kind},
    $("div",{class:"ic-head"},
      $("span",{class:"tag"},INBOX_KIND_LABEL[card.kind]||card.kind),
      $("b",{class:"ic-who"},who),
      $("span",{class:"muted"},"· "+card.agent+(inboxRunLabel(card)?" · "+inboxRunLabel(card):"")),
      card.sinceMs?$("span",{class:"tick","data-since":String(card.sinceMs)},dur(Date.now()-card.sinceMs)):null,
      card.targetKey?$("button",{type:"button",class:"linkish ic-ctx","data-key":card.targetKey,onclick:()=>reveal(card.targetKey)},card.task?"View task":"View session"):null),
    card.title?$("div",{class:"ic-title"},card.title):null,
    $("pre",{class:"ic-q"},card.question),
    card.link?$("div",{class:"ic-ext"},$("a",{href:card.link,target:"_blank",rel:"noopener noreferrer"},card.link)):null,
    images,
    card.agentGone?$("div",{class:"ic-note bad"},card.agentGone):card.passed?.length?$("div",{class:"ic-note muted"},"passed on: "+card.passed.join("; ")):null,
    opts.length||doneBtn||approveReject.length?$("div",{class:"ic-actions"},...opts,...approveReject,doneBtn):null,
    form,
    err?$("p",{class:"ic-status bad"},err):null);
}
function inboxAnsweredRow(item){
  const who=item.task?(item.taskName||item.task):"session";
  return $("div",{class:"ic-ans-row","data-inbox-id":item.id},
    $("span",{class:"tag"},INBOX_KIND_LABEL[item.kind]||item.kind),
    $("b",{},who),
    $("span",{class:"muted"},item.title||item.question),
    $("span",{class:"ic-ans-val"},item.answer||"Done"),
    item.answeredAt?$("span",{class:"muted ic-ans-time"},timeText(item.answeredAt)):null,
    inboxImagesView(item));
}
function renderInbox(force=false){
  const box=document.getElementById("inbox");if(!box)return;
  const open=state.flatMap(r=>r.inbox||[]).sort((a,b)=>a.sinceMs-b.sinceMs||String(a.id).localeCompare(String(b.id)));
  const answered=state.flatMap(r=>r.inboxAnswered||[]).sort((a,b)=>(Date.parse(b.answeredAt)||0)-(Date.parse(a.answeredAt)||0));
  const hasKey=typeof sendKey==="function"&&!!sendKey();
  const sig=JSON.stringify({open,answered,hasKey,answeredOpen,sending:[...inboxSending].sort(),errors:[...inboxError].sort()});
  if(!force&&sig===lastInbox)return;
  if(!force&&holding(box)){behind=true;return}
  lastInbox=sig;
  if(!open.length&&!answered.length){box.replaceChildren();box.hidden=true;return}
  const ansToggle=answered.length?$("button",{type:"button",class:"ic-ans-toggle","aria-expanded":String(answeredOpen),onclick:()=>{answeredOpen=!answeredOpen;renderInbox(true)}},(answeredOpen?"▼ ":"▶ ")+"Answered ("+answered.length+")"):null;
  box.replaceChildren($("section",{class:"inbox","aria-label":"Inbox"},
    $("div",{class:"inbox-head"},$("h2",{},"Inbox"+(open.length?" ("+open.length+")":"")),ansToggle),
    open.length&&!hasKey?$("p",{class:"inbox-note muted"},NO_KEY):null,
    ...(open.length?open.map(c=>inboxCardView(c,hasKey)):[$("p",{class:"muted inbox-empty"},"Nothing needs your answer right now.")]),
    ...(answeredOpen&&answered.length?[$("div",{class:"ic-answered-list"},...answered.map(inboxAnsweredRow))]:[])));
  box.hidden=false;
}
// A run's goals and its agents' work, from what the server sent (runWork in dashboard-state.mjs). The bar has
// one block per goal, and only a goal recorded as met is a full one: no count of finished tasks fills it.
// The page works out the rest itself every second (moveProgress), from start times.
const WORK_PARTS=["done","review","running","needs","waiting"];
const workTotal=w=>WORK_PARTS.reduce((n,k)=>n+w[k],0);
// How much of a stage is done after `x` times its usual time: it grows quickly, then ever slower, and
// never reaches 1. The powers come from past tasks: commands vary far more than agents, so theirs is flatter.
const shareAt=(x,kind)=>kind==="command"?x**.5/(x**.5+1):x**.8/(x**.8+.5);
// One task at `now`: how far it is (`value`, 0 to 1), its whole usual time, what is left of it, and whether
// someone works on it (`live`; also a task it started, while it is parked) and has for twice as long as usual (`late`). Past tasks still needed about 0.65
// of their usual time wherever they were between half and one and a half times it, so no less is left until then.
function itemAt(item,now){let usual=0,got=0,left=0,live=Boolean(item.helped),late=false;
  for(const s of item.stages){const on=s.since.length>0,ms=s.since.reduce((n,at)=>n+Math.max(0,now-at),s.spent);usual+=s.usual;
    live=live||(on&&item.part!=="done");if(s.done||item.part==="done"){got+=s.usual;continue}
    got+=s.usual*shareAt(ms/s.usual,item.kind);if(on&&ms>=2*s.usual)late=true;else left+=Math.max(on?.65*s.usual:0,s.usual-ms)}
  return{value:got/usual,usual,left,live,late}}
// The time left until the last task ends, after the tasks each one waits for; `late` when that path has a late task.
function timeLeft(items){const at=new Map(items.map(e=>[e.item.run+"/"+e.item.id,e])),known=new Map();
  const path=e=>{if(known.has(e))return known.get(e);known.set(e,{ms:0,late:false});
    const before=longest((e.item.after||[]).map(id=>at.get(e.item.run+"/"+id)).filter(Boolean)),own={ms:e.left+before.ms,late:e.late||before.late};known.set(e,own);return own};
  const longest=list=>list.map(path).reduce((a,b)=>b.ms>a.ms||(b.ms===a.ms&&b.late)?b:a,{ms:0,late:false});
  return longest(items)}
const leftText=ms=>ms<6e4?"less than a minute left":ms<54e5?"about "+Math.round(ms/6e4)+" min left":"about "+Math.round(ms/36e5)+" h left";
// What a run does now, in plain words: what agents work on, or else what it waits for. A lead is named only when nothing else runs.
function doingText(items){const name=i=>i.name||i.id,live=items.filter(e=>e.live),busy=live.filter(e=>!e.item.lead&&!live.some(r=>r.item.reviews===e.item.id&&r.item.run===e.item.run));
  const say=({item:i})=>i.reviews?"review of "+name(items.map(e=>e.item).find(x=>x.run===i.run&&x.id===i.reviews)||{id:i.reviews}):i.kind==="review"?"review "+name(i):i.kind==="write"?(i.part==="review"?"reworking ":"building ")+name(i):i.kind==="command"?"running "+name(i):"working on "+name(i);
  const list=all=>all.slice(0,2).join(", ")+(all.length>2?" and "+(all.length-2)+" more":"");
  if(busy.length)return list([...new Set(busy.map(say))]);
  if(live.length)return"lead "+name(live[0].item)+" is working";
  const idle=[["needs","needs someone: "],["review","ready for review: "],["running","paused: "],["waiting","not started: "]].find(([k])=>items.some(e=>e.item.part===k));
  return idle?idle[1]+list(items.filter(e=>e.item.part===idle[0]).map(e=>name(e.item))):""}
// What a goal's block looks like: `met`, `work` (an agent works on it now), `check` (its agents are done, and
// it waits for proof) or `open`. `share` is how far its tasks are, full only when it is met: the hover text says
// it for every goal. `fill`, what the block draws, is the same while an agent works on it, and 0 otherwise.
const GOAL_LOOKS={met:"met",work:"in work",check:"agents done, waiting for proof",open:"not reached yet"};
function goalAt(goal,items){const serving=items.filter(({item:i})=>i.is&&i.run===goal.run&&i.serves?.includes(goal.n)),live=serving.some(e=>e.live);
  const look=goal.state==="met"?"met":live?"work":serving.length&&serving.every(e=>["done","review"].includes(e.item.is))?"check":"open";
  // The time of a failed attempt is no progress: only the stages it finished count, until the task runs again.
  const got=e=>e.item.is==="needs"?e.item.stages.reduce((n,s)=>n+(s.done?s.usual:0),0):e.usual*e.value;
  const usual=serving.reduce((n,e)=>n+e.usual,0),share=look==="met"?1:usual?.9*serving.reduce((n,e)=>n+got(e),0)/usual:0;
  return{goal,look,live,share,fill:look==="work"?share:0}}
const goalName=g=>"goal "+g.n+(g.of?" of "+g.of:"");
const namesOf=list=>list.length>3?list.length+" goals":list.some(e=>e.goal.of)||list.length<2?list.map(e=>goalName(e.goal)).join(", "):"goals "+list.slice(0,-1).map(e=>e.goal.n).join(", ")+" and "+list.at(-1).goal.n;
const shareText=share=>{const pct=share<1?Math.min(99,Math.round(share*100)):100;return(pct&&share<1?"about ":"")+pct+"% done"};
// The hover text of a goal's block: the goal, how far it is, and how far all goals of its bar are together.
const goalText=({goal:g,look,share},all)=>goalName(g)[0].toUpperCase()+goalName(g).slice(1)+": "+g.text+"\n"+(look==="met"?"Met, 100% done. Proof: "+g.evidence:GOAL_LOOKS[look][0].toUpperCase()+GOAL_LOOKS[look].slice(1)+", "+shareText(share)+"."+(g.note?" Taken back: "+g.note:""))
  +(all.length>1?"\nAll "+all.length+" goals together: "+shareText(all.reduce((n,e)=>n+e.share,0)/all.length)+".":"");
const MAIN_SAYS={working:"main session is working",waiting:"main session waits for your input",idle:"main session is idle",ended:"main session has ended"};
// Everything a run shows at `now`: its goals' blocks, how many are met, who must act (`next`), and the line of
// what goes on. That the agents are done never reads as the goal reached: `next` names what is still open.
function progressAt(w,now){const items=(w.items||[]).map(item=>({item,...itemAt(item,now)})),total=workTotal(w);
  const goals=(w.goals||[]).filter(g=>g.state!=="dropped").map(g=>goalAt(g,items)),dropped=(w.goals||[]).filter(g=>g.state==="dropped");
  const met=goals.filter(e=>e.look==="met").length,left=goals.filter(e=>e.look!=="met"),check=left.filter(e=>e.look==="check"),working=left.filter(e=>e.live);
  const said=w.unrecorded?"goals not recorded":!w.goals?"":(goals.length?met+" of "+goals.length+" goal"+(goals.length===1?"":"s")+" met":"no goal left")+(dropped.length?" · "+dropped.length+" dropped":"");
  const drops=dropped.map(g=>goalName(g)+" dropped: "+g.text+" ("+g.note+")");
  const busy=items.some(e=>e.live&&!e.item.lead),unchecked=check.length?namesOf(check)+" done, waiting for proof":"",rest=left.filter(e=>e.look!=="check");
  const missing=busy?[]:[unchecked,rest.length?namesOf(rest)+" not reached yet":""].filter(Boolean),stopped=w.waits==="you"&&left.length&&["ended","waiting"].includes(w.main);
  const who=w.waits==="you"?"you have to act"+(stopped?", the "+MAIN_SAYS[w.main]:""):!busy&&w.waits?w.waits+" has to act":"";
  const time=busy?timeLeft(items.filter(e=>e.item.part&&e.item.part!=="done")):null,doing=working.length?"working on: "+namesOf(working):doingText(items);
  const line=[doing,busy?unchecked:"",total?"agents "+w.done+" of "+total+" done":"",time?.late?"agents: taking longer than usual":time?.ms?"agents: "+leftText(time.ms):"",stopped?"":MAIN_SAYS[w.main]].filter(Boolean).join(" · ");
  return{goals,said,drops,next:[missing.join("; "),who].filter(Boolean).join(": "),line,label:[said,...goals.map(e=>goalName(e.goal)+": "+GOAL_LOOKS[e.look]),...drops].join(". ")}}
// The runs of a section, newest first, whose goals it shows: the newest one, and an earlier one only while an agent
// works in it or it waits for the user. The others fold with the section's older rows.
const currentRuns=worked=>worked.filter((r,n)=>!n||r.work.waits==="you"||r.work.items.some(i=>i.is==="running"));
// A section's goal bars. With more than one, each says whose goals it shows, the first too: two runs with as many
// goals otherwise look like one list shown twice. The repository is named where the runs differ in it.
function runWorkNodes(runs,heading){const many=runs.length>1,repos=new Set(runs.map(r=>r.repo)).size>1;
  return runs.map(r=>$("div",{class:"run-work"},many||sectionTitle(r)!==heading?$("span",{class:"rtitle","data-run":r.id,"data-full":sectionTitle(r)},repos&&r.repo?$("b",{},r.repo):null,(repos&&r.repo?" · ":"")+shortTitle(sectionTitle(r))):null,progressNode(r.work,r.id)))}
function progressNode(w,run=""){const p=progressAt(w,Date.now());
  return $("div",{class:"progress","data-run":run},
    p.said?$("div",{class:"pgoals"},p.goals.length?$("div",{class:"pbar",role:"group","aria-label":p.label},...p.goals.map(e=>$("span",{class:"pgoal g-"+e.look,style:"--p:"+(e.fill*100).toFixed(1)+"%",tabindex:"0",role:"img","aria-label":goalText(e,p.goals),"data-full":goalText(e,p.goals),"data-run":run,"data-goal":e.goal.run+"/"+e.goal.n}))):null,
      $("span",{class:"pdone",title:p.drops.join("\n")},p.said)):null,
    $("div",{class:"pline"},$("b",{class:"pnext"},p.next),$("span",{class:"pdoing"},p.line)))}
// The small bar under a running row's elapsed time.
const paceOf=(item,now)=>{const pct=Math.min(99,itemAt(item,now).value*100);return{style:"--p:"+pct.toFixed(1)+"%",title:"about "+Math.round(pct)+"%"}};
// Keeps the runs' blocks and words and the rows' bars current between redraws.
function moveProgress(now){const runs=state.flatMap(sec=>(sec.runs||[]).filter(r=>r.work)),put=(el,text)=>{if(el.textContent!==text)el.textContent=text};
  const works=new Map(runs.map(r=>[r.id,r.work])),items=new Map(runs.flatMap(r=>(r.work.items||[]).map(i=>[i.run+"/"+i.id,i])));
  for(const el of document.querySelectorAll(".progress[data-run]")){const w=works.get(el.dataset.run);if(!w)continue;
    const p=progressAt(w,now),blocks=el.querySelectorAll(".pgoal");put(el.querySelector(".pnext"),p.next);put(el.querySelector(".pdoing"),p.line);p.goals.forEach((e,i)=>{const b=blocks[i];if(!b)return;b.style.setProperty("--p",(e.fill*100).toFixed(1)+"%");
      const text=goalText(e,p.goals),tip=document.getElementById("title-tip");if(b.dataset.full!==text){b.dataset.full=text;b.setAttribute("aria-label",text)}
      if(!tip.hidden&&tipFor===tipKey(b)&&tip.textContent!==text)showTip()})}
  for(const el of document.querySelectorAll("td.el[data-item]")){const i=items.get(el.dataset.item);if(!i)continue;const pace=paceOf(i,now);el.setAttribute("style",pace.style);el.title=pace.title}}
function digestNode(){
  const digests=state.flatMap(r=>(r.digest||[]).map(d=>({...d,sectionId:r.id}))).sort((a,b)=>b.latestMs-a.latestMs);
  if(!digests.length)return null;
  return $("section",{class:"digest","aria-label":"Routine completions"},
    ...digests.map(d=>{
      const isOpen=digestOpen.has(d.runId);
      const label=d.runGoal||d.runId.replace(/^\d{8}-\d{6}-/,"");
      const reported=d.tasks.filter(t=>t.reported).length,finished=d.count-reported;
      const counts=[finished&&finished+" finished",reported&&reported+" reported, still running"].filter(Boolean).join(", ");
      return $("div",{class:"digest-run","data-run":d.runId},
        $("button",{type:"button",class:"digest-toggle","data-run":d.runId,"aria-expanded":String(isOpen),onclick:()=>{if(!digestOpen.delete(d.runId))digestOpen.add(d.runId);redrawDigest()}},
          (isOpen?"▼ ":"▶ ")+counts+" since you looked",$("span",{class:"muted"}," · "+label)),
        ...(isOpen?[$("div",{class:"digest-list"},...d.tasks.map(t=>$("button",{type:"button",class:"linkish digest-link","data-key":d.sectionId+"/"+t.key,onclick:()=>reveal(d.sectionId+"/"+t.key)},
          (t.name||t.id)+" · "+t.agent+(t.outcome?" · "+t.outcome:"")+(t.reported?" · still running":""))))]:[]));
    }));
}
function redrawDigest(){
  const root=document.getElementById("board")||document.getElementById("runs");if(!root)return;
  const keep=[...(root.children||root.childNodes)].filter(c=>!c.matches?.("section.digest"));
  const dig=digestNode();
  root.replaceChildren(...(dig?[dig]:[]),...keep);syncPulses(root);
}
async function answerInbox(card,{answer="",done=false}){
  if(!sendKey()){renderInbox(true);return}
  if(inboxSending.has(card.id))return;
  inboxSending.add(card.id);inboxError.delete(card.id);renderInbox(true);
  try{
    const r=await fetch("api/inbox/answer",{method:"POST",headers:{"content-type":"application/json","x-orch-token":sendKey()||""},body:JSON.stringify({run:card.runId,id:card.id,answer,done})});
    const v=await r.json().catch(()=>({}));
    if(r.ok){inboxDrafts.delete(card.id);inboxError.delete(card.id)}
    else if(v.key==="rejected"){try{localStorage.removeItem("orchSendKey")}catch{}inboxError.delete(card.id)}
    else inboxError.set(card.id,v.error||"HTTP "+r.status)
  }catch{inboxError.set(card.id,"The dashboard is not reachable")}
  finally{inboxSending.delete(card.id);lastInbox="";lastState="";refresh().then(detail)}
}
// The agent's structured report (its orch-result block) and the files it changed outside its plan.
// Each check shows the evidence `orch.mjs result` saved for it: the last matching run in the
// agent's log, as in "pass · ran, exit 0". A check reported as passing without a successful run is
// marked as a warning, as `result` warns. The dashboard only reads saved evidence.
const evidenceWords=e=>e.notCommand?'not a command':!e.ran?"NOT FOUND in the log":e.exitCode===0?"ran, exit 0":"exit "+(e.exitCode??"unknown");
const checkWarning=c=>{const e=c?.evidence;if(c?.result!=="pass"||!e||e.exitCode===0)return null;
  return e.notCommand?"reported pass, but is not a command":!e.ran?"reported pass, but no matching run is in the log":e.exitCode==null?"reported pass, but the log has no exit code for its last run":"reported pass, but its last run exited "+e.exitCode};
function reportView(t){const r=t.report,out=t.scopeViolations||[];if(!r&&!out.length)return[];
  const text=v=>typeof v==="string"?v:JSON.stringify(v),list=(items,f=text)=>$("ul",{},...items.map(x=>$("li",{},f(x))));
  const mark=(s,ok,bad)=>$("span",{class:"state "+(s===ok?"s-completed":s===bad?"s-bad":s==null||s==="not-run"?"s-idle":"s-running")},s||"unknown");
  const check=c=>{const e=c&&typeof c==="object"?c.evidence:null,warn=checkWarning(c);
    return $("span",{class:warn?"check mismatch":"check",title:warn||""},mark(c?.result,"pass","fail"),
      e&&["pass","fail"].includes(c?.result)?$("span",{class:warn?"evw":"muted"}," · "+evidenceWords(e)+(warn?" ⚠":"")):null," "+(c?.cmd||"(no command)")+(c?.note?" — "+c.note:""))};
  const unproven=r?.checks?.length&&!t.native&&!t.main&&!t.external&&!["running","prepared"].includes(t.state)&&r.checks.some(c=>c&&typeof c==="object"&&!c.evidence);
  const rows=r?.invalid?[["report","invalid orch-result block: "+r.error]]:r?[["outcome",mark(r.outcome,"done","blocked")],
    ["checks",r.checks?.length?[list(r.checks,check),unproven?$("p",{class:"muted note"},"evidence is worked out by `orch.mjs result`"):null]:null],
    ["decisions",r.decisions?.length?list(r.decisions,d=>typeof d==="string"?d:(d?.question||"(no question)")+(d?.recommendation?" → "+d.recommendation:"")):null],
    ["unresolved",r.unresolved?.length?list(r.unresolved):null]]:[];
  rows.push(["outside its files",out.length?list(out):null]);
  return[$("h3",{},r?"Structured report":"Scope"),$("dl",{class:"report"},...rows.filter(([,v])=>v!=null).flatMap(([k,v])=>[$("dt",{},k),$("dd",{},v)]))]}
// Where the details panel scrolls when it is rebuilt: a session just chosen opens at its newest
// events (the bottom), and a reader at the bottom (within 40 px) stays pinned there as events
// arrive; a reader who scrolled up keeps their place, and the jump buttons take them back down.
const atBottom=({scrollTop,scrollHeight,clientHeight})=>scrollTop+clientHeight>=scrollHeight-40;
const logScroll=(same,panel)=>!same||atBottom(panel)?"bottom":panel.scrollTop;
// Boxes inside the panel scroll on their own (the Brief, the final report). A rebuild keeps where
// the reader left each one. The prompt list starts at the newest message and follows new arrivals
// while the reader is at the bottom.
function innerScroll(d,same){return same?new Map([...d.querySelectorAll("[data-sk]")].map(e=>[
  e.dataset.sk,e.dataset.sk==="prompts"&&e.scrollTop+e.clientHeight>=e.scrollHeight-1?"bottom":e.scrollTop])):new Map()}
function restoreInner(d,saved){for(const e of d.querySelectorAll("[data-sk]")){
  const y=saved.get(e.dataset.sk)??(e.dataset.sk==="prompts"?"bottom":null);
  if(y!=null)e.scrollTop=y==="bottom"?e.scrollHeight:y}}
// The latest log fetched for each recently shown row, so a row paints at once when chosen. A
// row's log starts loading when the pointer reaches it, so it is usually ready by the click, and
// a row never has two loads at once.
const logs=new Map(),loading=new Map();
// The earlier attempt whose log and brief a row's panel shows, after a click on it in the
// Attempts list; a row not in it follows its current attempt. Each log is kept, and fetched, by its
// row and the number of the attempt it belongs to, so one attempt's log never shows as another's.
const attemptShown=new Map();
const shownAttempt=(key,t)=>{const n=attemptShown.get(key);return n&&n<=(t.attempt||0)?n:t.attempt||0};
const logAttempt=(key,t)=>t&&!t.native&&!t.main?shownAttempt(key,t):0;
const logKey=(key,t)=>{const n=logAttempt(key,t);return n?key+"@"+n:key};
const logSource=(t,n)=>t.agentLog&&n===(t.attempt||0)?"api/transcript?file="+encodeURIComponent(t.agentLog):t.native||t.main?(t.outDir?"api/transcript?file="+encodeURIComponent(t.outDir):null):"api/events?run="+encodeURIComponent(t.run)+"&task="+encodeURIComponent(t.id)+(n?"&attempt="+n:"");
// A fingerprint for the panel's change check. A capped log or prompt list keeps its length as
// new entries push old ones out, so hash every entry once per fetch.
const prints=new WeakMap();
function textHash(s,h=2166136261){for(let i=0;i<s.length;i++){h^=s.charCodeAt(i);h=Math.imul(h,16777619)>>>0}return h}
function logPrint(ev){if(!ev)return"loading";let p=prints.get(ev);if(p!=null)return p;let h=2166136261;
  for(const e of ev)h=textHash((e.kind??e.time)+"\u0000"+e.text+"\u0001",h);
  p=ev.length+":"+h.toString(36);prints.set(ev,p);return p}
function loadLog(key,t){const n=logAttempt(key,t),lk=n?key+"@"+n:key,src=logSource(t,n);if(!src)return Promise.resolve([]);if(loading.has(lk))return loading.get(lk);
  if(t.external||src.startsWith("api/transcript")&&t.agentLog)return loadTranscript(lk,t,src);
  const load=fetch(src).then(r=>{if(t.main&&r.ok===false)throw new Error("HTTP "+r.status);return r.json()})
    .then(v=>({ev:v.events||[],prompts:t.main&&Array.isArray(v.prompts)?v.prompts:null}))
    .catch(()=>logs.get(lk)||{ev:[]}).then(log=>{loading.delete(lk);logs.delete(lk);
      logs.set(lk,{...log,at:Date.now()});if(logs.size>30)logs.delete(logs.keys().next().value);return log.ev});
  loading.set(lk,load);return load}
// An outside agent's events come from its own transcript (api/transcript, the same 400 events as a native
// agent's log), whether a skill's script or a task's own shell started it. Kept from successful reads
// only: a read that fails keeps what an earlier one gave, is marked in `logFailed`, and is tried again
// at the next refresh. A finished agent's transcript no longer changes, so a good read is fetched again
// only when the board says it was active since.
const logFailed=new Set();
function loadTranscript(lk,t,src){
  const hit=logs.get(lk);if(hit&&t.state!=="running"&&hit.active===t.lastActiveMs)return Promise.resolve(hit.ev);
  const load=fetch(src).then(r=>{if(r.ok===false)throw new Error("HTTP "+r.status);return r.json()}).then(v=>{if(!Array.isArray(v?.events))throw new Error("no events");return v.events})
    .then(ev=>{logFailed.delete(lk);logs.delete(lk);logs.set(lk,{ev,at:Date.now(),active:t.lastActiveMs});if(logs.size>30)logs.delete(logs.keys().next().value);return ev},
      ()=>{logFailed.add(lk);return logs.get(lk)?.ev||[]})
    .finally(()=>loading.delete(lk));
  loading.set(lk,load);return load}
function preload(key){const t=taskAt(key),lk=logKey(key,t);if(t&&!loading.has(lk)&&!(Date.now()-(logs.get(lk)?.at||0)<3000))loadLog(key,t)}
async function detail(){
  if(!sel)return;const key=sel,[runId,taskId]=key.split("/");const run=state.find(r=>r.id===runId);const t=run?.tasks.find(x=>x.key===taskId);if(!t)return;
  const ext=t.native||t.main;
  // A newly chosen row paints at once, with the log it last had, before its fresh log arrives.
  const lk=logKey(key,t);
  if(document.getElementById("detail").dataset.sel!==key)paint(key,t,ext,logSource(t)?logs.get(lk)?.ev??null:[]);
  const ev=await loadLog(key,t);
  // A slower load for a row chosen earlier, or for another attempt of this row, must not repaint
  // the panel over the current one.
  const now=state.find(r=>r.id===runId)?.tasks.find(x=>x.key===taskId)||t;
  if(sel!==key||logKey(key,now)!==lk)return;
  paint(key,now,ext,ev);
}
// The panel's controls that keep focus across a repaint, found again as focusedOn finds the board's:
// an attempt line by its number, an agent the task started by its row, the Brief, "show attempt N", and
// the close button.
const PANEL_FOCUS=[[".att",["n"]],[".agentlink",["key"]],[".bsum",[]],[".linkish",[]],[".close",[]]];
// The final message as the panel shows it: without the orch-result block that the structured report
// above already shows. An invalid block stays, so the reader can see what is wrong with it.
const REPORT_BLOCK=/^[\t ]*```orch-result[\t ]*\r?\n[\s\S]*?^[\t ]*```[\t ]*(?=\r?$)/gm;
function shownMessage(t){const m=String(t.finalMessage||"");if(!t.report||t.report.invalid)return m;
  const blocks=[...m.matchAll(REPORT_BLOCK)],last=blocks.at(-1);return last?(m.slice(0,last.index)+m.slice(last.index+last[0].length)).trimEnd():m}
// An agent's message in the event log, with its orch-result block shortened: the structured report
// above shows it.
const saysText=x=>{const m=String(x??"");return m.replace(REPORT_BLOCK,"[orch-result block: see the report above]")};
// A tool event with no output text gets no OUTPUT row.
const eventRows=ev=>(ev||[]).filter(e=>e.kind!=="output"||String(e.text??"").trim());
const eventView=e=>$("div",{class:"ev "+e.kind+(e.remote?" remote":"")},$("span",{class:"k"},e.remote?e.remote+" · "+e.kind:e.kind),e.kind==="reply"?rich(e.text):$("pre",{},e.kind==="says"?saysText(e.text):e.text));
// The agents that a task's own shell started, as one line in its details: each links to its row, which
// the board lists under the task. After a resume, an agent says which attempt it started in.
const agentList=(key,t)=>(state.find(r=>r.id===key.split("/")[0])?.tasks||[]).filter(x=>x.taskAgent&&x.parentKey===t.key);
function agentsView(key,t){const list=agentList(key,t);if(!list.length)return[];
  return[$("p",{class:"ctx"},$("span",{class:"k"},"Agents it started"),
    ...list.flatMap((x,i)=>[i?", ":"",$("button",{type:"button",class:"agentlink","data-key":key.split("/")[0]+"/"+x.key,onclick:()=>reveal(key.split("/")[0]+"/"+x.key)},
      x.kind+" · "+(x.model||"model unknown")+" · "+x.state+(startedIn(x,t)?" · attempt "+startedIn(x,t):""))]))]}
// `ev` is null while the row's first log is still loading; it must be the log of the attempt the
// panel shows (logKey). `keep` holds the scroll position as it is, after a click inside the panel.
function paint(key,t,ext,ev,keep){
  // A task that orch.mjs started has receipts; its working directory and branch go in its Context line.
  const own=!ext&&!t.external&&(t.attempts||[]).length>0,n=own?shownAttempt(key,t):0,past=own&&n!==t.attempt;
  const lk=logKey(key,t),src=logSource(t,n),failed=t.external&&logFailed.has(lk),good=logs.get(lk)?.ev,prompts=logs.get(lk)?.prompts;
  const up=t.taskAgent?state.find(r=>r.id===key.split("/")[0])?.tasks.find(x=>x.key===t.parentKey):null; // the task that started this agent
  const sig=key+"@"+n+JSON.stringify(t)+logPrint(ev)+(t.main?logPrint(prompts):"")+(failed?"!":"")+"|"+agentList(key,t).map(x=>x.key+x.state+x.model+x.taskAttempt).join()+(up?up.attempt:"")+(own?briefSig(key,t,n):"")+"|"+pendingSig(key);if(sig===lastDetail)return;
  const d=document.getElementById("detail");if(holding(d)){behind=true;return}lastDetail=sig;
  const to=keep&&d.dataset.sel===key?d.scrollTop:logScroll(d.dataset.sel===key,d),inner=innerScroll(d,d.dataset.sel===key);
  const rows=eventRows(ev),message=t.finalMessage?shownMessage(t):"";
  const a=document.activeElement,focus=a&&d.dataset.sel===key&&d.contains(a)?focusedOn(d,PANEL_FOCUS):null;
  const remoteRun=r=>[(r.agent||"agent")+" (runs on "+r.where+")",r.model?(r.model+(r.effort?" "+r.effort:"")):"model not known yet",r.state||null,r.run?(r.task?r.run+"/"+r.task:r.run):null].filter(Boolean).join(" · ");
  const runsLines=[...(t.remote?[remoteRun(t.remote)]:[]),...(t.runs||[]).map(a=>a.kind+" · "+(a.modelLabel||"model not known yet")+" · "+a.state+(a.session?" · "+a.session.slice(0,8):""))];
  const modelText=t.remote?(t.model?t.model+(t.effort?" "+t.effort:"")+" ("+(t.remote.tier?t.remote.tier+" tier, ":"")+t.remote.where+")":t.modelLabel):t.model?t.model+(t.coordinator?" (coordinator)":t.tier?" ("+t.tier+" tier"+(t.persistent?", persistent":"")+")":t.persistent?" (persistent)":""):t.command?"none":null;
  d.replaceChildren($("div",{class:"dhead"},$("h2",{},(t.name||t.id)+" · "+(t.coordinator?"coordinator":t.agent)+" · ",$("span",{class:"state "+cls(t.phase==="parked"?"parked":t.state)},t.phase==="parked"?"parked":t.state)),
      $("button",{class:"close","aria-label":"Close the details",onclick:closeDetail},"×")),
    $("dl",{},...[["id",t.name?t.id:null],["earlier names",[...new Set((t.names||[]).map(n=>n&&n.name).filter(n=>n&&n!==t.name))].join(", ")],["state",(t.phase==="parked"?"parked":t.state)+(t.exitCode!=null?" (exit "+t.exitCode+")":"")],["phase",t.phase!==t.state&&t.phase!=="parked"?t.phase:null],["parked",t.parked?t.parked.waitsFor+" · watcher "+t.parked.watcher+(t.parked.lastCheckAt?" · checked "+timeText(t.parked.lastCheckAt):""):null],["health",t.health!=="ok"?t.health:null],["session",t.session],["model",modelText],["command",t.command?"$ "+t.command:null],["runs",runsLines.length?runsLines.join("\n"):null],["why this agent",t.why],["scores",t.scores?t.scores.scope+"/"+t.scores.knowledge+"/"+t.scores.ambiguity+" (scope "+t.scores.scope+", knowledge "+t.scores.knowledge+", ambiguity "+t.scores.ambiguity+")":null],["attempt",t.attempt],["started in",startedIn(t,up)?"attempt "+startedIn(t,up)+" of its task":null],["mode",t.mode],
      ["working dir",own?null:t.cd],["branch",own?null:t.branch],["tokens",fmt(t.tokensIn)+" in ("+fmt(t.tokensCached)+" cached) / "+fmt(t.tokensOut)+" out"],
      ["touched files",t.touchedFiles?t.touchedFiles.join("  "):null],["final report file",t.reported?.path],[ext?"transcript":"artifacts",t.outDir]].filter(([,v])=>v!=null&&v!=="").flatMap(([k,v])=>[$("dt",{},k),$("dd",{},v)])),
    ...agentsView(key,t),
    ...(own?[...contextView(t,n),...briefView(key,t,n),...attemptsView(key,t,n)]:[]),
    ...reportView(t),
    ...reviewView(t),
    ...(message?[$("h3",{},ext?"Latest message":t.reported?"Reported (its relay still runs)":"Final report"),$("div",{class:"final","data-sk":"final"},$("pre",{},message))]:[]),
    ...(t.main?[$("p",{class:"muted"},"The session that launched this run. Its counts cover the whole session and are not in the run's totals.")]:[]),
    ...messagesView(key,t,prompts),
    $("h3",{},t.external&&!src?"Events: its transcript was not found":failed&&!good?"Events: could not be read, trying again"
        :(past?"Events of attempt "+n:"Events")+(ev?" ("+rows.length+", newest last)"+(ext?", from its transcript":"")+(failed?"; the latest read failed, trying again":""):" (loading…)"),
      past?$("button",{type:"button",class:"linkish",onclick:()=>showAttempt(key,t.attempt)},"show attempt "+t.attempt):null),
    ...rows.map(eventView));
  d.dataset.sel=key;d.scrollTop=to==="bottom"?d.scrollHeight:to;restoreInner(d,inner);
  if(focus)refocus(d,focus);
}
// The receipts of a task that orch.mjs started: what it was given (a Context line, and its brief,
// loaded when opened), what each attempt did, and what was accepted or rejected on what evidence.
// Main sessions, native sub-agents and outside agents have no receipts, so they get none of these
// sections, and a task gets only the sections it has something for.
const bytesText=n=>n<1024?n+" B":n<1048576?(n/1024).toFixed(n<10240?1:0)+" KB":(n/1048576).toFixed(1)+" MB";
const timeText=iso=>{const d=new Date(iso);if(isNaN(d))return"";const hm=d.toLocaleTimeString([],{hour:"2-digit",minute:"2-digit"});
  return d.toDateString()===new Date().toDateString()?hm:d.toLocaleDateString([],{month:"short",day:"numeric"})+" "+hm};
const shortSha=c=>String(c||"").slice(0,7);
// Paint the chosen row's panel again at once, from what is already loaded, after a click in it.
function repaint(key){const t=taskAt(key);if(!t||sel!==key)return;lastDetail="";paint(key,t,t.native||t.main,logSource(t)?logs.get(logKey(key,t))?.ev??null:[],true)}
// Show attempt n's log and brief in the row's panel; choosing the current attempt follows it again.
// An open Brief moves to that attempt, and loads it. "show attempt N" leaves the focus on its line.
function showAttempt(key,n){const t=taskAt(key);if(!t)return;const fromLink=document.activeElement?.matches?.(".linkish");
  if(n===t.attempt)attemptShown.delete(key);else attemptShown.set(key,n);
  if(briefOpen.has(key)){briefOpen.set(key,n);loadBrief(key,t,n,true)}
  repaint(key);if(fromLink)refocus(document.getElementById("detail"),".att.on");detail()}
// Briefs fetched for the panel, by run, task and attempt: {text, bytes}, {error}, or {} while it
// loads. For each row whose Brief is open, `briefOpen` holds the attempt it shows.
const briefs=new Map(),briefOpen=new Map();
const briefKey=(t,n)=>t.run+"/"+t.id+"/"+n;
const briefSig=(key,t,n)=>{const b=briefs.get(briefKey(t,n));return"|"+(briefOpen.get(key)===n)+"|"+(!b?"":b.text!=null?b.text.length:b.error||"loading")};
// Fetch attempt n's brief once. A failed fetch stays failed, and is shown, until the reader opens
// the Brief again or chooses another attempt (`retry`); nothing else fetches it again.
function loadBrief(key,t,n,retry){const k=briefKey(t,n),b=briefs.get(k);if(b&&!(retry&&b.error))return;
  briefs.delete(k);briefs.set(k,{});if(briefs.size>20)briefs.delete(briefs.keys().next().value);
  fetch("api/brief?run="+encodeURIComponent(t.run)+"&task="+encodeURIComponent(t.id)+"&attempt="+n)
    .then(async r=>{const v=await r.json().catch(()=>({}));briefs.set(k,r.ok&&typeof v.text==="string"?{text:v.text,bytes:v.bytes}:{error:v.error||"HTTP "+r.status})},
      ()=>{briefs.set(k,{error:"the dashboard is not reachable"})})
    .then(()=>repaint(key))}
// The reader opened or closed the Brief. The browser fires `toggle` for a <details> rebuilt open too;
// that one matches the state already kept, so only the reader's own change acts.
function toggleBrief(key,t,n,open){if(open===(briefOpen.get(key)===n))return;
  if(!open){briefOpen.delete(key);return}
  briefOpen.set(key,n);loadBrief(key,t,n,true);repaint(key)}
function briefView(key,t,n){const b=briefs.get(briefKey(t,n)),open=briefOpen.get(key)===n;
  const body=!open?null:b?.text!=null?$("div",{class:"final","data-sk":"brief:"+n},$("pre",{},b.text)):$("p",{class:"muted"},b?.error?"Not loaded: "+b.error+".":b?"Loading…":"Not loaded; close and open the Brief to load it.");
  return[$("details",{class:"brief",...(open?{open:""}:{}),ontoggle:e=>toggleBrief(key,t,n,e.currentTarget.open)},
    $("summary",{class:"bsum"},"Brief",t.attempt>1?$("span",{class:"muted"}," · attempt "+n):null),body)]}
// One line: the brief's size, whether the attempt resumed an earlier session (and which), how many
// messages the agent received, and where it works.
function contextView(t,n){const a=(t.attempts||[]).find(x=>x.n===n);
  const resumed=!a?null:!a.resumed?(a.n>1?"new session":null):"resumed "+(a.resumedAttempt?"attempt "+a.resumedAttempt+"'s session":"session")+(typeof a.resumed==="string"?" "+a.resumed.slice(0,8):"");
  const read=t.inbox?.read||0;
  const bits=[a?.briefBytes!=null?"brief "+bytesText(a.briefBytes):null,resumed,t.inbox?read+" message"+(read===1?"":"s")+" received":null,t.cd?t.cd+(t.branch?" @ "+t.branch:""):null].filter(Boolean);
  return bits.length?[$("p",{class:"ctx"},$("span",{class:"k"},"Context"),bits.join(" · "))]:[]}
// How an attempt ended, in words: completed, needs decision, parked, stopped, or failed with its error.
const attemptEnd=a=>a.state==="completed"?"completed":a.state==="needs-decision"?"needs decision":a.state==="running"||a.state==="stopped"||a.state==="parked"?a.state:(a.state||"unknown")+(a.error?": "+a.error:"");
// The attempts, newest first, one line each; choosing one shows its events (and brief) below.
function attemptsView(key,t,n){const list=t.attempts||[];if(!list.length)return[];
  return[$("h3",{},"Attempts"),$("div",{class:"attempts"},...list.map(a=>{const on=a.n===n,end=attemptEnd(a);
    const time=a.state==="running"&&a.n===t.attempt?t.elapsed:a.durationMs!=null?dur(a.durationMs):null;
    const tip=[a.session?"session "+a.session:null,a.startedAt?"started "+timeText(a.startedAt):null,end].filter(Boolean).join("\n");
    return $("button",{type:"button",class:"att"+(on?" on":""),"data-n":String(a.n),"aria-pressed":String(on),title:tip,onclick:()=>showAttempt(key,a.n)},
      $("b",{},"#"+a.n),$("span",{class:"muted"},a.reason||"-"),$("span",{},[t.coordinator?"coordinator":a.agent,a.model].filter(Boolean).join(" · ")||"-"),
      time?$("span",{class:"num"},time):null,$("span",{class:"num"},fmt(a.tokensIn)+" in / "+fmt(a.tokensOut)+" out"),
      $("span",{class:"end state "+cls(a.state)},end),a.outcome?$("span",{class:"muted"},"reported "+a.outcome):null)}))]}
// The coordinator's own receipts: the gates it reran (orch.mjs verify), its review rounds (verdict),
// and the acceptance or rejection, each with its commit, reviewer, time and note.
function reviewView(t){const vs=t.verifications||[],rs=t.reviewRounds||[],acc=t.acceptance||null;if(!vs.length&&!rs.length&&!acc)return[];
  const several=t.attempt>1,rows=[],note=s=>s?" — "+s:"";
  const verdict=(word,good)=>$("span",{class:"state "+(good===true?"s-completed":good===false?"s-bad":"s-running")},word);
  if(vs.length)rows.push(["verified",$("ul",{},...vs.map(v=>$("li",{},v.id?$("span",{class:"muted"},v.id+" "):null,verdict(v.passed?"pass":"fail",!!v.passed)," "+(v.cmd||"(no command)"),
    $("span",{class:"muted"}," · "+[v.timedOut?"timed out":v.exitCode!=null?"exit "+v.exitCode:v.signal||"exit unknown",v.commit?shortSha(v.commit)+(v.dirty?" dirty":""):null,
      several&&v.attempt?"attempt "+v.attempt:null,v.by?"by "+v.by:null,v.startedAt?timeText(v.startedAt):null].filter(Boolean).join(" · ")))))]);
  if(rs.length)rows.push(["review rounds",$("ul",{},...rs.map(r=>$("li",{},"round "+r.round+" · attempt "+r.attempt+" · ",verdict(r.verdict||"unknown",r.verdict==="clean"?true:r.verdict==="reject"?false:null),
    $("span",{class:"muted"}," · by "+(r.reviewer||"coordinator")+(r.at?" · "+timeText(r.at):"")+(r.verifications?.length?" · on "+r.verifications.join(", "):"")),note(r.note))))]);
  if(acc){const old=acc.attempt!=null&&acc.attempt!==t.attempt,yes=acc.verdict==="accepted";
    rows.push(["acceptance",[verdict(yes?"accepted":"rejected",yes)," attempt "+(acc.attempt??"?")+(yes&&acc.commit?" at "+shortSha(acc.commit):"")+(yes&&acc.by?" by "+acc.by:""),
      $("span",{class:"muted"},acc.at?" · "+timeText(acc.at):""),note(acc.note),old?$("span",{class:"muted"}," (an earlier attempt: it does not cover attempt "+t.attempt+")"):null]])}
  return[$("h3",{},"Verification and review"),$("dl",{class:"report"},...rows.flatMap(([k,v])=>[$("dt",{},k),$("dd",{},v)]))]}
// A message sent from this page is in its task's thread at once, before the server has answered. It is
// "sending" until the reply gives its id, "queued" after that, and leaves this list once the board
// lists a message with that id: the board's copy shows from then on, "queued" until the agent has read
// it and "read" after. A send that fails stays, "not sent" with its error, until it is sent again or
// dismissed. Kept by task key, oldest first: {lid, text, images, at, known (the ids the board listed
// when it was sent), status, id, claim, error, stamp (the server's time), since (when it was queued
// here), unsure (the failure may still have stored it)}.
const pending=new Map(),INBOX_WINDOW=20;let pendingSeq=0;
const serverMessages=t=>t?.inbox?.messages||[];
// Every unread message (the board does not cap it, unlike `messages`), and who sent a message: the board's
// name for it, or one made from `from` when the board gives none.
const unreadList=t=>t?.inbox?.unreadMessages||[];
const senderOf=m=>m.sender||(m.from==="user"?"you":"orchestrator");
const hhmm=when=>new Date(when).toLocaleTimeString([],{hour:"2-digit",minute:"2-digit"});
const imageCount=n=>n>1?n+" images":"1 image";
// Does the board's list show this entry? By its id once the reply gave one. Before that, by the message
// it matched while the send was in flight (a read can land between the server storing a message and its
// reply). A full list whose oldest message is newer than the entry has pushed it out of view: it is stored.
const landed=(e,list,unread=[])=>e.id?list.some(m=>m.id===e.id)||unread.some(m=>m.id===e.id)||(list.length>=INBOX_WINDOW&&Date.parse(list[0].time)>Date.parse(e.stamp)):!!e.claim&&(list.some(m=>m.id===e.claim)||unread.some(m=>m.id===e.claim));
const shownLocal=(key,t)=>{const list=serverMessages(t),unread=unreadList(t);return(pending.get(key)||[]).filter(e=>!landed(e,list,unread))};
const pendingSig=key=>(pending.get(key)||[]).map(e=>[e.lid,e.status,e.id,e.claim,e.error].join(":")).join();
// After each read of the board: let a send still in flight claim the message the board already lists for
// it (the same text and images, from the user, not listed when it was sent and not another entry's),
// drop each queued entry the board now lists, and forget the tasks that are gone.
function settle(){for(const[key,list]of pending){const t=taskAt(key);if(!t){pending.delete(key);continue}
  const sent=serverMessages(t),unread=unreadList(t),msgs=[...sent,...unread.filter(u=>!sent.some(m=>m.id===u.id))],taken=new Set(list.map(e=>e.id||e.claim).filter(Boolean));
  for(const e of list){if(e.id||!(e.status!=="failed"||e.unsure)||(e.claim&&msgs.some(m=>m.id===e.claim)))continue;
    const m=msgs.find(m=>m.from==="user"&&!taken.has(m.id)&&!e.known.has(m.id)&&(m.images||0)===e.images&&m.text===e.text.slice(0,2000));
    e.claim=m?m.id:null;if(m)taken.add(m.id)}
  const rest=list.filter(e=>!(e.id&&landed(e,sent,unread)));
  if(rest.length)pending.set(key,rest);else pending.delete(key)}}
function addPending(key,t,text,images){
  const list=(pending.get(key)||[]).filter(e=>!(e.status==="failed"&&e.text===text&&e.images===images)),
    e={lid:++pendingSeq,text,images,at:Date.now(),known:new Set(serverMessages(t).map(m=>m.id)),status:"sending",id:null,claim:null,error:null,stamp:null,since:null,unsure:false};
  list.push(e);pending.set(key,list.slice(-50));return e}
// The reply's id and time. From here the id decides: a message the board matched meanwhile under
// another id was a lookalike, not this one.
function queuedAs(e,v){e.status="queued";e.id=v.id??null;e.stamp=v.time||null;e.since=Date.now();const at=Date.parse(v.time);if(!isNaN(at))e.at=at}
// A refusal means the server stored nothing; a lost connection may have lost only the reply.
function failedAs(e,error,unsure){e.status="failed";e.error=error;e.unsure=!!unsure;if(!unsure)e.claim=null}
function dismiss(key,lid){const list=(pending.get(key)||[]).filter(e=>e.lid!==lid);if(list.length)pending.set(key,list);else pending.delete(key);touched(key)}
// Redraw what shows a task's own messages (its queue under the details, and its thread in the panel).
function touched(key){if(sel!==key)return;compose();repaint(key)}
// The task's thread: the board's messages, then those sent from this page that it does not list yet.
// A long message starts folded to its first line; the arrow before it opens and folds it, and the
// arrow in the heading does the same for every long message at once. A choice holds while the page
// is open (msgFold: message id -> true when open).
// A row with a fold arrow folds from a click anywhere on it, not only on the arrow. A click on a
// button or link inside it, or one that ends a text selection in it, is left alone.
const foldClick=fn=>e=>{const s=getSelection();if(e.target.closest("button,a,input,textarea,select")||(s&&!s.isCollapsed&&e.currentTarget.contains(s.anchorNode)))return;fn()};
const msgFold=new Map(),longText=x=>x.length>280||x.split("\n").length>4;
function messagesView(key,t,prompts){const sent=serverMessages(t),mine=shownLocal(key,t);if(t.main?!prompts?.length:!sent.length&&!mine.length)return[];
  const word={sending:"sending…",queued:"queued",failed:"failed"},pic=n=>n?"\n("+imageCount(n)+" attached)":"";
  const items=t.main?prompts.map(p=>({id:key+"|prompt|"+(p.time??"")+"|"+textHash(p.text).toString(36),text:p.text,p}))
    :[...sent.map(m=>({id:key+"|"+(m.id||m.time),text:m.text+pic(m.images),m})),...mine.map(e=>({id:key+"|l"+e.lid,text:e.text+pic(e.images),e}))];
  const open=i=>msgFold.has(i.id)?msgFold.get(i.id):!longText(i.text),long=items.filter(i=>longText(i.text)),anyOpen=long.some(open);
  const flip=(list,to)=>{for(const i of list)msgFold.set(i.id,to);repaint(key)};
  const arrow=i=>longText(i.text)?$("button",{type:"button",class:"mt "+(open(i)?"open":"shut"),"aria-label":open(i)?"fold this message":"show the whole message","aria-expanded":String(open(i)),onclick:()=>flip([i],!open(i))}):null;
  const heading=$("h3",long.length?{class:"fold",onclick:foldClick(()=>flip(long,!anyOpen))}:{},long.length?$("button",{type:"button",class:"mt "+(anyOpen?"open":"shut"),"aria-label":anyOpen?"fold every long message":"show every message whole","aria-expanded":String(anyOpen),onclick:()=>flip(long,!anyOpen)}):null,(t.main?"Your messages":"Messages")+" ("+items.length+")");
  if(t.main)return[heading,$("div",{class:"prompts","data-sk":"prompts"},...items.map(i=>
    $("div",{class:"msg you"+(open(i)?"":" shut")+(longText(i.text)?" fold":""),...(longText(i.text)?{onclick:foldClick(()=>flip([i],!open(i)))}:{})},
      $("span",{class:"k"},arrow(i),"you"+(i.p.time?" · "+timeText(i.p.time):"")),$("pre",{},i.text))))];
  return[heading,
    ...items.map(i=>i.m?$("div",{class:"msg"+(i.m.from==="user"?" you":"")+(open(i)?"":" shut")+(longText(i.text)?" fold":""),...(longText(i.text)?{onclick:foldClick(()=>flip([i],!open(i)))}:{})},
      $("span",{class:"k"},arrow(i),i.m.kind==="shared"?"note from "+i.m.from.split("/").at(-1)+" · "+hhmm(i.m.time):(i.m.from==="user"?"you":"orchestrator")+" · "+hhmm(i.m.time)+" · "+(i.m.read?"read":"queued")+(!open(i)&&i.m.replies?.length?" · "+i.m.replies.length+(i.m.replies.length===1?" reply":" replies"):"")),$("pre",{},i.text),
      ...(i.m.replies||[]).map(r=>$("div",{class:"r"},$("span",{class:"k"},"reply · "+hhmm(r.time)),rich(r.text))))
    :$("div",{class:"msg you "+i.e.status+(open(i)?"":" shut")+(longText(i.text)?" fold":""),"data-lid":String(i.e.lid),...(longText(i.text)?{onclick:foldClick(()=>flip([i],!open(i)))}:{})},$("span",{class:"k"},arrow(i),"you · "+hhmm(i.e.at)+" · "+word[i.e.status]),$("pre",{},i.text),
      i.e.status==="failed"?$("div",{style:"grid-column:2"},$("span",{class:"state s-bad"},"Not sent: "+i.e.error+" "),
        $("button",{type:"button",class:"linkish",onclick:()=>dismiss(key,i.e.lid)},"dismiss")):null))]}
// The free disk space under the state root, from /api/health: amber below twice the minimum, red below
// it (worktrees are then refused); the tooltip names the commands that free space.
async function diskSpace(){try{const d=(await (await fetch("api/health")).json()).disk,el=document.getElementById("disk");if(!d||!el)return;
  el.className="disk"+(d.critical?" critical":d.low?" low":"");el.textContent=d.summary+(d.critical?" · below minimum":d.low?" · low":"");}catch{}}
// One chip per agent that api/usage lists (claude, codex, gemini); Gemini has no reading, so it shows unknown.
// The message box for the chosen agent. It sits outside the details panel, which is rebuilt as
// events arrive, so typing survives redraws; each task keeps its own draft until it is sent.
// The send key arrives once, in the URL fragment that `orch.mjs dashboard --open` opens, and stays
// in this browser's storage for every tab of this dashboard.
// At load this runs before the message box is set up, so only a later fragment repaints the box.
const takeKey=()=>{const m=/(?:^|&)token=([0-9a-f]{48})(?:&|$)/.exec(location.hash.slice(1));if(!m)return false;
  try{localStorage.setItem("orchSendKey",m[1])}catch{}history.replaceState(null,"",location.pathname+location.search);return true};
takeKey();addEventListener("hashchange",()=>{if(takeKey()){compose();renderInbox(true);rekey()}});
// A key that another tab of this dashboard took reaches this one through storage.
addEventListener("storage",e=>{if(e.key==="orchSendKey"){compose();renderInbox(true);rekey()}});
const sendKey=()=>{try{return localStorage.getItem("orchSendKey")}catch{return null}};
const NO_KEY="This browser has no key for sending messages yet. Run `orch.mjs dashboard --open --new-tab` once; every tab of this dashboard can send after that.";
const drafts=new Map();let composeKey=null,sending=false,files=[];
const MAX_IMAGES=4,MAX_IMAGE_BYTES=5*1024*1024,IMAGE_TYPES=["image/png","image/jpeg","image/gif","image/webp"];
// Images waiting to go with the next message, shown as thumbnails that can be removed.
function showFiles(){const box=document.getElementById("compose-files");for(const img of box.querySelectorAll("img"))URL.revokeObjectURL(img.src);
  box.replaceChildren(...files.map((file,i)=>$("div",{class:"f",title:file.name||"pasted image"},$("img",{src:URL.createObjectURL(file),alt:file.name||"pasted image"}),
    $("button",{type:"button","aria-label":"Remove this image",onclick:()=>{files=files.filter((_,j)=>j!==i);showFiles()}},"×"))));
  box.hidden=!files.length}
function addFiles(list){const status=document.getElementById("compose-status"),skipped=[];
  for(const file of list){if(!IMAGE_TYPES.includes(file.type))skipped.push((file.name||"a file")+" is not a PNG, JPEG, GIF or WebP image");
    else if(file.size>MAX_IMAGE_BYTES)skipped.push((file.name||"an image")+" is over 5 MB");else if(files.length>=MAX_IMAGES)skipped.push("at most "+MAX_IMAGES+" images go with one message");else files.push(file)}
  if(skipped.length){status.className="bad";status.textContent="Not attached: "+[...new Set(skipped)].join("; ")+"."}showFiles()}
const asBase64=file=>new Promise((resolve,reject)=>{const r=new FileReader();r.onload=()=>resolve(String(r.result).slice(String(r.result).indexOf(",")+1));r.onerror=()=>reject(r.error);r.readAsDataURL(file)});
// An agent's answer as readable text: paragraphs, "- " bullets, `code`, **bold**, and links shown
// short (the full address is in the tooltip). Built from DOM nodes, never from HTML.
function linkLabel(url){try{const u=new URL(url),run=u.searchParams.get("dag_run_id"),dag=/\/dags\/([^/]+)/.exec(u.pathname)?.[1];
  if(dag)return dag+(run?" · "+run.replace(/\+00:00$/,""):"");
  const gh=u.host==="github.com"&&/^\/[^/]+\/([^/]+)\/(?:pull|issues)\/(\d+)/.exec(u.pathname);if(gh)return gh[1]+"#"+gh[2]+(u.hash.startsWith("#discussion")||u.hash.startsWith("#issuecomment")?" (comment)":"");
  const path=u.pathname.replace(/\/$/,"");return u.host+(path.length>40?"/…"+path.slice(path.lastIndexOf("/")):path)}catch{return url}}
function inline(text){const out=[];const re=/(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])|`([^`]+)`|\*\*([^*]+)\*\*/g;let at=0,m;
  while((m=re.exec(text))){if(m.index>at)out.push(text.slice(at,m.index));
    if(m[1])out.push($("a",{href:m[1],target:"_blank",rel:"noopener noreferrer",title:m[1]},linkLabel(m[1])));else if(m[2])out.push($("code",{},m[2]));else out.push($("strong",{},m[3]));at=re.lastIndex}
  if(at<text.length)out.push(text.slice(at));return out}
function rich(text){const box=$("div",{class:"rich"});let list=null,para=[];
  const flush=()=>{if(para.length){box.append($("p",{},...para.flatMap((line,i)=>[...(i?[$("br")]:[]),...inline(line)])));para=[]}};
  for(const line of String(text).split("\n")){const item=/^\s*[-*•]\s+(.*)$/.exec(line);
    if(item){flush();if(!list){list=$("ul");box.append(list)}list.append($("li",{},...inline(item[1])));continue}
    list=null;if(!line.trim())flush();else para.push(line.trim())}
  flush();return box}
// The agent's latest answer to a message from the user, highlighted above the queue until closed.
const closedReplies=new Set((()=>{try{return JSON.parse(localStorage.getItem("orchClosedReplies")||"[]")}catch{return[]}})());
function showReply(t){const box=document.getElementById("compose-reply"),r=t?.inbox?.lastReply,id=r&&t.key+"@"+r.time;
  if(!r||closedReplies.has(id)){box.replaceChildren();box.hidden=true;return}
  box.replaceChildren($("button",{type:"button",class:"x","aria-label":"Close the reply",onclick:()=>{closedReplies.add(id);
      try{localStorage.setItem("orchClosedReplies",JSON.stringify([...closedReplies].slice(-200)))}catch{}showReply(t)}},"×"),
    $("span",{class:"rh"},(t.name||t.id)+" replied · "+new Date(r.time).toLocaleTimeString([],{hour:"2-digit",minute:"2-digit"})),rich(r.text));box.hidden=false}
// The messages that wait for the agent, above the message box: every unread message on the board, oldest
// first, then those sent from this page that the board does not list yet ("sending" until the server
// answers). A line under the heading says when the agent will read them (the board's `delivery`). Once a
// queued one has waited unread for 30 seconds and the board gives no such line, one says how to interrupt; `hintDue` is when the one
// waiting longest reaches that, and the one-second ticker redraws the box then.
const HINT="the agent is mid-step; use steer to interrupt",HINT_MS=30000;let hintDue=null;
// Whether the waiting list is collapsed to its heading. One choice for every agent, kept in this
// browser, so a long queue does not push the log out of view each time a row is chosen.
const queueShut=()=>{try{return localStorage.getItem("orchQueueShut")==="1"}catch{return false}};
const setQueueShut=v=>{try{v?localStorage.setItem("orchQueueShut","1"):localStorage.removeItem("orchQueueShut")}catch{}};
function queueRows(t,key){const rows=unreadList(t).map(m=>({sender:senderOf(m),time:m.time,text:m.text,images:m.images,status:"queued",since:Date.parse(m.time)}));
  for(const e of t&&key?shownLocal(key,t):[])if(e.status!=="failed")rows.push({sender:"you",time:e.at,text:e.text,images:e.images,status:e.status,since:e.status==="queued"?e.since:NaN});
  return rows}
function showQueue(t,key){const box=document.getElementById("compose-queue"),rows=queueRows(t,key),queued=rows.filter(r=>r.status==="queued"),
    oldest=Math.min(...queued.map(r=>r.since).filter(Number.isFinite)),due=Number.isFinite(oldest)?oldest+HINT_MS:null,late=due!=null&&Date.now()>=due,when=t?.inbox?.delivery?.text;
  hintDue=due!=null&&!late?due:null;
  const shut=queueShut();
  box.replaceChildren(...(rows.length?[$("div",{class:"qh fold",onclick:foldClick(()=>{setQueueShut(!shut);showQueue(t,key)})},
      $("button",{type:"button",class:"qt "+(shut?"shut":"open"),"aria-expanded":String(!shut),"aria-label":shut?"Show the waiting messages":"Hide the waiting messages",onclick:()=>{setQueueShut(!shut);showQueue(t,key)}}),
      "Waiting for the agent ("+rows.length+")",
      queued.length?$("button",{type:"button",class:"now",onclick:()=>sendNow(t)},"Send now"):null),
    ...(when&&!shut?[$("p",{class:"muted qd"},when)]:[]),
    ...(late&&!when&&!shut?[$("p",{class:"muted qhint"},HINT)]:[]),
    ...(shut?[]:[$("div",{class:"ql"},...rows.map(m=>{const at=new Date(m.time).getTime();
      return $("div",{class:"q"},$("span",{class:"t"},m.sender+" · "+hhmm(m.time)+(m.status==="sending"?" · sending…":" · "),
          ...(m.status==="sending"?[]:[$("span",{class:"waited","data-since":String(at)},"waited "+dur(Date.now()-at))])),
        $("span",{class:"x"},m.text.trim()+(m.images?" ("+imageCount(m.images)+")":"")))}))])]:[]));
  box.hidden=!rows.length}
const taskAt=key=>{if(!key)return null;const[runId,taskKey]=key.split("/");return state.find(r=>r.id===runId)?.tasks.find(x=>x.key===taskKey)||null};
function compose(){settle(); // every read of the board ends here, so what it lists settles the sends still in flight
  const box=document.getElementById("compose"),area=document.getElementById("compose-text"),note=document.getElementById("compose-note"),
  status=document.getElementById("compose-status"),t=taskAt(sel);
  if(composeKey!==sel){if(composeKey!=null){if(area.value||files.length)drafts.set(composeKey,{text:area.value,files});else drafts.delete(composeKey)}
    const draft=drafts.get(sel);area.value=draft?.text||"";files=draft?.files||[];showFiles();status.textContent="";status.className="";status.title="";composeKey=sel}
  if(!t){box.hidden=true;document.documentElement.style.setProperty("--compose-h","0px");return}
  const why=t.main?"This is the session that launched the run: type in its own terminal."
    :t.external?"A command started this agent outside the orchestrator, so it takes no messages. Message the session or task that ran the command."
    :t.native?"This agent was started by its session's own sub-agent tool, which takes no messages from outside. Message the session or task that started it."
    :!["running","parked"].includes(outcome(t))?"This task is not running ("+outcome(t)+"). A message reaches only a running agent: ask its orchestrator to resume it.":"";
  document.getElementById("compose-title").textContent=why?"Messages":"Message "+(t.name||t.id);
  note.textContent=why||(sendKey()?"":NO_KEY);note.hidden=!note.textContent;
  area.hidden=document.querySelector("#compose .crow").hidden=!!why;document.getElementById("compose-send").disabled=sending||!sendKey();box.hidden=false;
  showReply(t);showQueue(why?null:t,sel);if(why)document.getElementById("compose-files").hidden=true;else showFiles();
  document.documentElement.style.setProperty("--compose-h",box.offsetHeight+"px")}
// What the server did to make the agent read now (the `steer` of a send or Send now answer), as a status class and
// a phrase: it stopped a shell command, or stopped the session and is resuming it with the messages (also what a
// message to a task that waits on its own background command gets, with no Interrupt option), or did neither and
// `lead` starts the reason. `many` is true when more than one message waits. Null when the answer has no steer.
function steerSays(s,many,lead){
  if(s?.stopped)return{cls:"ok",text:"Stopped `"+s.stopped+"`"+(s.seconds?" after "+dur(s.seconds*1000):"")+" so it reads "+(many?"them":"it")+" now."};
  if(s?.resuming&&s.busy)return{cls:"ok",text:s.note||"Another interrupt is already resuming its session."};
  if(s?.resuming)return{cls:"ok",text:"Interrupted: the agent "+(s.doing||"was not in a shell command")+", so its session is resuming with "+(many?"the messages":"the message")+"."};
  if(s?.waiting)return{cls:"warn",text:lead+s.waiting+"."};
  return null}
// Pushes a task's queued messages through: stops its current shell command, or stops and resumes its session.
async function sendNow(t){const status=document.getElementById("compose-status");status.className="";status.textContent="Interrupting…";
  try{const r=await fetch("api/steer",{method:"POST",headers:{"content-type":"application/json","x-orch-token":sendKey()||""},body:JSON.stringify({run:t.run,task:t.id})});
    const v=await r.json().catch(()=>({}));
    if(r.ok){const say=steerSays(v.steer,v.queued>1,"Not interrupted: ")||{cls:"warn",text:"Not interrupted."};status.className=say.cls;status.textContent=say.text}
    else{status.className="bad";status.textContent=(v.key==="rejected"?NO_KEY:v.error||"HTTP "+r.status)}}
  catch{status.className="bad";status.textContent="The dashboard is not reachable"}
  finally{lastState="";refresh().then(detail)}}
// Sends the box's text to the task the box belongs to, which is the one its draft was typed for.
async function sendMessage(e){e.preventDefault();const key=composeKey,t=taskAt(key),area=document.getElementById("compose-text"),button=document.getElementById("compose-send"),status=document.getElementById("compose-status");
  const typed=area.value,text=typed.trim(),attached=files;if(!t||(!text&&!attached.length)||sending||!sendKey())return;
  sending=true;button.disabled=true;status.className="";status.textContent="Sending…";
  // The message is in the task's thread before anything is awaited. The box keeps its text until the
  // server has it, so a failed send loses nothing; the reply (or the failure) updates the thread's copy.
  const entry=addPending(key,t,text,attached.length);touched(key);
  try{const images=await Promise.all(attached.map(async file=>({data:await asBase64(file)})));
    const steer=document.getElementById("compose-steer").checked;
    const r=await fetch("api/send",{method:"POST",headers:{"content-type":"application/json","x-orch-token":sendKey()||""},body:JSON.stringify({run:t.run,task:t.id,text,images,steer})});
    const v=await r.json().catch(()=>({}));
    if(r.ok){queuedAs(entry,v);settle();if(composeKey===key&&area.value===typed)area.value="";if(composeKey===key&&files===attached){files=[];showFiles()}
      const draft=drafts.get(key);if(draft&&draft.text===typed&&draft.files===attached)drafts.delete(key);
      const at="Sent at "+new Date(v.time).toLocaleTimeString([],{hour:"2-digit",minute:"2-digit"})+". ";
      const say=steerSays(v.steer,false,"It reads it after its current step: ");
      status.className=say?say.cls:v.reaches===false?"warn":"ok";
      status.textContent=at+(say?say.text:v.delivery?v.delivery[0].toUpperCase()+v.delivery.slice(1)+".":"");
      status.title=at+(v.delivery||"")}
    else{if(v.key==="rejected")try{localStorage.removeItem("orchSendKey")}catch{}
      const why=v.key==="rejected"?NO_KEY:v.error||"HTTP "+r.status;failedAs(entry,why);
      status.className="bad";status.textContent="Not sent: "+why}}
  catch{if(entry.status==="sending"){failedAs(entry,"the dashboard is not reachable",true);status.className="bad";status.textContent="Not sent: the dashboard is not reachable"}}
  finally{sending=false;button.disabled=!sendKey();if(composeKey!==key){status.textContent="";status.className=""}lastState="";touched(key);refresh().then(detail)}}
document.getElementById("compose").addEventListener("submit",sendMessage);
(()=>{const box=document.getElementById("compose-steer");try{box.checked=localStorage.getItem("orchSteer")!=="off"}catch{}
  box.addEventListener("change",()=>{try{localStorage.setItem("orchSteer",box.checked?"on":"off")}catch{}})})();
// Enter sends and Shift+Enter starts a new line, except while an input method is composing text.
document.getElementById("compose-text").addEventListener("keydown",e=>{if(e.key==="Enter"&&!e.shiftKey&&!e.isComposing&&e.keyCode!==229){e.preventDefault();document.getElementById("compose").requestSubmit()}
  else if(e.key==="Escape"){e.stopPropagation();e.target.blur()}});
document.getElementById("compose-text").addEventListener("paste",e=>{const images=[...(e.clipboardData?.files||[])].filter(f=>f.type.startsWith("image/"));if(images.length){e.preventDefault();addFiles(images)}});
document.getElementById("compose-attach").addEventListener("click",()=>document.getElementById("compose-file").click());
document.getElementById("compose-file").addEventListener("change",e=>{addFiles([...e.target.files]);e.target.value=""});
(()=>{const box=document.getElementById("compose"),hasFiles=e=>[...(e.dataTransfer?.types||[])].includes("Files");
  box.addEventListener("dragover",e=>{if(!hasFiles(e)||document.getElementById("compose-text").hidden)return;e.preventDefault();box.classList.add("drop")});
  box.addEventListener("dragleave",()=>box.classList.remove("drop"));
  box.addEventListener("drop",e=>{box.classList.remove("drop");if(!hasFiles(e)||document.getElementById("compose-text").hidden)return;e.preventDefault();addFiles([...e.dataTransfer.files])})})();
new ResizeObserver(()=>{const box=document.getElementById("compose");document.documentElement.style.setProperty("--compose-h",(box.hidden?0:box.offsetHeight)+"px")}).observe(document.getElementById("compose"));
// Jump to the top or bottom of the details panel; each button shows only when it would move.
(()=>{const d=document.getElementById("detail"),up=document.getElementById("jump-top"),down=document.getElementById("jump-bottom");
  const sync=()=>{up.hidden=d.scrollTop<40;down.hidden=atBottom(d)};
  up.onclick=()=>{d.scrollTop=0};down.onclick=()=>{d.scrollTop=d.scrollHeight};
  d.addEventListener("scroll",sync,{passive:true});new ResizeObserver(sync).observe(d);new MutationObserver(sync).observe(d,{childList:true});sync()})();
// Drag the divider to resize the details panel; the width is remembered in this browser.
(()=>{const main=document.querySelector("main"),sp=document.getElementById("splitter");
  const set=w=>{if(w)main.style.setProperty("--detail-w",w+"px");else main.style.removeProperty("--detail-w")};
  const saved=Number(localStorage.getItem("orchDetailWidth"));if(saved)set(saved);
  let dragging=false;
  sp.addEventListener("pointerdown",e=>{e.preventDefault();dragging=true;try{sp.setPointerCapture(e.pointerId)}catch{}sp.classList.add("drag");document.body.classList.add("resizing")});
  addEventListener("pointermove",e=>{if(!dragging)return;
    const w=Math.round(Math.min(Math.max(innerWidth-e.clientX-4,240),innerWidth-360));set(w);localStorage.setItem("orchDetailWidth",w)});
  const end=()=>{dragging=false;sp.classList.remove("drag");document.body.classList.remove("resizing")};
  addEventListener("pointerup",end);addEventListener("pointercancel",end);
  sp.addEventListener("dblclick",()=>{localStorage.removeItem("orchDetailWidth");set(0)})})();
// Waiting timers tick together once a second from their absolute start, between redraws too.
// The whole title of a shortened heading, and the text and proof of a goal's block, show in one box
// outside the board (#title-tip), once the pointer has rested there for 0.3s, or at once on a block
// that has the focus. The board rebuilds these elements whenever anything on it changes, many times a
// minute, so a box inside one would start over at each rebuild: this one is kept by the element's
// tipKey, and goes when the pointer or the focus is on anything else or the board scrolls.
const TIPPED=".ttl,.rtitle,.pgoal",tipKey=el=>[el.className.split(" ")[0],el.dataset.run,el.dataset.goal].join(" ");
let tipFor=null,tipTimer=null;
function hideTip(){clearTimeout(tipTimer);tipTimer=null;tipFor=null;const box=document.getElementById("title-tip");if(box)box.hidden=true}
function showTip(){const box=document.getElementById("title-tip"),el=[...document.querySelectorAll(TIPPED)].find(x=>tipKey(x)===tipFor);if(!box||!el){hideTip();return}
  const r=el.getBoundingClientRect();box.textContent=el.dataset.full;box.classList.toggle("goal",el.matches(".pgoal"));box.hidden=false;
  box.style.left=Math.max(8,Math.min(r.left-6,innerWidth-box.offsetWidth-8))+"px";box.style.top=r.bottom+4+"px"}
document.addEventListener("pointerover",e=>{const t=e.target?.closest?.(TIPPED);if(!t){if(tipFor)hideTip();return}
  if(tipFor===tipKey(t))return;hideTip();tipFor=tipKey(t);tipTimer=setTimeout(showTip,300)});
document.addEventListener("focusin",e=>{if(!e.target?.matches?.(".pgoal"))return;hideTip();tipFor=tipKey(e.target);showTip()});
document.addEventListener("focusout",e=>{if(e.target?.matches?.(".pgoal"))hideTip()});
document.getElementById("runs").addEventListener("scroll",()=>{if(tipFor)hideTip()},{passive:true});
function dur(ms){const t=Math.max(0,Math.floor(ms/1000)),d=Math.floor(t/86400),h=Math.floor(t%86400/3600),m=Math.floor(t%3600/60),x=t%60,p=n=>String(n).padStart(2,"0");if(d>=365)return Math.floor(d/365)+"y "+Math.floor(d%365/30)+"mo";if(d>=30)return Math.floor(d/30)+"mo "+d%30+"d";if(d)return d+"d "+h+"h";return h?h+"h "+p(m)+"m":m?m+"m "+p(x)+"s":x+"s"}
function tick(){const now=Date.now();for(const el of document.querySelectorAll("td.el[data-start]"))el.textContent=elapsedText(now-Number(el.dataset.start));for(const el of document.querySelectorAll(".tick[data-since],.waited[data-since],.note-age[data-since]"))el.textContent=(el.classList.contains("waited")?"waited ":"")+dur(now-Number(el.dataset.since));
  moveProgress(now);
  if(hintDue!=null&&now>=hintDue)compose()}
setTimeout(()=>{tick();setInterval(tick,1000)},1000-Date.now()%1000);
// A new dashboard server reloads the page. Keep the chosen row, the panel and the typed drafts in
// this tab across that reload, so a restart only refreshes the page in place.
function keepState(){try{if(composeKey!=null){const area=document.getElementById("compose-text");if(area.value)drafts.set(composeKey,{text:area.value,files:[]});else drafts.delete(composeKey)}
  sessionStorage.setItem("orchKept",JSON.stringify({sel,drafts:[...drafts].map(([k,d])=>[k,d.text]).filter(([,t])=>t)}))}catch{}}
addEventListener("pagehide",keepState);
(()=>{let kept;try{kept=JSON.parse(sessionStorage.getItem("orchKept")||"null");sessionStorage.removeItem("orchKept")}catch{}
  if(!kept)return;for(const[k,text]of kept.drafts||[])drafts.set(k,{text,files:[]});
  if(kept.sel){sel=kept.sel;document.querySelector("main").classList.remove("no-detail")}})();
refresh().then(detail);setInterval(()=>soon(),2000);diskSpace();setInterval(diskSpace,30000);
// The server pushes "change" when an agent writes; refresh at once, one refresh at a time.
let refreshing=false,queued=false;
function soon(){if(refreshing){queued=true;return}refreshing=true;refresh().then(detail).finally(()=>{refreshing=false;if(queued){queued=false;soon()}})}
// The presence stream says whether this tab holds the send key (`keyed=1`, never the key itself),
// so that `orch.mjs dashboard --open` opens a keyed tab when no open tab has the key.
const presenceUrl=()=>"api/presence"+(sendKey()?"?keyed=1":"");
let presence=new EventSource(presenceUrl());
presence.addEventListener("change",soon);
// Once a key arrives, reopen the stream as a keyed tab.
function rekey(){if(typeof presence==="undefined"||!sendKey()||/keyed=1/.test(presence.url||""))return;presence.close();
  const next=new EventSource(presenceUrl());next.addEventListener("change",soon);next.addEventListener("escalation",showEscalation);presence=next}
function showEscalation(event){
  if(!("Notification" in window)||Notification.permission!=="granted")return;
  try{
    const item=JSON.parse(event.data),notice=new Notification("Agent Orchestrator needs attention",{
      body:item.text,tag:JSON.stringify([item.run,item.task,item.attempt,item.kind,item.since])});
    notice.onclick=()=>{window.focus();notice.close();refresh().then(()=>reveal(item.key))};
  }catch{}
}
presence.addEventListener("escalation",showEscalation);
