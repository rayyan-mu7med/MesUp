import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../styles/fonts.css";
import "../styles/global.css";
import "../styles/splash-welcome.css";
import "../styles/design-system.css";
import "../styles/auth.css";
import "../styles/rasha-chat.css";
import { App } from "./App";

const root = document.getElementById("root");
if (!root) {
  throw new Error("MesUp root element is missing.");
}

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
