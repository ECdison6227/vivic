import { createRoot } from "react-dom/client";
import { WebPairGate } from "./WebPairGate";
import { Workspace } from "./Workspace";

createRoot(document.getElementById("root")!).render(
  <WebPairGate>{session => <Workspace key={session.token} {...session} />}</WebPairGate>,
);
