import { useEffect, useState, type FormEvent } from "react";
import { Eye, EyeOff, LockKeyhole, Mail, ShieldCheck, LogOut, Users, CalendarDays, Trophy } from "lucide-react";
import { authClient } from "./lib/auth";

type UserSession = { session?: { id: string }; user?: { id: string; name?: string; email?: string } } | null;

export default function App() {
  const [identifier, setIdentifier] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [remember, setRemember] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [session, setSession] = useState<UserSession>(null);
  const [checking, setChecking] = useState(true);

  useEffect(() => {
    authClient.getSession()
      .then(({ data }) => setSession(data as UserSession))
      .catch(() => setSession(null))
      .finally(() => setChecking(false));
  }, []);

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

  async function handleForgotPassword() {
    setError("A recuperação de password será disponibilizada na próxima atualização. Contacta a administração se precisares de ajuda.");
  }

  async function handleSignOut() {
    await authClient.signOut();
    setSession(null);
  }

  if (checking) return <main className="loading-screen"><div className="loader"/><span>A verificar sessão...</span></main>;

  if (session?.user) {
    return <main className="portal-shell">
      <header className="portal-header">
        <div className="portal-brand"><div className="brand-monogram">P</div><div><strong>POWERTOGETHER</strong><small>TEAM MANAGEMENT PORTAL</small></div></div>
        <div className="portal-user"><span className="avatar">{(session.user.name || session.user.email || "A").slice(0,1).toUpperCase()}</span><div><strong>{session.user.name || "Utilizador"}</strong><small>{session.user.email}</small></div><button className="icon-action" onClick={handleSignOut} title="Terminar sessão"><LogOut size={18}/></button></div>
      </header>
      <section className="portal-welcome"><p className="section-kicker">ÁREA DE GESTÃO</p><h1>Bem-vindo ao portal.</h1><p>O espaço central de gestão da equipa Powertogether.</p></section>
      <section className="portal-grid">
        <article className="portal-tile"><div className="tile-icon"><Users/></div><h2>Atletas</h2><p>Gestão de atletas e respetiva informação.</p><span>Brevemente</span></article>
        <article className="portal-tile"><div className="tile-icon"><CalendarDays/></div><h2>Equipas e treinos</h2><p>Organização de equipas, treinos e convocatórias.</p><span>Brevemente</span></article>
        <article className="portal-tile"><div className="tile-icon"><Trophy/></div><h2>Competições</h2><p>Calendário e acompanhamento desportivo.</p><span>Brevemente</span></article>
      </section>
      <footer className="portal-footer">© {new Date().getFullYear()} Powertogether · Team Management</footer>
    </main>;
  }

  return <main className="login-shell">
    <section className="brand-panel" aria-label="Powertogether">
      <div className="brand-glow"/>
      <div className="brand-content">
        <div className="team-mark"><div className="lion-mark">P</div></div>
        <div className="brand-copy"><p className="eyebrow">TEAM MANAGEMENT PORTAL</p><h1>POWER<br/><span>TOGETHER.</span></h1><p className="brand-description">Unidos pelo jogo.<br/>Movidos pela equipa.</p></div>
        <div className="brand-footer"><span className="footer-line"/><span>EST. 2013&nbsp; · &nbsp;VILA NOVA DE GAIA</span></div>
      </div>
      <div className="court-lines" aria-hidden="true"><span/><span/><span/></div>
    </section>
    <section className="form-panel">
      <div className="form-topline"><div className="mobile-logo"><span className="brand-monogram">P</span><span>POWERTOGETHER</span></div><span className="secure-label"><ShieldCheck size={15}/> ÁREA RESERVADA</span></div>
      <div className="login-card">
        <div className="welcome-icon"><LockKeyhole size={21}/></div>
        <p className="section-kicker">BEM-VINDO DE VOLTA</p><h2>Iniciar sessão</h2>
        <p className="intro">Introduz as tuas credenciais para acederes ao portal da equipa.</p>
        <form onSubmit={handleSubmit}>
          <label htmlFor="identifier">Email</label>
          <div className="input-wrap"><Mail size={18}/><input id="identifier" type="email" autoComplete="username" placeholder="O teu endereço de email" value={identifier} onChange={e=>{setIdentifier(e.target.value);setError("");}} required/></div>
          <div className="password-label"><label htmlFor="password">Password</label><button className="text-button" type="button" onClick={handleForgotPassword}>Esqueceste-te da password?</button></div>
          <div className="input-wrap"><LockKeyhole size={18}/><input id="password" type={showPassword?"text":"password"} autoComplete="current-password" placeholder="Introduz a tua password" value={password} onChange={e=>{setPassword(e.target.value);setError("");}} required/><button className="visibility-button" type="button" aria-label={showPassword?"Ocultar password":"Mostrar password"} onClick={()=>setShowPassword(!showPassword)}>{showPassword?<EyeOff size={18}/>:<Eye size={18}/>}</button></div>
          <label className="remember-row"><input type="checkbox" checked={remember} onChange={e=>setRemember(e.target.checked)}/><span className="custom-check"/><span>Manter sessão iniciada</span></label>
          {error && <div className="error-message" role="alert">{error}</div>}
          <button className="submit-button" type="submit" disabled={busy}>{busy?"A entrar...": "Entrar"} <span>→</span></button>
        </form>
        <div className="login-divider"><span/><small>ACESSO EXCLUSIVO A MEMBROS</small><span/></div>
        <p className="help-text">Precisas de ajuda? Contacta a administração da equipa.</p>
      </div>
      <footer className="form-footer"><span>© {new Date().getFullYear()} Powertogether</span><span>TEAM MANAGEMENT <b>·</b> v0.2.0</span></footer>
    </section>
  </main>;
}
