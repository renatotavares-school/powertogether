import { neon } from "@neondatabase/serverless";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { S3Client, PutObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
interface Env { DATABASE_URL:string; AWS_ACCESS_KEY_ID?:string; AWS_SECRET_ACCESS_KEY?:string; AWS_ENDPOINT_URL_S3?:string; AWS_REGION?:string }
interface Context { request:Request; env:Env }
const authBase="https://ep-patient-violet-bh2250ac.neonauth.c-10.eu-central-1.aws.neon.tech/powertogether/auth";
const jwks=createRemoteJWKSet(new URL(authBase+"/.well-known/jwks.json"));
const issuer=new URL(authBase).origin;
const json=(data:unknown,status=200)=>new Response(JSON.stringify(data),{status,headers:{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"}});
export const onRequest=async({request,env}:Context)=>{
 if(!env.DATABASE_URL)return json({error:"Base de dados indisponível."},500);
 const auth=request.headers.get("Authorization")||"";if(!auth.startsWith("Bearer "))return json({error:"Sessão não autenticada."},401);
 let userId:string;let tokenEmail="";try{const {payload}=await jwtVerify(auth.slice(7),jwks,{issuer});if(typeof payload.sub!=="string")return json({error:"Token inválido."},401);userId=payload.sub;tokenEmail=typeof payload.email==="string"?payload.email.trim().toLowerCase():"";}catch{return json({error:"Sessão expirada."},401);}
 const sql=neon(env.DATABASE_URL);const accountRows=await sql.query("SELECT role,status,athlete_id FROM public.app_users WHERE user_id=$1::uuid",[userId]);
 if(!accountRows.length||accountRows[0].status!=="approved")return json({error:"A conta não tem acesso aprovado."},403);
 const url=new URL(request.url);const resource=url.pathname.split("/").filter(Boolean)[2]||"";
 const role=String(accountRows[0].role||"");
 const guardian=role==="guardian";
 let athleteId=String(accountRows[0].athlete_id||"");
 if(guardian){
  const requested=url.searchParams.get("athlete_id")||"";
  const linked=await sql.query("SELECT ga.athlete_id FROM public.guardian_athletes ga JOIN public.athletes a ON a.id=ga.athlete_id WHERE ga.user_id=$1::uuid AND a.status='active' AND ($2='' OR ga.athlete_id=$2::uuid) LIMIT 2",[userId,requested]);
  if(!linked.length)return json({error:"Não tens acesso a este atleta ou a ficha está inativa."},403);
  if(!requested&&linked.length>1)return json({error:"Seleciona um atleta da tua família."},400);
  athleteId=String(linked[0].athlete_id);
 }else{
  if(!["athlete"].includes(role))return json({error:"Este perfil não tem acesso à área de atleta."},403);
  if(!athleteId){
   const matches=tokenEmail?await sql.query("SELECT id FROM public.athletes WHERE status='active' AND lower(trim(coalesce(email,'')))=$1 LIMIT 2",[tokenEmail]):[];
   if(matches.length!==1)return json({error:matches.length>1?"Foram encontradas várias fichas de atleta com este email. Contacta a administração.":"Não foi encontrada uma ficha de atleta associada a este email."},403);
   athleteId=String(matches[0].id);
  }
 }
 if(guardian&&request.method!=="GET"&&resource!=="game-availability")return json({error:"Os encarregados de educação têm acesso apenas de consulta."},403);
 try{
  await sql.query("CREATE TABLE IF NOT EXISTS public.competition_game_availability (game_id uuid NOT NULL REFERENCES public.competition_games(id) ON DELETE CASCADE, athlete_id uuid NOT NULL REFERENCES public.athletes(id) ON DELETE CASCADE, availability text NOT NULL DEFAULT 'available' CHECK (availability IN ('available','unavailable')), reason text, updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(game_id,athlete_id))");
  if(resource==="photo-upload-url"&&request.method==="POST"){
   if(!env.AWS_ACCESS_KEY_ID||!env.AWS_SECRET_ACCESS_KEY||!env.AWS_ENDPOINT_URL_S3||!env.AWS_REGION)return json({error:"O armazenamento de fotografias não está configurado."},503);
   const body=await request.json() as {file_name?:string;content_type?:string};
   if(!body.file_name||!body.content_type||!["image/jpeg","image/png","image/webp"].includes(body.content_type))return json({error:"Seleciona uma fotografia JPG, PNG ou WEBP."},400);
   const safe=body.file_name.normalize("NFKD").replace(/[^a-zA-Z0-9._-]/g,"_").slice(-100);const key="athlete-photos/"+athleteId+"/"+crypto.randomUUID()+"-"+safe;
   const s3=new S3Client({region:env.AWS_REGION,endpoint:env.AWS_ENDPOINT_URL_S3,forcePathStyle:true,credentials:{accessKeyId:env.AWS_ACCESS_KEY_ID,secretAccessKey:env.AWS_SECRET_ACCESS_KEY}});
   const upload_url=await getSignedUrl(s3,new PutObjectCommand({Bucket:"powertogether-documents",Key:key,ContentType:body.content_type}),{expiresIn:300});
   return json({upload_url,file_key:key,headers:{"Content-Type":body.content_type}});
  }
  if(resource==="photo-download"&&request.method==="GET"){
   if(!env.AWS_ACCESS_KEY_ID||!env.AWS_SECRET_ACCESS_KEY||!env.AWS_ENDPOINT_URL_S3||!env.AWS_REGION)return json({error:"O armazenamento de fotografias não está configurado."},503);
   const found=await sql.query("SELECT photo_key FROM public.athletes WHERE id=$1::uuid",[athleteId]);
   if(!found.length||!found[0].photo_key)return json({error:"Ainda não existe uma fotografia associada à ficha."},404);
   const s3=new S3Client({region:env.AWS_REGION,endpoint:env.AWS_ENDPOINT_URL_S3,forcePathStyle:true,credentials:{accessKeyId:env.AWS_ACCESS_KEY_ID,secretAccessKey:env.AWS_SECRET_ACCESS_KEY}});
   const download_url=await getSignedUrl(s3,new GetObjectCommand({Bucket:"powertogether-documents",Key:String(found[0].photo_key)}),{expiresIn:300});
   return Response.redirect(download_url,302);
  }
  if(resource==="profile"&&request.method==="GET"){
   const athletes=await sql.query("SELECT id,full_name,birth_date,gender,license_number,inatel_number,email,phone,guardian_name,guardian_email,guardian_phone,photo_key FROM public.athletes WHERE id=$1::uuid",[athleteId]);
   if(!athletes.length)return json({error:"Ficha de atleta não encontrada."},404);
   const registrations=await sql.query("SELECT r.id AS registration_id,r.season_id,r.age_group_id,r.registration_date,r.status,r.team_role,r.jersey_number,r.availability,r.availability_reason,s.name AS season_name,s.status AS season_status,g.name AS age_group_name FROM public.athlete_registrations r JOIN public.seasons s ON s.id=r.season_id JOIN public.age_groups g ON g.id=r.age_group_id WHERE r.athlete_id=$1::uuid AND r.status='active' ORDER BY s.start_date DESC",[athleteId]);
   return json({athlete:athletes[0],registrations});
  }
  if(resource==="profile"&&request.method==="PUT"){
   const body=await request.json() as Record<string,unknown>;const fields=["full_name","birth_date","gender","email","phone","guardian_name","guardian_email","guardian_phone","photo_key"];const keys=fields.filter(k=>Object.prototype.hasOwnProperty.call(body,k));
   if(body.photo_key!==undefined&&!String(body.photo_key).startsWith("athlete-photos/"+athleteId+"/"))return json({error:"A fotografia não pertence à tua ficha."},403);
   if(!keys.length)return json({error:"Não foram enviados campos válidos."},400);
   if(body.email!==undefined&&(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(body.email).trim())))return json({error:"Indica um email válido."},400);
   if(body.full_name!==undefined&&!String(body.full_name).trim())return json({error:"O nome é obrigatório."},400);
   if(body.gender!==undefined&&!["F","M","Other"].includes(String(body.gender)))return json({error:"Género inválido."},400);
   const values=keys.map(k=>body[k]===""?null:body[k]);const assignments=keys.map((k,i)=>k+"=$"+(i+1)).join(",");
   const updated=await sql.query("UPDATE public.athletes SET "+assignments+",updated_at=now() WHERE id=$"+(keys.length+1)+"::uuid RETURNING id,full_name,birth_date,gender,license_number,inatel_number,email,phone,guardian_name,guardian_email,guardian_phone",[...values,athleteId]);
   return json({athlete:updated[0],email_change_required:body.email!==undefined});
  }
  if(resource==="overview"&&request.method==="GET"){
   const games=await sql.query("SELECT cg.*,c.name AS competition_name,s.name AS season_name,g.name AS age_group_name FROM public.competition_games cg JOIN public.competitions c ON c.id=cg.competition_id JOIN public.season_age_groups sag ON sag.id=c.season_age_group_id JOIN public.athlete_registrations r ON r.season_id=sag.season_id AND r.age_group_id=sag.age_group_id JOIN public.seasons s ON s.id=sag.season_id JOIN public.age_groups g ON g.id=sag.age_group_id WHERE r.athlete_id=$1::uuid AND r.status='active' AND cg.status='scheduled' AND cg.scheduled_at>=now() ORDER BY cg.scheduled_at LIMIT 1",[athleteId]);
   return json({next_game:games[0]||null});
  }
  if(resource==="games"&&request.method==="GET"){
   const games=await sql.query("SELECT cg.*,c.name AS competition_name,s.name AS season_name,g.name AS age_group_name,COALESCE(cga.availability,'available') AS game_availability,cga.reason AS game_availability_reason FROM public.competition_games cg JOIN public.competitions c ON c.id=cg.competition_id JOIN public.season_age_groups sag ON sag.id=c.season_age_group_id JOIN public.athlete_registrations r ON r.season_id=sag.season_id AND r.age_group_id=sag.age_group_id JOIN public.seasons s ON s.id=sag.season_id JOIN public.age_groups g ON g.id=sag.age_group_id LEFT JOIN public.competition_game_availability cga ON cga.game_id=cg.id AND cga.athlete_id=r.athlete_id WHERE r.athlete_id=$1::uuid AND r.status='active' ORDER BY cg.scheduled_at DESC",[athleteId]);
   return json(games);
  }
  if(resource==="game-availability"&&request.method==="PUT"){
   const body=await request.json() as {game_id?:string;availability?:string;reason?:string};
   const gameId=String(body.game_id||"");const availability=String(body.availability||"");const reason=String(body.reason||"").trim();
   if(!gameId||!["available","unavailable"].includes(availability))return json({error:"Indica o jogo e a disponibilidade."},400);
   if(availability==="unavailable"&&!reason)return json({error:"Indica o motivo da indisponibilidade."},400);
   const owned=await sql.query("SELECT cg.id FROM public.competition_games cg JOIN public.competitions c ON c.id=cg.competition_id JOIN public.season_age_groups sag ON sag.id=c.season_age_group_id JOIN public.athlete_registrations r ON r.season_id=sag.season_id AND r.age_group_id=sag.age_group_id WHERE cg.id=$1::uuid AND r.athlete_id=$2::uuid AND r.status='active' AND cg.status<>'played' LIMIT 1",[gameId,athleteId]);
   if(!owned.length)return json({error:"Jogo não encontrado para as tuas inscrições ou já realizado."},403);
   const saved=await sql.query("INSERT INTO public.competition_game_availability(game_id,athlete_id,availability,reason,updated_at) VALUES($1::uuid,$2::uuid,$3,$4,now()) ON CONFLICT(game_id,athlete_id) DO UPDATE SET availability=EXCLUDED.availability,reason=EXCLUDED.reason,updated_at=now() RETURNING availability,reason",[gameId,athleteId,availability,availability==="unavailable"?reason:null]);
   return json(saved[0]);
  }
  if(resource==="finance"&&request.method==="GET"){
   const charges=await sql.query("SELECT fc.id,fc.charge_type,fc.description,fc.amount,fc.status,fc.due_date,fc.reference_month,fc.waiver_reason,fc.waived_at,COALESCE(SUM(pa.amount),0)::numeric AS amount_paid,(fc.amount-COALESCE(SUM(pa.amount),0))::numeric AS balance,COALESCE(json_agg(json_build_object('payment_id',p.id,'paid_at',p.paid_at,'amount',pa.amount,'method',p.method,'reference',p.reference)) FILTER(WHERE p.id IS NOT NULL),'[]'::json) AS payments FROM public.financial_charges fc JOIN public.athlete_registrations r ON r.id=fc.registration_id LEFT JOIN public.payment_allocations pa ON pa.charge_id=fc.id LEFT JOIN public.payments p ON p.id=pa.payment_id WHERE r.athlete_id=$1::uuid AND fc.status<>'cancelled' GROUP BY fc.id ORDER BY fc.due_date ASC NULLS LAST,fc.created_at ASC",[athleteId]);
   return json(charges);
  }
  if(resource==="documents"&&request.method==="GET"){
   const docs=await sql.query("SELECT d.*,dt.name AS document_type_name,r.season_id,s.name AS season_name FROM public.athlete_documents d JOIN public.required_documents dt ON dt.id=d.document_type_id JOIN public.athlete_registrations r ON r.id=d.registration_id JOIN public.seasons s ON s.id=r.season_id WHERE r.athlete_id=$1::uuid ORDER BY s.name DESC,dt.name",[athleteId]);
   const types=await sql.query("SELECT id,name,description,is_required,requires_expiry FROM public.required_documents WHERE active=true ORDER BY name");
   const registrations=await sql.query("SELECT r.id AS registration_id,r.season_id,s.name AS season_name FROM public.athlete_registrations r JOIN public.seasons s ON s.id=r.season_id WHERE r.athlete_id=$1::uuid AND r.status='active'",[athleteId]);
   return json({documents:docs,types,registrations});
  }
  if(resource==="document-upload-url"&&request.method==="POST"){
   if(!env.AWS_ACCESS_KEY_ID||!env.AWS_SECRET_ACCESS_KEY||!env.AWS_ENDPOINT_URL_S3||!env.AWS_REGION)return json({error:"O armazenamento de documentos não está configurado."},503);
   const body=await request.json() as {registration_id?:string;file_name?:string;content_type?:string};
   const owned=await sql.query("SELECT id FROM public.athlete_registrations WHERE id=$1::uuid AND athlete_id=$2::uuid AND status='active'",[body.registration_id,athleteId]);
   if(!owned.length)return json({error:"Inscrição não encontrada."},403);
   if(!body.registration_id||!body.file_name||!body.content_type||!["application/pdf","image/jpeg","image/png"].includes(body.content_type))return json({error:"Ficheiro inválido. Utiliza PDF, JPG ou PNG."},400);
   const safe=body.file_name.normalize("NFKD").replace(/[^a-zA-Z0-9._-]/g,"_").slice(-100);const key="athlete-documents/"+body.registration_id+"/"+crypto.randomUUID()+"-"+safe;
   const s3=new S3Client({region:env.AWS_REGION,endpoint:env.AWS_ENDPOINT_URL_S3,forcePathStyle:true,credentials:{accessKeyId:env.AWS_ACCESS_KEY_ID,secretAccessKey:env.AWS_SECRET_ACCESS_KEY}});
   const upload_url=await getSignedUrl(s3,new PutObjectCommand({Bucket:"powertogether-documents",Key:key,ContentType:body.content_type}),{expiresIn:300});
   return json({upload_url,file_key:key,headers:{"Content-Type":body.content_type}});
  }
  if(resource==="documents"&&request.method==="POST"){
   const body=await request.json() as {registration_id?:string;document_type_id?:string;file_key?:string;file_name?:string;expiry_date?:string};
   const owned=await sql.query("SELECT id FROM public.athlete_registrations WHERE id=$1::uuid AND athlete_id=$2::uuid AND status='active'",[body.registration_id,athleteId]);
   if(!owned.length||!body.document_type_id||!body.file_key||!body.file_name)return json({error:"Inscrição ou documento inválido."},400);
   if(!body.file_key.startsWith("athlete-documents/"+body.registration_id+"/"))return json({error:"O ficheiro não pertence a esta inscrição."},403);
   const saved=await sql.query("INSERT INTO public.athlete_documents(registration_id,document_type_id,status,file_key,file_name,submitted_at,expiry_date) VALUES($1::uuid,$2::uuid,'submitted',$3,$4,now(),$5) ON CONFLICT(registration_id,document_type_id) DO UPDATE SET status='submitted',file_key=EXCLUDED.file_key,file_name=EXCLUDED.file_name,submitted_at=now(),expiry_date=EXCLUDED.expiry_date,validated_at=NULL,updated_at=now() RETURNING *",[body.registration_id,body.document_type_id,body.file_key,body.file_name,body.expiry_date||null]);
   return json(saved[0],201);
  }
  return json({error:"Operação não suportada."},405);
 }catch(e){return json({error:e instanceof Error?e.message:"Erro inesperado."},500);}
};
