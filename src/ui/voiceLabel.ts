import { TtsProviderId } from "../types";
import { t } from "../i18n";

/**
 * Best-effort voice button label derived from a voice ID when the catalog
 * name is not (yet) known. Readify engine IDs are opaque hashes
 * (`prompt_<hex>` / `xclone_readin_<hex>`), so they map to stable labels
 * instead of being sliced mid-hash (e.g. "xclone_rea").
 */
export function deriveVoiceButtonLabel(voiceId: string, providerId: TtsProviderId): string {
  const id = (voiceId || "").trim();
  if (providerId === "readify") {
    if (id.startsWith("xclone_")) return t("voice.cloned");
    if (id.startsWith("prompt_")) return "Readify";
    return id.slice(0, 10) || "Readify";
  }
  if (providerId === "edge") {
    const tail = (id.split("-").pop() || "").replace("Neural", "");
    return tail.slice(0, 10) || providerId;
  }
  return id.slice(0, 10) || providerId;
}
