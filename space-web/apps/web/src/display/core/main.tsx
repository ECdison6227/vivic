import { createRoot } from "react-dom/client";
import { Display } from "./Display";

const glasses = new URLSearchParams(window.location.search).get("mode") === "card";
createRoot(document.getElementById("root")!).render(<Display glasses={glasses} />);
