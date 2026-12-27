import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { applyUiPrefs, loadUiPrefs } from "./uiPrefs";
import "./styles.css";

applyUiPrefs(loadUiPrefs());

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
