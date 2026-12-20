import { useEffect, useState } from "react";

export function useCameraAvailable() {
  const handheld = /Android|iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const [available, setAvailable] = useState(handheld);
  useEffect(() => {
    const devices = navigator.mediaDevices;
    if (!devices?.enumerateDevices) return;
    let active = true;
    const check = () => void devices.enumerateDevices().then(list => {
      if (active) setAvailable(handheld || list.some(device => device.kind === "videoinput"));
    }).catch(() => {});
    check();
    devices.addEventListener?.("devicechange", check);
    return () => { active = false; devices.removeEventListener?.("devicechange", check); };
  }, [handheld]);
  return available;
}
