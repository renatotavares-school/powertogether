import { useState, type FormEvent } from "react";
import { Eye, EyeOff, LockKeyhole, Mail, ShieldCheck } from "lucide-react";

type LoginState = "idle" | "error";

export default function App() {
  const [identifier, setIdentifier] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [remember, setRemember] = useState(true);
  const [loginState, setLoginState] = useState<LoginState>("idle");

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // Authentication will be connected to the secure backend in the next phase.
    setLoginState("error");
  }

  return (
    <main className="login-shell">
      <section className="brand-panel" aria-label="Powertogether">
        <div className="brand-glow" />
        <div className="brand-content">
          <div className="team-mark">
            <img src="/powertogether-logo.webp" alt="Logótipo Powertogether" />
          </div>
          <div className="brand-copy">
            <p className="eyebrow">TEAM MANAGEMENT PORTAL</p>
            <h1>POWER<br /><span>TOGETHER.</span></h1>
            <p className="brand-description">
              Unidos pelo jogo.<br />Movidos pela equipa.
            </p>
          </div>
          <div className="brand-footer">
            <span className="footer-line" />
            <span>EST. 2013&nbsp; · &nbsp;VILA NOVA DE GAIA</span>
          </div>
        </div>
        <div className="court-lines" aria-hidden="true">
          <span /><span /><span />
        </div>
      </section>

      <section className="form-panel">
        <div className="form-topline">
          <div className="mobile-logo">
            <img src="/powertogether-logo.webp" alt="" />
            <span>POWERTOGETHER</span>
          </div>
          <span className="secure-label"><ShieldCheck size={15} /> ÁREA RESERVADA</span>
        </div>

        <div className="login-card">
          <div className="welcome-icon"><LockKeyhole size={21} strokeWidth={1.8} /></div>
          <p className="section-kicker">BEM-VINDO DE VOLTA</p>
          <h2>Iniciar sessão</h2>
          <p className="intro">Introduz as tuas credenciais para acederes ao portal da equipa.</p>

          <form onSubmit={handleSubmit}>
            <label htmlFor="identifier">Email ou username</label>
            <div className="input-wrap">
              <Mail size={18} />
              <input
                id="identifier"
                type="text"
                autoComplete="username"
                placeholder="O teu email ou username"
                value={identifier}
                onChange={(event) => { setIdentifier(event.target.value); setLoginState("idle"); }}
                required
              />
            </div>

            <div className="password-label">
              <label htmlFor="password">Password</label>
              <button className="text-button" type="button" onClick={() => setLoginState("error")}>
                Esqueceste-te da password?
              </button>
            </div>
            <div className="input-wrap">
              <LockKeyhole size={18} />
              <input
                id="password"
                type={showPassword ? "text" : "password"}
                autoComplete="current-password"
                placeholder="Introduz a tua password"
                value={password}
                onChange={(event) => { setPassword(event.target.value); setLoginState("idle"); }}
                required
              />
              <button className="visibility-button" type="button" aria-label={showPassword ? "Ocultar password" : "Mostrar password"} onClick={() => setShowPassword(!showPassword)}>
                {showPassword ? <EyeOff size={18} /> : <Eye size={18} />}
              </button>
            </div>

            <label className="remember-row">
              <input type="checkbox" checked={remember} onChange={(event) => setRemember(event.target.checked)} />
              <span className="custom-check" />
              Memorizar sessão neste dispositivo
            </label>

            {loginState === "error" && (
              <div className="error-message" role="alert">
                A autenticação ainda não está configurada. Será ativada na próxima fase.
              </div>
            )}

            <button className="submit-button" type="submit">
              Entrar <span aria-hidden="true">→</span>
            </button>
          </form>

          <div className="login-divider"><span /> <small>ACESSO EXCLUSIVO A MEMBROS</small> <span /></div>
          <p className="help-text">Precisas de ajuda? Contacta a administração da equipa.</p>
        </div>

        <footer className="form-footer">
          <span>© {new Date().getFullYear()} Powertogether</span>
          <span>TEAM MANAGEMENT <b>·</b> v0.1.0</span>
        </footer>
      </section>
    </main>
  );
}