import { useState, type ButtonHTMLAttributes, type CSSProperties } from "react";
import { Film, Play } from "lucide-react";
import type { AttachmentPreview } from "@pi-deck/protocol/session";
import "./video.css";

function durationLabel(ms: number) {
  const seconds = Math.ceil(ms / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = String(Math.floor(seconds / 60) % 60);
  return `${hours ? `${hours}:${minutes.padStart(2, "0")}` : minutes}:${String(seconds % 60).padStart(2, "0")}`;
}

export function VideoCover({ poster, playable, button }: {
  poster?: AttachmentPreview; playable?: boolean; button?: ButtonHTMLAttributes<HTMLButtonElement>;
}) {
  const [broken, setBroken] = useState<string>();
  const image = poster && poster.data !== broken;
  const body = <>
    {image ? <img alt="" src={`data:image/jpeg;base64,${poster.data}`} onError={() => setBroken(poster.data)} /> : null}
    {playable ? <span className="pwa-video-play"><Play size={20} fill="currentColor" aria-hidden="true" /></span>
      : !image && <Film size={24} aria-hidden="true" />}
    {poster?.duration_ms ? <span className="pwa-video-duration">{durationLabel(poster.duration_ms)}</span> : null}
  </>;
  const style = { "--video-ratio": image ? poster.width / poster.height : 16 / 9 } as CSSProperties;
  return button ? <button {...button} type="button" className="pwa-video-cover" style={style}>{body}</button>
    : <span className="pwa-video-cover" style={style}>{body}</span>;
}
