import React, { useState, useEffect } from 'react';
import { api } from '../services/api';
import { useAuth } from '../context/AuthContext';
import { ForgotPasswordModal } from './ForgotPasswordModal';
import {
  KeyRound,
  ArrowRight,
  HelpCircle,
  AlertCircle,
  Loader2,
  Eye,
  EyeOff,
  ShieldCheck,
  BusFront,
} from 'lucide-react';

export const LoginPage: React.FC = () => {
  const { login } = useAuth();

  // Onderhoudsstatus
  const [maintenanceActive, setMaintenanceActive] = useState(false);

  // Aftellen tot Nieuwjaar 2027 (lokale tijd van het toestel)
  const [countdown, setCountdown] = useState({ days: 0, hours: 0, minutes: 0, seconds: 0 });

  useEffect(() => {
    const updateCountdown = () => {
      const target = new Date(2027, 0, 1, 0, 0, 0).getTime();
      const remaining = Math.max(0, target - Date.now());
      setCountdown({
        days: Math.floor(remaining / 86400000),
        hours: Math.floor((remaining % 86400000) / 3600000),
        minutes: Math.floor((remaining % 3600000) / 60000),
        seconds: Math.floor((remaining % 60000) / 1000),
      });
    };

    updateCountdown();
    const interval = window.setInterval(updateCountdown, 1000);
    return () => window.clearInterval(interval);
  }, []);

  // Loginvelden
  const [accessCode, setAccessCode] = useState('');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [showForgotModal, setShowForgotModal] = useState(false);
  const [showPassword, setShowPassword] = useState(false);

  // Houd de loginpagina vast op het scherm en voorkom scrollen van document/body.
  useEffect(() => {
    const html = document.documentElement;
    const body = document.body;
    const previousHtmlOverflow = html.style.overflow;
    const previousBodyOverflow = body.style.overflow;
    const previousBodyHeight = body.style.height;
    const previousHtmlOverscroll = html.style.overscrollBehavior;
    const previousBodyOverscroll = body.style.overscrollBehavior;

    html.style.overflow = 'hidden';
    body.style.overflow = 'hidden';
    html.style.overscrollBehavior = 'none';
    body.style.overscrollBehavior = 'none';
    body.style.height = '100%';

    return () => {
      html.style.overflow = previousHtmlOverflow;
      body.style.overflow = previousBodyOverflow;
      body.style.height = previousBodyHeight;
      html.style.overscrollBehavior = previousHtmlOverscroll;
      body.style.overscrollBehavior = previousBodyOverscroll;
    };
  }, []);

  // Onderhoudsstatus ophalen en elke 15 seconden vernieuwen
  useEffect(() => {
    let isActive = true;

    const checkMaintenanceStatus = async () => {
      try {
        const status = await api.getMaintenanceStatus();

        if (isActive) {
          setMaintenanceActive(status.enabled);
        }
      } catch (error) {
        console.warn(
          'Onderhoudsstatus kon niet worden opgehaald:',
          error
        );
      }
    };

    void checkMaintenanceStatus();

    const interval = window.setInterval(() => {
      void checkMaintenanceStatus();
    }, 15000);

    return () => {
      isActive = false;
      window.clearInterval(interval);
    };
  }, []);

  // Login verwerken
  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    if (!accessCode.trim()) {
      setErrorMessage('Voer je persoonlijke toegangscode in.');
      return;
    }

    setErrorMessage(null);
    setIsSubmitting(true);

    try {
      await login(accessCode.trim());
    } catch (err: unknown) {
      if (err instanceof Error) {
        setErrorMessage(err.message);
      } else {
        setErrorMessage('De ingevoerde toegangscode is ongeldig.');
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="login-viewport fixed inset-0 flex h-screen h-[100dvh] min-h-0 flex-col items-center justify-center overflow-hidden bg-[#17202b] px-3 py-2 font-sans text-slate-900 sm:px-5 sm:py-3">

      <style>{`
        html, body, #root {
          min-height: 0;
          background: #17202b;
        }
        html, body {
          width: 100%;
          height: 100%;
          margin: 0;
          overflow: hidden !important;
          overscroll-behavior: none;
        }
        #root { height: 100%; overflow: hidden; }
        .login-viewport {
          position: fixed;
          inset: 0;
          width: 100%;
          height: 100vh;
          height: 100dvh;
          min-height: 0;
          background-color: #061a36;
          background-image: ${maintenanceActive
            ? "linear-gradient(180deg, rgba(3, 12, 30, .12), rgba(3, 10, 27, .30)), url('/kerst-onderhoud-background.png')"
            : "radial-gradient(ellipse at 50% 10%, rgba(255,202,112,.12), transparent 42%), linear-gradient(180deg, rgba(3, 12, 30, .20), rgba(3, 10, 27, .52)), url('/kerst-achtergrond-2027.png')"};
          background-repeat: no-repeat;
          background-size: cover;
          background-position: center center;
          overflow: hidden;
          isolation: isolate;
        }
        .login-content { width: 100%; max-height: 100%; display: flex; flex-direction: column; justify-content: center; }
        .christmas-ribbon {
          position: relative; isolation: isolate; overflow: hidden;
          margin: 0 auto clamp(8px, 1.5vh, 16px); width: min(100%, 440px);
          border: 1px solid rgba(255,226,155,.92); border-radius: 22px;
          background: linear-gradient(115deg, #5c080d 0%, #a90d19 32%, #d3222c 52%, #810b12 100%);
          color: #fff8e8; text-align: center; padding: clamp(10px,1.7vh,17px) 14px;
          box-shadow: 0 14px 38px rgba(0,0,0,.38), inset 0 1px 0 rgba(255,255,255,.25), 0 0 24px rgba(255,195,74,.16);
          font-family: Georgia,serif;
        }
        .christmas-ribbon:before {
          content:""; position:absolute; inset:0; z-index:-1;
          background: linear-gradient(115deg, transparent 15%, rgba(255,255,255,.16) 42%, transparent 62%);
          pointer-events:none;
        }
        .christmas-ribbon strong {
          display:block; font-size: clamp(23px,3.6vh,36px); font-style:italic;
          line-height:1.04; letter-spacing:-.025em;
          text-shadow: 0 2px 0 rgba(65,0,0,.5), 0 0 18px rgba(255,223,149,.25);
        }
        .christmas-ribbon span {
          display:block; font-size: clamp(13px,2vh,19px); font-style:italic;
          margin-top:5px; color:#ffe8b0; letter-spacing:.025em;
        }
        .newyear-countdown {
          color:white; text-align:center; margin-top:clamp(9px,1.6vh,17px);
          padding: 10px 12px 9px; border:1px solid rgba(255,220,140,.38);
          border-radius:20px; background:linear-gradient(145deg,rgba(5,15,35,.78),rgba(31,10,25,.7));
          box-shadow:0 12px 32px rgba(0,0,0,.25),inset 0 1px 0 rgba(255,255,255,.08);
          backdrop-filter:blur(12px); -webkit-backdrop-filter:blur(12px);
        }
        .countdown-box {
          min-width:clamp(54px,7vw,76px); border:1px solid rgba(255,220,150,.52);
          border-radius:13px; background:linear-gradient(180deg,rgba(255,255,255,.12),rgba(255,255,255,.04));
          padding:8px 9px; box-shadow:inset 0 1px 0 rgba(255,255,255,.08),0 5px 14px rgba(0,0,0,.15);
        }
        .countdown-number { font-size:clamp(19px,3vh,29px); font-weight:850; line-height:1.1; font-variant-numeric:tabular-nums; color:#fff5cf; text-shadow:0 0 14px rgba(255,206,96,.18); }
        .countdown-label { font-size:10px; margin-top:4px; text-transform:uppercase; letter-spacing:.1em; color:#f5dca0; }
        .login-brand { margin-bottom: clamp(6px, 1.2vh, 14px); }
        .login-logo { width: clamp(34px, 5.5vh, 58px); height: clamp(34px, 5.5vh, 58px); margin-bottom: clamp(3px, .6vh, 8px); }
        .login-title {
          font-size:clamp(22px,3.8vh,36px); line-height:1.04;
          letter-spacing:-.035em; text-shadow:0 3px 22px rgba(0,0,0,.28);
        }
        .login-subtitle { margin-top: clamp(2px, .5vh, 7px); font-size: clamp(11px, 1.7vh, 14px); }
        .login-maintenance { margin-bottom: clamp(6px, 1vh, 12px); }
        .login-card {
          border:1px solid rgba(255,255,255,.72) !important;
          background:linear-gradient(145deg,rgba(255,255,255,.99),rgba(247,244,235,.97)) !important;
          box-shadow:0 26px 70px rgba(0,0,0,.42),0 8px 24px rgba(0,0,0,.2),inset 0 1px 0 #fff !important;
        }
        .login-card-body { padding: clamp(12px, 2.2vh, 26px) clamp(14px, 2.8vw, 30px); }
        .login-card-intro { margin-bottom: clamp(7px, 1.3vh, 16px); }
        .login-form { display: flex; flex-direction: column; gap: clamp(8px, 1.5vh, 16px); }
        .login-input { padding-top: clamp(9px, 1.6vh, 15px); padding-bottom: clamp(9px, 1.6vh, 15px); }
        .login-submit { padding-top: clamp(9px, 1.6vh, 15px); padding-bottom: clamp(9px, 1.6vh, 15px); }
        .login-forgot { margin-top: clamp(8px, 1.5vh, 16px); padding-top: clamp(7px, 1.3vh, 14px); }
        .login-security { margin-top: clamp(5px, .8vh, 10px); }
        .login-footer { margin-top: clamp(3px, .6vh, 8px); }
        .login-maintenance-head { padding: clamp(6px, 1vh, 11px) clamp(9px, 1.5vw, 16px); }
        .login-maintenance-copy { padding: clamp(7px, 1vh, 12px) clamp(9px, 1.5vw, 16px); }
        @media (max-height: 700px) {
          .login-viewport { padding-top: 4px; padding-bottom: 4px; }
          .login-content { transform: scale(.92); transform-origin: center; }
          .login-footer { margin-top: 2px; }
        }
        @media (max-width: 640px) {
          .login-viewport {
            padding-left: max(10px, env(safe-area-inset-left));
            padding-right: max(10px, env(safe-area-inset-right));
            padding-top: max(6px, env(safe-area-inset-top));
            padding-bottom: max(6px, env(safe-area-inset-bottom));
          }
        }
        @media (max-height: 580px) {
          .login-content { transform: scale(.82); }
          .login-logo { display: none; }
          .login-security { display: none; }
        }
      `}</style>

      {/* Achtergrondaccenten */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute -right-24 -top-24 h-72 w-72 rounded-full bg-[#ffdc00]/10 blur-3xl"
      />

      <div
        aria-hidden="true"
        className="pointer-events-none absolute -bottom-32 -left-24 h-80 w-80 rounded-full bg-sky-400/10 blur-3xl"
      />

      {/* Login */}
      <main className="login-content relative z-10 w-full max-w-md">

        {/* Branding */}
        <div className="login-brand text-center">
          <div className="login-logo mx-auto flex items-center justify-center rounded-2xl border border-amber-200 bg-gradient-to-br from-[#fff1a8] via-[#ffdc00] to-[#c88a12] text-[#17202b] shadow-xl shadow-black/30 ring-4 ring-white/10">
            <BusFront className="h-8 w-8" strokeWidth={2.5} />
          </div>

          <p className="mb-2 text-xs font-extrabold uppercase tracking-[0.25em] text-[#ffdc00]">
            Koerwerking
          </p>

          <h1 className="login-title font-extrabold tracking-tight text-white">
            Mijn Planning
          </h1>

          <p className="login-subtitle leading-relaxed text-slate-300">
            Meld je aan om je planning te bekijken.
          </p>
        </div>

        {/* Kerstbanner */}
        <div className="christmas-ribbon" aria-label="Prettige Kerst en Gelukkig Nieuwjaar">
          <strong>Prettige Kerst</strong>
          <span>&amp; Gelukkig Nieuwjaar</span>
        </div>

        {/* Onderhoudsmelding */}
        {maintenanceActive && (
          <div
            role="status"
            className="login-maintenance overflow-hidden rounded-2xl border-2 border-[#ffdc00] bg-[#ffdc00] shadow-xl shadow-black/20"
          >
            <div className="login-maintenance-head flex items-center gap-2 border-b border-black/10 bg-black/5 sm:gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#17202b] text-[#ffdc00]">
                <AlertCircle className="h-6 w-6" strokeWidth={2.5} />
              </div>

              <div>
                <p className="text-xs font-black uppercase tracking-[0.2em] text-[#17202b]/70">
                  Koerwerking-planning
                </p>

                <h2 className="text-lg font-black uppercase tracking-wide text-[#17202b]">
                  Update in progress
                </h2>
              </div>
            </div>

            <div className="login-maintenance-copy">
              <p className="text-sm font-bold leading-relaxed text-[#17202b]">
                Er worden momenteel updates en verbeteringen uitgevoerd aan
                de applicatie.
              </p>

              <p className="mt-1 text-xs font-medium leading-relaxed text-[#17202b]/80">
                Sommige onderdelen kunnen tijdelijk wijzigen of minder goed
                werken. Je kunt de applicatie gewoon blijven gebruiken.
              </p>
            </div>
          </div>
        )}

        {/* Loginformulierkaart */}
        <div className="login-card overflow-hidden rounded-2xl border border-white/10 bg-white shadow-2xl shadow-black/20 sm:rounded-3xl">

          {/* Gele accentlijn */}
          <div className="h-1.5 w-full bg-gradient-to-r from-[#8b1118] via-[#f3c65d] to-[#8b1118]" />

          <div className="login-card-body">
            <div className="login-card-intro text-center">
              <div className="mb-2 flex flex-col items-center justify-center gap-2 text-center">
                <ShieldCheck className="h-6 w-6 text-amber-500" />

                <h2 className="w-full text-center text-xl font-extrabold text-slate-900">
                  Welkom terug
                </h2>
              </div>

              <p className="text-center text-sm leading-relaxed text-slate-500">
                Gebruik je persoonlijke toegangscode om veilig in te loggen.
              </p>
            </div>

            {/* Foutmelding */}
            {errorMessage && (
              <div
                role="alert"
                className="mb-5 flex items-start gap-3 rounded-2xl border border-red-200 bg-red-50 p-4 text-sm text-red-800"
              >
                <AlertCircle className="mt-0.5 h-5 w-5 shrink-0 text-red-600" />

                <span className="leading-relaxed">{errorMessage}</span>
              </div>
            )}

            {/* Loginformulier */}
            <form className="login-form" onSubmit={handleSubmit}>
              <div>
                <label
                  htmlFor="access_code"
                  className="mb-2 block text-sm font-bold text-slate-800"
                >
                  Persoonlijke toegangscode
                </label>

                <div className="relative">
                  <span className="pointer-events-none absolute inset-y-0 left-0 flex items-center pl-4 text-slate-400">
                    <KeyRound className="h-5 w-5" />
                  </span>

                  <input
                    id="access_code"
                    name="access_code"
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="off"
                    autoCapitalize="characters"
                    spellCheck={false}
                    value={accessCode}
                    onChange={(e) => {
                      setAccessCode(e.target.value.toUpperCase());

                      if (errorMessage) {
                        setErrorMessage(null);
                      }
                    }}
                    placeholder="GBR-XXXX-XX"
                    disabled={isSubmitting}
                    aria-invalid={Boolean(errorMessage)}
                    aria-describedby={
                      errorMessage ? 'access-code-error' : undefined
                    }
                    className={`login-input w-full rounded-2xl border bg-slate-50 pl-12 pr-12 font-mono text-center text-lg font-bold uppercase tracking-widest text-slate-900 outline-none transition-all placeholder:font-sans placeholder:text-sm placeholder:font-medium placeholder:tracking-normal placeholder:text-slate-400 disabled:cursor-not-allowed disabled:opacity-60 ${
                      errorMessage
                        ? 'border-red-400 focus:border-red-500 focus:ring-4 focus:ring-red-100'
                        : 'border-slate-200 focus:border-[#17202b] focus:bg-white focus:ring-4 focus:ring-yellow-100'
                    }`}
                  />

                  <button
                    type="button"
                    onClick={() =>
                      setShowPassword((previous) => !previous)
                    }
                    disabled={isSubmitting}
                    aria-label={
                      showPassword
                        ? 'Verberg toegangscode'
                        : 'Toon toegangscode'
                    }
                    aria-pressed={showPassword}
                    className="absolute inset-y-0 right-0 flex items-center rounded-r-2xl px-4 text-slate-400 transition-colors hover:text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#ffdc00] disabled:cursor-not-allowed"
                  >
                    {showPassword ? (
                      <EyeOff className="h-5 w-5" />
                    ) : (
                      <Eye className="h-5 w-5" />
                    )}
                  </button>
                </div>

                <p className="mt-2 text-xs text-slate-400">
                  Je toegangscode wordt automatisch in hoofdletters ingevoerd.
                </p>
              </div>

              <button
                id="login-submit-button"
                type="submit"
                disabled={isSubmitting}
                className="login-submit group flex w-full items-center justify-center gap-2 rounded-2xl bg-gradient-to-b from-[#e20d08] to-[#850500] px-6 font-extrabold text-white shadow-md shadow-red-900/40 transition-all duration-200 hover:brightness-110 hover:shadow-lg focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-yellow-200 active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-60"
              >
                {isSubmitting ? (
                  <>
                    <Loader2 className="h-5 w-5 animate-spin" />
                    <span>Code controleren...</span>
                  </>
                ) : (
                  <>
                    <span>Inloggen</span>
                    <ArrowRight className="h-5 w-5 transition-transform group-hover:translate-x-1" />
                  </>
                )}
              </button>
            </form>

            {/* Toegangscode vergeten */}
            <div className="login-forgot border-t border-slate-100 text-center">
              <button
                type="button"
                onClick={() => setShowForgotModal(true)}
                className="inline-flex items-center justify-center gap-2 rounded-lg px-2 py-2 text-sm font-semibold text-slate-600 transition-colors hover:text-slate-950 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#ffdc00]"
              >
                <HelpCircle className="h-4 w-4" />
                Toegangscode vergeten of aanvragen?
              </button>
            </div>
          </div>
        </div>

        {/* Beveiligingsmelding */}
        <div className="login-security flex items-center justify-center gap-2 text-center text-xs text-slate-400">
          <ShieldCheck className="h-4 w-4 shrink-0 text-[#ffdc00]" />

          <span>Persoonlijke toegang tot Koerwerking-planning</span>
        </div>
      </main>

      {/* Aftelklok naar Nieuwjaar */}
      <section className="newyear-countdown relative z-10" aria-label="Aftellen naar Nieuwjaar 2027">
        <h2 className="mb-2 text-base font-extrabold">Aftellen naar <span className="text-[#ffdc00]">2027</span></h2>
        <div className="flex justify-center gap-2">
          {[
            ['Dagen', countdown.days],
            ['Uren', countdown.hours],
            ['Minuten', countdown.minutes],
            ['Seconden', countdown.seconds],
          ].map(([label, value]) => (
            <div className="countdown-box" key={label}>
              <div className="countdown-number">{String(value).padStart(2, '0')}</div>
              <div className="countdown-label">{label}</div>
            </div>
          ))}
        </div>
        <p className="mt-2 text-xs text-white/80">✨ Fijne feestdagen en een veilig nieuw jaar! ✨</p>
      </section>

      {/* Footer */}
      <footer className="login-footer relative z-10 shrink-0 text-center">
        <p className="text-xs text-slate-400">
          Gemaakt door{' '}
          <a
            href="https://studio-os.capturedcode.com"
            target="_blank"
            rel="noopener noreferrer"
            className="font-semibold text-white underline decoration-[#ffdc00] decoration-2 underline-offset-4 transition-colors hover:text-[#ffdc00]"
          >
            Captured Code
          </a>
        </p>
      </footer>

      {/* Venster voor vergeten toegangscode */}
      <ForgotPasswordModal
        isOpen={showForgotModal}
        onClose={() => setShowForgotModal(false)}
      />
    </div>
  );
};