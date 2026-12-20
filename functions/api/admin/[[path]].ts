import { neon } from "@neondatabase/serverless";
import { createRemoteJWKSet, jwtVerify } from "jose";

interface Env { DATABASE_URL: string }
interface Context { request: Request; env: Env }

const authBase = "https://ep-patient-violet-bh2250ac.neonauth.c-10.eu-central-1.aws.neon.tech/powertogether/auth";
const jwks = createRemoteJWKSet(new URL(authBase + "/.well-known/jwks.json"));
const issuer = new URL(authBase).origin;

const resources = {
  seasons: { table: "seasons", columns: ["name","start_date","end_date","status"], required: ["name","start_date","end_date"] },
  "age-groups": { table: "age_groups", columns: ["name","min_birth_year","max_birth_year","description"], required: ["name"] },
  athletes: { table: "athletes", columns: ["first_name","last_name","birth_date","gender","license_number","inatel_number","email","phone","guardian_name","guardian_email","guardian_phone","status","notes"], required: ["first_name","last_name"] },
  staff: { table: "staff", columns: ["first_name","last_name","role_title","email","phone","season_id","status","notes"], required: ["first_name","last_name","role_title"] },
  "season-age-groups": { table: "season_age_groups", columns: ["season_id","age_group_id","head_coach_id","assistant_coach_id","sports_director_id","deputy_sports_director_id","registration_fee","monthly_fee","monthly_enabled","billing_start_month","billing_end_month"], required: ["season_id","age_group_id"] },
  registrations: { table: "athlete_registrations", columns: ["athlete_id","season_id","age_group_id","status","registration_exempt","monthly_exempt","exemption_reason","notes"], required: ["athlete_id","season_id","age_group_id"] },
  "document-types": { table: "required_documents", columns: ["name","description","is_required","requires_expiry","active"], required: ["name"] },
  documents: { table: "athlete_documents", columns: ["registration_id","document_type_id","status","file_key","file_name","submitted_at","validated_at","expiry_date","notes"], required: ["registration_id","document_type_id"] },
} as const;

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type":"application/json; charset=utf-8", "Cache-Control":"no-store" } });
}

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
  const admins=await sql.query("SELECT role FROM public.app_users WHERE user_id = $1::uuid",[userId]);
  if (!admins.length || admins[0].role!=="admin") return json({error:"Não tens permissões de administrador."},403);

  const url=new URL(request.url);
  const parts=url.pathname.split("/").filter(Boolean);
  const resource=parts[2] as keyof typeof resources;
  const id=parts[3];
  const config=resources[resource];
  if (!config) return json({error:"Recurso não encontrado."},404);

  try {
    if (request.method==="GET") {
      let result: unknown[];
      if (resource==="athletes") {
        result=await sql.query("SELECT * FROM public.athletes ORDER BY last_name, first_name");
      } else if (resource==="staff") {
        result=await sql.query("SELECT p.*, s.name AS season_name FROM public.staff p LEFT JOIN public.seasons s ON s.id=p.season_id ORDER BY p.last_name, p.first_name");
      } else if (resource==="season-age-groups") {
        result=await sql.query("SELECT sag.id, sag.season_id, sag.age_group_id, sag.head_coach_id, sag.assistant_coach_id, sag.sports_director_id, sag.deputy_sports_director_id, sag.registration_fee, sag.monthly_fee, sag.monthly_enabled, sag.billing_start_month, sag.billing_end_month, s.name AS season_name, g.name AS age_group_name, hc.first_name || ' ' || hc.last_name AS head_coach_name, ac.first_name || ' ' || ac.last_name AS assistant_coach_name, sd.first_name || ' ' || sd.last_name AS sports_director_name, dsd.first_name || ' ' || dsd.last_name AS deputy_sports_director_name FROM public.season_age_groups sag JOIN public.seasons s ON s.id=sag.season_id JOIN public.age_groups g ON g.id=sag.age_group_id LEFT JOIN public.staff hc ON hc.id=sag.head_coach_id LEFT JOIN public.staff ac ON ac.id=sag.assistant_coach_id LEFT JOIN public.staff sd ON sd.id=sag.sports_director_id LEFT JOIN public.staff dsd ON dsd.id=sag.deputy_sports_director_id ORDER BY s.name, g.name");
      } else if (resource==="documents") {
        result=await sql.query("SELECT d.*, dt.name AS document_type_name, a.first_name || ' ' || a.last_name AS athlete_name, s.name AS season_name, g.name AS age_group_name FROM public.athlete_documents d JOIN public.required_documents dt ON dt.id=d.document_type_id JOIN public.athlete_registrations r ON r.id=d.registration_id JOIN public.athletes a ON a.id=r.athlete_id JOIN public.seasons s ON s.id=r.season_id JOIN public.age_groups g ON g.id=r.age_group_id ORDER BY a.last_name, a.first_name, dt.name");
      } else if (resource==="registrations") {
        result=await sql.query("SELECT r.*, a.first_name || ' ' || a.last_name AS athlete_name, s.name AS season_name, g.name AS age_group_name FROM public.athlete_registrations r JOIN public.athletes a ON a.id=r.athlete_id JOIN public.seasons s ON s.id=r.season_id JOIN public.age_groups g ON g.id=r.age_group_id ORDER BY s.name DESC, a.last_name, a.first_name");
      } else {
        result=await sql.query(`SELECT * FROM public.${config.table} ORDER BY name`);
      }
      return json(result);
    }
    if (request.method==="POST" || request.method==="PUT") {
      const body=await request.json() as Record<string,unknown>;
      for (const key of config.required) if (body[key]===undefined || body[key]===null || body[key]==="") return json({error:`O campo ${key} é obrigatório.`},400);
      const keys=config.columns.filter(key=>Object.prototype.hasOwnProperty.call(body,key));
      if (!keys.length) return json({error:"Não foram enviados campos válidos."},400);
      const values=keys.map(key=>body[key]===""?null:body[key]);
      if (request.method==="POST") {
        const cols=keys.join(", ");
        const placeholders=keys.map((_,i)=>`$${i+1}`).join(", ");
        const result=await sql.query(`INSERT INTO public.${config.table} (${cols}) VALUES (${placeholders}) RETURNING *`,values);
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
    return json({error:"Ocorreu um erro ao processar o pedido."},500);
  }
};
