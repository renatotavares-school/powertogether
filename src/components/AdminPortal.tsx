import { useEffect, useMemo, useState, type FormEvent } from "react";
import { CalendarDays, Users, UserRound, ClipboardList, Plus, Search, Pencil, Trash2, X, LogOut, Layers, ClipboardCheck, Eye, Upload, LayoutDashboard, UserCheck, Clock3, ArrowRight, RefreshCw } from "lucide-react";

type Row = Record<string, unknown> & { id: string };
type Props = { token: string; userName: string; userEmail?: string; onSignOut: () => void };
type Field = { key: string; label: string; type?: string; required?: boolean; options?: {value:string;label:string}[]; placeholder?: string };
const modules = [
  { key: "seasons", label: "Épocas", singular: "Época", icon: CalendarDays, description: "Épocas desportivas e calendarização." },
  { key: "age-groups", label: "Escalões", singular: "Escalão", icon: Users, description: "Escalões etários e anos de nascimento." },
  { key: "season-age-groups", label: "Escalões por época", singular: "Associação", icon: Layers, description: "Define os escalões disponíveis em cada época." },
  { key: "athletes", label: "Atletas", singular: "Atleta", icon: UserRound, description: "Fichas individuais dos atletas, sem dados de época ou escalão." },
  { key: "registrations", label: "Inscrições", singular: "Inscrição", icon: ClipboardCheck, description: "Associa cada atleta a um escalão numa época." },
  { key: "staff", label: "Staff", singular: "Elemento do staff", icon: ClipboardList, description: "Treinadores, dirigentes e equipa de apoio." },
] as const;
type ModuleKey = typeof modules[number]["key"];
const baseFields: Record<ModuleKey, Field[]> = {
  seasons: [
    {key:"name",label:"Nome da época",required:true,placeholder:"2026/2027"},
    {key:"start_date",label:"Data de início",type:"date",required:true},{key:"end_date",label:"Data de fim",type:"date",required:true},
    {key:"status",label:"Estado",type:"select",options:[{value:"planned",label:"Planeada"},{value:"active",label:"Ativa"},{value:"closed",label:"Encerrada"}]},
  ],
  "age-groups": [
    {key:"name",label:"Designação",required:true,placeholder:"Sub-18"},{key:"min_birth_year",label:"Ano de nascimento mais antigo",type:"number"},
    {key:"max_birth_year",label:"Ano de nascimento mais recente",type:"number"},{key:"description",label:"Descrição",type:"textarea"},
  ],
  "season-age-groups": [{key:"season_id",label:"Época",type:"select",required:true},{key:"age_group_id",label:"Escalão",type:"select",required:true},
    {key:"head_coach_id",label:"Treinador principal",type:"select"},{key:"assistant_coach_id",label:"Treinador adjunto",type:"select"},
    {key:"sports_director_id",label:"Diretor desportivo",type:"select"},{key:"deputy_sports_director_id",label:"Sub-diretor desportivo",type:"select"},
    {key:"registration_fee",label:"Valor da inscrição (€)",type:"number"},{key:"monthly_fee",label:"Valor da mensalidade (€)",type:"number"},
    {key:"monthly_enabled",label:"Tem mensalidades?",type:"select",options:[{value:"true",label:"Sim"},{value:"false",label:"Não"}]},
    {key:"billing_start_month",label:"Mês inicial da cobrança",type:"select",options:[{"value":"1","label":"janeiro"},{"value":"2","label":"fevereiro"},{"value":"3","label":"março"},{"value":"4","label":"abril"},{"value":"5","label":"maio"},{"value":"6","label":"junho"},{"value":"7","label":"julho"},{"value":"8","label":"agosto"},{"value":"9","label":"setembro"},{"value":"10","label":"outubro"},{"value":"11","label":"novembro"},{"value":"12","label":"dezembro"}]},
    {key:"billing_end_month",label:"Mês final da cobrança",type:"select",options:[{"value":"1","label":"janeiro"},{"value":"2","label":"fevereiro"},{"value":"3","label":"março"},{"value":"4","label":"abril"},{"value":"5","label":"maio"},{"value":"6","label":"junho"},{"value":"7","label":"julho"},{"value":"8","label":"agosto"},{"value":"9","label":"setembro"},{"value":"10","label":"outubro"},{"value":"11","label":"novembro"},{"value":"12","label":"dezembro"}]}],
  athletes: [
    {key:"first_name",label:"Nome próprio",required:true},{key:"last_name",label:"Apelido",required:true},{key:"birth_date",label:"Data de nascimento",type:"date"},
    {key:"gender",label:"Género",type:"select",options:[{value:"F",label:"Feminino"},{value:"M",label:"Masculino"},{value:"Other",label:"Outro"}]},
    {key:"license_number",label:"Número ABP"},{key:"inatel_number",label:"Número INATEL"},{key:"email",label:"Email",type:"email"},{key:"phone",label:"Telemóvel"},
    {key:"guardian_name",label:"Nome do encarregado de educação"},{key:"guardian_email",label:"Email do encarregado",type:"email"},{key:"guardian_phone",label:"Telemóvel do encarregado"},
    {key:"status",label:"Estado",type:"select",options:[{value:"active",label:"Ativo"},{value:"inactive",label:"Inativo"}]},{key:"notes",label:"Observações",type:"textarea"},
  ],
  registrations: [
    {key:"athlete_id",label:"Atleta",type:"select",required:true},{key:"season_id",label:"Época",type:"select",required:true},
    {key:"age_group_id",label:"Escalão",type:"select",required:true},{key:"status",label:"Estado",type:"select",options:[{value:"active",label:"Ativa"},{value:"inactive",label:"Inativa"}]},
    {key:"registration_exempt",label:"Isento de inscrição?",type:"select",options:[{value:"true",label:"Sim"},{value:"false",label:"Não"}]},
    {key:"monthly_exempt",label:"Isento de mensalidades?",type:"select",options:[{value:"true",label:"Sim"},{value:"false",label:"Não"}]},
    {key:"exemption_reason",label:"Motivo da isenção",type:"textarea"},{key:"notes",label:"Observações",type:"textarea"},
  ],
  staff: [
    {key:"first_name",label:"Nome próprio",required:true},{key:"last_name",label:"Apelido",required:true},{key:"role_title",label:"Função",type:"select",required:true,options:[{value:"Treinador",label:"Treinador"},{value:"Diretor Desportivo",label:"Diretor Desportivo"}]},
    {key:"email",label:"Email",type:"email"},{key:"phone",label:"Telemóvel"},
    {key:"status",label:"Estado",type:"select",options:[{value:"active",label:"Ativo"},{value:"inactive",label:"Inativo"}]},{key:"notes",label:"Observações",type:"textarea"},
  ],
};
function displayValue(value: unknown) {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value)) return new Date(value).toLocaleDateString("pt-PT");
  return String(value);
}
export default function AdminPortal({ token, userName, userEmail, onSignOut }: Props) {
  const [active,setActive]=useState<"dashboard"|"access-requests"|ModuleKey>("dashboard");
  const [pendingRequests,setPendingRequests]=useState<Row[]>([]);
  const [approving,setApproving]=useState<string>("");
  const [accessFilter,setAccessFilter]=useState<"pending"|"approved"|"all">("pending");
  const [rows,setRows]=useState<Row[]>([]); const [seasons,setSeasons]=useState<Row[]>([]);
  const [groups,setGroups]=useState<Row[]>([]); const [athletes,setAthletes]=useState<Row[]>([]); const [registrationsForOptions,setRegistrationsForOptions]=useState<Row[]>([]);
  const [seasonGroups,setSeasonGroups]=useState<Row[]>([]); const [staff,setStaff]=useState<Row[]>([]); const [documentTypes,setDocumentTypes]=useState<Row[]>([]); const [documents,setDocuments]=useState<Row[]>([]); const [documentFiles,setDocumentFiles]=useState<Record<string,File>>({}); const [documentIgnored,setDocumentIgnored]=useState<Record<string,boolean>>({});
  const [loading,setLoading]=useState(true); const [saving,setSaving]=useState(false);
  const [error,setError]=useState(""); const [query,setQuery]=useState("");
  const [editing,setEditing]=useState<Row|null>(null); const [form,setForm]=useState<Record<string,string>>({});
  const current=modules.find(m=>m.key===active); const fields=current?baseFields[active as ModuleKey]:[];
  const headers=useMemo(()=>fields.filter(f=>!["notes","guardian_email","guardian_phone","min_birth_year","max_birth_year"].includes(f.key)).slice(0,6),[fields]);
  async function request(resource:string,method="GET",body?:unknown,id?:string) {
    const response=await fetch(`/api/admin/${resource}${id?`/${id}`:""}`,{method,headers:{"Authorization":`Bearer ${token}`,...(body?{"Content-Type":"application/json"}:{})},body:body?JSON.stringify(body):undefined});
    const data=await response.json().catch(()=>({}));
    if(!response.ok) throw new Error(data.error||"Não foi possível concluir a operação."); return data;
  }
  async function loadPending(){setLoading(true);try{const data=await request("access-requests");setPendingRequests(data);}catch(e){setError(e instanceof Error?e.message:"Erro ao carregar pedidos de acesso.");}finally{setLoading(false);}}
  async function loadAll() {
    setLoading(true);setError("");
    try {
      const [list,s,g,a,sg,st,dt,regs,docs]=await Promise.all([request(active),request("seasons"),request("age-groups"),request("athletes"),request("season-age-groups"),request("staff"),request("document-types"),request("registrations"),request("documents")]);
      setRows(list);setSeasons(s);setGroups(g);setAthletes(a);setSeasonGroups(sg);setStaff(st);setDocumentTypes(dt);setRegistrationsForOptions(regs);setDocuments(docs);
    } catch(e){setError(e instanceof Error?e.message:"Erro ao carregar dados.");} finally{setLoading(false);}
  }
  useEffect(()=>{if(active==="dashboard"||active==="access-requests"){void loadPending();setLoading(false);}else{void loadAll();}},[active,token]);
  async function approveAccess(row:Row,role:string){setApproving(String(row.user_id));setError("");try{await request("access-requests","POST",{user_id:row.user_id,role});await loadPending();}catch(e){setError(e instanceof Error?e.message:"Não foi possível aprovar o pedido.");}finally{setApproving("");}}
  function openCreate(){if(!current)return;setEditing(null);setDocumentFiles({});setDocumentIgnored({});const initial:Record<string,string>={};fields.forEach(f=>{initial[f.key]=f.key==="status"?(active==="seasons"?"planned":"active"):f.key==="monthly_enabled"||f.key==="registration_exempt"||f.key==="monthly_exempt"?"false":"";});setForm(initial);setError("");}
  function openEdit(row:Row){setEditing(row);setDocumentFiles({});setDocumentIgnored(Object.fromEntries(documents.filter(d=>d.registration_id===row.id).map(d=>[String(d.document_type_id),Boolean(d.ignored)])));const values:Record<string,string>={};fields.forEach(f=>{const v=row[f.key];values[f.key]=v==null?"":f.type==="date"?String(v).slice(0,10):String(v);});setForm(values);setError("");}
  async function save(event:FormEvent){event.preventDefault();if(!current)return;setSaving(true);setError("");const payload:Record<string,unknown>={};
    fields.forEach(f=>{if(f.type==="file")return;const v=form[f.key]??"";payload[f.key]=f.type==="number"?(v===""?null:Number(v)):f.key==="monthly_enabled"||f.key==="registration_exempt"||f.key==="monthly_exempt"?(v==="true"):(v===""?null:v);});
    try{const saved=await request(active,editing?"PUT":"POST",payload,editing?.id);if(active==="registrations"){for(const dt of documentTypes){const docPayload:Record<string,unknown>={registration_id:saved.id,document_type_id:dt.id,ignored:Boolean(documentIgnored[String(dt.id)]),status:documents.find(d=>d.registration_id===saved.id&&d.document_type_id===dt.id)?.status||"pending"};const savedDocument=await request("documents","POST",docPayload);const docId=String(savedDocument.id);const file=documentFiles[String(dt.id)];if(file){if(file.size>10*1024*1024)throw new Error("O ficheiro não pode exceder 10 MB.");const signed=await request("document-upload-url","POST",{registration_id:saved.id,file_name:file.name,content_type:file.type});const upload=await fetch(signed.upload_url,{method:"PUT",headers:signed.headers,body:file});if(!upload.ok)throw new Error("Não foi possível carregar o ficheiro.");await request("documents","PUT",{file_key:signed.file_key,file_name:file.name,status:"submitted",submitted_at:new Date().toISOString(),ignored:Boolean(documentIgnored[String(dt.id)])},docId);}}}setForm({});setEditing(null);setDocumentFiles({});await loadAll();}
    catch(e){setError(e instanceof Error?e.message:"Erro ao guardar.");}finally{setSaving(false);}
  }
  async function remove(row:Row){if(!current)return;const label=String(row.name||row.athlete_name||row.age_group_name||[row.first_name,row.last_name].filter(Boolean).join(" "));
    if(!window.confirm(`Queres eliminar "${label}"? Esta ação não pode ser revertida.`))return;
    try{await request(active,"DELETE",undefined,row.id);await loadAll();}catch(e){setError(e instanceof Error?e.message:"Erro ao eliminar.");}
  }
  const filtered=rows.filter(row=>JSON.stringify(row).toLocaleLowerCase("pt-PT").includes(query.toLocaleLowerCase("pt-PT")));
  const labelFor=(field:Field,value:unknown,row:Row)=>{
    const special:Record<string,unknown>={"season_id":row.season_name,"age_group_id":row.age_group_name,"athlete_id":row.athlete_name,"head_coach_id":row.head_coach_name,"assistant_coach_id":row.assistant_coach_name,"sports_director_id":row.sports_director_name,"deputy_sports_director_id":row.deputy_sports_director_name};
    if(field.key==="registration_id")return displayValue(row.athlete_name?`${row.athlete_name} · ${row.season_name}`:value);
    if(field.key==="document_type_id")return displayValue(row.document_type_name||value);
    if(field.key in special)return displayValue(special[field.key]);
    if(field.key==="status")return value==="active"?"Ativo":value==="inactive"?"Inativo":value==="planned"?"Planeada":value==="closed"?"Encerrada":value==="pending"?"Por entregar":value==="submitted"?"Entregue":value==="validated"?"Validado":value==="rejected"?"Rejeitado":displayValue(value);
    return displayValue(value);
  };
  function optionsFor(field:Field){
    if(field.key==="season_id")return [{value:"",label:"Selecionar época..."},...seasons.map(x=>({value:x.id,label:String(x.name)}))];
    if(field.key==="age_group_id"){
      const available=active==="registrations"&&form.season_id?seasonGroups.filter(x=>x.season_id===form.season_id).map(x=>x.age_group_id):groups.map(x=>x.id);
      return [{value:"",label:"Selecionar escalão..."},...groups.filter(x=>available.includes(x.id)).map(x=>({value:x.id,label:String(x.name)}))];
    }
    if(field.key==="athlete_id")return [{value:"",label:"Selecionar atleta..."},...athletes.map(x=>({value:x.id,label:`${x.first_name} ${x.last_name}`}))];
    if(field.key==="registration_id")return [{value:"",label:"Selecionar inscrição..."},...registrationsForOptions.map(x=>({value:x.id,label:`${x.athlete_name} · ${x.season_name} · ${x.age_group_name}`}))];
    if(field.key==="document_type_id")return [{value:"",label:"Selecionar documento..."},...documentTypes.filter(x=>x.active!==false).map(x=>({value:x.id,label:String(x.name)}))];
    if(["head_coach_id","assistant_coach_id","sports_director_id","deputy_sports_director_id"].includes(field.key)){const expectedRole=["head_coach_id","assistant_coach_id"].includes(field.key)?"Treinador":"Diretor Desportivo";return [{value:"",label:"Não atribuído"},...staff.filter(x=>x.status==="active"&&x.role_title===expectedRole).map(x=>({value:x.id,label:`${x.first_name} ${x.last_name}`}))];}
    return field.options;
  }
  return <main className="admin-shell">
    <header className="portal-header admin-header"><div className="portal-brand"><img className="portal-logo" src="/powertogether-logo.webp" alt="Powertogether"/><div><strong>POWERTOGETHER</strong><small>ADMINISTRAÇÃO DESPORTIVA</small></div></div>
      <div className="portal-user"><span className="avatar">{userName.slice(0,1).toUpperCase()}</span><div><strong>{userName}</strong><small>{userEmail}</small></div><button className="icon-action" onClick={onSignOut} title="Terminar sessão"><LogOut size={18}/></button></div></header>
    <div className="admin-layout"><aside className="admin-sidebar"><p className="admin-nav-caption">INÍCIO</p>
      <button className={active==="dashboard"?"admin-nav-item active":"admin-nav-item"} onClick={()=>{setActive("dashboard");setError("");setForm({});setEditing(null);}}><LayoutDashboard size={18}/><span>Dashboard</span></button>
      <p className="admin-nav-caption">ACESSOS</p>
      <button className={active==="access-requests"?"admin-nav-item active":"admin-nav-item"} onClick={()=>{setActive("access-requests");setError("");setForm({});setEditing(null);}}><UserCheck size={18}/><span>Pedidos de acesso</span>{pendingRequests.filter(r=>r.status==="pending").length>0&&<b className="admin-nav-count">{pendingRequests.filter(r=>r.status==="pending").length}</b>}</button>
      <p className="admin-nav-caption">GESTÃO</p>
      {modules.map(item=>{const Icon=item.icon;return <button key={item.key} className={active===item.key?"admin-nav-item active":"admin-nav-item"} onClick={()=>{setActive(item.key);setQuery("");setEditing(null);setForm({});}}><Icon size={18}/><span>{item.label}</span></button>;})}
    </aside><section className="admin-content">
      {active==="dashboard"?<><div className="admin-page-heading"><div><p className="section-kicker">POWERTOGETHER</p><h1>Dashboard</h1><p>Bem-vindo à área de administração. Seleciona uma aplicação para começar.</p></div><button className="admin-secondary" onClick={()=>void loadPending()}><RefreshCw size={16}/> Atualizar</button></div>
        {error&&<div className="admin-error" role="alert">{error}</div>}
        <div className="fiori-tile-grid"><button className="fiori-tile fiori-tile-alert" onClick={()=>{setActive("access-requests");setError("");}}>
          <div className="fiori-tile-top"><span className="fiori-tile-icon"><UserCheck size={24}/></span><ArrowRight size={19}/></div>
          <div className="fiori-tile-number">{pendingRequests.filter(r=>r.status==="pending").length}</div><div className="fiori-tile-title">Pedidos de acesso pendentes</div><div className="fiori-tile-description">{pendingRequests.filter(r=>r.status==="pending").length===1?"1 utilizador aguarda aprovação":pendingRequests.filter(r=>r.status==="pending").length+" utilizadores aguardam aprovação"}</div>
        </button></div>
      </>:active==="access-requests"?<><div className="admin-page-heading"><div><p className="section-kicker">GESTÃO DE UTILIZADORES</p><h1>Pedidos de acesso</h1><p>Analisa os dados submetidos e atribui o perfil adequado a cada utilizador.</p></div><button className="admin-secondary" onClick={()=>void loadPending()}><RefreshCw size={16}/> Atualizar</button></div>
        {error&&<div className="admin-error" role="alert">{error}</div>}
        <div className="admin-toolbar"><span><Clock3 size={16}/> {pendingRequests.filter(r=>r.status==="pending").length} pendente(s) · {pendingRequests.filter(r=>r.status==="approved").length} aprovado(s)</span><label className="access-filter-label">Mostrar<select value={accessFilter} onChange={e=>setAccessFilter(e.target.value as "pending"|"approved"|"all")}><option value="pending">Pendentes</option><option value="approved">Histórico de aprovações</option><option value="all">Todos os pedidos</option></select></label></div>
        <div className="access-request-list">{loading?<div className="admin-empty">A carregar pedidos...</div>:(accessFilter==="pending"?pendingRequests.filter(r=>r.status==="pending"):accessFilter==="approved"?pendingRequests.filter(r=>r.status==="approved"):pendingRequests).length===0?<div className="admin-empty"><UserCheck size={28}/><strong>Não existem pedidos pendentes</strong><span>Os novos pedidos de acesso aparecerão aqui.</span></div>:(accessFilter==="pending"?pendingRequests.filter(r=>r.status==="pending"):accessFilter==="approved"?pendingRequests.filter(r=>r.status==="approved"):pendingRequests).map(row=>{const name=[row.name,row.athlete_first_name&&row.athlete_last_name?row.athlete_first_name+" "+row.athlete_last_name:null,row.staff_first_name&&row.staff_last_name?row.staff_first_name+" "+row.staff_last_name:null].filter(Boolean)[0]||row.email;const choices=[...(row.athlete_id?[{value:"athlete",label:"Atleta"}]:[]),...(row.staff_id&&row.role_title==="Treinador"?[{value:"coach",label:"Treinador"}]:[]),...(row.staff_id&&row.role_title==="Diretor Desportivo"?[{value:"sports_director",label:"Diretor Desportivo"}]:[])];return <article className="access-request-card" key={String(row.user_id)}><div className="access-request-person"><span className="access-request-avatar">{String(name).slice(0,1).toUpperCase()}</span><div><strong>{String(name)}</strong><span>{String(row.email||"")}</span><small>Pedido em {new Date(String(row.created_at)).toLocaleString("pt-PT")}</small></div></div><div className="access-request-details"><span><b>Telemóvel</b>{String(row.phone||"—")}</span><span><b>Registo associado</b>{row.staff_id?String(row.role_title)+": "+String(row.staff_first_name||"")+" "+String(row.staff_last_name||""):row.athlete_id?"Atleta":"Não identificado"}</span></div>{row.status==="approved"?<div className="access-request-approved"><span className="access-approved-pill">Aprovado</span><span>Perfil: <b>{row.role==="director_general"?"Diretor Geral":row.role==="sports_director"?"Diretor Desportivo":row.role==="coach"?"Treinador":row.role==="athlete"?"Atleta":String(row.role)}</b></span><small>Em {row.approved_at?new Date(String(row.approved_at)).toLocaleString("pt-PT"):"—"} · por {String(row.approved_by_name||row.approved_by_email||"Administrador")}</small></div>:<div className="access-request-actions"><label>Perfil a atribuir<select id={"role-"+String(row.user_id)} defaultValue={choices[0]?.value||""}><option value="" disabled>Selecionar perfil...</option>{choices.map(choice=><option key={choice.value} value={choice.value}>{choice.label}</option>)}</select></label><button className="admin-primary" disabled={approving===row.user_id||choices.length===0} onClick={()=>{const select=document.getElementById("role-"+String(row.user_id)) as HTMLSelectElement|null;if(select?.value)void approveAccess(row,select.value);}}>{approving===row.user_id?"A aprovar...":"Aprovar acesso"}</button></div>}</article>;})}</div>
      </>:<><div className="admin-page-heading"><div><p className="section-kicker">ADMINISTRAÇÃO</p><h1>{current?.label}</h1><p>{current?.description}</p></div><button className="admin-primary" onClick={openCreate}><Plus size={17}/> Novo registo</button></div>
      <div className="admin-toolbar"><div className="admin-search"><Search size={17}/><input value={query} onChange={e=>setQuery(e.target.value)} placeholder={"Pesquisar "+(current?.label.toLocaleLowerCase("pt-PT")||"")+"..."}/></div><span>{filtered.length} registo(s)</span></div>
      {error&&<div className="admin-error" role="alert">{error}</div>}<div className="admin-table-wrap">
        {loading?<div className="admin-empty">A carregar...</div>:filtered.length===0?<div className="admin-empty">Ainda não existem registos. Utiliza “Novo registo” para começar.</div>:
        <table className="admin-table"><thead><tr>{headers.map(f=><th key={f.key}>{f.label}</th>)}{active==="registrations"&&<th>Documentos</th>}<th className="actions-heading">Ações</th></tr></thead><tbody>
          {filtered.map(row=><tr key={row.id}>{headers.map(f=><td key={f.key}>{labelFor(f,row[f.key],row)}</td>)}{active==="registrations"&&<td><span className={"registration-doc-status "+String(row.document_status||"red")} title={row.document_status==="green"?"Documentação completa":row.document_status==="yellow"?"Faltam outros documentos":"Falta o exame médico"}>{row.document_status==="green"?"Completa":row.document_status==="yellow"?"Incompleta":"Exame em falta"}</span></td>}<td className="admin-row-actions"><button title="Editar" onClick={()=>openEdit(row)}><Pencil size={16}/></button><button title="Eliminar" onClick={()=>void remove(row)}><Trash2 size={16}/></button></td></tr>)}
        </tbody></table>}</div><footer className="portal-footer">© {new Date().getFullYear()} Powertogether · Administração</footer></>}
      </section></div>
    {Object.keys(form).length>0&&<div className="admin-modal-backdrop" onMouseDown={e=>{if(e.target===e.currentTarget)setForm({});}}><form className="admin-modal" onSubmit={save}>
      <div className="admin-modal-heading"><div><p className="section-kicker">{editing?"EDITAR":"NOVO REGISTO"}</p><h2>{editing?"Editar":"Criar"} {(current?.singular||"registo").toLocaleLowerCase("pt-PT")}</h2></div><button type="button" className="modal-close" onClick={()=>setForm({})}><X size={19}/></button></div>
      <div className="admin-form-grid">{fields.map(field=>{const opts=optionsFor(field);return <label key={field.key} className={field.type==="textarea"?"admin-field full":"admin-field"}><span>{field.label}{field.required?" *":""}</span>
        {field.type==="textarea"?<textarea value={form[field.key]||""} onChange={e=>setForm(p=>({...p,[field.key]:e.target.value}))}/> :
        field.type==="select"?<select required={field.required} value={form[field.key]||""} onChange={e=>setForm(p=>({...p,[field.key]:e.target.value,...(field.key==="season_id"&&active==="registrations"?{age_group_id:""}:{})}))}><option value="">Selecionar...</option>{opts?.filter(o=>o.value!=="").map(o=><option key={o.value} value={o.value}>{o.label}</option>)}</select>:
        <input required={field.required} type={field.type||"text"} placeholder={field.placeholder} value={form[field.key]||""} onChange={e=>setForm(p=>({...p,[field.key]:e.target.value}))}/>}</label>;})}</div>
      {active==="registrations"&&<><p className="admin-hint">O escalão apresentado depende dos escalões associados à época selecionada. Só é permitida uma inscrição por atleta em cada época.</p><section className="admin-documents-section"><h3>Documentos da inscrição</h3><p>Os documentos são fixos. Carrega os ficheiros ou assinala os documentos que não são necessários.</p>{documentTypes.map(dt=>{const doc=documents.find(d=>d.registration_id===editing?.id&&d.document_type_id===dt.id);const ignored=Boolean(documentIgnored[String(dt.id)]);return <div className="admin-document-row" key={String(dt.id)}><div className="admin-document-info"><strong>{String(dt.name)}</strong><small>{doc?.file_name?String(doc.file_name):ignored?"Ignorado":doc?.status==="validated"?"Validado":"Por entregar"}</small></div><label><input type="checkbox" checked={ignored} onChange={e=>setDocumentIgnored(p=>({...p,[String(dt.id)]:e.target.checked}))}/> Ignorar documento</label><input id={`document-file-${String(dt.id)}`} className="admin-document-file-input" type="file" accept=".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png" onChange={e=>{const f=e.target.files?.[0];if(f)setDocumentFiles(p=>({...p,[String(dt.id)]:f}));}}/><label className="admin-document-choose" htmlFor={`document-file-${String(dt.id)}`}><Upload size={15}/><span>{documentFiles[String(dt.id)]?.name||"Escolher ficheiro"}</span></label>{Boolean(doc?.file_key)&&<button type="button" className="admin-document-view" title="Ver documento" aria-label="Ver documento" onClick={async()=>{try{const response=await fetch(`/api/admin/document-download/${String(doc?.id||"")}`,{headers:{Authorization:`Bearer ${token}`}});if(!response.ok){const error=await response.json().catch(()=>({error:"Não foi possível abrir o ficheiro."}));throw new Error(error.error||"Não foi possível abrir o ficheiro.");}const blob=await response.blob();const objectUrl=URL.createObjectURL(blob);const link=document.createElement("a");link.href=objectUrl;link.target="_blank";link.rel="noopener";link.click();window.setTimeout(()=>URL.revokeObjectURL(objectUrl),60000);}catch(error){setError(error instanceof Error?error.message:"Erro ao abrir o documento.");}}}><Eye size={16} strokeWidth={2}/><span>Ver ficheiro</span></button>}</div>;})}</section></> }
      <div className="admin-modal-actions"><button type="button" className="admin-secondary" onClick={()=>setForm({})}>Cancelar</button><button className="admin-primary" disabled={saving}>{saving?"A guardar...":"Guardar"}</button></div>
    </form></div>}
  </main>;
}
