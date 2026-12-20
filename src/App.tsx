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
  const [resetMode, setResetMode] = useState<"login" | "request" | "reset">(() => new URLSearchParams(window.location.search).has("token") ? "reset" : "login");
  const [resetToken] = useState(() => new URLSearchParams(window.location.search).get("token") || "");
  const [resetEmail, setResetEmail] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [resetNotice, setResetNotice] = useState("");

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
    return <main className="portal-shell">
      <header className="portal-header">
        <div className="portal-brand"><img className="portal-logo" src="/powertogether-logo.webp" alt="Powertogether" /><div><strong>POWERTOGETHER</strong><small>TEAM MANAGEMENT PORTAL</small></div></div>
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
        <form onSubmit={handleSubmit}>
          <label htmlFor="identifier">Email</label>
          <div className="input-wrap"><Mail size={18}/><input id="identifier" type="email" autoComplete="username" placeholder="O teu endereço de email" value={identifier} onChange={e=>{setIdentifier(e.target.value);setError("");}} required/></div>
          <div className="password-label"><label htmlFor="password">Password</label><button className="text-button" type="button" onClick={handleForgotPassword}>Esqueceste-te da password?</button></div>
          <div className="input-wrap"><LockKeyhole size={18}/><input id="password" type={showPassword?"text":"password"} autoComplete="current-password" placeholder="Introduz a tua password" value={password} onChange={e=>{setPassword(e.target.value);setError("");}} required/><button className="visibility-button" type="button" aria-label={showPassword?"Ocultar password":"Mostrar password"} onClick={()=>setShowPassword(!showPassword)}>{showPassword?<EyeOff size={18}/>:<Eye size={18}/>}</button></div>
          <label className="remember-row"><input type="checkbox" checked={remember} onChange={e=>setRemember(e.target.checked)}/><span className="custom-check"/><span>Manter sessão iniciada neste equipamento</span></label>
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
