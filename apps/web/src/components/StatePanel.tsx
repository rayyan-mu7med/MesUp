interface StatePanelProps {
  kind: "loading" | "empty" | "error";
  title: string;
  description: string;
}

export function StatePanel({ kind, title, description }: StatePanelProps) {
  return (
    <section
      className={`state-panel state-panel--${kind}`}
      role={kind === "error" ? "alert" : "status"}
      aria-live={kind === "loading" ? "polite" : undefined}
    >
      {kind === "loading" ? <span className="state-panel__spinner" aria-hidden="true" /> : null}
      <h2>{title}</h2>
      <p>{description}</p>
    </section>
  );
}
