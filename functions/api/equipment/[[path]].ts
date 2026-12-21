import { neon } from "@neondatabase/serverless";
import { createRemoteJWKSet, jwtVerify } from "jose";

interface Env { DATABASE_URL: string }
interface Context { request: Request; env: Env }
const authBase = "https://ep-patient-violet-bh2250ac.neonauth.c-10.eu-central-1.aws.neon.tech/powertogether/auth";
const jwks = createRemoteJWKSet(new URL(authBase + "/.well-known/jwks.json"));
const issuer = new URL(authBase).origin;
const json=(data:unknown,status=200)=>new Response(JSON.stringify(data),{status,headers:{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"}});
export const onRequest=async({request,env}:Context)=>{
  if(!env.DATABASE_URL)return json({error:"A ligação à base de dados não está configurada."},500);
  const authorization=request.headers.get("Authorization")||"";
  if(!authorization.startsWith("Bearer "))return json({error:"Sessão não autenticada."},401);
  let userId:string;
  try{const {payload}=await jwtVerify(authorization.slice(7),jwks,{issuer});if(typeof payload.sub!=="string")return json({error:"Token inválido."},401);userId=payload.sub;}
  catch{return json({error:"Sessão expirada ou inválida. Inicia sessão novamente."},401);}
  const sql=neon(env.DATABASE_URL);
  const accountRows=await sql.query("SELECT role,status,staff_id,read_only FROM public.app_users WHERE user_id=$1::uuid",[userId]);
  if(!accountRows.length||accountRows[0].status!=="approved")return json({error:"A conta não tem acesso aprovado."},403);
  const account=accountRows[0],role=String(account.role),readOnly=Boolean(account.read_only);
  const allowedRoles=["admin","director_general","sports_director","treasurer"];
  if(!allowedRoles.includes(role))return json({error:"Este perfil não tem acesso à Gestão de Equipamentos."},403);
  if(readOnly&&request.method!=="GET")return json({error:"Esta conta tem permissões apenas de leitura."},403);
  const isDirector=role==="sports_director";
  const canApprove=["admin","director_general","sports_director"].includes(role);
  const canManageCatalog=["admin","director_general","treasurer"].includes(role);
  const url=new URL(request.url),parts=url.pathname.split("/").filter(Boolean);
  const resource=parts[2]||"",id=parts[3]||"";
  const scopeFilter=isDirector?" AND (sag.sports_director_id=$1::uuid OR sag.deputy_sports_director_id=$1::uuid)":"";
  const scopeParams=isDirector?[account.staff_id]:[];
  if(isDirector&&!account.staff_id)return json({error:"A conta não está associada a um registo de Diretor Desportivo."},403);
  try{
    if(resource==="catalog"){
      if(request.method==="GET"){
        const rows=isDirector
          ?await sql.query("SELECT ec.*,s.name AS season_name FROM public.equipment_catalog ec JOIN public.seasons s ON s.id=ec.season_id JOIN public.season_age_groups sag ON sag.season_id=ec.season_id WHERE true"+scopeFilter+" GROUP BY ec.id,s.name ORDER BY s.name DESC,ec.name",scopeParams)
          :await sql.query("SELECT ec.*,s.name AS season_name FROM public.equipment_catalog ec JOIN public.seasons s ON s.id=ec.season_id ORDER BY s.name DESC,ec.name");
        const seasons=isDirector?await sql.query("SELECT DISTINCT s.id,s.name,s.status FROM public.seasons s JOIN public.season_age_groups sag ON sag.season_id=s.id WHERE (sag.sports_director_id=$1::uuid OR sag.deputy_sports_director_id=$1::uuid) ORDER BY s.name DESC",[account.staff_id]):await sql.query("SELECT id,name,status FROM public.seasons ORDER BY name DESC");
        return json({items:rows,seasons,can_manage:canManageCatalog});
      }
      if(!canManageCatalog)return json({error:"Só o Administrador, Diretor Geral ou Tesoureiro pode gerir o catálogo."},403);
      if(request.method==="POST"||request.method==="PUT"){
        const body=await request.json() as {season_id?:string;sku?:string;name?:string;category?:string;description?:string;sizes?:string[];unit_price?:number|string;customizable?:boolean;personalization_fields?:string[];active?:boolean};
        const seasonId=String(body.season_id||""),name=String(body.name||"").trim(),price=Number(body.unit_price);
        if(!seasonId||!name||!Number.isFinite(price)||price<0)return json({error:"Indica a época, o nome do artigo e um preço válido."},400);
        const sizes=Array.isArray(body.sizes)?body.sizes.map(x=>String(x).trim()).filter(Boolean):[];
        const fields=Array.isArray(body.personalization_fields)?body.personalization_fields.map(x=>String(x).trim()).filter(Boolean):[];
        if(request.method==="POST"){
          const created=await sql.query("INSERT INTO public.equipment_catalog(season_id,sku,name,category,description,sizes,unit_price,customizable,personalization_fields,active) VALUES($1::uuid,NULLIF($2,''),$3,$4,$5,$6::text[],$7,$8,$9::text[],$10) RETURNING *",[seasonId,String(body.sku||"").trim(),name,String(body.category||"other"),String(body.description||"").trim()||null,sizes,price,Boolean(body.customizable),fields,body.active!==false]);
          return json(created[0],201);
        }
        if(!id)return json({error:"Identificador do artigo em falta."},400);
        const updated=await sql.query("UPDATE public.equipment_catalog SET season_id=$1::uuid,sku=NULLIF($2,''),name=$3,category=$4,description=$5,sizes=$6::text[],unit_price=$7,customizable=$8,personalization_fields=$9::text[],active=$10,updated_at=now() WHERE id=$11::uuid RETURNING *",[seasonId,String(body.sku||"").trim(),name,String(body.category||"other"),String(body.description||"").trim()||null,sizes,price,Boolean(body.customizable),fields,body.active!==false,id]);
        return updated.length?json(updated[0]):json({error:"Artigo não encontrado."},404);
      }
      if(request.method==="DELETE"){
        if(!id)return json({error:"Identificador do artigo em falta."},400);
        const deleted=await sql.query("UPDATE public.equipment_catalog SET active=false,updated_at=now() WHERE id=$1::uuid RETURNING id",[id]);
        return deleted.length?json({success:true}):json({error:"Artigo não encontrado."},404);
      }
      return json({error:"Método não permitido."},405);
    }
    if(resource==="orders"){
      if(request.method==="GET"){
        const rows=await sql.query(`SELECT o.*,a.full_name AS athlete_name,s.name AS season_name,g.name AS age_group_name,creator.name AS created_by_name,approver.name AS approved_by_name,COUNT(oi.id)::int AS item_count,COALESCE(string_agg(oi.item_name||' × '||oi.quantity,', ' ORDER BY oi.item_name),'') AS item_summary FROM public.equipment_orders o JOIN public.athlete_registrations r ON r.id=o.registration_id JOIN public.athletes a ON a.id=r.athlete_id JOIN public.seasons s ON s.id=r.season_id JOIN public.age_groups g ON g.id=r.age_group_id JOIN public.season_age_groups sag ON sag.season_id=r.season_id AND sag.age_group_id=r.age_group_id LEFT JOIN public.equipment_order_items oi ON oi.order_id=o.id LEFT JOIN neon_auth."user" creator ON creator.id=o.created_by_user_id LEFT JOIN neon_auth."user" approver ON approver.id=o.approved_by_user_id WHERE true${scopeFilter} GROUP BY o.id,a.full_name,s.name,g.name,creator.name,approver.name ORDER BY CASE WHEN o.status='pending' THEN 0 ELSE 1 END,o.created_at DESC`,scopeParams);
        const registrations=isDirector
          ?await sql.query("SELECT r.id AS registration_id,r.season_id,r.age_group_id,r.athlete_id,a.full_name AS athlete_name,s.name AS season_name,g.name AS age_group_name,sag.id AS season_age_group_id FROM public.athlete_registrations r JOIN public.athletes a ON a.id=r.athlete_id JOIN public.seasons s ON s.id=r.season_id JOIN public.age_groups g ON g.id=r.age_group_id JOIN public.season_age_groups sag ON sag.season_id=r.season_id AND sag.age_group_id=r.age_group_id WHERE r.status='active' AND a.status='active' AND (sag.sports_director_id=$1::uuid OR sag.deputy_sports_director_id=$1::uuid) ORDER BY s.name DESC,g.name,a.full_name",[account.staff_id])
          :await sql.query("SELECT r.id AS registration_id,r.season_id,r.age_group_id,r.athlete_id,a.full_name AS athlete_name,s.name AS season_name,g.name AS age_group_name,sag.id AS season_age_group_id FROM public.athlete_registrations r JOIN public.athletes a ON a.id=r.athlete_id JOIN public.seasons s ON s.id=r.season_id JOIN public.age_groups g ON g.id=r.age_group_id JOIN public.season_age_groups sag ON sag.season_id=r.season_id AND sag.age_group_id=r.age_group_id WHERE r.status='active' AND a.status='active' ORDER BY s.name DESC,g.name,a.full_name");
        return json({orders:rows,registrations,can_approve:canApprove,can_manage_catalog:canManageCatalog});
      }
      if(request.method==="POST"){
        const body=await request.json() as {registration_id?:string;notes?:string;requested_delivery_date?:string;items?:{catalog_item_id:string;size?:string;quantity:number;personalization?:Record<string,string>}[]};
        const registrationId=String(body.registration_id||""),items=Array.isArray(body.items)?body.items:[];
        if(!registrationId||!items.length)return json({error:"Seleciona a inscrição e pelo menos um artigo."},400);
        if(items.length>30)return json({error:"Um pedido não pode exceder 30 linhas de artigos."},400);
        const reg=isDirector
          ?await sql.query("SELECT r.id,r.season_id,r.age_group_id FROM public.athlete_registrations r JOIN public.season_age_groups sag ON sag.season_id=r.season_id AND sag.age_group_id=r.age_group_id WHERE r.id=$1::uuid AND r.status='active' AND (sag.sports_director_id=$2::uuid OR sag.deputy_sports_director_id=$2::uuid)",[registrationId,account.staff_id])
          :await sql.query("SELECT id,season_id,age_group_id FROM public.athlete_registrations WHERE id=$1::uuid AND status='active'",[registrationId]);
        if(!reg.length)return json({error:"A inscrição não existe ou está fora do teu âmbito."},403);
        const catalogIds=items.map(x=>String(x.catalog_item_id||""));
        const catalog=await sql.query("SELECT id,season_id,name,sizes,unit_price,customizable,personalization_fields FROM public.equipment_catalog WHERE id=ANY($1::uuid[]) AND active=true",[catalogIds]);
        if(catalog.length!==new Set(catalogIds).size)return json({error:"Um ou mais artigos não estão ativos no catálogo."},400);
        const byId=new Map(catalog.map((x:any)=>[String(x.id),x]));
        let total=0;const normalized=items.map(item=>{const product=byId.get(String(item.catalog_item_id)) as any;const quantity=Number(item.quantity);const size=String(item.size||"").trim();if(String(product.season_id)!==String(reg[0].season_id))throw new Error("Os artigos têm de pertencer à época da inscrição.");if(!Number.isInteger(quantity)||quantity<1||quantity>100)throw new Error("A quantidade deve ser um número inteiro entre 1 e 100.");if((product.sizes||[]).length&&!product.sizes.includes(size))throw new Error("Seleciona um tamanho válido para "+product.name+".");if(product.customizable&&Object.keys(item.personalization||{}).some(key=>!(product.personalization_fields||[]).includes(key)))throw new Error("Os campos de personalização não correspondem ao artigo.");const line=Number(product.unit_price)*quantity;total+=line;return {catalog_item_id:product.id,item_name:product.name,size:size||null,quantity,unit_price:product.unit_price,personalization:item.personalization||{},line_total:line};});
        const inserted=await sql.query("INSERT INTO public.equipment_orders(registration_id,status,total_amount,notes,requested_delivery_date,created_by_user_id) VALUES($1::uuid,'pending',$2,$3,$4::date,$5::uuid) RETURNING *",[registrationId,total,String(body.notes||"").trim()||null,body.requested_delivery_date||null,userId]);
        const order=inserted[0];
        for(const item of normalized)await sql.query("INSERT INTO public.equipment_order_items(order_id,catalog_item_id,item_name,size,quantity,unit_price,personalization,line_total) VALUES($1::uuid,$2::uuid,$3,$4,$5,$6,$7::jsonb,$8)",[order.id,item.catalog_item_id,item.item_name,item.size,item.quantity,item.unit_price,JSON.stringify(item.personalization),item.line_total]);
        return json(order,201);
      }
      if(request.method==="PUT"){
        if(!id)return json({error:"Identificador do pedido em falta."},400);
        const body=await request.json() as {action?:string;status?:string;rejection_reason?:string};
        const current=await sql.query("SELECT o.*,r.season_id,r.age_group_id FROM public.equipment_orders o JOIN public.athlete_registrations r ON r.id=o.registration_id JOIN public.season_age_groups sag ON sag.season_id=r.season_id AND sag.age_group_id=r.age_group_id WHERE o.id=$1::uuid"+(isDirector?" AND (sag.sports_director_id=$2::uuid OR sag.deputy_sports_director_id=$2::uuid)":""),isDirector?[id,account.staff_id]:[id]);
        if(!current.length)return json({error:"Pedido não encontrado ou fora do teu âmbito."},404);
        const order=current[0];
        if(body.action==="approve"){
          if(!canApprove)return json({error:"Apenas o Diretor Desportivo, Diretor Geral ou Administrador pode aprovar pedidos."},403);
          if(order.status!=="pending")return json({error:"Só podem ser aprovados pedidos pendentes."},409);
          const created=await sql.query("WITH new_charge AS (INSERT INTO public.financial_charges(registration_id,charge_type,description,amount,status,due_date,notes) VALUES($1::uuid,'equipment',$2,$3,'open',CURRENT_DATE,$4) RETURNING id), updated AS (UPDATE public.equipment_orders SET status='approved',approved_by_user_id=$5::uuid,approved_at=now(),charge_id=(SELECT id FROM new_charge),updated_at=now() WHERE id=$6::uuid AND status='pending' RETURNING *) SELECT updated.*,new_charge.id AS created_charge_id FROM updated CROSS JOIN new_charge",[order.registration_id,"Equipamento · Pedido #"+order.order_number,order.total_amount,"Pedido de equipamento aprovado.",userId,id]);
          return created.length?json(created[0]):json({error:"Não foi possível aprovar o pedido."},409);
        }
        if(body.action==="reject"){
          if(!canApprove)return json({error:"Apenas o Diretor Desportivo, Diretor Geral ou Administrador pode rejeitar pedidos."},403);
          const reason=String(body.rejection_reason||"").trim();if(!reason)return json({error:"Indica o motivo da rejeição."},400);
          const updated=await sql.query("UPDATE public.equipment_orders SET status='rejected',rejection_reason=$2,updated_at=now() WHERE id=$1::uuid AND status='pending' RETURNING *",[id,reason]);
          return updated.length?json(updated[0]):json({error:"Só podem ser rejeitados pedidos pendentes."},409);
        }
        if(body.action==="status"){
          if(!["admin","director_general","sports_director"].includes(role))return json({error:"Não tens permissões para atualizar o estado do pedido."},403);
          const next=String(body.status||"");
          const allowed:Record<string,string[]>={approved:["preparing","cancelled"],preparing:["ready","cancelled"],ready:["delivered","cancelled"]};
          if(!(allowed[String(order.status)]||[]).includes(next))return json({error:"Transição de estado não permitida."},409);
          const updated=await sql.query("UPDATE public.equipment_orders SET status=$2,updated_at=now() WHERE id=$1::uuid RETURNING *",[id,next]);
          return json(updated[0]);
        }
        return json({error:"Ação desconhecida."},400);
      }
      return json({error:"Método não permitido."},405);
    }
    return json({error:"Recurso não encontrado."},404);
  }catch(error){const message=error instanceof Error?error.message:"Erro inesperado.";if(message.includes("duplicate key"))return json({error:"Já existe um artigo com essa referência nesta época."},409);return json({error:message},400);}
};
