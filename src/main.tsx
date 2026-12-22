import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./styles.css";

// Recover automatically when a browser tab holds an outdated Vite chunk after a deployment.
const chunkReloadKey = "powertogether-vite-chunk-reload";
window.addEventListener("vite:preloadError", (event) => {
  event.preventDefault();
  if (sessionStorage.getItem(chunkReloadKey) !== "1") {
    sessionStorage.setItem(chunkReloadKey, "1");
    window.location.reload();
  }
});
window.setTimeout(() => sessionStorage.removeItem(chunkReloadKey), 10000);
ReactDOM.createRoot(document.getElementById("root")!).render(<React.StrictMode><App /></React.StrictMode>);