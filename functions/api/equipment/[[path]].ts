import { neon } from "@neondatabase/serverless";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { S3Client, PutObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

interface Env { DATABASE_URL: string; AWS_REGION:string; AWS_ENDPOINT_URL_S3:string; AWS_ACCESS_KEY_ID:string; AWS_SECRET_ACCESS_KEY:string }
interface Context { request: Request; env: Env }
const authBase = "https://ep-patient-violet-bh2250ac.neonauth.c-10.eu-central-1.aws.neon.tech/powertogether/auth";
const jwks = createRemoteJWKSet(new URL(authBase + "/.well-known/jwks.json"));
const issuer = new URL(authBase).origin;
const json=(data:unknown,status=200)=>new Response(JSON.stringify(data),{status,headers:{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"}});
export const onRequest=async({request,env}:Context)=>{
  if(!env.DATABASE_URL)return json({error:"A ligação à base de dados não está configurada."},500);
  const authorization=request.headers.get("Authorization")||"";
  if(!authorization.startsWith("Bearer "))return json({error:"Sessão não autenticada."},401);
  let userId:string;let tokenEmail="";
  try{const {payload}=await jwtVerify(authorization.slice(7),jwks,{issuer});if(typeof payload.sub!=="string")return json({error:"Token inválido."},401);userId=payload.sub;tokenEmail=typeof payload.email==="string"?payload.email.trim().toLowerCase():"";}
  catch{return json({error:"Sessão expirada ou inválida. Inicia sessão novamente."},401);}
  const sql=neon(env.DATABASE_URL);
  const accountRows=await sql.query("SELECT role,status,staff_id,athlete_id,read_only FROM public.app_users WHERE user_id=$1::uuid",[userId]);
  if(!accountRows.length||accountRows[0].status!=="approved")return json({error:"A conta não tem acesso aprovado."},403);
  const account=accountRows[0],role=String(account.role),readOnly=Boolean(account.read_only);
  const activeProfile=request.headers.get("X-Active-Profile")||role;
  const isAthlete=activeProfile==="athlete";
  const allowedRoles=["admin","director_general","sports_director","treasurer","athlete","coach"];
  if(!allowedRoles.includes(role))return json({error:"Este perfil não tem acesso à Gestão de Equipamentos."},403);
  if(readOnly&&request.method!=="GET")return json({error:"Esta conta tem permissões apenas de leitura."},403);
  const isDirector=role==="sports_director"&&!isAthlete;
  let athleteId=account.athlete_id?String(account.athlete_id):"";
  if(isAthlete&&!athleteId&&tokenEmail){const matches=await sql.query("SELECT id FROM public.athletes WHERE lower(trim(coalesce(email,'')) )=$1 AND status='active' LIMIT 2",[tokenEmail]);if(matches.length===1)athleteId=String(matches[0].id);else if(matches.length>1)return json({error:"Existem várias fichas de atleta associadas ao email da conta. Contacta a administração."},409);}
  if(isAthlete&&!athleteId)return json({error:"Não foi possível associar esta conta a uma ficha de atleta."},403);
  const canApprove=["admin","director_general","sports_director"].includes(role);
  const canManageCatalog=["admin","director_general","treasurer"].includes(role);
  const canProgress=["admin","director_general","treasurer"].includes(role);
  const url=new URL(request.url),parts=url.pathname.split("/").filter(Boolean);
  const resource=parts[2]||"",id=parts[3]||"";
  const scopeFilter=isDirector?" AND (sag.sports_director_id=$1::uuid OR sag.deputy_sports_director_id=$1::uuid)":"";
  const scopeParams=isDirector?[account.staff_id]:[];
  if(isDirector&&!account.staff_id)return json({error:"A conta não está associada a um registo de Diretor Desportivo."},403);
  
  try{
    await sql.query("ALTER TABLE public.equipment_order_items ADD COLUMN IF NOT EXISTS original_unit_price numeric(12,2), ADD COLUMN IF NOT EXISTS price_adjustment_reason text");
    await sql.query("ALTER TABLE public.equipment_orders ADD COLUMN IF NOT EXISTS price_adjustment_reason text");
    if(resource==="catalog-import"&&request.method==="POST"){
      if(!canManageCatalog)return json({error:"Não tens permissões para importar artigos."},403);
      const body=await request.json() as {rows?:{season?:string;sku?:string;name?:string;category?:string;description?:string;sizes?:string;unit_price?:number|string;customizable?:boolean;personalization_name?:boolean;personalization_number?:boolean;active?:boolean}[]};
      if(!Array.isArray(body.rows)||!body.rows.length)return json({error:"O ficheiro não contém linhas de produtos para importar."},400);
      if(body.rows.length>500)return json({error:"O limite por importação é de 500 produtos."},400);
      const seasonRows=await sql.query("SELECT id,name FROM public.seasons");
      const seasonMap=new Map(seasonRows.map((s:any)=>[String(s.name).trim().toLowerCase(),String(s.id)]));
      const categoryMap:Record<string,string>={"Acessórios":"accessories","Equipamento de jogo":"game_equipment","Fatos de treino":"tracksuits","Treino":"training","Vestuário":"apparel","accessories":"accessories","game_equipment":"game_equipment","tracksuits":"tracksuits","training":"training","apparel":"apparel"};
      const results:{row:number;name:string;status:string;message:string}[]=[];
      for(let index=0;index<body.rows.length;index++){
        const row=body.rows[index],name=String(row.name||"").trim(),seasonName=String(row.season||"").trim(),sku=String(row.sku||"").trim();
        try{
          if(!name)throw new Error("Nome do artigo obrigatório.");
          const seasonId=seasonMap.get(seasonName.toLowerCase());if(!seasonId)throw new Error("Época não encontrada: "+seasonName+".");
          const category=categoryMap[String(row.category||"").trim()];if(!category)throw new Error("Categoria inválida. Utiliza uma das cinco categorias do template.");
          const price=Number(row.unit_price);if(!Number.isFinite(price)||price<0)throw new Error("Preço inválido.");
          const sizes=String(row.sizes||"").split(/[;,]/).map(x=>x.trim()).filter(Boolean);
          const fields:string[]=[];if(row.personalization_name)fields.push("Nome");if(row.personalization_number)fields.push("Número");
          const customizable=fields.length>0;
          const created=await sql.query("INSERT INTO public.equipment_catalog(season_id,sku,name,category,description,sizes,unit_price,customizable,personalization_fields,active) VALUES($1::uuid,NULLIF($2,''),$3,$4,$5,$6::text[],$7,$8,$9::text[],$10) RETURNING id",[seasonId,sku,name,category,String(row.description||"").trim()||null,sizes,price,customizable,fields,row.active!==false]);
          results.push({row:index+2,name,status:"imported",message:"Produto importado."});
        }catch(error){results.push({row:index+2,name,status:"error",message:error instanceof Error?error.message:"Erro ao importar produto."});}
      }
      return json({total:body.rows.length,imported:results.filter(x=>x.status==="imported").length,failed:results.filter(x=>x.status==="error").length,results});
    }
    if(resource==="catalog-image-upload-url"&&request.method==="POST"){
      if(!canManageCatalog)return json({error:"Não tens permissões para carregar imagens do catálogo."},403);
      if(!env.AWS_ACCESS_KEY_ID||!env.AWS_SECRET_ACCESS_KEY||!env.AWS_ENDPOINT_URL_S3||!env.AWS_REGION)return json({error:"O armazenamento de imagens não está configurado."},503);
      const body=await request.json() as {season_id?:string;file_name?:string;content_type?:string};
      if(!body.season_id||!body.file_name||!body.content_type)return json({error:"Faltam dados da imagem."},400);
      if(!["image/jpeg","image/png","image/webp"].includes(body.content_type))return json({error:"Formato não permitido. Utiliza JPG, PNG ou WEBP."},400);
      const season=await sql.query("SELECT id FROM public.seasons WHERE id=$1::uuid",[body.season_id]);
      if(!season.length)return json({error:"Época não encontrada."},404);
      const safeName=body.file_name.normalize("NFKD").replace(/[^a-zA-Z0-9._-]/g,"_").slice(-100);
      const key=`equipment-catalog/${body.season_id}/${crypto.randomUUID()}-${safeName}`;
      const s3=new S3Client({region:env.AWS_REGION,endpoint:env.AWS_ENDPOINT_URL_S3,forcePathStyle:true,credentials:{accessKeyId:env.AWS_ACCESS_KEY_ID,secretAccessKey:env.AWS_SECRET_ACCESS_KEY}});
      const upload_url=await getSignedUrl(s3,new PutObjectCommand({Bucket:"powertogether-documents",Key:key,ContentType:body.content_type}),{expiresIn:300});
      return json({upload_url,file_key:key,headers:{"Content-Type":body.content_type}});
    }
    if(resource==="catalog"){
      if(request.method==="GET"){
        const rows=isDirector
          ?await sql.query("SELECT ec.*,s.name AS season_name FROM public.equipment_catalog ec JOIN public.seasons s ON s.id=ec.season_id JOIN public.season_age_groups sag ON sag.season_id=ec.season_id WHERE true"+scopeFilter+" GROUP BY ec.id,s.name ORDER BY s.name DESC,ec.name",scopeParams)
          :await sql.query("SELECT ec.*,s.name AS season_name FROM public.equipment_catalog ec JOIN public.seasons s ON s.id=ec.season_id ORDER BY s.name DESC,ec.name");
        const seasons=isDirector?await sql.query("SELECT DISTINCT s.id,s.name,s.status FROM public.seasons s JOIN public.season_age_groups sag ON sag.season_id=s.id WHERE (sag.sports_director_id=$1::uuid OR sag.deputy_sports_director_id=$1::uuid) ORDER BY s.name DESC",[account.staff_id]):await sql.query("SELECT id,name,status FROM public.seasons ORDER BY name DESC");
        const items=await Promise.all(rows.map(async(row:any)=>{let image_url:string|null=null;if(row.image_file_key&&env.AWS_ACCESS_KEY_ID&&env.AWS_SECRET_ACCESS_KEY&&env.AWS_ENDPOINT_URL_S3&&env.AWS_REGION){const s3=new S3Client({region:env.AWS_REGION,endpoint:env.AWS_ENDPOINT_URL_S3,forcePathStyle:true,credentials:{accessKeyId:env.AWS_ACCESS_KEY_ID,secretAccessKey:env.AWS_SECRET_ACCESS_KEY}});image_url=await getSignedUrl(s3,new GetObjectCommand({Bucket:"powertogether-documents",Key:String(row.image_file_key)}),{expiresIn:3600});}return {...row,image_url};}));
        return json({items,seasons,can_manage:canManageCatalog});
      }
      if(!canManageCatalog)return json({error:"Só o Administrador, Diretor Geral ou Tesoureiro pode gerir o catálogo."},403);
      if(request.method==="POST"||request.method==="PUT"){
        const body=await request.json() as {season_id?:string;sku?:string;name?:string;category?:string;description?:string;sizes?:string[];unit_price?:number|string;customizable?:boolean;personalization_fields?:string[];active?:boolean;image_file_key?:string|null};
        const seasonId=String(body.season_id||""),name=String(body.name||"").trim(),price=Number(body.unit_price);
        if(!seasonId||!name||!Number.isFinite(price)||price<0)return json({error:"Indica a época, o nome do artigo e um preço válido."},400);
        const sizes=Array.isArray(body.sizes)?body.sizes.map(x=>String(x).trim()).filter(Boolean):[];
        const fields=Array.isArray(body.personalization_fields)?body.personalization_fields.map(x=>String(x).trim()).filter(Boolean):[];
        if(request.method==="POST"){
          const created=await sql.query("INSERT INTO public.equipment_catalog(season_id,sku,name,category,description,sizes,unit_price,customizable,personalization_fields,active,image_file_key) VALUES($1::uuid,NULLIF($2,''),$3,$4,$5,$6::text[],$7,$8,$9::text[],$10,$11) RETURNING *",[seasonId,String(body.sku||"").trim(),name,String(body.category||"other"),String(body.description||"").trim()||null,sizes,price,Boolean(body.customizable),fields,body.active!==false,body.image_file_key||null]);
          return json(created[0],201);
        }
        if(!id)return json({error:"Identificador do artigo em falta."},400);
        const updated=await sql.query("UPDATE public.equipment_catalog SET season_id=$1::uuid,sku=NULLIF($2,''),name=$3,category=$4,description=$5,sizes=$6::text[],unit_price=$7,customizable=$8,personalization_fields=$9::text[],active=$10,image_file_key=$11,updated_at=now() WHERE id=$12::uuid RETURNING *",[seasonId,String(body.sku||"").trim(),name,String(body.category||"other"),String(body.description||"").trim()||null,sizes,price,Boolean(body.customizable),fields,body.active!==false,body.image_file_key||null,id]);
        return updated.length?json(updated[0]):json({error:"Artigo não encontrado."},404);
      }
      if(request.method==="DELETE"){
        if(!id)return json({error:"Identificador do artigo em falta."},400);
        const deleted=await sql.query("UPDATE public.equipment_catalog SET active=false,updated_at=now() WHERE id=$1::uuid RETURNING id",[id]);
        return deleted.length?json({success:true}):json({error:"Artigo não encontrado."},404);
      }
      return json({error:"Método não permitido."},405);
    }
    if(resource==="purchase-orders"){
      if(!canProgress)return json({error:"Não tens permissões para gerir encomendas."},403);
      if(request.method==="GET"&&!id){
        const rows=await sql.query("SELECT po.*,u.name AS created_by_name,COUNT(o.id)::int AS request_count,COUNT(o.id) FILTER(WHERE o.satisfied_at IS NOT NULL)::int AS satisfied_count,COALESCE(string_agg('#'||o.order_number||' · '||a.full_name,', ' ORDER BY o.created_at,o.order_number),'') AS requests FROM public.equipment_purchase_orders po LEFT JOIN public.equipment_orders o ON o.purchase_order_id=po.id LEFT JOIN public.athlete_registrations r ON r.id=o.registration_id LEFT JOIN public.athletes a ON a.id=r.athlete_id LEFT JOIN neon_auth.\"user\" u ON u.id=po.created_by_user_id GROUP BY po.id,u.name ORDER BY po.created_at DESC");
        return json({purchase_orders:rows});
      }
      if(request.method==="GET"&&id){
        const head=await sql.query("SELECT * FROM public.equipment_purchase_orders WHERE id=$1::uuid",[id]);
        if(!head.length)return json({error:"Encomenda não encontrada."},404);
        const requests=await sql.query("SELECT o.id,o.order_number,o.status,o.total_amount,o.created_at,o.satisfied_at,a.full_name AS athlete_name,s.name AS season_name,g.name AS age_group_name,COALESCE(json_agg(json_build_object('id',oi.id,'item_name',oi.item_name,'reference',ec.sku,'size',oi.size,'quantity',oi.quantity,'received_quantity',oi.received_quantity,'delivered_quantity',oi.delivered_quantity,'delivered_at',oi.delivered_at,'unit_price',oi.unit_price,'line_total',oi.line_total,'price_adjustment_reason',oi.price_adjustment_reason,'original_unit_price',oi.original_unit_price,'personalization',oi.personalization) ORDER BY oi.created_at,oi.id) FILTER(WHERE oi.id IS NOT NULL),'[]'::json) AS items FROM public.equipment_orders o JOIN public.athlete_registrations r ON r.id=o.registration_id JOIN public.athletes a ON a.id=r.athlete_id JOIN public.seasons s ON s.id=r.season_id JOIN public.age_groups g ON g.id=r.age_group_id LEFT JOIN public.equipment_order_items oi ON oi.order_id=o.id LEFT JOIN public.equipment_catalog ec ON ec.id=oi.catalog_item_id WHERE o.purchase_order_id=$1::uuid GROUP BY o.id,a.full_name,s.name,g.name ORDER BY o.created_at,o.order_number",[id]);
        return json({purchase_order:head[0],orders:requests});
      }
      if(request.method==="POST"){
        const body=await request.json() as {order_ids?:string[]};
        const ids=Array.isArray(body.order_ids)?[...new Set(body.order_ids.map(String))]:[];
        if(!ids.length)return json({error:"Seleciona pelo menos um pedido aprovado."},400);
        const selected=await sql.query("SELECT id,status,total_amount,purchase_order_id,created_at FROM public.equipment_orders WHERE id=ANY($1::uuid[]) ORDER BY created_at,order_number FOR UPDATE",[ids]);
        if(selected.length!==ids.length)return json({error:"Um ou mais pedidos não foram encontrados."},404);
        if(selected.some((o:any)=>o.status!=="approved"||o.purchase_order_id))return json({error:"Só podem ser incluídos pedidos aprovados e ainda não encomendados."},409);
        const total=selected.reduce((sum:number,o:any)=>sum+Number(o.total_amount||0),0);
        const created=await sql.query("INSERT INTO public.equipment_purchase_orders(created_by_user_id,status,total_amount) VALUES($1::uuid,'created',$2) RETURNING *",[userId,total]);
        const purchase=created[0],orderedIds=selected.map((o:any)=>o.id);
        await sql.query("UPDATE public.equipment_orders SET status='ordered',purchase_order_id=$1::uuid,updated_at=now() WHERE id=ANY($2::uuid[]) AND status='approved'",[purchase.id,orderedIds]);
        return json({...purchase,request_count:ids.length,order_ids:orderedIds},201);
      }
      if(request.method==="PUT"&&id){
        const body=await request.json() as {action?:string;order_ids?:string[];items?:{item_id:string;quantity:number}[]};
        const head=await sql.query("SELECT * FROM public.equipment_purchase_orders WHERE id=$1::uuid FOR UPDATE",[id]);
        if(!head.length)return json({error:"Encomenda não encontrada."},404);
        const purchase=head[0];
        if(body.action==="send"){
          if(purchase.status!=="created")return json({error:"Só é possível enviar ao fornecedor uma encomenda no estado Gerada."},409);
          const updated=await sql.query("UPDATE public.equipment_purchase_orders SET status='sent',supplier_sent_at=now(),updated_at=now() WHERE id=$1::uuid RETURNING *",[id]);
          return json(updated[0]);
        }
        if(body.action==="receive"){
          if(!["sent","partially_received"].includes(String(purchase.status)))return json({error:"Só é possível registar receções de encomendas enviadas ao fornecedor."},409);
          const items=Array.isArray(body.items)?body.items:[];
          const valid=items.filter(x=>x&&typeof x.item_id==="string"&&Number.isInteger(Number(x.quantity))&&Number(x.quantity)>0);
          if(!valid.length)return json({error:"Indica as quantidades recebidas por artigo."},400);
          const receiptEntries:any[]=[];
          for(const entry of valid){
            const rows=await sql.query("SELECT oi.id,oi.order_id,oi.quantity,oi.received_quantity FROM public.equipment_order_items oi JOIN public.equipment_orders o ON o.id=oi.order_id WHERE oi.id=$1::uuid AND o.purchase_order_id=$2::uuid FOR UPDATE",[entry.item_id,id]);
            if(!rows.length)return json({error:"Um dos artigos não pertence a esta encomenda."},409);
            const remaining=Number(rows[0].quantity)-Number(rows[0].received_quantity);
            if(Number(entry.quantity)>remaining)return json({error:"A quantidade recebida excede a quantidade ainda pendente."},409);
            receiptEntries.push({id:entry.item_id,quantity:Number(entry.quantity)});
          }
          for(const entry of receiptEntries){
            await sql.query("UPDATE public.equipment_order_items SET received_quantity=received_quantity+$2,received_at=CASE WHEN received_quantity+$2=quantity THEN now() ELSE received_at END,received_by_user_id=$3::uuid WHERE id=$1::uuid",[entry.id,entry.quantity,userId]);
          }
          await sql.query("UPDATE public.equipment_orders o SET satisfied_at=CASE WHEN NOT EXISTS(SELECT 1 FROM public.equipment_order_items oi WHERE oi.order_id=o.id AND oi.received_quantity<oi.quantity) THEN COALESCE(o.satisfied_at,now()) ELSE NULL END,satisfied_by_user_id=CASE WHEN NOT EXISTS(SELECT 1 FROM public.equipment_order_items oi WHERE oi.order_id=o.id AND oi.received_quantity<oi.quantity) THEN $2::uuid ELSE NULL END,status=CASE WHEN NOT EXISTS(SELECT 1 FROM public.equipment_order_items oi WHERE oi.order_id=o.id AND oi.received_quantity<oi.quantity) THEN 'ready' WHEN EXISTS(SELECT 1 FROM public.equipment_order_items oi WHERE oi.order_id=o.id AND oi.received_quantity>0) THEN 'partially_ready' ELSE 'ordered' END,updated_at=now() WHERE o.purchase_order_id=$1::uuid",[id,userId]);
          const counts=await sql.query("SELECT COUNT(*)::int AS total_items,COALESCE(SUM(quantity),0)::int AS total_quantity,COALESCE(SUM(received_quantity),0)::int AS received_quantity,COUNT(*) FILTER(WHERE received_quantity>=quantity)::int AS completed_items FROM public.equipment_order_items oi JOIN public.equipment_orders o ON o.id=oi.order_id WHERE o.purchase_order_id=$1::uuid",[id]);
          const complete=Number(counts[0].received_quantity)>=Number(counts[0].total_quantity);
          const updated=await sql.query("UPDATE public.equipment_purchase_orders SET status=$2,received_at=CASE WHEN $2='received' THEN COALESCE(received_at,now()) ELSE NULL END,updated_at=now() WHERE id=$1::uuid RETURNING *",[id,complete?"received":"partially_received"]);
          return json({purchase_order:updated[0],...counts[0]});
        }
        return json({error:"Ação de encomenda inválida."},400);
      }
      return json({error:"Método não permitido."},405);
    }
    if(resource==="orders"){
      if(request.method==="GET"){
        const rows=await sql.query(`SELECT o.*,r.athlete_id AS owner_athlete_id,a.full_name AS athlete_name,s.name AS season_name,g.name AS age_group_name,creator.name AS created_by_name,approver.name AS approved_by_name,delivery_user.name AS delivered_by_name,COUNT(oi.id)::int AS item_count,COALESCE(string_agg(oi.item_name||' × '||oi.quantity,', ' ORDER BY oi.item_name),'') AS item_summary,COALESCE(json_agg(json_build_object('id',oi.id,'catalog_item_id',oi.catalog_item_id,'item_name',oi.item_name,'size',oi.size,'quantity',oi.quantity,'received_quantity',oi.received_quantity,'delivered_quantity',oi.delivered_quantity,'delivered_at',oi.delivered_at,'unit_price',oi.unit_price,'original_unit_price',oi.original_unit_price,'line_total',oi.line_total,'personalization',oi.personalization) ORDER BY oi.item_name) FILTER(WHERE oi.id IS NOT NULL),'[]'::json) AS items FROM public.equipment_orders o JOIN public.athlete_registrations r ON r.id=o.registration_id JOIN public.athletes a ON a.id=r.athlete_id JOIN public.seasons s ON s.id=r.season_id JOIN public.age_groups g ON g.id=r.age_group_id JOIN public.season_age_groups sag ON sag.season_id=r.season_id AND sag.age_group_id=r.age_group_id LEFT JOIN public.equipment_order_items oi ON oi.order_id=o.id LEFT JOIN neon_auth."user" creator ON creator.id=o.created_by_user_id LEFT JOIN neon_auth."user" approver ON approver.id=o.approved_by_user_id LEFT JOIN neon_auth."user" delivery_user ON delivery_user.id=o.delivered_by_user_id WHERE true${scopeFilter} GROUP BY o.id,r.athlete_id,a.full_name,s.name,g.name,creator.name,approver.name,delivery_user.name ORDER BY CASE WHEN o.status='pending' THEN 0 ELSE 1 END,o.created_at DESC`,scopeParams);
        const registrations=isDirector
          ?await sql.query("SELECT r.id AS registration_id,r.season_id,r.age_group_id,r.athlete_id,a.full_name AS athlete_name,s.name AS season_name,g.name AS age_group_name,sag.id AS season_age_group_id FROM public.athlete_registrations r JOIN public.athletes a ON a.id=r.athlete_id JOIN public.seasons s ON s.id=r.season_id JOIN public.age_groups g ON g.id=r.age_group_id JOIN public.season_age_groups sag ON sag.season_id=r.season_id AND sag.age_group_id=r.age_group_id WHERE r.status='active' AND a.status='active' AND (sag.sports_director_id=$1::uuid OR sag.deputy_sports_director_id=$1::uuid) ORDER BY s.name DESC,g.name,a.full_name",[account.staff_id])
          :await sql.query("SELECT r.id AS registration_id,r.season_id,r.age_group_id,r.athlete_id,a.full_name AS athlete_name,s.name AS season_name,g.name AS age_group_name,sag.id AS season_age_group_id FROM public.athlete_registrations r JOIN public.athletes a ON a.id=r.athlete_id JOIN public.seasons s ON s.id=r.season_id JOIN public.age_groups g ON g.id=r.age_group_id JOIN public.season_age_groups sag ON sag.season_id=r.season_id AND sag.age_group_id=r.age_group_id WHERE r.status='active' AND a.status='active' ORDER BY s.name DESC,g.name,a.full_name");
        return json({orders:isAthlete?rows.filter((o:any)=>String(o.owner_athlete_id)===athleteId):rows,registrations:isAthlete?registrations.filter((r:any)=>String(r.athlete_id)===athleteId):registrations,can_approve:canApprove,can_manage_catalog:canManageCatalog});
      }
      if(request.method==="POST"){
        const body=await request.json() as {registration_id?:string;notes?:string;requested_delivery_date?:string;items?:{catalog_item_id:string;size?:string;quantity:number;personalization?:Record<string,string>}[]};
        const registrationId=String(body.registration_id||""),items=Array.isArray(body.items)?body.items:[];
        if(!registrationId||!items.length)return json({error:"Seleciona a inscrição e pelo menos um artigo."},400);
        if(items.length>30)return json({error:"Um pedido não pode exceder 30 linhas de artigos."},400);
        const reg=isDirector
          ?await sql.query("SELECT r.id,r.season_id,r.age_group_id FROM public.athlete_registrations r JOIN public.season_age_groups sag ON sag.season_id=r.season_id AND sag.age_group_id=r.age_group_id WHERE r.id=$1::uuid AND r.status='active' AND (sag.sports_director_id=$2::uuid OR sag.deputy_sports_director_id=$2::uuid)",[registrationId,account.staff_id])
          :isAthlete?await sql.query("SELECT id,season_id,age_group_id FROM public.athlete_registrations WHERE id=$1::uuid AND athlete_id=$2::uuid AND status='active'",[registrationId,athleteId]):await sql.query("SELECT id,season_id,age_group_id FROM public.athlete_registrations WHERE id=$1::uuid AND status='active'",[registrationId]);
        if(!reg.length)return json({error:"A inscrição não existe ou está fora do teu âmbito."},403);
        const catalogIds=items.map(x=>String(x.catalog_item_id||""));
        const catalog=await sql.query("SELECT id,season_id,name,sizes,unit_price,customizable,personalization_fields FROM public.equipment_catalog WHERE id=ANY($1::uuid[]) AND active=true",[catalogIds]);
        if(catalog.length!==new Set(catalogIds).size)return json({error:"Um ou mais artigos não estão ativos no catálogo."},400);
        const byId=new Map(catalog.map((x:any)=>[String(x.id),x]));
        let total=0;const normalized=items.map(item=>{const product=byId.get(String(item.catalog_item_id)) as any;const quantity=Number(item.quantity);const size=String(item.size||"").trim();if(String(product.season_id)!==String(reg[0].season_id))throw new Error("Os artigos têm de pertencer à época da inscrição.");if(!Number.isInteger(quantity)||quantity<1||quantity>100)throw new Error("A quantidade deve ser um número inteiro entre 1 e 100.");if((product.sizes||[]).length&&!product.sizes.includes(size))throw new Error("Seleciona um tamanho válido para "+product.name+".");if(product.customizable&&Object.keys(item.personalization||{}).some(key=>!(product.personalization_fields||[]).includes(key)))throw new Error("Os campos de personalização não correspondem ao artigo.");const line=Number(product.unit_price)*quantity;total+=line;return {catalog_item_id:product.id,item_name:product.name,size:size||null,quantity,unit_price:product.unit_price,personalization:item.personalization||{},line_total:line};});
        const initialStatus=role==="treasurer"?"approved":"pending";
        const inserted=await sql.query("INSERT INTO public.equipment_orders(registration_id,status,total_amount,notes,requested_delivery_date,created_by_user_id,approved_by_user_id,approved_at) VALUES($1::uuid,$2,$3,$4,NULL,$5::uuid,CASE WHEN $2='approved' THEN $5::uuid ELSE NULL END,CASE WHEN $2='approved' THEN now() ELSE NULL END) RETURNING *",[registrationId,initialStatus,total,String(body.notes||"").trim()||null,userId]);
        if(initialStatus==="approved"){const charge=await sql.query("INSERT INTO public.financial_charges(registration_id,charge_type,description,amount,status,due_date,notes) VALUES($1::uuid,'equipment',$2,$3,'open',CURRENT_DATE,$4) RETURNING id",[registrationId,"Equipamento · Pedido #"+inserted[0].order_number,total,"Pedido de equipamento aprovado automaticamente pelo Tesoureiro."]);await sql.query("UPDATE public.equipment_orders SET charge_id=$1::uuid WHERE id=$2::uuid",[charge[0].id,inserted[0].id]);inserted[0].charge_id=charge[0].id;}
        const order=inserted[0];
        for(const item of normalized)await sql.query("INSERT INTO public.equipment_order_items(order_id,catalog_item_id,item_name,size,quantity,unit_price,personalization,line_total) VALUES($1::uuid,$2::uuid,$3,$4,$5,$6,$7::jsonb,$8)",[order.id,item.catalog_item_id,item.item_name,item.size,item.quantity,item.unit_price,JSON.stringify(item.personalization),item.line_total]);
        return json(order,201);
      }
      if(request.method==="PUT"){
        if(!id)return json({error:"Identificador do pedido em falta."},400);
        const body=await request.json() as {action?:string;status?:string;item_ids?:string[];rejection_reason?:string;cancellation_reason?:string;due_date?:string;registration_id?:string;notes?:string;price_adjustment_reason?:string;items?:{catalog_item_id:string;size?:string;quantity:number;personalization?:Record<string,string>}[]};
        const current=await sql.query("SELECT o.*,r.season_id,r.age_group_id,r.athlete_id FROM public.equipment_orders o JOIN public.athlete_registrations r ON r.id=o.registration_id JOIN public.season_age_groups sag ON sag.season_id=r.season_id AND sag.age_group_id=r.age_group_id WHERE o.id=$1::uuid"+(isDirector?" AND (sag.sports_director_id=$2::uuid OR sag.deputy_sports_director_id=$2::uuid)":""),isDirector?[id,account.staff_id]:[id]);
        if(!current.length)return json({error:"Pedido não encontrado ou fora do teu âmbito."},404);
        const order=current[0];
        if(body.action==="edit"){
          if(!isDirector)return json({error:"Apenas o Diretor Desportivo pode editar pedidos de atletas."},403);
          if(order.status!=="pending")return json({error:"Só é possível editar pedidos que ainda estejam pendentes."},409);
          const items=Array.isArray(body.items)?body.items:[];
          if(!items.length||items.length>30)return json({error:"O pedido deve conter entre 1 e 30 linhas de artigos."},400);
          if(String(body.registration_id||order.registration_id)!==String(order.registration_id))return json({error:"Não é possível alterar o atleta associado ao pedido."},400);
          const catalogIds=items.map(x=>String(x.catalog_item_id||""));
          const catalog=await sql.query("SELECT id,season_id,name,sizes,unit_price,customizable,personalization_fields FROM public.equipment_catalog WHERE id=ANY($1::uuid[]) AND active=true",[catalogIds]);
          if(catalog.length!==new Set(catalogIds).size)return json({error:"Um ou mais artigos não estão ativos no catálogo."},400);
          const byId=new Map(catalog.map((x:any)=>[String(x.id),x]));let total=0;
          await sql.query("ALTER TABLE public.equipment_order_items ADD COLUMN IF NOT EXISTS original_unit_price numeric(12,2), ADD COLUMN IF NOT EXISTS price_adjustment_reason text");
          const normalized=items.map(item=>{const product=byId.get(String(item.catalog_item_id)) as any;const quantity=Number(item.quantity);const size=String(item.size||"").trim();if(String(product.season_id)!==String(order.season_id))throw new Error("Os artigos têm de pertencer à época da inscrição.");if(!Number.isInteger(quantity)||quantity<1||quantity>100)throw new Error("A quantidade deve ser um número inteiro entre 1 e 100.");if((product.sizes||[]).length&&!product.sizes.includes(size))throw new Error("Seleciona um tamanho válido para "+product.name+".");if(product.customizable&&Object.keys(item.personalization||{}).some(key=>!(product.personalization_fields||[]).includes(key)))throw new Error("Os campos de personalização não correspondem ao artigo.");const unitPrice=Number(item.unit_price??product.unit_price);if(!Number.isFinite(unitPrice)||unitPrice<0)throw new Error("O preço unitário deve ser um valor válido, igual ou superior a zero.");const changed=Math.abs(unitPrice-Number(product.unit_price))>0.0001;const line=unitPrice*quantity;total+=line;return {catalog_item_id:product.id,item_name:product.name,size:size||null,quantity,unit_price:unitPrice,original_unit_price:changed?product.unit_price:null,personalization:item.personalization||{},line_total:line};});
          const hasPriceChanges=normalized.some(line=>line.original_unit_price!==null);const priceReason=String(body.price_adjustment_reason||"").trim();if(hasPriceChanges&&!priceReason)throw new Error("Indica uma justificação para a alteração de preço do pedido.");
          await sql.query("DELETE FROM public.equipment_order_items WHERE order_id=$1::uuid",[id]);
          for(const line of normalized)await sql.query("INSERT INTO public.equipment_order_items(order_id,catalog_item_id,item_name,size,quantity,received_quantity,delivered_quantity,unit_price,original_unit_price,line_total,personalization) VALUES($1::uuid,$2::uuid,$3,$4,$5,0,0,$6,$7,$8,$9::jsonb)",[id,line.catalog_item_id,line.item_name,line.size,line.quantity,line.unit_price,line.original_unit_price,line.line_total,JSON.stringify(line.personalization)]);
          const updated=await sql.query("UPDATE public.equipment_orders SET total_amount=$2,notes=$3,price_adjustment_reason=$4,updated_at=now() WHERE id=$1::uuid AND status='pending' RETURNING *",[id,total,String(body.notes||"").trim()||null,hasPriceChanges?priceReason:null]);
          return updated.length?json(updated[0]):json({error:"Não foi possível guardar as alterações."},409);
        }
        if(body.action==="deliver"){
          if(!isAthlete&&role!=="treasurer")return json({error:"Só o atleta associado ao pedido ou o Tesoureiro pode confirmar a entrega."},403);
          if(isAthlete&&String(order.athlete_id||"")!==String(account.athlete_id))return json({error:"Só podes confirmar a entrega dos teus próprios pedidos."},403);
          if(order.status!=="ready")return json({error:"Só é possível confirmar a entrega de pedidos totalmente prontos para entrega."},409);
          await sql.query("UPDATE public.equipment_order_items SET delivered_quantity=received_quantity,delivered_at=now(),delivered_by_user_id=$2::uuid WHERE order_id=$1::uuid AND received_quantity>delivered_quantity",[id,userId]);
          const updated=await sql.query("UPDATE public.equipment_orders SET status='delivered',delivered_at=now(),delivered_by_user_id=$2::uuid,updated_at=now() WHERE id=$1::uuid AND status='ready' RETURNING *",[id,userId]);
          return updated.length?json(updated[0]):json({error:"O pedido já não está disponível para confirmação de entrega."},409);
        }
        if(body.action==="deliver_partial"){
          if(!isAthlete&&role!=="treasurer")return json({error:"Só o atleta associado ao pedido ou o Tesoureiro pode confirmar a entrega."},403);
          if(isAthlete&&String(order.athlete_id||"")!==String(account.athlete_id))return json({error:"Só podes confirmar a entrega dos teus próprios pedidos."},403);
          if(order.status!=="partially_ready")return json({error:"O pedido já não está parcialmente pronto para entrega."},409);
          const ids=Array.isArray(body.item_ids)?[...new Set(body.item_ids.map(String))]:[];
          if(!ids.length)return json({error:"Seleciona pelo menos um artigo recebido para confirmar a entrega."},400);
          const rows=await sql.query("SELECT id,received_quantity,delivered_quantity FROM public.equipment_order_items WHERE order_id=$1::uuid AND id=ANY($2::uuid[]) FOR UPDATE",[id,ids]);
          if(rows.length!==ids.length||rows.some((x:any)=>Number(x.received_quantity)<=Number(x.delivered_quantity)))return json({error:"Só podes confirmar artigos com quantidades recebidas ainda não entregues."},409);
          await sql.query("UPDATE public.equipment_order_items SET delivered_quantity=received_quantity,delivered_at=now(),delivered_by_user_id=$3::uuid WHERE order_id=$1::uuid AND id=ANY($2::uuid[])",[id,ids,userId]);
          const counts=await sql.query("SELECT COUNT(*) FILTER(WHERE delivered_quantity<quantity)::int AS pending FROM public.equipment_order_items WHERE order_id=$1::uuid",[id]);
          if(Number(counts[0].pending)===0)await sql.query("UPDATE public.equipment_orders SET status='delivered',delivered_at=now(),delivered_by_user_id=$2::uuid,updated_at=now() WHERE id=$1::uuid",[id,userId]);
          else await sql.query("UPDATE public.equipment_orders SET partially_delivered_at=now(),updated_at=now() WHERE id=$1::uuid",[id]);
          return json({success:true,delivered_items:ids.length,fully_delivered:Number(counts[0].pending)===0});
        }
        if(body.action==="approve"){
          if(!canApprove)return json({error:"Apenas o Diretor Desportivo, Diretor Geral ou Administrador pode aprovar pedidos."},403);
          if(order.status!=="pending")return json({error:"Só podem ser aprovados pedidos pendentes."},409);
          const dueDate=String(body.due_date||"");
          if(!/^\d{4}-\d{2}-\d{2}$/.test(dueDate)||!Number.isFinite(Date.parse(dueDate+"T00:00:00Z")))return json({error:"Indica uma data de vencimento válida para a cobrança."},400);
          const created=await sql.query("WITH new_charge AS (INSERT INTO public.financial_charges(registration_id,charge_type,description,amount,status,due_date,notes) VALUES($1::uuid,'equipment',$2,$3,'open',$4::date,$5) RETURNING id), updated AS (UPDATE public.equipment_orders SET status='approved',approved_by_user_id=$6::uuid,approved_at=now(),charge_id=(SELECT id FROM new_charge),updated_at=now() WHERE id=$7::uuid AND status='pending' RETURNING *) SELECT updated.*,new_charge.id AS created_charge_id FROM updated CROSS JOIN new_charge",[order.registration_id,"Equipamento · Pedido #"+order.order_number,order.total_amount,dueDate,"Pedido de equipamento aprovado.",userId,id]);
          return created.length?json(created[0]):json({error:"Não foi possível aprovar o pedido."},409);
        }
        if(body.action==="cancel"){
          if(["ordered","ready"].includes(String(order.status)))return json({error:"O pedido já foi encomendado e não pode ser cancelado."},409);
          if(!["pending","approved"].includes(String(order.status)))return json({error:"Este pedido não pode ser cancelado."},409);
          const reason=String(body.cancellation_reason||"").trim();if(!reason)return json({error:"Indica o motivo do cancelamento."},400);
          const updated=await sql.query("UPDATE public.equipment_orders SET status=$2,cancellation_reason=$3,updated_at=now() WHERE id=$1::uuid RETURNING *",[id,"cancelled",reason]);
          if(updated.length&&order.charge_id)await sql.query("UPDATE public.financial_charges SET status=$2 WHERE id=$1::uuid AND status NOT IN ($3,$4)",[order.charge_id,"cancelled","paid","cancelled"]);
          return updated.length?json(updated[0]):json({error:"Não foi possível cancelar o pedido."},409);
        }
        if(body.action==="reject"){
          if(isDirector)return json({error:"O Diretor Desportivo apenas pode criar e aprovar pedidos."},403);
          if(!canApprove)return json({error:"Apenas o Diretor Desportivo, Diretor Geral ou Administrador pode rejeitar pedidos."},403);
          const reason=String(body.rejection_reason||"").trim();if(!reason)return json({error:"Indica o motivo da rejeição."},400);
          const updated=await sql.query("UPDATE public.equipment_orders SET status='rejected',rejection_reason=$2,updated_at=now() WHERE id=$1::uuid AND status='pending' RETURNING *",[id,reason]);
          return updated.length?json(updated[0]):json({error:"Só podem ser rejeitados pedidos pendentes."},409);
        }
        if(body.action==="status"){
          if(!canProgress)return json({error:"Não tens permissões para atualizar o estado do pedido."},403);
          const next=String(body.status||"");
          const allowed:Record<string,string[]>={pending:["cancelled"],approved:["ordered","cancelled"],ordered:["ready"],ready:[]};
          if(!(allowed[String(order.status)]||[]).includes(next))return json({error:"Transição de estado não permitida."},409);
          const updated=await sql.query("UPDATE public.equipment_orders SET status=$2,updated_at=now() WHERE id=$1::uuid RETURNING *",[id,next]);
          return json(updated[0]);
        }
        return json({error:"Ação desconhecida."},400);
      }
      return json({error:"Método não permitido."},405);
    }
    if(resource==="power-stock"){
      if(request.method==="GET"){
        if(!["admin","director_general","treasurer","sports_director"].includes(role))return json({error:"Sem permissões."},403);
        const rows=await sql.query("SELECT * FROM public.power_equipment_stock ORDER BY name,size,jersey_number");
        const assignments=await sql.query("SELECT a.*,s.name AS season_name,g.name AS age_group_name,concat_ws(' ',st.first_name,st.last_name) AS director_name,p.name AS stock_name,p.size,p.personalized,p.jersey_number FROM public.power_equipment_assignments a JOIN public.seasons s ON s.id=a.season_id JOIN public.age_groups g ON g.id=a.age_group_id JOIN public.power_equipment_stock p ON p.id=a.stock_id LEFT JOIN public.staff st ON st.id=a.sports_director_id WHERE ($1::boolean=false OR EXISTS (SELECT 1 FROM public.season_age_groups sag WHERE sag.season_id=a.season_id AND sag.age_group_id=a.age_group_id AND (sag.sports_director_id=$2::uuid OR sag.deputy_sports_director_id=$2::uuid))) ORDER BY a.created_at DESC",[role==="sports_director",account.staff_id||null]);
        const assignment_options=await sql.query("SELECT sag.season_id,sag.age_group_id,g.name AS age_group_name,sag.sports_director_id,concat_ws(' ',st.first_name,st.last_name) AS director_name FROM public.season_age_groups sag JOIN public.age_groups g ON g.id=sag.age_group_id LEFT JOIN public.staff st ON st.id=sag.sports_director_id WHERE ($1::boolean=false OR sag.sports_director_id=$2::uuid OR sag.deputy_sports_director_id=$2::uuid) ORDER BY sag.season_id,g.name",[role==="sports_director",account.staff_id||null]);
        return json({stock:rows,assignments,assignment_options});
      }
      if(request.method==="POST"){
        const body=await request.json() as any;
        if(["admin","director_general","treasurer"].includes(role)&&body.action==="import"){
          const rows=Array.isArray(body.rows)?body.rows:[];
          if(!rows.length||rows.length>500)return json({error:"O ficheiro deve conter entre 1 e 500 linhas."},400);
          const categories=["Acessórios","Equipamento de jogo","Fatos de treino","Treino","Vestuário"];
          const results:any[]=[];let imported=0;
          for(let index=0;index<rows.length;index++){
            const item=rows[index]||{},name=String(item.name||"").trim(),category=String(item.category||"").trim(),size=String(item.size||"").trim(),quantity=Number(item.quantity),unitValue=Number(item.unit_value),personalized=Boolean(item.personalized),number=String(item.jersey_number||"").trim();
            const row=Number(item.row)||index+2;
            if(!name||!categories.includes(category)||!Number.isInteger(quantity)||quantity<1||!Number.isFinite(unitValue)||unitValue<0||(personalized&&!number)){results.push({row,success:false,message:"Verifica equipamento, categoria, quantidade, valor e número."});continue;}
            try{
              const saved=await sql.query("INSERT INTO public.power_equipment_stock(name,category,size,unit_value,personalized,jersey_number,total_quantity,available_quantity,created_by) VALUES($1,$2,$3,$4,$5,NULLIF($6,''),$7,$7,$8::uuid) RETURNING id",[name,category,size,unitValue,personalized,number,quantity,userId]);
              await sql.query("INSERT INTO public.power_equipment_movements(stock_id,movement_type,quantity,performed_by) VALUES($1::uuid,'stock_entry',$2,$3::uuid)",[saved[0].id,quantity,userId]);
              imported++;results.push({row,success:true});
            }catch(err){results.push({row,success:false,message:err instanceof Error?err.message:"Erro ao guardar linha."});}
          }
          return json({imported,results});
        }
        if(["admin","director_general","treasurer"].includes(role)&&body.action==="update"){
          const stockId=String(body.stock_id||""),name=String(body.name||"").trim(),category=String(body.category||"").trim(),size=String(body.size||"").trim(),unitValue=Number(body.unit_value),total=Number(body.total_quantity),active=body.active===true;
          if(!stockId||!name||!category||!Number.isInteger(total)||total<0||!Number.isFinite(unitValue)||unitValue<0)return json({error:"Verifica o nome, categoria, quantidade total e valor unitário."},400);
          const rows=await sql.query(`
            UPDATE public.power_equipment_stock
            SET name=$2,category=$3,size=$4,unit_value=$5,
                total_quantity=$6,
                available_quantity=available_quantity+($6-total_quantity),
                active=$7,updated_at=now()
            WHERE id=$1::uuid
              AND available_quantity+($6-total_quantity)>=0
              AND available_quantity+($6-total_quantity)+unavailable_quantity<= $6
            RETURNING *
          `,[stockId,name,category,size,unitValue,total,active]);
          if(!rows.length)return json({error:"Não é possível reduzir o stock abaixo das quantidades já atribuídas ou indisponíveis. Verifica a quantidade total e atualiza a lista."},409);
          return json(rows[0]);
        }
        if(["admin","director_general","treasurer"].includes(role)&&body.action==="add"){
          const name=String(body.name||"").trim(),category=String(body.category||"").trim(),size=String(body.size||"").trim(),quantity=Number(body.quantity),unitValue=Number(body.unit_value),personalized=Boolean(body.personalized),number=String(body.jersey_number||"").trim();
          if(!name||!category||!Number.isInteger(quantity)||quantity<1||!Number.isFinite(unitValue)||unitValue<0)return json({error:"Indica equipamento, categoria, valor e quantidade válida."},400);
          if(personalized&&!number)return json({error:"Indica o número do equipamento personalizado."},400);
          const row=await sql.query("INSERT INTO public.power_equipment_stock(name,category,size,unit_value,personalized,jersey_number,total_quantity,available_quantity,created_by) VALUES($1,$2,$3,$4,$5,NULLIF($6,''),$7,$7,$8::uuid) RETURNING *",[name,category,size,unitValue,personalized,number,quantity,userId]);
          await sql.query("INSERT INTO public.power_equipment_movements(stock_id,movement_type,quantity,performed_by) VALUES($1::uuid,'stock_entry',$2,$3::uuid)",[row[0].id,quantity,userId]);
          return json(row[0],201);
        }
        if(["admin","director_general","treasurer"].includes(role)&&body.action==="assign-bulk"){
          const seasonId=String(body.season_id||""),groupId=String(body.age_group_id||""),selections=Array.isArray(body.selections)?body.selections:[];
          if(!seasonId||!groupId||!selections.length||selections.length>100)return json({error:"Seleciona época, escalão e pelo menos um equipamento (máximo 100)."},400);
          const normalized=selections.map((item:any)=>({stock_id:String(item.stock_id||""),quantity:Number(item.quantity)}));
          if(normalized.some((item:any)=>!item.stock_id||!Number.isInteger(item.quantity)||item.quantity<1))return json({error:"Quantidade ou equipamento inválido numa das linhas."},400);
          if(new Set(normalized.map((item:any)=>item.stock_id)).size!==normalized.length)return json({error:"O mesmo equipamento foi selecionado mais do que uma vez."},400);
          const result=await sql.query(`
            WITH input AS (
              SELECT stock_id::uuid AS stock_id, quantity::integer AS quantity
              FROM jsonb_to_recordset($1::jsonb) AS x(stock_id text, quantity integer)
            ),
            scope AS (
              SELECT sports_director_id
              FROM public.season_age_groups
              WHERE season_id=$2::uuid AND age_group_id=$3::uuid
                AND sports_director_id IS NOT NULL
              LIMIT 1
            ),
            assignment_locks AS MATERIALIZED (
              SELECT pg_advisory_xact_lock(hashtext($2::text||':'||$3::text||':'||i.stock_id::text))
              FROM input i ORDER BY i.stock_id
            ),
            locked AS MATERIALIZED (
              SELECT st.id, st.name, st.personalized, st.available_quantity, st.active, i.quantity
              FROM input i
              JOIN public.power_equipment_stock st ON st.id=i.stock_id
              FOR UPDATE OF st
            ),
            validation AS (
              SELECT CASE
                WHEN NOT EXISTS (SELECT 1 FROM scope) THEN 'O escalão não tem Diretor Desportivo associado nesta época.'
                WHEN (SELECT count(*) FROM locked) <> (SELECT count(*) FROM input) THEN 'Um dos equipamentos selecionados já não existe.'
                WHEN EXISTS (SELECT 1 FROM locked WHERE available_quantity < quantity OR NOT active) THEN 'Stock insuficiente para um dos equipamentos selecionados.'
                WHEN EXISTS (SELECT 1 FROM locked WHERE personalized AND quantity <> 1) THEN 'Equipamentos individualizados só podem ser atribuídos unidade a unidade.'
                WHEN EXISTS (SELECT 1 FROM public.power_equipment_assignments a JOIN input i ON i.stock_id=a.stock_id JOIN public.power_equipment_stock p ON p.id=a.stock_id AND p.personalized=true WHERE a.season_id=$2::uuid AND a.age_group_id=$3::uuid) THEN 'Este equipamento personalizado já está atribuído a esta época e escalão.'
                ELSE NULL
              END AS error
              FROM assignment_locks
            ),
            updated AS (
              UPDATE public.power_equipment_stock st
              SET available_quantity=st.available_quantity-i.quantity, updated_at=now()
              FROM input i, validation v
              WHERE st.id=i.stock_id AND st.active=true AND v.error IS NULL
              RETURNING st.id, i.quantity
            ),
            created AS (
              INSERT INTO public.power_equipment_assignments
                (stock_id,season_id,age_group_id,sports_director_id,quantity,assigned_by)
              SELECT u.id,$2::uuid,$3::uuid,s.sports_director_id,u.quantity,$4::uuid
              FROM updated u CROSS JOIN scope s
              RETURNING *
            ),
            movements AS (
              INSERT INTO public.power_equipment_movements
                (stock_id,assignment_id,movement_type,quantity,performed_by)
              SELECT stock_id,id,'assignment_pending',quantity,$4::uuid
              FROM created
              RETURNING id
            )
            SELECT v.error, (SELECT count(*) FROM created)::integer AS created,
              COALESCE((SELECT jsonb_agg(to_jsonb(c)) FROM created c),'[]'::jsonb) AS assignments
            FROM validation v
          `,[JSON.stringify(normalized),seasonId,groupId,userId]);
          const outcome=result[0];
          if(outcome.error)return json({error:outcome.error},409);
          return json({created:outcome.created,assignments:outcome.assignments},201);
        }
        if(["admin","director_general","treasurer"].includes(role)&&body.action==="assign"){
          const stockId=String(body.stock_id||""),seasonId=String(body.season_id||""),groupId=String(body.age_group_id||""),quantity=Number(body.quantity),directorId=String(body.sports_director_id||account.staff_id||"");
          if(!Number.isInteger(quantity)||quantity<1)return json({error:"Quantidade inválida."},400);
          if(!stockId||!seasonId||!groupId)return json({error:"Seleciona equipamento, época e escalão."},400);
          const result=await sql.query(`
            WITH assignment_lock AS MATERIALIZED (
              SELECT pg_advisory_xact_lock(hashtext($2::text||':'||$3::text||':'||$1::text))
            ),
            stock AS MATERIALIZED (
              SELECT * FROM public.power_equipment_stock WHERE id=$1::uuid FOR UPDATE
            ),
            validation AS (
              SELECT CASE
                WHEN EXISTS (SELECT 1 FROM public.power_equipment_assignments a JOIN public.power_equipment_stock p ON p.id=a.stock_id AND p.personalized=true WHERE a.stock_id=$1::uuid AND a.season_id=$2::uuid AND a.age_group_id=$3::uuid)
                  THEN 'Este equipamento personalizado já está atribuído a esta época e escalão.'
                WHEN NOT EXISTS (SELECT 1 FROM stock WHERE active=true AND available_quantity >= $5)
                  THEN 'Stock disponível insuficiente.'
                ELSE NULL
              END AS error
              FROM assignment_lock
            ),
            updated AS (
              UPDATE public.power_equipment_stock p
              SET available_quantity=p.available_quantity-$5,updated_at=now()
              FROM validation v
              WHERE p.id=$1::uuid AND v.error IS NULL
              RETURNING p.id
            ),
            created AS (
              INSERT INTO public.power_equipment_assignments(stock_id,season_id,age_group_id,sports_director_id,quantity,assigned_by)
              SELECT u.id,$2::uuid,$3::uuid,NULLIF($4,'')::uuid,$5,$6::uuid
              FROM updated u RETURNING *
            ),
            movement AS (
              INSERT INTO public.power_equipment_movements(stock_id,assignment_id,movement_type,quantity,performed_by)
              SELECT stock_id,id,'assignment_pending',quantity,$6::uuid FROM created RETURNING id
            )
            SELECT v.error,c.* FROM validation v LEFT JOIN created c ON true
          `,[stockId,seasonId,groupId,directorId,quantity,userId]);
          if(result[0]?.error)return json({error:result[0].error},409);
          if(!result[0]?.id)return json({error:"Não foi possível criar a atribuição."},409);
          return json(result[0],201);
        }
        if(role==="sports_director"&&body.action==="receive"){
          const assignmentId=String(body.assignment_id||"");
          const rows=await sql.query("UPDATE public.power_equipment_assignments AS a SET received_quantity=quantity,status='assigned',received_by=$2::uuid,received_at=now() WHERE a.id=$1::uuid AND a.status='pending_receipt' AND EXISTS (SELECT 1 FROM public.season_age_groups sag WHERE sag.season_id=a.season_id AND sag.age_group_id=a.age_group_id AND (sag.sports_director_id=$3::uuid OR sag.deputy_sports_director_id=$3::uuid)) RETURNING a.*",[assignmentId,userId,account.staff_id]);
          if(!rows.length)return json({error:"A atribuição não está pendente ou não pertence aos teus escalões."},409);
          return json(rows[0]);
        }
        if(role==="sports_director"&&body.action==="return"){
          const assignmentId=String(body.assignment_id||""),returned=Number(body.returned_quantity),missing=Number(body.missing_quantity),reason=String(body.missing_reason||"").trim();
          if(!Number.isInteger(returned)||!Number.isInteger(missing)||returned<0||missing<0||!Number.isInteger(returned+missing))return json({error:"Quantidades inválidas."},400);
          if(missing>0&&!reason)return json({error:"A justificação é obrigatória para equipamentos em falta."},400);
          const rows=await sql.query("UPDATE public.power_equipment_assignments AS a SET returned_quantity=$2,missing_quantity=$3,missing_reason=$4,status='pending_return_confirmation',return_reported_by=$5::uuid,return_reported_at=now() WHERE a.id=$1::uuid AND a.status='assigned' AND $2::integer+$3::integer=a.received_quantity AND EXISTS (SELECT 1 FROM public.season_age_groups sag WHERE sag.season_id=a.season_id AND sag.age_group_id=a.age_group_id AND (sag.sports_director_id=$6::uuid OR sag.deputy_sports_director_id=$6::uuid)) RETURNING a.*",[assignmentId,returned,missing,reason||null,userId,account.staff_id]);
          if(!rows.length)return json({error:"A devolução tem de corresponder à quantidade recebida e a atribuição tem de estar confirmada."},409);
          return json(rows[0]);
        }
        if(["admin","director_general","treasurer"].includes(role)&&body.action==="confirm-return"){
          const assignmentId=String(body.assignment_id||"");
          const rows=await sql.query("UPDATE public.power_equipment_assignments SET status='returned',return_confirmed_by=$2::uuid,return_confirmed_at=now() WHERE id=$1::uuid AND status='pending_return_confirmation' RETURNING *",[assignmentId,userId]);
          if(!rows.length)return json({error:"Não existe devolução pendente para confirmar."},409);
          const a=rows[0];
          await sql.query("UPDATE public.power_equipment_stock SET available_quantity=available_quantity+$2,unavailable_quantity=unavailable_quantity+$3,updated_at=now() WHERE id=$1::uuid",[a.stock_id,a.returned_quantity,a.missing_quantity]);
          await sql.query("INSERT INTO public.power_equipment_movements(stock_id,assignment_id,movement_type,quantity,reason,performed_by) VALUES($1::uuid,$2::uuid,'return_confirmed',$3,$4,$5::uuid)",[a.stock_id,a.id,a.returned_quantity,"Em falta: "+(a.missing_reason||"—"),userId]);
          return json(a);
        }
        return json({error:"Ação não permitida."},403);
      }
    }
    return json({error:"Recurso não encontrado."},404);
  }catch(error){const message=error instanceof Error?error.message:"Erro inesperado.";if(message.includes("duplicate key"))return json({error:"Já existe um artigo com essa referência nesta época."},409);return json({error:message},400);}
};
