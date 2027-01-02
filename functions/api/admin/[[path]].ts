import { connect } from "cloudflare:sockets";
import { neon } from "@neondatabase/serverless";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { S3Client, PutObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

interface Env { DATABASE_URL: string; NEON_API_KEY?: string; SMTP_ENCRYPTION_KEY?: string; AWS_ACCESS_KEY_ID?: string; AWS_SECRET_ACCESS_KEY?: string; AWS_ENDPOINT_URL_S3?: string; AWS_REGION?: string }
interface Context { request: Request; env: Env }

const authBase = "https://ep-patient-violet-bh2250ac.neonauth.c-10.eu-central-1.aws.neon.tech/powertogether/auth";
const jwks = createRemoteJWKSet(new URL(authBase + "/.well-known/jwks.json"));
const issuer = new URL(authBase).origin;

const resources = {
  seasons: { table: "seasons", columns: ["name","start_date","end_date","status"], required: ["name","start_date","end_date"] },
  "age-groups": { table: "age_groups", columns: ["name","min_birth_year","max_birth_year","description"], required: ["name"] },
  athletes: { table: "athletes", columns: ["full_name","nickname","birth_date","gender","license_number","inatel_number","email","phone","guardian_name","guardian_email","guardian_phone","status","notes","photo_key"], required: ["full_name"] },
  staff: { table: "staff", columns: ["first_name","last_name","role_title","email","phone","inatel_number","season_id","status","notes","photo_key"], required: ["first_name","last_name","role_title"] },
  "season-age-groups": { table: "season_age_groups", columns: ["season_id","age_group_id","head_coach_id","assistant_coach_id","assistant_coach_2_id","sports_director_id","deputy_sports_director_id","away_meeting_location","away_meeting_lead_hours","home_meeting_lead_hours","registration_fee","monthly_fee","monthly_enabled","billing_start_month","billing_end_month"], required: ["season_id","age_group_id"] },
  registrations: { table: "athlete_registrations", columns: ["athlete_id","season_id","age_group_id","registration_date","cancellation_date","status","registration_exempt","monthly_exempt","exemption_reason","team_role","jersey_number","availability","availability_reason","notes"], required: ["athlete_id","season_id","age_group_id"] },
  "document-types": { table: "required_documents", columns: ["name","description","is_required","requires_expiry","active"], required: ["name"] },
  documents: { table: "athlete_documents", columns: ["registration_id","document_type_id","status","file_key","file_name","submitted_at","validated_at","expiry_date","notes","ignored"], required: ["registration_id","document_type_id"] },
} as const;

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type":"application/json; charset=utf-8", "Cache-Control":"no-store" } });
}


