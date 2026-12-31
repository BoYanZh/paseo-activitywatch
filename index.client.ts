import type { PluginClientContext } from "@getpaseo/plugin/client";
import { focus } from "./shared/focus";

export default function contribute(client: PluginClientContext) {
  const stop = client.subscribe(focus, {}, () => {});
  return () => stop();
}
