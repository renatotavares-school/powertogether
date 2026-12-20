import { useEffect, useMemo, useState, type FormEvent } from "react";
import { CalendarDays, Users, UserRound, ClipboardList, Plus, Search, Pencil, Trash2, X, LogOut } from "lucide-react";

type Row = Record<string, unknown> & { id: string };
type Props = { token: string; userName: string; userEmail?: string; onSignOut: () => void };
type Field = { key: string; label: string; type?: string; required?: boolean; options?: {value:string;label:string}[]; placeholder?: string };

const modules = [
  { key: "seasons", label: "Épocas", singular: "Época", icon: CalendarDays, description: "Épocas desportivas e respetiva calendarização." },
  { key: "age-groups", label: "Escalões", singular: "Escalão", icon: Users, description: "Escalões etários e anos de nascimento." },
  { key: "athletes", label: "Atletas", singular: "Atleta", icon: UserRound, description: "Fichas individuais e enquadramento desportivo." },
  { key: "staff", label: "Staff", singular: "Elemento do staff", icon: ClipboardList, description: "Treinadores, dirigentes e equipa de apoio." },
] as const;
type ModuleKey = typeof modules[number]["key"];

const baseFields: Record<ModuleKey, Field[]> = {
  seasons: [
    {key:"name",label:"Nome da época",required:true,placeholder:"2026/2027"},
    {key:"start_date",label:"Data de início",type:"date",required:true},
    {key:"end_date",label:"Data de fim",type:"date",required:true},
    {key:"status",label:"Estado",type:"select",options:[{value:"planned",label:"Planeada"},{value:"active",label:"Ativa"},{value:"closed",label:"Encerrada"}]},
  ],
  "age-groups": [
    {key:"name",label:"Designação",required:true,placeholder:"Sub-18"},
    {key:"min_birth_year",label:"Ano de nascimento mais antigo",type:"number"},
    {key:"max_birth_year",label:"Ano de nascimento mais recente",type:"number"},
    {key:"description",label:"Descrição",type:"textarea"},
  ],
  athletes: [
    {key:"first_name",label:"Nome próprio",required:true},{key:"last_name",label:"Apelido",required:true},
    {key:"birth_date",label:"Data de nascimento",type:"date"},{key:"gender",label:"Género",type:"select",options:[{value:"F",label:"Feminino"},{value:"M",label:"Masculino"},{value:"Other",label:"Outro"}]},
    {key:"license_number",label:"N.º de licença"},{key:"email",label:"Email",type:"email"},{key:"phone",label:"Telemóvel"},
    {key:"guardian_name",label:"Nome do encarregado de educação"},{key:"guardian_email",label:"Email do encarregado",type:"email"},{key:"guardian_phone",label:"Telemóvel do encarregado"},
    {key:"season_id",label:"Época",type:"select"},{key:"age_group_id",label:"Escalão",type:"select"},
    {key:"status",label:"Estado",type:"select",options:[{value:"active",label:"Ativo"},{value:"inactive",label:"Inativo"}]},
    {key:"notes",label:"Observações",type:"textarea"},
  ],
  staff: [
    {key:"first_name",label:"Nome próprio",required:true},{key:"last_name",label:"Apelido",required:true},
    {key:"role_title",label:"Função",required:true,placeholder:"Treinador, dirigente, seccionista..."},{key:"email",label:"Email",type:"email"},{key:"phone",label:"Telemóvel"},
    {key:"season_id",label:"Época",type:"select"},{key:"status",label:"Estado",type:"select",options:[{value:"active",label:"Ativo"},{value:"inactive",label:"Inativo"}]},{key:"notes",label:"Observações",type:"textarea"},
  ],
};

function displayValue(value: unknown) {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value)) return new Date(value).toLocaleDateString("pt-PT");
  return String(value);
}