function zipCrc32(bytes:Uint8Array){let crc=0xffffffff;for(const byte of bytes){crc^=byte;for(let bit=0;bit<8;bit++)crc=(crc>>>1)^((crc&1)?0xedb88320:0);}return (crc^0xffffffff)>>>0;}
function makeZip(files:{name:string;data:Uint8Array}[]){const encoder=new TextEncoder();const locals:Uint8Array[]=[];const centrals:Uint8Array[]=[];let offset=0;const put=(view:DataView,pos:number,value:number)=>view.setUint32(pos,value>>>0,true);for(const file of files){const name=encoder.encode(file.name);const crc=zipCrc32(file.data);const local=new Uint8Array(30+name.length+file.data.length);const lv=new DataView(local.buffer);lv.setUint32(0,0x04034b50,true);lv.setUint16(4,20,true);lv.setUint16(6,0x0800,true);lv.setUint16(8,0,true);lv.setUint32(14,crc,true);put(lv,18,file.data.length);put(lv,22,file.data.length);lv.setUint16(26,name.length,true);lv.setUint16(28,0,true);local.set(name,30);local.set(file.data,30+name.length);locals.push(local);const central=new Uint8Array(46+name.length);const cv=new DataView(central.buffer);cv.setUint32(0,0x02014b50,true);cv.setUint16(4,20,true);cv.setUint16(6,20,true);cv.setUint16(8,0x0800,true);cv.setUint16(10,0,true);cv.setUint32(16,crc,true);put(cv,20,file.data.length);put(cv,24,file.data.length);cv.setUint16(28,name.length,true);cv.setUint16(30,0,true);cv.setUint16(32,0,true);cv.setUint16(34,0,true);cv.setUint16(36,0,true);put(cv,38,0);put(cv,42,offset);central.set(name,46);centrals.push(central);offset+=local.length;}const centralSize=centrals.reduce((n,x)=>n+x.length,0);const end=new Uint8Array(22);const ev=new DataView(end.buffer);ev.setUint32(0,0x06054b50,true);ev.setUint16(8,files.length,true);ev.setUint16(10,files.length,true);put(ev,12,centralSize);put(ev,16,offset);const all=[...locals,...centrals,end];const result=new Uint8Array(all.reduce((n,x)=>n+x.length,0));let cursor=0;for(const part of all){result.set(part,cursor);cursor+=part.length;}return result;}
export const onRequest = async ({request,env}:Context) => {
  if (!env.DATABASE_URL) return json({error:"A ligação à base de dados não está configurada (DATABASE_URL)."},500);
  const authorization=request.headers.get("Authorization")||"";
  if (!authorization.startsWith("Bearer ")) return json({error:"Sessão não autenticada."},401);
  let userId: string;
  try {
    const {payload}=await jwtVerify(authorization.slice(7),jwks,{issuer});
    if (typeof payload.sub!=="string") return json({error:"Token inválido."},401);
    userId=payload.sub;
  } catch { return json({error:"Sessão expirada ou inválida. Inicia sessão novamente."},401); }

  const sql=neon(env.DATABASE_URL);
  const url=new URL(request.url);
  const parts=url.pathname.split("/").filter(Boolean);
  const resource=parts[2]||"";
  const id=parts[3];
  const config=resources[resource as keyof typeof resources];
  const accounts=await sql.query("SELECT role,status,staff_id,read_only FROM public.app_users WHERE user_id = $1::uuid",[userId]);
  if (!accounts.length || accounts[0].status!=="approved") return json({error:"A conta não tem acesso aprovado."},403);
  const account=accounts[0];
  if(account.read_only&&request.method!=="GET"&&!(resource==="access-logs"&&request.method==="POST"))return json({error:"Esta conta tem permissões apenas de leitura."},403);
  const isFinanceManager=["admin","director_general","sports_director","treasurer"].includes(String(account.role));
  const isCoach=String(account.role)==="coach";
  const isSportsDirector=String(account.role)==="sports_director";
  const directorReadOnlyResources=["director-scope","document-types"];
  const directorRegistrationResources=["registrations","documents","document-upload-url","document-download"];
  if(resource==="finance"){
    if(!isFinanceManager&&!(isCoach&&request.method==="GET"))return json({error:"Não tens permissões para consultar a área financeira."},403);
  } else if(["finance-payment-upload-url","finance-payment-download","finance-payment-export-receipts"].includes(resource)){
    if(!isFinanceManager&&!(isCoach&&request.method==="GET"&&resource==="finance-payment-download"))return json({error:"Não tens permissões para aceder a comprovativos de pagamento."},403);
  } else if(isSportsDirector && resource==="director-scope" && request.method==="GET") {
    // Metadata required to populate only the season/age-group assignments available to this director.
  } else if(isSportsDirector && resource==="athletes" && ["GET","POST","PUT"].includes(request.method)) {
    // Sports directors may create and edit athlete records, but cannot delete them.
  } else if(isSportsDirector && resource==="athlete-import" && request.method==="POST") {
    // Bulk create/update follows the same athlete permissions.
  } else if(isCoach && resource==="athlete-photo-download" && request.method==="GET") {
    // Coaches may view photos only for athletes registered in their assigned age groups.
  } else if(isSportsDirector && ["athlete-photo-upload-url","athlete-photo-download"].includes(resource) && (request.method==="GET" || request.method==="POST")) {
    // Photo management is part of editing an athlete record.
  } else if(isSportsDirector && directorReadOnlyResources.includes(resource) && request.method==="GET") {
    // Read-only reference data needed by the registrations workflow.
  } else if(isSportsDirector && resource==="athlete-access-status" && request.method==="GET") {
    // Access status is checked against the director's assigned registration scope below.
  } else if(isSportsDirector && resource==="sync-athlete-access" && request.method==="POST") {
    // Activation is checked against the director's assigned registration scope below.
  } else if(isSportsDirector && directorRegistrationResources.includes(resource) && (request.method==="GET" || (["registrations","documents"].includes(resource) && ["POST","PUT"].includes(request.method)) || (resource==="document-upload-url" && request.method==="POST"))) {
    // Registration and document operations are validated against the assigned scope below.
  } else if(resource==="access-logs" && request.method==="POST") {
    // Any approved user may create their own authenticated access log entry.
  } else if(account.role!=="admin" && !(((((resource==="registrations" || resource==="season-age-groups") && request.method==="GET" && ["director_general","coach"].includes(String(account.role))) || (["competitions","competition-games"].includes(resource) && ["GET","POST","PUT","DELETE"].includes(request.method) && ["coach","sports_director"].includes(String(account.role))) || (resource==="competition-game-sheet" && request.method==="GET" && ["coach","sports_director"].includes(String(account.role))) || (resource==="competition-game-callup" && ["GET","PUT"].includes(request.method) && ["coach","sports_director"].includes(String(account.role))) || (resource==="coach-dashboard" && request.method==="GET" && String(account.role)==="coach"))))) {
    return json({error:"Não tens permissões de administrador."},403);
  }
  if(resource==="athlete-access-status"){
    if(!["admin","sports_director"].includes(String(account.role)))return json({error:"Não tens permissões para consultar o estado dos acessos."},403);
    const registrationId=url.searchParams.get("registration_id");
    if(account.role==="sports_director"){
      const scope=registrationId
        ? await sql.query("SELECT 1 FROM public.athlete_registrations r JOIN public.season_age_groups sag ON sag.season_id=r.season_id AND sag.age_group_id=r.age_group_id WHERE r.id=$1::uuid AND r.athlete_id=$2::uuid AND (sag.sports_director_id=$3::uuid OR sag.deputy_sports_director_id=$3::uuid) LIMIT 1",[registrationId,id,account.staff_id])
        : await sql.query("SELECT 1 FROM public.athlete_registrations r JOIN public.season_age_groups sag ON sag.season_id=r.season_id AND sag.age_group_id=r.age_group_id WHERE r.athlete_id=$1::uuid AND (sag.sports_director_id=$2::uuid OR sag.deputy_sports_director_id=$2::uuid) LIMIT 1",[id,account.staff_id]);
      if(!scope.length)return json({error:"Este atleta não pertence aos teus escalões atribuídos."},403);
    }
    if(request.method!=="GET")return json({error:"Método não permitido."},405);
    if(!id)return json({error:"Identificador do atleta em falta."},400);
    try{
      const rows=await sql.query("SELECT au.role,au.status,n.email FROM public.app_users au LEFT JOIN neon_auth.\"user\" n ON n.id=au.user_id WHERE (au.role='athlete' AND au.athlete_id=$1::uuid) OR (au.role='guardian' AND EXISTS (SELECT 1 FROM public.guardian_athletes ga WHERE ga.user_id=au.user_id AND ga.athlete_id=$1::uuid)) ORDER BY CASE WHEN au.status='approved' THEN 0 ELSE 1 END LIMIT 1",[id]);
      const row=rows[0];
      const active=Boolean(row&&row.status==="approved");
      return json({active,label:active?"Acesso ativo":row?"Acesso "+String(row.status||"inativo"):"Sem acesso ativo",email:String(row?.email||""),role:String(row?.role||"")});
    }catch(error){return json({error:error instanceof Error?error.message:"Não foi possível consultar o estado do acesso."},500);}
  }
  if(resource==="sync-athlete-access"){
    if(!["admin","sports_director"].includes(String(account.role)))return json({error:"Não tens permissões para ativar acessos."},403);
    if(request.method!=="POST")return json({error:"Método não permitido."},405);
    if(!env.NEON_API_KEY)return json({error:"Falta configurar NEON_API_KEY no Cloudflare."},503);
    try{
      const body=await request.json().catch(()=>({})) as {athlete_id?:string;registration_id?:string};
      const athleteId=String(body.athlete_id||"").trim();
      if(account.role==="sports_director"){
        const scope=body.registration_id
          ? await sql.query("SELECT 1 FROM public.athlete_registrations r JOIN public.season_age_groups sag ON sag.season_id=r.season_id AND sag.age_group_id=r.age_group_id WHERE r.id=$1::uuid AND r.athlete_id=$2::uuid AND (sag.sports_director_id=$3::uuid OR sag.deputy_sports_director_id=$3::uuid) LIMIT 1",[body.registration_id,athleteId,account.staff_id])
          : await sql.query("SELECT 1 FROM public.athlete_registrations r JOIN public.season_age_groups sag ON sag.season_id=r.season_id AND sag.age_group_id=r.age_group_id WHERE r.athlete_id=$1::uuid AND (sag.sports_director_id=$2::uuid OR sag.deputy_sports_director_id=$2::uuid) LIMIT 1",[athleteId,account.staff_id]);
        if(!scope.length)return json({error:"Este atleta não pertence aos teus escalões atribuídos."},403);
      }
      const athletes=athleteId?await sql.query("SELECT id,full_name,birth_date,email,guardian_email,status FROM public.athletes WHERE id=$1::uuid AND status='active' ORDER BY full_name",[athleteId]):await sql.query("SELECT id,full_name,birth_date,email,guardian_email,status FROM public.athletes WHERE status='active' ORDER BY full_name");
      if(athleteId&&!athletes.length)return json({error:"Atleta não encontrado ou inativo."},404);
      const created:string[]=[],existing:string[]=[],accountUsers:string[]=[],accountEmails:string[]=[],skipped:{athlete:string;reason:string}[]=[],conflicts:{athlete:string;reason:string}[]=[];
      const today=new Date();
      for(const athlete of athletes){
        const name=String(athlete.full_name||"").trim();
        if(!athlete.birth_date){skipped.push({athlete:name,reason:"Data de nascimento em falta."});continue;}
        const birth=new Date(String(athlete.birth_date).slice(0,10)+"T00:00:00Z");
        let age=today.getUTCFullYear()-birth.getUTCFullYear();
        if(today.getUTCMonth()<birth.getUTCMonth()||(today.getUTCMonth()===birth.getUTCMonth()&&today.getUTCDate()<birth.getUTCDate()))age--;
        const isMinor=age<18;
        const ownEmail=String(athlete.email||"").trim().toLowerCase();
        const guardianEmail=String(athlete.guardian_email||"").trim().toLowerCase();
        // If no athlete email is available, use the guardian email and create/reuse a family account.
        const useGuardianAccount=isMinor||(!ownEmail&&Boolean(guardianEmail));
        const email=useGuardianAccount?guardianEmail:ownEmail;
        if(!email||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)){skipped.push({athlete:name,reason:useGuardianAccount?"Email do encarregado em falta ou inválido.":"Email próprio em falta ou inválido."});continue;}
        const auth=await sql.query('SELECT id,name FROM neon_auth."user" WHERE lower(email)=lower($1) LIMIT 1',[email]);
        let authId=auth[0]?.id?String(auth[0].id):"";
        let wasCreated=false;
        if(!authId){
          const response=await fetch("https://console.neon.tech/api/v2/projects/calm-resonance-19267263/branches/br-dry-hat-bhh5ek8p/auth/users",{method:"POST",headers:{"Authorization":"Bearer "+env.NEON_API_KEY,"Content-Type":"application/json"},body:JSON.stringify({email,name:useGuardianAccount?String(athlete.guardian_name||name):name})});
          const data=await response.json().catch(()=>({}));
          if(!response.ok){conflicts.push({athlete:name,reason:typeof data.message==="string"?data.message:"Não foi possível criar a conta de autenticação."});continue;}
          authId=String(data.id||data.user?.id||"");if(!authId){conflicts.push({athlete:name,reason:"O serviço de autenticação não devolveu o ID da conta."});continue;}wasCreated=true;
        }
        const linked=await sql.query("SELECT role,status,athlete_id FROM public.app_users WHERE user_id=$1::uuid",[authId]);
        const targetRole=useGuardianAccount?"guardian":"athlete";
        if(linked.length){
          const accountRow=linked[0];
          if(useGuardianAccount&&accountRow.role!=="guardian"){conflicts.push({athlete:name,reason:"O email já pertence a uma conta com perfil "+String(accountRow.role)+". Não foi alterado."});continue;}
          if(!useGuardianAccount&&(accountRow.role!=="athlete"||String(accountRow.athlete_id||"")!==String(athlete.id))){conflicts.push({athlete:name,reason:"O email já pertence a outra conta. Não foi associado automaticamente."});continue;}
          if(useGuardianAccount){
            const other=await sql.query("SELECT user_id FROM public.guardian_athletes WHERE athlete_id=$1::uuid AND user_id<>$2::uuid LIMIT 1",[athlete.id,authId]);
            if(other.length){conflicts.push({athlete:name,reason:"O atleta já está associado a outra conta familiar."});continue;}
            await sql.query("INSERT INTO public.guardian_athletes(user_id,athlete_id) VALUES($1::uuid,$2::uuid) ON CONFLICT DO NOTHING",[authId,athlete.id]);
          }
          existing.push(name);accountUsers.push(authId);accountEmails.push(email);
        }else{
          if(useGuardianAccount){
            const other=await sql.query("SELECT user_id FROM public.guardian_athletes WHERE athlete_id=$1::uuid LIMIT 1",[athlete.id]);
            if(other.length){conflicts.push({athlete:name,reason:"O atleta já está associado a outra conta familiar."});continue;}
            await sql.query("INSERT INTO public.app_users(user_id,role,status,approved_by,approved_at) VALUES($1::uuid,'guardian','approved',$2::uuid,now())",[authId,userId]);
            await sql.query("INSERT INTO public.guardian_athletes(user_id,athlete_id) VALUES($1::uuid,$2::uuid)",[authId,athlete.id]);
          }else{
            await sql.query("INSERT INTO public.app_users(user_id,role,status,athlete_id,approved_by,approved_at) VALUES($1::uuid,'athlete','approved',$2::uuid,$3::uuid,now())",[authId,athlete.id,userId]);
          }
          if(wasCreated)created.push(authId);else existing.push(name);accountUsers.push(authId);accountEmails.push(email);
        }
      }
      return json({created_user_ids:created,account_user_ids:accountUsers,account_emails:accountEmails,created_count:created.length,existing_count:existing.length,skipped,conflicts});
    }catch(error){return json({error:error instanceof Error?error.message:"Não foi possível sincronizar os acessos dos atletas."},500);}
  }
  if(resource==="access-logs"){
    try{
      if(request.method==="POST"){
        const body=await request.json() as {event_type?:string};
        const eventType=String(body.event_type||"");
        if(!["session_start","activity"].includes(eventType))return json({error:"Tipo de registo inválido."},400);
        const identity=await sql.query('SELECT n.name,n.email FROM neon_auth."user" n WHERE n.id=$1::uuid',[userId]);
        if(!identity.length)return json({error:"Não foi possível identificar o utilizador."},404);
        await sql.query("INSERT INTO public.access_logs(user_id,user_name,user_email,user_role,event_type,ip_address,user_agent) VALUES($1::uuid,$2,$3,$4,$5,$6,$7)",[userId,String(identity[0].name||identity[0].email||"Utilizador"),identity[0].email||null,String(account.role),eventType,request.headers.get("CF-Connecting-IP")||request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim()||null,request.headers.get("User-Agent")||null]);
        return json({success:true});
      }
      if(request.method==="GET"){
        if(account.role!=="admin")return json({error:"Apenas o administrador pode consultar os logs de acesso."},403);
        const search=String(url.searchParams.get("search")||"").trim();
        const rows=search
          ? await sql.query("SELECT id,user_name,user_email,user_role,event_type,ip_address,user_agent,created_at FROM public.access_logs WHERE user_name ILIKE $1 OR user_email ILIKE $1 ORDER BY created_at DESC LIMIT 500",["%"+search+"%"])
          : await sql.query("SELECT id,user_name,user_email,user_role,event_type,ip_address,user_agent,created_at FROM public.access_logs ORDER BY created_at DESC LIMIT 500");
        return json(rows);
      }
      return json({error:"Método não permitido."},405);
    }catch(error){return json({error:error instanceof Error?error.message:"Erro ao processar os logs de acesso."},500);}
  }
  if(resource==="email-settings"){
    if(account.role!=="admin")return json({error:"Apenas o administrador pode configurar o serviço de email."},403);
    try{
      if(request.method==="GET"){
        const rows=await sql.query("SELECT smtp_host,smtp_port,smtp_security,sender_name,sender_email,smtp_username,payment_disclaimer,updated_at,(smtp_password_encrypted IS NOT NULL) AS password_configured FROM public.email_settings WHERE id=1");
        return json(rows[0]||{smtp_host:"smtp.gmail.com",smtp_port:587,smtp_security:"starttls",sender_name:"Powertogether",sender_email:"",smtp_username:"",payment_disclaimer:"Esta é uma mensagem automática enviada pelo Powertogether. Se já efetuou o pagamento dos valores indicados, agradecemos que desconsidere esta notificação e, se possível, nos envie o respetivo comprovativo. Para qualquer esclarecimento, contacte a direção do clube.",password_configured:false});
      }
      if(request.method==="POST"){
        const rows=await sql.query("SELECT smtp_host,smtp_port,smtp_security,smtp_username,smtp_password_encrypted FROM public.email_settings WHERE id=1");
        if(!rows.length||!rows[0].smtp_password_encrypted)return json({error:"Guarda primeiro as credenciais SMTP."},400);
        if(!env.SMTP_ENCRYPTION_KEY)return json({error:"O secret SMTP_ENCRYPTION_KEY não está configurado no Cloudflare."},503);
        const row=rows[0];
        let stage="desencriptação das credenciais";
        let socket: ReturnType<typeof connect> | undefined;
        try{
          const packed=Uint8Array.from(atob(String(row.smtp_password_encrypted)),ch=>ch.charCodeAt(0));
          const keyMaterial=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(env.SMTP_ENCRYPTION_KEY));
          const key=await crypto.subtle.importKey("raw",keyMaterial,{name:"AES-GCM"},false,["decrypt"]);
          const passwordBytes=await crypto.subtle.decrypt({name:"AES-GCM",iv:packed.slice(0,12)},key,packed.slice(12));
          const password=new TextDecoder().decode(passwordBytes);
          stage="abertura da ligação TCP";
          socket=connect({hostname:String(row.smtp_host),port:Number(row.smtp_port)},{secureTransport:row.smtp_security==="tls"?"on":"starttls"});
          let openTimer:ReturnType<typeof setTimeout>|undefined;
          await Promise.race([socket.opened,new Promise<never>((_,reject)=>{openTimer=setTimeout(()=>reject(new Error("Tempo limite ao abrir a ligação TCP.")),12000);})]).finally(()=>{if(openTimer)clearTimeout(openTimer);});
          let reader=socket.readable.getReader();let writer=socket.writable.getWriter();let buffer="";
          const readResponse=async()=>{
            let response="";
            while(true){
              const idx=buffer.indexOf("\r\n");
              if(idx>=0){
                const line=buffer.slice(0,idx);buffer=buffer.slice(idx+2);response+=line+"\n";
                if(/^\d{3} /.test(line))return response;
                if(!/^\d{3}-/.test(line))throw new Error("Resposta SMTP inválida: "+line);
                continue;
              }
              let timer:ReturnType<typeof setTimeout>|undefined;
              const chunk=await Promise.race([reader.read(),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error("Tempo limite ao aguardar resposta do servidor SMTP.")),12000);})]).finally(()=>{if(timer)clearTimeout(timer);});
              if(chunk.done)throw new Error("O servidor SMTP fechou a ligação.");
              buffer+=new TextDecoder().decode(chunk.value);
            }
          };
          const send=async(command:string)=>{await writer.write(new TextEncoder().encode(command+"\r\n"));return readResponse();};
          const expect=(response:string,codes:number[])=>{const code=Number(response.slice(0,3));if(!codes.includes(code))throw new Error("SMTP "+response.trim().replace(/\n/g," "));};
          stage="saudação inicial do Gmail (220)";
          expect(await readResponse(),[220]);
          stage="EHLO inicial";
          expect(await send("EHLO powertogether.pages.dev"),[250]);
          if(row.smtp_security==="starttls"){
            stage="negociação STARTTLS";
            expect(await send("STARTTLS"),[220]);
            reader.releaseLock();writer.releaseLock();
            stage="estabelecimento TLS";
            socket=socket.startTls();
            let tlsTimer:ReturnType<typeof setTimeout>|undefined;
            await Promise.race([socket.opened,new Promise<never>((_,reject)=>{tlsTimer=setTimeout(()=>reject(new Error("Tempo limite ao estabelecer TLS.")),12000);})]).finally(()=>{if(tlsTimer)clearTimeout(tlsTimer);});
            reader=socket.readable.getReader();writer=socket.writable.getWriter();buffer="";
            stage="EHLO após STARTTLS";
            expect(await send("EHLO powertogether.pages.dev"),[250]);
          }
          stage="início da autenticação";
          expect(await send("AUTH LOGIN"),[334]);
          stage="validação do utilizador Gmail";
          expect(await send(btoa(String(row.smtp_username))),[334]);
          stage="validação da palavra-passe Gmail";
          expect(await send(btoa(password)),[235]);
          stage="encerramento da sessão SMTP";
          try{await send("QUIT");}catch{}
          await reader.cancel().catch(()=>{});await writer.close().catch(()=>{});await socket.close();
          return json({success:true,message:"Autenticação SMTP efetuada com sucesso."});

        }catch(error){if(socket){try{await socket.close();}catch{}}const detail=error instanceof Error?error.message:"Erro desconhecido.";return json({error:"Falha na fase "+stage+": "+detail},502);}
      }
      if(request.method==="PATCH"){
        const body=await request.json() as {payment_disclaimer?:string};
        const disclaimer=String(body.payment_disclaimer??"").trim();
        if(disclaimer.length>5000)return json({error:"O disclaimer não pode exceder 5.000 caracteres."},400);
        const saved=await sql.query("UPDATE public.email_settings SET payment_disclaimer=$1,updated_by=$2::uuid,updated_at=now() WHERE id=1 RETURNING payment_disclaimer",[disclaimer,userId]);
        if(!saved.length)return json({error:"Configura primeiro o servidor SMTP para criar as configurações de email."},400);
        return json(saved[0]);
      }
      if(request.method==="PUT"){
        const body=await request.json() as {smtp_host?:string;smtp_port?:number;smtp_security?:string;sender_name?:string;sender_email?:string;smtp_username?:string;smtp_password?:string};
        const host=String(body.smtp_host||"").trim(),sender=String(body.sender_email||"").trim(),username=String(body.smtp_username||"").trim();
        const port=Number(body.smtp_port),security=String(body.smtp_security||"");
        if(!host||!Number.isInteger(port)||port<1||port>65535||!["starttls","tls"].includes(security)||!String(body.sender_name||"").trim()||!/^\S+@\S+\.\S+$/.test(sender)||!/^\S+@\S+\.\S+$/.test(username))return json({error:"Confirma o servidor, a porta, a segurança e os endereços de email."},400);
        if(!env.SMTP_ENCRYPTION_KEY)return json({error:"Falta configurar o secret SMTP_ENCRYPTION_KEY no Cloudflare antes de guardar as credenciais."},503);
        const existing=await sql.query("SELECT smtp_password_encrypted FROM public.email_settings WHERE id=1");
        let encrypted=String(existing[0]?.smtp_password_encrypted||"");
        if(body.smtp_password){
          const keyMaterial=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(env.SMTP_ENCRYPTION_KEY));
          const key=await crypto.subtle.importKey("raw",keyMaterial,{name:"AES-GCM"},false,["encrypt"]);
          const iv=crypto.getRandomValues(new Uint8Array(12));
          const cipher=await crypto.subtle.encrypt({name:"AES-GCM",iv},key,new TextEncoder().encode(body.smtp_password));
          const bytes=new Uint8Array(iv.length+cipher.byteLength);bytes.set(iv);bytes.set(new Uint8Array(cipher),iv.length);
          encrypted=btoa(String.fromCharCode(...bytes));
        }
        if(!encrypted)return json({error:"Introduz a palavra-passe de aplicação do Gmail."},400);
        const saved=await sql.query("INSERT INTO public.email_settings(id,smtp_host,smtp_port,smtp_security,sender_name,sender_email,smtp_username,smtp_password_encrypted,updated_by,updated_at) VALUES(1,$1,$2,$3,$4,$5,$6,$7,$8::uuid,now()) ON CONFLICT(id) DO UPDATE SET smtp_host=EXCLUDED.smtp_host,smtp_port=EXCLUDED.smtp_port,smtp_security=EXCLUDED.smtp_security,sender_name=EXCLUDED.sender_name,sender_email=EXCLUDED.sender_email,smtp_username=EXCLUDED.smtp_username,smtp_password_encrypted=EXCLUDED.smtp_password_encrypted,updated_by=EXCLUDED.updated_by,updated_at=now() RETURNING smtp_host,smtp_port,smtp_security,sender_name,sender_email,smtp_username,updated_at,true AS password_configured",[host,port,security,String(body.sender_name).trim(),sender,username,encrypted,userId]);
        let authEmailProviderSynced=false;
        let authEmailProviderMessage="A configuração local foi guardada, mas não foi possível sincronizar o SMTP com o Neon Auth.";
        if(env.NEON_API_KEY){
          try{
            const packed=Uint8Array.from(atob(encrypted),ch=>ch.charCodeAt(0));
            const keyMaterial=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(env.SMTP_ENCRYPTION_KEY!));
            const key=await crypto.subtle.importKey("raw",keyMaterial,{name:"AES-GCM"},false,["decrypt"]);
            const passwordBytes=await crypto.subtle.decrypt({name:"AES-GCM",iv:packed.slice(0,12)},key,packed.slice(12));
            const smtpPassword=new TextDecoder().decode(passwordBytes);
            const neonResponse=await fetch("https://console.neon.tech/api/v2/projects/calm-resonance-19267263/branches/br-dry-hat-bhh5ek8p/auth/email_provider",{
              method:"PATCH",
              headers:{"Authorization":"Bearer "+env.NEON_API_KEY,"Content-Type":"application/json"},
              body:JSON.stringify({type:"standard",host,port,username,password:smtpPassword,sender_email:sender,sender_name:String(body.sender_name).trim()})
            });
            if(!neonResponse.ok)throw new Error("Neon Auth respondeu com HTTP "+neonResponse.status+".");
            authEmailProviderSynced=true;
            authEmailProviderMessage="O SMTP Gmail foi também configurado no Neon Auth para os emails de recuperação de password.";
          }catch(syncError){
            authEmailProviderMessage=syncError instanceof Error?syncError.message:"Falha desconhecida ao sincronizar o SMTP com o Neon Auth.";
          }
        }else{
          authEmailProviderMessage="Configura o secret NEON_API_KEY no Cloudflare para sincronizar o Gmail com o Neon Auth.";
        }
        return json({...saved[0],auth_email_provider_synced:authEmailProviderSynced,auth_email_provider_message:authEmailProviderMessage});
      }
      return json({error:"Método não permitido."},405);
    }catch(error){return json({error:error instanceof Error?error.message:"Erro ao guardar as configurações de email."},500);}
  }
  if (resource==="users") {
    try {
      if(request.method==="POST" && parts[4]==="resend-invitation"){
        if(!id)return json({error:"Identificador do utilizador em falta."},400);
        const targets=await sql.query('SELECT n.id,n.name,n.email,COALESCE(u.status,\'pending\') AS status FROM neon_auth."user" n LEFT JOIN public.app_users u ON u.user_id=n.id WHERE n.id=$1::uuid',[id]);
        if(!targets.length)return json({error:"Utilizador não encontrado."},404);
        const target=targets[0];
        const settings=await sql.query("SELECT smtp_host,smtp_port,smtp_security,sender_name,sender_email,smtp_username,smtp_password_encrypted FROM public.email_settings WHERE id=1");
        if(!settings.length||!settings[0].smtp_password_encrypted||!env.SMTP_ENCRYPTION_KEY)return json({error:"O serviço SMTP não está configurado. Verifica as Configurações de email."},503);
        const cfg=settings[0];let mailSocket:ReturnType<typeof connect>|undefined;let stage="desencriptação das credenciais SMTP";
        try{
          const packed=Uint8Array.from(atob(String(cfg.smtp_password_encrypted)),ch=>ch.charCodeAt(0));
          const keyMaterial=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(env.SMTP_ENCRYPTION_KEY));
          const key=await crypto.subtle.importKey("raw",keyMaterial,{name:"AES-GCM"},false,["decrypt"]);
          const decryptedPassword=await crypto.subtle.decrypt({name:"AES-GCM",iv:packed.slice(0,12)},key,packed.slice(12));
          const password=new TextDecoder().decode(decryptedPassword);
          stage="ligação SMTP";
          mailSocket=connect({hostname:String(cfg.smtp_host),port:Number(cfg.smtp_port)},{secureTransport:cfg.smtp_security==="tls"?"on":"starttls"});
          await mailSocket.opened;
          let reader=mailSocket.readable.getReader(),writer=mailSocket.writable.getWriter(),buffer="";
          const read=async()=>{let response="";while(true){const idx=buffer.indexOf("\r\n");if(idx>=0){const line=buffer.slice(0,idx);buffer=buffer.slice(idx+2);response+=line+"\n";if(/^\d{3} /.test(line))return response;if(!/^\d{3}-/.test(line))throw new Error("Resposta SMTP inválida: "+line);continue;}const part=await reader.read();if(part.done)throw new Error("Ligação SMTP encerrada.");buffer+=new TextDecoder().decode(part.value);}};
          const send=async(line:string)=>{await writer.write(new TextEncoder().encode(line+"\r\n"));return read();};
          const expect=(response:string,codes:number[])=>{if(!codes.includes(Number(response.slice(0,3))))throw new Error(response.trim().replace(/\n/g," "));};
          stage="saudação SMTP";expect(await read(),[220]);stage="EHLO";expect(await send("EHLO powertogether.pages.dev"),[250]);
          if(cfg.smtp_security==="starttls"){stage="STARTTLS";expect(await send("STARTTLS"),[220]);reader.releaseLock();writer.releaseLock();mailSocket=mailSocket.startTls();await mailSocket.opened;reader=mailSocket.readable.getReader();writer=mailSocket.writable.getWriter();buffer="";stage="EHLO após TLS";expect(await send("EHLO powertogether.pages.dev"),[250]);}
          stage="autenticação SMTP";expect(await send("AUTH LOGIN"),[334]);expect(await send(btoa(String(cfg.smtp_username))),[334]);expect(await send(btoa(password)),[235]);
          stage="destinatário SMTP";expect(await send("MAIL FROM:<"+String(cfg.sender_email)+">"),[250]);expect(await send("RCPT TO:<"+String(target.email)+">"),[250]);expect(await send("DATA"),[354]);
          const appUrl="https://powertogether.pages.dev/";
          const safeName=String(target.name||"");
          const esc=(v:string)=>v.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
          const subject="Powertogether - Acesso ao portal";
          const plain="Olá "+safeName+",\n\nRelembramos que foi criada uma conta de acesso ao portal Powertogether com este endereço de email.\n\nPara definires ou recuperares a tua password, abre "+appUrl+" e seleciona «Esqueci-me da password» no ecrã de início de sessão. Será enviado um email seguro com a ligação para criares a tua password.\n\nPodes também entrar diretamente na aplicação através deste endereço: "+appUrl+"\n\nSe não estavas à espera desta comunicação, podes ignorá-la.\n\nCom os melhores cumprimentos,\nPowertogether";
          const html='<div style="font-family:Arial,sans-serif;color:#1f2937;max-width:600px;margin:0 auto;padding:24px"><h2 style="color:#1769aa">Bem-vindo à Powertogether</h2><p>Olá '+esc(safeName)+',</p><p>Foi criada uma conta de acesso ao portal Powertogether com este endereço de email.</p><p>Para definires ou recuperares a tua password, abre a aplicação e seleciona <strong>«Esqueci-me da password»</strong> no ecrã de início de sessão. Receberás uma mensagem segura para criares a tua password.</p><p><a href="'+appUrl+'" style="display:inline-block;background:#1769aa;color:#ffffff;text-decoration:none;padding:13px 24px;border-radius:6px;font-weight:bold">Abrir a aplicação Powertogether</a></p><p>Se o botão não funcionar, utiliza este endereço: <a href="'+appUrl+'">'+appUrl+'</a></p><p style="color:#6b7280;font-size:13px">Se não estavas à espera desta comunicação, podes ignorá-la.</p><p>Com os melhores cumprimentos,<br><strong>Powertogether</strong></p></div>';
          const boundary="powertogether_"+crypto.randomUUID().replace(/-/g,"");
          const encodedSubject="=?UTF-8?B?"+btoa(unescape(encodeURIComponent(subject)))+"?=";
          const encodedPlain=btoa(unescape(encodeURIComponent(plain))).match(/.{1,76}/g)?.join("\r\n")||"";
          const encodedHtml=btoa(unescape(encodeURIComponent(html))).match(/.{1,76}/g)?.join("\r\n")||"";
          const fromName="=?UTF-8?B?"+btoa(unescape(encodeURIComponent(String(cfg.sender_name))))+"?=";
          const mail=["From: "+fromName+" <"+String(cfg.sender_email)+">","To: <"+String(target.email)+">","Subject: "+encodedSubject,"MIME-Version: 1.0",'Content-Type: multipart/alternative; boundary="'+boundary+'"',"","--"+boundary,"Content-Type: text/plain; charset=UTF-8","Content-Transfer-Encoding: base64","","",encodedPlain,"--"+boundary,"Content-Type: text/html; charset=UTF-8","Content-Transfer-Encoding: base64","","",encodedHtml,"--"+boundary+"--"].join("\r\n");
          stage="envio do email";expect(await send(mail+"\r\n."),[250]);stage="encerramento";try{await send("QUIT");}catch{}await reader.cancel().catch(()=>{});await writer.close().catch(()=>{});await mailSocket.close();
          return json({success:true,email_sent:true,email:target.email});
        }catch(mailError){if(mailSocket){try{await mailSocket.close();}catch{}}const detail=mailError instanceof Error?mailError.message:"Erro SMTP desconhecido.";return json({error:"Não foi possível enviar o email ("+stage+"): "+detail},502);}
      }
      if(request.method==="GET"){
        const [users,staffRows,athleteRows]=await Promise.all([
          sql.query(`SELECT n.id AS user_id,n.name,n.email,n."createdAt" AS created_at,COALESCE(u.role,'pending') AS role,COALESCE(u.status,'pending') AS status,u.staff_id,u.athlete_id,u.phone,u.read_only,u.approved_at,u.approved_by,s.first_name AS staff_first_name,s.last_name AS staff_last_name,s.role_title,a.full_name AS athlete_full_name,approver.name AS approved_by_name FROM neon_auth."user" n LEFT JOIN public.app_users u ON u.user_id=n.id LEFT JOIN public.staff s ON s.id=u.staff_id LEFT JOIN public.athletes a ON a.id=u.athlete_id LEFT JOIN neon_auth."user" approver ON approver.id=u.approved_by ORDER BY n."createdAt" DESC`),
          sql.query("SELECT id,first_name,last_name,role_title,status,email FROM public.staff ORDER BY last_name,first_name"),
          sql.query("SELECT id,full_name,status,email FROM public.athletes ORDER BY full_name")
        ]);
        return json({users,staff:staffRows,athletes:athleteRows});
      }
      if(request.method==="POST"){
        if(!env.NEON_API_KEY)return json({error:"Falta configurar o secret NEON_API_KEY no Cloudflare para permitir a criação de contas."},503);
        const body=await request.json() as {name?:string;email?:string;role?:string;status?:string;staff_id?:string;athlete_id?:string;read_only?:boolean};
        const name=String(body.name||"").trim(),email=String(body.email||"").trim().toLowerCase();
        const roles=["admin","director_general","sports_director","treasurer","coach","athlete"];
        const statuses=["approved","suspended","pending"];
        if(!name||name.length>255||!/^\S+@\S+\.\S+$/.test(email)||email.length>256||!body.role||!roles.includes(body.role)||!body.status||!statuses.includes(body.status))return json({error:"Indica um nome, email válido, perfil e estado."},400);
        const existing=await sql.query('SELECT id FROM neon_auth."user" WHERE lower(email)=lower($1)',[email]);
        if(existing.length)return json({error:"Já existe uma conta com este endereço de email."},409);
        let staffId:string|null=null,athleteId:string|null=null;
        if(["coach","sports_director","treasurer"].includes(body.role)){
          if(!body.staff_id)return json({error:"Seleciona o elemento de staff associado ao perfil."},400);
          const staffRow=await sql.query("SELECT role_title,status FROM public.staff WHERE id=$1::uuid",[body.staff_id]);
          const expected=body.role==="coach"?"Treinador":body.role==="sports_director"?"Diretor Desportivo":"Tesoureiro";
          if(!staffRow.length||staffRow[0].status!=="active"||staffRow[0].role_title!==expected)return json({error:"O elemento de staff tem de estar ativo e ter a função "+expected+"."},400);
          staffId=body.staff_id;
          if(body.athlete_id){
            const athlete=await sql.query("SELECT id FROM public.athletes WHERE id=$1::uuid AND status='active'",[body.athlete_id]);
            if(!athlete.length)return json({error:"O atleta associado não existe ou está inativo."},400);
            athleteId=body.athlete_id;
          }
        }else if(body.role==="athlete"){
          if(!body.athlete_id)return json({error:"Seleciona o atleta associado ao perfil."},400);
          const athlete=await sql.query("SELECT id FROM public.athletes WHERE id=$1::uuid AND status='active'",[body.athlete_id]);
          if(!athlete.length)return json({error:"O atleta selecionado não existe ou está inativo."},400);
          athleteId=body.athlete_id;
        }
        let authUserId="";
        try{
          const created=await fetch("https://console.neon.tech/api/v2/projects/calm-resonance-19267263/branches/br-dry-hat-bhh5ek8p/auth/users",{
            method:"POST",headers:{"Authorization":"Bearer "+env.NEON_API_KEY,"Content-Type":"application/json"},
            body:JSON.stringify({email,name})
          });
          const createdData=await created.json().catch(()=>({}));
          if(!created.ok)throw new Error(typeof createdData.message==="string"?createdData.message:"O Neon não conseguiu criar a conta de autenticação.");
          authUserId=String(createdData.id||createdData.user?.id||"");
          if(!authUserId)throw new Error("O Neon criou a conta mas não devolveu o identificador.");
          const role=body.status==="pending"?"pending":body.role;
          await sql.query("INSERT INTO public.app_users(user_id,role,status,staff_id,athlete_id,read_only,approved_by,approved_at) VALUES($1::uuid,$2,$3,$4::uuid,$5::uuid,$6,$7::uuid,CASE WHEN $3='approved' THEN now() ELSE NULL END)",[authUserId,role,body.status,staffId,athleteId,Boolean(body.read_only),userId]);
          const settings=await sql.query("SELECT smtp_host,smtp_port,smtp_security,sender_name,sender_email,smtp_username,smtp_password_encrypted FROM public.email_settings WHERE id=1");
          if(!settings.length||!settings[0].smtp_password_encrypted||!env.SMTP_ENCRYPTION_KEY){
            return json({success:true,invitation_sent:false,message:"Conta criada e perfil associado, mas o SMTP integrado não está configurado. Configura o serviço de email e volta a enviar a comunicação.",user_id:authUserId},201);
          }
          const cfg=settings[0];let mailSocket:ReturnType<typeof connect>|undefined;let stage="desencriptação das credenciais SMTP";
          try{
            const packed=Uint8Array.from(atob(String(cfg.smtp_password_encrypted)),ch=>ch.charCodeAt(0));
            const keyMaterial=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(env.SMTP_ENCRYPTION_KEY));
            const key=await crypto.subtle.importKey("raw",keyMaterial,{name:"AES-GCM"},false,["decrypt"]);
            const plain=await crypto.subtle.decrypt({name:"AES-GCM",iv:packed.slice(0,12)},key,packed.slice(12));
            const password=new TextDecoder().decode(plain);
            stage="ligação SMTP";
            mailSocket=connect({hostname:String(cfg.smtp_host),port:Number(cfg.smtp_port)},{secureTransport:cfg.smtp_security==="tls"?"on":"starttls"});
            await mailSocket.opened;
            let reader=mailSocket.readable.getReader(),writer=mailSocket.writable.getWriter(),buffer="";
            const read=async()=>{let response="";while(true){const idx=buffer.indexOf("\r\n");if(idx>=0){const line=buffer.slice(0,idx);buffer=buffer.slice(idx+2);response+=line+"\n";if(/^\d{3} /.test(line))return response;if(!/^\d{3}-/.test(line))throw new Error("Resposta SMTP inválida: "+line);continue;}const part=await reader.read();if(part.done)throw new Error("Ligação SMTP encerrada.");buffer+=new TextDecoder().decode(part.value);}};
            const send=async(line:string)=>{await writer.write(new TextEncoder().encode(line+"\r\n"));return read();};
            const expect=(response:string,codes:number[])=>{if(!codes.includes(Number(response.slice(0,3))))throw new Error(response.trim().replace(/\n/g," "));};
            stage="saudação SMTP";expect(await read(),[220]);stage="EHLO";expect(await send("EHLO powertogether.pages.dev"),[250]);
            if(cfg.smtp_security==="starttls"){stage="STARTTLS";expect(await send("STARTTLS"),[220]);reader.releaseLock();writer.releaseLock();mailSocket=mailSocket.startTls();await mailSocket.opened;reader=mailSocket.readable.getReader();writer=mailSocket.writable.getWriter();buffer="";stage="EHLO após TLS";expect(await send("EHLO powertogether.pages.dev"),[250]);}
            stage="autenticação SMTP";expect(await send("AUTH LOGIN"),[334]);expect(await send(btoa(String(cfg.smtp_username))),[334]);expect(await send(btoa(password)),[235]);
            stage="destinatário SMTP";expect(await send("MAIL FROM:<"+String(cfg.sender_email)+">"),[250]);expect(await send("RCPT TO:<"+email+">"),[250]);expect(await send("DATA"),[354]);
            const appUrl="https://powertogether.pages.dev/";
            const safeName=name.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
            const subject="Powertogether - Acesso ao portal";
            const body="Olá "+name+",\n\nFoi criada uma conta de acesso ao portal Powertogether com este endereço de email.\n\nPara definires ou recuperares a tua password, abre "+appUrl+" e seleciona «Esqueci-me da password» no ecrã de início de sessão. Será enviado um email seguro com a ligação para criares a tua password.\n\nPodes também entrar diretamente na aplicação através deste endereço: "+appUrl+"\n\nSe não estavas à espera desta comunicação, podes ignorá-la.\n\nCom os melhores cumprimentos,\nPowertogether";
            const html='<div style="font-family:Arial,sans-serif;color:#1f2937;max-width:600px;margin:0 auto;padding:24px"><h2 style="color:#1769aa">Bem-vindo à Powertogether</h2><p>Olá '+safeName+',</p><p>Foi criada uma conta de acesso ao portal Powertogether com este endereço de email.</p><p>Para definires ou recuperares a tua password, abre a aplicação e seleciona <strong>«Esqueci-me da password»</strong> no ecrã de início de sessão. Receberás uma mensagem segura para criares a tua password.</p><p><a href="'+appUrl+'" style="display:inline-block;background:#1769aa;color:#ffffff;text-decoration:none;padding:13px 24px;border-radius:6px;font-weight:bold">Abrir a aplicação Powertogether</a></p><p>Se o botão não funcionar, utiliza este endereço: <a href="'+appUrl+'">'+appUrl+'</a></p><p style="color:#6b7280;font-size:13px">Se não estavas à espera desta comunicação, podes ignorá-la.</p><p>Com os melhores cumprimentos,<br><strong>Powertogether</strong></p></div>';
            const boundary="powertogether_"+crypto.randomUUID().replace(/-/g,"");
            const encodedSubject="=?UTF-8?B?"+btoa(unescape(encodeURIComponent(subject)))+"?=";
            const encodedBody=btoa(unescape(encodeURIComponent(body))).match(/.{1,76}/g)?.join("\r\n")||"";
            const encodedHtml=btoa(unescape(encodeURIComponent(html))).match(/.{1,76}/g)?.join("\r\n")||"";
            const fromName="=?UTF-8?B?"+btoa(unescape(encodeURIComponent(String(cfg.sender_name))))+"?=";
            const mail=["From: "+fromName+" <"+String(cfg.sender_email)+">","To: <"+email+">","Subject: "+encodedSubject,"MIME-Version: 1.0",'Content-Type: multipart/alternative; boundary="'+boundary+'"',"","--"+boundary,"Content-Type: text/plain; charset=UTF-8","Content-Transfer-Encoding: base64","","",encodedBody,"--"+boundary,"Content-Type: text/html; charset=UTF-8","Content-Transfer-Encoding: base64","","",encodedHtml,"--"+boundary+"--"].join("\r\n");
            stage="envio do email";expect(await send(mail+"\r\n."),[250]);stage="encerramento";try{await send("QUIT");}catch{}await reader.cancel().catch(()=>{});await writer.close().catch(()=>{});await mailSocket.close();
            return json({success:true,invitation_sent:true,user_id:authUserId},201);
          }catch(mailError){
            if(mailSocket){try{await mailSocket.close();}catch{}}
            const detail=mailError instanceof Error?mailError.message:"Erro SMTP desconhecido.";
            return json({success:true,invitation_sent:false,message:"Conta criada, mas o email não foi enviado ("+stage+"): "+detail,user_id:authUserId},201);
          }
        }catch(error){
          if(authUserId){
            try{await fetch("https://console.neon.tech/api/v2/projects/calm-resonance-19267263/branches/br-dry-hat-bhh5ek8p/auth/users/"+encodeURIComponent(authUserId),{method:"DELETE",headers:{"Authorization":"Bearer "+env.NEON_API_KEY}});}catch{}
          }
          const message=error instanceof Error?error.message:"Erro ao criar utilizador.";
          if(message.includes("duplicate key"))return json({error:"Este elemento de staff ou atleta já está associado a outra conta."},409);
          return json({error:message},500);
        }
      }
      if(request.method==="PUT"){
        const body=await request.json() as {user_id?:string;role?:string;status?:string;staff_id?:string;athlete_id?:string;read_only?:boolean};
        const roles=["admin","director_general","sports_director","treasurer","coach","athlete","pending"];
        const statuses=["approved","suspended","pending"];
        if(!body.user_id||!body.role||!roles.includes(body.role)||!body.status||!statuses.includes(body.status))return json({error:"Confirma o utilizador, perfil e estado do acesso."},400);
        const target=await sql.query('SELECT id FROM neon_auth."user" WHERE id=$1::uuid',[body.user_id]);
        if(!target.length)return json({error:"Conta de autenticação não encontrada."},404);
        if(body.user_id===userId&&(body.status!=="approved"||body.role!=="admin"))return json({error:"Não podes suspender a tua própria conta nem retirar o teu perfil de Administrador."},409);
        if(body.status==="approved"&&body.role==="pending")return json({error:"Seleciona um perfil antes de ativar o acesso."},400);
        let staffId:string|null=null,athleteId:string|null=null;
        if(["coach","sports_director","treasurer"].includes(body.role)){
          if(!body.staff_id)return json({error:"Seleciona o elemento de staff associado ao perfil."},400);
          const staffRow=await sql.query("SELECT role_title,status FROM public.staff WHERE id=$1::uuid",[body.staff_id]);
          const expected=body.role==="coach"?"Treinador":body.role==="sports_director"?"Diretor Desportivo":"Tesoureiro";
          if(!staffRow.length||staffRow[0].status!=="active"||staffRow[0].role_title!==expected)return json({error:"O elemento de staff tem de estar ativo e ter a função "+expected+"."},400);
          staffId=body.staff_id;
          if(body.athlete_id){
            const athlete=await sql.query("SELECT id FROM public.athletes WHERE id=$1::uuid AND status='active'",[body.athlete_id]);
            if(!athlete.length)return json({error:"O atleta associado não existe ou está inativo."},400);
            athleteId=body.athlete_id;
          }
        }else if(body.role==="athlete"){
          if(!body.athlete_id)return json({error:"Seleciona o atleta associado ao perfil."},400);
          const athlete=await sql.query("SELECT id FROM public.athletes WHERE id=$1::uuid AND status='active'",[body.athlete_id]);
          if(!athlete.length)return json({error:"O atleta selecionado não existe ou está inativo."},400);
          athleteId=body.athlete_id;
        }
        const role=body.status==="pending"?"pending":body.role;
        const saved=await sql.query("INSERT INTO public.app_users(user_id,role,status,staff_id,athlete_id,read_only,approved_by,approved_at) VALUES($1::uuid,$2,$3,$4::uuid,$5::uuid,$6,$7::uuid,CASE WHEN $3='approved' THEN now() ELSE NULL END) ON CONFLICT(user_id) DO UPDATE SET role=EXCLUDED.role,status=EXCLUDED.status,staff_id=EXCLUDED.staff_id,athlete_id=EXCLUDED.athlete_id,read_only=EXCLUDED.read_only,approved_by=CASE WHEN EXCLUDED.status='approved' THEN EXCLUDED.approved_by ELSE app_users.approved_by END,approved_at=CASE WHEN EXCLUDED.status='approved' THEN COALESCE(app_users.approved_at,now()) ELSE app_users.approved_at END RETURNING user_id,role,status,staff_id,athlete_id,read_only,approved_at",[body.user_id,role,body.status,staffId,athleteId,Boolean(body.read_only),userId]);
        return json(saved[0]);
      }
      return json({error:"Método não permitido."},405);
    }catch(error){
      const message=error instanceof Error?error.message:"Erro ao gerir utilizadores.";
      if(message.includes("duplicate key"))return json({error:"Este elemento de staff ou atleta já está associado a outra conta."},409);
      return json({error:"Não foi possível gerir o utilizador."},500);
    }
  }
  if (resource==="access-requests") {
    try {
      if (request.method==="GET") {
        const requests=await sql.query(`SELECT u.user_id,u.role,u.status,u.athlete_id,u.staff_id,u.phone,u.created_at,u.approved_at,u.approved_by,n.name,n.email,a.full_name AS athlete_full_name,s.first_name AS staff_first_name,s.last_name AS staff_last_name,s.role_title,approver.name AS approved_by_name,approver.email AS approved_by_email FROM public.app_users u LEFT JOIN neon_auth."user" n ON n.id=u.user_id LEFT JOIN public.athletes a ON a.id=u.athlete_id LEFT JOIN public.staff s ON s.id=u.staff_id LEFT JOIN neon_auth."user" approver ON approver.id=u.approved_by WHERE u.status IN ('pending','approved') ORDER BY CASE WHEN u.status='pending' THEN 0 ELSE 1 END,u.created_at DESC`);
        return json(requests);
      }
      if (request.method==="POST") {
        const body=await request.json() as {user_id?:string;role?:string};
        const allowed=["director_general","sports_director","treasurer","coach","athlete"];
        if(!body.user_id||!body.role||!allowed.includes(body.role)) return json({error:"Seleciona o perfil a atribuir."},400);
        const found=await sql.query("SELECT athlete_id,staff_id,status FROM public.app_users WHERE user_id=$1::uuid",[body.user_id]);
        if(!found.length||found[0].status!=="pending") return json({error:"Este pedido já foi tratado ou não existe."},404);
        if(body.role==="athlete"&&!found[0].athlete_id) return json({error:"A conta não está associada a um atleta."},400);
        if(["coach","sports_director","treasurer"].includes(body.role)) {
          if(!found[0].staff_id) return json({error:"A conta não está associada a um elemento do staff."},400);
          const staffRow=await sql.query("SELECT role_title,status FROM public.staff WHERE id=$1::uuid",[found[0].staff_id]);
          const expected=body.role==="coach"?"Treinador":body.role==="sports_director"?"Diretor Desportivo":"Tesoureiro";
          if(!staffRow.length||staffRow[0].status!=="active"||staffRow[0].role_title!==expected) return json({error:"A função selecionada não corresponde ao registo de staff associado."},400);
        }
        const updated=await sql.query("UPDATE public.app_users SET role=$1,status='approved',approved_by=$2::uuid,approved_at=now() WHERE user_id=$3::uuid AND status='pending' RETURNING user_id,role,status",[body.role,userId,body.user_id]);
        return json(updated[0]||{error:"O pedido já foi tratado."},updated.length?200:409);
      }
      return json({error:"Método não permitido."},405);
    } catch(error) {
      return json({error:error instanceof Error?error.message:"Erro ao processar pedidos de acesso."},500);
    }
  }

  if(resource==="competitions" || resource==="competition-games" || resource==="competition-game-callup" || resource==="competition-game-sheet"){
    const canManageGames=["admin","sports_director","coach"].includes(String(account.role));
    if(resource==="competitions" && request.method!=="GET" && !["admin","sports_director"].includes(String(account.role)))return json({error:"Não tens permissões para gerir competições."},403);
    if(resource==="competitions" && request.method==="GET" && !["admin","sports_director","coach"].includes(String(account.role)))return json({error:"Não tens permissões para consultar competições."},403);
    if(resource==="competition-games" && request.method==="GET" && !canManageGames)return json({error:"Não tens permissões para consultar jogos."},403);
    if(resource==="competition-games" && ["PUT"].includes(request.method) && !canManageGames)return json({error:"Não tens permissões para editar jogos."},403);
    if(resource==="competition-games" && ["POST","DELETE"].includes(request.method) && !["admin","sports_director"].includes(String(account.role)))return json({error:"Não tens permissões para criar ou eliminar jogos."},403);
    if(resource==="competition-game-callup" && !canManageGames)return json({error:"Não tens permissões para gerir convocatórias."},403);
    if(resource==="competition-game-sheet" && request.method!=="GET")return json({error:"Método não permitido."},405);
    if(resource==="competition-game-sheet" && !canManageGames)return json({error:"Não tens permissões para consultar fichas de jogo."},403);
    try{
      if(resource==="competition-game-sheet"){
        if(request.method!=="GET")return json({error:"Método não permitido."},405);
        const gameId=url.searchParams.get("game_id")||id;
        if(!gameId)return json({error:"Indica o jogo."},400);
        const rows=await sql.query("SELECT cg.*,c.organizer,c.name AS competition_name,s.name AS season_name,g.name AS age_group_name,sag.head_coach_id,sag.assistant_coach_id,sag.assistant_coach_2_id,sag.sports_director_id,sag.deputy_sports_director_id FROM public.competition_games cg JOIN public.competitions c ON c.id=cg.competition_id JOIN public.season_age_groups sag ON sag.id=c.season_age_group_id JOIN public.seasons s ON s.id=sag.season_id JOIN public.age_groups g ON g.id=sag.age_group_id WHERE cg.id=$1::uuid",[gameId]);
        if(!rows.length)return json({error:"Jogo não encontrado."},404);
        const game=rows[0];
        const athletes=await sql.query("SELECT a.full_name,a.inatel_number,ar.jersey_number,ar.team_role FROM public.competition_game_callups cgc JOIN public.athletes a ON a.id=cgc.athlete_id JOIN public.athlete_registrations ar ON ar.athlete_id=a.id JOIN public.competition_games cg ON cg.id=cgc.game_id JOIN public.competitions c ON c.id=cg.competition_id JOIN public.season_age_groups sag ON sag.id=c.season_age_group_id AND sag.season_id=ar.season_id AND sag.age_group_id=ar.age_group_id LEFT JOIN public.competition_game_availability cga ON cga.game_id=cgc.game_id AND cga.athlete_id=a.id WHERE cgc.game_id=$1::uuid AND cgc.selected=true AND ar.availability='available' AND COALESCE(cga.availability,'available')='available' ORDER BY a.full_name",[gameId]);
        const staffIds=[game.head_coach_id,game.assistant_coach_id,game.assistant_coach_2_id,game.sports_director_id,game.deputy_sports_director_id];
        const staffRows=staffIds.filter(Boolean).length?await sql.query("SELECT st.id,st.first_name,st.last_name,st.inatel_number,COALESCE(gsc.selected,false) AS selected FROM public.staff st LEFT JOIN public.competition_game_staff_callups gsc ON gsc.staff_id=st.id AND gsc.game_id=$2::uuid WHERE st.id=ANY($1::uuid[])",[staffIds.filter(Boolean),gameId]):[];
        const staffMap=new Map(staffRows.map((x:Record<string,unknown>)=>[String(x.id),x]));
        return json({game,athletes,agents:staffIds.map((id:unknown)=>id?staffMap.get(String(id))||null:null)});
      }
      if(resource==="competition-game-callup"){
        await sql.query("CREATE TABLE IF NOT EXISTS public.competition_game_availability (game_id uuid NOT NULL REFERENCES public.competition_games(id) ON DELETE CASCADE, athlete_id uuid NOT NULL REFERENCES public.athletes(id) ON DELETE CASCADE, availability text NOT NULL DEFAULT 'available' CHECK (availability IN ('available','unavailable')), reason text, updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(game_id,athlete_id))");
        const gameId=url.searchParams.get("game_id")||id;
        if(!gameId)return json({error:"Indica o jogo."},400);
        const game=await sql.query("SELECT cg.id,c.season_age_group_id,sag.season_id,sag.age_group_id,cg.status FROM public.competition_games cg JOIN public.competitions c ON c.id=cg.competition_id JOIN public.season_age_groups sag ON sag.id=c.season_age_group_id WHERE cg.id=$1::uuid",[gameId]);
        if(!game.length)return json({error:"Jogo não encontrado."},404);
        if(request.method==="GET"){
          const rows=await sql.query("SELECT a.id,a.full_name,a.nickname,a.athlete_code,a.photo_key,ar.availability AS registration_availability,ar.availability_reason AS registration_availability_reason,cga.availability AS game_availability,cga.reason AS game_availability_reason,ar.team_role,ar.jersey_number,COALESCE(cgc.selected,false) AS callup_selected FROM public.athlete_registrations ar JOIN public.athletes a ON a.id=ar.athlete_id LEFT JOIN public.competition_game_availability cga ON cga.game_id=$1::uuid AND cga.athlete_id=a.id LEFT JOIN public.competition_game_callups cgc ON cgc.game_id=$1::uuid AND cgc.athlete_id=a.id WHERE ar.season_id=$2::uuid AND ar.age_group_id=$3::uuid AND ar.status='active' AND a.status='active' ORDER BY a.full_name",[gameId,game[0].season_id,game[0].age_group_id]);
          return json(rows.map((player:Record<string,unknown>)=>{const gameStatus=String(player.game_availability||"").trim().toLowerCase();const registrationStatus=String(player.registration_availability||"").trim().toLowerCase();const gameUnavailable=gameStatus==="unavailable";const registrationUnavailable=registrationStatus==="unavailable";return {...player,game_availability:gameStatus||"available",availability:gameUnavailable||registrationUnavailable?"unavailable":"available",availability_reason:gameUnavailable?player.game_availability_reason||null:registrationUnavailable?player.registration_availability_reason||null:null,selected:Boolean(player.callup_selected)&&!gameUnavailable&&!registrationUnavailable};}));
        }
        if(request.method==="PUT"){
          if(game[0].status==="played")return json({error:"Não é possível alterar a convocatória de um jogo realizado."},409);
          const body=await request.json() as {athlete_ids?:string[];staff_ids?:string[]};
          if(!Array.isArray(body.athlete_ids)||!Array.isArray(body.staff_ids))return json({error:"Indica os atletas e agentes desportivos convocados."},400);
          const active=await sql.query("SELECT ar.athlete_id FROM public.athlete_registrations ar JOIN public.athletes a ON a.id=ar.athlete_id LEFT JOIN public.competition_game_availability cga ON cga.game_id=$3::uuid AND cga.athlete_id=ar.athlete_id WHERE ar.season_id=$1::uuid AND ar.age_group_id=$2::uuid AND ar.status='active' AND a.status='active' AND ar.availability='available' AND COALESCE(cga.availability,'available')='available'",[game[0].season_id,game[0].age_group_id,gameId]);
          const allowed=new Set(active.map((x:Record<string,unknown>)=>String(x.athlete_id)));
          const selected=[...new Set(body.athlete_ids.map(String))];
          if(selected.some(x=>!allowed.has(x)))return json({error:"A convocatória contém atletas que não estão inscritos e ativos neste escalão."},400);
          await sql.query("DELETE FROM public.competition_game_callups WHERE game_id=$1::uuid",[gameId]);
          if(selected.length)await sql.query("INSERT INTO public.competition_game_callups(game_id,athlete_id,selected) SELECT $1::uuid,unnest($2::uuid[]),true",[gameId,selected]);
          const assigned=await sql.query("SELECT head_coach_id,assistant_coach_id,assistant_coach_2_id,sports_director_id,deputy_sports_director_id FROM public.season_age_groups WHERE id=(SELECT c.season_age_group_id FROM public.competitions c JOIN public.competition_games cg ON cg.competition_id=c.id WHERE cg.id=$1::uuid)",[gameId]);
          const allowedStaff=new Set([assigned[0]?.head_coach_id,assigned[0]?.assistant_coach_id,assigned[0]?.assistant_coach_2_id,assigned[0]?.sports_director_id,assigned[0]?.deputy_sports_director_id].filter(Boolean).map(String));
          const selectedStaff=[...new Set(body.staff_ids.map(String))];
          if(selectedStaff.some(x=>!allowedStaff.has(x)))return json({error:"A seleção contém elementos que não estão atribuídos a esta equipa."},400);
          await sql.query("DELETE FROM public.competition_game_staff_callups WHERE game_id=$1::uuid",[gameId]);
          if(selectedStaff.length)await sql.query("INSERT INTO public.competition_game_staff_callups(game_id,staff_id,selected) SELECT $1::uuid,unnest($2::uuid[]),true",[gameId,selectedStaff]);
          return json({success:true,selected_count:selected.length,selected_staff_count:selectedStaff.length});
        }
      }
      if(resource==="competitions"){
        if(request.method==="GET"){
          const rows=await sql.query("SELECT c.*,sag.season_id,sag.age_group_id,s.name AS season_name,s.status AS season_status,g.name AS age_group_name,(SELECT COUNT(*)::int FROM public.competition_games cg WHERE cg.competition_id=c.id) AS games_count FROM public.competitions c JOIN public.season_age_groups sag ON sag.id=c.season_age_group_id JOIN public.seasons s ON s.id=sag.season_id JOIN public.age_groups g ON g.id=sag.age_group_id WHERE ($1<>'sports_director' OR EXISTS(SELECT 1 FROM public.season_age_groups assigned WHERE assigned.id=sag.id AND (assigned.sports_director_id=$2::uuid OR assigned.deputy_sports_director_id=$2::uuid))) ORDER BY s.name DESC,g.name,c.name",[String(account.role),account.staff_id||null]);
          return json(rows);
        }
        if(request.method==="POST" || request.method==="PUT"){
          const body=await request.json() as {season_age_group_id?:string;name?:string;organizer?:string;notes?:string;status?:string};
          const name=String(body.name||"").trim();
          if(!name||name.length>200)return json({error:"Indica o nome da competição (máximo 200 caracteres)."},400);
          if(request.method==="POST"){
            if(!body.season_age_group_id)return json({error:"Seleciona a época e o escalão."},400);
            const scope=await sql.query("SELECT id FROM public.season_age_groups WHERE id=$1::uuid",[body.season_age_group_id]);if(account.role==="sports_director"){if(!account.staff_id)return json({error:"A conta não está associada a um Diretor Desportivo."},403);const assigned=await sql.query("SELECT id FROM public.season_age_groups WHERE id=$1::uuid AND (sports_director_id=$2::uuid OR deputy_sports_director_id=$2::uuid)",[body.season_age_group_id,account.staff_id]);if(!assigned.length)return json({error:"Só podes gerir competições da tua época e escalão atribuídos."},403);}
            if(!scope.length)return json({error:"A combinação de época e escalão não existe."},400);
            const created=await sql.query("INSERT INTO public.competitions(season_age_group_id,name,organizer,notes,status) VALUES($1::uuid,$2,$3,$4,$5) RETURNING *",[body.season_age_group_id,name,String(body.organizer||"").trim()||null,String(body.notes||"").trim()||null,body.status||"active"]);
            return json(created[0],201);
          }
          if(!id)return json({error:"Identificador da competição em falta."},400);
          if(account.role==="sports_director"){const allowed=await sql.query("SELECT 1 FROM public.competitions c JOIN public.season_age_groups sag ON sag.id=c.season_age_group_id WHERE c.id=$1::uuid AND (sag.sports_director_id=$2::uuid OR sag.deputy_sports_director_id=$2::uuid)",[id,account.staff_id]);if(!allowed.length)return json({error:"Só podes gerir competições da tua época e escalão atribuídos."},403);}
          const updated=await sql.query("UPDATE public.competitions SET name=$1,organizer=$2,notes=$3,status=$4,updated_at=now() WHERE id=$5::uuid RETURNING *",[name,String(body.organizer||"").trim()||null,String(body.notes||"").trim()||null,body.status||"active",id]);
          return updated.length?json(updated[0]):json({error:"Competição não encontrada."},404);
        }
        if(request.method==="DELETE"){
          if(!id)return json({error:"Identificador da competição em falta."},400);
          if(account.role==="sports_director"){const allowed=await sql.query("SELECT 1 FROM public.competitions c JOIN public.season_age_groups sag ON sag.id=c.season_age_group_id WHERE c.id=$1::uuid AND (sag.sports_director_id=$2::uuid OR sag.deputy_sports_director_id=$2::uuid)",[id,account.staff_id]);if(!allowed.length)return json({error:"Só podes gerir competições da tua época e escalão atribuídos."},403);}
          const deleted=await sql.query("DELETE FROM public.competitions WHERE id=$1::uuid RETURNING id",[id]);
          return deleted.length?json({success:true}):json({error:"Competição não encontrada."},404);
        }
      }else{
        if(request.method==="GET"){
          const competitionId=url.searchParams.get("competition_id");
          if(!competitionId)return json({error:"Indica a competição."},400);
          const rows=await sql.query("SELECT cg.*,(EXISTS(SELECT 1 FROM public.competition_game_callups cgc WHERE cgc.game_id=cg.id AND cgc.selected=true)) AS callup_saved FROM public.competition_games cg WHERE cg.competition_id=$1::uuid ORDER BY cg.scheduled_at,cg.id",[competitionId]);
          return json(rows);
        }
        if(request.method==="POST"){
          const body=await request.json() as {competition_id?:string;game_number?:string;scheduled_at?:string;opponent?:string;city?:string;pavilion?:string;home_away?:string;power_score?:number|string|null;opponent_score?:number|string|null;status?:string;notes?:string};
          const opponent=String(body.opponent||"").trim(),date=String(body.scheduled_at||"");
          if(!body.competition_id||!opponent||!date||!Number.isFinite(Date.parse(date))||!["home","away"].includes(String(body.home_away)))return json({error:"Preenche a data/hora, adversário e se o jogo é em casa ou fora."},400);
          if(account.role==="sports_director"){const allowed=await sql.query("SELECT 1 FROM public.competitions c JOIN public.season_age_groups sag ON sag.id=c.season_age_group_id WHERE c.id=$1::uuid AND (sag.sports_director_id=$2::uuid OR sag.deputy_sports_director_id=$2::uuid)",[body.competition_id,account.staff_id]);if(!allowed.length)return json({error:"Só podes gerir jogos das tuas competições atribuídas."},403);}
          const status=String(body.status||"scheduled"),powerScore=body.power_score===""||body.power_score==null?null:Number(body.power_score),opponentScore=body.opponent_score===""||body.opponent_score==null?null:Number(body.opponent_score);
          if(!["scheduled","played","postponed","cancelled"].includes(status))return json({error:"Estado do jogo inválido."},400);
          if(status==="played"&&(!Number.isInteger(powerScore)||!Number.isInteger(opponentScore)||powerScore!<0||opponentScore!<0))return json({error:"Para marcar o jogo como realizado, indica os dois resultados."},400);
          const created=await sql.query("INSERT INTO public.competition_games(competition_id,game_number,scheduled_at,opponent,city,pavilion,home_away,power_score,opponent_score,status,notes) VALUES($1::uuid,$2,$3::timestamptz,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *",[body.competition_id,String(body.game_number||"").trim()||null,date,opponent,String(body.city||"").trim()||null,String(body.pavilion||"").trim()||null,body.home_away,powerScore,opponentScore,status,String(body.notes||"").trim()||null]);
          return json(created[0],201);
        }
        if(request.method==="PUT"){
          if(!id)return json({error:"Identificador do jogo em falta."},400);
          const body=await request.json() as {game_number?:string;scheduled_at?:string;opponent?:string;city?:string;pavilion?:string;home_away?:string;power_score?:number|string|null;opponent_score?:number|string|null;status?:string;notes?:string};
          if(account.role==="sports_director"){const allowed=await sql.query("SELECT 1 FROM public.competition_games cg JOIN public.competitions c ON c.id=cg.competition_id JOIN public.season_age_groups sag ON sag.id=c.season_age_group_id WHERE cg.id=$1::uuid AND (sag.sports_director_id=$2::uuid OR sag.deputy_sports_director_id=$2::uuid)",[id,account.staff_id]);if(!allowed.length)return json({error:"Só podes gerir jogos das tuas competições atribuídas."},403);}
          const opponent=String(body.opponent||"").trim(),date=String(body.scheduled_at||"");
          const status=String(body.status||"scheduled"),powerScore=body.power_score===""||body.power_score==null?null:Number(body.power_score),opponentScore=body.opponent_score===""||body.opponent_score==null?null:Number(body.opponent_score);
          if(!opponent||!date||!Number.isFinite(Date.parse(date))||!["home","away"].includes(String(body.home_away))||!["scheduled","played","postponed","cancelled"].includes(status))return json({error:"Confirma a data/hora, adversário, cidade, casa/fora e estado."},400);
          if(status==="played"&&(!Number.isInteger(powerScore)||!Number.isInteger(opponentScore)||powerScore!<0||opponentScore!<0))return json({error:"Para marcar o jogo como realizado, indica os dois resultados."},400);
          const updated=await sql.query("UPDATE public.competition_games SET game_number=$1,scheduled_at=$2::timestamptz,opponent=$3,city=$4,pavilion=$5,home_away=$6,power_score=$7,opponent_score=$8,status=$9,notes=$10,updated_at=now() WHERE id=$11::uuid RETURNING *",[String(body.game_number||"").trim()||null,date,opponent,String(body.city||"").trim()||null,String(body.pavilion||"").trim()||null,body.home_away,powerScore,opponentScore,status,String(body.notes||"").trim()||null,id]);
          return updated.length?json(updated[0]):json({error:"Jogo não encontrado."},404);
        }
        if(request.method==="DELETE"){
          if(!id)return json({error:"Identificador do jogo em falta."},400);
          const deleted=await sql.query("DELETE FROM public.competition_games WHERE id=$1::uuid RETURNING id",[id]);
          return deleted.length?json({success:true}):json({error:"Jogo não encontrado."},404);
        }
      }
      return json({error:"Método não permitido."},405);
    }catch(error){
      const message=error instanceof Error?error.message:"Erro inesperado.";
      if(message.includes("duplicate key"))return json({error:"Já existe uma competição com esse nome nesta época e escalão."},409);
      if(message.includes("foreign key"))return json({error:"A época, escalão ou competição selecionada já não existe."},409);
      return json({error:"Não foi possível guardar os dados da competição. "+message},500);
    }
  }
  if(resource==="director-scope" && isSportsDirector && request.method==="GET"){
    if(!account.staff_id)return json({error:"A conta não está associada a um registo de Diretor Desportivo."},403);
    const assigned=await sql.query(`SELECT DISTINCT sag.id AS season_age_group_id,sag.season_id,sag.age_group_id,s.name AS season_name,s.status AS season_status,g.name AS age_group_name,g.min_birth_year,g.max_birth_year FROM public.season_age_groups sag JOIN public.seasons s ON s.id=sag.season_id JOIN public.age_groups g ON g.id=sag.age_group_id WHERE sag.sports_director_id=$1::uuid OR sag.deputy_sports_director_id=$1::uuid ORDER BY s.name DESC,g.name`,[account.staff_id]);
    return json(assigned);
  }
  if (resource==="finance") {
    try {
      if(parts[3]==="deliveries"){
        if(!["admin","director_general","sports_director","treasurer"].includes(String(account.role)))return json({error:"Não tens permissões para consultar entregas de dinheiro."},403);
        if(request.method==="GET"){
          if(account.role==="sports_director"&&!account.staff_id)return json({error:"A conta não está associada a um registo de Diretor Desportivo."},403);
      if(account.role==="coach"&&!account.staff_id)return json({error:"A conta não está associada a um registo de Treinador."},403);
          const deliveries=await sql.query("SELECT cd.id,cd.amount,cd.status,cd.notes,cd.rejection_reason,cd.created_at,cd.processed_at,cd.director_staff_id,cd.created_by_user_id,cd.processed_by_user_id,d.first_name||' '||d.last_name AS director_name,creator.name AS created_by_name,creator.email AS created_by_email,processor.name AS processed_by_name,processor.email AS processed_by_email FROM public.cash_deliveries cd JOIN public.staff d ON d.id=cd.director_staff_id LEFT JOIN neon_auth.\"user\" creator ON creator.id=cd.created_by_user_id LEFT JOIN neon_auth.\"user\" processor ON processor.id=cd.processed_by_user_id WHERE ($1<>'sports_director' OR cd.director_staff_id=$2::uuid) ORDER BY CASE WHEN cd.status='pending' THEN 0 ELSE 1 END,cd.created_at DESC",[String(account.role),account.staff_id||null]);
          return json({deliveries});
        }
        if(request.method==="POST"){
          const body=await request.json() as {action?:string;amount?:number;notes?:string;delivery_id?:string;rejection_reason?:string};
          if(body.action==="create"){
            if(account.role!=="sports_director"||!account.staff_id)return json({error:"Apenas o Diretor Desportivo pode registar uma entrega da sua caixa."},403);
            const amount=Number(body.amount);
            if(!Number.isFinite(amount)||amount<=0||Math.abs(amount*100-Math.round(amount*100))>0.00001)return json({error:"Indica um valor positivo, com um máximo de duas casas decimais."},400);
            const created=await sql.query("WITH locked AS (SELECT id FROM public.staff WHERE id=$1::uuid AND status='active' AND role_title='Diretor Desportivo' FOR UPDATE), balance AS (SELECT COALESCE((SELECT SUM(amount) FROM public.payments WHERE recorded_by_staff_id=$1::uuid AND method='cash'),0)-COALESCE((SELECT SUM(amount) FROM public.cash_deliveries WHERE director_staff_id=$1::uuid AND status IN ('pending','confirmed')),0) AS available), inserted AS (INSERT INTO public.cash_deliveries(director_staff_id,amount,status,notes,created_by_user_id) SELECT $1::uuid,$2,'pending',NULLIF($3,''),$4::uuid FROM locked,balance WHERE $2<=balance.available RETURNING *) SELECT inserted.*,balance.available FROM inserted CROSS JOIN balance",[account.staff_id,amount,String(body.notes||"").trim(),userId]);
            if(!created.length){
              const current=await sql.query("SELECT COALESCE((SELECT SUM(amount) FROM public.payments WHERE recorded_by_staff_id=$1::uuid AND method='cash'),0)-COALESCE((SELECT SUM(amount) FROM public.cash_deliveries WHERE director_staff_id=$1::uuid AND status IN ('pending','confirmed')),0) AS available",[account.staff_id]);
              return json({error:"O valor indicado excede o saldo disponível em caixa ("+Number(current[0]?.available||0).toFixed(2)+" €)."},409);
            }
            return json({delivery:created[0]},201);
          }
          if(body.action==="confirm"||body.action==="reject"){
            if(!["treasurer","admin"].includes(String(account.role)))return json({error:"Apenas a Tesouraria pode confirmar ou rejeitar uma entrega."},403);
            if(!body.delivery_id)return json({error:"Indica a entrega a processar."},400);
            if(body.action==="reject"&&!String(body.rejection_reason||"").trim())return json({error:"Indica o motivo da rejeição."},400);
            const updated=body.action==="confirm"
              ? await sql.query("UPDATE public.cash_deliveries SET status='confirmed',confirmed_by_user_id=$2::uuid,confirmed_at=now(),processed_by_user_id=$2::uuid,processed_at=now(),updated_at=now() WHERE id=$1::uuid AND status='pending' RETURNING id,amount,status,processed_at",[body.delivery_id,userId])
              : await sql.query("UPDATE public.cash_deliveries SET status='rejected',rejection_reason=$2,processed_by_user_id=$3::uuid,processed_at=now(),updated_at=now() WHERE id=$1::uuid AND status='pending' RETURNING id,amount,status,rejection_reason,processed_at",[body.delivery_id,String(body.rejection_reason).trim(),userId]);
            if(!updated.length)return json({error:"Esta entrega já foi processada ou não existe."},409);
            return json({delivery:updated[0]});
          }
          return json({error:"Ação de entrega desconhecida."},400);
        }
        return json({error:"Método não permitido."},405);
      }
      if(parts[3]==="cash-flow" && request.method==="GET"){
        if(account.role==="treasurer"||account.role==="coach")return json({error:"Este perfil não tem acesso à Gestão de Caixa."},403);
        if(account.role==="sports_director"&&!account.staff_id)return json({error:"A conta não está associada a um registo de Diretor Desportivo."},403);
        const cashRows=await sql.query(`SELECT p.id,to_char(p.paid_at,'YYYY-MM-DD') AS paid_at,p.amount,p.reference,p.notes,p.recorded_by_staff_id,COALESCE(d.first_name||' '||d.last_name,'Sem diretor associado') AS director_name,a.full_name AS athlete_name,COALESCE(string_agg(DISTINCT s.name||' · '||g.name,', '),'—') AS season_age_group,COALESCE(string_agg(DISTINCT CASE fc.charge_type WHEN 'monthly' THEN 'Mensalidade' WHEN 'registration' THEN 'Inscrição' WHEN 'equipment' THEN 'Equipamento' WHEN 'equipment_deposit' THEN 'Caução de equipamento' ELSE COALESCE(fc.charge_type,'Outro') END||CASE WHEN fc.charge_type='monthly' AND NULLIF(fc.description,'') IS NOT NULL THEN ' — '||fc.description ELSE '' END,', '),'—') AS payment_purpose FROM public.payments p JOIN public.athletes a ON a.id=p.athlete_id LEFT JOIN public.staff d ON d.id=p.recorded_by_staff_id LEFT JOIN public.payment_allocations pa ON pa.payment_id=p.id LEFT JOIN public.financial_charges fc ON fc.id=pa.charge_id LEFT JOIN public.athlete_registrations r ON r.id=fc.registration_id LEFT JOIN public.seasons s ON s.id=r.season_id LEFT JOIN public.age_groups g ON g.id=r.age_group_id WHERE p.method='cash' AND ($1<>'sports_director' OR (p.recorded_by_staff_id=$2::uuid AND EXISTS (SELECT 1 FROM public.payment_allocations spa JOIN public.financial_charges sfc ON sfc.id=spa.charge_id JOIN public.athlete_registrations sr ON sr.id=sfc.registration_id JOIN public.season_age_groups ssag ON ssag.season_id=sr.season_id AND ssag.age_group_id=sr.age_group_id WHERE spa.payment_id=p.id AND (ssag.sports_director_id=$2::uuid OR ssag.deputy_sports_director_id=$2::uuid)))) GROUP BY p.id,a.id,d.id ORDER BY p.paid_at DESC,p.created_at DESC`,[String(account.role),account.staff_id||null]);
        const directors=await sql.query(`SELECT d.id AS staff_id,d.first_name||' '||d.last_name AS director_name,GREATEST(COALESCE(SUM(p.amount),0)-COALESCE(MAX(deliveries.total),0),0)::numeric AS cash_balance,COALESCE(SUM(p.amount),0)::numeric AS gross_received,COALESCE(MAX(deliveries.pending),0)::numeric AS pending_delivery,COUNT(p.id)::int AS payment_count FROM public.staff d LEFT JOIN public.payments p ON p.recorded_by_staff_id=d.id AND p.method='cash' LEFT JOIN LATERAL(SELECT COALESCE(SUM(amount) FILTER(WHERE status IN ('pending','confirmed')),0) AS total,COALESCE(SUM(amount) FILTER(WHERE status='pending'),0) AS pending FROM public.cash_deliveries WHERE director_staff_id=d.id) deliveries ON true WHERE d.role_title='Diretor Desportivo' AND d.status='active' AND ($1<>'sports_director' OR (d.id=$2::uuid AND EXISTS (SELECT 1 FROM public.season_age_groups ssag WHERE ssag.sports_director_id=$2::uuid OR ssag.deputy_sports_director_id=$2::uuid))) GROUP BY d.id ORDER BY d.first_name,d.last_name`,[String(account.role),account.staff_id||null]);
        const unassigned=account.role==="admin"||account.role==="director_general"?await sql.query("SELECT COALESCE(SUM(amount),0)::numeric AS amount,COUNT(*)::int AS payment_count FROM public.payments WHERE method='cash' AND recorded_by_staff_id IS NULL"):[{amount:0,payment_count:0}];
        return json({payments:cashRows,directors,unassigned:unassigned[0]||{amount:0,payment_count:0},can_view_all:account.role!=="sports_director"});
      }
      const scopedId=url.searchParams.get("season_age_group_id")||"";
      const allAssociations=["sports_director","coach"].includes(String(account.role))
        ? await sql.query(`SELECT DISTINCT sag.id AS season_age_group_id,sag.season_id,sag.age_group_id,s.name AS season_name,g.name AS age_group_name FROM public.season_age_groups sag JOIN public.seasons s ON s.id=sag.season_id JOIN public.age_groups g ON g.id=sag.age_group_id WHERE (${account.role==="sports_director"?"sag.sports_director_id=$1::uuid OR sag.deputy_sports_director_id=$1::uuid":"sag.head_coach_id=$1::uuid OR sag.assistant_coach_id=$1::uuid OR sag.assistant_coach_2_id=$1::uuid"}) ORDER BY s.name DESC,g.name`,[account.staff_id])
        : await sql.query(`SELECT sag.id AS season_age_group_id,sag.season_id,sag.age_group_id,s.name AS season_name,g.name AS age_group_name FROM public.season_age_groups sag JOIN public.seasons s ON s.id=sag.season_id JOIN public.age_groups g ON g.id=sag.age_group_id ORDER BY s.name DESC,g.name`);
      if(account.role==="sports_director"&&!account.staff_id)return json({error:"A conta não está associada a um registo de Diretor Desportivo."},403);
      if(!scopedId){
        const authorizedAssociationIds=allAssociations.map((x:any)=>String(x.season_age_group_id));
        const overviewRows=authorizedAssociationIds.length?await sql.query(`WITH scoped_charges AS (SELECT fc.id,fc.amount,fc.due_date,COALESCE(paid.total_paid,0)::numeric AS paid FROM public.financial_charges fc JOIN public.athlete_registrations r ON r.id=fc.registration_id JOIN public.season_age_groups sag ON sag.season_id=r.season_id AND sag.age_group_id=r.age_group_id LEFT JOIN (SELECT charge_id,SUM(amount) AS total_paid FROM public.payment_allocations GROUP BY charge_id) paid ON paid.charge_id=fc.id WHERE sag.id=ANY($1::uuid[]) AND fc.status NOT IN ('cancelled','waived')), eligible AS (SELECT * FROM scoped_charges WHERE due_date<=CURRENT_DATE OR paid>=amount) SELECT COALESCE(SUM(GREATEST(amount-paid,0)),0)::numeric AS overdue_outstanding FROM eligible`,[authorizedAssociationIds]):[{overdue_outstanding:0}];
        const equipmentOrderRows=await sql.query("SELECT COUNT(*)::int AS approved_to_order FROM public.equipment_orders WHERE status='approved' AND purchase_order_id IS NULL");
        return json({associations:allAssociations,charges:[],totals:{charged:0,received:0,outstanding:0},payments:[],notifications:[],overview:{overdue_outstanding:Number(overviewRows[0]?.overdue_outstanding||0),association_count:authorizedAssociationIds.length,approved_equipment_orders:Number(equipmentOrderRows[0]?.approved_to_order||0)}});
      }
      const selected=allAssociations.find((x:any)=>String(x.season_age_group_id)===scopedId);
      if(!selected)return json({error:"Não tens permissões para esta época e escalão."},403);
      if(request.method==="DELETE"&&parts[3]==="payment"){
        if(!["admin","sports_director","treasurer"].includes(String(account.role)))return json({error:"Não tens permissões para eliminar pagamentos."},403);
        const paymentId=parts[4]||"";
        const chargeId=url.searchParams.get("charge_id")||"";
        if(!paymentId||!chargeId)return json({error:"Indica o pagamento e a cobrança associada."},400);
        const allocationRows=await sql.query(`SELECT DISTINCT pa.charge_id FROM public.payment_allocations pa JOIN public.financial_charges fc ON fc.id=pa.charge_id JOIN public.athlete_registrations r ON r.id=fc.registration_id JOIN public.season_age_groups sag ON sag.season_id=r.season_id AND sag.age_group_id=r.age_group_id WHERE pa.payment_id=$1::uuid AND sag.id=$2::uuid`,[paymentId,scopedId]);
        const totalRows=await sql.query("SELECT COUNT(DISTINCT charge_id)::int AS total FROM public.payment_allocations WHERE payment_id=$1::uuid",[paymentId]);
        if(!allocationRows.some((x:any)=>String(x.charge_id)===chargeId))return json({error:"O pagamento não está associado a esta cobrança."},404);
        if(Number(totalRows[0]?.total||0)!==allocationRows.length)return json({error:"Este pagamento também está associado a cobranças fora do âmbito selecionado. Não pode ser eliminado a partir daqui."},409);
        const affectedIds=allocationRows.map((x:any)=>String(x.charge_id));
        const cashPayment=await sql.query("SELECT amount,method,recorded_by_staff_id FROM public.payments WHERE id=$1::uuid",[paymentId]);
        if(cashPayment[0]?.method==="cash"&&cashPayment[0]?.recorded_by_staff_id){
          const reserved=await sql.query("SELECT COALESCE(SUM(amount),0)::numeric AS total FROM public.cash_deliveries WHERE director_staff_id=$1::uuid AND status IN ('pending','confirmed')",[cashPayment[0].recorded_by_staff_id]);
          const remaining=await sql.query("SELECT COALESCE(SUM(amount),0)::numeric AS total FROM public.payments WHERE recorded_by_staff_id=$1::uuid AND method='cash' AND id<>$2::uuid",[cashPayment[0].recorded_by_staff_id,paymentId]);
          if(Number(remaining[0]?.total||0)+0.001<Number(reserved[0]?.total||0))return json({error:"Não é possível eliminar este pagamento porque o valor já está reservado ou entregue à Tesouraria."},409);
        }
        const deleted=await sql.query("DELETE FROM public.payments WHERE id=$1::uuid RETURNING id",[paymentId]);
        if(!deleted.length)return json({error:"O pagamento já não existe."},404);
        await sql.query(`UPDATE public.financial_charges fc SET status=CASE WHEN COALESCE((SELECT SUM(pa.amount) FROM public.payment_allocations pa WHERE pa.charge_id=fc.id),0)>=fc.amount THEN 'paid' WHEN COALESCE((SELECT SUM(pa.amount) FROM public.payment_allocations pa WHERE pa.charge_id=fc.id),0)>0 THEN 'partial' ELSE 'open' END,updated_at=now() WHERE fc.id=ANY($1::uuid[])`,[affectedIds]);
        return json({deleted:true,payment_id:paymentId,affected_charges:affectedIds.length});
      }
      if(request.method==="DELETE"){
        if(!["admin","sports_director","treasurer"].includes(String(account.role)))return json({error:"Não tens permissões para eliminar cobranças."},403);
        if(!id)return json({error:"Indica a cobrança a eliminar."},400);
        const target=await sql.query(`SELECT fc.id,fc.registration_id,fc.status FROM public.financial_charges fc JOIN public.athlete_registrations r ON r.id=fc.registration_id JOIN public.season_age_groups sag ON sag.season_id=r.season_id AND sag.age_group_id=r.age_group_id WHERE fc.id=$1::uuid AND sag.id=$2::uuid`,[id,scopedId]);
        if(!target.length)return json({error:"A cobrança não existe neste âmbito financeiro."},404);
        const allocations=await sql.query("SELECT COUNT(*)::int AS total FROM public.payment_allocations WHERE charge_id=$1::uuid",[id]);
        if(Number(allocations[0]?.total||0)>0)return json({error:"Não é possível eliminar uma cobrança que já tenha pagamentos associados. O histórico financeiro tem de ser preservado."},409);
        await sql.query("DELETE FROM public.financial_charges WHERE id=$1::uuid",[id]);
        return json({deleted:true,id});
      }
      if(request.method==="GET"){
        const charges=await sql.query(`SELECT fc.id,fc.registration_id,fc.charge_type,fc.description,fc.reference_month,fc.amount,fc.status,fc.due_date,fc.notes,a.id AS athlete_id,a.full_name AS athlete_name,s.name AS season_name,g.name AS age_group_name,COALESCE(SUM(pa.amount),0)::numeric AS amount_paid,(fc.amount-COALESCE(SUM(pa.amount),0))::numeric AS balance FROM public.financial_charges fc JOIN public.athlete_registrations r ON r.id=fc.registration_id JOIN public.athletes a ON a.id=r.athlete_id JOIN public.seasons s ON s.id=r.season_id JOIN public.age_groups g ON g.id=r.age_group_id JOIN public.season_age_groups sag ON sag.season_id=r.season_id AND sag.age_group_id=r.age_group_id LEFT JOIN public.payment_allocations pa ON pa.charge_id=fc.id WHERE fc.status<>'cancelled' AND sag.id=$1::uuid GROUP BY fc.id,a.id,s.id,g.id ORDER BY a.full_name,fc.reference_month NULLS FIRST`,[scopedId]);
        const athletes=await sql.query(`SELECT r.id AS registration_id,a.id AS athlete_id,a.full_name AS athlete_name,a.email AS athlete_email,a.phone AS athlete_phone,a.guardian_name,a.guardian_email,a.guardian_phone,s.name AS season_name,g.name AS age_group_name,s.start_date,s.end_date,sag.registration_fee,sag.monthly_fee,sag.monthly_enabled,sag.billing_start_month,sag.billing_end_month,r.registration_exempt,r.monthly_exempt,r.exemption_reason,COALESCE(json_agg(json_build_object('id',fc.id,'charge_type',fc.charge_type,'description',fc.description,'reference_month',fc.reference_month,'amount',fc.amount,'status',fc.status,'due_date',fc.due_date,'waiver_reason',fc.waiver_reason,'waived_at',fc.waived_at,'amount_paid',COALESCE(px.paid,0),'balance',fc.amount-COALESCE(px.paid,0),'payments',COALESCE((SELECT json_agg(json_build_object('payment_id',p.id,'paid_at',p.paid_at,'amount',pa.amount,'payment_amount',p.amount,'method',p.method,'reference',p.reference,'notes',p.notes) ORDER BY p.paid_at DESC) FROM public.payment_allocations pa JOIN public.payments p ON p.id=pa.payment_id WHERE pa.charge_id=fc.id),'[]'::json)) ORDER BY fc.reference_month NULLS FIRST) FILTER(WHERE fc.id IS NOT NULL),'[]'::json) AS charges FROM public.athlete_registrations r JOIN public.athletes a ON a.id=r.athlete_id JOIN public.seasons s ON s.id=r.season_id JOIN public.age_groups g ON g.id=r.age_group_id JOIN public.season_age_groups sag ON sag.season_id=r.season_id AND sag.age_group_id=r.age_group_id LEFT JOIN public.financial_charges fc ON fc.registration_id=r.id AND fc.status<>'cancelled' LEFT JOIN LATERAL(SELECT SUM(amount) AS paid FROM public.payment_allocations WHERE charge_id=fc.id)px ON true WHERE sag.id=$1::uuid AND (r.status='active' OR EXISTS (SELECT 1 FROM public.financial_charges pending_fc LEFT JOIN (SELECT charge_id,SUM(amount) AS paid FROM public.payment_allocations GROUP BY charge_id) pending_pa ON pending_pa.charge_id=pending_fc.id WHERE pending_fc.registration_id=r.id AND pending_fc.status NOT IN ('cancelled','waived') AND pending_fc.amount-COALESCE(pending_pa.paid,0)>0)) GROUP BY r.id,a.id,s.id,g.id,sag.id,sag.registration_fee,sag.monthly_fee,sag.monthly_enabled,sag.billing_start_month,sag.billing_end_month,r.registration_exempt,r.monthly_exempt ORDER BY a.full_name`,[scopedId]);
        const totals=await sql.query(`WITH scoped_charges AS (SELECT fc.id,fc.amount,fc.due_date,COALESCE(paid.amount,0)::numeric AS paid FROM public.financial_charges fc JOIN public.athlete_registrations r ON r.id=fc.registration_id JOIN public.season_age_groups sag ON sag.season_id=r.season_id AND sag.age_group_id=r.age_group_id LEFT JOIN (SELECT charge_id,SUM(amount) AS amount FROM public.payment_allocations GROUP BY charge_id) paid ON paid.charge_id=fc.id WHERE fc.status NOT IN ('cancelled','waived') AND sag.id=$1::uuid), eligible AS (SELECT * FROM scoped_charges WHERE due_date<=CURRENT_DATE OR paid>=amount), totals AS (SELECT COALESCE((SELECT SUM(amount) FROM scoped_charges),0)::numeric AS charged,COALESCE(SUM(amount),0)::numeric AS due,COALESCE(SUM(paid),0)::numeric AS received,COALESCE(SUM(GREATEST(amount-paid,0)),0)::numeric AS outstanding FROM eligible) SELECT charged,due,received,outstanding FROM totals`,[scopedId]);
        const payments=await sql.query(`SELECT p.*,a.full_name AS athlete_name,STRING_AGG(DISTINCT fc.charge_type,', ' ORDER BY fc.charge_type) AS payment_type FROM public.payments p JOIN public.athletes a ON a.id=p.athlete_id JOIN public.payment_allocations pa ON pa.payment_id=p.id JOIN public.financial_charges fc ON fc.id=pa.charge_id JOIN public.athlete_registrations r ON r.id=fc.registration_id JOIN public.season_age_groups sag ON sag.season_id=r.season_id AND sag.age_group_id=r.age_group_id WHERE sag.id=$1::uuid GROUP BY p.id,a.full_name ORDER BY p.paid_at DESC,p.created_at DESC`,[scopedId]);
        const notifications=await sql.query("SELECT id,athlete_name,season_name,age_group_name,recipient,subject,message,sent_at FROM public.financial_email_notifications WHERE season_age_group_id=$1::uuid ORDER BY sent_at DESC",[scopedId]);
        const disclaimerRows=await sql.query("SELECT payment_disclaimer FROM public.email_settings WHERE id=1");
        return json({associations:allAssociations,selected_association:selected,charges,athletes,totals:totals[0],payments,notifications,can_delete_charges:["admin","sports_director","treasurer"].includes(String(account.role)),payment_disclaimer:String(disclaimerRows[0]?.payment_disclaimer||"")});
      }
      if(request.method==="POST"){
        const body=await request.json() as {action?:string;athlete_id?:string;registration_id?:string;amount?:number;charge_amount?:number;equipment_charge_id?:string;charge_type?:string;month_charge_ids?:string[];paid_at?:string;method?:string;reference?:string;notes?:string;description?:string;due_date?:string};
        if(body.action==="send_debt_notice"){
          const notice=body as typeof body & {registration_id?:string;recipient?:string;subject?:string;message?:string};
          if(!notice.registration_id||!notice.recipient||!notice.subject||!notice.message)return json({error:"Faltam dados para enviar a notificação."},400);
          const target=await sql.query("SELECT a.full_name,a.email,a.guardian_email,s.name AS season_name,g.name AS age_group_name FROM public.athlete_registrations r JOIN public.athletes a ON a.id=r.athlete_id JOIN public.seasons s ON s.id=r.season_id JOIN public.age_groups g ON g.id=r.age_group_id JOIN public.season_age_groups sag ON sag.season_id=r.season_id AND sag.age_group_id=r.age_group_id WHERE r.id=$1::uuid AND sag.id=$2::uuid ",[notice.registration_id,scopedId]);
          if(!target.length)return json({error:"Inscrição não encontrada neste âmbito financeiro."},404);
          const allowed=[String(target[0].guardian_email||"").trim().toLowerCase(),String(target[0].email||"").trim().toLowerCase()].filter(Boolean);
          const recipient=String(notice.recipient).trim().toLowerCase();
          if(!allowed.includes(recipient))return json({error:"O destinatário não corresponde ao email do atleta ou encarregado de educação registado."},400);
          const settings=await sql.query("SELECT smtp_host,smtp_port,smtp_security,sender_name,sender_email,smtp_username,smtp_password_encrypted,payment_disclaimer FROM public.email_settings WHERE id=1");
          if(!settings.length||!settings[0].smtp_password_encrypted)return json({error:"Configura primeiro as credenciais SMTP."},400);
          if(!env.SMTP_ENCRYPTION_KEY)return json({error:"O secret SMTP_ENCRYPTION_KEY não está configurado no Cloudflare."},503);
          const cfg=settings[0];let socket:ReturnType<typeof connect>|undefined;let stage="desencriptação das credenciais";
          try{
            const packed=Uint8Array.from(atob(String(cfg.smtp_password_encrypted)),ch=>ch.charCodeAt(0));
            const keyMaterial=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(env.SMTP_ENCRYPTION_KEY));
            const key=await crypto.subtle.importKey("raw",keyMaterial,{name:"AES-GCM"},false,["decrypt"]);
            const plain=await crypto.subtle.decrypt({name:"AES-GCM",iv:packed.slice(0,12)},key,packed.slice(12));
            const password=new TextDecoder().decode(plain);
            stage="abertura da ligação SMTP";socket=connect({hostname:String(cfg.smtp_host),port:Number(cfg.smtp_port)},{secureTransport:cfg.smtp_security==="tls"?"on":"starttls"});await socket.opened;
            let reader=socket.readable.getReader(),writer=socket.writable.getWriter(),buffer="";
            const read=async()=>{let response="";while(true){const idx=buffer.indexOf("\r\n");if(idx>=0){const line=buffer.slice(0,idx);buffer=buffer.slice(idx+2);response+=line+"\n";if(/^\d{3} /.test(line))return response;if(!/^\d{3}-/.test(line))throw new Error("Resposta SMTP inválida: "+line);continue;}let timer:ReturnType<typeof setTimeout>|undefined;const part=await Promise.race([reader.read(),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error("Tempo limite de resposta SMTP.")),12000);})]).finally(()=>{if(timer)clearTimeout(timer);});if(part.done)throw new Error("Ligação SMTP encerrada.");buffer+=new TextDecoder().decode(part.value);}};
            const send=async(line:string)=>{await writer.write(new TextEncoder().encode(line+"\r\n"));return read();};
            const expect=(response:string,codes:number[])=>{if(!codes.includes(Number(response.slice(0,3))))throw new Error(response.trim().replace(/\n/g," "));};
            stage="saudação SMTP";expect(await read(),[220]);stage="EHLO";expect(await send("EHLO powertogether.pages.dev"),[250]);
            if(cfg.smtp_security==="starttls"){stage="STARTTLS";expect(await send("STARTTLS"),[220]);reader.releaseLock();writer.releaseLock();socket=socket.startTls();await socket.opened;reader=socket.readable.getReader();writer=socket.writable.getWriter();buffer="";stage="EHLO após TLS";expect(await send("EHLO powertogether.pages.dev"),[250]);}
            stage="autenticação Gmail";expect(await send("AUTH LOGIN"),[334]);expect(await send(btoa(String(cfg.smtp_username))),[334]);expect(await send(btoa(password)),[235]);
            stage="preparação do email";expect(await send("MAIL FROM:<"+String(cfg.sender_email)+">"),[250]);expect(await send("RCPT TO:<"+recipient+">"),[250]);expect(await send("DATA"),[354]);
            const encodedSubject="=?UTF-8?B?"+btoa(unescape(encodeURIComponent(String(notice.subject))))+"?=";
            const baseMessage=String(notice.message).trim();const disclaimer=String(cfg.payment_disclaimer||"").trim();let finalMessage=baseMessage;if(disclaimer&&!baseMessage.includes(disclaimer)){const signoff="\n\nCom os melhores cumprimentos,";const signoffIndex=baseMessage.lastIndexOf(signoff);finalMessage=signoffIndex>=0?baseMessage.slice(0,signoffIndex)+"\n\n"+disclaimer+baseMessage.slice(signoffIndex):baseMessage+"\n\n"+disclaimer;}
            const encodedBody=btoa(unescape(encodeURIComponent(finalMessage))).match(/.{1,76}/g)?.join("\r\n")||"";
            const fromName="=?UTF-8?B?"+btoa(unescape(encodeURIComponent(String(cfg.sender_name))))+"?=";
            const mail=["From: "+fromName+" <"+String(cfg.sender_email)+">","To: <"+recipient+">","Subject: "+encodedSubject,"MIME-Version: 1.0","Content-Type: text/plain; charset=UTF-8","Content-Transfer-Encoding: base64","","",encodedBody].join("\r\n").replace(/\r?\n\./g,"\r\n..");
            expect(await send(mail+"\r\n."),[250]);stage="encerramento";try{await send("QUIT");}catch{}await reader.cancel().catch(()=>{});await writer.close().catch(()=>{});await socket.close();
            await sql.query("INSERT INTO public.financial_email_notifications(registration_id,season_age_group_id,athlete_name,season_name,age_group_name,recipient,subject,message) VALUES($1::uuid,$2::uuid,$3,$4,$5,$6,$7,$8)",[notice.registration_id,scopedId,String(target[0].full_name),String(target[0].season_name),String(target[0].age_group_name),recipient,String(notice.subject),finalMessage]);
            return json({success:true,message:"Notificação enviada e registada no histórico.",recipient});
          }catch(error){if(socket){try{await socket.close();}catch{}}return json({error:"Falha na fase "+stage+": "+(error instanceof Error?error.message:"Erro desconhecido.")},502);}
        }
        if(body.action==="generate"){
          const reg=await sql.query(`INSERT INTO public.financial_charges(registration_id,charge_type,description,amount,status,due_date) SELECT r.id,'registration','Inscrição',sag.registration_fee,'open',s.start_date FROM public.athlete_registrations r JOIN public.seasons s ON s.id=r.season_id JOIN public.season_age_groups sag ON sag.season_id=r.season_id AND sag.age_group_id=r.age_group_id WHERE sag.id=$1::uuid AND r.status='active' AND r.registration_exempt=false AND sag.registration_fee>0 ON CONFLICT (registration_id) WHERE charge_type='registration' DO NOTHING RETURNING id`,[scopedId]);
          const mon=await sql.query(`INSERT INTO public.financial_charges(registration_id,charge_type,description,reference_month,amount,status,due_date) SELECT r.id,'monthly',(CASE EXTRACT(MONTH FROM m.month_start)::int WHEN 1 THEN 'Janeiro' WHEN 2 THEN 'Fevereiro' WHEN 3 THEN 'Março' WHEN 4 THEN 'Abril' WHEN 5 THEN 'Maio' WHEN 6 THEN 'Junho' WHEN 7 THEN 'Julho' WHEN 8 THEN 'Agosto' WHEN 9 THEN 'Setembro' WHEN 10 THEN 'Outubro' WHEN 11 THEN 'Novembro' WHEN 12 THEN 'Dezembro' END)||' '||EXTRACT(YEAR FROM m.month_start)::int,m.month_start,sag.monthly_fee,'open',(date_trunc('month',m.month_start)::date+interval '7 days')::date FROM public.athlete_registrations r JOIN public.seasons s ON s.id=r.season_id JOIN public.season_age_groups sag ON sag.season_id=r.season_id AND sag.age_group_id=r.age_group_id CROSS JOIN LATERAL (SELECT generate_series(GREATEST(date_trunc('month',s.start_date)::date,date_trunc('month',(r.registration_date + CASE WHEN EXTRACT(DAY FROM r.registration_date)>15 THEN interval '1 month' ELSE interval '0 month' END))::date),date_trunc('month',s.end_date)::date,interval '1 month')::date AS month_start) m WHERE sag.id=$1::uuid AND r.status='active' AND r.cancellation_date IS NULL AND r.monthly_exempt=false AND sag.monthly_enabled=true AND sag.monthly_fee>0 AND sag.billing_start_month IS NOT NULL AND sag.billing_end_month IS NOT NULL AND (CASE WHEN sag.billing_start_month<=sag.billing_end_month THEN EXTRACT(MONTH FROM m.month_start)::int BETWEEN sag.billing_start_month AND sag.billing_end_month ELSE EXTRACT(MONTH FROM m.month_start)::int>=sag.billing_start_month OR EXTRACT(MONTH FROM m.month_start)::int<=sag.billing_end_month END) ON CONFLICT (registration_id,reference_month) WHERE charge_type='monthly' DO UPDATE SET due_date=EXCLUDED.due_date,description=EXCLUDED.description RETURNING id`,[scopedId]);
          return json({registration_charges_created:reg.length,monthly_charges_created:mon.length});
        }
        if(body.action==="create_charge"){
          const allowedTypes=["equipment","equipment_deposit"];
          if(!body.registration_id||!body.charge_type||!allowedTypes.includes(body.charge_type)||!body.description?.trim()||!Number.isFinite(body.amount)||Number(body.amount)<=0||!body.due_date)return json({error:"Indica o tipo, descrição, valor positivo e data de vencimento."},400);
          const reg=await sql.query(`SELECT r.id FROM public.athlete_registrations r JOIN public.season_age_groups sag ON sag.season_id=r.season_id AND sag.age_group_id=r.age_group_id WHERE r.id=$1::uuid AND sag.id=$2::uuid AND r.status='active'`,[body.registration_id,scopedId]);
          if(!reg.length)return json({error:"A inscrição não pertence a este âmbito financeiro ou não está ativa."},403);
          const created=await sql.query(`INSERT INTO public.financial_charges(registration_id,charge_type,description,amount,status,due_date) VALUES($1::uuid,$2,$3,$4,'open',$5::date) RETURNING id,registration_id,charge_type,description,amount,status,due_date`,[body.registration_id,body.charge_type,body.description.trim(),body.amount,body.due_date]);
          return json({created:created[0]});
        }
        if(body.action==="payment"){
          const methods=["cash","bank_transfer","mbway","other"];
          if(!body.athlete_id||!body.registration_id||(!body.is_waiver&&(!Number.isFinite(body.amount)||Number(body.amount)<=0||!body.method||!methods.includes(body.method))))return json({error:"Indica atleta, inscrição e os dados de pagamento válidos."},400);
          const reg=await sql.query(`SELECT r.id,r.athlete_id,r.registration_exempt,r.monthly_exempt,sag.id AS scope_id,sag.registration_fee FROM public.athlete_registrations r JOIN public.season_age_groups sag ON sag.season_id=r.season_id AND sag.age_group_id=r.age_group_id WHERE r.id=$1::uuid AND r.athlete_id=$2::uuid AND sag.id=$3::uuid AND r.status='active'`,[body.registration_id,body.athlete_id,scopedId]);
          if(!reg.length)return json({error:"A inscrição não pertence a este atleta ou âmbito financeiro."},403);
          if(body.is_waiver){
            if(!["equipment","equipment_deposit"].includes(String(body.charge_type))||!body.equipment_charge_id)return json({error:"A isenção só pode ser aplicada a uma cobrança de equipamento existente."},400);
            const reason=String(body.waiver_reason||"").trim();
            if(!reason)return json({error:"Indica a justificação obrigatória para a isenção."},400);
            await sql.query("ALTER TABLE public.financial_charges ADD COLUMN IF NOT EXISTS waiver_reason text");
            await sql.query("ALTER TABLE public.financial_charges ADD COLUMN IF NOT EXISTS waived_at timestamptz");
            await sql.query("ALTER TABLE public.financial_charges ADD COLUMN IF NOT EXISTS waived_by_user_id uuid");
            const charge=await sql.query("SELECT id,status,amount-COALESCE((SELECT SUM(pa.amount) FROM public.payment_allocations pa WHERE pa.charge_id=fc.id),0)::numeric AS balance FROM public.financial_charges fc WHERE fc.id=$1::uuid AND fc.registration_id=$2::uuid AND fc.charge_type=$3",[body.equipment_charge_id,body.registration_id,body.charge_type]);
            if(!charge.length||Number(charge[0].balance)<=0.001||["paid","waived","cancelled"].includes(String(charge[0].status)))return json({error:"A cobrança não existe, já está regularizada ou não pode ser isenta."},409);
            const updated=await sql.query("UPDATE public.financial_charges SET status='waived',waiver_reason=$2,waived_at=now(),waived_by_user_id=$3::uuid,updated_at=now() WHERE id=$1::uuid RETURNING id,status,waiver_reason,waived_at",[body.equipment_charge_id,reason,userId]);
            return json({waived:true,charge:updated[0]});
          }
          const allocations:{charge_id:string;amount:number}[]=[];
          if(body.charge_type==="registration"){
            if(reg[0].registration_exempt)return json({error:"Este atleta está isento da inscrição."},400);
            await sql.query(`INSERT INTO public.financial_charges(registration_id,charge_type,description,amount,status,due_date) SELECT r.id,'registration','Inscrição',sag.registration_fee,'open',s.start_date FROM public.athlete_registrations r JOIN public.seasons s ON s.id=r.season_id JOIN public.season_age_groups sag ON sag.season_id=r.season_id AND sag.age_group_id=r.age_group_id WHERE r.id=$1::uuid AND sag.id=$2::uuid AND sag.registration_fee>0 ON CONFLICT (registration_id) WHERE charge_type='registration' DO NOTHING`,[body.registration_id,scopedId]);
            const open=await sql.query(`SELECT fc.id,fc.amount-COALESCE(SUM(pa.amount),0)::numeric AS balance FROM public.financial_charges fc LEFT JOIN public.payment_allocations pa ON pa.charge_id=fc.id WHERE fc.registration_id=$1::uuid AND fc.charge_type='registration' AND fc.status NOT IN ('paid','waived','cancelled') GROUP BY fc.id`,[body.registration_id]);
            if(!open.length)return json({error:"A inscrição já se encontra regularizada."},400);
            const balance=Number(open[0].balance);if(Number(body.amount)>balance+0.001)return json({error:"O pagamento excede o saldo da inscrição."},400);
            allocations.push({charge_id:String(open[0].id),amount:Number(body.amount)});
          }else if(body.charge_type==="monthly"){
            if(reg[0].monthly_exempt)return json({error:"Este atleta está isento de mensalidades."},400);
            const ids=Array.isArray(body.month_charge_ids)?body.month_charge_ids:[];
            if(!ids.length)return json({error:"Seleciona pelo menos um mês a pagar."},400);
            const open=await sql.query(`SELECT fc.id,fc.amount-COALESCE(SUM(pa.amount),0)::numeric AS balance FROM public.financial_charges fc LEFT JOIN public.payment_allocations pa ON pa.charge_id=fc.id WHERE fc.registration_id=$1::uuid AND fc.charge_type='monthly' AND fc.id=ANY($2::uuid[]) AND fc.status NOT IN ('paid','waived','cancelled') GROUP BY fc.id ORDER BY fc.reference_month`,[body.registration_id,ids]);
            if(open.length!==ids.length)return json({error:"Um ou mais meses selecionados não são válidos ou já estão pagos."},400);
            let remaining=Number(body.amount);for(const charge of open){const part=Math.min(remaining,Number(charge.balance));if(part>0){allocations.push({charge_id:String(charge.id),amount:part});remaining-=part;}if(remaining<=0.001)break;}
            if(remaining>0.001)return json({error:"O valor excede o saldo dos meses selecionados."},400);
          }else if(body.charge_type==="equipment"||body.charge_type==="equipment_deposit"){
            const chargeType=body.charge_type;
            const label=chargeType==="equipment_deposit"?"Caução equipamento":"Equipamento";
            if(body.equipment_charge_id){
              const existing=await sql.query(`SELECT fc.id,fc.amount-COALESCE(SUM(pa.amount),0)::numeric AS balance FROM public.financial_charges fc LEFT JOIN public.payment_allocations pa ON pa.charge_id=fc.id WHERE fc.id=$1::uuid AND fc.registration_id=$2::uuid AND fc.charge_type=$3 GROUP BY fc.id`,[body.equipment_charge_id,body.registration_id,chargeType]);
              if(!existing.length||Number(body.amount)>Number(existing[0].balance)+0.001)return json({error:"O pagamento excede o saldo da cobrança."},400);
              allocations.push({charge_id:String(existing[0].id),amount:Number(body.amount)});
            }else{
              if(!Number.isFinite(body.charge_amount)||Number(body.charge_amount)<=0||Number(body.amount)>Number(body.charge_amount)+0.001)return json({error:"Indica o valor total e um pagamento até esse valor."},400);
              const created=await sql.query(`INSERT INTO public.financial_charges(registration_id,charge_type,description,amount,status,due_date) VALUES($1::uuid,$2,$3,$4,'open',CURRENT_DATE) RETURNING id`,[body.registration_id,chargeType,label,body.charge_amount]);
              allocations.push({charge_id:String(created[0].id),amount:Number(body.amount)});
            }
          }else return json({error:"Seleciona o tipo de pagamento."},400);
          if(body.receipt_file_key&&(!String(body.receipt_file_key).startsWith("payment-receipts/"+String(body.athlete_id)+"/")||!body.receipt_file_name))return json({error:"O comprovativo não corresponde ao atleta ou está incompleto."},400);
          const payment=await sql.query("INSERT INTO public.payments(athlete_id,paid_at,amount,method,reference,notes,recorded_by_user_id,recorded_by_staff_id,receipt_file_key,receipt_file_name) VALUES($1::uuid,COALESCE($2::date,CURRENT_DATE),$3,$4,$5,$6,$7::uuid,$8::uuid,$9,$10) RETURNING *",[body.athlete_id,body.paid_at||null,body.amount,body.method,body.reference||null,body.notes||null,userId,account.staff_id||null,body.receipt_file_key||null,body.receipt_file_name||null]);
          for(const item of allocations){
            await sql.query("INSERT INTO public.payment_allocations(payment_id,charge_id,amount) VALUES($1::uuid,$2::uuid,$3)",[payment[0].id,item.charge_id,item.amount]);
            await sql.query("UPDATE public.financial_charges SET status=CASE WHEN (SELECT COALESCE(SUM(amount),0) FROM public.payment_allocations WHERE charge_id=$1::uuid)>=amount THEN 'paid' WHEN (SELECT COALESCE(SUM(amount),0) FROM public.payment_allocations WHERE charge_id=$1::uuid)>0 THEN 'partial' ELSE 'open' END,updated_at=now() WHERE id=$1::uuid",[item.charge_id]);
          }
          return json(payment[0],201);
        }
        return json({error:"Ação financeira desconhecida."},400);
      }
      return json({error:"Método não permitido."},405);
    }catch(error){return json({error:error instanceof Error?error.message:"Erro ao processar operação financeira."},400);}
  }
  if(resource==="finance-payment-upload-url"&&request.method==="POST"){
    if(!env.AWS_ACCESS_KEY_ID||!env.AWS_SECRET_ACCESS_KEY||!env.AWS_ENDPOINT_URL_S3||!env.AWS_REGION)return json({error:"O armazenamento de comprovativos não está configurado."},503);
    const body=await request.json() as {athlete_id?:string;file_name?:string;content_type?:string};
    if(!body.athlete_id||!body.file_name||!body.content_type)return json({error:"Faltam dados do comprovativo."},400);
    const allowed=["application/pdf","image/jpeg","image/png","image/webp"];
    if(!allowed.includes(body.content_type))return json({error:"Formato não permitido. Utiliza PDF, JPG, PNG ou WEBP."},400);
    const athlete=await sql.query("SELECT id FROM public.athletes WHERE id=$1::uuid",[body.athlete_id]);
    if(!athlete.length)return json({error:"Atleta não encontrado."},404);
    const safeName=body.file_name.normalize("NFKD").replace(/[^a-zA-Z0-9._-]/g,"_").slice(-100);
    const key=`payment-receipts/${body.athlete_id}/${crypto.randomUUID()}-${safeName}`;
    const s3=new S3Client({region:env.AWS_REGION,endpoint:env.AWS_ENDPOINT_URL_S3,forcePathStyle:true,credentials:{accessKeyId:env.AWS_ACCESS_KEY_ID,secretAccessKey:env.AWS_SECRET_ACCESS_KEY}});
    const upload_url=await getSignedUrl(s3,new PutObjectCommand({Bucket:"powertogether-documents",Key:key,ContentType:body.content_type}),{expiresIn:300});
    return json({upload_url,file_key:key,headers:{"Content-Type":body.content_type}});
  }
  if(resource==="finance-payment-export-receipts"&&request.method==="GET"){
    if(!isFinanceManager)return json({error:"Não tens permissões para exportar comprovativos."},403);
    if(!env.AWS_ACCESS_KEY_ID||!env.AWS_SECRET_ACCESS_KEY||!env.AWS_ENDPOINT_URL_S3||!env.AWS_REGION)return json({error:"O armazenamento de comprovativos não está configurado."},503);
    const from=url.searchParams.get("from")||"";const to=url.searchParams.get("to")||"";
    if(!/^\d{4}-\d{2}-\d{2}$/.test(from)||!/^\d{4}-\d{2}-\d{2}$/.test(to)||from>to)return json({error:"Período de exportação inválido."},400);
    try{
      const rows=await sql.query("SELECT p.id,p.receipt_file_key,p.receipt_file_name,p.paid_at,a.full_name AS athlete_name FROM public.payments p JOIN public.athletes a ON a.id=p.athlete_id WHERE p.paid_at::date BETWEEN $1::date AND $2::date AND p.receipt_file_key IS NOT NULL ORDER BY p.paid_at,a.full_name",[from,to]);
      if(!rows.length)return new Response(null,{status:204});
      const s3=new S3Client({region:env.AWS_REGION,endpoint:env.AWS_ENDPOINT_URL_S3,forcePathStyle:true,credentials:{accessKeyId:env.AWS_ACCESS_KEY_ID,secretAccessKey:env.AWS_SECRET_ACCESS_KEY}});
      const files:{name:string;data:Uint8Array}[]=[];const used=new Set<string>();
      for(const row of rows){try{const object=await s3.send(new GetObjectCommand({Bucket:"powertogether-documents",Key:String(row.receipt_file_key)}));if(!object.Body)continue;const data=await object.Body.transformToByteArray();const originalRaw=String(row.receipt_file_name||String(row.receipt_file_key).split("/").pop()||"comprovativo").split("/").pop()||"comprovativo";const originalClean=originalRaw.normalize("NFKD").replace(/[\u0300-\u036f]/g,"").replace(/[^a-zA-Z0-9._-]/g,"_").slice(-110)||"comprovativo";const original=originalClean.toLowerCase().endsWith(".pd")?originalClean.slice(0,-3)+".pdf":originalClean;const firstName=String(row.athlete_name||"Atleta").trim().split(/\s+/)[0].normalize("NFKD").replace(/[\u0300-\u036f]/g,"").replace(/[^a-zA-Z0-9_-]/g,"_")||"Atleta";let name=firstName+"_"+original;let n=2;while(used.has(name)){const dot=original.lastIndexOf(".");name=firstName+"_"+(dot>0?original.slice(0,dot)+"_"+n+original.slice(dot):original+"_"+n);n++;}used.add(name);files.push({name,data});}catch{/* skip a missing or inaccessible receipt and continue */}}
      if(!files.length)return new Response(null,{status:204});
      const zip=makeZip(files);return new Response(zip,{headers:{"Content-Type":"application/zip","Content-Disposition":'attachment; filename="Powertogether_Comprovativos_'+from+'_a_'+to+'.zip"',"Cache-Control":"no-store"}});
    }catch(error){return json({error:error instanceof Error?error.message:"Não foi possível preparar os comprovativos."},500);}
  }
  if(resource==="finance-payment-link"&&request.method==="GET"){
    if(!env.AWS_ACCESS_KEY_ID||!env.AWS_SECRET_ACCESS_KEY||!env.AWS_ENDPOINT_URL_S3||!env.AWS_REGION)return json({error:"O armazenamento de comprovativos não está configurado."},503);
    if(!id)return json({error:"Identificador do pagamento em falta."},400);
    const rows=await sql.query("SELECT p.receipt_file_key FROM public.payments p WHERE p.id=$1::uuid",[id]);
    if(!rows.length||!rows[0].receipt_file_key)return json({error:"Comprovativo não encontrado."},404);
    const s3=new S3Client({region:env.AWS_REGION,endpoint:env.AWS_ENDPOINT_URL_S3,forcePathStyle:true,credentials:{accessKeyId:env.AWS_ACCESS_KEY_ID,secretAccessKey:env.AWS_SECRET_ACCESS_KEY}});
    const download_url=await getSignedUrl(s3,new GetObjectCommand({Bucket:"powertogether-documents",Key:String(rows[0].receipt_file_key)}),{expiresIn:86400});
    return json({download_url,expires_in:86400});
  }
  if(resource==="finance-payment-download"&&request.method==="GET"){
    if(!env.AWS_ACCESS_KEY_ID||!env.AWS_SECRET_ACCESS_KEY||!env.AWS_ENDPOINT_URL_S3||!env.AWS_REGION)return json({error:"O armazenamento de comprovativos não está configurado."},503);
    if(!id)return json({error:"Identificador do pagamento em falta."},400);
    const rows=await sql.query("SELECT p.receipt_file_key FROM public.payments p WHERE p.id=$1::uuid",[id]);
    if(!rows.length||!rows[0].receipt_file_key)return json({error:"Comprovativo não encontrado."},404);
    const s3=new S3Client({region:env.AWS_REGION,endpoint:env.AWS_ENDPOINT_URL_S3,forcePathStyle:true,credentials:{accessKeyId:env.AWS_ACCESS_KEY_ID,secretAccessKey:env.AWS_SECRET_ACCESS_KEY}});
    const download_url=await getSignedUrl(s3,new GetObjectCommand({Bucket:"powertogether-documents",Key:String(rows[0].receipt_file_key)}),{expiresIn:86400});
    return Response.redirect(download_url,302);
  }
  if(resource==="coach-dashboard"){
    if(request.method!=="GET")return json({error:"Método não permitido."},405);
    if(account.role!=="coach"||!account.staff_id)return json({error:"Este resumo está disponível apenas para treinadores associados a um registo de staff."},403);
    try{
      const available=await sql.query(`SELECT COUNT(DISTINCT r.id)::int AS available_athletes
      FROM public.athlete_registrations r
      JOIN public.athletes a ON a.id=r.athlete_id
      JOIN public.seasons s ON s.id=r.season_id
      JOIN public.season_age_groups sag ON sag.season_id=r.season_id AND sag.age_group_id=r.age_group_id
      WHERE r.status='active' AND r.availability='available' AND a.status='active' AND s.status='active'
      AND (sag.head_coach_id=$1::uuid OR sag.assistant_coach_id=$1::uuid OR sag.assistant_coach_2_id=$1::uuid)`,[account.staff_id]);
      const next=await sql.query(`SELECT cg.id,cg.scheduled_at,cg.opponent,cg.city,cg.pavilion,c.name AS competition_name
      FROM public.competition_games cg
      JOIN public.competitions c ON c.id=cg.competition_id
      JOIN public.season_age_groups sag ON sag.id=c.season_age_group_id
      JOIN public.seasons s ON s.id=sag.season_id
      WHERE s.status='active' AND cg.status IN ('scheduled','postponed') AND cg.scheduled_at>=now()
      AND (sag.head_coach_id=$1::uuid OR sag.assistant_coach_id=$1::uuid OR sag.assistant_coach_2_id=$1::uuid)
      ORDER BY cg.scheduled_at ASC LIMIT 1`,[account.staff_id]);
      const days=next.length?Math.max(0,Math.ceil((new Date(String(next[0].scheduled_at)).getTime()-Date.now())/86400000)):null;
      return json({available_athletes:Number(available[0]?.available_athletes||0),next_game:next[0]||null,days_until_next_game:days});
    }catch(error){return json({error:error instanceof Error?error.message:"Não foi possível carregar o dashboard do treinador."},500);}
  }
  if (!config && !["document-upload-url","document-download","athlete-photo-upload-url","athlete-photo-download","staff-photo-upload-url","staff-photo-download","finance-payment-upload-url","finance-payment-download","athlete-import","access-requests","director-scope"].includes(resource)) return json({error:"Recurso não encontrado."},404);

  try {
    if(resource==="athlete-import"&&request.method==="POST"){
      const body=await request.json() as {rows?:Record<string,unknown>[]};
      if(!Array.isArray(body.rows)||body.rows.length===0)return json({error:"O ficheiro não contém atletas para importar."},400);
      if(body.rows.length>1000)return json({error:"O limite por importação é de 1.000 atletas."},400);
      const created:unknown[]=[];const updated:unknown[]=[];const errors:{row:number;message:string}[]=[];
      const editable=["full_name","birth_date","gender","license_number","inatel_number","phone","guardian_name","guardian_email","guardian_phone","status","notes"] as const;
      for(let index=0;index<body.rows.length;index++){
        const row=body.rows[index]||{};
        const fullName=String(row.full_name||"").trim();
        const email=String(row.email||"").trim().toLowerCase();
        if(!email&&!fullName){errors.push({row:index+2,message:"Indica pelo menos o nome completo ou o email."});continue;}
        let birthDate: string|null=null;
        if(row.birth_date){
          const raw=String(row.birth_date).trim();
          if(/^\d{4}-\d{2}-\d{2}$/.test(raw))birthDate=raw;
          else {const m=raw.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/);if(m)birthDate=m[3]+"-"+m[2].padStart(2,"0")+"-"+m[1].padStart(2,"0");}
          if(!birthDate){errors.push({row:index+2,message:"Não foi possível interpretar a data de nascimento."});continue;}
          const parsed=new Date(birthDate+"T00:00:00Z");if(Number.isNaN(parsed.getTime())||parsed.toISOString().slice(0,10)!==birthDate){errors.push({row:index+2,message:"Data de nascimento inválida."});continue;}
        }
        if(isSportsDirector){
          if(!birthDate){errors.push({row:index+2,message:"A data de nascimento é obrigatória para validar o escalão."});continue;}
          const allowed=await sql.query("SELECT 1 FROM public.season_age_groups sag JOIN public.age_groups g ON g.id=sag.age_group_id WHERE (sag.sports_director_id=$1::uuid OR sag.deputy_sports_director_id=$1::uuid) AND EXTRACT(YEAR FROM $2::date) BETWEEN LEAST(g.min_birth_year,g.max_birth_year) AND GREATEST(g.min_birth_year,g.max_birth_year) LIMIT 1",[account.staff_id,birthDate]);
          if(!allowed.length){errors.push({row:index+2,message:"A data de nascimento não corresponde aos escalões atribuídos."});continue;}
        }
        const existing=email?await sql.query("SELECT id FROM public.athletes WHERE lower(trim(email))=lower($1) LIMIT 1",[email]):[];
        if(existing.length){
          const assignments:string[]=[];const values:unknown[]=[];
          for(const field of editable){
            const raw=row[field];if(raw===undefined||raw===null||String(raw).trim()==="")continue;
            values.push(field==="birth_date"?birthDate:String(raw).trim());
            assignments.push(field+" = $"+values.length+(field==="birth_date"?"::date":""));
          }
          if(email){values.push(email);assignments.push("email = $"+values.length);}
          if(assignments.length){
            values.push(existing[0].id);
            const result=await sql.query("UPDATE public.athletes SET "+assignments.join(", ")+" WHERE id=$"+values.length+"::uuid RETURNING id,full_name,email",[...values]);
            updated.push(result[0]);
          }
          continue;
        }
        if(!fullName){errors.push({row:index+2,message:"O nome completo é obrigatório para criar um novo atleta."});continue;}
        const result=await sql.query("INSERT INTO public.athletes (full_name,birth_date,gender,license_number,inatel_number,email,phone,guardian_name,guardian_email,guardian_phone,status,notes) VALUES ($1,$2::date,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id,full_name,email",[fullName,birthDate,row.gender||null,row.license_number||null,row.inatel_number||null,email||null,row.phone||null,row.guardian_name||null,row.guardian_email||null,row.guardian_phone||null,row.status||"active",row.notes||null]);
        created.push(result[0]);
      }
      return json({created:created.length,updated:updated.length,errors,athletes:[...created,...updated]},errors.length?207:201);
    }
    if(resource==="staff-photo-upload-url"&&request.method==="POST"){
      if(!env.AWS_ACCESS_KEY_ID||!env.AWS_SECRET_ACCESS_KEY||!env.AWS_ENDPOINT_URL_S3||!env.AWS_REGION)return json({error:"O armazenamento de fotografias não está configurado."},503);
      await sql.query("ALTER TABLE public.staff ADD COLUMN IF NOT EXISTS photo_key text");
      const body=await request.json() as {staff_id?:string;file_name?:string;content_type?:string};
      if(!body.staff_id||!body.file_name||!body.content_type)return json({error:"Faltam dados da fotografia."},400);
      if(!["image/jpeg","image/png","image/webp"].includes(body.content_type))return json({error:"Formato de fotografia não permitido."},400);
      const found=await sql.query("SELECT id FROM public.staff WHERE id=$1::uuid",[body.staff_id]);if(!found.length)return json({error:"Elemento do staff não encontrado."},404);
      const safeName=body.file_name.normalize("NFKD").replace(/[^a-zA-Z0-9._-]/g,"_").slice(-100);
      const key=`staff-photos/${body.staff_id}/${crypto.randomUUID()}-${safeName}`;
      const s3=new S3Client({region:env.AWS_REGION,endpoint:env.AWS_ENDPOINT_URL_S3,forcePathStyle:true,credentials:{accessKeyId:env.AWS_ACCESS_KEY_ID,secretAccessKey:env.AWS_SECRET_ACCESS_KEY}});
      const upload_url=await getSignedUrl(s3,new PutObjectCommand({Bucket:"powertogether-documents",Key:key,ContentType:body.content_type}),{expiresIn:300});
      return json({upload_url,file_key:key,headers:{"Content-Type":body.content_type}});
    }
    if(resource==="staff-photo-download"&&request.method==="GET"){
      if(!env.AWS_ACCESS_KEY_ID||!env.AWS_SECRET_ACCESS_KEY||!env.AWS_ENDPOINT_URL_S3||!env.AWS_REGION)return json({error:"O armazenamento de fotografias não está configurado."},503);
      await sql.query("ALTER TABLE public.staff ADD COLUMN IF NOT EXISTS photo_key text");
      if(!id)return json({error:"Identificador em falta."},400);
      const found=await sql.query("SELECT photo_key FROM public.staff WHERE id=$1::uuid",[id]);
      if(!found.length||!found[0].photo_key)return json({error:"Fotografia não encontrada."},404);
      const s3=new S3Client({region:env.AWS_REGION,endpoint:env.AWS_ENDPOINT_URL_S3,forcePathStyle:true,credentials:{accessKeyId:env.AWS_ACCESS_KEY_ID,secretAccessKey:env.AWS_SECRET_ACCESS_KEY}});
      const download_url=await getSignedUrl(s3,new GetObjectCommand({Bucket:"powertogether-documents",Key:String(found[0].photo_key)}),{expiresIn:300});
      return Response.redirect(download_url,302);
    }
    if(resource==="athlete-photo-upload-url"&&request.method==="POST"){
      if(!env.AWS_ACCESS_KEY_ID||!env.AWS_SECRET_ACCESS_KEY||!env.AWS_ENDPOINT_URL_S3||!env.AWS_REGION)return json({error:"O armazenamento de fotografias não está configurado."},503);
      const body=await request.json() as {athlete_id?:string;file_name?:string;content_type?:string};
      if(!body.athlete_id||!body.file_name||!body.content_type)return json({error:"Faltam dados da fotografia."},400);
      if(!["image/jpeg","image/png","image/webp"].includes(body.content_type))return json({error:"Formato de fotografia não permitido."},400);
      const found=await sql.query("SELECT id FROM public.athletes WHERE id=$1::uuid",[body.athlete_id]);if(!found.length)return json({error:"Atleta não encontrado."},404);
      const safeName=body.file_name.normalize("NFKD").replace(/[^a-zA-Z0-9._-]/g,"_").slice(-100);
      const key=`athlete-photos/${body.athlete_id}/${crypto.randomUUID()}-${safeName}`;
      const s3=new S3Client({region:env.AWS_REGION,endpoint:env.AWS_ENDPOINT_URL_S3,forcePathStyle:true,credentials:{accessKeyId:env.AWS_ACCESS_KEY_ID,secretAccessKey:env.AWS_SECRET_ACCESS_KEY}});
      const upload_url=await getSignedUrl(s3,new PutObjectCommand({Bucket:"powertogether-documents",Key:key,ContentType:body.content_type}),{expiresIn:300});
      return json({upload_url,file_key:key,headers:{"Content-Type":body.content_type}});
    }
    if(resource==="athlete-photo-download"&&request.method==="GET"){
      if(!env.AWS_ACCESS_KEY_ID||!env.AWS_SECRET_ACCESS_KEY||!env.AWS_ENDPOINT_URL_S3||!env.AWS_REGION)return json({error:"O armazenamento de fotografias não está configurado."},503);
      if(!id)return json({error:"Identificador em falta."},400);
      const found=isCoach
        ? await sql.query("SELECT a.photo_key FROM public.athletes a WHERE a.id=$1::uuid AND EXISTS (SELECT 1 FROM public.athlete_registrations r JOIN public.season_age_groups sag ON sag.season_id=r.season_id AND sag.age_group_id=r.age_group_id WHERE r.athlete_id=a.id AND r.status='active' AND (sag.head_coach_id=$2::uuid OR sag.assistant_coach_id=$2::uuid))",[id,account.staff_id])
        : await sql.query("SELECT photo_key FROM public.athletes WHERE id=$1::uuid",[id]);
      if(!found.length)return json({error:isCoach?"Não tens acesso à fotografia deste atleta.":"Fotografia não encontrada."},403);
      if(!found[0].photo_key)return json({error:"Fotografia não encontrada."},404);
      const s3=new S3Client({region:env.AWS_REGION,endpoint:env.AWS_ENDPOINT_URL_S3,forcePathStyle:true,credentials:{accessKeyId:env.AWS_ACCESS_KEY_ID,secretAccessKey:env.AWS_SECRET_ACCESS_KEY}});
      const download_url=await getSignedUrl(s3,new GetObjectCommand({Bucket:"powertogether-documents",Key:String(found[0].photo_key)}),{expiresIn:300});
      return Response.redirect(download_url,302);
    }
    if (resource==="document-upload-url" && request.method==="POST") {
      if (!env.AWS_ACCESS_KEY_ID || !env.AWS_SECRET_ACCESS_KEY || !env.AWS_ENDPOINT_URL_S3 || !env.AWS_REGION) return json({error:"O armazenamento de documentos ainda não está configurado no Cloudflare."},503);
      const body=await request.json() as {registration_id?:string;file_name?:string;content_type?:string};
      if(isSportsDirector){
        const allowed=body.registration_id?await sql.query("SELECT 1 FROM public.athlete_registrations r JOIN public.season_age_groups sag ON sag.season_id=r.season_id AND sag.age_group_id=r.age_group_id WHERE r.id=$1::uuid AND (sag.sports_director_id=$2::uuid OR sag.deputy_sports_director_id=$2::uuid)",[body.registration_id,account.staff_id]):[];
        if(!allowed.length)return json({error:"Só podes carregar documentos de inscrições do teu âmbito."},403);
      }
      if (!body.registration_id || !body.file_name || !body.content_type) return json({error:"Faltam dados do ficheiro."},400);
      const allowed=["application/pdf","image/jpeg","image/png"];
      if (!allowed.includes(body.content_type)) return json({error:"Formato não permitido. Utiliza PDF, JPG ou PNG."},400);
      const safeName=body.file_name.normalize("NFKD").replace(/[^a-zA-Z0-9._-]/g,"_").slice(-100);
      const key=`athlete-documents/${body.registration_id}/${crypto.randomUUID()}-${safeName}`;
      const s3=new S3Client({region:env.AWS_REGION,endpoint:env.AWS_ENDPOINT_URL_S3,forcePathStyle:true,credentials:{accessKeyId:env.AWS_ACCESS_KEY_ID,secretAccessKey:env.AWS_SECRET_ACCESS_KEY}});
      const command=new PutObjectCommand({Bucket:"powertogether-documents",Key:key,ContentType:body.content_type});
      const upload_url=await getSignedUrl(s3,command,{expiresIn:300});
      return json({upload_url,file_key:key,headers:{"Content-Type":body.content_type}});
    }
    if (resource==="document-download" && request.method==="GET") {
      if (!env.AWS_ACCESS_KEY_ID || !env.AWS_SECRET_ACCESS_KEY || !env.AWS_ENDPOINT_URL_S3 || !env.AWS_REGION) return json({error:"O armazenamento de documentos ainda não está configurado no Cloudflare."},503);
      if (!id) return json({error:"Identificador em falta."},400);
      const docs=isSportsDirector
        ? await sql.query("SELECT d.file_key FROM public.athlete_documents d JOIN public.athlete_registrations r ON r.id=d.registration_id JOIN public.season_age_groups sag ON sag.season_id=r.season_id AND sag.age_group_id=r.age_group_id WHERE d.id=$1::uuid AND (sag.sports_director_id=$2::uuid OR sag.deputy_sports_director_id=$2::uuid)",[id,account.staff_id])
        : await sql.query("SELECT file_key FROM public.athlete_documents WHERE id=$1::uuid",[id]);
      if (!docs.length || !docs[0].file_key) return json({error:"Ficheiro não encontrado."},404);
      const s3=new S3Client({region:env.AWS_REGION,endpoint:env.AWS_ENDPOINT_URL_S3,forcePathStyle:true,credentials:{accessKeyId:env.AWS_ACCESS_KEY_ID,secretAccessKey:env.AWS_SECRET_ACCESS_KEY}});
      const download_url=await getSignedUrl(s3,new GetObjectCommand({Bucket:"powertogether-documents",Key:String(docs[0].file_key)}),{expiresIn:300});
      return Response.redirect(download_url,302);
    }
    if (request.method==="GET") {
      let result: unknown[];
      if (resource==="athletes") {
        result=isSportsDirector
          ? await sql.query("SELECT DISTINCT a.* FROM public.athletes a JOIN public.season_age_groups sag ON (sag.sports_director_id=$1::uuid OR sag.deputy_sports_director_id=$1::uuid) JOIN public.age_groups g ON g.id=sag.age_group_id WHERE a.birth_date IS NOT NULL AND EXTRACT(YEAR FROM a.birth_date) BETWEEN LEAST(g.min_birth_year,g.max_birth_year) AND GREATEST(g.min_birth_year,g.max_birth_year) ORDER BY a.full_name",[account.staff_id])
          : await sql.query("SELECT * FROM public.athletes ORDER BY full_name");
      } else if (resource==="staff") {
        result=await sql.query("SELECT p.*, s.name AS season_name FROM public.staff p LEFT JOIN public.seasons s ON s.id=p.season_id ORDER BY p.last_name, p.first_name");
      } else if (resource==="season-age-groups") {
        const scopeFilter=String(account.role)==="coach"?" WHERE (sag.head_coach_id=$1::uuid OR sag.assistant_coach_id=$1::uuid OR sag.assistant_coach_2_id=$1::uuid)":"";
        result=await sql.query("SELECT sag.id, sag.season_id, sag.age_group_id, sag.head_coach_id, sag.assistant_coach_id, sag.assistant_coach_2_id, sag.sports_director_id, sag.deputy_sports_director_id, sag.away_meeting_location, sag.away_meeting_lead_hours, sag.home_meeting_lead_hours, sag.registration_fee, sag.monthly_fee, sag.monthly_enabled, sag.billing_start_month, sag.billing_end_month, s.name AS season_name, s.status AS season_status, g.name AS age_group_name, hc.first_name || ' ' || hc.last_name AS head_coach_name, ac.first_name || ' ' || ac.last_name AS assistant_coach_name, ac2.first_name || ' ' || ac2.last_name AS assistant_coach_2_name, sd.first_name || ' ' || sd.last_name AS sports_director_name, dsd.first_name || ' ' || dsd.last_name AS deputy_sports_director_name FROM public.season_age_groups sag JOIN public.seasons s ON s.id=sag.season_id JOIN public.age_groups g ON g.id=sag.age_group_id LEFT JOIN public.staff hc ON hc.id=sag.head_coach_id LEFT JOIN public.staff ac ON ac.id=sag.assistant_coach_id LEFT JOIN public.staff ac2 ON ac2.id=sag.assistant_coach_2_id LEFT JOIN public.staff sd ON sd.id=sag.sports_director_id LEFT JOIN public.staff dsd ON dsd.id=sag.deputy_sports_director_id"+scopeFilter+" ORDER BY s.name, g.name",String(account.role)==="coach"?[account.staff_id]:[]);
      } else if (resource==="documents") {
        result=isSportsDirector
          ? await sql.query("SELECT d.*, dt.name AS document_type_name, a.full_name AS athlete_name, s.name AS season_name, g.name AS age_group_name FROM public.athlete_documents d JOIN public.required_documents dt ON dt.id=d.document_type_id JOIN public.athlete_registrations r ON r.id=d.registration_id JOIN public.athletes a ON a.id=r.athlete_id JOIN public.seasons s ON s.id=r.season_id JOIN public.age_groups g ON g.id=r.age_group_id WHERE EXISTS (SELECT 1 FROM public.season_age_groups sag WHERE sag.season_id=r.season_id AND sag.age_group_id=r.age_group_id AND (sag.sports_director_id=$1::uuid OR sag.deputy_sports_director_id=$1::uuid)) ORDER BY a.full_name, dt.name",[account.staff_id])
          : await sql.query("SELECT d.*, dt.name AS document_type_name, a.full_name AS athlete_name, s.name AS season_name, g.name AS age_group_name FROM public.athlete_documents d JOIN public.required_documents dt ON dt.id=d.document_type_id JOIN public.athlete_registrations r ON r.id=d.registration_id JOIN public.athletes a ON a.id=r.athlete_id JOIN public.seasons s ON s.id=r.season_id JOIN public.age_groups g ON g.id=r.age_group_id ORDER BY a.full_name, dt.name");
      } else if (resource==="registrations") {
        const scope=String(account.role)==="sports_director"?" AND EXISTS (SELECT 1 FROM public.season_age_groups sag WHERE sag.season_id=r.season_id AND sag.age_group_id=r.age_group_id AND (sag.sports_director_id=$1::uuid OR sag.deputy_sports_director_id=$1::uuid))":String(account.role)==="coach"?" AND EXISTS (SELECT 1 FROM public.season_age_groups sag WHERE sag.season_id=r.season_id AND sag.age_group_id=r.age_group_id AND (sag.head_coach_id=$1::uuid OR sag.assistant_coach_id=$1::uuid OR sag.assistant_coach_2_id=$1::uuid))":""; const query="SELECT r.*, a.full_name AS athlete_name, a.photo_key AS photo_key, a.status AS athlete_status, s.name AS season_name, g.name AS age_group_name, CASE WHEN EXISTS (SELECT 1 FROM public.required_documents dt LEFT JOIN public.athlete_documents d ON d.document_type_id=dt.id AND d.registration_id=r.id WHERE dt.name='Exame médico-desportivo' AND dt.active=true AND (d.id IS NULL OR (d.ignored=false AND d.status NOT IN ('submitted','validated')))) THEN 'red' WHEN EXISTS (SELECT 1 FROM public.required_documents dt LEFT JOIN public.athlete_documents d ON d.document_type_id=dt.id AND d.registration_id=r.id WHERE dt.active=true AND d.ignored=false AND (d.id IS NULL OR d.status NOT IN ('submitted','validated'))) THEN 'yellow' ELSE 'green' END AS document_status FROM public.athlete_registrations r JOIN public.athletes a ON a.id=r.athlete_id JOIN public.seasons s ON s.id=r.season_id JOIN public.age_groups g ON g.id=r.age_group_id WHERE true"+scope+" ORDER BY s.name DESC, a.full_name"; result=await sql.query(query,["sports_director","coach"].includes(String(account.role))?[account.staff_id]:[]);
      } else {
        result=await sql.query(`SELECT * FROM public.${config.table} ORDER BY name`);
      }
      return json(result);
    }
    if (request.method==="POST" || request.method==="PUT") {
      const body=await request.json() as Record<string,unknown>;
      if(isSportsDirector && resource==="registrations"){
        if(request.method==="POST"){
          const allowed=await sql.query("SELECT 1 FROM public.season_age_groups sag WHERE sag.season_id=$1::uuid AND sag.age_group_id=$2::uuid AND (sag.sports_director_id=$3::uuid OR sag.deputy_sports_director_id=$3::uuid)",[body.season_id,body.age_group_id,account.staff_id]);
          if(!allowed.length)return json({error:"Só podes criar inscrições nos escalões e épocas que te foram atribuídos."},403);
        }else if(request.method==="PUT"){
          const allowed=await sql.query("SELECT 1 FROM public.athlete_registrations r JOIN public.season_age_groups sag ON sag.season_id=r.season_id AND sag.age_group_id=r.age_group_id WHERE r.id=$1::uuid AND (sag.sports_director_id=$2::uuid OR sag.deputy_sports_director_id=$2::uuid)",[id,account.staff_id]);
          if(!allowed.length)return json({error:"Só podes editar inscrições dos escalões e épocas que te foram atribuídos."},403);
        }
      }
      if(isSportsDirector && resource==="documents"){
        const registrationId=String(body.registration_id||"");
        const allowed=registrationId?await sql.query("SELECT 1 FROM public.athlete_registrations r JOIN public.season_age_groups sag ON sag.season_id=r.season_id AND sag.age_group_id=r.age_group_id WHERE r.id=$1::uuid AND (sag.sports_director_id=$2::uuid OR sag.deputy_sports_director_id=$2::uuid)",[registrationId,account.staff_id]):[];
        if(request.method==="POST"&&!allowed.length)return json({error:"O documento não pertence a uma inscrição do teu âmbito."},403);
        if(request.method==="PUT"){
          const existing=await sql.query("SELECT r.id FROM public.athlete_documents d JOIN public.athlete_registrations r ON r.id=d.registration_id JOIN public.season_age_groups sag ON sag.season_id=r.season_id AND sag.age_group_id=r.age_group_id WHERE d.id=$1::uuid AND (sag.sports_director_id=$2::uuid OR sag.deputy_sports_director_id=$2::uuid)",[id,account.staff_id]);
          if(!existing.length)return json({error:"Não tens permissões para atualizar este documento."},403);
        }
      }
      if (request.method==="POST") for (const key of config.required) if (body[key]===undefined || body[key]===null || body[key]==="") return json({error:`O campo ${key} é obrigatório.`},400);
      if(resource==="registrations" && body.status==="cancelled") {
        if(!id)return json({error:"Identificador da inscrição em falta."},400);
        const cancellationDate=String(body.cancellation_date||"");
        const dateMatch=cancellationDate.match(/^(\d{4})-(\d{2})-(\d{2})$/);
        if(!dateMatch)return json({error:"Indica uma data de cancelamento válida."},400);
        const year=Number(dateMatch[1]),month=Number(dateMatch[2]),day=Number(dateMatch[3]);
        const parsedDate=new Date(Date.UTC(year,month-1,day));
        if(parsedDate.getUTCFullYear()!==year||parsedDate.getUTCMonth()!==month-1||parsedDate.getUTCDate()!==day)return json({error:"Indica uma data de cancelamento válida."},400);
        const found=await sql.query("SELECT id FROM public.athlete_registrations WHERE id=$1::uuid",[id]);
        if(!found.length)return json({error:"Inscrição não encontrada."},404);
        await sql.query("DELETE FROM public.financial_charges fc WHERE fc.registration_id=$1::uuid AND fc.charge_type='monthly' AND fc.reference_month >= (date_trunc('month',$2::date)+interval '1 month')::date AND NOT EXISTS (SELECT 1 FROM public.payment_allocations pa WHERE pa.charge_id=fc.id)",[id,cancellationDate]);
        await sql.query("UPDATE public.athlete_registrations SET status='inactive', cancellation_date=$2::date, updated_at=now() WHERE id=$1::uuid",[id,cancellationDate]);
        return json({success:true});
      }
      if(resource==="season-age-groups"){const roleByField:Record<string,string>={head_coach_id:"Treinador",assistant_coach_id:"Treinador",assistant_coach_2_id:"Treinador",sports_director_id:"Diretor Desportivo",deputy_sports_director_id:"Diretor Desportivo"};for(const [field,expectedRole] of Object.entries(roleByField)){if(Object.prototype.hasOwnProperty.call(body,field)&&body[field]){const assigned=await sql.query("SELECT role_title,status FROM public.staff WHERE id=$1::uuid",[body[field]]);if(!assigned.length||assigned[0].status!=="active"||assigned[0].role_title!==expectedRole)return json({error:`O campo ${field==="head_coach_id"?"Treinador principal":field==="assistant_coach_id"?"Treinador adjunto":field==="assistant_coach_2_id"?"Treinador adjunto 2":field==="sports_director_id"?"Diretor desportivo":"Sub-diretor desportivo"} só pode receber um elemento ativo com a função ${expectedRole}.`},400);}}}
      if(resource==="athletes"){
        // Validate age-group scope only when creating an athlete or changing birth_date.
        // Partial updates (e.g. photo_key upload) must not require the birth date again.
        if(isSportsDirector&&(request.method==="POST"||Object.prototype.hasOwnProperty.call(body,"birth_date"))){
          const birthDate=String(body.birth_date||"").slice(0,10);
          if(!/^\d{4}-\d{2}-\d{2}$/.test(birthDate))return json({error:"A data de nascimento é obrigatória para validar o escalão."},400);
          const allowed=await sql.query("SELECT 1 FROM public.season_age_groups sag JOIN public.age_groups g ON g.id=sag.age_group_id WHERE (sag.sports_director_id=$1::uuid OR sag.deputy_sports_director_id=$1::uuid) AND EXTRACT(YEAR FROM $2::date) BETWEEN LEAST(g.min_birth_year,g.max_birth_year) AND GREATEST(g.min_birth_year,g.max_birth_year) LIMIT 1",[account.staff_id,birthDate]);
          if(!allowed.length)return json({error:"A data de nascimento não corresponde ao intervalo de anos de nascimento dos escalões que te estão atribuídos."},403);
        }
        for(const field of ["email","guardian_email"]){const value=body[field];if(value&&typeof value==="string"&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim()))return json({error:`O campo ${field==="email"?"Email":"Email do encarregado"} não tem um formato válido.`},400);}
        for(const field of ["phone","guardian_phone"]){const value=body[field];if(value&&typeof value==="string"){const digits=value.replace(/\D/g,"");if(digits.length<9||digits.length>15)return json({error:`O campo ${field==="phone"?"Telemóvel":"Telemóvel do encarregado"} deve ter entre 9 e 15 dígitos.`},400);}}
        if(body.gender&&!["F","M","Other"].includes(String(body.gender)))return json({error:"Seleciona um género válido."},400);
      }
      const keys=config.columns.filter(key=>Object.prototype.hasOwnProperty.call(body,key));
      if (!keys.length) return json({error:"Não foram enviados campos válidos."},400);
      const values=keys.map(key=>body[key]===""?null:body[key]);
      if (request.method==="POST") {
        if (resource==="documents") {
          const result=await sql.query("INSERT INTO public.athlete_documents (registration_id,document_type_id,status,ignored,file_key,file_name,submitted_at,validated_at,expiry_date,notes) VALUES ($1::uuid,$2::uuid,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (registration_id,document_type_id) DO UPDATE SET status=EXCLUDED.status, ignored=EXCLUDED.ignored, file_key=COALESCE(EXCLUDED.file_key,athlete_documents.file_key), file_name=COALESCE(EXCLUDED.file_name,athlete_documents.file_name), submitted_at=COALESCE(EXCLUDED.submitted_at,athlete_documents.submitted_at), validated_at=COALESCE(EXCLUDED.validated_at,athlete_documents.validated_at), expiry_date=COALESCE(EXCLUDED.expiry_date,athlete_documents.expiry_date), notes=COALESCE(EXCLUDED.notes,athlete_documents.notes), updated_at=now() RETURNING *",[body.registration_id,body.document_type_id,body.status||"pending",body.ignored===true,body.file_key||null,body.file_name||null,body.submitted_at||null,body.validated_at||null,body.expiry_date||null,body.notes||null]);
          return json(result[0],201);
        }
        const cols=keys.join(", ");
        const placeholders=keys.map((_,i)=>"$"+(i+1)).join(", ");
        const result=await sql.query("INSERT INTO public."+config.table+" ("+cols+") VALUES ("+placeholders+") RETURNING *",values);
        return json(result[0],201);
      }
      if (!id) return json({error:"Identificador em falta."},400);
      const assignments=keys.map((key,i)=>`${key} = $${i+1}`).join(", ");
      const result=await sql.query(`UPDATE public.${config.table} SET ${assignments}, updated_at=now() WHERE id = $${keys.length+1}::uuid RETURNING *`,[...values,id]);
      if (!result.length) return json({error:"Registo não encontrado."},404);
      return json(result[0]);
    }
    if (request.method==="DELETE") {
      if (!id) return json({error:"Identificador em falta."},400);
      const result=await sql.query(`DELETE FROM public.${config.table} WHERE id = $1::uuid RETURNING id`,[id]);
      if (!result.length) return json({error:"Registo não encontrado."},404);
      return json({success:true});
    }
    return json({error:"Método não permitido."},405);
  } catch (error) {
    const message=error instanceof Error?error.message:"Erro inesperado.";
    if (message.includes("duplicate key")) return json({error:resource==="registrations"?"Este atleta já tem uma inscrição nesta época.":"Esta associação já existe."},409);
    if (message.includes("foreign key")) return json({error:"Não é possível concluir a operação: confirma se o escalão está ativo na época selecionada ou se existem registos associados."},409);
    return json({error:`Ocorreu um erro ao processar o pedido: ${message}`},500);
  }
};
