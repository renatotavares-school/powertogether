import { useEffect, useState, type FormEvent } from "react";
import { Eye, EyeOff, LockKeyhole, Mail, ShieldCheck } from "lucide-react";
import { authClient } from "./lib/auth";
import AdminPortal from "./components/AdminPortal";
import AthletePortal from "./components/AthletePortal";

type UserSession = { session?: { id: string; access_token?: string; token?: string }; user?: { id: string; name?: string; email?: string } } | null;

export default function App() {
  const [identifier, setIdentifier] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [remember, setRemember] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [session, setSession] = useState<UserSession>(null);
  const [checking, setChecking] = useState(true);
  const [resetMode, setResetMode] = useState<"login" | "request" | "reset">(() => new URLSearchParams(window.location.search).has("token") ? "reset" : "login");
  const [resetToken] = useState(() => new URLSearchParams(window.location.search).get("token") || "");
  const [resetEmail, setResetEmail] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [resetNotice, setResetNotice] = useState("");
  const [registerMode,setRegisterMode]=useState(false);
  const [registerPhone,setRegisterPhone]=useState("");
  const [profile,setProfile]=useState<{role:string;status:string;hasAthlete?:boolean;hasStaff?:boolean;read_only?:boolean;guardianAthletes?:{id:string;full_name:string;birth_date?:string|null}[]}|null>(null);
  const [selectedGuardianAthlete,setSelectedGuardianAthlete]=useState("");
  const [activeArea,setActiveArea]=useState<"admin"|"athlete"|null>(null);
  const [profileLoading,setProfileLoading]=useState(false);

  useEffect(() => {
    authClient.getSession()
      .then(({ data }) => setSession(data as UserSession))
      .catch(() => setSession(null))
      .finally(() => setChecking(false));
  }, []);



  useEffect(() => {
    if (!session?.user) { setProfile(null); setActiveArea(null); return; }
    let cancelled = false;
    setProfileLoading(true);
    authClient.getSession().then(({ data }) => {
      const current = data as UserSession;
      const accessToken = current?.session?.access_token || current?.session?.token || "";
      if (!accessToken) throw new Error("A sessão expirou. Inicia sessão novamente.");
      return fetch("/api/access-request", { headers: { Authorization: `Bearer ${accessToken}` } });
    })
      .then(async response => {
        if (!response.ok) throw new Error("Não foi possível carregar os perfis da conta.");
        return response.json();
      })
      .then(data => {
        if (cancelled) return;
        setProfile(data);
        if (data.role === "guardian") { setActiveArea("athlete"); setSelectedGuardianAthlete(data.guardianAthletes?.length===1?data.guardianAthletes[0].id:""); }
        else if (data.hasAthlete && data.role !== "athlete") setActiveArea(null);
        else if (data.role === "athlete" || data.hasAthlete) setActiveArea("athlete");
        else setActiveArea("admin");
      })
      .catch(() => { if (!cancelled) setProfile(null); })
      .finally(() => { if (!cancelled) setProfileLoading(false); });
    return () => { cancelled = true; };
  }, [session]);
  
  useEffect(() => {
    if (!session?.user || profile?.status !== "approved") return;
    const accessToken = session.session?.access_token || session.session?.token || "";
    if (!accessToken) return;
    const sendLog = (event_type: "session_start" | "activity") => {
      void fetch("/api/admin/access-logs", {
        method: "POST",
        headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ event_type }),
        keepalive: true,
      }).catch(() => undefined);
    };
    sendLog("session_start");
    const heartbeat = window.setInterval(() => {
      if (document.visibilityState === "visible") sendLog("activity");
    }, 5 * 60 * 1000);
    return () => window.clearInterval(heartbeat);
  }, [session, profile?.status]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const result = await authClient.signIn.email({
        email: identifier.trim(),
        password,
        rememberMe: remember,
      });
      if (result.error) {
        setError(result.error.message || "Não foi possível iniciar sessão. Verifica as credenciais.");
      } else {
        const current = await authClient.getSession();
        setSession(current.data as UserSession);
        setPassword("");
      }
    } catch {
      setError("Não foi possível contactar o serviço de autenticação. Tenta novamente.");
    } finally {
      setBusy(false);
    }
  }

  async function handleRegister(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError("");
    setResetNotice("");
    try {
      const created = await authClient.signUp.email({
        email: identifier.trim(),
        password,
        name: identifier.trim(),
      });
      if (created.error) {
        setError(created.error.message || "Não foi possível criar a conta.");
        return;
      }
      const current = await authClient.getSession();
      const active = current.data as UserSession;
      setSession(active);
      const accessToken = active?.session?.access_token || active?.session?.token || "";
      if (!accessToken) {
        setResetNotice("Conta criada. Confirma o email, inicia sessão e submete o pedido de acesso com o teu telemóvel.");
        setRegisterMode(false);
        return;
      }
      const response = await fetch("/api/access-request", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ email: identifier.trim(), phone: registerPhone }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Não foi possível submeter o pedido.");
      setProfile({ role: "pending", status: "pending" });
      setPassword("");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Não foi possível criar a conta.");
    } finally {
      setBusy(false);
    }
  }

  async function handleForgotPassword() {
    setResetEmail(identifier.trim());
    setResetNotice("");
    setError("");
    setResetMode("request");
  }

  async function handleRequestPasswordReset(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError("");
    setResetNotice("");
    try {
      const result = await authClient.requestPasswordReset({
        email: resetEmail.trim(),
        redirectTo: window.location.origin + "/",
      });
      if (result.error) {
        setError(result.error.message || "Não foi possível enviar o email de recuperação.");
      } else {
        setResetNotice("Se existir uma conta associada a este email, receberás uma mensagem com as instruções para definir uma nova password.");
      }
    } catch {
      setError("Não foi possível contactar o serviço de autenticação. Tenta novamente.");
    } finally {
      setBusy(false);
    }
  }

  async function handleSetPassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!resetToken) {
      setError("O link de recuperação é inválido ou já expirou. Pede um novo email de recuperação.");
      return;
    }
    if (newPassword.length < 8) {
      setError("A password deve ter pelo menos 8 caracteres.");
      return;
    }
    if (newPassword !== confirmPassword) {
      setError("As passwords não coincidem.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const result = await authClient.resetPassword({ newPassword, token: resetToken });
      if (result.error) {
        setError(result.error.message || "Não foi possível definir a password. Pede um novo link.");
      } else {
        window.history.replaceState({}, "", window.location.pathname);
        setResetMode("login");
        setIdentifier(resetEmail);
        setPassword("");
        setNewPassword("");
        setConfirmPassword("");
        setResetNotice("Password definida com sucesso. Já podes iniciar sessão.");
      }
    } catch {
      setError("Não foi possível validar o link. Pede um novo email de recuperação.");
    } finally {
      setBusy(false);
    }
  }

  async function handleSignOut() {
    await authClient.signOut();
    setSession(null);
  }

  if (checking) return <main className="loading-screen"><div className="loader"/><span>A verificar sessão...</span></main>;

  if (resetMode !== "login") {
    return <main className="login-shell">
      <section className="brand-panel" aria-label="Powertogether">
        <div className="brand-glow"/>
        <div className="brand-content">
          <div className="team-mark"><img src="/powertogether-logo.webp" alt="Powertogether" /></div>
          <div className="brand-copy"><p className="eyebrow">TEAM MANAGEMENT PORTAL</p><h1>POWER<br/><span>TOGETHER.</span></h1><p className="brand-description">Unidos pelo jogo.<br/>Movidos pela equipa.</p></div>
          <div className="brand-footer"><span className="footer-line"/><span>EST. 2013&nbsp; · &nbsp;VILA NOVA DE GAIA</span></div>
        </div>
        <div className="court-lines" aria-hidden="true"><span/><span/><span/></div>
      </section>
      <section className="form-panel">
        <div className="form-topline"><div className="mobile-logo"><img src="/powertogether-logo.webp" alt="" /><span>POWERTOGETHER</span></div><span className="secure-label"><ShieldCheck size={15}/> ÁREA RESERVADA</span></div>
        <div className="login-card">
          <div className="welcome-icon"><LockKeyhole size={21}/></div>
          <p className="section-kicker">SEGURANÇA DA CONTA</p>
          <h2>{resetMode === "reset" ? "Definir password" : "Recuperar acesso"}</h2>
          <p className="intro">{resetMode === "reset" ? "Escolhe uma nova password para acederes ao portal." : "Indica o email da tua conta. Enviaremos um link para definires uma nova password."}</p>
          {resetMode === "request" ? <form onSubmit={handleRequestPasswordReset}>
            <label htmlFor="reset-email">Email</label>
            <div className="input-wrap"><Mail size={18}/><input id="reset-email" type="email" autoComplete="email" placeholder="O teu endereço de email" value={resetEmail} onChange={e=>{setResetEmail(e.target.value);setError("");}} required/></div>
            {error && <div className="error-message" role="alert">{error}</div>}
            {resetNotice && <div className="success-message" role="status">{resetNotice}</div>}
            <button className="submit-button" type="submit" disabled={busy}>{busy ? "A enviar..." : "Enviar link"} <span>→</span></button>
          </form> : <form onSubmit={handleSetPassword}>
            <label htmlFor="new-password">Nova password</label>
            <div className="input-wrap"><LockKeyhole size={18}/><input id="new-password" type="password" autoComplete="new-password" placeholder="Mínimo de 8 caracteres" value={newPassword} onChange={e=>setNewPassword(e.target.value)} required minLength={8}/></div>
            <label htmlFor="confirm-password">Confirmar password</label>
            <div className="input-wrap"><LockKeyhole size={18}/><input id="confirm-password" type="password" autoComplete="new-password" placeholder="Repete a nova password" value={confirmPassword} onChange={e=>setConfirmPassword(e.target.value)} required minLength={8}/></div>
            {error && <div className="error-message" role="alert">{error}</div>}
            <button className="submit-button" type="submit" disabled={busy}>{busy ? "A guardar..." : "Definir password"} <span>→</span></button>
          </form>}
          <button className="text-button" type="button" onClick={()=>{setResetMode("login");setError("");setResetNotice("");}}>Voltar ao início de sessão</button>
        </div>
        <footer className="form-footer"><span>© {new Date().getFullYear()} Powertogether</span><span>TEAM MANAGEMENT <b>·</b> v0.2.1</span></footer>
      </section>
    </main>;
  }

  if (session?.user) {
    const accessToken = session.session?.access_token || session.session?.token || "";
    if (!accessToken) return <main className="loading-screen"><p>Não foi possível obter o token de acesso. Termina a sessão e inicia-a novamente.</p><button className="submit-button" onClick={handleSignOut}>Terminar sessão</button></main>;
    if (profileLoading) return <main className="loading-screen"><div className="loader"/><span>A carregar os teus perfis...</span></main>;
    if (!profile || profile.status !== "approved") return <main className="loading-screen"><p>A tua conta ainda não tem acesso aprovado. Se já submeteste um pedido, aguarda a aprovação da administração.</p><button className="submit-button" onClick={handleSignOut}>Terminar sessão</button></main>;
    const role: string = String(profile.role);
    const hasAdmin = role === "admin";
    const hasAthlete = Boolean(profile.hasAthlete);
    if (hasAthlete && role !== "athlete" && role !== "guardian" && !activeArea) return <main className="login-shell"><section className="form-panel" style={{width:"100%",minHeight:"100vh",justifyContent:"center"}}><div className="login-card"><div className="welcome-icon"><ShieldCheck size={21}/></div><p className="section-kicker">POWERTOGETHER</p><h2>Como pretendes entrar?</h2><p className="intro">Esta conta tem acesso à área de Atleta e à área de {role === "admin" ? "Administrador" : role === "sports_director" ? "Diretor Desportivo" : role === "director_general" ? "Diretor Geral" : role === "treasurer" ? "Tesouraria" : role === "coach" ? "Treinador" : "Gestão"}. Escolhe o perfil que pretendes utilizar.</p><button className="submit-button" type="button" onClick={()=>setActiveArea("admin")}>Entrar como {role === "admin" ? "Administrador" : role === "sports_director" ? "Diretor Desportivo" : role === "director_general" ? "Diretor Geral" : role === "treasurer" ? "Tesoureiro" : role === "coach" ? "Treinador" : "Gestor"} <span>→</span></button><button className="submit-button" type="button" style={{marginTop:12}} onClick={()=>setActiveArea("athlete")}>Entrar como Atleta <span>→</span></button><button className="text-button" type="button" onClick={handleSignOut}>Terminar sessão</button></div></section></main>;
    if(role==="guardian"){
      const linked=profile.guardianAthletes||[];
      if(!linked.length)return <main className="loading-screen"><p>Não existem atletas ativos associados a esta conta. Contacta a administração.</p><button className="submit-button" onClick={handleSignOut}>Terminar sessão</button></main>;
      if(!selectedGuardianAthlete||!linked.some(a=>a.id===selectedGuardianAthlete))return <main className="login-shell"><section className="form-panel" style={{width:"100%",minHeight:"100vh",justifyContent:"center"}}><div className="login-card"><div className="welcome-icon"><ShieldCheck size={21}/></div><p className="section-kicker">POWERTOGETHER · ÁREA FAMILIAR</p><h2>Selecionar atleta</h2><p className="intro">Escolhe o atleta cuja informação pretendes consultar.</p>{linked.map(a=><button key={a.id} className="submit-button" style={{marginTop:10}} type="button" onClick={()=>setSelectedGuardianAthlete(a.id)}>{a.full_name}<span>→</span></button>)}<button className="text-button" type="button" onClick={handleSignOut}>Terminar sessão</button></div></section></main>;
      return <AthletePortal key={selectedGuardianAthlete} token={accessToken} userName={session.user.name||"Encarregado de Educação"} userEmail={session.user.email} onSignOut={handleSignOut} guardianMode={true} athleteId={selectedGuardianAthlete} />;
    }
    if (activeArea === "athlete") return <AthletePortal token={accessToken} userName={session.user.name || "Atleta"} userEmail={session.user.email} onSignOut={handleSignOut} onBack={hasAdmin?()=>setActiveArea("admin"):undefined} />;
    if (role === "sports_director") return <AdminPortal token={accessToken} userName={session.user.name || "Utilizador"} userEmail={session.user.email} onSignOut={handleSignOut} sportsDirector={true} readOnly={Boolean(profile.read_only)} />;
    if (role === "director_general") return <AdminPortal token={accessToken} userName={session.user.name || "Utilizador"} userEmail={session.user.email} onSignOut={handleSignOut} financeOnly={true} />;
    if (role === "treasurer") return <AdminPortal token={accessToken} userName={session.user.name || "Tesoureiro"} userEmail={session.user.email} onSignOut={handleSignOut} financeOnly={true} treasurer={true} />;
    if (role === "coach") return <AdminPortal token={accessToken} userName={session.user.name || "Treinador"} userEmail={session.user.email} onSignOut={handleSignOut} coach={true} />;
    if ((hasAdmin || activeArea === "admin")) return <AdminPortal token={accessToken} userName={session.user.name || "Administrador"} userEmail={session.user.email} onSignOut={handleSignOut} />;
    if (hasAdmin) return <AdminPortal token={accessToken} userName={session.user.name || "Administrador"} userEmail={session.user.email} onSignOut={handleSignOut} />;
    if (hasAthlete || role === "athlete") return <AthletePortal token={accessToken} userName={session.user.name || "Atleta"} userEmail={session.user.email} onSignOut={handleSignOut} />;
    return <main className="loading-screen"><p>Não foi possível identificar os perfis autorizados para esta conta.</p><button className="text-button" onClick={handleSignOut}>Terminar sessão</button></main>;
  }

  return <main className="login-shell">
    <section className="brand-panel" aria-label="Powertogether">
      <div className="brand-glow"/>
      <div className="brand-content">
        <div className="team-mark"><img src="/powertogether-logo.webp" alt="Powertogether" /></div>
        <div className="brand-copy"><p className="eyebrow">TEAM MANAGEMENT PORTAL</p><h1>POWER<br/><span>TOGETHER.</span></h1><p className="brand-description">Unidos pelo jogo.<br/>Movidos pela equipa.</p></div>
        <div className="brand-footer"><span className="footer-line"/><span>EST. 2013&nbsp; · &nbsp;VILA NOVA DE GAIA</span></div>
      </div>
      <div className="court-lines" aria-hidden="true"><span/><span/><span/></div>
    </section>
    <section className="form-panel">
      <div className="form-topline"><div className="mobile-logo"><img src="/powertogether-logo.webp" alt="" /><span>POWERTOGETHER</span></div><span className="secure-label"><ShieldCheck size={15}/> ÁREA RESERVADA</span></div>
      <div className="login-card">
        <div className="welcome-icon"><LockKeyhole size={21}/></div>
        <p className="section-kicker">BEM-VINDO DE VOLTA</p><h2>Iniciar sessão</h2>
        <p className="intro">Introduz as tuas credenciais para acederes ao portal da equipa.</p>
        <form onSubmit={registerMode ? handleRegister : handleSubmit}>
          <label htmlFor="identifier">Email</label>
          <div className="input-wrap"><Mail size={18}/><input id="identifier" type="email" autoComplete="username" placeholder="O teu endereço de email" value={identifier} onChange={e=>{setIdentifier(e.target.value);setError("");}} required/></div>
          {registerMode&&<><label htmlFor="register-phone">Telemóvel</label><div className="input-wrap"><input id="register-phone" type="tel" autoComplete="tel" placeholder="O telemóvel registado no clube" value={registerPhone} onChange={e=>setRegisterPhone(e.target.value)} required/></div></>}<div className="password-label"><label htmlFor="password">Password</label>{!registerMode&&<button className="text-button" type="button" onClick={handleForgotPassword}>Esqueceste-te da password?</button>}</div>
          <div className="input-wrap"><LockKeyhole size={18}/><input id="password" type={showPassword?"text":"password"} autoComplete="current-password" placeholder="Introduz a tua password" value={password} onChange={e=>{setPassword(e.target.value);setError("");}} required/><button className="visibility-button" type="button" aria-label={showPassword?"Ocultar password":"Mostrar password"} onClick={()=>setShowPassword(!showPassword)}>{showPassword?<EyeOff size={18}/>:<Eye size={18}/>}</button></div>
          <label className="remember-row"><input type="checkbox" checked={remember} onChange={e=>setRemember(e.target.checked)}/><span className="custom-check"/><span>Manter sessão iniciada neste equipamento</span></label>
          {error && <div className="error-message" role="alert">{error}</div>}
          <button className="submit-button" type="submit" disabled={busy}>{busy?(registerMode?"A criar conta...":"A entrar..."):(registerMode?"Criar conta":"Entrar")} <span>→</span></button>
        </form>
        <div className="login-divider"><span/><small>ACESSO EXCLUSIVO A MEMBROS</small><span/></div>
        <p className="help-text">{registerMode ? "Já tens conta?" : "Ainda não tens conta?"} <button className="text-button" type="button" onClick={()=>{setRegisterMode(!registerMode);setError("");setResetNotice("");}}> {registerMode ? "Iniciar sessão" : "Criar conta"}</button></p><p className="help-text">Precisas de ajuda? Contacta a administração da equipa.</p>
      </div>
      <footer className="form-footer"><span>© {new Date().getFullYear()} Powertogether</span><span>TEAM MANAGEMENT <b>·</b> v0.2.0</span></footer>
    </section>
  </main>;
}
