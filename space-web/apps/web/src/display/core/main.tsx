import { createRoot } from "react-dom/client";
import { Display } from "./Display";
import "../display.css";


const glasses = new URLSearchParams(window.location.search).get("mode") === "card";
createRoot(document.getElementById("root")!).render(<Display glasses={glasses} />);
