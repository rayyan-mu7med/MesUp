import { APP_NAME } from "@mesup/shared";
import type { Theme } from "../../lib/theme";

interface WelcomeScreenProps {
  theme: Theme;
  onToggleTheme: () => void;
}

export function WelcomeScreen({ theme, onToggleTheme }: WelcomeScreenProps) {
  const nextThemeLabel = theme === "light" ? "الوضع الليلي" : "الوضع النهاري";

  return (
    <div className="welcome">
      <header className="welcome__header">
        <a className="brand" href="/" aria-label={`${APP_NAME} — الرئيسية`}>
          <span className="brand__mark" aria-hidden="true">
            M
          </span>
          <span lang="en" dir="ltr">
            {APP_NAME}
          </span>
        </a>
        <button className="theme-toggle" type="button" onClick={onToggleTheme}>
          {nextThemeLabel}
        </button>
      </header>

      <main className="welcome__main">
        <section className="welcome__copy" aria-labelledby="welcome-title">
          <p className="welcome__eyebrow">تطبيق مراسلة على الويب</p>
          <h1 id="welcome-title">
            أهلًا بيك في{" "}
            <span lang="en" dir="ltr">
              {APP_NAME}
            </span>
          </h1>
          <p className="welcome__lead">
            بنبني تجربة مراسلة عربية بسيطة وسريعة، وبحسابات وصلاحيات وحصص استخدام محسوبة من أول يوم.
          </p>
          <div className="foundation-status">
            <span className="foundation-status__dot" aria-hidden="true" />
            <p>
              <strong>المشروع في مرحلة التأسيس.</strong> تسجيل الدخول والمحادثات لسه مش متاحين، ودي
              شاشة البداية فقط.
            </p>
          </div>
        </section>

        <div className="conversation-preview" aria-hidden="true">
          <div className="conversation-preview__bar">
            <span className="conversation-preview__avatar" />
            <span className="conversation-preview__lines">
              <span />
              <span />
            </span>
          </div>
          <div className="bubble bubble--incoming">أهلًا! إزيك؟</div>
          <div className="bubble bubble--outgoing">تمام، بنجهّز أول نسخة.</div>
          <div className="bubble bubble--incoming bubble--short">على مهلنا وصح.</div>
        </div>
      </main>

      <footer className="welcome__footer">
        واجهة مؤقتة باسم MesUp، والهوية المستقلة مرحلة جاية.
      </footer>
    </div>
  );
}
