import React from "react";
import { createRoot } from "react-dom/client";
import { ThemeProvider } from "./theme/ThemeProvider.tsx";
import { WireynProvider } from "./store/WireynProvider.tsx";
import { App } from "./App.tsx";
import "./theme/global.css";

const container = document.getElementById("root");
if (!container) throw new Error("Missing #root mount element");

createRoot(container).render(
  <React.StrictMode>
    <ThemeProvider>
      <WireynProvider>
        <App />
      </WireynProvider>
    </ThemeProvider>
  </React.StrictMode>,
);
