import { neon } from "@neondatabase/serverless";
import { createRemoteJWKSet, jwtVerify } from "jose";

interface Env { DATABASE_URL: string }
interface Context { request: Request; env: Env }
const authBase = "https://ep-patient-violet-bh2250ac.neonauth.c-10.eu-central-1.aws.neon.tech/powertogether/auth";
const jwks = createRemoteJWKSet(new URL(authBase + "/.well-known/jwks.json"));
const issuer = new URL(authBase).origin;
const json=(data:unknown,status=200)=>new Response(JSON.stringify(data),{status,headers:{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"}});
export const onRequest=async({request,env}:Context)=>{
 if(!env.DATABASE_URL)return json({error:"Base de dados indisponível."},500);
 const auth=request.headers.get("Authorization")||"";
 if(!auth.startsWith("Bearer "))return json({error:"Sessão não autenticada."},401);
 let userId:string;let tokenEmail="";
 try{const {payload}=await jwtVerify(auth.slice(7),jwks,{issuer});if(typeof payload.sub!=="string")return json({error:"Token inválido."},401);userId=payload.sub;tokenEmail=typeof payload.email==="string"?payload.email:"";}catch{return json({error:"Sessão expirada. Inicia sessão novamente."},401);}
 const sql=neon(env.DATABASE_URL);
 try{
  if(request.method==="GET"){
   const rows=await sql.query("SELECT role,status,athlete_id,staff_id,read_only FROM public.app_users WHERE user_id=$1::uuid",[userId]);
   const account=rows[0]||{role:"pending",status:"pending",phone:null};
   const email=tokenEmail.trim().toLowerCase();
   const athleteMatches=email
    ? await sql.query("SELECT id FROM public.athletes WHERE lower(trim(coalesce(email,'')))=$1 AND status='active' LIMIT 2",[email])
    : [];
   const staffMatches=email
    ? await sql.query("SELECT id FROM public.staff WHERE lower(trim(email))=$1 AND status='active' LIMIT 1",[email])
    : [];
   const guardianAthletes=account.role==="guardian"?await sql.query("SELECT a.id,a.full_name,a.birth_date,a.photo_key FROM public.guardian_athletes ga JOIN public.athletes a ON a.id=ga.athlete_id WHERE ga.user_id=$1::uuid AND a.status='active' ORDER BY a.full_name",[userId]):[];
   return json({...account,guardianAthletes,hasGuardianAthletes:guardianAthletes.length>0,hasAthlete:Boolean(account.athlete_id)||athleteMatches.length===1||guardianAthletes.length>0,athleteMatchCount:athleteMatches.length,hasStaff:Boolean(account.staff_id)||staffMatches.length>0});
  }
  if(request.method!=="POST")return json({error:"Método não permitido."},405);
  const body=await request.json() as {email?:string;phone?:string};
  const email=(body.email||tokenEmail).trim().toLowerCase();
  const phone=(body.phone||"").replace(/\D/g,"");
  if(!email||!phone)return json({error:"Indica o email e o telemóvel."},400);
  if(tokenEmail&&tokenEmail.toLowerCase()!==email)return json({error:"O email indicado não corresponde à conta autenticada."},400);
  const athleteMatches=await sql.query("SELECT id FROM public.athletes WHERE lower(trim(email))=$1 AND regexp_replace(coalesce(phone,''),'[^0-9]','','g')=$2 AND status='active'",[email,phone]);
  const staffMatches=await sql.query("SELECT id FROM public.staff WHERE lower(trim(email))=$1 AND regexp_replace(coalesce(phone,''),'[^0-9]','','g')=$2 AND status='active'",[email,phone]);
  if(athleteMatches.length>1||staffMatches.length>1||(!athleteMatches.length&&!staffMatches.length))return json({error:athleteMatches.length>1||staffMatches.length>1?"Os dados correspondem a vários registos do mesmo tipo. Contacta a administração.":"Não foi encontrado um atleta ou elemento de staff ativo com este email e telemóvel."},403);
  const athleteId=athleteMatches[0]?.id||null;
  const staffId=staffMatches[0]?.id||null;
  const exists=await sql.query("SELECT user_id,status FROM public.app_users WHERE user_id=$1::uuid",[userId]);
  if(exists.length){
   if(exists[0].status!=="pending")return json({error:"Já existe uma conta aprovada associada a este utilizador. Contacta a administração para atualizar as associações."},409);
   await sql.query("UPDATE public.app_users SET phone=$2,athlete_id=$3::uuid,staff_id=$4::uuid WHERE user_id=$1::uuid",[userId,phone,athleteId,staffId]);
  }else{
   await sql.query("INSERT INTO public.app_users(user_id,role,status,phone,athlete_id,staff_id) VALUES($1::uuid,'pending','pending',$2,$3::uuid,$4::uuid)",[userId,phone,athleteId,staffId]);
  }
  return json({role:"pending",status:"pending",message:"Pedido de acesso submetido. Aguarda aprovação da administração."},201);
 }catch(e){return json({error:"Não foi possível submeter o pedido de acesso."},500);}
};