export default function AdminPortal({ token, userName, userEmail, onSignOut }: Props) {
  const [active, setActive] = useState<ModuleKey>("seasons");
  const [rows, setRows] = useState<Row[]>([]);
  const [seasons, setSeasons] = useState<Row[]>([]);
  const [groups, setGroups] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<Row | null>(null);
  const [form, setForm] = useState<Record<string,string>>({});

  const current = modules.find(m => m.key === active)!;
  const fields = baseFields[active];
  const headers = useMemo(() => fields.filter(f => !["notes","guardian_email","guardian_phone","min_birth_year","max_birth_year"].includes(f.key)).slice(0,6), [fields]);

  async function request(resource: string, method = "GET", body?: unknown, id?: string) {
    const response = await fetch(`/api/admin/${resource}${id ? `/${id}` : ""}`, {
      method, headers: { "Authorization": `Bearer ${token}`, ...(body ? {"Content-Type":"application/json"} : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || "Não foi possível concluir a operação.");
    return data;
  }

  async function loadAll() {
    setLoading(true); setError("");
    try {
      const [list, seasonList, groupList] = await Promise.all([
        request(active), active === "seasons" ? Promise.resolve(null) : request("seasons"),
        active === "age-groups" ? Promise.resolve(null) : request("age-groups"),
      ]);
      setRows(list);
      if (seasonList) setSeasons(seasonList);
      else if (active === "seasons") setSeasons(list);
      if (groupList) setGroups(groupList);
      else if (active === "age-groups") setGroups(list);
    } catch (e) { setError(e instanceof Error ? e.message : "Erro ao carregar dados."); }
    finally { setLoading(false); }
  }
  useEffect(() => { void loadAll(); }, [active, token]);

  function openCreate() {
    setEditing(null);
    const initial: Record<string,string> = {};
    fields.forEach(f => { initial[f.key] = f.key === "status" ? (active === "seasons" ? "planned" : "active") : ""; });
    setForm(initial); setError("");
  }
  function openEdit(row: Row) {
    setEditing(row);
    const values: Record<string,string> = {};
    fields.forEach(f => { const v = row[f.key]; values[f.key] = v == null ? "" : f.type === "date" ? String(v).slice(0,10) : String(v); });
    setForm(values); setError("");
  }
  async function save(event: FormEvent) {
    event.preventDefault(); setSaving(true); setError("");
    const payload: Record<string,unknown> = {};
    fields.forEach(f => {
      const value = form[f.key] ?? "";
      if (f.type === "number") payload[f.key] = value === "" ? null : Number(value);
      else payload[f.key] = value === "" ? null : value;
    });
    try {
      await request(active, editing ? "PUT" : "POST", payload, editing?.id);
      setEditing(null); setForm({}); await loadAll();
    } catch(e) { setError(e instanceof Error ? e.message : "Erro ao guardar."); }
    finally { setSaving(false); }
  }
  async function remove(row: Row) {
    const label = String(row.name || [row.first_name,row.last_name].filter(Boolean).join(" "));
    if (!window.confirm(`Queres eliminar "${label}"? Esta ação não pode ser revertida.`)) return;
    try { await request(active,"DELETE",undefined,row.id); await loadAll(); }
    catch(e) { setError(e instanceof Error ? e.message : "Erro ao eliminar."); }
  }

  const filtered = rows.filter(row => JSON.stringify(row).toLocaleLowerCase("pt-PT").includes(query.toLocaleLowerCase("pt-PT")));
  const titleFor = (row: Row) => String(row.name || [row.first_name,row.last_name].filter(Boolean).join(" ") || "Registo");
  const labelFor = (field: Field, value: unknown) => {
    if (field.key === "season_id") return seasons.find(x=>x.id===value)?.name || "—";
    if (field.key === "age_group_id") return groups.find(x=>x.id===value)?.name || "—";
    if (field.key === "status") return value === "active" ? "Ativo" : value === "inactive" ? "Inativo" : value === "planned" ? "Planeada" : value === "closed" ? "Encerrada" : displayValue(value);
    return displayValue(value);
  };

  return <main className="admin-shell">
    <header className="portal-header admin-header">
      <div className="portal-brand"><img className="portal-logo" src="/powertogether-logo.webp" alt="Powertogether"/><div><strong>POWERTOGETHER</strong><small>ADMINISTRAÇÃO DESPORTIVA</small></div></div>
      <div className="portal-user"><span className="avatar">{userName.slice(0,1).toUpperCase()}</span><div><strong>{userName}</strong><small>{userEmail}</small></div><button className="icon-action" onClick={onSignOut} title="Terminar sessão"><LogOut size={18}/></button></div>
    </header>
    <div className="admin-layout">
      <aside className="admin-sidebar">
        <p className="admin-nav-caption">GESTÃO</p>
        {modules.map(item => { const Icon=item.icon; return <button key={item.key} className={active===item.key?"admin-nav-item active":"admin-nav-item"} onClick={()=>{setActive(item.key);setQuery("");setEditing(null);setForm({});}}><Icon size={18}/><span>{item.label}</span></button>; })}
      </aside>
      <section className="admin-content">
        <div className="admin-page-heading"><div><p className="section-kicker">ADMINISTRAÇÃO</p><h1>{current.label}</h1><p>{current.description}</p></div><button className="admin-primary" onClick={openCreate}><Plus size={17}/> Novo registo</button></div>
        <div className="admin-toolbar"><div className="admin-search"><Search size={17}/><input value={query} onChange={e=>setQuery(e.target.value)} placeholder={`Pesquisar ${current.label.toLocaleLowerCase("pt-PT")}...`}/></div><span>{filtered.length} registo(s)</span></div>
        {error && <div className="admin-error" role="alert">{error}</div>}
        <div className="admin-table-wrap">
          {loading ? <div className="admin-empty">A carregar...</div> : filtered.length === 0 ? <div className="admin-empty">Ainda não existem registos. Utiliza “Novo registo” para começar.</div> :
          <table className="admin-table"><thead><tr>{headers.map(f=><th key={f.key}>{f.label}</th>)}<th className="actions-heading">Ações</th></tr></thead><tbody>
            {filtered.map(row=><tr key={row.id}>{headers.map(f=><td key={f.key}>{labelFor(f,row[f.key] ?? (f.key==="name"?row.name:undefined))}</td>)}<td className="admin-row-actions"><button title="Editar" onClick={()=>openEdit(row)}><Pencil size={16}/></button><button title="Eliminar" onClick={()=>void remove(row)}><Trash2 size={16}/></button></td></tr>)}
          </tbody></table>}
        </div>
        <footer className="portal-footer">© {new Date().getFullYear()} Powertogether · Administração</footer>
      </section>
    </div>
    {form && Object.keys(form).length>0 && <div className="admin-modal-backdrop" onMouseDown={e=>{if(e.target===e.currentTarget)setForm({});}}>
      <form className="admin-modal" onSubmit={save}>
        <div className="admin-modal-heading"><div><p className="section-kicker">{editing?"EDITAR":"NOVO REGISTO"}</p><h2>{editing?"Editar":"Criar"} {current.singular.toLocaleLowerCase("pt-PT")}</h2></div><button type="button" className="modal-close" onClick={()=>setForm({})}><X size={19}/></button></div>
        <div className="admin-form-grid">{fields.map(field=>{
          let options=field.options;
          if(field.key==="season_id") options=[{value:"",label:"Sem época"},...seasons.map(x=>({value:x.id,label:String(x.name)}))];
          if(field.key==="age_group_id") options=[{value:"",label:"Sem escalão"},...groups.map(x=>({value:x.id,label:String(x.name)}))];
          return <label key={field.key} className={field.type==="textarea"?"admin-field full":"admin-field"}><span>{field.label}{field.required?" *":""}</span>
            {field.type==="textarea" ? <textarea value={form[field.key]||""} onChange={e=>setForm(p=>({...p,[field.key]:e.target.value}))}/> :
            field.type==="select" ? <select required={field.required} value={form[field.key]||""} onChange={e=>setForm(p=>({...p,[field.key]:e.target.value}))}><option value="">Selecionar...</option>{options?.map(o=><option key={o.value} value={o.value}>{o.label}</option>)}</select> :
            <input required={field.required} type={field.type||"text"} placeholder={field.placeholder} value={form[field.key]||""} onChange={e=>setForm(p=>({...p,[field.key]:e.target.value}))}/>}
          </label>;
        })}</div>
        <div className="admin-modal-actions"><button type="button" className="admin-secondary" onClick={()=>setForm({})}>Cancelar</button><button className="admin-primary" disabled={saving}>{saving?"A guardar...":"Guardar"}</button></div>
      </form>
    </div>}
  </main>;
}
