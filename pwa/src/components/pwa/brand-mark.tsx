import brandMark from "@/lib/ui/brand-mark.json";

const { viewBox, p, i, air, background, foreground, logoTransform } = brandMark;

function FullMark() {
  return <>
    <path transform={p.transform} fillRule="evenodd" d={p.d} />
    <path transform={i.transform} d={i.d} />
    <g transform={air.transform}>
      <path fillRule="evenodd" d={air.a} />
      <g transform={air.irTransform}>
        <circle {...air.dot} />
        <rect {...air.stem} />
        <path d={air.r} />
      </g>
    </g>
  </>;
}

/** 启动与新会话的单色标识；视觉居中校正只用于这两处画布。 */
export function BrandMark({ size, className }: { size: number; className: string }) {
  return <svg className={`pwa-brand-mark ${className}`} width={size} height={size} viewBox={viewBox} fill="currentColor" aria-hidden="true" focusable="false">
    <g transform={logoTransform}><FullMark /></g>
  </svg>;
}

export function InstallIcon() {
  return <svg width="64" height="64" viewBox={viewBox} fill={foreground} aria-hidden="true" focusable="false">
    <rect width="100" height="100" rx="22" fill={background} />
    <FullMark />
  </svg>;
}
