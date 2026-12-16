import React from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import Mark from "./Mark";
import { configured } from "./supabase";
import "./styles.css";

if (typeof window !== "undefined" && "serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`).catch(() => undefined);
  });
}

function SetupNeeded() {
  return (
    <main style={{ maxWidth: 520, margin: "15vh auto", padding: "0 16px", fontFamily: "Ranade, system-ui, sans-serif", color: "#0A2342" }}>
      <Mark />
      <h1>Haulcheck needs Supabase</h1>
      <p>Copy <code>web/.env.example</code> to <code>web/.env.local</code>, fill in <code>VITE_SUPABASE_URL</code> and <code>VITE_SUPABASE_ANON_KEY</code>, then restart <code>npm run dev</code>.</p>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>{configured ? <App /> : <SetupNeeded />}</React.StrictMode>
);
