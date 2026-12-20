import { useEffect, useState } from "react";
import { useResolvedTheme } from "@/stage/useResolvedTheme";

export const themes = [
  ["auto", "自动"], ["system", "跟随系统"], ["dark", "深色"], ["light", "浅色"],
] as const;
export type WebTheme = typeof themes[number][0];
const storageKey = "vivic.web.theme";

export function useWebTheme() {
  const automatic = useResolvedTheme();
  const [choice, setChoice] = useState<WebTheme>(() => {
    try {
      const stored = localStorage.getItem(storageKey);
      return themes.find(([value]) => value === stored)?.[0] ?? "auto";
    } catch { return "auto"; }
  });
  const [systemDark, setSystemDark] = useState(() => matchMedia("(prefers-color-scheme: dark)").matches);
  useEffect(() => {
    const query = matchMedia("(prefers-color-scheme: dark)");
    const update = () => setSystemDark(query.matches);
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  function setTheme(next: WebTheme) {
    setChoice(next);
    try { localStorage.setItem(storageKey, next); } catch { /* Settings remain usable in this tab. */ }
  }
  const appearance = choice === "auto" ? automatic : choice === "system" ? (systemDark ? "dark" : "light") : choice;
  return { choice, appearance, setTheme };
}
