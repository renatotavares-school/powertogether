import { neon } from "@neondatabase/serverless";
import { createRemoteJWKSet, jwtVerify } from "jose";

interface Env { DATABASE_URL: string }
interface Context { request: Request; env: Env }

const authBase = "https://ep-patient-violet-bh2250ac.neonauth.c-10.eu-central-1.aws.neonauth.neon.tech/powertogether/auth";
const jwks = createRemoteJWKSet(new URL("https://ep-patient-violet-bh2250ac.neonauth.c-10.eu-central-1.aws.neon.tech/powertogether/auth/.well-known/jwks.json"));
const issuer = new URL(authBase).origin;

const resources = {
  seasons: { table: "seasons", columns: ["name","start_date","end_date","status"], required: ["name","start_date","end_date"] },
  "age-groups": { table: "age_groups", columns: ["name","min_birth_year","max_birth_year","description"], required: ["name"] },
  athletes: { table: "athletes", columns: ["first_name","last_name","birth_date","gender","license_number","email","phone","guardian_name","guardian_email","guardian_phone","season_id","age_group_id","status","notes"], required: ["first_name","last_name"] },
  staff: { table: "staff", columns: ["first_name","last_name","role_title","email","phone","season_id","status","notes"], required: ["first_name","last_name","role_title"] },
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
        result=await sql.query("SELECT a.*, s.name AS season_name, g.name AS age_group_name FROM public.athletes a LEFT JOIN public.seasons s ON s.id=a.season_id LEFT JOIN public.age_groups g ON g.id=a.age_group_id ORDER BY a.last_name, a.first_name");
      } else if (resource==="staff") {
        result=await sql.query("SELECT p.*, s.name AS season_name FROM public.staff p LEFT JOIN public.seasons s ON s.id=p.season_id ORDER BY p.last_name, p.first_name");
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
    if (message.includes("duplicate key")) return json({error:"Já existe um registo com estes dados (por exemplo, nome ou número de licença)."},409);
    if (message.includes("foreign key")) return json({error:"Não é possível eliminar este registo porque está associado a outros dados."},409);
    return json({error:"Ocorreu um erro ao processar o pedido."},500);
  }
};
